import { z } from 'zod';
import { NamedRef } from './auth.ts';
import { Day, Id, PageQuery, pageOf } from './common.ts';
import { diffDays } from '../schedule.ts';

export const MAX_STATS_DAYS = 366;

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

export const StatsQuery = PageQuery.extend(StatsFilter.shape).refine(rangeOk, rangeIssue);
export const StatsExportQuery = StatsFilter.refine(rangeOk, rangeIssue);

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
  /** approvedMinutes / openMinutes (0…1), null without opening hours. */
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

export const StatsResponse = pageOf(RoomStats).extend({
  from: Day,
  to: Day,
  /** All rooms matching the filter (not only this page). */
  totals: UsageFigures,
});
export type StatsResponse = z.infer<typeof StatsResponse>;
