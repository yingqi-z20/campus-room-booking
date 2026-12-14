import { parseCsv, toCsv } from '@rooms/shared';
import type {
  AdminRoomDetail,
  ImportPreview,
  ImportResult,
  UserPage,
} from '@rooms/shared/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { uuidv7 } from '../src/lib/ids.ts';
import { API, errorCode, multipart, signIn, type SignedIn, type TestApp } from './support/app.ts';
import { seedRoom } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  TODAY,
  WEEKDAYS,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;
let codes: { campus: string; building: string; department: string };

function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error('missing value');
  return value;
}

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  codes = must(
    await t.ctx.db.one<typeof codes>(sql`
      select (select code from campuses where id = ${w.catalog.campusId}) as campus,
             (select code from buildings where id = ${w.catalog.buildingId}) as building,
             (select code from departments where id = ${w.catalog.departmentId}) as department`),
  );
});
afterAll(async () => {
  await t.close();
});

const csv = (rows: string[][], delimiter = ',') =>
  Buffer.from(rows.map((r) => r.join(delimiter)).join('\r\n'), 'utf8');

let gbkTable: Map<string, Buffer> | undefined;

/** Encodes text as GBK, the way spreadsheet programs on Chinese systems save CSV files. */
function gbk(text: string): Buffer {
  if (!gbkTable) {
    const table = new Map<string, Buffer>();
    const decoder = new TextDecoder('gb18030');
    for (let hi = 0x81; hi <= 0xfe; hi++) {
      for (let lo = 0x40; lo <= 0xfe; lo++) {
        if (lo === 0x7f) continue;
        const ch = decoder.decode(Uint8Array.of(hi, lo));
        if (ch.length === 1 && !table.has(ch)) table.set(ch, Buffer.from([hi, lo]));
      }
    }
    gbkTable = table;
  }
  const table = gbkTable;
  return Buffer.concat(
    [...text].map((c) => (c.charCodeAt(0) < 0x80 ? Buffer.from(c) : must(table.get(c)))),
  );
}

function upload(
  who: SignedIn,
  kind: 'users' | 'rooms',
  step: 'preview' | 'apply',
  file: Buffer,
  token = '',
) {
  const body = multipart('text/csv', file, `${kind}.csv`);
  const query = step === 'apply' ? `?token=${encodeURIComponent(token || 'none')}` : '';
  return who.client.post(`${API}/admin/import/${kind}/${step}${query}`, body.payload, body.headers);
}

async function previewOk(who: SignedIn, kind: 'users' | 'rooms', file: Buffer) {
  const res = await upload(who, kind, 'preview', file);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<ImportPreview>();
}

async function applyOk(who: SignedIn, kind: 'users' | 'rooms', file: Buffer, token: string) {
  const res = await upload(who, kind, 'apply', file, token);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<ImportResult>();
}

describe('importing people', () => {
  it('reads GBK files with Chinese headers and applies the previewed changes', async () => {
    const file = gbk(
      [
        '用户名,姓名,邮箱,院系,备注',
        `Wang.Wu,王五,wangwu@example.edu,${codes.department},新同事`,
        'zhao.liu,赵六,,工程学院,',
      ].join('\r\n'),
    );
    const p = await previewOk(w.school, 'users', file);
    expect(p).toMatchObject({
      kind: 'users',
      columns: ['username', 'name', 'email', 'department'],
      ignored: ['备注'],
      problems: [],
      counts: { create: 2, update: 0, unchanged: 0, error: 0 },
    });
    expect(p.rows).toEqual([
      {
        line: 2,
        key: 'Wang.Wu',
        action: 'create',
        changes: ['username', 'name', 'email', 'department'],
        issues: [],
      },
      {
        line: 3,
        key: 'zhao.liu',
        action: 'create',
        changes: ['username', 'name', 'department'],
        issues: [],
      },
    ]);
    expect(await applyOk(w.school, 'users', file, must(p.token))).toEqual({
      created: 2,
      updated: 0,
      unchanged: 0,
    });
    const found = (await w.school.client.get(`${API}/admin/users?q=wang.wu`)).json<UserPage>();
    expect(found.items).toMatchObject([
      {
        username: 'wang.wu',
        name: '王五',
        email: 'wangwu@example.edu',
        source: 'import',
        department: { id: w.catalog.departmentId },
      },
    ]);

    // Tab-separated, English headers; empty cells keep what is there.
    const update = csv(
      [
        ['username', 'name', 'e-mail', '手机'],
        ['wang.wu', '王五', 'wangwu2@example.edu', '138 0000  0001'],
        ['ZHAO.LIU', '赵六', '', ''],
      ],
      '\t',
    );
    const second = await previewOk(w.school, 'users', update);
    expect(second.columns).toEqual(['username', 'name', 'email', 'phone']);
    expect(second.rows.map((r) => [r.action, r.changes])).toEqual([
      ['update', ['email', 'phone']],
      ['unchanged', []],
    ]);
    expect(await applyOk(w.school, 'users', update, must(second.token))).toEqual({
      created: 0,
      updated: 1,
      unchanged: 1,
    });
    const audit = await t.ctx.db.query<{ action: string; data: { source?: string } }>(sql`
      select action, data from audit_log where action like 'user.%' or action like 'import.%'
      order by id`);
    expect(audit.map((a) => a.action)).toEqual([
      'user.create',
      'user.create',
      'import.users',
      'user.update',
      'import.users',
    ]);
    expect(audit[3]?.data.source).toBe('import');
    const phone = await t.ctx.db.one<{ phone: string | null }>(
      sql`select phone from users where username = 'wang.wu'`,
    );
    expect(phone?.phone).toBe('138 0000 0001');
  });

  it('reports problems per row and refuses to apply files with any', async () => {
    const file = csv([
      ['username', 'name', 'email', 'department', 'phone'],
      ['bad name', '甲', '', '', ''],
      ['dup', '乙', '', '', ''],
      ['DUP', '丙', '', '', ''],
      ['newbie', '', '', '', ''],
      ['mailer', '丁', 'not-mail', '', ''],
      ['dept', '戊', '', '不存在的学院', ''],
      ['', '己', '', '', ''],
      ['caller', '庚', '', '', 'call me'],
    ]);
    const p = await previewOk(w.school, 'users', file);
    expect(p.token).toBeNull();
    expect(p.counts).toEqual({ create: 1, update: 0, unchanged: 0, error: 7 });
    expect(p.rows.map((r) => [r.line, r.issues])).toEqual([
      [2, [{ code: 'INVALID', column: 'username', value: 'bad name' }]],
      [3, []],
      [4, [{ code: 'DUPLICATE_ROW', column: 'username', value: '3' }]],
      [5, [{ code: 'REQUIRED', column: 'name', value: null }]],
      [6, [{ code: 'INVALID', column: 'email', value: 'not-mail' }]],
      [7, [{ code: 'UNKNOWN', column: 'department', value: '不存在的学院' }]],
      [8, [{ code: 'REQUIRED', column: 'username', value: null }]],
      [9, [{ code: 'INVALID', column: 'phone', value: 'call me' }]],
    ]);
    const res = await upload(w.school, 'users', 'apply', file, 'x');
    expect(errorCode(res)).toBe('IMPORT_INVALID');
    expect(res.json<{ error: { params: { count: number } } }>().error.params.count).toBe(7);
    const created = await t.ctx.db.one<{ n: number }>(sql`
      select count(*)::int as n from users where username = 'dup'`);
    expect(created?.n).toBe(0);
  });

  it('reports problems with the file as a whole', async () => {
    const problems = async (file: Buffer) =>
      (await previewOk(w.school, 'users', file)).problems.map((p) => [p.code, p.column, p.value]);
    expect(
      await problems(
        csv([
          ['name', 'email'],
          ['甲', 'a@example.edu'],
        ]),
      ),
    ).toEqual([['MISSING_COLUMN', 'username', null]]);
    expect(await problems(csv([['用户名*', '姓名（必填）']]))).toEqual([
      ['EMPTY_FILE', null, null],
    ]);
    expect(
      await problems(
        csv([
          ['username', '用户名'],
          ['a', 'b'],
        ]),
      ),
    ).toEqual([['DUPLICATE_COLUMN', 'username', null]]);
    expect(await problems(Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00, 0x08]))).toEqual([
      ['UNREADABLE', null, null],
    ]);
    expect(await problems(Buffer.from('username,name\n"abc,def'))).toEqual([
      ['UNREADABLE', null, null],
    ]);
    const many = [['username'], ...Array.from({ length: 5001 }, (_, i) => [`u${i}`])];
    expect(await problems(csv(many))).toEqual([['TOO_MANY_ROWS', null, '5000']]);

    // Files above the JSON body limit are fine (multipart has its own limit).
    const big = csv([
      ['username', 'name', 'note'],
      ['big.file', '大文件', 'x'.repeat(2_000_000)],
    ]);
    expect((await previewOk(w.school, 'users', big)).counts.create).toBe(1);

    const json = await w.school.client.post(`${API}/admin/import/users/preview`, { csv: 'x' });
    expect(errorCode(json)).toBe('UNSUPPORTED_MEDIA_TYPE');
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const file = csv([
      ['username', 'name'],
      ['someone', '某人'],
    ]);
    expect(errorCode(await upload(deptAdmin, 'users', 'preview', file))).toBe('FORBIDDEN');
  });

  it('asks for a new preview when the data changed in between', async () => {
    const file = csv([
      ['username', 'name'],
      ['late.comer', '迟到者'],
    ]);
    const p = await previewOk(w.school, 'users', file);
    const res = await w.school.client.post(`${API}/admin/users`, {
      username: 'late.comer',
      name: '先到者',
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(errorCode(await upload(w.school, 'users', 'apply', file, must(p.token)))).toBe(
      'STALE_PLAN',
    );
    const again = await previewOk(w.school, 'users', file);
    expect(again.rows[0]).toMatchObject({ action: 'update', changes: ['name'] });
  });

  it('does not overwrite a newer phone number even if the same column would change', async () => {
    const username = 'phone.owner';
    const created = await w.school.client.post(`${API}/admin/users`, {
      username,
      name: '陈同学',
      phone: '010-12345678',
    });
    expect(created.statusCode, created.body).toBe(201);
    const contacts = (phone: string) =>
      csv([
        ['username', 'phone'],
        [username, phone],
      ]);
    const file = contacts('010-11111111');
    const preview = await previewOk(w.school, 'users', file);
    const other = await signIn(t, { schoolAdmin: true });
    const edit = contacts('010-22222222');
    const otherPreview = await previewOk(other, 'users', edit);
    await applyOk(other, 'users', edit, must(otherPreview.token));

    expect(errorCode(await upload(w.school, 'users', 'apply', file, must(preview.token)))).toBe(
      'STALE_PLAN',
    );
    expect(await t.ctx.db.one(sql`select phone from users where username = ${username}`)).toEqual({
      phone: '010-22222222',
    });
    const fresh = await previewOk(w.school, 'users', file);
    expect(fresh.rows).toEqual(preview.rows);
    expect(fresh.token).not.toBe(preview.token);
    expect((await applyOk(w.school, 'users', file, must(fresh.token))).updated).toBe(1);
  });
});

describe('importing rooms', () => {
  it('rejects the entire import after a competing update to the same capacity', async () => {
    const code = 'IMPORT-206';
    const second = 'IMPORT-207';
    await w.room({ code, capacity: 36 });
    await w.room({ code: second, capacity: 25 });
    const file = csv([
      ['code', 'capacity'],
      [code, '40'],
      [second, '30'],
    ]);
    const preview = await previewOk(w.school, 'rooms', file);
    const other = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const edit = csv([
      ['code', 'capacity'],
      [code, '20'],
    ]);
    const otherPreview = await previewOk(other, 'rooms', edit);
    await applyOk(other, 'rooms', edit, must(otherPreview.token));

    expect(errorCode(await upload(w.school, 'rooms', 'apply', file, must(preview.token)))).toBe(
      'STALE_PLAN',
    );
    const stored = () =>
      t.ctx.db.query(sql`
      select code, capacity from rooms where code in (${code}, ${second}) order by code`);
    expect(await stored()).toEqual([
      { code, capacity: 20 },
      { code: second, capacity: 25 },
    ]);
    const fresh = await previewOk(w.school, 'rooms', file);
    expect(fresh.rows).toEqual(preview.rows);
    expect(fresh.token).not.toBe(preview.token);
    expect((await applyOk(w.school, 'rooms', file, must(fresh.token))).updated).toBe(2);
    expect(await stored()).toEqual([
      { code, capacity: 40 },
      { code: second, capacity: 30 },
    ]);
  });

  it('keeps room capacity when importing the attendee count from a Chinese booking report', async () => {
    const code = 'REPORT-ZH-205';
    const room = await w.room({ code, name: '研讨教室 205', capacity: 30 });
    const reader = await signIn(t, { schoolAdmin: true });
    await reader.client.patch(`${API}/me`, { locale: 'zh-CN' });
    await book(reader.client, [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }], {
      attendees: 3,
    });
    const exported = await reader.client.get(`${API}/admin/bookings.csv?roomId=${room}`);
    expect(exported.statusCode, exported.body).toBe(200);
    const [header, booking] = parseCsv(exported.body);
    const values = new Map(must(header).map((key, i) => [key, must(booking)[i]]));
    expect(values.get('人数')).toBe('3');

    const preview = await previewOk(w.school, 'rooms', exported.rawPayload);
    expect(preview.ignored).toContain('人数');
    expect(preview.rows).toMatchObject([{ action: 'unchanged', changes: [] }]);
    const stored = () => t.ctx.db.one(sql`select capacity from rooms where id = ${room}`);
    await applyOk(w.school, 'rooms', exported.rawPayload, must(preview.token));
    expect(await stored()).toEqual({ capacity: 30 });

    // A cropped older report may use 房间编号 and contain only the session times
    // to identify it. A separate capacity column is still editable.
    const edited = csv([
      ['人数', '房间编号', '结束', '容量', '日期', '开始'],
      [
        '3',
        code,
        must(values.get('结束')),
        '35',
        must(values.get('日期')),
        must(values.get('开始')),
      ],
    ]);
    const edit = await previewOk(w.school, 'rooms', edited);
    expect(edit.ignored).toContain('人数');
    expect(edit.rows).toMatchObject([{ action: 'update', changes: ['capacity'] }]);
    await applyOk(w.school, 'rooms', edited, must(edit.token));
    expect(await stored()).toEqual({ capacity: 35 });

    const roster = csv([
      ['资源编号', '人数'],
      [code, '40'],
    ]);
    const change = await previewOk(w.school, 'rooms', roster);
    expect(change.ignored).toEqual([]);
    await applyOk(w.school, 'rooms', roster, must(change.token));
    expect(await stored()).toEqual({ capacity: 40 });
  });

  it.each(['stats', 'bookings'] as const)(
    'preserves both resource names when an English %s report is imported',
    async (report) => {
      const code = `ROUNDTRIP-205-${report}`;
      const name = '研讨教室 205';
      const nameEn = 'Seminar Room 205';
      const room = await w.room({ code, name, nameEn });
      const reader = await signIn(t, { schoolAdmin: true });
      await reader.client.patch(`${API}/me`, { locale: 'en' });
      if (report === 'bookings') {
        await book(reader.client, [{ roomId: room, day: '2026-12-08', start: 480, end: 570 }]);
      }
      const range = report === 'stats' ? `&from=${TODAY}&to=${TODAY}` : '';
      const exported = await reader.client.get(`${API}/admin/${report}.csv?roomId=${room}${range}`);
      expect(exported.statusCode, exported.body).toBe(200);
      expect(exported.body).toContain(`${code},${nameEn},`);
      const preview = await previewOk(w.school, 'rooms', exported.rawPayload);
      expect(preview.ignored).toContain('Resource name');
      expect(preview.rows).toMatchObject([{ action: 'unchanged', changes: [] }]);
      expect(await applyOk(w.school, 'rooms', exported.rawPayload, must(preview.token))).toEqual({
        created: 0,
        updated: 0,
        unchanged: 1,
      });
      const stored = () => t.ctx.db.one(sql`select name, name_en from rooms where id = ${room}`);
      expect(await stored()).toEqual({ name, name_en: nameEn });

      // A report can be extended with editable columns without turning its display name
      // into the primary name. The empty location is common when updating only capacity.
      const reportRows = parseCsv(exported.body);
      const extended = Buffer.from(
        toCsv(
          reportRows.map((row, i) => [...row, ...(i === 0 ? ['Location', 'capacity'] : ['', '2'])]),
        ),
      );
      const edit = await previewOk(w.school, 'rooms', extended);
      expect(edit.ignored).toContain('Resource name');
      expect(edit.rows).toMatchObject([{ action: 'update', changes: ['capacity'] }]);
      await applyOk(w.school, 'rooms', extended, must(edit.token));
      expect(await stored()).toEqual({ name, name_en: nameEn });

      // Dropping even a single reporting column used to make the English display name writable.
      const trimmed = Buffer.from(
        toCsv(
          reportRows.map((row, i) => [
            ...row.slice(0, -1),
            ...(i === 0 ? ['Location', 'capacity'] : ['', '3']),
          ]),
        ),
      );
      const trimmedEdit = await previewOk(w.school, 'rooms', trimmed);
      expect(trimmedEdit.ignored).toContain('Resource name');
      expect(trimmedEdit.rows).toMatchObject([{ action: 'update', changes: ['capacity'] }]);
      await applyOk(w.school, 'rooms', trimmed, must(trimmedEdit.token));
      expect(await stored()).toEqual({ name, name_en: nameEn });

      // An earlier export may still carry an old translation. A resource template can rename it.
      const template = csv([
        ['Resource code', 'Resource name', 'name_en'],
        [code, name, 'Studio 205'],
      ]);
      const change = await previewOk(w.school, 'rooms', template);
      await applyOk(w.school, 'rooms', template, must(change.token));
      const oldFormat = Buffer.from(
        trimmed.toString().replace('Resource code,Resource name', 'Room code,Room name'),
      );
      const again = await previewOk(w.school, 'rooms', oldFormat);
      expect(again.ignored).toContain('Room name');
      expect(again.rows).toMatchObject([{ action: 'unchanged', changes: [] }]);
      await applyOk(w.school, 'rooms', oldFormat, must(again.token));
      expect(await stored()).toEqual({ name, name_en: 'Studio 205' });
    },
  );

  it.each(['Resource', 'Room'])(
    'keeps both names when a stale %s name column is copied from a report',
    async (prefix) => {
      const code = `OPT-02-${prefix}`;
      const name = '光学显微镜';
      const nameEn = prefix === 'Room' ? null : 'Microscope 02';
      const id = await w.room({ code, name, nameEn });
      const copied = csv([
        [`${prefix} code`, `${prefix} name`, 'Location', 'name_en', 'capacity'],
        [code, 'Old microscope name', codes.building, '', '2'],
      ]);
      const preview = await previewOk(w.school, 'rooms', copied);
      expect(preview.rows).toMatchObject([{ action: 'update', changes: ['capacity'] }]);
      expect(preview.ignored).toEqual([`${prefix} name`]);
      await applyOk(w.school, 'rooms', copied, must(preview.token));
      const stored = () =>
        t.ctx.db.one(sql`select name, name_en, capacity from rooms where id = ${id}`);
      expect(await stored()).toEqual({ name, name_en: nameEn, capacity: 2 });

      // An explicit primary-name column always permits renaming.
      const rename = csv([
        ['code', `${prefix} name`, 'Location', 'name'],
        [code, 'Old microscope name', codes.building, 'Microscope 02'],
      ]);
      const change = await previewOk(w.school, 'rooms', rename);
      expect(change.ignored).toEqual([`${prefix} name`]);
      expect(change.rows).toMatchObject([{ action: 'update', changes: ['name'] }]);
      await applyOk(w.school, 'rooms', rename, must(change.token));
      expect(await stored()).toEqual({ name: 'Microscope 02', name_en: nameEn, capacity: 2 });
    },
  );

  it('uses the primary name in the English import template even with reporting columns', async () => {
    const reader = await signIn(t, { schoolAdmin: true });
    await reader.client.patch(`${API}/me`, { locale: 'en' });
    const template = await reader.client.get(`${API}/admin/import/rooms/template.csv`);
    expect(template.statusCode, template.body).toBe(200);
    const header = template.body.trim().split(',');
    expect(header[1]).toBe('name');
    const extra = ['Booking ID', 'Attendees', 'Open minutes', 'Approved minutes'];
    const details = [codes.campus, codes.building, codes.department, '', '2', '', '', '标准作息'];
    const file = csv([
      [...header, ...extra],
      ['LAB-07', '检测仪', 'Tester', ...details, 'B1', '2', '120', '60'],
      ['LAB-08', '校准仪', 'Calibrator', ...details, 'B2', '2', '120', '60'],
    ]);
    await w.room({ code: 'LAB-07', name: '原名称', nameEn: 'Tester', capacity: 2 });
    const preview = await previewOk(reader, 'rooms', file);
    expect(preview.ignored).toEqual(extra);
    expect(preview.rows).toMatchObject([
      { action: 'update', changes: ['name'] },
      { action: 'create' },
    ]);
    await applyOk(reader, 'rooms', file, must(preview.token));
    expect(
      await t.ctx.db.query(
        sql`select code, name, name_en from rooms where code in ('LAB-07','LAB-08') order by code`,
      ),
    ).toEqual([
      { code: 'LAB-07', name: '检测仪', name_en: 'Tester' },
      { code: 'LAB-08', name: '校准仪', name_en: 'Calibrator' },
    ]);

    // A previously downloaded English import template still accepts its original header.
    const legacy = csv([
      header.map((label) => (label === 'name' ? 'Resource name' : label)),
      ['LAB-07', '分析仪', 'Tester', ...details],
    ]);
    const oldTemplate = await previewOk(reader, 'rooms', legacy);
    expect(oldTemplate.ignored).toEqual([]);
    expect(oldTemplate.rows).toMatchObject([{ action: 'update', changes: ['name'] }]);
    await applyOk(reader, 'rooms', legacy, must(oldTemplate.token));
    expect(await t.ctx.db.one(sql`select name from rooms where code = 'LAB-07'`)).toEqual({
      name: '分析仪',
    });
  });

  it('updates the same resource with current and legacy Chinese and English headers', async () => {
    const code = 'MICROSCOPE-01';
    const id = await w.room({ code, name: '显微镜', capacity: 1 });
    for (const [headers, name] of [
      [['资源编号', '资源名称', '地点'], '光学显微镜'],
      [['房间编号', '房间名称', '楼宇'], '教学显微镜'],
      [['Resource code', 'name', 'Location'], '生物显微镜'],
      [['roomcode', 'name', 'building'], '显微镜'],
    ] as const) {
      const file = csv([[...headers], [code, name, codes.building]]);
      const preview = await previewOk(w.school, 'rooms', file);
      expect(preview.columns).toEqual(['code', 'name', 'building']);
      expect(await applyOk(w.school, 'rooms', file, must(preview.token))).toEqual({
        updated: 1,
        created: 0,
        unchanged: 0,
      });
      expect(await t.ctx.db.one(sql`select id, name from rooms where code = ${code}`)).toEqual({
        id,
        name,
      });
    }
  });

  it('rejects the whole file when a room code becomes ambiguous after preview', async () => {
    const first = await w.room({ code: 'Mix-202', name: '原房间' });
    const other = await w.room({ code: 'Stable-202', name: '未修改' });
    const file = csv([
      ['code', 'name', 'building', 'department', 'capacity', 'template'],
      ['MIX-202', '拟更新名称', codes.building, codes.department, '16', '标准作息'],
      ['Stable-202', '另一项更新', '', '', '', ''],
    ]);
    const admin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const initial = await previewOk(admin, 'rooms', file);
    expect(initial.rows.map((r) => r.action)).toEqual(['update', 'update']);

    const foreignDepartment = uuidv7();
    await t.ctx.db.query(sql`
      insert into departments (id, code, name) values (${foreignDepartment}, 'mix-test', '其他院系')`);
    await w.room({ code: 'mix-202', departmentId: foreignDepartment });
    const preview = await previewOk(admin, 'rooms', file);
    expect(preview.token).toBeNull();
    expect(preview.rows[0]).toEqual({
      line: 2,
      key: 'MIX-202',
      action: 'error',
      changes: [],
      issues: [{ code: 'AMBIGUOUS_ROOM_CODE', column: 'code', value: 'MIX-202' }],
    });
    expect(preview.rows[1]?.action).toBe('update');
    expect(errorCode(await upload(admin, 'rooms', 'apply', file, must(initial.token)))).toBe(
      'IMPORT_INVALID',
    );
    expect(
      await t.ctx.db.query(sql`
        select code, name from rooms where id in (${first}, ${other}) or code = 'MIX-202'
        order by code`),
    ).toEqual([
      { code: 'Mix-202', name: '原房间' },
      { code: 'Stable-202', name: '未修改' },
    ]);
  });

  it('only checks the department of the exact room code when case variants exist', async () => {
    const other = uuidv7();
    await t.ctx.db.query(
      sql`insert into departments (id, code, name) values (${other}, 'math', '数学系')`,
    );
    await w.room({ code: 'Case-101', name: '本院房间' });
    await w.room({ code: 'case-101', departmentId: other });
    const admin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const file = csv([
      ['code', 'name'],
      ['Case-101', '本院房间'],
    ]);
    const preview = await previewOk(admin, 'rooms', file);
    expect(await applyOk(admin, 'rooms', file, must(preview.token))).toEqual({
      unchanged: 1,
      updated: 0,
      created: 0,
    });
  });

  it('creates rooms with defaults and the template, and updates existing ones', async () => {
    for (const [code, name, nameEn] of [
      ['projector', '投影仪', 'Projector'],
      ['whiteboard', '白板', 'Whiteboard'],
    ] as const) {
      const res = await w.school.client.post(`${API}/admin/catalog/tags`, { code, name, nameEn });
      expect(res.statusCode, res.body).toBe(200);
    }
    const existing = await w.room({ name: '旧名称', capacity: 20 });
    const existingCode = must(
      await t.ctx.db.one<{ code: string }>(sql`select code from rooms where id = ${existing}`),
    ).code;
    const file = csv([
      [
        '编号',
        '名称*',
        '英文名称',
        '校区',
        '楼宇',
        '院系',
        '楼层',
        '容量（人）',
        '标签',
        '作息模板',
      ],
      [
        'IMP-101',
        '导入研讨室',
        'Imported Seminar Room',
        codes.campus,
        codes.building,
        codes.department,
        '2F',
        '16',
        '投影仪|whiteboard',
        '标准作息',
      ],
      [existingCode.toLowerCase(), '新名称', '', '', '', '', '', '24', '', ''],
    ]);
    const p = await previewOk(w.school, 'rooms', file);
    expect(p.problems).toEqual([]);
    expect(p.rows.map((r) => [r.action, r.changes, r.issues])).toEqual([
      [
        'create',
        [
          'code',
          'name',
          'nameEn',
          'campus',
          'building',
          'department',
          'floor',
          'capacity',
          'tags',
          'template',
        ],
        [],
      ],
      ['update', ['name', 'capacity'], []],
    ]);
    expect(await applyOk(w.school, 'rooms', file, must(p.token))).toEqual({
      created: 1,
      updated: 1,
      unchanged: 0,
    });

    const id = must(
      await t.ctx.db.one<{ id: string }>(sql`select id from rooms where code = 'IMP-101'`),
    ).id;
    const room = (await w.school.client.get(`${API}/admin/rooms/${id}`)).json<AdminRoomDetail>();
    expect(room).toMatchObject({
      code: 'IMP-101',
      name: '导入研讨室',
      nameEn: 'Imported Seminar Room',
      floor: '2F',
      capacity: 16,
      enabled: true,
      revision: 1,
      assignments: [{ effectiveFrom: TODAY, template: { id: w.templateId } }],
    });
    expect(room.tags.map((tag) => tag.name).sort()).toEqual(['投影仪', '白板'].sort());
    const updated = (
      await w.school.client.get(`${API}/admin/rooms/${existing}`)
    ).json<AdminRoomDetail>();
    expect(updated).toMatchObject({
      code: existingCode,
      name: '新名称',
      capacity: 24,
      revision: 2,
    });
    const audit = await t.ctx.db.query<{ action: string }>(sql`
      select action from audit_log where data->>'source' = 'import' and action like 'room.%'
        and room_id in (${id}, ${existing})
      order by id`);
    expect(audit.map((a) => a.action)).toEqual(['room.create', 'room.update']);

    // The same file again changes nothing (the template only applies to new rooms).
    const again = await previewOk(w.school, 'rooms', file);
    expect(again.counts).toEqual({ create: 0, update: 0, unchanged: 2, error: 0 });
    expect(await applyOk(w.school, 'rooms', file, must(again.token))).toEqual({
      created: 0,
      updated: 0,
      unchanged: 2,
    });
  });

  it('uses the same Unicode casing for exact matches, fallback matches and duplicate rows', async () => {
    const first = await w.room({ code: 'ÄA', name: '原房间' });
    const second = await w.room({ code: 'äa', name: '另一个房间' });
    const greek = await w.room({ code: 'ΟΣ', name: '第三个房间' });
    const file = csv([
      ['code', 'name'],
      ['ÄA', '精确匹配'],
      ['οσ', '唯一匹配'],
    ]);
    const preview = await previewOk(w.school, 'rooms', file);
    expect(preview.rows.map((r) => r.action)).toEqual(['update', 'update']);
    expect(await applyOk(w.school, 'rooms', file, must(preview.token))).toEqual({
      updated: 2,
      created: 0,
      unchanged: 0,
    });
    const stored = await t.ctx.db.query<{ code: string; name: string }>(sql`
      select code, name from rooms where id in (${first}, ${second}, ${greek})`);
    expect(Object.fromEntries(stored.map((r) => [r.code, r.name]))).toEqual({
      ÄA: '精确匹配',
      äa: '另一个房间',
      ΟΣ: '唯一匹配',
    });

    const ambiguous = await previewOk(w.school, 'rooms', csv([['code'], ['Äa']]));
    expect(ambiguous.token).toBeNull();
    expect(ambiguous.rows[0]?.issues).toEqual([
      { code: 'AMBIGUOUS_ROOM_CODE', column: 'code', value: 'Äa' },
    ]);
    const duplicate = await previewOk(w.school, 'rooms', csv([['code'], ['ÄA'], ['äa']]));
    expect(duplicate.token).toBeNull();
    expect(duplicate.rows[1]?.issues).toEqual([
      { code: 'DUPLICATE_ROW', column: 'code', value: '2' },
    ]);

    await w.room({ code: 'οσ' });
    const sigma = await previewOk(w.school, 'rooms', csv([['code'], ['Οσ']]));
    expect(sigma.token).toBeNull();
    expect(sigma.rows[0]?.issues).toEqual([
      { code: 'AMBIGUOUS_ROOM_CODE', column: 'code', value: 'Οσ' },
    ]);
    const sigmaRows = await previewOk(w.school, 'rooms', csv([['code'], ['ΟΣ'], ['οσ']]));
    expect(sigmaRows.rows[1]?.issues).toEqual([
      { code: 'DUPLICATE_ROW', column: 'code', value: '2' },
    ]);
  });

  it('checks references, permissions and required values row by row', async () => {
    const other = uuidv7();
    await t.ctx.db.query(sql`
      insert into departments (id, code, name) values (${other}, 'sci', '理学院')`);
    await t.ctx.db.query(sql`
      insert into campuses (id, code, name) values (${uuidv7()}, 'south', '南校区')`);
    const template = await w.school.client.post(`${API}/admin/templates`, {
      name: '理学院作息',
      departmentId: other,
      weekly: WEEKDAYS,
    });
    expect(template.statusCode, template.body).toBe(200);
    const foreign = await seedRoom(t.ctx.db, { ...w.catalog, departmentId: other });
    const foreignCode = must(
      await t.ctx.db.one<{ code: string }>(sql`select code from rooms where id = ${foreign}`),
    ).code;
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const { building, department } = codes;
    const header = [
      'code',
      'name',
      'campus',
      'building',
      'department',
      'capacity',
      'tags',
      'template',
    ];
    const file = csv([
      header,
      ['NEW-1', '甲', '', building, 'sci', '10', '', '标准作息'],
      ['NEW-2', '乙', '', building, department, '10', '', '理学院作息'],
      ['NEW-3', '丙', 'south', building, department, '10', '', '标准作息'],
      ['NEW-4', '丁', '', building, department, 'many', '', '标准作息'],
      ['NEW-5', '', '', '', department, '', '', ''],
      ['NEW-6', '戊', '', building, department, '10', '激光笔', '标准作息'],
      [foreignCode, '外院房间', '', '', '', '', '', ''],
      ['NEW-7', '己', '', building, department, '10', '', '标准作息'],
    ]);
    const p = await previewOk(deptAdmin, 'rooms', file);
    expect(p.token).toBeNull();
    expect(p.rows.map((r) => [r.key, r.action, r.issues.map((i) => [i.code, i.column])])).toEqual([
      ['NEW-1', 'error', [['FORBIDDEN', 'department']]],
      ['NEW-2', 'error', [['NOT_APPLICABLE', 'template']]],
      ['NEW-3', 'error', [['MISMATCH', 'building']]],
      ['NEW-4', 'error', [['INVALID', 'capacity']]],
      [
        'NEW-5',
        'error',
        [
          ['REQUIRED', 'template'],
          ['REQUIRED', 'name'],
          ['REQUIRED', 'building'],
          ['REQUIRED', 'capacity'],
        ],
      ],
      ['NEW-6', 'error', [['UNKNOWN', 'tags']]],
      [foreignCode, 'error', [['FORBIDDEN', 'code']]],
      ['NEW-7', 'create', []],
    ]);
    expect(errorCode(await upload(deptAdmin, 'rooms', 'apply', file, 'x'))).toBe('IMPORT_INVALID');
    // University administrators may import rooms of any department.
    const school = await previewOk(w.school, 'rooms', file);
    expect(school.rows[0]?.action).toBe('create');
    expect(school.rows[6]).toMatchObject({ action: 'update', changes: ['name'] });

    const user = await signIn(t);
    expect(errorCode(await upload(user, 'rooms', 'preview', file))).toBe('FORBIDDEN');
  });

  it('offers blank files with the column names', async () => {
    const rooms = await w.school.client.get(`${API}/admin/import/rooms/template.csv`);
    expect(rooms.statusCode).toBe(200);
    expect(rooms.headers['content-type']).toContain('text/csv');
    expect(rooms.body).toBe(
      '﻿资源编号,资源名称,英文名称,校区,地点,院系,楼层,容量,简介,标签,开放时段模板\r\n',
    );
    const users = await w.school.client.get(`${API}/admin/import/users/template.csv`);
    expect(users.body).toBe('﻿账号,姓名,邮箱,电话,院系\r\n');
    const form = multipart('text/csv', rooms.rawPayload, 'rooms.csv', 'spreadsheet', {
      caption: 'Blank room template',
    });
    const preview = await w.school.client.post(
      `${API}/admin/import/rooms/preview`,
      form.payload,
      form.headers,
    );
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json<ImportPreview>().problems.map((x) => x.code)).toEqual(['EMPTY_FILE']);
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    expect(errorCode(await deptAdmin.client.get(`${API}/admin/import/users/template.csv`))).toBe(
      'FORBIDDEN',
    );
  });
});
