import {
  DEFAULT_CHECKIN,
  DEFAULT_RULES,
  type AdminRoomDetail,
  type BookingOut,
  type CalendarResponse,
  type RoomCodeMatches,
  type RoomDetail,
  RoomListQuery,
  type RoomPage,
  type RoomPhoto,
  type RoomReviews,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql, type Queryable } from '../src/db/client.ts';
import { randomToken } from '../src/lib/ids.ts';
import { listRooms } from '../src/modules/rooms/queries.ts';
import {
  API,
  errorCode,
  multipart,
  signIn,
  TEST_BASE,
  type SignedIn,
  type TestApp,
} from './support/app.ts';
import { seedBatch, seedCatalog } from './support/fixtures.ts';
import {
  book,
  createBookingApp,
  createWorld,
  decide,
  editOf,
  notificationsOf,
  preview,
  statusOf,
  TODAY,
  type World,
} from './support/world.ts';

let t: TestApp;
let w: World;
let user: SignedIn;

beforeAll(async () => {
  t = await createBookingApp();
  w = await createWorld(t);
  user = await signIn(t, { name: '张三' });
});
afterAll(async () => {
  await t.close();
});

async function adminRoom(client = w.school.client, id: string) {
  const res = await client.get(`${API}/admin/rooms/${id}`);
  expect(res.statusCode, res.body).toBe(200);
  return res.json<AdminRoomDetail>();
}

const png = (width: number, height: number) =>
  sharp({ create: { width, height, channels: 3, background: { r: 180, g: 40, b: 60 } } })
    .png()
    .toBuffer();

describe('room records', () => {
  it('creates rooms with default rules and the template from today', async () => {
    const tag = await w.school.client.post(`${API}/admin/catalog/tags`, {
      code: 'projector',
      name: '投影仪',
      nameEn: 'Projector',
    });
    const tagId = tag.json<{ id: string }>().id;
    const id = await w.room({
      name: '研讨室',
      nameEn: 'Seminar Room',
      capacity: 12,
      floor: '3F',
      description: '安静的小房间',
      tagIds: [tagId],
    });
    const room = await adminRoom(w.school.client, id);
    expect(room).toMatchObject({
      name: '研讨室',
      nameEn: 'Seminar Room',
      capacity: 12,
      floor: '3F',
      description: '安静的小房间',
      enabled: true,
      rules: DEFAULT_RULES,
      checkin: DEFAULT_CHECKIN,
      revision: 1,
      scheduleVersion: 0,
      canManage: true,
      canEdit: true,
      photo: null,
      rating: { average: null, count: 0 },
      upcoming: { pending: 0, approved: 0 },
      managers: [],
    });
    expect(room.tags).toEqual([
      { id: tagId, code: 'projector', name: '投影仪', nameEn: 'Projector' },
    ]);
    expect(room.assignments).toEqual([
      {
        effectiveFrom: TODAY,
        template: {
          id: w.templateId,
          familyId: w.templateId,
          version: 1,
          name: '标准作息',
          nameEn: null,
        },
      },
    ]);
    const entries = await t.ctx.db.query<{ action: string }>(
      sql`select action from audit_log where target_id = ${id}`,
    );
    expect(entries.map((e) => e.action)).toEqual(['room.create']);
  });

  it("limits room administration to the room's department", async () => {
    const other = await seedCatalog(t.ctx.db);
    const deptAdmin = await signIn(t, { adminOf: [w.catalog.departmentId] });
    const otherAdmin = await signIn(t, { adminOf: [other.departmentId] });
    const body = {
      code: `D-${randomToken(4)}`,
      name: '院系房间',
      campusId: w.catalog.campusId,
      buildingId: w.catalog.buildingId,
      departmentId: w.catalog.departmentId,
      capacity: 20,
      templateId: w.templateId,
    };
    const created = await deptAdmin.client.post(`${API}/admin/rooms`, body);
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json<{ id: string }>().id;

    for (const client of [otherAdmin.client, user.client]) {
      const res = await client.post(`${API}/admin/rooms`, { ...body, code: `X-${randomToken(4)}` });
      expect(errorCode(res)).toBe('FORBIDDEN');
    }
    const duplicate = await deptAdmin.client.post(`${API}/admin/rooms`, body);
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toMatchObject({
      error: { code: 'DUPLICATE', params: { field: 'code' } },
    });
    const wrongBuilding = await deptAdmin.client.post(`${API}/admin/rooms`, {
      ...body,
      code: `Y-${randomToken(4)}`,
      buildingId: other.buildingId,
    });
    expect(errorCode(wrongBuilding)).toBe('INVALID_REFERENCE');

    // Another department's template, and archived templates, cannot be used.
    const foreign = await otherAdmin.client.post(`${API}/admin/templates`, {
      name: '外院作息',
      departmentId: other.departmentId,
      weekly: [[{ start: 480, end: 600 }], [], [], [], [], [], []],
    });
    expect(foreign.statusCode, foreign.body).toBe(200);
    const misfit = await deptAdmin.client.post(`${API}/admin/rooms`, {
      ...body,
      code: `Z-${randomToken(4)}`,
      templateId: foreign.json<{ id: string }>().id,
    });
    expect(errorCode(misfit)).toBe('TEMPLATE_NOT_APPLICABLE');

    // Viewing: managers see the admin record but cannot edit; others are refused.
    const manager = await signIn(t, { grants: [id] });
    const managed = await adminRoom(manager.client, id);
    expect(managed).toMatchObject({ canManage: true, canEdit: false });
    expect((await adminRoom(w.school.client, id)).managers).toEqual([
      { id: manager.userId, name: manager.username, username: manager.username },
    ]);
    expect(errorCode(await user.client.get(`${API}/admin/rooms/${id}`))).toBe('FORBIDDEN');
    expect(errorCode(await otherAdmin.client.get(`${API}/admin/rooms/${id}`))).toBe('FORBIDDEN');
    const plain = await user.client.get(`${API}/rooms/${id}`);
    expect(plain.json<RoomDetail>()).toMatchObject({ canManage: false, canEdit: false });
    const edit = await manager.client.put(`${API}/admin/rooms/${id}`, editOf(managed));
    expect(errorCode(edit)).toBe('FORBIDDEN');
  });

  it('updates rooms with optimistic concurrency', async () => {
    const id = await w.room({ capacity: 40 });
    const room = await adminRoom(w.school.client, id);
    const res = await w.school.client.put(
      `${API}/admin/rooms/${id}`,
      editOf(room, { name: '改名后的房间', capacity: 45 }),
    );
    expect(res.statusCode, res.body).toBe(200);
    const updated = res.json<{ room: AdminRoomDetail; impact: unknown }>();
    expect(updated.room).toMatchObject({ name: '改名后的房间', capacity: 45, revision: 2 });
    expect(updated.impact).toEqual({ rejected: 0, revoked: 0, kept: 0 });

    const stale = await w.school.client.put(`${API}/admin/rooms/${id}`, editOf(room));
    expect(stale.statusCode).toBe(409);
    expect(errorCode(stale)).toBe('CONFLICT');

    // A department-specific template keeps the room in its department.
    const own = await w.school.client.post(`${API}/admin/templates`, {
      name: '本院作息',
      departmentId: w.catalog.departmentId,
      weekly: [[{ start: 480, end: 600 }], [], [], [], [], [], []],
    });
    const bound = await w.room({ templateId: own.json<{ id: string }>().id });
    const other = await seedCatalog(t.ctx.db);
    const move = await w.school.client.put(
      `${API}/admin/rooms/${bound}`,
      editOf(await adminRoom(w.school.client, bound), {
        campusId: other.campusId,
        buildingId: other.buildingId,
        departmentId: other.departmentId,
      }),
    );
    expect(errorCode(move)).toBe('TEMPLATE_NOT_APPLICABLE');
  });

  it('disabling a room rejects its requests and revokes or keeps approved bookings', async () => {
    for (const policy of ['revoke', 'keep'] as const) {
      const id = await w.room();
      const batch = await book(user.client, [
        { roomId: id, day: '2026-12-08', start: 480, end: 570 },
        { roomId: id, day: '2026-12-09', start: 480, end: 570 },
      ]);
      const [first, second] = batch.bookingIds as [string, string];
      expect((await decide(w.school.client, 'approve', [first])).succeeded).toBe(1);

      const room = await adminRoom(w.school.client, id);
      expect(room.upcoming).toEqual({ pending: 1, approved: 1 });
      const res = await w.school.client.put(
        `${API}/admin/rooms/${id}`,
        editOf(room, { enabled: false, approvedPolicy: policy }),
      );
      expect(res.statusCode, res.body).toBe(200);
      const { impact } = res.json<{ impact: unknown }>();
      expect(impact).toEqual(
        policy === 'revoke'
          ? { rejected: 1, revoked: 1, kept: 0 }
          : { rejected: 1, revoked: 0, kept: 1 },
      );
      expect(await statusOf(t, second)).toMatchObject({
        status: 'rejected',
        reason: 'room_disabled',
      });
      expect(await statusOf(t, first)).toMatchObject(
        policy === 'revoke'
          ? { status: 'revoked', reason: 'room_disabled' }
          : { status: 'approved', reason: null },
      );

      // Disabled rooms take no bookings and leave the public list.
      const p = await preview(user.client, [
        { roomId: id, day: '2026-12-10', start: 480, end: 570 },
      ]);
      expect(p.rows[0]?.reasons.map((r) => r.code)).toContain('ROOM_UNAVAILABLE');
      const listed = await user.client.get(`${API}/rooms?pageSize=100`);
      expect(listed.json<RoomPage>().items.map((r) => r.id)).not.toContain(id);
    }
    const types = (await notificationsOf(t, user.userId)).map((n) => n.type);
    expect(types).toEqual(
      expect.arrayContaining(['booking_approved', 'booking_rejected', 'booking_revoked']),
    );
  });
});

describe('room list and calendar', () => {
  it('continues the best Unicode name matches before applying directory filters', async () => {
    const prefix = 'a'.repeat(100);
    const nameEn = `${prefix} Straße`;
    const term = `${prefix} STRASSE`;
    const small = await w.room({ nameEn, capacity: 10 });
    const large = await w.room({ nameEn, capacity: 20 });
    const partial = await w.room({ nameEn: `${nameEn} Annex`, capacity: 40 });
    const params = new URLSearchParams({ q: term, matchResource: term, minCapacity: '15' });
    const lookup = async () => {
      const res = await user.client.get(`${API}/rooms?${params.toString()}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoomPage>().items.map((r) => r.id);
    };
    expect(await lookup()).toEqual([large]);
    params.set('minCapacity', '30');
    expect(await lookup()).toEqual([]);
    params.delete('minCapacity');
    params.delete('matchResource');
    params.set('q', nameEn);
    expect((await lookup()).sort()).toEqual([small, large, partial].sort());
  });

  it('requires the public rating before paging and counting directory matches', async () => {
    const high = await w.room();
    const low = await w.room();
    const hidden = await w.room();
    const unrated = await w.room();
    const batchId = await seedBatch(t.ctx.db, user.userId);
    // The two public averages are 4.225 (displayed as 4.23) and 3.96.
    for (const [roomId, score, firstDay, lastDay] of [
      [high, 4, 1, 31],
      [high, 5, 32, 40],
      [low, 4, 1, 24],
      [low, 3, 25, 25],
      [hidden, 5, 1, 1],
    ] as const) {
      await t.ctx.db.query(sql`
        with used as (
          insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status, attendees)
          select uuidv7(), ${batchId}, ${user.userId}, ${roomId}, ${TODAY}::date - n, 480, 570, 'approved', 1
          from generate_series(${firstDay}::int, ${lastDay}::int) n returning id, user_id, room_id
        )
        insert into reviews (booking_id, user_id, room_id, score, body, hidden)
        select id, user_id, room_id, ${score}, '', ${roomId === hidden} from used`);
    }
    const url = `${API}/rooms?ids=${[high, low, hidden, unrated].join(',')}&pageSize=1`;
    for (const [filter, total, ids] of [
      ['minRating=1&sort=ratingDesc', 2, [high]],
      ['minRating=3.96&sort=ratingDesc&page=2', 2, [low]],
      ['minRating=4', 1, [high]],
      ['minRating=4.23', 1, [high]],
      ['minRating=4.23&page=2', 1, []],
      ['minRating=4.24', 0, []],
    ] as const) {
      const res = await user.client.get(`${url}&${filter}`);
      expect(res.statusCode, res.body).toBe(200);
      const page = res.json<RoomPage>();
      expect(page.total).toEqual(total);
      expect(page.items.map((r) => r.id)).toEqual(ids);
    }
    const listed = await user.client.get(`${url}&minRating=4.23`);
    const reviews = await user.client.get(`${API}/rooms/${high}/reviews`);
    const rating = listed.json<RoomPage>().items[0]!.rating;
    expect(rating).toEqual({ average: 4.23, count: 40 });
    expect(reviews.json<RoomReviews>()).toMatchObject(rating);
  });

  it('sorts the filtered directory before paging and breaks ties in catalog order', async () => {
    const two = await w.room({ code: 'A-2', name: '北京教室', nameEn: 'Zulu', capacity: 40 });
    const ten = await w.room({ code: 'A-10', name: '上海教室', nameEn: 'Alpha', capacity: 10 });
    const padded = await w.room({ code: 'A-02', name: '北京教室', capacity: 40 });
    const url = `${API}/rooms?ids=${two},${ten},${padded}`;
    const page = async (query: string) => {
      const res = await user.client.get(`${url}&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      const { items, total } = res.json<RoomPage>();
      return { ids: items.map((r) => r.id), total };
    };
    for (const [query, ids] of [
      ['', [padded, ten, two]],
      ['sort=capacityAsc', [ten, padded, two]],
      ['sort=capacityDesc', [padded, two, ten]],
      ['sort=nameAsc', [padded, two, ten]],
      ['sort=nameDesc', [ten, padded, two]],
      ['sort=nameAsc&sortLocale=en', [ten, two, padded]],
      ['sort=nameDesc&sortLocale=en', [padded, two, ten]],
      ['sort=codeAsc', [padded, two, ten]],
      ['sort=codeDesc', [ten, padded, two]],
      ['sort=codeAsc&pageSize=1&page=2', [two]],
      ['sort=capacityDesc&pageSize=1&page=2', [two]],
      ['sort=capacityAsc&pageSize=1&page=4', []],
    ] as const) {
      expect(await page(query), query).toEqual({ ids, total: 3 });
    }
    expect(errorCode(await user.client.get(`${url}&sort=unknown`))).toBe('VALIDATION_FAILED');

    await t.ctx.db.query(sql`
      insert into room_day_exceptions (room_id, day, slots) values (${padded}, '2026-12-08', '[]')`);
    const free = 'day=2026-12-08&start=480&end=570&pageSize=1';
    expect(await page(free)).toEqual({ ids: [ten], total: 2 });
    expect(await page(`${free}&sort=capacityDesc`)).toEqual({ ids: [two], total: 2 });
    expect(await page(`${free}&sort=codeAsc&page=2`)).toEqual({ ids: [ten], total: 2 });
  });

  it('sorts all 20,001 open rooms while fetching only the requested page', async () => {
    await t.ctx.db.tx(async (tx) => {
      await tx.query(sql`savepoint large_directory`);
      const { campusId, buildingId, departmentId } = await seedCatalog(tx);
      await tx.query(sql`
        with created as (
          insert into rooms (id, code, name, campus_id, building_id, department_id, capacity, qr_token)
          select uuidv7(), 'SCALE-' || lpad(n::text, 5, '0'), '教室' || n,
                 ${campusId}, ${buildingId}, ${departmentId}, n, 'qr-scale-' || n
          from generate_series(1, 20001) n returning id
        )
        insert into room_template_assignments (room_id, effective_from, template_id)
        select id, ${TODAY}, ${w.templateId} from created`);
      const rowCounts: number[] = [];
      const measured: Queryable = {
        async query<T extends object>(statement: SQL) {
          const rows = await tx.query<T>(statement);
          rowCounts.push(rows.length);
          return rows;
        },
        one: tx.one.bind(tx),
      };
      const available = RoomListQuery.parse({
        campusId,
        day: TODAY,
        start: 500,
        end: 600,
        sort: 'capacityDesc',
        pageSize: 1,
      });
      const highest = await listRooms(measured, user.userId, available);
      expect(highest.total).toBe(20001);
      expect(highest.items.map((r) => r.capacity)).toEqual([20001]);
      for (const sort of ['codeAsc', 'nameAsc'] as const) {
        const page = await listRooms(
          measured,
          user.userId,
          RoomListQuery.parse({
            campusId,
            sort,
            page: 2,
            pageSize: 24,
          }),
        );
        expect(page.total).toBe(20001);
        expect(page.items).toHaveLength(24);
      }
      expect(Math.max(...rowCounts)).toBe(24);
      await tx.query(sql`rollback to savepoint large_directory`);
    });
  });

  it('resolves CSV spellings to an exact or uniquely case-folded bookable room', async () => {
    const lower = await w.room({ code: 'ä-room' });
    const upper = await w.room({ code: 'Ä-ROOM' });
    const street = await w.room({ code: 'Straße' });
    await w.room({ code: 'STRASSE', enabled: false });
    const res = await user.client.post(`${API}/rooms/resolve-codes`, {
      codes: ['ä-room', 'Ä-ROOM', 'Ä-room', 'STRASSE', 'unknown', 'ä-room'],
    });
    expect(res.statusCode, res.body).toBe(200);
    const matches = res.json<RoomCodeMatches>();
    expect(matches).toHaveLength(4);
    expect(
      Object.fromEntries(matches.map(({ requested, room }) => [requested, room?.id ?? null])),
    ).toEqual({
      'ä-room': lower,
      'Ä-ROOM': upper,
      'Ä-room': null,
      STRASSE: street,
    });
  });

  it('matches a 64-character room code by its fully expanded spelling', async () => {
    const code = 'ﬃ'.repeat(64);
    const requested = 'FFI'.repeat(64);
    const id = await w.room({ code });

    const resolved = await user.client.post(`${API}/rooms/resolve-codes`, { codes: [requested] });
    expect(resolved.statusCode, resolved.body).toBe(200);
    expect(resolved.json<RoomCodeMatches>()).toMatchObject([{ requested, room: { id, code } }]);

    const listed = await user.client.get(`${API}/rooms?codes=${requested}`);
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json<RoomPage>().items.map((room) => room.id)).toEqual([id]);
  });

  it('filters by text, capacity, tags, scope and free time', async () => {
    const c = await seedCatalog(t.ctx.db);
    const tag = async (code: string) =>
      (await w.school.client.post(`${API}/admin/catalog/tags`, { code, name: code })).json<{
        id: string;
      }>().id;
    const [screen, board] = [
      await tag(`screen-${randomToken(3)}`),
      await tag(`board-${randomToken(3)}`),
    ];
    const base = { campusId: c.campusId, buildingId: c.buildingId, departmentId: c.departmentId };
    const big = await w.room({
      ...base,
      code: 'L-1',
      name: '大教室',
      capacity: 120,
      tagIds: [screen],
    });
    const small = await w.room({
      ...base,
      code: 'L-2Ä',
      name: '研讨室乙',
      capacity: 10,
      tagIds: [screen, board],
    });
    const off = await w.room({
      ...base,
      code: 'L-3',
      name: '研讨室丙',
      capacity: 8,
      enabled: false,
    });

    const list = async (query: string, client = user.client) => {
      const res = await client.get(`${API}/rooms?departmentId=${c.departmentId}&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<RoomPage>();
    };
    expect((await list('')).items.map((r) => r.id)).toEqual([big, small]);
    expect((await list(`q=${encodeURIComponent('研讨')}`)).items.map((r) => r.id)).toEqual([small]);
    expect((await list('q=l-1')).items.map((r) => r.id)).toEqual([big]);
    expect((await list('minCapacity=100')).items.map((r) => r.id)).toEqual([big]);
    expect(
      (await list(`codes=${encodeURIComponent('l-2ä')},L-3,nope`)).items.map((r) => r.id),
    ).toEqual([small]);
    expect((await list(`ids=${big},${off}`)).items.map((r) => r.id)).toEqual([big]);
    expect(
      (await list(`ids=${big},${off}&scope=editable`, w.school.client)).items.map((r) => r.id),
    ).toEqual([big, off]);
    expect((await list(`tagIds=${screen},${board}`)).items.map((r) => r.id)).toEqual([small]);
    expect((await list('pageSize=1&page=2')).items.map((r) => r.id)).toEqual([small]);
    expect((await list('pageSize=1')).total).toBe(2);
    expect((await list('scope=editable', w.school.client)).items.map((r) => r.id)).toEqual([
      big,
      small,
      off,
    ]);
    expect(
      (await list('scope=editable&enabled=false', w.school.client)).items.map((r) => r.id),
    ).toEqual([off]);
    expect((await list('scope=managed')).total).toBe(0);

    // Free time: approved bookings and closed hours exclude rooms; waiting requests are
    // reported as competition. The span need not match the slots.
    const other = await signIn(t);
    const taken = await book(other.client, [
      { roomId: big, day: '2026-12-08', start: 480, end: 570 },
    ]);
    await decide(w.school.client, 'approve', taken.bookingIds);
    await book(other.client, [{ roomId: small, day: '2026-12-08', start: 480, end: 660 }]);
    const free = await list('day=2026-12-08&start=480&end=570');
    expect(free.items.map((r) => [r.id, r.availability])).toEqual([[small, { competing: 1 }]]);
    expect(
      (await list('day=2026-12-08&start=840&end=930')).items.map((r) => r.availability),
    ).toEqual([{ competing: 0 }, { competing: 0 }]);
    expect((await list('day=2026-12-12&start=480&end=570')).total).toBe(0);
    expect(
      (await list('day=2026-12-08&start=480&end=600')).items.map((r) => [r.id, r.availability]),
    ).toEqual([[small, { competing: 1 }]]);
    expect(
      (await list('day=2026-12-08&start=600&end=630')).items.map((r) => [r.id, r.availability]),
    ).toEqual([
      [big, { competing: 0 }],
      [small, { competing: 1 }],
    ]);
    expect((await list('day=2026-12-08&start=630&end=870')).total).toBe(0); // closed 11:00-14:00
    const bad = await user.client.get(`${API}/rooms?day=2026-12-08&start=480`);
    expect(errorCode(bad)).toBe('VALIDATION_FAILED');
  });

  it("shows other people's bookings anonymously, except to managers", async () => {
    const id = await w.room();
    const other = await signIn(t, { name: '李四' });
    const mine = await book(
      user.client,
      [{ roomId: id, day: '2026-12-08', start: 480, end: 570 }],
      {
        purpose: '我的组会',
      },
    );
    const theirs = await book(
      other.client,
      [{ roomId: id, day: '2026-12-09', start: 840, end: 1020 }],
      {
        purpose: '他的讲座',
        attendees: 20,
      },
    );
    await decide(w.school.client, 'approve', theirs.bookingIds);

    const calendar = async (client = user.client) => {
      const res = await client.get(`${API}/rooms/${id}/calendar?from=2026-12-07&days=7`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json<CalendarResponse>();
    };
    const seen = await calendar();
    expect(seen.days.map((d) => d.day)).toEqual([
      '2026-12-07',
      '2026-12-08',
      '2026-12-09',
      '2026-12-10',
      '2026-12-11',
      '2026-12-12',
      '2026-12-13',
    ]);
    expect(seen.days[5]).toMatchObject({ slots: [], exception: false, bookings: [] });
    expect(seen.days[1]?.slots.map((s) => [s.start, s.end])).toEqual([
      [480, 570],
      [570, 660],
      [840, 930],
      [930, 1020],
    ]);
    expect(seen.days[1]?.bookings).toEqual([
      {
        id: mine.bookingIds[0],
        start: 480,
        end: 570,
        status: 'pending',
        mine: true,
        applicant: { id: user.userId, name: '张三', username: user.username },
        purpose: '我的组会',
        attendees: 5,
      },
    ]);
    expect(seen.days[2]?.bookings).toEqual([
      {
        id: null,
        start: 840,
        end: 1020,
        status: 'approved',
        mine: false,
        applicant: null,
        purpose: null,
        attendees: null,
      },
    ]);
    const managed = await calendar(w.school.client);
    expect(managed.days[2]?.bookings[0]).toMatchObject({
      id: theirs.bookingIds[0],
      mine: false,
      applicant: { id: other.userId, name: '李四' },
      purpose: '他的讲座',
      attendees: 20,
    });
  });
});

describe('room photos and QR codes', () => {
  it('serves the current re-encoded cover to signed-in users even for a disabled room', async () => {
    const id = await w.room({ enabled: false });
    const upload = multipart('image/png', await png(1200, 900), 'cover.png', 'coverImage');
    const res = await w.school.client.put(
      `${API}/admin/rooms/${id}/photo`,
      upload.payload,
      upload.headers,
    );
    expect(res.statusCode, res.body).toBe(200);
    const { photo } = res.json<{ photo: RoomPhoto }>();
    expect(photo.thumb).toBe(`api/v1/files/${photo.id}/thumb.webp`);
    expect(photo.large).toBe(`api/v1/files/${photo.id}/large.webp`);
    expect((await adminRoom(w.school.client, id)).photo).toEqual(photo);

    const thumb = await user.client.get(`${TEST_BASE}/${photo.thumb}`);
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');
    expect(thumb.headers['cache-control']).toBe('private, no-store');
    const meta = await sharp(thumb.rawPayload).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(['webp', 480, 360]);
    const large = await sharp(
      (await user.client.get(`${TEST_BASE}/${photo.large}`)).rawPayload,
    ).metadata();
    expect([large.width, large.height]).toEqual([1200, 900]);

    const anonymous = await t.app.inject({ method: 'GET', url: `${TEST_BASE}/${photo.thumb}` });
    expect(anonymous.statusCode).toBe(401);

    const replacement = await w.school.client.put(
      `${API}/admin/rooms/${id}/photo`,
      upload.payload,
      upload.headers,
    );
    expect(replacement.statusCode, replacement.body).toBe(200);
    const cover = replacement.json<{ photo: RoomPhoto }>().photo;
    expect((await user.client.get(`${TEST_BASE}/${cover.thumb}`)).statusCode).toBe(200);
    expect((await user.client.get(`${TEST_BASE}/${photo.large}`)).statusCode).toBe(404);

    const removed = await w.school.client.del(`${API}/admin/rooms/${id}/photo`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await adminRoom(w.school.client, id)).photo).toBeNull();
    expect((await user.client.get(`${TEST_BASE}/${cover.thumb}`)).statusCode).toBe(404);
  });

  it('rejects files that are not images and editors without rights', async () => {
    const id = await w.room();
    const fake = multipart('image/png', Buffer.from('definitely not a png file'));
    const res = await w.school.client.put(
      `${API}/admin/rooms/${id}/photo`,
      fake.payload,
      fake.headers,
    );
    expect(res.statusCode).toBe(400);
    expect(errorCode(res)).toBe('INVALID_IMAGE');
    const text = multipart('text/plain', await png(10, 10));
    expect(
      errorCode(
        await w.school.client.put(`${API}/admin/rooms/${id}/photo`, text.payload, text.headers),
      ),
    ).toBe('INVALID_IMAGE');
    const json = await w.school.client.put(`${API}/admin/rooms/${id}/photo`, { file: 'x' });
    expect(errorCode(json)).toBe('UNSUPPORTED_MEDIA_TYPE');

    const manager = await signIn(t, { grants: [id] });
    const good = multipart('image/png', await png(64, 64));
    const denied = await manager.client.put(
      `${API}/admin/rooms/${id}/photo`,
      good.payload,
      good.headers,
    );
    expect(errorCode(denied)).toBe('FORBIDDEN');
    const files = await t.ctx.db.query(
      sql`select id from files where created_by = ${manager.userId}`,
    );
    expect(files).toEqual([]);
  });

  it('refuses photos over the size limit', async () => {
    const small = await createBookingApp({ UPLOAD_MAX_MB: '0.01' });
    try {
      const sw = await createWorld(small);
      const id = await sw.room();
      const noisy = await sharp(randomBytes(300 * 300 * 3), {
        raw: { width: 300, height: 300, channels: 3 },
      })
        .png()
        .toBuffer();
      expect(noisy.length).toBeGreaterThan(0.01 * 1024 * 1024);
      const upload = multipart('image/png', noisy);
      const res = await sw.school.client.put(
        `${API}/admin/rooms/${id}/photo`,
        upload.payload,
        upload.headers,
      );
      expect(res.statusCode).toBe(413);
      expect(errorCode(res)).toBe('PAYLOAD_TOO_LARGE');
    } finally {
      await small.close();
    }
  });

  it('serves the check-in QR code to managers and rotates it for editors', async () => {
    const id = await w.room();
    const manager = await signIn(t, { grants: [id] });
    const qr = async (client = w.school.client) => client.get(`${API}/admin/rooms/${id}/qr.svg`);
    const first = await qr(manager.client);
    expect(first.statusCode).toBe(200);
    expect(first.headers['content-type']).toMatch(/^image\/svg\+xml/);
    expect(first.body).toContain('<svg');
    expect(errorCode(await qr(user.client))).toBe('FORBIDDEN');

    const token = async () =>
      (await t.ctx.db.one<{ qr_token: string }>(sql`select qr_token from rooms where id = ${id}`))
        ?.qr_token;
    const before = await token();
    expect(errorCode(await manager.client.post(`${API}/admin/rooms/${id}/qr/rotate`))).toBe(
      'FORBIDDEN',
    );
    const rotated = await w.school.client.post(`${API}/admin/rooms/${id}/qr/rotate`);
    expect(rotated.statusCode, rotated.body).toBe(200);
    expect(await token()).not.toBe(before);
    expect((await qr()).body).not.toBe(first.body);
  });
});

describe('room galleries and contacts', () => {
  const addPhoto = async (client: SignedIn['client'], roomId: string) => {
    const upload = multipart('image/png', await png(64, 48));
    return client.post(`${API}/admin/rooms/${roomId}/gallery`, upload.payload, upload.headers);
  };

  it('keeps up to 8 photos besides the cover, in the order editors set', async () => {
    const id = await w.room();
    const ids: string[] = [];
    for (let i = 0; i < 8; i++) {
      const res = await addPhoto(w.school.client, id);
      expect(res.statusCode, res.body).toBe(200);
      ids.push(res.json<{ photo: { id: string } }>().photo.id);
    }
    const full = await addPhoto(w.school.client, id);
    expect(full.statusCode).toBe(409);
    expect(errorCode(full)).toBe('GALLERY_FULL');
    expect(full.json<{ error: { params: unknown } }>().error.params).toEqual({ max: 8 });

    // Everyone sees the gallery on the room page; the cover stays separate.
    const page = (await user.client.get(`${API}/rooms/${id}`)).json<RoomDetail>();
    expect(page.photo).toBeNull();
    expect(page.gallery.map((p) => p.id)).toEqual(ids);
    expect(page.gallery[0]?.thumb).toBe(`api/v1/files/${ids[0]}/thumb.webp`);
    const thumb = await user.client.get(`${TEST_BASE}/${page.gallery[0]?.thumb}`);
    expect(thumb.statusCode).toBe(200);
    expect(thumb.headers['content-type']).toBe('image/webp');

    const reversed = [...ids].reverse();
    const ordered = await w.school.client.put(`${API}/admin/rooms/${id}/gallery`, {
      fileIds: reversed,
    });
    expect(ordered.statusCode, ordered.body).toBe(200);
    expect(ordered.json<{ gallery: { id: string }[] }>().gallery.map((p) => p.id)).toEqual(
      reversed,
    );
    // An order that does not name exactly the current photos was made from stale data.
    for (const fileIds of [reversed.slice(1), [...reversed.slice(1), reversed[1]]]) {
      expect(
        errorCode(await w.school.client.put(`${API}/admin/rooms/${id}/gallery`, { fileIds })),
      ).toBe('CONFLICT');
    }

    const removed = await w.school.client.del(`${API}/admin/rooms/${id}/gallery/${ids[3]}`);
    expect(removed.statusCode, removed.body).toBe(200);
    expect((await user.client.get(`${TEST_BASE}/${page.gallery[3]?.large}`)).statusCode).toBe(404);
    expect((await adminRoom(w.school.client, id)).gallery.map((p) => p.id)).toEqual(
      reversed.filter((x) => x !== ids[3]),
    );
    expect(errorCode(await w.school.client.del(`${API}/admin/rooms/${id}/gallery/${ids[3]}`))).toBe(
      'NOT_FOUND',
    );
    // Room for one more, which goes last.
    const again = await addPhoto(w.school.client, id);
    expect(again.statusCode, again.body).toBe(200);
    const last = again.json<{ photo: { id: string } }>().photo.id;
    expect((await adminRoom(w.school.client, id)).gallery.at(-1)?.id).toBe(last);

    const actions = await t.ctx.db.query<{ action: string }>(sql`
      select action from audit_log where room_id = ${id} and action like 'room.gallery%'`);
    expect(new Set(actions.map((a) => a.action))).toEqual(
      new Set(['room.gallery_add', 'room.gallery_order', 'room.gallery_remove']),
    );
  });

  it('lets only editors change a gallery, and only its own photos', async () => {
    const id = await w.room();
    const other = await w.room();
    const manager = await signIn(t, { grants: [id] });
    expect(errorCode(await addPhoto(manager.client, id))).toBe('FORBIDDEN');
    expect(
      errorCode(await manager.client.put(`${API}/admin/rooms/${id}/gallery`, { fileIds: [] })),
    ).toBe('FORBIDDEN');
    expect(
      await t.ctx.db.query(sql`select id from files where created_by = ${manager.userId}`),
    ).toEqual([]);

    const res = await addPhoto(w.school.client, other);
    const fileId = res.json<{ photo: { id: string } }>().photo.id;
    expect(
      errorCode(await manager.client.del(`${API}/admin/rooms/${other}/gallery/${fileId}`)),
    ).toBe('FORBIDDEN');
    expect(errorCode(await w.school.client.del(`${API}/admin/rooms/${id}/gallery/${fileId}`))).toBe(
      'NOT_FOUND',
    );
    expect((await adminRoom(w.school.client, other)).gallery.map((p) => p.id)).toEqual([fileId]);
    expect(errorCode(await addPhoto(w.school.client, '018f2a4e-0000-7000-8000-000000000000'))).toBe(
      'NOT_FOUND',
    );
  });

  it('lists the room managers, or else the department administrators, with their contacts', async () => {
    const created = await w.school.client.post(`${API}/admin/catalog/departments`, {
      code: `contacts-${randomToken(4)}`,
      name: '联系测试学院',
    });
    expect(created.statusCode, created.body).toBe(200);
    const departmentId = created.json<{ id: string }>().id;
    const id = await w.room({ departmentId });
    const contacts = async () =>
      (await user.client.get(`${API}/rooms/${id}`)).json<RoomDetail>().contacts;
    // School administrators are not listed.
    expect(await contacts()).toEqual([]);

    const head = await signIn(t, { adminOf: [departmentId], name: '院系甲' });
    const saved = await head.client.patch(`${API}/me`, { phone: ' 010-1234  5678 转 801 ' });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(await contacts()).toEqual([
      {
        id: head.userId,
        name: '院系甲',
        role: 'department',
        phone: '010-1234 5678 转 801',
        email: `${head.username}@example.edu`,
      },
    ]);

    const manager = await signIn(t, { grants: [id], name: '房管乙', email: null });
    expect(await contacts()).toEqual([
      { id: manager.userId, name: '房管乙', role: 'manager', phone: null, email: null },
    ]);
    expect((await adminRoom(w.school.client, id)).contacts).toHaveLength(1);

    // A disabled manager is no one to ask: the department is again.
    await t.ctx.db.query(sql`update users set enabled = false where id = ${manager.userId}`);
    expect((await contacts()).map((c) => [c.name, c.role])).toEqual([['院系甲', 'department']]);
  });
});

describe('room rules', () => {
  it('updates rules of several rooms and re-arms check-in for upcoming bookings', async () => {
    const [a, b] = [await w.room(), await w.room()];
    const batch = await book(user.client, [{ roomId: a, day: '2026-12-08', start: 480, end: 570 }]);
    await decide(w.school.client, 'approve', batch.bookingIds);

    const res = await w.school.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [a, b],
      rules: { maxDurationMinutes: 90, departmentOnly: true },
      checkin: { mode: 'app', openBefore: 10 },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ updated: 2, approved: 0, rejected: 0 });
    const room = await adminRoom(w.school.client, b);
    expect(room.rules).toEqual({ ...DEFAULT_RULES, maxDurationMinutes: 90, departmentOnly: true });
    expect(room.checkin).toEqual({ mode: 'app', openBefore: 10, closeAfter: 15 });
    expect(room.revision).toBe(2);

    const booking = await user.client.get(`${API}/bookings/${batch.bookingIds[0]}`);
    expect(booking.json<BookingOut>().checkin).toEqual({
      mode: 'app',
      opensAt: '2026-12-07T23:50:00.000Z',
      closesAt: '2026-12-08T00:15:00.000Z',
      attendance: 'expected',
      checkedInAt: null,
    });

    const other = await seedCatalog(t.ctx.db);
    const outsider = await signIn(t, { adminOf: [other.departmentId] });
    const denied = await outsider.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [a],
      rules: { maxActiveBookings: 2 },
    });
    expect(errorCode(denied)).toBe('FORBIDDEN');
    const missing = await w.school.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [a, '00000000-0000-7000-8000-00000000dead'],
      rules: { maxActiveBookings: 2 },
    });
    expect(errorCode(missing)).toBe('NOT_FOUND');
  });

  it('switching to automatic approval settles waiting requests first come first served', async () => {
    const id = await w.room();
    const [u1, u2, u3] = [await signIn(t), await signIn(t), await signIn(t)];
    const first = await book(u1.client, [{ roomId: id, day: '2026-12-08', start: 570, end: 660 }]);
    const second = await book(u2.client, [{ roomId: id, day: '2026-12-08', start: 480, end: 660 }]);
    const third = await book(u3.client, [{ roomId: id, day: '2026-12-09', start: 840, end: 930 }]);

    const res = await w.school.client.post(`${API}/admin/rooms/rules`, {
      roomIds: [id],
      rules: { approvalMode: 'auto' },
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ updated: 1, approved: 2, rejected: 1 });
    expect((await statusOf(t, first.bookingIds[0] as string))?.status).toBe('approved');
    expect(await statusOf(t, second.bookingIds[0] as string)).toMatchObject({
      status: 'rejected',
      reason: 'superseded',
    });
    expect((await statusOf(t, third.bookingIds[0] as string))?.status).toBe('approved');
    expect((await notificationsOf(t, u2.userId)).map((n) => [n.type, n.payload.reason])).toEqual([
      ['booking_rejected', 'superseded'],
    ]);

    // From now on requests are approved at once.
    const next = await book(user.client, [{ roomId: id, day: '2026-12-10', start: 480, end: 570 }]);
    expect(next).toMatchObject({ approved: 1, pending: 0 });
  });
});
