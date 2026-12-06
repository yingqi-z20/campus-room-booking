/**
 * Capacity spot check (docs/capacity.md):
 *
 *   pnpm capacity [--rooms 5000] [--users 30000] [--bookings 200000] [--reuse]
 *                 [--requests 300] [--concurrency 8] [--api-heap <MB>] [--worker-backlog <N>]
 *
 * 1. Unless --reuse, connects to the same server's postgres maintenance database, forcibly
 *    drops the target database, recreates it, runs migrations and loads seed.sql.
 * 2. Runs the hot read paths through EXPLAIN ANALYZE: how many statements, how much database
 *    time, and any sequential scan of a large table.
 * 3. Starts the API in production mode on that database and measures key endpoints
 *    (--api-heap caps its V8 heap, as a container memory limit would).
 *
 * CAPACITY_DATABASE_URL defaults to postgres://localhost:5432/rooms_test_capacity.
 * Use a dedicated, disposable database whose name matches ^rooms_test_[a-z0-9_]+$.
 * --reuse skips rebuilding the database; the run still creates sessions and bookings.
 * Reports are overwritten in apps/api/data/capacity/.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { addDays } from '@rooms/shared';
import {
  AdminBookingsQuery,
  AdminReviewQuery,
  ApprovalQuery,
  AuditQuery,
  MyBookingsQuery,
  NotificationQuery,
  PreviewResponse,
  RoomListQuery,
  RoomReviewQuery,
  STATS_ROOM_PAGE_SIZE,
  StatsOverviewQuery,
  StatsQuery,
  UserListQuery,
} from '@rooms/shared/contracts';
import pg from 'pg';
import { loadConfig } from '../../src/config.ts';
import type { AppContext } from '../../src/context.ts';
import { Database, dialect, sql, type Queryable } from '../../src/db/client.ts';
import { runMigrations } from '../../src/db/migrate.ts';
import { randomToken, sha256Hex, uuidv7 } from '../../src/lib/ids.ts';
import { createLogger } from '../../src/log.ts';
import { createMetrics } from '../../src/metrics.ts';
import { findOptions } from '../../src/modules/assistant/service.ts';
import { listAudit } from '../../src/modules/audit/service.ts';
import { scanNoShows } from '../../src/modules/attendance/service.ts';
import { loadEvalContext } from '../../src/modules/bookings/context.ts';
import { expirePending } from '../../src/modules/bookings/expire.ts';
import { adminBookings, approvalQueue, myBookings } from '../../src/modules/bookings/queries.ts';
import { listNotifications } from '../../src/modules/notifications/service.ts';
import { adminReviews, roomReviews } from '../../src/modules/reviews/service.ts';
import { listRooms, roomCalendar } from '../../src/modules/rooms/queries.ts';
import { campusDay } from '../../src/modules/schedule/book.ts';
import { roomStats, roomStatsPage, statsOverview } from '../../src/modules/stats/service.ts';
import { listUsers } from '../../src/modules/users/service.ts';
import type { SQL } from 'drizzle-orm';

const TZ = 'Asia/Shanghai';
const PORT = 4199;
const ORIGIN = 'https://capacity.invalid';
const API_DIR = new URL('../../', import.meta.url);
const OUT_DIR = new URL('../../data/capacity/', import.meta.url);
/** A sequential scan of a table larger than this is worth a look. */
const BIG_TABLE_ROWS = 20_000;

const { values: args } = parseArgs({
  options: {
    rooms: { type: 'string', default: '5000' },
    users: { type: 'string', default: '30000' },
    bookings: { type: 'string', default: '200000' },
    requests: { type: 'string', default: '300' },
    concurrency: { type: 'string', default: '8' },
    reuse: { type: 'boolean', default: false },
    'api-heap': { type: 'string' },
    'worker-backlog': { type: 'string' },
  },
});
const count = (name: string, raw: string, max: number) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > max) throw new Error(`--${name}: 1…${max}`);
  return n;
};
const SIZE = {
  rooms: count('rooms', args.rooms, 100_000),
  users: count('users', args.users, 1_000_000),
  bookings: count('bookings', args.bookings, 5_000_000),
};
const REQUESTS = count('requests', args.requests, 100_000);
const CONCURRENCY = count('concurrency', args.concurrency, 256);
const API_HEAP_MB = args['api-heap'] ? count('api-heap', args['api-heap'], 16_384) : null;
if (args.reuse && args['worker-backlog'] !== undefined) {
  throw new Error('--worker-backlog requires a fresh seed and cannot be used with --reuse');
}
const WORKER_BACKLOG =
  args['worker-backlog'] === undefined
    ? 0
    : count('worker-backlog', args['worker-backlog'], 5_000_000);

const databaseUrl =
  process.env.CAPACITY_DATABASE_URL ?? 'postgres://localhost:5432/rooms_test_capacity';
const target = new URL(databaseUrl);
const databaseName = decodeURIComponent(target.pathname.slice(1));
if (!/^rooms_test_[a-z0-9_]+$/.test(databaseName)) {
  throw new Error(
    `refusing to use database "${databaseName}": the name must start with rooms_test_`,
  );
}
const maintenanceUrl = Object.assign(new URL(databaseUrl), { pathname: '/postgres' }).toString();

/** Generated people are u000001, u000002, …; lower numbers book more often. */
const username = (ord: number) => `u${String(ord).padStart(6, '0')}`;

const log: string[] = [];
const say = (line = '') => {
  console.log(line);
  log.push(line);
};
const ms = (n: number) => (n < 10 ? n.toFixed(1) : Math.round(n).toString());

// ---------------------------------------------------------------------------------------
// 1. Data

async function fill(today: string): Promise<void> {
  const admin = new pg.Client({ connectionString: maintenanceUrl });
  await admin.connect();
  try {
    await admin.query(`drop database if exists "${databaseName}" with (force)`);
    await admin.query(`create database "${databaseName}" template template0 encoding 'UTF8'`);
  } finally {
    await admin.end();
  }
  const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 });
  try {
    await runMigrations(pool, TZ);
    const settings = Object.entries({
      'cap.rooms': SIZE.rooms,
      'cap.users': SIZE.users,
      'cap.bookings': SIZE.bookings,
      'cap.today': today,
      'cap.past_days': 150,
      'cap.future_days': 35,
      'cap.worker_backlog': WORKER_BACKLOG,
    })
      .map(([k, v]) => `select set_config('${k}', '${String(v)}', false);`)
      .join('\n');
    const seed = readFileSync(new URL('./seed.sql', import.meta.url), 'utf8');
    const started = performance.now();
    await pool.query(`${settings}\n${seed}`);
    await pool.query('vacuum (analyze)');
    say(`数据生成与 VACUUM ANALYZE：${((performance.now() - started) / 1000).toFixed(0)} s`);
    if (WORKER_BACKLOG) {
      const { rows } = await pool.query<{ pending: number; missed: number }>(`
        select (select count(*) from bookings
                where status = 'pending' and starts_at <= app_now()) as pending,
               (select count(*) from bookings where status = 'approved' and attendance = 'expected'
                and checkin_closes_at <= app_now()) as missed`);
      const [due] = rows;
      if (due)
        say(
          `造数后已到期的待审预约有 ${due.pending} 场，已过签到期限且仍待签到的预约有 ${due.missed} 场。`,
        );
    }
  } finally {
    await pool.end();
  }
}

async function describeData(db: Database): Promise<void> {
  const rows = await db.query<{ table: string; rows: number; size: string }>(sql`
    select c.relname as table, c.reltuples::bigint as rows,
           pg_size_pretty(pg_total_relation_size(c.oid)) as size
    from pg_class c join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r' and c.reltuples > 1000
    order by c.reltuples desc`);
  const statuses = await db.query<{ status: string; n: number }>(sql`
    select status, count(*) as n from bookings group by status order by n desc`);
  const database = await db.one<{ size: string; locale: string }>(sql`
    select pg_size_pretty(pg_database_size(oid)) as size,
           concat_ws(', ', pg_encoding_to_char(encoding),
             case datlocprovider when 'c' then 'libc' when 'i' then 'icu' when 'b' then 'builtin' end,
             datlocale, 'LC_COLLATE=' || datcollate, 'LC_CTYPE=' || datctype) as locale
    from pg_database where datname = current_database()`);
  say('');
  say(`数据库区域设置：${database?.locale ?? '?'}。`);
  say('');
  say('| 表 | 行数（估计） | 含索引大小 |');
  say('| --- | ---: | ---: |');
  for (const r of rows) say(`| ${r.table} | ${r.rows.toLocaleString('en')} | ${r.size} |`);
  say('');
  const bookingCount = statuses.reduce((sum, row) => sum + row.n, 0);
  say(
    `数据库大小 ${database?.size ?? '?'}，测量前共有 ${bookingCount.toLocaleString('en')} 场预约（${statuses.map((s) => `${s.status} ${s.n.toLocaleString('en')}`).join('，')}）。`,
  );
}

// ---------------------------------------------------------------------------------------
// 2. Query plans

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

interface Explained {
  Plan: PlanNode;
  'Planning Time': number;
  'Execution Time': number;
}

interface Statement {
  text: string;
  planningMs: number;
  executionMs: number;
  seqScans: string[];
}

function walk(node: PlanNode, visit: (n: PlanNode) => void): void {
  visit(node);
  for (const child of node.Plans ?? []) walk(child, visit);
}

/** Runs every statement twice: once under EXPLAIN ANALYZE, once for real. */
class Explaining implements Queryable {
  readonly statements: Statement[];
  private readonly db: Database;
  private readonly reader: Queryable;
  private readonly big: ReadonlySet<string>;

  constructor(
    db: Database,
    big: ReadonlySet<string>,
    reader: Queryable = db,
    statements: Statement[] = [],
  ) {
    this.db = db;
    this.big = big;
    this.reader = reader;
    this.statements = statements;
  }

  readSnapshot<T>(read: (q: Queryable) => Promise<T>): Promise<T> {
    return this.db.readSnapshot((q) => read(new Explaining(this.db, this.big, q, this.statements)));
  }

  async query<T extends object>(q: SQL): Promise<T[]> {
    const result = await this.reader.one<{ 'QUERY PLAN': Explained[] }>(
      sql`explain (analyze, buffers, format json) ${q}`,
    );
    const explained = result?.['QUERY PLAN'][0];
    if (!explained) throw new Error('no plan');
    const seqScans: string[] = [];
    walk(explained.Plan, (n) => {
      const relation = n['Relation Name'];
      if (n['Node Type'] === 'Seq Scan' && relation && this.big.has(relation)) {
        const seen = (n['Actual Rows'] ?? 0) * (n['Actual Loops'] ?? 1);
        seqScans.push(
          `${relation}（${(seen + (n['Rows Removed by Filter'] ?? 0)).toLocaleString('en')} 行）`,
        );
      }
    });
    this.statements.push({
      text: dialect.sqlToQuery(q).sql.replace(/\s+/g, ' ').trim().slice(0, 160),
      planningMs: explained['Planning Time'],
      executionMs: explained['Execution Time'],
      seqScans,
    });
    return this.reader.query<T>(q);
  }

  async one<T extends object>(q: SQL): Promise<T | undefined> {
    return (await this.query<T>(q))[0];
  }
}

interface People {
  student: string;
  heavy: string;
  manager: string;
  department: string;
  school: string;
}

interface Fixtures {
  today: string;
  people: People;
  popularRoom: string;
  studyRoom: string;
  campus: string;
  projector: { id: string; code: string; name: string; nameEn: string | null };
  weekday: string;
  monday: string;
}

async function fixtures(db: Database, today: string): Promise<Fixtures> {
  const person = async (username: string) => {
    const row = await db.one<{ id: string }>(
      sql`select id from users where username = ${username}`,
    );
    if (!row) throw new Error(`no user ${username}`);
    return row.id;
  };
  const popular = await db.one<{ room_id: string }>(sql`
    select room_id from bookings group by room_id order by count(*) desc limit 1`);
  // A busy room that books without approval and opens every hour: the preview target.
  const study = await db.one<{ id: string }>(sql`
    select r.id from rooms r
    join room_template_assignments a on a.room_id = r.id
    join time_templates t on t.id = a.template_id and t.name = '全天开放'
    where r.approval_mode = 'auto' and not r.department_only
    order by (select count(*) from bookings b where b.room_id = r.id) desc limit 1`);
  const campus = await db.one<{ id: string }>(sql`select id from campuses where code = 'c1'`);
  const projector = await db.one<Fixtures['projector']>(
    sql`select id, code, name, name_en as "nameEn" from tags where code = 'projector'`,
  );
  if (!popular || !study || !campus || !projector) throw new Error('capacity data incomplete');
  let weekday = addDays(today, 1);
  while ([6, 0].includes(new Date(`${weekday}T00:00:00Z`).getUTCDay()))
    weekday = addDays(weekday, 1);
  const isoDow = ((new Date(`${today}T00:00:00Z`).getUTCDay() + 6) % 7) + 1;
  return {
    today,
    people: {
      student: await person(username(Math.ceil(SIZE.users / 2))),
      heavy: await person('u000001'),
      manager: await person('cap.mgr0001'),
      department: await person('cap.d01'),
      school: await person('cap.admin'),
    },
    popularRoom: popular.room_id,
    studyRoom: study.id,
    campus: campus.id,
    projector,
    weekday,
    monday: addDays(today, 1 - isoDow),
  };
}

interface Scenario {
  name: string;
  run: (q: Queryable & Pick<Database, 'readSnapshot'>) => Promise<unknown>;
}

/** The dashboard includes today in its default 30 campus days. */
function dashboardRange(today: string) {
  return { from: addDays(today, -29), to: today };
}

function dashboardRoomPage(today: string, page: number) {
  return {
    ...dashboardRange(today),
    sort: 'room',
    order: 'asc',
    page: String(page),
    pageSize: String(STATS_ROOM_PAGE_SIZE),
  };
}

function scenarios(ctx: AppContext, f: Fixtures): Scenario[] {
  const p = f.people;
  const month = { from: addDays(f.today, -30), to: f.today };
  const overviewQuery = StatsOverviewQuery.parse(dashboardRange(f.today));
  const previewRows = Array.from({ length: 10 }, (_, i) => ({
    roomId: f.studyRoom,
    day: addDays(f.today, 1 + i),
    start: 600,
    end: 660,
  }));
  return [
    { name: '资源目录：首页', run: (q) => listRooms(q, p.student, RoomListQuery.parse({})) },
    {
      name: '资源目录：搜索“研讨”',
      run: (q) => listRooms(q, p.student, RoomListQuery.parse({ q: '研讨' })),
    },
    {
      name: '资源目录：校区 + 30 人 + 投影',
      run: (q) =>
        listRooms(
          q,
          p.student,
          RoomListQuery.parse({ campusId: f.campus, minCapacity: '30', tagIds: f.projector.id }),
        ),
    },
    {
      name: '资源目录：按空闲时段（全校）',
      run: (q) =>
        listRooms(q, p.student, RoomListQuery.parse({ day: f.weekday, start: '810', end: '910' })),
    },
    {
      name: '资源周日历（最热门的资源）',
      run: (q) => roomCalendar(q, p.student, f.popularRoom, f.monday, 7),
    },
    {
      name: '预约预检：10 个场次',
      run: async (q) => {
        const now = (await q.one<{ now: Date }>(sql`select app_now() as now`))?.now ?? new Date();
        return loadEvalContext(q, TZ, p.student, previewRows, 4, now);
      },
    },
    {
      name: '我的预约：普通用户',
      run: (q) => myBookings(q, p.student, MyBookingsQuery.parse({})),
    },
    {
      name: '我的预约：高频用户，全部',
      run: (q) => myBookings(q, p.heavy, MyBookingsQuery.parse({ when: 'all' })),
    },
    {
      name: '资源评价（最热门的资源）',
      run: (q) => roomReviews(q, p.student, f.popularRoom, RoomReviewQuery.parse({})),
    },
    {
      name: '站内通知',
      run: (q) => listNotifications(q, p.heavy, NotificationQuery.parse({})),
    },
    {
      name: '待审批：资源管理员',
      run: (q) => approvalQueue(q, p.manager, ApprovalQuery.parse({})),
    },
    {
      name: '待审批：院系管理员',
      run: (q) => approvalQueue(q, p.department, ApprovalQuery.parse({})),
    },
    {
      name: '待审批：校级管理员',
      run: (q) => approvalQueue(q, p.school, ApprovalQuery.parse({})),
    },
    {
      name: '预约记录：院系管理员',
      run: (q) => adminBookings(q, p.department, AdminBookingsQuery.parse({})),
    },
    {
      name: '预约记录：校级，全部',
      run: (q) => adminBookings(q, p.school, AdminBookingsQuery.parse({})),
    },
    {
      name: '预约记录：校级，近 30 天',
      run: (q) => adminBookings(q, p.school, AdminBookingsQuery.parse(month)),
    },
    {
      name: '预约记录：校级，按申请人搜索',
      run: (q) => adminBookings(q, p.school, AdminBookingsQuery.parse({ q: '王子涵' })),
    },
    {
      name: '使用统计：院系，近 30 天',
      run: (q) => roomStats(q, p.department, StatsQuery.parse(month)),
    },
    {
      name: '使用统计：校级，近 30 天',
      run: (q) => roomStats(q, p.school, StatsQuery.parse(month)),
    },
    {
      name: '使用统计明细：院系，第 1 页',
      run: (q) => roomStatsPage(q, p.department, StatsQuery.parse(dashboardRoomPage(f.today, 1))),
    },
    {
      name: '使用统计明细：校级，第 2 页',
      run: (q) => roomStatsPage(q, p.school, StatsQuery.parse(dashboardRoomPage(f.today, 2))),
    },
    {
      name: '使用统计概览：院系，近 30 天',
      run: (q) => statsOverview(q, p.department, overviewQuery),
    },
    {
      name: '使用统计概览：校级，近 30 天',
      run: (q) => statsOverview(q, p.school, overviewQuery),
    },
    {
      name: '评价管理：校级',
      run: (q) => adminReviews(q, p.school, AdminReviewQuery.parse({})),
    },
    { name: '操作日志：校级', run: (q) => listAudit(q, ctx, p.school, AuditQuery.parse({})) },
    {
      name: '操作日志：院系管理员',
      run: (q) => listAudit(q, ctx, p.department, AuditQuery.parse({})),
    },
    {
      name: '用户：校级按姓名搜索',
      run: (q) => listUsers(q, p.school, UserListQuery.parse({ q: '王子涵' })),
    },
    {
      name: '预约助手：查找（不含语言模型）',
      run: (q) =>
        // The candidates the model reads (12), ranked by a keyword in the descriptions.
        findOptions(
          q,
          ctx,
          p.student,
          {
            day: f.weekday,
            attendees: 30,
            earliest: 780,
            latest: 1080,
            duration: null,
            tags: [f.projector],
            campus: null,
            keywords: ['安静'],
          },
          12,
        ),
    },
  ];
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? 0;

async function probePlans(db: Database, ctx: AppContext, f: Fixtures): Promise<unknown[]> {
  const big = new Set(
    (
      await db.query<{ relname: string }>(sql`
        select relname from pg_class where relkind = 'r' and reltuples > ${BIG_TABLE_ROWS}`)
    ).map((r) => r.relname),
  );
  const details: unknown[] = [];
  say('');
  say(
    '| 场景 | SQL 条数 | 数据库执行合计 (ms) | 最慢一条 (ms) | 进程内耗时中位数 (ms) | 大表顺序扫描 |',
  );
  say('| --- | ---: | ---: | ---: | ---: | --- |');
  for (const s of scenarios(ctx, f)) {
    const probe = new Explaining(db, big);
    await s.run(probe);
    const walls: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t0 = performance.now();
      await s.run(db);
      walls.push(performance.now() - t0);
    }
    const exec = probe.statements.reduce((a, st) => a + st.executionMs, 0);
    const slowest = Math.max(...probe.statements.map((st) => st.executionMs));
    const scans = [...new Set(probe.statements.flatMap((st) => st.seqScans))];
    say(
      `| ${s.name} | ${probe.statements.length} | ${ms(exec)} | ${ms(slowest)} | ${ms(median(walls))} | ${scans.join('；') || '无'} |`,
    );
    details.push({ scenario: s.name, wallMs: walls, statements: probe.statements });
  }
  return details;
}

async function measureWorkerJobs(ctx: AppContext) {
  const runs = [];
  say('');
  say('| 后台任务 | 轮次 | 耗时 (ms) | 处理结果 |');
  say('| --- | ---: | ---: | --- |');
  for (const [name, job] of [
    ['过期待审', () => expirePending(ctx)],
    ['爽约扫描', () => scanNoShows(ctx, { maxUsers: 500 })],
  ] as const) {
    for (let round = 1; round <= 5; round++) {
      const t0 = performance.now();
      const result = await job();
      const wallMs = performance.now() - t0;
      const summary =
        'expired' in result
          ? `${result.expired} 场失效`
          : `扫描 ${result.users} 位用户，${result.noShows} 场爽约，新增 ${result.restricted} 项限制`;
      say(`| ${name} | ${round} | ${ms(wallMs)} | ${summary} |`);
      runs.push({ name, round, wallMs, ...result });
    }
  }
  return runs;
}

// ---------------------------------------------------------------------------------------
// 3. Endpoints

interface Session {
  cookie: string;
  csrf: string;
}

async function signIn(db: Database, userId: string): Promise<Session> {
  const token = randomToken(32);
  const csrf = randomToken(24);
  await db.query(sql`
    insert into sessions (id, token_hash, user_id, csrf_token, method, ip, user_agent, expires_at)
    values (${uuidv7()}, ${sha256Hex(token)}, ${userId}, ${csrf}, 'sso', '127.0.0.1'::inet,
            'capacity-check', app_now() + interval '1 day')`);
  return { cookie: `__Secure-rooms_session=${token}`, csrf };
}

interface Call {
  method: 'GET' | 'POST';
  path: string;
  body?: unknown;
}

const BASE = `http://127.0.0.1:${PORT}/rooms/api/v1`;

async function call(session: Session, c: Call): Promise<{ status: number; text: string }> {
  const res = await fetch(`${BASE}${c.path}`, {
    method: c.method,
    headers: {
      cookie: session.cookie,
      'accept-language': 'zh-CN',
      ...(c.method === 'POST'
        ? { origin: ORIGIN, 'x-csrf-token': session.csrf, 'content-type': 'application/json' }
        : {}),
    },
    ...(c.body === undefined ? {} : { body: JSON.stringify(c.body) }),
  });
  return { status: res.status, text: await res.text() };
}

interface Timing {
  requests: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
  rps: number;
  errors: number;
  firstError: string | null;
}

function summarize(
  times: number[],
  wallMs: number,
  errors: number,
  firstError: string | null,
): Timing {
  const sorted = [...times].sort((a, b) => a - b);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
  return {
    requests: times.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: sorted.at(-1) ?? 0,
    rps: (times.length / wallMs) * 1000,
    errors,
    firstError,
  };
}

/** Closed loop: `concurrency` clients, each sending its next request when the last returns. */
async function load(
  pick: (i: number) => { session: Session; call: Call },
  requests: number,
  concurrency: number,
): Promise<Timing> {
  const times: number[] = [];
  let errors = 0;
  let firstError: string | null = null;
  let next = 0;
  const started = performance.now();
  const client = async () => {
    for (let i = next++; i < requests; i = next++) {
      const { session, call: c } = pick(i);
      const t0 = performance.now();
      const res = await call(session, c);
      times.push(performance.now() - t0);
      if (res.status !== 200) {
        errors++;
        firstError ??= `${c.method} ${c.path} → ${res.status} ${res.text.slice(0, 200)}`;
      }
    }
  };
  await Promise.all(Array.from({ length: concurrency }, client));
  return summarize(times, performance.now() - started, errors, firstError);
}

function startApi(env: NodeJS.ProcessEnv): ChildProcess {
  const child = spawn(process.execPath, ['src/main.ts'], {
    cwd: API_DIR,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr?.on('data', (chunk: Buffer) => process.stderr.write(chunk));
  return child;
}

async function waitReady(): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/rooms/readyz`);
      if (res.ok) return;
    } catch {
      // not listening yet
    }
    await sleep(250);
  }
  throw new Error('the API did not become ready');
}

const rss = (pid: number | undefined) =>
  new Promise<number>((resolve) => {
    if (pid === undefined) return resolve(0);
    const ps = spawn('ps', ['-o', 'rss=', '-p', String(pid)]);
    let out = '';
    ps.stdout.on('data', (d: Buffer) => (out += d.toString()));
    ps.on('close', () => resolve(Number(out.trim()) / 1024));
  });

async function measureEndpoints(db: Database, env: NodeJS.ProcessEnv, f: Fixtures) {
  const p = f.people;
  const as = {
    student: await signIn(db, p.student),
    heavy: await signIn(db, p.heavy),
    manager: await signIn(db, p.manager),
    department: await signIn(db, p.department),
    school: await signIn(db, p.school),
  };
  const month = `from=${addDays(f.today, -30)}&to=${f.today}`;
  const overviewPath = `/admin/stats/overview?${new URLSearchParams(dashboardRange(f.today)).toString()}`;
  const roomPagePath = (page: number) =>
    `/admin/stats/rooms?${new URLSearchParams(dashboardRoomPage(f.today, page)).toString()}`;
  const previewRows = Array.from({ length: 10 }, (_, i) => ({
    roomId: f.studyRoom,
    day: addDays(f.today, 1 + i),
    start: 600,
    end: 660,
  }));
  const endpoints: {
    name: string;
    session: Session;
    call: Call;
    mix: number;
    /** The whole school's statistics: measured with fewer requests, outside the mix. */
    heavy?: boolean;
  }[] = [
    {
      name: 'GET /auth/session',
      session: as.student,
      call: { method: 'GET', path: '/auth/session' },
      mix: 15,
    },
    {
      name: 'GET /rooms（目录首页）',
      session: as.student,
      call: { method: 'GET', path: '/rooms' },
      mix: 12,
    },
    {
      name: 'GET /rooms?q=研讨',
      session: as.student,
      call: { method: 'GET', path: `/rooms?q=${encodeURIComponent('研讨')}` },
      mix: 6,
    },
    {
      name: 'GET /rooms（校区 + 人数 + 配套设施）',
      session: as.student,
      call: {
        method: 'GET',
        path: `/rooms?campusId=${f.campus}&minCapacity=30&tagIds=${f.projector.id}`,
      },
      mix: 4,
    },
    {
      name: 'GET /rooms（按空闲时段）',
      session: as.student,
      call: { method: 'GET', path: `/rooms?day=${f.weekday}&start=810&end=910` },
      mix: 3,
    },
    {
      name: 'GET /rooms/:id/calendar',
      session: as.student,
      call: { method: 'GET', path: `/rooms/${f.popularRoom}/calendar?from=${f.monday}&days=7` },
      mix: 20,
    },
    {
      name: 'POST /bookings/preview（10 场）',
      session: as.student,
      call: {
        method: 'POST',
        path: '/bookings/preview',
        body: { rows: previewRows, attendees: 4 },
      },
      mix: 5,
    },
    {
      name: 'GET /bookings/mine',
      session: as.student,
      call: { method: 'GET', path: '/bookings/mine' },
      mix: 12,
    },
    {
      name: 'GET /bookings/mine（高频用户，全部）',
      session: as.heavy,
      call: { method: 'GET', path: '/bookings/mine?when=all' },
      mix: 3,
    },
    {
      name: 'GET /rooms/:id/reviews',
      session: as.student,
      call: { method: 'GET', path: `/rooms/${f.popularRoom}/reviews` },
      mix: 4,
    },
    {
      name: 'GET /notifications',
      session: as.heavy,
      call: { method: 'GET', path: '/notifications' },
      mix: 8,
    },
    {
      name: 'GET /admin/approvals（资源管理员）',
      session: as.manager,
      call: { method: 'GET', path: '/admin/approvals' },
      mix: 4,
    },
    {
      name: 'GET /admin/approvals（校级）',
      session: as.school,
      call: { method: 'GET', path: '/admin/approvals' },
      mix: 1,
    },
    {
      name: 'GET /admin/bookings（院系）',
      session: as.department,
      call: { method: 'GET', path: '/admin/bookings' },
      mix: 2,
    },
    {
      name: 'GET /admin/bookings（校级，全部）',
      session: as.school,
      call: { method: 'GET', path: '/admin/bookings' },
      mix: 1,
    },
    {
      name: 'GET /admin/bookings（校级，近 30 天）',
      session: as.school,
      call: { method: 'GET', path: `/admin/bookings?${month}` },
      mix: 1,
    },
    {
      name: 'GET /admin/stats（院系，近 30 天）',
      session: as.department,
      call: { method: 'GET', path: `/admin/stats?${month}` },
      mix: 0,
    },
    {
      name: 'GET /admin/stats（校级，近 30 天）',
      session: as.school,
      call: { method: 'GET', path: `/admin/stats?${month}` },
      mix: 0,
      heavy: true,
    },
    {
      name: 'GET /admin/stats/rooms（院系，第 1 页）',
      session: as.department,
      call: { method: 'GET', path: roomPagePath(1) },
      mix: 1,
    },
    {
      name: 'GET /admin/stats/rooms（校级，第 2 页）',
      session: as.school,
      call: { method: 'GET', path: roomPagePath(2) },
      mix: 0,
      heavy: true,
    },
    {
      name: 'GET /admin/stats/overview（院系，近 30 天）',
      session: as.department,
      call: { method: 'GET', path: overviewPath },
      mix: 1,
    },
    {
      name: 'GET /admin/stats/overview（校级，近 30 天）',
      session: as.school,
      call: { method: 'GET', path: overviewPath },
      mix: 0,
      heavy: true,
    },
    {
      name: 'GET /admin/reviews（校级）',
      session: as.school,
      call: { method: 'GET', path: '/admin/reviews' },
      mix: 1,
    },
    {
      name: 'GET /admin/audit（校级）',
      session: as.school,
      call: { method: 'GET', path: '/admin/audit' },
      mix: 1,
    },
    {
      name: 'GET /admin/users?q=王子涵',
      session: as.school,
      call: { method: 'GET', path: `/admin/users?q=${encodeURIComponent('王子涵')}` },
      mix: 1,
    },
  ];

  const api = startApi(env);
  const results: { name: string; timing: Timing }[] = [];
  try {
    await waitReady();
    say('');
    const schoolStatsRequests = Math.max(20, Math.floor(REQUESTS / 10));
    say(
      `读接口和预约预检各预热 20 次，再以 ${CONCURRENCY} 并发闭环测量。常规接口各 ${REQUESTS} 次，全校使用统计 ${schoolStatsRequests} 次。预约提交的次数与并发数见该行。`,
    );
    say('');
    say('| 接口 | p50 (ms) | p95 (ms) | p99 (ms) | 最大 (ms) | 吞吐 (次/秒) | 错误 |');
    say('| --- | ---: | ---: | ---: | ---: | ---: | ---: |');
    const row = (name: string, t: Timing) =>
      say(
        `| ${name} | ${ms(t.p50)} | ${ms(t.p95)} | ${ms(t.p99)} | ${ms(t.max)} | ${Math.round(t.rps)} | ${t.errors} |`,
      );
    for (const e of endpoints) {
      await load(() => e, 20, Math.min(4, CONCURRENCY));
      const timing = await load(() => e, e.heavy ? schoolStatsRequests : REQUESTS, CONCURRENCY);
      results.push({ name: e.name, timing });
      row(e.name, timing);
      if (timing.firstError) say(`  首个错误：${timing.firstError}`);
    }

    // Submitting: one free hour each in study rooms, by different people, preview first.
    const free = await db.query<{ room_id: string; day: string; start: number }>(sql`
      with candidates as (
        select r.id as room_id, (${f.today}::date + 2 + (n % 8))::text as day, (9 + n / 8 % 8) * 60 as start
        from rooms r
        join room_template_assignments a on a.room_id = r.id
        join time_templates t on t.id = a.template_id and t.name = '全天开放'
        cross join generate_series(0, 3) n
        where r.approval_mode = 'auto' and not r.department_only and r.capacity >= 2)
      select c.* from candidates c
      where not exists (select 1 from bookings b where b.room_id = c.room_id and b.day = c.day::date
                          and b.status in ('pending', 'approved')
                          and b.start_min < c.start + 60 and b.end_min > c.start)
        and not exists (select 1 from room_day_exceptions e
                         where e.room_id = c.room_id and e.day = c.day::date)
      order by c.room_id, c.day
      limit 80`);
    const submitters = await db.query<{ id: string }>(sql`
      select id from users where username like 'u%' and username > ${username(Math.ceil(SIZE.users * 0.6))}
    order by username limit ${free.length}`);
    const sessions = await Promise.all(submitters.map((u) => signIn(db, u.id)));
    const plans: { session: Session; call: Call }[] = [];
    for (const [i, slot] of free.entries()) {
      const session = sessions[i];
      if (!session) break;
      const rowIn = {
        roomId: slot.room_id,
        day: slot.day,
        start: slot.start,
        end: slot.start + 60,
      };
      const preview = await call(session, {
        method: 'POST',
        path: '/bookings/preview',
        body: { rows: [rowIn], attendees: 2 },
      });
      if (preview.status !== 200) continue;
      const row = PreviewResponse.parse(JSON.parse(preview.text)).rows[0];
      if (row?.class !== 'auto') continue;
      plans.push({
        session,
        call: {
          method: 'POST',
          path: '/bookings',
          body: {
            idempotencyKey: `capacity-${uuidv7().replace(/-/g, '')}`,
            purpose: '容量抽查',
            attendees: 2,
            rows: [{ ...rowIn, stamp: row.stamp }],
          },
        },
      });
    }
    const submitConcurrency = Math.min(4, CONCURRENCY, plans.length);
    const submit = await load((i) => plans[i] ?? plans[0]!, plans.length, submitConcurrency);
    results.push({ name: 'POST /bookings（提交 1 场）', timing: submit });
    row(`POST /bookings（提交 1 场，${plans.length} 次，${submitConcurrency} 并发）`, submit);
    if (submit.firstError) say(`  首个错误：${submit.firstError}`);

    // The fixed mix includes reads and previews. Booking submissions are timed above.
    const weighted = endpoints.flatMap((e) => Array.from({ length: e.mix }, () => e));
    const mixConcurrency = CONCURRENCY * 4;
    const mixed = await load(
      (i) => weighted[(i * 7919) % weighted.length]!,
      REQUESTS * 10,
      mixConcurrency,
    );
    say('');
    say(
      `读取和预约预检混合负载（${REQUESTS * 10} 次，${mixConcurrency} 并发，固定权重，预约提交和全校使用统计另测）：p50 ${ms(mixed.p50)} ms，p95 ${ms(mixed.p95)} ms，p99 ${ms(mixed.p99)} ms，吞吐 ${Math.round(mixed.rps)} 次/秒，错误 ${mixed.errors}。API 进程常驻内存 ${Math.round(await rss(api.pid))} MiB${API_HEAP_MB ? `（V8 老生代上限 ${API_HEAP_MB} MiB）` : ''}。`,
    );
    if (mixed.firstError) say(`  首个错误：${mixed.firstError}`);
    results.push({ name: 'mixed', timing: mixed });
  } finally {
    api.kill('SIGTERM');
  }
  return results;
}

// ---------------------------------------------------------------------------------------

async function main(): Promise<void> {
  const today = campusDay(new Date(), TZ);
  say(`# 容量抽查 ${new Date().toISOString()}`);
  say('');
  say(
    `造数参数为 ${SIZE.rooms.toLocaleString('en')} 项资源、${SIZE.users.toLocaleString('en')} 名普通用户和最多 ${SIZE.bookings.toLocaleString('en')} 场预约（相对造数日期过去 150 天至未来 35 天）。数据库为 ${databaseName}。`,
  );
  if (WORKER_BACKLOG) say(`本轮为过期待审和爽约扫描各准备最多 ${WORKER_BACKLOG} 场积压。`);
  if (!args.reuse) await fill(today);

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    USER: process.env.USER,
    TMPDIR: process.env.TMPDIR,
    NODE_ENV: 'production',
    APP_BASE_URL: `${ORIGIN}/rooms`,
    HOST: '127.0.0.1',
    PORT: String(PORT),
    DATABASE_URL: databaseUrl,
    CAMPUS_TZ: TZ,
    RATE_LIMIT_PER_MINUTE: '0',
    AUTH_LOCAL_ENABLED: 'true',
    AUTH_SSO_MODE: 'off',
    MAIL_ENABLED: 'false',
    UPLOAD_DIR: mkdtempSync(join(tmpdir(), 'rooms-capacity-')),
    ...(API_HEAP_MB ? { NODE_OPTIONS: `--max-old-space-size=${API_HEAP_MB}` } : {}),
  };
  const config = loadConfig({ ...env, LOG_LEVEL: 'warn' });
  const logger = createLogger(config, 'capacity');
  const db = new Database({
    url: databaseUrl,
    max: 10,
    applicationName: 'rooms-capacity',
    log: logger,
  });
  const ctx: AppContext = {
    config,
    db,
    log: logger,
    sso: null,
    metrics: createMetrics(db, 'worker'),
  };
  try {
    await describeData(db);
    const f = await fixtures(db, today);
    const plans = await probePlans(db, ctx, f);
    const endpoints = await measureEndpoints(db, env, f);
    const jobs = await measureWorkerJobs(ctx);
    mkdirSync(OUT_DIR, { recursive: true });
    writeFileSync(new URL('report.md', OUT_DIR), `${log.join('\n')}\n`);
    writeFileSync(
      new URL('plans.json', OUT_DIR),
      JSON.stringify({ plans, jobs, endpoints }, null, 2),
    );
    say('');
    say(`报告：${new URL('report.md', OUT_DIR).pathname}`);
  } finally {
    await db.close();
  }
}

await main();
