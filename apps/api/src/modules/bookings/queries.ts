import type {
  AdminBookingsQuery,
  ApprovalQuery,
  BookingOut,
  MyBookingsQuery,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import { sql, type Queryable } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { roomPredicate } from '../access/access.ts';
import { photoUrls } from '../files/photos.ts';
import { reviewPhotoIds } from '../reviews/photos.ts';
import { matchingRoomIds, roomCodeKey } from '../rooms/codes.ts';
import { toAttachment } from './attachments.ts';

interface Row {
  id: string;
  batch_id: string;
  day: string;
  start_min: number;
  end_min: number;
  starts_at: Date;
  ends_at: Date;
  status: BookingOut['status'];
  attendees: number;
  purpose: string;
  outcome_reason: BookingOut['outcome']['reason'];
  outcome_note: string | null;
  decided_at: Date | null;
  checkin_mode: BookingOut['checkin']['mode'];
  checkin_opens_at: Date | null;
  checkin_closes_at: Date | null;
  attendance: BookingOut['checkin']['attendance'];
  checked_in_at: Date | null;
  created_at: Date;
  room_id: string;
  room_code: string;
  room_name: string;
  room_name_en: string | null;
  user_id: string;
  user_name: string;
  username: string;
  score: number | null;
  body: string | null;
  hidden: boolean | null;
  photo_ids: string[];
  attachment_name: string | null;
  attachment_bytes: number | null;
}

export const BOOKING_SELECT = sql`
  select b.id, b.batch_id, b.day, b.start_min, b.end_min, b.starts_at, b.ends_at, b.status,
         b.attendees, bb.purpose, b.outcome_reason, b.outcome_note, b.decided_at,
         b.checkin_mode, b.checkin_opens_at, b.checkin_closes_at, b.attendance,
         b.checked_in_at, b.created_at, r.id as room_id, r.code as room_code,
         r.name as room_name, r.name_en as room_name_en, u.id as user_id,
         u.name as user_name, u.username, v.score, v.body, v.hidden, ${reviewPhotoIds},
         fa.name as attachment_name, fa.bytes as attachment_bytes
  from bookings b
  join booking_batches bb on bb.id = b.batch_id
  join rooms r on r.id = b.room_id
  join users u on u.id = b.user_id
  left join reviews v on v.booking_id = b.id
  left join files fa on fa.id = bb.attachment_id`;

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export function toBooking(r: Row): BookingOut {
  return {
    id: r.id,
    batchId: r.batch_id,
    room: { id: r.room_id, code: r.room_code, name: r.room_name, nameEn: r.room_name_en },
    day: r.day,
    start: r.start_min,
    end: r.end_min,
    startsAt: r.starts_at.toISOString(),
    endsAt: r.ends_at.toISOString(),
    status: r.status,
    attendees: r.attendees,
    purpose: r.purpose,
    attachment: toAttachment(r.id, r.attachment_name, r.attachment_bytes),
    outcome: {
      reason: r.outcome_reason,
      note: r.outcome_note,
      decidedAt: iso(r.decided_at),
    },
    checkin: {
      mode: r.checkin_mode,
      opensAt: iso(r.checkin_opens_at),
      closesAt: iso(r.checkin_closes_at),
      attendance: r.attendance,
      checkedInAt: iso(r.checked_in_at),
    },
    review:
      r.score === null
        ? null
        : {
            score: r.score,
            body: r.body ?? '',
            hidden: r.hidden ?? false,
            photos: r.photo_ids.map(photoUrls),
          },
    applicant: { id: r.user_id, name: r.user_name, username: r.username },
    createdAt: r.created_at.toISOString(),
  };
}

interface Paged<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
}

/**
 * One page of bookings. The page is picked from only the tables the filters need, so
 * PostgreSQL can walk an index in `order` and stop after the page; the count and the
 * details of the page's bookings are separate queries. `where` may use `b`, `r` and `u`.
 */
async function paged(
  q: Queryable,
  where: SQL[],
  order: SQL,
  page: { page: number; pageSize: number },
): Promise<Paged<BookingOut> & { rows: Row[] }> {
  const matching = sql`
    from bookings b
    join rooms r on r.id = b.room_id
    left join users u on u.id = b.user_id
    where ${sql.join(where, sql` and `)}`;
  const [ids, count] = await Promise.all([
    q.query<{ id: string }>(sql`
      select b.id ${matching} ${order}
      limit ${page.pageSize} offset ${(page.page - 1) * page.pageSize}`),
    q.one<{ total: number }>(sql`select count(*)::int as total ${matching}`),
  ]);
  const rows = ids.length
    ? await q.query<Row>(sql`
        ${BOOKING_SELECT} where b.id = any(${sql.param(ids.map((r) => r.id))}::uuid[]) ${order}`)
    : [];
  return {
    rows,
    items: rows.map(toBooking),
    total: count?.total ?? 0,
    page: page.page,
    pageSize: page.pageSize,
  };
}

function roomNameContains(term: string): SQL {
  const key = roomCodeKey(sql`${term}::text`);
  return sql`(strpos(${roomCodeKey(sql`r.name`)}, ${key}) > 0
           or strpos(${roomCodeKey(sql`r.name_en`)}, ${key}) > 0)`;
}

export async function myBookings(
  q: Queryable,
  userId: string,
  query: z.output<typeof MyBookingsQuery>,
  filter: {
    from?: string;
    to?: string;
    resource?: string;
    resourceNameContains?: string;
    id?: string;
  } = {},
): Promise<Paged<BookingOut> & { broaderName?: string }> {
  const where = [sql`b.user_id = ${userId}`, ...dayRange(filter.from, filter.to)];
  if (filter.id) where.push(sql`b.id = ${filter.id}`);
  if (query.when === 'upcoming') where.push(sql`b.ends_at > app_now()`);
  if (query.when === 'past') where.push(sql`b.ends_at <= app_now()`);
  if (query.status?.length) {
    where.push(sql`b.status = any(${sql.param(query.status)}::text[])`);
  }
  const order =
    query.when === 'upcoming'
      ? sql`order by b.starts_at, b.id`
      : sql`order by b.starts_at desc, b.id desc`;
  const visible = sql`r.enabled or exists (
    select 1 from bookings own where own.user_id = ${userId} and own.room_id = r.id)`;
  const term = filter.resource;
  if (filter.resourceNameContains) where.push(roomNameContains(filter.resourceNameContains));
  const matching = term ? [...where, sql`b.room_id in (${matchingRoomIds(term, visible)})`] : where;
  const { items, total, page, pageSize } = await paged(q, matching, order, query);
  if (term && !total) {
    // Offer a wider name search only when it finds the user's bookings under the same filters.
    const alternative = await q.one<{ found: boolean }>(sql`
      select not exists (select 1 from rooms r where (${visible})
        and ${roomCodeKey(sql`r.code`)} = ${roomCodeKey(sql`${term}::text`)})
      and exists (select 1 from bookings b join rooms r on r.id = b.room_id
        where ${sql.join(where, sql` and `)} and ${roomNameContains(term)}) as found`);
    if (alternative?.found) return { items, total, page, pageSize, broaderName: term };
  }
  return { items, total, page, pageSize };
}

/** One booking, for its applicant or the room's managers (others get NOT_FOUND). */
export async function getBooking(q: Queryable, viewerId: string, id: string): Promise<BookingOut> {
  const row = await q.one<Row>(sql`
    ${BOOKING_SELECT}
    where b.id = ${id} and (b.user_id = ${viewerId} or ${roomPredicate(viewerId, 'manage')})`);
  if (!row) throw new AppError('NOT_FOUND');
  return toBooking(row);
}

/**
 * Campus days from `from` to `to`. The bounds on starts_at follow from the ones on day (a
 * booking starts on its campus day, and in any time zone that day lies within a day either
 * side of the same date in UTC); they let PostgreSQL range-scan the indexes on starts_at.
 */
export const dayRange = (from: string | undefined, to: string | undefined, alias = 'b'): SQL[] => {
  const b = sql.raw(alias);
  return [
    ...(from
      ? [
          sql`${b}.day >= ${from}`,
          sql`${b}.starts_at >= (${from}::date - 1)::timestamp at time zone 'UTC'`,
        ]
      : []),
    ...(to
      ? [
          sql`${b}.day <= ${to}`,
          sql`${b}.starts_at < (${to}::date + 2)::timestamp at time zone 'UTC'`,
        ]
      : []),
  ];
};

/** Waiting requests in rooms the viewer manages, soonest first. */
export async function approvalQueue(
  q: Queryable,
  viewerId: string,
  query: z.output<typeof ApprovalQuery>,
) {
  const where = [
    sql`b.status = 'pending'`,
    sql`b.starts_at > app_now()`,
    roomPredicate(viewerId, 'manage'),
    ...dayRange(query.from, query.to),
  ];
  if (query.roomId) where.push(sql`b.room_id = ${query.roomId}`);
  const result = await paged(q, where, sql`order by b.starts_at, b.created_at, b.id`, query);
  const ids = result.rows.map((r) => r.id);
  const stats = ids.length
    ? await q.query<{ id: string; competing: number; conflict: boolean }>(sql`
        select b.id,
               (select count(*) from bookings o where o.room_id = b.room_id and o.day = b.day
                  and o.status = 'pending' and o.id <> b.id
                  and o.start_min < b.end_min and o.end_min > b.start_min) as competing,
               exists (select 1 from bookings o where o.room_id = b.room_id and o.day = b.day
                  and o.status = 'approved'
                  and o.start_min < b.end_min and o.end_min > b.start_min) as conflict
        from bookings b where b.id = any(${sql.param(ids)}::uuid[])`)
    : [];
  const byId = new Map(stats.map((s) => [s.id, s]));
  return {
    items: result.items.map((b) => ({
      ...b,
      competing: byId.get(b.id)?.competing ?? 0,
      conflict: byId.get(b.id)?.conflict ?? false,
    })),
    total: result.total,
    page: result.page,
    pageSize: result.pageSize,
  };
}

type AdminFilter = Omit<z.output<typeof AdminBookingsQuery>, 'page' | 'pageSize'>;

function adminWhere(viewerId: string, query: AdminFilter): SQL[] {
  const where = [roomPredicate(viewerId, 'manage'), ...dayRange(query.from, query.to)];
  if (query.roomId) where.push(sql`b.room_id = ${query.roomId}`);
  if (query.status?.length) {
    where.push(sql`b.status = any(${sql.param(query.status)}::text[])`);
  }
  if (query.attendance?.length) {
    where.push(sql`b.attendance = any(${sql.param(query.attendance)}::text[])`);
  }
  if (query.q) {
    const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    where.push(sql`(u.username || ' ' || u.name) ilike ${pattern}`);
  }
  return where;
}

/** Bookings of rooms the viewer manages, with filters. */
export async function adminBookings(
  q: Queryable,
  viewerId: string,
  query: z.output<typeof AdminBookingsQuery>,
): Promise<Paged<BookingOut>> {
  const { items, total, page, pageSize } = await paged(
    q,
    adminWhere(viewerId, query),
    sql`order by b.starts_at desc, b.id desc`,
    query,
  );
  return { items, total, page, pageSize };
}

export const EXPORT_LIMIT = 50_000;

/** The same list for export: up to EXPORT_LIMIT rows in time order. */
export async function adminBookingsForExport(
  q: Queryable,
  viewerId: string,
  query: AdminFilter,
): Promise<BookingOut[]> {
  const rows = await q.query<Row>(sql`
    ${BOOKING_SELECT} where ${sql.join(adminWhere(viewerId, query), sql` and `)}
    order by b.starts_at, b.id limit ${EXPORT_LIMIT}`);
  return rows.map(toBooking);
}
