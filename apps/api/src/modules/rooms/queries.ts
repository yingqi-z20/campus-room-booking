import type {
  CalendarResponse,
  CheckinRules,
  RoomCodeMatches,
  RoomContact,
  RoomDetail,
  RoomPhoto,
  RoomRules,
  RoomSummary,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { RoomListQuery } from '@rooms/shared/contracts';
import { addDays, weekday } from '@rooms/shared';
import type { NamedRef } from '@rooms/shared/contracts';
import { sql, type Queryable } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { roomPredicate } from '../access/access.ts';
import { roomRatingJoin, type PublicRatingRow } from '../reviews/visible.ts';
import { loadScheduleBook } from '../schedule/book.ts';
import { keyedRoomCodes, matchingRoomIds, roomCodeKey } from './codes.ts';

export interface RoomRow extends PublicRatingRow {
  id: string;
  code: string;
  name: string;
  name_en: string | null;
  floor: string | null;
  capacity: number;
  enabled: boolean;
  photo_id: string | null;
  approval_mode: RoomRules['approvalMode'];
  max_advance_days: number | null;
  min_lead_minutes: number | null;
  max_duration_minutes: number | null;
  max_active_bookings: number | null;
  department_only: boolean;
  checkin_mode: CheckinRules['mode'];
  checkin_open_before: number;
  checkin_close_after: number;
  department_id: string;
  campus: NamedRef;
  building: NamedRef;
  department: NamedRef;
  tags: NamedRef[];
  description: string;
  description_en: string | null;
  revision: number;
  schedule_version: number;
  can_manage: boolean;
  can_edit: boolean;
}

const ref = (alias: string) =>
  sql.raw(
    `json_build_object('id', ${alias}.id, 'code', ${alias}.code, 'name', ${alias}.name, 'nameEn', ${alias}.name_en)`,
  );

/** Full room rows (with catalog names, tags, rating and the viewer's capabilities). */
export async function loadRooms(
  q: Queryable,
  ids: readonly string[],
  viewerId: string,
): Promise<Map<string, RoomRow>> {
  if (ids.length === 0) return new Map();
  const rows = await q.query<RoomRow>(sql`
    select r.id, r.code, r.name, r.name_en, r.floor, r.capacity, r.enabled, r.photo_id,
           r.approval_mode, r.max_advance_days, r.min_lead_minutes, r.max_duration_minutes,
           r.max_active_bookings, r.department_only, r.checkin_mode, r.checkin_open_before,
           r.checkin_close_after, r.department_id, r.description, r.description_en, r.revision,
           r.schedule_version,
           ${ref('c')} as campus, ${ref('b')} as building, ${ref('d')} as department,
           coalesce((select json_agg(${ref('t')} order by t.sort, t.code)
                       from room_tags rt join tags t on t.id = rt.tag_id
                      where rt.room_id = r.id), '[]') as tags,
           rating.rating_avg, rating.rating_count,
           ${roomPredicate(viewerId, 'manage')} as can_manage,
           ${roomPredicate(viewerId, 'edit')} as can_edit
    from rooms r
    join campuses c on c.id = r.campus_id
    join buildings b on b.id = r.building_id
    join departments d on d.id = r.department_id
    ${roomRatingJoin}
    where r.id = any(${sql.param([...ids])}::uuid[])`);
  return new Map(rows.map((r) => [r.id, r]));
}

export const photoUrls = (id: string): RoomPhoto => ({
  id,
  thumb: `api/v1/files/${id}/thumb.webp`,
  large: `api/v1/files/${id}/large.webp`,
});
export const photoOf = (id: string | null): RoomPhoto | null => (id ? photoUrls(id) : null);

/** Contacts listed per room, at most (a department may have many administrators). */
const MAX_CONTACTS = 20;

/** What only a room's own page shows: its further photos and whom to ask. */
export interface RoomExtras {
  gallery: RoomPhoto[];
  contacts: RoomContact[];
}

export async function loadGallery(q: Queryable, roomId: string): Promise<RoomPhoto[]> {
  const rows = await q.query<{ file_id: string }>(sql`
    select file_id from room_photos where room_id = ${roomId} order by position, created_at, file_id`);
  return rows.map((r) => photoUrls(r.file_id));
}

/**
 * The room's managers or, when it has none, its department's administrators: the people
 * who are told about its requests (school administrators are not listed). Their numbers
 * and addresses are shown to everyone who can see the room.
 */
export async function loadContacts(q: Queryable, roomId: string): Promise<RoomContact[]> {
  return q.query<RoomContact>(sql`
    with managers as (
      select u.id, u.name, 'manager' as role, u.phone, u.email
      from room_grants g join users u on u.id = g.user_id
      where g.room_id = ${roomId} and u.enabled
    )
    select * from managers
    union all
    select u.id, u.name, 'department', u.phone, u.email
    from rooms r
    join admin_roles ar on ar.department_id = r.department_id
    join users u on u.id = ar.user_id
    where r.id = ${roomId} and u.enabled and not exists (select 1 from managers)
    order by name, id
    limit ${MAX_CONTACTS}`);
}

export async function loadRoomExtras(q: Queryable, roomId: string): Promise<RoomExtras> {
  const [gallery, contacts] = await Promise.all([loadGallery(q, roomId), loadContacts(q, roomId)]);
  return { gallery, contacts };
}

export function rulesOf(r: RoomRow): RoomRules {
  return {
    approvalMode: r.approval_mode,
    maxAdvanceDays: r.max_advance_days,
    minLeadMinutes: r.min_lead_minutes,
    maxDurationMinutes: r.max_duration_minutes,
    maxActiveBookings: r.max_active_bookings,
    departmentOnly: r.department_only,
  };
}

export function checkinOf(r: RoomRow): CheckinRules {
  return {
    mode: r.checkin_mode,
    openBefore: r.checkin_open_before,
    closeAfter: r.checkin_close_after,
  };
}

export function toSummary(r: RoomRow, competing: number | null = null): RoomSummary {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    nameEn: r.name_en,
    floor: r.floor,
    capacity: r.capacity,
    campus: r.campus,
    building: r.building,
    department: r.department,
    tags: r.tags,
    photo: photoOf(r.photo_id),
    enabled: r.enabled,
    rules: rulesOf(r),
    checkin: checkinOf(r),
    rating: { average: r.rating_avg, count: r.rating_count },
    availability: competing === null ? null : { competing },
  };
}

export function toDetail(r: RoomRow, extras: RoomExtras): RoomDetail {
  return {
    ...toSummary(r),
    description: r.description,
    descriptionEn: r.description_en,
    gallery: extras.gallery,
    contacts: extras.contacts,
    revision: r.revision,
    canManage: r.can_manage,
    canEdit: r.can_edit,
  };
}

type ListQuery = z.output<typeof RoomListQuery>;

const ROOM_LOCATIONS = sql`from rooms r join campuses c on c.id = r.campus_id
  join buildings b on b.id = r.building_id`;
const CATALOG_ORDER = sql`c.sort, c.code, b.sort, b.code, r.code, r.id`;

/** Selects just the page of IDs, with a stable catalog-order tie break in every sort. */
async function directoryPage(
  q: Queryable,
  query: ListQuery,
  filter: SQL,
): Promise<{ pageIds: string[]; total: number }> {
  const { sort, page, pageSize, sortLocale } = query;
  const offset = (page - 1) * pageSize;
  const name =
    sortLocale === 'en'
      ? sql`coalesce(nullif(r.name_en, ''), r.name) collate directory_name_en`
      : sql`r.name collate directory_name_zh`;
  const order = {
    default: CATALOG_ORDER,
    capacityAsc: sql`r.capacity asc, ${CATALOG_ORDER}`,
    capacityDesc: sql`r.capacity desc, ${CATALOG_ORDER}`,
    ratingDesc: sql`rating.rating_avg desc nulls last, ${CATALOG_ORDER}`,
    codeAsc: sql`r.code collate directory_code asc, ${CATALOG_ORDER}`,
    codeDesc: sql`r.code collate directory_code desc, ${CATALOG_ORDER}`,
    nameAsc: sql`${name} asc, ${CATALOG_ORDER}`,
    nameDesc: sql`${name} desc, ${CATALOG_ORDER}`,
  }[sort];
  const ratings = sort === 'ratingDesc' || query.minRating !== undefined ? roomRatingJoin : sql``;
  const from = sql`${ROOM_LOCATIONS} ${ratings} where ${filter}`;
  const rows = await q.query<{ id: string; total: number }>(sql`
    select r.id, count(*) over () as total ${from}
    order by ${order} limit ${pageSize} offset ${offset}`);
  let total = rows[0]?.total ?? 0;
  if (rows.length === 0 && offset > 0) {
    const count = await q.one<{ total: number }>(sql`select count(*) as total ${from}`);
    total = count?.total ?? 0;
  }
  return { pageIds: rows.map((r) => r.id), total };
}

/** A day exception replaces the latest assigned template, including a closed (empty) exception. */
function openThroughout(day: string, start: number, end: number): SQL {
  const slots = sql`coalesce(
    (select e.slots from room_day_exceptions e where e.room_id = r.id and e.day = ${day}),
    (select t.weekly -> ${weekday(day) - 1}::int
       from room_template_assignments a join time_templates t on t.id = a.template_id
       where a.room_id = r.id and a.effective_from <= ${day}
       order by a.effective_from desc limit 1))`;
  // Union adjacent slots to cover spans whose endpoints need not be slot boundaries.
  return sql`(select range_agg(int4range(s.start, s.end)) @> int4range(${start}, ${end})
    from jsonb_to_recordset(${slots}) as s(start int, "end" int))`;
}

/**
 * SQL predicate: the room aliased `r` has every one of `tagIds`. One pass over room_tags
 * rather than a count per room, which also gives PostgreSQL a sound row estimate.
 */
export function hasAllTags(tagIds: readonly string[]): SQL {
  const ids = [...new Set(tagIds)];
  return sql`r.id in (select rt.room_id from room_tags rt
    where rt.tag_id = any(${sql.param(ids)}::uuid[])
    group by rt.room_id having count(*) = ${ids.length})`;
}

/** Escapes LIKE wildcards in user input. */
const likePattern = (s: string) => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function matchBookableRoomCodes(
  q: Queryable,
  codes: readonly string[],
): Promise<RoomCodeMatches> {
  return q.query<RoomCodeMatches[number]>(sql`
    select distinct on (input.code) input.code as requested,
           case when r.code = input.code or count(*) over (partition by input.code) = 1
                then ${ref('r')} end as room
    from (${keyedRoomCodes(codes)}) as input
    join rooms r on r.enabled and ${roomCodeKey(sql`r.code`)} = input.code_key
    order by input.code, (r.code = input.code) desc`);
}

/** Directory search with filters; optionally only rooms free for a day and time span. */
export async function listRooms(
  q: Queryable,
  viewerId: string,
  query: ListQuery,
): Promise<{ items: RoomSummary[]; total: number; page: number; pageSize: number }> {
  const scope =
    query.scope === 'bookable'
      ? sql`r.enabled`
      : roomPredicate(viewerId, query.scope === 'managed' ? 'manage' : 'edit');
  const where = [scope];
  if (query.enabled !== undefined) where.push(sql`r.enabled = ${query.enabled}`);
  if (query.matchResource) {
    where.push(sql`r.id in (${matchingRoomIds(query.matchResource, scope)})`);
  } else if (query.q) {
    where.push(
      sql`(r.code || ' ' || r.name || ' ' || coalesce(r.name_en, '')) ilike ${likePattern(query.q)}`,
    );
  }
  if (query.ids) where.push(sql`r.id = any(${sql.param([...new Set(query.ids)])}::uuid[])`);
  if (query.codes) {
    where.push(sql`${roomCodeKey(sql`r.code`)} in (
      select code_key from (${keyedRoomCodes(query.codes)}) as input)`);
  }
  if (query.campusId) where.push(sql`r.campus_id = ${query.campusId}`);
  if (query.buildingId) where.push(sql`r.building_id = ${query.buildingId}`);
  if (query.departmentId) where.push(sql`r.department_id = ${query.departmentId}`);
  if (query.minCapacity !== undefined) where.push(sql`r.capacity >= ${query.minCapacity}`);
  if (query.minRating !== undefined) where.push(sql`rating.rating_avg >= ${query.minRating}`);
  if (query.tagIds?.length) where.push(hasAllTags(query.tagIds));
  const span =
    query.day !== undefined && query.start !== undefined && query.end !== undefined
      ? { day: query.day, start: query.start, end: query.end }
      : null;
  if (span) {
    where.push(openThroughout(span.day, span.start, span.end));
    where.push(sql`not exists (select 1 from bookings x
      where x.room_id = r.id and x.day = ${span.day} and x.status = 'approved'
        and x.start_min < ${span.end} and x.end_min > ${span.start})`);
  }
  const filter = sql.join(where, sql` and `);
  const { pageIds, total } = await directoryPage(q, query, filter);
  const competing = new Map<string, number>();
  if (span && pageIds.length > 0) {
    const counts = await q.query<{ room_id: string; n: number }>(sql`
      select room_id, count(*) as n from bookings
      where room_id = any(${sql.param(pageIds)}::uuid[]) and day = ${span.day}
        and status = 'pending' and start_min < ${span.end} and end_min > ${span.start}
      group by room_id`);
    for (const c of counts) competing.set(c.room_id, c.n);
  }
  const rooms = await loadRooms(q, pageIds, viewerId);
  const items = pageIds.flatMap((id) => {
    const r = rooms.get(id);
    return r ? [toSummary(r, span ? (competing.get(id) ?? 0) : null)] : [];
  });
  return { items, total, page: query.page, pageSize: query.pageSize };
}

export async function getRoom(q: Queryable, viewerId: string, id: string): Promise<RoomRow> {
  const room = (await loadRooms(q, [id], viewerId)).get(id);
  if (!room) throw new AppError('NOT_FOUND');
  return room;
}

/** A room's page: its record with photos and contacts. */
export async function getRoomDetail(
  q: Queryable,
  viewerId: string,
  id: string,
): Promise<{ row: RoomRow; detail: RoomDetail }> {
  const [row, extras] = await Promise.all([getRoom(q, viewerId, id), loadRoomExtras(q, id)]);
  return { row, detail: toDetail(row, extras) };
}

interface CalendarRow {
  id: string;
  user_id: string;
  day: string;
  start_min: number;
  end_min: number;
  status: 'pending' | 'approved';
  attendees: number;
  purpose: string;
  name: string;
  username: string;
}

/**
 * Opening hours and active bookings of one room. Everyone sees when the room is taken or
 * requested; who and why is visible only to the applicant and the room's managers.
 */
export async function roomCalendar(
  q: Queryable,
  viewerId: string,
  roomId: string,
  from: string,
  days: number,
): Promise<CalendarResponse> {
  const room = await q.one<{ can_manage: boolean }>(sql`
    select ${roomPredicate(viewerId, 'manage')} as can_manage from rooms r where r.id = ${roomId}`);
  if (!room) throw new AppError('NOT_FOUND');
  const last = addDays(from, days - 1);
  const [book, bookings] = await Promise.all([
    loadScheduleBook(q, [roomId], from, last),
    q.query<CalendarRow>(sql`
      select b.id, b.user_id, b.day, b.start_min, b.end_min, b.status, b.attendees, bb.purpose,
             u.name, u.username
      from bookings b
      join booking_batches bb on bb.id = b.batch_id
      join users u on u.id = b.user_id
      where b.room_id = ${roomId} and b.day between ${from} and ${last}
        and b.status in ('pending', 'approved')
      order by b.day, b.start_min, b.created_at, b.id`),
  ]);
  const out: CalendarResponse = { roomId, days: [] };
  for (let i = 0; i < days; i++) {
    const day = addDays(from, i);
    const s = book.day(roomId, day);
    out.days.push({
      day,
      slots: s.slots,
      exception: s.exception,
      note: s.note,
      bookings: bookings
        .filter((b) => b.day === day)
        .map((b) => {
          const mine = b.user_id === viewerId;
          const visible = mine || room.can_manage;
          return {
            id: visible ? b.id : null,
            start: b.start_min,
            end: b.end_min,
            status: b.status,
            mine,
            applicant: visible ? { id: b.user_id, name: b.name, username: b.username } : null,
            purpose: visible ? b.purpose : null,
            attendees: visible ? b.attendees : null,
          };
        }),
    });
  }
  return out;
}
