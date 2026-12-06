import { z } from 'zod';
import { BookingRoom } from './bookings.ts';
import { Day, Id, Instant, Minute, PageQuery, pageOf, QueryBool, RequiredText } from './common.ts';
import { RestrictionSource } from './notifications.ts';
import { Person } from './rooms.ts';
import { NoShowPolicy } from './settings.ts';

/** Check-in by the applicant; QR rooms need the token printed in the room. */
export const CheckinRequest = z.object({ token: z.string().min(1).max(100).optional() });

/** Check-in from the room's QR code: finds the applicant's booking whose window is open. */
export const RoomCheckinRequest = z.object({ roomId: Id, token: z.string().min(1).max(100) });

export const ATTENDANCE_TARGETS = ['checked_in', 'no_show', 'excused'] as const;

/** A manager's correction of attendance records (the reason is shown to the applicant). */
export const AttendanceRequest = z.object({
  ids: z.array(Id).min(1).max(300),
  attendance: z.enum(ATTENDANCE_TARGETS),
  note: RequiredText(500),
});
export type AttendanceRequest = z.input<typeof AttendanceRequest>;

export const Restriction = z.object({
  id: Id,
  user: Person,
  source: RestrictionSource,
  startsAt: Instant,
  endsAt: Instant,
  note: z.string().nullable(),
  createdBy: Person.nullable(),
  createdAt: Instant,
  lifted: z.object({ at: Instant, by: Person.nullable(), note: z.string().nullable() }).nullable(),
  /** In force now (started, not ended, not lifted). */
  active: z.boolean(),
});
export type Restriction = z.infer<typeof Restriction>;

export const RestrictionQuery = PageQuery.extend({
  userId: Id.optional(),
  /** Only restrictions in force now. */
  active: QueryBool.optional(),
});
export const RestrictionPage = pageOf(Restriction);
export type RestrictionPage = z.infer<typeof RestrictionPage>;

export const RestrictRequest = z.object({
  userId: Id,
  days: z.number().int().min(1).max(365),
  note: RequiredText(500),
});
export type RestrictRequest = z.input<typeof RestrictRequest>;

export const LiftRequest = z.object({ note: RequiredText(500) });

export const Strike = z.object({
  bookingId: Id,
  room: BookingRoom,
  day: Day,
  start: Minute,
  end: Minute,
  occurredAt: Instant,
  /** Overturned by a manager. */
  voided: z.boolean(),
  /** Already counted towards an automatic restriction (strikes count once). */
  counted: z.boolean(),
});
export type Strike = z.infer<typeof Strike>;

/** A person's attendance standing: for themselves, or for administrators. */
export const AttendanceRecord = z.object({
  policy: NoShowPolicy,
  restrictedUntil: Instant.nullable(),
  /** No-shows within the policy window that count towards the next restriction. */
  counting: z.number().int(),
  /** All-time counts before applying the recent-history limit. No-shows exclude voided strikes. */
  allTime: z.object({
    restrictions: z.number().int(),
    noShows: z.number().int(),
    voidedNoShows: z.number().int(),
  }),
  restrictions: z.array(Restriction),
  strikes: z.array(Strike),
});
export type AttendanceRecord = z.infer<typeof AttendanceRecord>;
