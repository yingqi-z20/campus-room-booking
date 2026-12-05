import { z } from 'zod';
import { OUTCOME_REASONS } from '../errors.ts';
import { CursorQuery, Day, Id, Instant, Minute, QueryBool } from './common.ts';

export const NOTIFICATION_TYPES = [
  'booking_approved',
  'booking_rejected',
  'booking_revoked',
  'booking_expired',
  'approval_requested',
  'no_show_recorded',
  'attendance_corrected',
  'restriction_applied',
  'restriction_lifted',
] as const;
export const NotificationType = z.enum(NOTIFICATION_TYPES);
export type NotificationType = z.infer<typeof NotificationType>;

/** Which e-mail preference governs a notification type. */
export const EMAIL_CATEGORY: Record<NotificationType, 'decisions' | 'approvals' | 'attendance'> = {
  booking_approved: 'decisions',
  booking_rejected: 'decisions',
  booking_revoked: 'decisions',
  booking_expired: 'decisions',
  approval_requested: 'approvals',
  no_show_recorded: 'attendance',
  attendance_corrected: 'attendance',
  restriction_applied: 'attendance',
  restriction_lifted: 'attendance',
};

export const NotificationItem = z.object({
  bookingId: Id,
  roomId: Id,
  roomCode: z.string(),
  roomName: z.string(),
  roomNameEn: z.string().nullable(),
  day: Day,
  start: Minute,
  end: Minute,
});
export type NotificationItem = z.infer<typeof NotificationItem>;

export const RESTRICTION_SOURCES = ['auto', 'manual'] as const;
export const RestrictionSource = z.enum(RESTRICTION_SOURCES);
export type RestrictionSource = z.infer<typeof RestrictionSource>;

/**
 * Why something happened: an outcome reason (booking_*), the new attendance state
 * (attendance_corrected), the restriction source (restriction_applied), or how a
 * restriction ended (restriction_lifted: manual or strike_voided).
 */
export const NotificationReason = z.enum([
  ...OUTCOME_REASONS,
  'checked_in',
  'no_show',
  'excused',
  ...RESTRICTION_SOURCES,
  'strike_voided',
]);
export type NotificationReason = z.infer<typeof NotificationReason>;

/** Codes and parameters only; texts are rendered in the reader's language. */
export const NotificationPayload = z.object({
  count: z.number().int(),
  /** The first sessions concerned (at most 20), in time order. */
  items: z.array(NotificationItem),
  reason: NotificationReason.nullable(),
  note: z.string().nullable(),
  /** Restriction end (restriction_applied). */
  until: Instant.nullable(),
});
export type NotificationPayload = z.infer<typeof NotificationPayload>;

export const NotificationOut = z.object({
  id: Id,
  type: NotificationType,
  payload: NotificationPayload,
  readAt: Instant.nullable(),
  createdAt: Instant,
});
export type NotificationOut = z.infer<typeof NotificationOut>;

export const NotificationList = z.object({
  items: z.array(NotificationOut),
  nextCursor: z.string().nullable(),
  unread: z.number().int(),
});
export type NotificationList = z.infer<typeof NotificationList>;

export const MarkReadRequest = z
  .object({ ids: z.array(Id).min(1).max(200).optional(), all: z.literal(true).optional() })
  .refine((r) => (r.ids === undefined) !== (r.all === undefined), {
    message: 'either ids or all',
  });
export type MarkReadRequest = z.input<typeof MarkReadRequest>;

export const NotificationQuery = CursorQuery.extend({
  /** Only unread notifications. */
  unread: QueryBool.optional(),
});

export const UnreadCount = z.object({ unread: z.number().int() });
