import { z } from 'zod';
import { NamedRef } from './auth.ts';
import { Day, Id, PageQuery, pageOf } from './common.ts';
import { diffDays } from '../schedule.ts';

export const MAX_STATS_DAYS = 366;
/** Rooms on one page of the statistics dashboard. */
export const STATS_ROOM_PAGE_SIZE = 50;
/** Periods of up to this many days are charted day by day, longer ones by campus week. */
export const STATS_DAILY_DAYS = 35;

const Range = { from: Day, to: Day };
const rangeOk = (q: { from: string; to: string }) =>
  q.from <= q.to && diffDays(q.from, q.to) < MAX_STATS_DAYS;
const rangeIssue = { path: ['to'], message: `range of at most ${MAX_STATS_DAYS} days` };

export const StatsFilter = z.object({
  ...Range,
  campusId: Id.optional(),
  departmentId: Id.optional(),
  roomId: Id.optional(),
});

/** How the room list is ordered: by room (the catalog order) or by one of its figures. */
export const STATS_SORTS = [
  'room',
  'requests',
  'approved',
  'utilization',
  'noShow',
  'decision',
  'rating',
] as const;
export type StatsSort = (typeof STATS_SORTS)[number];
export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

/** By default rooms come in catalog order and figures largest first. */
export const defaultOrder = (sort: StatsSort): SortOrder => (sort === 'room' ? 'asc' : 'desc');

export const StatsQuery = PageQuery.extend({
  ...StatsFilter.shape,
  sort: z.enum(STATS_SORTS).default('room'),
  /** Rooms without the figure (no opening hours, no decisions, no reviews) always come last. */
  order: z.enum(SORT_ORDERS).optional(),
}).refine(rangeOk, rangeIssue);
export const StatsExportQuery = StatsFilter.refine(rangeOk, rangeIssue);
export const StatsOverviewQuery = StatsExportQuery;

export const UsageFigures = z.object({
  bookings: z.object({
    total: z.number().int(),
    pending: z.number().int(),
    approved: z.number().int(),
    rejected: z.number().int(),
    cancelled: z.number().int(),
    revoked: z.number().int(),
    expired: z.number().int(),
  }),
  /** Opening hours in the range (minutes). */
  openMinutes: z.number().int(),
  /** Approved booking time within opening hours (minutes). */
  approvedMinutes: z.number().int(),
  /** approvedMinutes / openMinutes (0…1), rounded to four decimals, null without opening hours. */
  utilization: z.number().nullable(),
  attendance: z.object({
    checkedIn: z.number().int(),
    noShow: z.number().int(),
    excused: z.number().int(),
  }),
  /** Mean hours from request to approval or rejection by a person. */
  decisionHours: z.number().nullable(),
  /** Mean hours that waiting requests have waited so far. */
  waitingHours: z.number().nullable(),
  rating: z.object({ average: z.number().nullable(), count: z.number().int() }),
});
export type UsageFigures = z.infer<typeof UsageFigures>;

/** Exact utilization for comparison and display. Round only at the desired output precision. */
export function utilizationOf({
  approvedMinutes,
  openMinutes,
}: Pick<UsageFigures, 'approvedMinutes' | 'openMinutes'>): number | null {
  return openMinutes > 0 ? approvedMinutes / openMinutes : null;
}

export const RoomStats = UsageFigures.extend({
  room: z.object({
    id: Id,
    code: z.string(),
    name: z.string(),
    nameEn: z.string().nullable(),
    department: NamedRef,
    enabled: z.boolean(),
  }),
});
export type RoomStats = z.infer<typeof RoomStats>;

export const RoomStatsPage = pageOf(RoomStats);
export type RoomStatsPage = z.infer<typeof RoomStatsPage>;

export const StatsResponse = RoomStatsPage.extend({
  from: Day,
  to: Day,
  /** All rooms matching the filter (not only this page). */
  totals: UsageFigures,
});
export type StatsResponse = z.infer<typeof StatsResponse>;

const Count = z.number().int();

/** One day, or one campus week (Monday to Sunday) cut to the period. */
export const TrendPoint = z.object({
  from: Day,
  to: Day,
  openMinutes: Count,
  approvedMinutes: Count,
  /** Requests whose session falls on these days, as in `UsageFigures.bookings`. */
  requests: Count,
  approved: Count,
});
export type TrendPoint = z.infer<typeof TrendPoint>;

/** Opening hours and approved time within one hour of one weekday, over the period. */
export const HourCell = z.object({
  /** 1 = Monday … 7 = Sunday. */
  weekday: z.number().int().min(1).max(7),
  /** The hour starting at this many hours after midnight. */
  hour: z.number().int().min(0).max(23),
  openMinutes: Count,
  approvedMinutes: Count,
});
export type HourCell = z.infer<typeof HourCell>;

/** The figures of the rooms of one department or building. */
export const GroupStats = UsageFigures.extend({ group: NamedRef, rooms: Count });
export type GroupStats = z.infer<typeof GroupStats>;

/** Requests by people of one department (their department now), in the rooms counted. */
export const ApplicantDepartment = z.object({
  /** Null for people without a department. */
  department: NamedRef.nullable(),
  requests: Count,
  approved: Count,
  /** Length of the approved sessions (minutes), opening hours or not. */
  bookedMinutes: Count,
});
export type ApplicantDepartment = z.infer<typeof ApplicantDepartment>;

export const StatsOverview = z.object({
  from: Day,
  to: Day,
  /** Rooms matching the filter. */
  rooms: Count,
  totals: UsageFigures,
  interval: z.enum(['day', 'week']),
  trend: z.array(TrendPoint),
  /** Only hours with opening hours on that weekday in the period. */
  hours: z.array(HourCell),
  /** In catalog order. */
  byDepartment: z.array(GroupStats),
  byBuilding: z.array(GroupStats),
  /** Most approved time first. */
  byApplicantDepartment: z.array(ApplicantDepartment),
});
export type StatsOverview = z.infer<typeof StatsOverview>;
