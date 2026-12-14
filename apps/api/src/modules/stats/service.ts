import {
  addDays,
  diffDays,
  eachDay,
  mondayOf,
  weekday,
  type CsvValue,
  type Slot,
} from '@rooms/shared';
import {
  defaultOrder,
  STATS_DAILY_DAYS,
  utilizationOf,
  type ApplicantDepartment,
  type GroupStats,
  type HourCell,
  type NamedRef,
  type RoomStats,
  type RoomStatsPage,
  type SortOrder,
  type StatsFilter,
  type StatsOverview,
  type StatsResponse,
  type StatsSort,
  type UsageFigures,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { sql, type Database, type Queryable } from '../../db/client.ts';
import { roomPredicate } from '../access/access.ts';
import { dayRange } from '../bookings/queries.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { visibleReview } from '../reviews/visible.ts';
import { STATS_CSV_HEADER } from './csv-headers.ts';

type Filter = z.output<typeof StatsFilter>;

interface RoomRow {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
  enabled: boolean;
  department: RoomStats['room']['department'];
}

interface Counts {
  room_id: string;
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  cancelled: number;
  revoked: number;
  expired: number;
  checked_in: number;
  no_show: number;
  excused: number;
  decision_seconds_sum: number | null;
  decisions: number;
  waiting_hours_sum: number | null;
  waiting: number;
  rating_sum: number | null;
  ratings: number;
}

/** The raw figures of one room: its counts, opening hours and approved time (minutes). */
interface Part extends Pick<UsageFigures, 'openMinutes' | 'approvedMinutes'> {
  counts?: Counts;
}

const NO_PART: Part = { openMinutes: 0, approvedMinutes: 0 };

const CHUNK = 500;

function roomWhere(viewerId: string, f: Filter): SQL {
  const parts: SQL[] = [roomPredicate(viewerId, 'manage')];
  if (f.campusId) parts.push(sql`r.campus_id = ${f.campusId}`);
  if (f.departmentId) parts.push(sql`r.department_id = ${f.departmentId}`);
  if (f.roomId) parts.push(sql`r.id = ${f.roomId}`);
  return sql.join(parts, sql` and `);
}

const ROOM_FIELDS = sql`r.id, r.code, r.name, r.name_en, r.enabled,
  json_build_object('id', d.id, 'code', d.code, 'name', d.name, 'nameEn', d.name_en) as department`;
const ROOM_FROM = sql`from rooms r join departments d on d.id = r.department_id`;
const ROOM_SELECT = sql`select ${ROOM_FIELDS} ${ROOM_FROM}`;
const CATALOG_KEYS = sql`d.sort, d.code, r.code, r.id`;
const ROOM_ORDER = sql`order by ${CATALOG_KEYS}`;
const MANUAL_DECISION = sql`b.decided_by is not null and b.status in ('approved', 'rejected')
  and b.outcome_reason is distinct from 'superseded'`;
const SECONDS_PER_TENTH_HOUR = 360;
const DECISION_SECONDS = sql`sum(extract(epoch from b.decided_at - b.created_at))
  filter (where ${MANUAL_DECISION})`;
const DECISIONS = sql`count(*) filter (where ${MANUAL_DECISION})`;

/** A day, or a campus week cut to the period. */
interface Bucket {
  from: string;
  to: string;
}

/**
 * How the overview charts the period: day by day up to `STATS_DAILY_DAYS` days, else by
 * campus week (Monday to Sunday), the first and last week cut to the period.
 */
export function trendBuckets(
  from: string,
  to: string,
): { interval: 'day' | 'week'; buckets: Bucket[] } {
  if (diffDays(from, to) < STATS_DAILY_DAYS) {
    return { interval: 'day', buckets: eachDay(from, to).map((day) => ({ from: day, to: day })) };
  }
  const buckets: Bucket[] = [];
  for (let start = from; start <= to;) {
    const sunday = addDays(mondayOf(start), 6);
    const end = sunday < to ? sunday : to;
    buckets.push({ from: start, to: end });
    start = addDays(end, 1);
  }
  return { interval: 'week', buckets };
}

/**
 * Where the overview adds up opening hours and approved time while resolving schedules.
 * Totals are grouped by trend bucket, and by weekday and hour. Everything is indexed by the
 * position of a day in the period, so the loop over rooms and days looks nothing up by key.
 */
interface Spread {
  dates: readonly string[];
  dayIndex: ReadonlyMap<string, number>;
  /** The trend bucket of each day. */
  bucket: Uint16Array;
  /** The first hour cell of each day's weekday: (weekday − 1) × 24. */
  hourBase: Uint8Array;
  /** Minutes by trend bucket (5,000 rooms over a year exceed 32 bits). */
  open: Float64Array;
  used: Float64Array;
  /** Minutes by weekday and hour: 7 × 24 cells, Monday 00:00 first. */
  cellOpen: Float64Array;
  cellUsed: Float64Array;
}

function newSpread(dates: readonly string[], buckets: readonly Bucket[]): Spread {
  const bucket = new Uint16Array(dates.length);
  const hourBase = new Uint8Array(dates.length);
  for (let i = 0, b = 0; i < dates.length; i++) {
    const day = dates[i] as string;
    while (b < buckets.length - 1 && day > (buckets[b]?.to ?? day)) b++;
    bucket[i] = b;
    hourBase[i] = (weekday(day) - 1) * 24;
  }
  return {
    dates,
    dayIndex: new Map(dates.map((day, i) => [day, i])),
    bucket,
    hourBase,
    open: new Float64Array(buckets.length),
    used: new Float64Array(buckets.length),
    cellOpen: new Float64Array(7 * 24),
    cellUsed: new Float64Array(7 * 24),
  };
}

/** Adds the minutes of [start, end) to the hour cells of a day, `base` being its first. */
function addHours(cells: Float64Array, base: number, start: number, end: number, weight = 1): void {
  for (let h = Math.floor(start / 60); h * 60 < end; h++) {
    const i = base + h;
    cells[i] = (cells[i] ?? 0) + weight * (Math.min(end, h * 60 + 60) - Math.max(start, h * 60));
  }
}

/** Count the day's opening for one room and add it to the charts for `weight` rooms. */
function opening(slots: readonly Slot[], spread: Spread | undefined, day: number, weight: number) {
  let minutes = 0;
  for (const slot of slots) {
    minutes += slot.end - slot.start;
    if (spread) addHours(spread.cellOpen, spread.hourBase[day] ?? 0, slot.start, slot.end, weight);
  }
  if (spread) {
    const bucket = spread.bucket[day] ?? 0;
    spread.open[bucket] = (spread.open[bucket] ?? 0) + minutes * weight;
  }
  return minutes;
}

/** Add the booking aggregates only for the resources whose full figures are needed. */
async function loadCounts(
  q: Queryable,
  ids: readonly string[],
  f: Filter,
  parts: ReadonlyMap<string, Part>,
): Promise<void> {
  if (!ids.length) return;
  const days = sql.join(dayRange(f.from, f.to), sql` and `);
  const rows = await q.query<Counts>(sql`
    select b.room_id, count(*)::int as total,
           count(*) filter (where b.status = 'pending')::int as pending,
           count(*) filter (where b.status = 'approved')::int as approved,
           count(*) filter (where b.status = 'rejected')::int as rejected,
           count(*) filter (where b.status = 'cancelled')::int as cancelled,
           count(*) filter (where b.status = 'revoked')::int as revoked,
           count(*) filter (where b.status = 'expired')::int as expired,
           count(*) filter (where b.status = 'approved' and b.attendance = 'checked_in')::int as checked_in,
           count(*) filter (where b.status = 'approved' and b.attendance = 'no_show')::int as no_show,
           count(*) filter (where b.status = 'approved' and b.attendance = 'excused')::int as excused,
           ${DECISION_SECONDS} as decision_seconds_sum, ${DECISIONS}::int as decisions,
           sum(extract(epoch from app_now() - b.created_at) / 3600)
             filter (where b.status = 'pending') as waiting_hours_sum,
           count(*) filter (where b.status = 'pending')::int as waiting,
           sum(v.score) as rating_sum,
           count(v.score)::int as ratings
    from bookings b
    left join reviews v on v.booking_id = b.id and v.room_id = any(${sql.param(ids)}::uuid[])
      and ${visibleReview('v', 'b')}
    where b.room_id = any(${sql.param(ids)}::uuid[]) and ${days}
    group by b.room_id`);
  for (const row of rows) {
    const part = parts.get(row.room_id);
    if (part) part.counts = row;
  }
}

/** Opening and approved minutes for one batch, also accumulated in the overview's charts. */
async function loadMinutes(
  q: Queryable,
  ids: readonly string[],
  f: Filter,
  parts: Map<string, Part>,
  spread?: Spread,
): Promise<void> {
  const days = sql.join(dayRange(f.from, f.to), sql` and `);
  const [approved, book] = await Promise.all([
    q.query<{ room_id: string; day: string; start_min: number; end_min: number }>(sql`
      select b.room_id, b.day, b.start_min, b.end_min from bookings b
      where b.room_id = any(${sql.param(ids)}::uuid[]) and ${days} and b.status = 'approved'`),
    loadScheduleBook(q, ids, f.from, f.to),
  ]);
  const takenByRoom = new Map<string, typeof approved>();
  for (const b of approved) {
    const bookings = takenByRoom.get(b.room_id);
    if (bookings) bookings.push(b);
    else takenByRoom.set(b.room_id, [b]);
  }
  const groups = new Map<string, [string, ...string[]]>();
  for (const id of ids) {
    const key = book.regularScheduleKey(id, f.from);
    const group = groups.get(key);
    if (group) group.push(id);
    else groups.set(key, [id]);
  }
  const dates = spread?.dates ?? eachDay(f.from, f.to);
  for (const group of groups.values()) {
    const representative = group[0];
    let regular = 0;
    for (let i = 0; i < dates.length; i++) {
      regular += opening(book.regular(representative, dates[i] as string), spread, i, group.length);
    }
    for (const id of group) {
      let open = regular;
      for (const day of book.exceptionDays(id)) {
        const i = spread?.dayIndex.get(day) ?? 0;
        open -= opening(book.regular(id, day), spread, i, -1);
        open += opening(book.slots(id, day), spread, i, 1);
      }
      let used = 0;
      for (const b of takenByRoom.get(id) ?? []) {
        const i = spread?.dayIndex.get(b.day) ?? 0;
        const bucket = spread?.bucket[i] ?? 0;
        for (const s of book.slots(id, b.day)) {
          const start = Math.max(s.start, b.start_min);
          const end = Math.min(s.end, b.end_min);
          if (end <= start) continue;
          used += end - start;
          if (spread) {
            spread.used[bucket] = (spread.used[bucket] ?? 0) + end - start;
            addHours(spread.cellUsed, spread.hourBase[i] ?? 0, start, end);
          }
        }
      }
      parts.set(id, { openMinutes: open, approvedMinutes: used });
    }
  }
}

/** Bound the approved spans and schedules held in memory at once. */
async function minutesOf(
  q: Queryable,
  ids: readonly string[],
  f: Filter,
  spread?: Spread,
): Promise<Map<string, Part>> {
  const parts = new Map<string, Part>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    await loadMinutes(q, ids.slice(i, i + CHUNK), f, parts, spread);
  }
  return parts;
}

async function partsOf(q: Queryable, ids: readonly string[], f: Filter, spread?: Spread) {
  const parts = await minutesOf(q, ids, f, spread);
  await loadCounts(q, ids, f, parts);
  return parts;
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;
const csvPercent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 1 });

/** Round the mean once, in tenths of an hour, as in the decision sort. */
function meanDecisionHours(seconds: number, decisions: number): number | null {
  if (decisions === 0) return null;
  return Math.floor(seconds / (decisions * SECONDS_PER_TENTH_HOUR) + 0.5) / 10;
}

function toFigures(parts: Iterable<Part>): UsageFigures {
  const list = [...parts];
  const sum = (pick: (c: Counts) => number | null) =>
    list.reduce((a, p) => a + (p.counts ? (pick(p.counts) ?? 0) : 0), 0);
  const open = list.reduce((a, p) => a + p.openMinutes, 0);
  const used = list.reduce((a, p) => a + p.approvedMinutes, 0);
  const decisions = sum((c) => c.decisions);
  const waiting = sum((c) => c.waiting);
  const ratings = sum((c) => c.ratings);
  return {
    bookings: {
      total: sum((c) => c.total),
      pending: sum((c) => c.pending),
      approved: sum((c) => c.approved),
      rejected: sum((c) => c.rejected),
      cancelled: sum((c) => c.cancelled),
      revoked: sum((c) => c.revoked),
      expired: sum((c) => c.expired),
    },
    openMinutes: open,
    approvedMinutes: used,
    utilization: open > 0 ? round(used / open, 4) : null,
    attendance: {
      checkedIn: sum((c) => c.checked_in),
      noShow: sum((c) => c.no_show),
      excused: sum((c) => c.excused),
    },
    decisionHours: meanDecisionHours(
      sum((c) => c.decision_seconds_sum),
      decisions,
    ),
    waitingHours: waiting > 0 ? round(sum((c) => c.waiting_hours_sum) / waiting, 1) : null,
    rating: {
      average: ratings > 0 ? round(sum((c) => c.rating_sum) / ratings, 2) : null,
      count: ratings,
    },
  };
}

function toRoomStats(room: RoomRow, part: Part): RoomStats {
  return {
    room: {
      id: room.id,
      code: room.code,
      name: room.name,
      nameEn: room.name_en,
      department: room.department,
      enabled: room.enabled,
    },
    ...toFigures([part]),
  };
}

/** The figure a list sorted by `sort` compares; null when a room has none. */
const RANK: Record<
  Exclude<StatsSort, 'room' | 'utilization'>,
  (s: UsageFigures) => number | null
> = {
  requests: (s) => s.bookings.total,
  approved: (s) => s.bookings.approved,
  noShow: (s) => s.attendance.noShow,
  decision: (s) => s.decisionHours,
  rating: (s) => s.rating.average,
};

/**
 * Rooms (given in catalog order) ordered by `sort`. Rooms without the figure come last either
 * way, and rooms with equal figures stay in catalog order.
 */
function sortRooms(
  rooms: RoomRow[],
  parts: ReadonlyMap<string, Part>,
  sort: StatsSort,
  order: SortOrder,
): RoomRow[] {
  if (sort === 'room') return order === 'asc' ? rooms : rooms.toReversed();
  const rank = sort === 'utilization' ? utilizationOf : (p: Part) => RANK[sort](toFigures([p]));
  const ranked = rooms.map((room) => ({ room, value: rank(parts.get(room.id) ?? NO_PART) }));
  const sign = order === 'asc' ? 1 : -1;
  ranked.sort(({ value: x }, { value: y }) => {
    if (x === null || y === null) return (x === null ? 1 : 0) - (y === null ? 1 : 0);
    return (x - y) * sign;
  });
  return ranked.map((r) => r.room);
}

type RoomStatsQuery = Filter & {
  page: number;
  pageSize: number;
  sort?: StatsSort;
  order?: SortOrder;
};

/** Totals and utilization rankings require opening hours for every matching resource. */
async function rankedPage(
  q: Queryable,
  viewerId: string,
  query: RoomStatsQuery,
  countScope: 'all' | 'page',
) {
  const all = await q.query<RoomRow>(
    sql`${ROOM_SELECT} where ${roomWhere(viewerId, query)} ${ROOM_ORDER}`,
  );
  const ids = all.map((r) => r.id);
  const parts =
    countScope === 'all' ? await partsOf(q, ids, query) : await minutesOf(q, ids, query);
  const sort = query.sort ?? 'room';
  const start = (query.page - 1) * query.pageSize;
  const rooms = sortRooms(all, parts, sort, query.order ?? defaultOrder(sort)).slice(
    start,
    start + query.pageSize,
  );
  if (countScope === 'page') {
    await loadCounts(
      q,
      rooms.map((r) => r.id),
      query,
      parts,
    );
  }
  const items = rooms.map((r) => toRoomStats(r, parts.get(r.id) ?? NO_PART));
  return { items, total: all.length, parts };
}

/** The original stats response includes totals across every page in the same snapshot. */
export async function roomStats(
  db: Pick<Database, 'readSnapshot'>,
  viewerId: string,
  query: RoomStatsQuery,
): Promise<StatsResponse> {
  const { items, total, parts } = await db.readSnapshot((q) =>
    rankedPage(q, viewerId, query, 'all'),
  );
  return {
    items,
    total,
    page: query.page,
    pageSize: query.pageSize,
    from: query.from,
    to: query.to,
    totals: toFigures(parts.values()),
  };
}

/** The dashboard already has totals. Only utilization needs every matching schedule. */
export function roomStatsPage(
  db: Pick<Database, 'readSnapshot'>,
  viewerId: string,
  query: RoomStatsQuery,
): Promise<RoomStatsPage> {
  return db.readSnapshot((q) => readRoomStatsPage(q, viewerId, query));
}

/** Scale the means exactly as in toFigures before comparing them; ties retain catalog order. */
const BOOKING_RANK: Record<Exclude<StatsSort, 'room' | 'utilization'>, SQL> = {
  requests: sql`count(b.id)`,
  approved: sql`count(*) filter (where b.status = 'approved')`,
  noShow: sql`count(*) filter (where b.status = 'approved' and b.attendance = 'no_show')`,
  decision: sql`floor(coalesce(${DECISION_SECONDS}, 0)::float8
    / nullif(${DECISIONS} * ${SECONDS_PER_TENTH_HOUR}, 0) + 0.5)`,
  rating: sql`floor(sum(v.score)::float8 / nullif(count(v.score), 0) * 100 + 0.5)`,
};

function pageSource(
  where: SQL,
  query: RoomStatsQuery,
  sort: Exclude<StatsSort, 'utilization'>,
): SQL {
  if (sort === 'room') {
    const order =
      query.order === 'desc'
        ? sql`order by d.sort desc, d.code desc, r.code desc, r.id desc`
        : ROOM_ORDER;
    return sql`${ROOM_FROM} where ${where} ${order}`;
  }
  const days = sql.join(dayRange(query.from, query.to), sql` and `);
  const reviews =
    sort === 'rating'
      ? sql`left join reviews v on v.booking_id = b.id and v.room_id = r.id and ${visibleReview('v', 'b')}`
      : sql``;
  const direction = query.order === 'asc' ? sql`asc` : sql`desc`;
  return sql`${ROOM_FROM}
    left join bookings b on b.room_id = r.id and ${days}
    ${reviews}
    where ${where} group by r.id, d.id
    order by ${BOOKING_RANK[sort]} ${direction} nulls last, ${CATALOG_KEYS}`;
}

async function readRoomStatsPage(
  q: Queryable,
  viewerId: string,
  query: RoomStatsQuery,
): Promise<RoomStatsPage> {
  const { page, pageSize, sort = 'room' } = query;
  if (sort === 'utilization') {
    const { items, total } = await rankedPage(q, viewerId, query, 'page');
    return { items, total, page, pageSize };
  }
  const offset = (page - 1) * pageSize;
  const where = roomWhere(viewerId, query);
  const rows = await q.query<RoomRow & { total: number }>(sql`
    select ${ROOM_FIELDS}, count(*) over () as total ${pageSource(where, query, sort)}
    limit ${pageSize} offset ${offset}`);
  let total = rows[0]?.total ?? 0;
  if (!rows.length && offset > 0) {
    const count = await q.one<{ total: number }>(
      sql`select count(*) as total from rooms r where ${where}`,
    );
    total = count?.total ?? 0;
  }
  const parts = await partsOf(
    q,
    rows.map((r) => r.id),
    query,
  );
  const items = rows.map((r) => toRoomStats(r, parts.get(r.id) ?? NO_PART));
  return { items, total, page, pageSize };
}

/** Departments or buildings by id, in catalog order. */
async function namedRefs(
  q: Queryable,
  table: 'departments' | 'buildings',
  ids: Iterable<string>,
): Promise<NamedRef[]> {
  const list = [...new Set(ids)];
  if (list.length === 0) return [];
  const rows = await q.query<{ id: string; code: string; name: string; name_en: string | null }>(
    sql`select id, code, name, name_en from ${sql.raw(table)}
        where id = any(${sql.param(list)}::uuid[]) order by sort, code, id`,
  );
  return rows.map((r) => ({ id: r.id, code: r.code, name: r.name, nameEn: r.name_en }));
}

/** The figures of the rooms of each group (`refs` in the order wanted) that has any. */
function groupsOf(
  rooms: readonly { id: string; group: string }[],
  parts: ReadonlyMap<string, Part>,
  refs: readonly NamedRef[],
): GroupStats[] {
  const members = new Map<string, Part[]>();
  for (const room of rooms) {
    const part = parts.get(room.id) ?? NO_PART;
    const list = members.get(room.group);
    if (list) list.push(part);
    else members.set(room.group, [part]);
  }
  return refs.flatMap((group) => {
    const list = members.get(group.id);
    return list ? [{ group, rooms: list.length, ...toFigures(list) }] : [];
  });
}

/**
 * Charts of the rooms the viewer manages: the totals, how they evolve over the period, by
 * weekday and hour, by department and building, and who books them.
 */
export function statsOverview(
  db: Pick<Database, 'readSnapshot'>,
  viewerId: string,
  f: Filter,
): Promise<StatsOverview> {
  return db.readSnapshot((q) => readOverview(q, viewerId, f));
}

async function readOverview(q: Queryable, viewerId: string, f: Filter): Promise<StatsOverview> {
  const rooms = await q.query<{ id: string; department_id: string; building_id: string }>(
    sql`select r.id, r.department_id, r.building_id from rooms r where ${roomWhere(viewerId, f)}`,
  );
  const ids = rooms.map((r) => r.id);
  const dates = eachDay(f.from, f.to);
  const { interval, buckets } = trendBuckets(f.from, f.to);
  const spread = newSpread(dates, buckets);
  const parts = await partsOf(q, ids, f, spread);

  // Count requests by day and applicant department in the same snapshot as the room figures.
  const days = sql.join(dayRange(f.from, f.to), sql` and `);
  const requests =
    ids.length === 0
      ? []
      : await q.query<{
          day: string;
          department_id: string | null;
          requests: number;
          approved: number;
          booked: number;
        }>(sql`
          select b.day, u.department_id, count(*)::int as requests,
                 count(*) filter (where b.status = 'approved')::int as approved,
                 coalesce(sum(b.end_min - b.start_min) filter (where b.status = 'approved'), 0)::int
                   as booked
          from bookings b join users u on u.id = b.user_id
          where b.room_id = any(${sql.param(ids)}::uuid[]) and ${days}
          group by b.day, u.department_id`);
  const counted = buckets.map(() => ({ requests: 0, approved: 0 }));
  const applicants = new Map<
    string | null,
    { requests: number; approved: number; booked: number }
  >();
  for (const row of requests) {
    const i = spread.dayIndex.get(row.day);
    const bucket = i === undefined ? undefined : counted[spread.bucket[i] ?? 0];
    if (bucket) {
      bucket.requests += row.requests;
      bucket.approved += row.approved;
    }
    const a = applicants.get(row.department_id) ?? { requests: 0, approved: 0, booked: 0 };
    a.requests += row.requests;
    a.approved += row.approved;
    a.booked += row.booked;
    applicants.set(row.department_id, a);
  }

  const [departments, buildings] = await Promise.all([
    namedRefs(q, 'departments', [
      ...rooms.map((r) => r.department_id),
      ...[...applicants.keys()].filter((id) => id !== null),
    ]),
    namedRefs(
      q,
      'buildings',
      rooms.map((r) => r.building_id),
    ),
  ]);

  const hours: HourCell[] = [];
  for (let w = 0; w < 7; w++) {
    for (let h = 0; h < 24; h++) {
      const open = spread.cellOpen[w * 24 + h] ?? 0;
      if (open === 0) continue;
      hours.push({
        weekday: w + 1,
        hour: h,
        openMinutes: Math.round(open),
        approvedMinutes: Math.round(spread.cellUsed[w * 24 + h] ?? 0),
      });
    }
  }

  // Departments in catalog order, people without one last; then the most approved time first.
  const byApplicantDepartment: ApplicantDepartment[] = [
    ...departments.map((d) => [d, applicants.get(d.id)] as const),
    [null, applicants.get(null)] as const,
  ]
    .flatMap(([department, a]) =>
      a
        ? [{ department, requests: a.requests, approved: a.approved, bookedMinutes: a.booked }]
        : [],
    )
    .sort((a, b) => b.bookedMinutes - a.bookedMinutes || b.requests - a.requests);

  return {
    from: f.from,
    to: f.to,
    rooms: rooms.length,
    totals: toFigures(parts.values()),
    interval,
    trend: buckets.map((b, i) => ({
      from: b.from,
      to: b.to,
      openMinutes: Math.round(spread.open[i] ?? 0),
      approvedMinutes: Math.round(spread.used[i] ?? 0),
      requests: counted[i]?.requests ?? 0,
      approved: counted[i]?.approved ?? 0,
    })),
    hours,
    byDepartment: groupsOf(
      rooms.map((r) => ({ id: r.id, group: r.department_id })),
      parts,
      departments,
    ),
    byBuilding: groupsOf(
      rooms.map((r) => ({ id: r.id, group: r.building_id })),
      parts,
      buildings,
    ),
    byApplicantDepartment,
  };
}

/** All matching rooms as CSV rows (header first), in the reader's language. */
export function statsCsvRows(
  db: Pick<Database, 'readSnapshot'>,
  viewerId: string,
  f: Filter,
  locale: 'zh-CN' | 'en',
): Promise<CsvValue[][]> {
  return db.readSnapshot((q) => readStatsCsvRows(q, viewerId, f, locale));
}

async function readStatsCsvRows(
  q: Queryable,
  viewerId: string,
  f: Filter,
  locale: 'zh-CN' | 'en',
): Promise<CsvValue[][]> {
  const rooms = await q.query<RoomRow>(
    sql`${ROOM_SELECT} where ${roomWhere(viewerId, f)} ${ROOM_ORDER}`,
  );
  const rows: CsvValue[][] = [STATS_CSV_HEADER[locale]];
  const en = locale === 'en';
  for (let i = 0; i < rooms.length; i += CHUNK) {
    const chunk = rooms.slice(i, i + CHUNK);
    const map = await partsOf(
      q,
      chunk.map((r) => r.id),
      f,
    );
    for (const room of chunk) {
      const s = toRoomStats(room, map.get(room.id) ?? NO_PART);
      const utilization = utilizationOf(s);
      rows.push([
        room.code,
        en ? (room.name_en ?? room.name) : room.name,
        en ? (room.department.nameEn ?? room.department.name) : room.department.name,
        room.enabled ? (en ? 'Enabled' : '启用') : en ? 'Disabled' : '停用',
        s.bookings.total,
        s.bookings.pending,
        s.bookings.approved,
        s.bookings.rejected,
        s.bookings.cancelled,
        s.bookings.revoked,
        s.bookings.expired,
        s.openMinutes,
        s.approvedMinutes,
        utilization === null ? '' : csvPercent.format(utilization),
        s.attendance.checkedIn,
        s.attendance.noShow,
        s.attendance.excused,
        s.decisionHours,
        s.waitingHours,
        s.rating.average,
        s.rating.count,
      ]);
    }
  }
  return rows;
}
