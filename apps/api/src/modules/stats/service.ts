import { eachDay, overlaps, type CsvValue } from '@rooms/shared';
import type { RoomStats, StatsFilter, UsageFigures } from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { sql, type Queryable } from '../../db/client.ts';
import { roomPredicate } from '../access/access.ts';
import { dayRange } from '../bookings/queries.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { visibleReview } from '../reviews/visible.ts';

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
  decision_hours_sum: number | null;
  decisions: number;
  waiting_hours_sum: number | null;
  waiting: number;
  rating_sum: number | null;
  ratings: number;
}

const CHUNK = 500;

function roomWhere(viewerId: string, f: Filter): SQL {
  const parts: SQL[] = [roomPredicate(viewerId, 'manage')];
  if (f.campusId) parts.push(sql`r.campus_id = ${f.campusId}`);
  if (f.departmentId) parts.push(sql`r.department_id = ${f.departmentId}`);
  if (f.roomId) parts.push(sql`r.id = ${f.roomId}`);
  return sql.join(parts, sql` and `);
}

const ROOM_SELECT = sql`
  select r.id, r.code, r.name, r.name_en, r.enabled,
         json_build_object('id', d.id, 'code', d.code, 'name', d.name, 'nameEn', d.name_en)
           as department
  from rooms r join departments d on d.id = r.department_id`;
const ROOM_ORDER = sql`order by d.sort, d.code, r.code, r.id`;

/** Raw per-room figures for `rooms` over the range (one pass over bookings). */
async function figures(
  q: Queryable,
  rooms: readonly RoomRow[],
  f: Filter,
): Promise<Map<string, { counts: Counts | undefined; open: number; used: number }>> {
  const ids = rooms.map((r) => r.id);
  const out = new Map<string, { counts: Counts | undefined; open: number; used: number }>();
  if (ids.length === 0) return out;
  const days = sql.join(dayRange(f.from, f.to), sql` and `);
  const [counts, approved, book] = await Promise.all([
    q.query<Counts>(sql`
      select b.room_id, count(*)::int as total,
             count(*) filter (where b.status = 'pending')::int as pending,
             count(*) filter (where b.status = 'approved')::int as approved,
             count(*) filter (where b.status = 'rejected')::int as rejected,
             count(*) filter (where b.status = 'cancelled')::int as cancelled,
             count(*) filter (where b.status = 'revoked')::int as revoked,
             count(*) filter (where b.status = 'expired')::int as expired,
             count(*) filter (where b.attendance = 'checked_in')::int as checked_in,
             count(*) filter (where b.attendance = 'no_show')::int as no_show,
             count(*) filter (where b.attendance = 'excused')::int as excused,
             sum(extract(epoch from b.decided_at - b.created_at) / 3600)
               filter (where b.decided_by is not null and b.status in ('approved', 'rejected')
                         and b.outcome_reason is distinct from 'superseded') as decision_hours_sum,
             count(*) filter (where b.decided_by is not null and b.status in ('approved', 'rejected')
                                and b.outcome_reason is distinct from 'superseded')::int as decisions,
             sum(extract(epoch from app_now() - b.created_at) / 3600)
               filter (where b.status = 'pending') as waiting_hours_sum,
             count(*) filter (where b.status = 'pending')::int as waiting,
             sum(v.score) filter (where ${visibleReview('v')}) as rating_sum,
             count(v.score) filter (where ${visibleReview('v')})::int as ratings
      from bookings b
      -- A review's room is its booking's room; repeating the room filter here lets
      -- PostgreSQL read only these rooms' reviews instead of all of them.
      left join reviews v on v.booking_id = b.id and v.room_id = any(${sql.param(ids)}::uuid[])
      where b.room_id = any(${sql.param(ids)}::uuid[]) and ${days}
      group by b.room_id`),
    q.query<{ room_id: string; day: string; start_min: number; end_min: number }>(sql`
      select b.room_id, b.day, b.start_min, b.end_min from bookings b
      where b.room_id = any(${sql.param(ids)}::uuid[]) and ${days} and b.status = 'approved'`),
    loadScheduleBook(q, ids, f.from, f.to),
  ]);
  // Approved time by room, then day (nested maps: no key strings per room and day).
  const takenByRoom = new Map<string, Map<string, { start: number; end: number }[]>>();
  for (const b of approved) {
    let days = takenByRoom.get(b.room_id);
    if (!days)
      takenByRoom.set(b.room_id, (days = new Map<string, { start: number; end: number }[]>()));
    const list = days.get(b.day);
    if (list) list.push({ start: b.start_min, end: b.end_min });
    else days.set(b.day, [{ start: b.start_min, end: b.end_min }]);
  }
  const dates = eachDay(f.from, f.to);
  const countsOf = new Map(counts.map((c) => [c.room_id, c]));
  for (const id of ids) {
    const takenOn = takenByRoom.get(id);
    let open = 0;
    let used = 0;
    for (const day of dates) {
      const taken = takenOn?.get(day);
      for (const s of book.slots(id, day)) {
        open += s.end - s.start;
        if (!taken) continue;
        for (const b of taken) {
          if (overlaps(s, b)) used += Math.min(s.end, b.end) - Math.max(s.start, b.start);
        }
      }
    }
    out.set(id, { counts: countsOf.get(id), open, used });
  }
  return out;
}

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;

function toFigures(
  parts: readonly { counts: Counts | undefined; open: number; used: number }[],
): UsageFigures {
  const sum = (pick: (c: Counts) => number | null) =>
    parts.reduce((a, p) => a + (p.counts ? (pick(p.counts) ?? 0) : 0), 0);
  const open = parts.reduce((a, p) => a + p.open, 0);
  const used = parts.reduce((a, p) => a + p.used, 0);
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
    decisionHours: decisions > 0 ? round(sum((c) => c.decision_hours_sum) / decisions, 1) : null,
    waitingHours: waiting > 0 ? round(sum((c) => c.waiting_hours_sum) / waiting, 1) : null,
    rating: {
      average: ratings > 0 ? round(sum((c) => c.rating_sum) / ratings, 2) : null,
      count: ratings,
    },
  };
}

function toRoomStats(
  room: RoomRow,
  part: { counts: Counts | undefined; open: number; used: number },
): RoomStats {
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

/** Usage statistics of the rooms the viewer manages: one page of rooms plus totals. */
export async function roomStats(
  q: Queryable,
  viewerId: string,
  query: Filter & { page: number; pageSize: number },
) {
  const all = await q.query<RoomRow>(
    sql`${ROOM_SELECT} where ${roomWhere(viewerId, query)} ${ROOM_ORDER}`,
  );
  const start = (query.page - 1) * query.pageSize;
  const pageRooms = all.slice(start, start + query.pageSize);
  // Totals cover every matching room, computed in chunks to bound memory.
  const parts: { counts: Counts | undefined; open: number; used: number }[] = [];
  const pageParts = new Map<string, { counts: Counts | undefined; open: number; used: number }>();
  const pageIds = new Set(pageRooms.map((r) => r.id));
  for (let i = 0; i < all.length; i += CHUNK) {
    const chunk = all.slice(i, i + CHUNK);
    const map = await figures(q, chunk, query);
    for (const [id, part] of map) {
      parts.push(part);
      if (pageIds.has(id)) pageParts.set(id, part);
    }
  }
  return {
    items: pageRooms.map((r) =>
      toRoomStats(r, pageParts.get(r.id) ?? { counts: undefined, open: 0, used: 0 }),
    ),
    total: all.length,
    page: query.page,
    pageSize: query.pageSize,
    from: query.from,
    to: query.to,
    totals: toFigures(parts),
  };
}

const HEADER: Record<'zh-CN' | 'en', string[]> = {
  'zh-CN': [
    '房间编号',
    '房间名称',
    '院系',
    '状态',
    '申请场次',
    '待审批',
    '已批准',
    '未通过',
    '本人撤销',
    '被撤销',
    '已失效',
    '开放分钟',
    '已批准分钟',
    '使用率',
    '已签到',
    '爽约',
    '免签',
    '平均审批小时',
    '平均等待小时',
    '平均评分',
    '评价数',
  ],
  en: [
    'Room code',
    'Room name',
    'Department',
    'Status',
    'Requests',
    'Pending',
    'Approved',
    'Rejected',
    'Cancelled',
    'Revoked',
    'Expired',
    'Open minutes',
    'Approved minutes',
    'Utilization',
    'Checked in',
    'No-shows',
    'Excused',
    'Mean decision hours',
    'Mean waiting hours',
    'Mean rating',
    'Reviews',
  ],
};

/** All matching rooms as CSV rows (header first), in the reader's language. */
export async function statsCsvRows(
  q: Queryable,
  viewerId: string,
  f: Filter,
  locale: 'zh-CN' | 'en',
): Promise<CsvValue[][]> {
  const rooms = await q.query<RoomRow>(
    sql`${ROOM_SELECT} where ${roomWhere(viewerId, f)} ${ROOM_ORDER}`,
  );
  const rows: CsvValue[][] = [HEADER[locale]];
  const en = locale === 'en';
  for (let i = 0; i < rooms.length; i += CHUNK) {
    const chunk = rooms.slice(i, i + CHUNK);
    const map = await figures(q, chunk, f);
    for (const room of chunk) {
      const s = toRoomStats(room, map.get(room.id) ?? { counts: undefined, open: 0, used: 0 });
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
        s.utilization === null ? '' : `${round(s.utilization * 100, 1)}%`,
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
