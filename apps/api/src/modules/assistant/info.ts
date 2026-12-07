import { isDeepStrictEqual } from 'node:util';
import { clock, formatSpan, zonedClock, type Span } from '@rooms/shared';
import {
  AssistantAttendance,
  AssistantBooking,
  AssistantInfoQuery,
  AssistantInfoRoom,
  MyAttendanceArgs,
  MyBookingArgs,
  MyNotificationArgs,
  RoomInfoArgs,
  type AssistantClarifyReply,
  type AssistantFacts,
  type AssistantListRef,
  type AssistantRequest,
  type CalendarBooking,
  type NamedRef,
} from '@rooms/shared/contracts';
import { z } from 'zod';
import { sql, type Queryable } from '../../db/client.ts';
import { attendanceRecord } from '../attendance/service.ts';
import { myBookings } from '../bookings/queries.ts';
import { matchingLocations, resolveTagCodes } from '../catalog/service.ts';
import { listNotifications } from '../notifications/service.ts';
import { roomReviews } from '../reviews/service.ts';
import { comparePublicRatings, roomRatingJoin, type PublicRatingRow } from '../reviews/visible.ts';
import { matchingRooms } from '../rooms/codes.ts';
import {
  CATALOG_ORDER,
  hasAllTags,
  loadContacts,
  loadGallery,
  loadRooms,
  RATING_ORDER,
  ROOM_LOCATIONS,
  roomCalendar,
  toSummary,
} from '../rooms/queries.ts';
import type { ToolSpec } from './llm.ts';

const LIMIT = 6;
type Topic = AssistantInfoQuery['topic'];
type RoomQuery = Extract<AssistantInfoQuery, { topic: 'rooms' }>;
type RoomFacts = Extract<AssistantFacts, { topic: 'rooms' }>;
type History = z.output<typeof AssistantRequest>['history'];

const definitions = {
  rooms: [
    RoomInfoArgs,
    'Look up or compare public resource details, ratings, reviews, rules, calendar, contacts or photos. Dates are optional. For rankings use highestRated or minRating.',
  ],
  bookings: [
    MyBookingArgs.extend({
      newList: z
        .boolean()
        .optional()
        .describe(
          'Set true when the user starts a new list or asks to clear earlier filters. Supply all filters for the new list, even when requesting a later page.',
        ),
    }),
    'Read the signed-in applicant’s bookings, decisions and check-in times. Use both from and to for a single day. Use item for a previously shown booking.',
  ],
  attendance: [
    MyAttendanceArgs,
    'Read my no-show record, attendance policy and booking restrictions.',
  ],
  notifications: [
    MyNotificationArgs,
    'Read my booking and attendance notifications, optionally only unread ones or one previously shown item.',
  ],
} as const;

export const infoToolName = (topic: Topic) =>
  topic === 'rooms' ? 'get_room_info' : `get_my_${topic}`;
const topics = Object.keys(definitions) as Topic[];
export const infoTools: ToolSpec[] = topics.map((topic) => {
  const [schema, description] = definitions[topic];
  const tool = { name: infoToolName(topic), description };
  if (Object.keys(schema.shape).length === 0) return tool;
  const parameters = z.toJSONSchema(schema, { target: 'draft-7', io: 'input' });
  delete parameters.$schema;
  return { ...tool, parameters };
});

function bookingWhen(query: Extract<AssistantInfoQuery, { topic: 'bookings' }>) {
  return (
    query.when ??
    (query.item || query.from || query.to || query.status?.length ? 'all' : 'upcoming')
  );
}

export function readInfoQuery(
  name: string,
  args: unknown,
  history: History,
): AssistantInfoQuery | AssistantClarifyReply | null {
  const topic = topics.find((key) => infoToolName(key) === name);
  if (!topic || typeof args !== 'object' || args === null || Array.isArray(args)) return null;
  const newList = topic === 'bookings' && 'newList' in args ? args.newList : false;
  if (typeof newList !== 'boolean') return null;
  const parsed = AssistantInfoQuery.safeParse({ ...args, topic });
  if (!parsed.success) return null;
  let q = parsed.data;
  // An item refers to the displayed record even if it no longer matches the list filters.
  if ((q.topic === 'bookings' || q.topic === 'notifications') && q.item !== undefined)
    return { topic: q.topic, item: q.item };
  if (q.topic === 'bookings' && q.page !== undefined && !newList) {
    const { topic, page, status, ...filters } = q;
    const previous = lastList(history, topic)?.query;
    if (previous?.topic === topic) {
      const keys = Object.keys(filters) as (keyof typeof filters)[];
      const previousFilters = { ...previous, when: bookingWhen(previous) };
      const sameStatus =
        status === undefined || isDeepStrictEqual(new Set(status), new Set(previous.status));
      if (sameStatus && keys.every((key) => filters[key] === previousFilters[key])) {
        q = { ...previous, page };
      }
    }
  }
  if (q.topic === 'bookings' && q.from && q.to && q.from > q.to) {
    return {
      kind: 'clarify',
      message: null,
      detail: { reason: 'reversedBookingDates', from: q.from, to: q.to },
    };
  }
  if (q.topic === 'bookings' && q.resource && q.resourceNameContains) return null;
  if (q.topic === 'notifications' && q.older) {
    const prev = lastList(history, 'notifications');
    if (prev?.query.topic !== 'notifications') return null;
    return { ...q, unread: prev.query.unread };
  }
  if (
    q.topic === 'rooms' &&
    !(
      q.resources.length ||
      q.highestRated ||
      q.minRating ||
      q.campus ||
      q.building ||
      q.department ||
      q.attendees ||
      q.tags?.length
    )
  )
    return null;
  return q;
}

/** The calendar shows occupied intervals. Overlapping requests add no extra interval. */
function occupiedTimes(bookings: CalendarBooking[]) {
  const intervals: Pick<CalendarBooking, 'start' | 'end' | 'status'>[] = [];
  for (const status of ['pending', 'approved'] as const) {
    let last: (typeof intervals)[number] | undefined;
    // roomCalendar returns bookings in start-time order.
    for (const b of bookings) {
      if (b.status !== status) continue;
      if (last && b.start <= last.end) last.end = Math.max(b.end, last.end);
      else {
        last = { status, start: b.start, end: b.end };
        intervals.push(last);
      }
    }
  }
  return intervals.sort((a, b) => a.start - b.start);
}

async function lookupRooms(
  q: Queryable,
  userId: string,
  query: RoomQuery,
  today: string,
): Promise<RoomFacts | null> {
  const ranked = query.highestRated || query.minRating !== undefined;
  const terms = query.resources.length ? [...new Set(query.resources)] : [''];
  const filters = [sql`r.enabled`];
  const directoryFilters: NonNullable<RoomFacts['directoryFilters']> = {};
  if (query.attendees) {
    directoryFilters.minCapacity = query.attendees;
    filters.push(sql`r.capacity >= ${query.attendees}`);
  }
  for (const [field, table, column] of [
    ['campus', 'campuses', sql`r.campus_id`],
    ['building', 'buildings', sql`r.building_id`],
    ['department', 'departments', sql`r.department_id`],
  ] as const) {
    const term = query[field];
    if (!term) continue;
    const matches = await matchingLocations(q, table, term, directoryFilters.campusId, LIMIT + 1);
    const match = matches[0];
    if (!match || matches.length > 1 || match.suggestion) {
      return {
        topic: 'rooms',
        sections: query.sections,
        items: [],
        choices: [],
        location: {
          field,
          term,
          matches: matches
            .slice(0, LIMIT)
            .map(({ id, code, name, nameEn, campus }) => ({ id, code, name, nameEn, campus })),
          hasMore: matches.length > LIMIT,
        },
      };
    }
    directoryFilters[`${field}Id`] = match.id;
    filters.push(sql`${column} = ${match.id}`);
  }
  if (query.tags?.length) {
    const tags = await resolveTagCodes(q, query.tags);
    if (!tags) return null;
    directoryFilters.tagIds = tags.map((tag) => tag.id);
    filters.push(hasAllTags(directoryFilters.tagIds));
  }
  if (query.minRating !== undefined) filters.push(sql`rating_avg >= ${query.minRating}`);
  const groups = await Promise.all(
    terms.map(async (term) => {
      const rows = await q.query<NamedRef & PublicRatingRow & { exact: boolean }>(sql`
      select r.id, r.code, r.name, r.name_en as "nameEn", ${term ? sql`m.exact` : sql`false`} as exact,
             ${ranked ? sql`rating_avg, rating_count` : sql`null as rating_avg, 0 as rating_count`}
      ${ranked ? sql`${ROOM_LOCATIONS} ${roomRatingJoin}` : sql`from rooms r`}
      ${term ? sql`join (${matchingRooms(term, sql`r.enabled`)}) m on m.id = r.id` : sql``}
      where ${sql.join(filters, sql` and `)}
      order by ${ranked ? RATING_ORDER : sql`r.code, r.id`}
      limit ${LIMIT + 1}`);
      const namedId = rows.length === 1 && rows[0]?.exact ? rows[0].id : undefined;
      const matches = ranked && !namedId ? rows.filter((r) => r.rating_avg !== null) : rows;
      return { term, matches, namedId };
    }),
  );
  const choices: RoomFacts['choices'] = [];
  const selected = new Map<string, NamedRef & PublicRatingRow>();
  const onPage = new Set<string>();
  for (const { term, matches, namedId } of groups) {
    if (namedId) onPage.add(namedId);
    if (!matches.length || (term && !ranked && matches.length > 1)) {
      choices.push({ term, matches: matches.slice(0, LIMIT), hasMore: matches.length > LIMIT });
    } else {
      for (const r of matches) selected.set(r.id, r);
    }
  }
  let ordered = [...selected.values()];
  if (ranked && groups.length > 1 && ordered.length > 1) {
    // Seed the stable rating sort with the database's catalog order across all search terms.
    const catalog = await q.query<{ id: string }>(sql`
      select r.id ${ROOM_LOCATIONS} where r.id = any(${sql.param([...selected.keys()])}::uuid[])
      order by ${CATALOG_ORDER}`);
    ordered = catalog.map(({ id }) => selected.get(id)!).sort(comparePublicRatings);
  }
  // Reserve space for each named resource in a comparison, then fill from the ranked list.
  for (const r of ordered) {
    if (onPage.size === LIMIT) break;
    onPage.add(r.id);
  }
  const ids = ordered.filter((r) => onPage.has(r.id)).map((r) => r.id);
  const rooms = await loadRooms(q, ids, userId);
  const sections = query.sections;
  const items = await Promise.all(
    ids.map(async (id) => {
      const row = rooms.get(id)!;
      const summary = toSummary(row);
      const [reviews, calendar, contacts, gallery] = await Promise.all([
        sections.includes('reviews') ? roomReviews(q, userId, id, { limit: 4 }) : undefined,
        sections.includes('calendar')
          ? roomCalendar(q, userId, id, query.from ?? today, query.days ?? 1)
          : undefined,
        sections.includes('contacts') ? loadContacts(q, id) : undefined,
        sections.includes('photos') ? loadGallery(q, id) : undefined,
      ]);
      return AssistantInfoRoom.parse({
        ...summary,
        description: row.description,
        descriptionEn: row.description_en,
        reviews,
        calendar: calendar?.days.map((d) => ({ ...d, bookings: occupiedTimes(d.bookings) })),
        contacts,
        photos: gallery && [...(summary.photo ? [summary.photo] : []), ...gallery],
      });
    }),
  );
  const hasMore = ordered.length > items.length;
  if (hasMore && query.resources.length) {
    directoryFilters.terms = groups
      .filter(({ matches }) => matches.some((r) => !onPage.has(r.id)))
      .map(({ term }) => term);
  }
  // Broad rating lookups exclude resources without public reviews.
  if (ranked) directoryFilters.minRating = query.minRating ?? 1;
  return {
    topic: 'rooms',
    sections,
    items,
    choices,
    hasMore,
    ...(hasMore || choices.some((choice) => choice.hasMore) ? { directoryFilters } : {}),
  };
}

/** Resume the last list of this kind. The domain service checks ownership on every read. */
function lastList(history: History, topic: 'bookings' | 'notifications') {
  const previous = history.findLast(
    (t) => t.role === 'info' && t.query.topic === topic && t.query.item === undefined,
  );
  return previous?.role === 'info' ? previous : undefined;
}

/** Recover lists that remain visible before the recent chat turns. Their IDs stay server-side. */
export function withEarlierLists(
  history: History,
  refs: readonly AssistantListRef[] = [],
): History {
  const lists: History = [];
  for (const { ids, ...ref } of refs) {
    if (lastList(history, ref.topic)) continue;
    const shown = ids.map((id) => ({ id }));
    lists.push(
      ref.topic === 'bookings'
        ? { role: 'info', query: ref, shown }
        : {
            role: 'info',
            query: { topic: 'notifications', unread: ref.unread },
            shown,
            nextCursor: ref.nextCursor,
          },
    );
  }
  return [...lists, ...history];
}

const endOfNotifications = {
  kind: 'clarify',
  message: null,
  detail: { reason: 'endOfNotifications' },
} as const;

export async function lookupInfo(
  q: Queryable,
  userId: string,
  query: AssistantInfoQuery,
  history: History,
  today: string,
): Promise<AssistantFacts | AssistantClarifyReply | null> {
  const prev =
    query.topic === 'bookings' || query.topic === 'notifications'
      ? lastList(history, query.topic)
      : undefined;
  const item = 'item' in query ? query.item : undefined;
  const id = item ? prev?.shown[item - 1]?.id : undefined;
  if (item && (!id || item > LIMIT)) {
    if (!prev) return null;
    return {
      kind: 'clarify',
      message: null,
      detail: { reason: 'itemOutOfRange', count: Math.min(prev.shown.length, LIMIT) },
    };
  }
  switch (query.topic) {
    case 'rooms':
      return lookupRooms(q, userId, query, today);
    case 'bookings': {
      const { items, total, page, broaderName } = await myBookings(
        q,
        userId,
        {
          when: bookingWhen(query),
          status: query.status,
          page: id ? 1 : (query.page ?? 1),
          pageSize: LIMIT,
        },
        {
          id,
          from: query.from,
          to: query.to,
          resource: query.resource,
          resourceNameContains: query.resourceNameContains,
        },
      );
      if (page > 1 && !items.length && (total > 0 || prev?.shown.length)) {
        return {
          kind: 'clarify',
          message: null,
          detail: total
            ? { reason: 'endOfBookings', lastPage: Math.ceil(total / LIMIT) }
            : { reason: 'noMatchingBookings' },
        };
      }
      return {
        topic: 'bookings',
        items: items.map((b) => AssistantBooking.parse(b)),
        total,
        page,
        broaderName,
      };
    }
    case 'attendance': {
      const record = await attendanceRecord(q, userId, userId);
      return { topic: 'attendance', ...AssistantAttendance.parse(record) };
    }
    case 'notifications': {
      if (query.older && !prev?.nextCursor) return endOfNotifications;
      const { items, unread, nextCursor } = await listNotifications(
        q,
        userId,
        { unread: query.unread, limit: LIMIT, cursor: query.older ? prev?.nextCursor : undefined },
        { id },
      );
      if (query.older && !items.length && !nextCursor) return endOfNotifications;
      return { topic: 'notifications', items, unread, nextCursor };
    }
  }
}

// Share each budget across the requested room-days, including broad six-room weekly comparisons.
const MODEL_CALENDAR_RANGES_PER_KIND = 84;

function calendarDayForModel(
  { day, slots, bookings }: NonNullable<AssistantInfoRoom['calendar']>[number],
  limit: number,
) {
  const openingRanges: Span[] = [];
  for (const { start, end } of slots) {
    const last = openingRanges.at(-1);
    if (last?.end === start) last.end = end;
    else openingRanges.push({ start, end });
  }
  // lookupRooms has already merged overlapping or adjacent bookings of the same status.
  return {
    day,
    slotCount: slots.length,
    openingHours: openingRanges.slice(0, limit).map(formatSpan),
    bookings: bookings.slice(0, limit).map((b) => `${formatSpan(b)} ${b.status}`),
    omittedOpeningRanges: Math.max(0, openingRanges.length - limit),
    omittedBookingRanges: Math.max(0, bookings.length - limit),
  };
}

/** Fields sent to the provider. The browser receives the separately typed facts above. */
export function infoForModel(
  facts: AssistantFacts,
  query: AssistantInfoQuery,
  tz: string,
  now: Date,
) {
  const localTime = (iso: string | null) => {
    if (!iso) return null;
    const { day, minute } = zonedClock(Date.parse(iso), tz);
    return `${day} ${clock(minute)}`;
  };
  switch (facts.topic) {
    case 'rooms': {
      const days = facts.items.reduce((n, room) => n + (room.calendar?.length ?? 0), 0);
      const rangeLimit = Math.floor(MODEL_CALENDAR_RANGES_PER_KIND / Math.max(days, 1));
      return {
        topic: facts.topic,
        sections: facts.sections,
        hasMore: facts.hasMore,
        location: facts.location && {
          field: facts.location.field,
          term: facts.location.term,
          hasMore: facts.location.hasMore,
          matches: facts.location.matches.map(({ code, name, nameEn, campus }) => ({
            code,
            name,
            nameEn,
            campus: campus && { code: campus.code, name: campus.name, nameEn: campus.nameEn },
          })),
        },
        choices: facts.choices.map(({ term, matches, hasMore }) => ({
          term,
          hasMore,
          matches: matches.map(({ code, name, nameEn }) => ({ code, name, nameEn })),
        })),
        items: facts.items.map((r) => ({
          code: r.code,
          name: r.name,
          nameEn: r.nameEn,
          rating: r.rating,
          ...(facts.sections.includes('details')
            ? {
                campus: r.campus.name,
                building: r.building.name,
                floor: r.floor,
                department: r.department.name,
                capacity: r.capacity,
                amenities: r.tags.map((t) => t.name),
                description: r.description.slice(0, 280),
                descriptionEn: r.descriptionEn?.slice(0, 280),
              }
            : {}),
          ...(facts.sections.includes('rules')
            ? { department: r.department.name, rules: r.rules, checkin: r.checkin }
            : {}),
          reviews: r.reviews && {
            histogram: r.reviews.histogram,
            latest: r.reviews.items.map(({ score, body }) => ({
              score,
              excerpt: body.slice(0, 200),
            })),
          },
          calendar: r.calendar?.map((d) => calendarDayForModel(d, rangeLimit)),
          contactCount: r.contacts?.length,
          photoCount: r.photos?.length,
        })),
      };
    }
    case 'bookings':
      return {
        topic: facts.topic,
        currentCampusTime: localTime(now.toISOString()),
        page: facts.page,
        total: facts.total,
        broaderName: facts.broaderName,
        items: facts.items.map((b) => ({
          resource: b.room.code,
          name: b.room.name,
          day: b.day,
          start: clock(b.start),
          end: clock(b.end),
          status: b.status,
          reason: b.outcome.reason,
          checkin:
            b.status === 'approved'
              ? {
                  mode: b.checkin.mode,
                  attendance: b.checkin.attendance,
                  windowOpenNow:
                    b.checkin.mode !== 'none' &&
                    b.checkin.opensAt !== null &&
                    Date.parse(b.checkin.opensAt) <= now.getTime() &&
                    (b.checkin.closesAt === null || now.getTime() < Date.parse(b.checkin.closesAt)),
                  opensAt: localTime(b.checkin.opensAt),
                  closesAt: localTime(b.checkin.closesAt),
                  checkedInAt: localTime(b.checkin.checkedInAt),
                }
              : null,
        })),
      };
    case 'attendance':
      return {
        topic: facts.topic,
        policy: facts.policy,
        allTime: facts.allTime,
        cardCounts: { restrictions: facts.restrictions.length, strikes: facts.strikes.length },
        noShowsTowardNextRestriction: facts.counting,
        restrictedUntil: localTime(facts.restrictedUntil),
        moreRestrictions: facts.restrictions.length > LIMIT,
        moreStrikes: facts.strikes.length > LIMIT,
        restrictions: facts.restrictions
          .slice(0, LIMIT)
          .map(({ source, startsAt, endsAt, active, lifted }) => ({
            source,
            startsAt: localTime(startsAt),
            endsAt: localTime(endsAt),
            active,
            liftedAt: localTime(lifted?.at ?? null),
          })),
        strikes: facts.strikes
          .slice(0, LIMIT)
          .map(({ room, day, start, end, counted, voided }) => ({
            room: room.code,
            day,
            start: clock(start),
            end: clock(end),
            alreadyCountedTowardRestriction: counted,
            voided,
          })),
      };
    case 'notifications':
      return {
        topic: facts.topic,
        unread: facts.unread,
        ...(query.topic === 'notifications' && query.item === undefined
          ? { more: facts.nextCursor !== null }
          : {}),
        items: facts.items.map((n) => ({
          type: n.type,
          createdAt: localTime(n.createdAt),
          unread: n.readAt === null,
          reason: n.payload.reason,
          count: n.payload.count,
          until: localTime(n.payload.until),
          sessions: n.payload.items.slice(0, LIMIT).map(({ roomCode, day, start, end }) => ({
            roomCode,
            day,
            start: clock(start),
            end: clock(end),
          })),
        })),
      };
  }
}
