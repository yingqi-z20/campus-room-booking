import { addDays, mondayOf, weekday, zonedClock, type Slot, type WeeklySlots } from '@rooms/shared';
import { DEFAULT_NO_SHOW } from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { randomToken, sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { decideBookings } from '../bookings/decide.ts';
import { previewBooking, submitBooking } from '../bookings/submit.ts';

export class DemoSeedError extends Error {
  override name = 'DemoSeedError';
}

/** Deterministic pseudo-random numbers (mulberry32), so every demo looks the same. */
function prng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const slot = (h1: number, m1: number, h2: number, m2: number, label: string, labelEn?: string) => ({
  start: h1 * 60 + m1,
  end: h2 * 60 + m2,
  label,
  ...(labelEn ? { labelEn } : {}),
});

/** Class periods on weekdays (back to back within each half-day), closed at weekends. */
const PERIODS: Slot[] = [
  slot(8, 0, 9, 40, '第1-2节', 'Periods 1-2'),
  slot(9, 40, 11, 20, '第3-4节', 'Periods 3-4'),
  slot(13, 30, 15, 10, '第5-6节', 'Periods 5-6'),
  slot(15, 10, 16, 50, '第7-8节', 'Periods 7-8'),
  slot(18, 30, 20, 10, '第9-10节', 'Periods 9-10'),
];
const CLASS_WEEK: WeeklySlots = [PERIODS, PERIODS, PERIODS, PERIODS, PERIODS, [], []];

const hourly = (from: number, to: number): Slot[] =>
  Array.from({ length: to - from }, (_, i) => slot(from + i, 0, from + i + 1, 0, `${from + i}:00`));
/** Study spaces: hourly, longer on weekdays. */
const OPEN_WEEK: WeeklySlots = [
  ...Array.from({ length: 5 }, () => hourly(8, 22)),
  hourly(9, 18),
  hourly(9, 18),
];
/** Rehearsal rooms (one department): evenings and weekends. */
const ARTS_WEEK: WeeklySlots = [
  ...Array.from({ length: 5 }, () => hourly(17, 22)),
  hourly(9, 21),
  hourly(9, 21),
];

const CAMPUSES = [
  { key: 'main', code: 'main', name: '主校区', nameEn: 'Main Campus', sort: 1 },
  { key: 'east', code: 'east', name: '东校区', nameEn: 'East Campus', sort: 2 },
] as const;

const BUILDINGS = [
  { key: 'teach', campus: 'main', code: 'jx', name: '教学楼', nameEn: 'Teaching Building' },
  { key: 'lib', campus: 'main', code: 'lib', name: '图书馆', nameEn: 'Library' },
  { key: 'sci', campus: 'east', code: 'kj', name: '科技楼', nameEn: 'Science Building' },
  { key: 'arts', campus: 'east', code: 'ys', name: '艺术中心', nameEn: 'Arts Centre' },
] as const;

const DEPARTMENTS = [
  { key: 'cs', code: 'cs', name: '计算机学院', nameEn: 'School of Computing' },
  { key: 'phys', code: 'phys', name: '物理学院', nameEn: 'School of Physics' },
  { key: 'lib', code: 'library', name: '图书馆', nameEn: 'University Library' },
  { key: 'arts', code: 'arts', name: '艺术学院', nameEn: 'School of Arts' },
] as const;

const TAGS = [
  { key: 'projector', name: '投影仪', nameEn: 'Projector' },
  { key: 'whiteboard', name: '白板', nameEn: 'Whiteboard' },
  { key: 'video', name: '视频会议', nameEn: 'Video conferencing' },
  { key: 'computers', name: '电脑', nameEn: 'Computers' },
  { key: 'piano', name: '钢琴', nameEn: 'Piano' },
  { key: 'accessible', name: '无障碍', nameEn: 'Step-free access' },
] as const;

/** The term the demo runs in: eighteen teaching weeks with today in the tenth. */
export function demoTerm(today: string) {
  const firstDay = addDays(mondayOf(today), -9 * 7);
  const lastDay = addDays(firstDay, 18 * 7 - 1);
  const year = Number(firstDay.slice(0, 4));
  const month = Number(firstDay.slice(5, 7));
  if (month >= 2 && month <= 7) {
    return {
      firstDay,
      lastDay,
      name: `${year - 1}–${year} 学年春季学期`,
      nameEn: `Spring term ${year}`,
    };
  }
  const from = month >= 8 ? year : year - 1;
  return {
    firstDay,
    lastDay,
    name: `${from}–${from + 1} 学年秋季学期`,
    nameEn: `Autumn term ${from}–${String(from + 1).slice(2)}`,
  };
}

type CampusKey = (typeof CAMPUSES)[number]['key'];
type BuildingKey = (typeof BUILDINGS)[number]['key'];
type DepartmentKey = (typeof DEPARTMENTS)[number]['key'];
type TagKey = (typeof TAGS)[number]['key'];
type TemplateKey = 'class' | 'open' | 'arts';

interface RoomSpec {
  code: string;
  name: string;
  nameEn: string;
  building: BuildingKey;
  department: DepartmentKey;
  floor: string;
  capacity: number;
  tags: TagKey[];
  template: TemplateKey;
  approval: 'manual' | 'auto';
  checkin: 'none' | 'app' | 'qr';
  departmentOnly?: boolean;
  description: string;
}

const ROOMS: RoomSpec[] = [
  {
    code: 'JX-101',
    name: '多媒体教室 101',
    nameEn: 'Lecture Room 101',
    building: 'teach',
    department: 'cs',
    floor: '1F',
    capacity: 120,
    tags: ['projector', 'accessible'],
    template: 'class',
    approval: 'manual',
    checkin: 'qr',
    description: '阶梯教室，配双投影与扩音设备，适合讲座和大班课。',
  },
  {
    code: 'JX-205',
    name: '研讨教室 205',
    nameEn: 'Seminar Room 205',
    building: 'teach',
    department: 'cs',
    floor: '2F',
    capacity: 40,
    tags: ['projector', 'whiteboard'],
    template: 'class',
    approval: 'manual',
    checkin: 'app',
    description: '可移动桌椅，便于分组讨论。',
  },
  {
    code: 'JX-206',
    name: '研讨教室 206',
    nameEn: 'Seminar Room 206',
    building: 'teach',
    department: 'cs',
    floor: '2F',
    capacity: 36,
    tags: ['projector', 'whiteboard', 'video'],
    template: 'class',
    approval: 'auto',
    checkin: 'app',
    description: '配有视频会议终端，可用于线上线下结合的组会。',
  },
  {
    code: 'JX-301',
    name: '计算机实验室 301',
    nameEn: 'Computer Lab 301',
    building: 'teach',
    department: 'cs',
    floor: '3F',
    capacity: 60,
    tags: ['computers', 'projector'],
    template: 'class',
    approval: 'manual',
    checkin: 'qr',
    departmentOnly: true,
    description: '60 台工作站，仅限计算机学院师生预约。',
  },
  {
    code: 'LIB-A1',
    name: '图书馆研讨间 A1',
    nameEn: 'Library Study Room A1',
    building: 'lib',
    department: 'lib',
    floor: '3F',
    capacity: 6,
    tags: ['whiteboard'],
    template: 'open',
    approval: 'auto',
    checkin: 'app',
    description: '安静的小组讨论间，请保持音量。',
  },
  {
    code: 'LIB-A2',
    name: '图书馆研讨间 A2',
    nameEn: 'Library Study Room A2',
    building: 'lib',
    department: 'lib',
    floor: '3F',
    capacity: 8,
    tags: ['whiteboard', 'video'],
    template: 'open',
    approval: 'auto',
    checkin: 'app',
    description: '配有显示屏和视频会议设备。',
  },
  {
    code: 'LIB-A3',
    name: '图书馆研讨间 A3',
    nameEn: 'Library Study Room A3',
    building: 'lib',
    department: 'lib',
    floor: '3F',
    capacity: 4,
    tags: ['accessible'],
    template: 'open',
    approval: 'auto',
    checkin: 'app',
    description: '无障碍研讨间，靠近电梯。',
  },
  {
    code: 'LIB-B1',
    name: '图书馆报告厅',
    nameEn: 'Library Lecture Hall',
    building: 'lib',
    department: 'lib',
    floor: '1F',
    capacity: 150,
    tags: ['projector', 'video', 'accessible'],
    template: 'open',
    approval: 'manual',
    checkin: 'qr',
    description: '适合讲座、读书会和小型学术会议，需审批。',
  },
  {
    code: 'KJ-402',
    name: '物理研讨室 402',
    nameEn: 'Physics Seminar Room 402',
    building: 'sci',
    department: 'phys',
    floor: '4F',
    capacity: 24,
    tags: ['projector', 'whiteboard'],
    template: 'class',
    approval: 'manual',
    checkin: 'none',
    description: '物理学院研讨室，周一至周五开放。',
  },
  {
    code: 'KJ-410',
    name: '物理会议室 410',
    nameEn: 'Physics Meeting Room 410',
    building: 'sci',
    department: 'phys',
    floor: '4F',
    capacity: 16,
    tags: ['video', 'whiteboard'],
    template: 'class',
    approval: 'auto',
    checkin: 'none',
    description: '小型会议室，可召开课题组会议。',
  },
  {
    code: 'KJ-101',
    name: '科技楼报告厅',
    nameEn: 'Science Building Auditorium',
    building: 'sci',
    department: 'phys',
    floor: '1F',
    capacity: 200,
    tags: ['projector', 'video', 'accessible'],
    template: 'class',
    approval: 'manual',
    checkin: 'qr',
    description: '大型报告厅，需提前审批。',
  },
  {
    code: 'YS-101',
    name: '琴房 101',
    nameEn: 'Practice Room 101',
    building: 'arts',
    department: 'arts',
    floor: '1F',
    capacity: 2,
    tags: ['piano'],
    template: 'arts',
    approval: 'auto',
    checkin: 'app',
    description: '立式钢琴一台，每次最多预约 2 小时。',
  },
  {
    code: 'YS-102',
    name: '琴房 102',
    nameEn: 'Practice Room 102',
    building: 'arts',
    department: 'arts',
    floor: '1F',
    capacity: 2,
    tags: ['piano'],
    template: 'arts',
    approval: 'auto',
    checkin: 'app',
    description: '三角钢琴一台，每次最多预约 2 小时。',
  },
  {
    code: 'YS-201',
    name: '排练厅',
    nameEn: 'Rehearsal Hall',
    building: 'arts',
    department: 'arts',
    floor: '2F',
    capacity: 50,
    tags: ['piano', 'accessible'],
    template: 'arts',
    approval: 'manual',
    checkin: 'none',
    description: '木地板排练厅，适合合唱、舞蹈排练。',
  },
];

interface UserSpec {
  key: string;
  username: string;
  name: string;
  department: DepartmentKey | null;
  role?: 'school' | DepartmentKey;
  /** Made-up numbers (shown on the pages of the rooms these people manage). */
  phone?: string;
}

const USERS: UserSpec[] = [
  {
    key: 'admin',
    username: 'demo.admin',
    name: '演示 · 校级管理员',
    department: null,
    role: 'school',
  },
  {
    key: 'csAdmin',
    username: 'demo.cs',
    name: '演示 · 计算机学院管理员',
    department: 'cs',
    role: 'cs',
    phone: '010-0000 1201',
  },
  {
    key: 'librarian',
    username: 'demo.library',
    name: '演示 · 图书馆管理员',
    department: 'lib',
    phone: '010-0000 1302',
  },
  {
    key: 'teacher',
    username: 'demo.teacher',
    name: '演示 · 李老师',
    department: 'phys',
    phone: '010-0000 1403 转 12',
  },
  { key: 'alice', username: 'demo.student1', name: '演示 · 王同学', department: 'cs' },
  { key: 'bob', username: 'demo.student2', name: '演示 · 陈同学', department: 'phys' },
  { key: 'carol', username: 'demo.student3', name: '演示 · 赵同学', department: 'arts' },
  { key: 'dave', username: 'demo.student4', name: '演示 · 刘同学', department: 'cs' },
];

/** Room grants: who manages which rooms besides the department administrators. */
const GRANTS: [string, string[]][] = [
  ['librarian', ['LIB-A1', 'LIB-A2', 'LIB-A3', 'LIB-B1']],
  ['teacher', ['KJ-402', 'KJ-410']],
];

const PURPOSES = [
  '课题组组会',
  '课程小组讨论',
  '读书会',
  '论文答辩彩排',
  '社团例会',
  '考研复习',
  '项目评审',
  '学术讲座',
];
const REVIEWS: [number, string][] = [
  [5, '安静整洁，设备都好用。'],
  [4, '投影清晰，就是空调有点冷。'],
  [5, '位置方便，预约流程顺畅。'],
  [3, '桌椅有点挤，人多时不太方便。'],
  [4, ''],
  [5, '白板很大，讨论效率高。'],
  [2, '隔壁有点吵。'],
];

export interface DemoSummary {
  rooms: number;
  users: string[];
  pastBookings: number;
  upcomingBookings: number;
}

/**
 * Fills an empty database with a small, realistic campus: two campuses, four departments,
 * the current term, fourteen rooms, demo people (no passwords: they sign in through the identity provider
 * under the same username), three weeks of history and some upcoming bookings.
 */
export async function seedDemo(ctx: AppContext): Promise<DemoSummary> {
  const busy = await ctx.db.one<{ busy: boolean }>(sql`
    select exists (select 1 from rooms) or exists (select 1 from bookings)
      or exists (select 1 from time_templates) as busy`);
  if (busy?.busy) {
    throw new DemoSeedError(
      '数据库中已有资源、作息模板或预约，演示数据只能灌入空库 ' +
        '(the database already has resources, templates or bookings; demo data needs an empty one)',
    );
  }
  const random = prng(20261207);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
  const tz = ctx.config.campusTz;
  const now = (await ctx.db.one<{ now: Date }>(sql`select app_now() as now`))?.now ?? new Date();
  const today = zonedClock(now.getTime(), tz).day;
  const historyFrom = addDays(today, -28);

  const ids = {
    campus: new Map<CampusKey, string>(),
    building: new Map<BuildingKey, string>(),
    department: new Map<DepartmentKey, string>(),
    tag: new Map<TagKey, string>(),
    template: new Map<TemplateKey, string>(),
    room: new Map<string, string>(),
    user: new Map<string, string>(),
  };
  const need = <K, V>(map: Map<K, V>, key: K): V => {
    const v = map.get(key);
    if (v === undefined) throw new Error(`demo seed: missing ${String(key)}`);
    return v;
  };

  const past = await ctx.db.tx(
    async (tx) => {
      for (const c of CAMPUSES) {
        const id = uuidv7();
        ids.campus.set(c.key, id);
        await tx.query(sql`
          insert into campuses (id, code, name, name_en, sort)
          values (${id}, ${c.code}, ${c.name}, ${c.nameEn}, ${c.sort})`);
      }
      for (const [i, b] of BUILDINGS.entries()) {
        const id = uuidv7();
        ids.building.set(b.key, id);
        await tx.query(sql`
          insert into buildings (id, campus_id, code, name, name_en, sort)
          values (${id}, ${need(ids.campus, b.campus)}, ${b.code}, ${b.name}, ${b.nameEn}, ${i})`);
      }
      for (const [i, d] of DEPARTMENTS.entries()) {
        const id = uuidv7();
        ids.department.set(d.key, id);
        await tx.query(sql`
          insert into departments (id, code, name, name_en, sort)
          values (${id}, ${d.code}, ${d.name}, ${d.nameEn}, ${i})`);
      }
      for (const [i, t] of TAGS.entries()) {
        const id = uuidv7();
        ids.tag.set(t.key, id);
        await tx.query(sql`
          insert into tags (id, code, name, name_en, sort)
          values (${id}, ${t.key}, ${t.name}, ${t.nameEn}, ${i})`);
      }

      const term = demoTerm(today);
      await tx.query(sql`
        insert into terms (id, name, name_en, first_day, last_day)
        values (${uuidv7()}, ${term.name}, ${term.nameEn}, ${term.firstDay}, ${term.lastDay})`);

      for (const u of USERS) {
        const id = uuidv7();
        ids.user.set(u.key, id);
        const department = u.department ? need(ids.department, u.department) : null;
        await tx.query(sql`
          insert into users (id, username, name, phone, department_id, source)
          values (${id}, ${u.username}, ${u.name}, ${u.phone ?? null}, ${department}, 'admin')`);
        if (u.role) {
          const roleDepartment = u.role === 'school' ? null : need(ids.department, u.role);
          await tx.query(sql`
            insert into admin_roles (id, user_id, department_id)
            values (${uuidv7()}, ${id}, ${roleDepartment})`);
        }
      }
      const adminId = need(ids.user, 'admin');

      const templates: [TemplateKey, string, string, DepartmentKey | null, WeeklySlots][] = [
        ['class', '标准课时', 'Class periods', null, CLASS_WEEK],
        ['open', '全天开放', 'Open all day', null, OPEN_WEEK],
        ['arts', '艺术学院排练时段', 'Arts rehearsal hours', 'arts', ARTS_WEEK],
      ];
      for (const [key, name, nameEn, department, weekly] of templates) {
        const id = uuidv7();
        ids.template.set(key, id);
        await tx.query(sql`
          insert into time_templates (id, family_id, version, name, name_en, department_id, weekly,
                                      created_by)
          values (${id}, ${id}, 1, ${name}, ${nameEn},
                  ${department ? need(ids.department, department) : null},
                  ${JSON.stringify(weekly)}::jsonb, ${adminId})`);
      }

      for (const r of ROOMS) {
        const id = uuidv7();
        ids.room.set(r.code, id);
        const building = BUILDINGS.find((b) => b.key === r.building);
        if (!building) throw new Error(`demo seed: building ${r.building}`);
        await tx.query(sql`
          insert into rooms (id, code, name, name_en, campus_id, building_id, department_id, floor,
                             capacity, description, qr_token, approval_mode, max_advance_days,
                             max_duration_minutes, department_only, checkin_mode)
          values (${id}, ${r.code}, ${r.name}, ${r.nameEn}, ${need(ids.campus, building.campus)},
                  ${need(ids.building, r.building)}, ${need(ids.department, r.department)},
                  ${r.floor}, ${r.capacity}, ${r.description}, ${randomToken(24)}, ${r.approval},
                  ${r.template === 'open' ? 14 : 60}, ${r.template === 'arts' ? 120 : null},
                  ${r.departmentOnly ?? false}, ${r.checkin})`);
        await tx.query(sql`
          insert into room_tags (room_id, tag_id)
          select ${id}, t from unnest(${sql.param(r.tags.map((t) => need(ids.tag, t)))}::uuid[]) t`);
        await tx.query(sql`
          insert into room_template_assignments (room_id, effective_from, template_id, created_by)
          values (${id}, ${historyFrom}, ${need(ids.template, r.template)}, ${adminId})`);
      }
      for (const [userKey, codes] of GRANTS) {
        for (const code of codes) {
          await tx.query(sql`
            insert into room_grants (room_id, user_id, created_by)
            values (${need(ids.room, code)}, ${need(ids.user, userKey)}, ${adminId})`);
        }
      }
      await tx.query(sql`
        insert into audit_log (id, action, data)
        values (${uuidv7()}, 'demo.seed', ${JSON.stringify({ from: historyFrom, to: today })}::jsonb)`);
      return seedHistory(tx, { random, pick, today, historyFrom, ids, need, tz });
    },
    { lockTimeoutMs: 10_000 },
  );

  const upcoming = await seedUpcoming(ctx, { random, pick, today, ids, need });
  return {
    rooms: ROOMS.length,
    users: USERS.map((u) => u.username),
    pastBookings: past,
    upcomingBookings: upcoming,
  };
}

interface SeedState {
  random: () => number;
  pick: <T>(list: readonly T[]) => T;
  today: string;
  ids: { room: Map<string, string>; user: Map<string, string> };
  need: <K, V>(map: Map<K, V>, key: K) => V;
}

const APPLICANTS = ['alice', 'bob', 'carol', 'dave', 'teacher'];

function slotsOf(spec: RoomSpec, day: string): Slot[] {
  const week =
    spec.template === 'class' ? CLASS_WEEK : spec.template === 'open' ? OPEN_WEEK : ARTS_WEEK;
  return week[weekday(day) - 1] ?? [];
}

/** Applicants who may book the room (department-only rooms: their department's people). */
function applicantsFor(spec: RoomSpec): string[] {
  if (!spec.departmentOnly) return APPLICANTS;
  return APPLICANTS.filter((k) => USERS.find((u) => u.key === k)?.department === spec.department);
}

/** Three weeks of finished bookings, written directly (the booking rules reject the past). */
async function seedHistory(
  tx: Tx,
  s: SeedState & { historyFrom: string; tz: string },
): Promise<number> {
  const taken = new Set<string>();
  const rows: {
    id: string;
    batch: string;
    user: string;
    room: string;
    spec: RoomSpec;
    day: string;
    start: number;
    end: number;
    status: 'approved' | 'cancelled' | 'rejected';
    attendees: number;
    purpose: string;
    created: Date;
  }[] = [];
  for (let day = s.historyFrom; day < s.today; day = addDays(day, 1)) {
    for (const spec of ROOMS) {
      const slots = slotsOf(spec, day);
      if (slots.length === 0 || s.random() < 0.55) continue;
      const first = s.pick(slots);
      const key = `${spec.code}|${day}|${first.start}`;
      if (taken.has(key)) continue;
      taken.add(key);
      const user = s.pick(applicantsFor(spec));
      const roll = s.random();
      const status = roll < 0.82 ? 'approved' : roll < 0.92 ? 'cancelled' : 'rejected';
      rows.push({
        id: uuidv7(),
        batch: uuidv7(),
        user: s.need(s.ids.user, user),
        room: s.need(s.ids.room, spec.code),
        spec,
        day,
        start: first.start,
        end: first.end,
        status,
        attendees: Math.max(
          1,
          Math.min(spec.capacity, Math.round(spec.capacity * (0.2 + s.random() * 0.6))),
        ),
        purpose: s.pick(PURPOSES),
        created: new Date(Date.parse(`${addDays(day, -3)}T02:00:00Z`)),
      });
    }
  }
  if (rows.length === 0) return 0;
  const adminId = s.need(s.ids.user, 'admin');
  await tx.query(sql`
    insert into booking_batches (id, user_id, idempotency_key, request_hash, purpose, attendees,
                                 result, created_at)
    select v.batch, v.user_id, 'demo-' || v.batch::text, v.hash, v.purpose, v.attendees,
           jsonb_build_object('batchId', v.batch, 'bookingIds', jsonb_build_array(v.id),
                              'approved', 0, 'pending', 1),
           v.created
    from jsonb_to_recordset(${JSON.stringify(
      rows.map((r) => ({
        id: r.id,
        batch: r.batch,
        user_id: r.user,
        hash: sha256Hex(r.id),
        purpose: r.purpose,
        attendees: r.attendees,
        created: r.created.toISOString(),
      })),
    )}::jsonb) as v(id uuid, batch uuid, user_id uuid, hash text, purpose text, attendees int,
                   created timestamptz)`);
  await tx.query(sql`
    insert into bookings (id, batch_id, user_id, room_id, day, start_min, end_min, status,
                          attendees, decided_at, decided_by, outcome_reason, outcome_note,
                          created_at)
    select v.id, v.batch, v.user_id, v.room_id, v.day, v.start_min, v.end_min, v.status,
           v.attendees, v.created + interval '1 day',
           case when v.status = 'cancelled' then v.user_id else ${adminId}::uuid end,
           case v.status when 'cancelled' then 'user' when 'rejected' then 'manual' end,
           case when v.status = 'rejected' then '该时段已安排院系活动' end,
           v.created
    from jsonb_to_recordset(${JSON.stringify(
      rows.map((r) => ({
        id: r.id,
        batch: r.batch,
        user_id: r.user,
        room_id: r.room,
        day: r.day,
        start_min: r.start,
        end_min: r.end,
        status: r.status,
        attendees: r.attendees,
        created: r.created.toISOString(),
      })),
    )}::jsonb) as v(id uuid, batch uuid, user_id uuid, room_id uuid, day date, start_min int,
                   end_min int, status text, attendees int, created timestamptz)`);
  // Check-in records: most people came; a few did not and are left for the no-show scan.
  // Only 刘同学 (dave) misses often enough to be restricted under the default policy, so the
  // restriction can be seen while every other demo account can still book.
  const restricted = s.need(s.ids.user, 'dave');
  const misses = new Map<string, number>();
  const attendance = rows
    .filter((r) => r.status === 'approved' && r.spec.checkin !== 'none')
    .map((r) => {
      const missed = misses.get(r.user) ?? 0;
      const allowed = r.user === restricted ? Infinity : DEFAULT_NO_SHOW.threshold - 1;
      const came = s.random() < (r.user === restricted ? 0.6 : 0.88) || missed >= allowed;
      if (!came) misses.set(r.user, missed + 1);
      return { id: r.id, came };
    });
  if (attendance.length > 0) {
    await tx.query(sql`
      update bookings b set checkin_mode = r.checkin_mode,
        checkin_opens_at = b.starts_at - make_interval(mins => r.checkin_open_before),
        checkin_closes_at = b.starts_at + make_interval(mins => r.checkin_close_after),
        attendance = case when v.came then 'checked_in' else 'expected' end,
        checked_in_at = case when v.came then b.starts_at - interval '3 minutes' end
      from jsonb_to_recordset(${JSON.stringify(attendance)}::jsonb) as v(id uuid, came boolean),
           rooms r
      where b.id = v.id and r.id = b.room_id`);
  }
  const reviewed = rows
    .filter((r) => r.status === 'approved' && s.random() < 0.45)
    .filter((r) => !attendance.some((a) => a.id === r.id && !a.came))
    .map((r) => {
      const [score, body] = s.pick(REVIEWS);
      return { booking_id: r.id, user_id: r.user, room_id: r.room, score, body };
    });
  if (reviewed.length > 0) {
    await tx.query(sql`
      insert into reviews (booking_id, user_id, room_id, score, body)
      select v.booking_id, v.user_id, v.room_id, v.score, v.body
      from jsonb_to_recordset(${JSON.stringify(reviewed)}::jsonb)
        as v(booking_id uuid, user_id uuid, room_id uuid, score smallint, body text)`);
  }
  return rows.length;
}

const actorFor = (userId: string): Actor => ({
  userId,
  ip: '127.0.0.1',
  requestId: 'demo-seed',
  locale: 'zh-CN',
});

/** Upcoming bookings through the real booking flow; managers approve some of them. */
async function seedUpcoming(ctx: AppContext, s: SeedState): Promise<number> {
  const wanted: { user: string; code: string; day: string; start: number; end: number }[] = [];
  const taken = new Set<string>();
  for (let offset = 1; offset <= 12; offset++) {
    const day = addDays(s.today, offset);
    for (const spec of ROOMS) {
      const slots = slotsOf(spec, day);
      if (slots.length === 0 || s.random() < 0.7) continue;
      const first = s.pick(slots);
      const key = `${spec.code}|${day}|${first.start}`;
      if (taken.has(key)) continue;
      taken.add(key);
      wanted.push({
        user: s.pick(applicantsFor(spec)),
        code: spec.code,
        day,
        start: first.start,
        end: first.end,
      });
    }
  }
  let count = 0;
  const pendingIds: string[] = [];
  for (const w of wanted) {
    const userId = s.need(s.ids.user, w.user);
    const candidate = {
      roomId: s.need(s.ids.room, w.code),
      day: w.day,
      start: w.start,
      end: w.end,
    };
    const attendees = 1 + Math.floor(s.random() * 4);
    const preview = await previewBooking(ctx, userId, { rows: [candidate], attendees });
    const row = preview.rows[0];
    if (!row || row.class === 'blocked') continue;
    const result = await submitBooking(ctx, actorFor(userId), {
      idempotencyKey: `demo-${randomToken(12)}`,
      purpose: s.pick(PURPOSES),
      attendees,
      onlyAvailable: false,
      rows: [{ ...candidate, stamp: row.stamp }],
    });
    count += result.bookingIds.length;
    if (result.pending > 0) pendingIds.push(...result.bookingIds);
  }
  // About half of the waiting requests are approved; the rest stay for the approval queue.
  const approve = pendingIds.filter(() => s.random() < 0.5);
  if (approve.length > 0) {
    await decideBookings(ctx, actorFor(s.need(s.ids.user, 'admin')), {
      action: 'approve',
      ids: approve,
      note: null,
    });
  }
  return count;
}
