import { z } from 'zod';
import { OUTCOME_REASONS } from '../errors.ts';
import { MAX_BATCH_ROWS } from '../schedule.ts';
import {
  Day,
  Id,
  Instant,
  Minute,
  OptionalText,
  PageQuery,
  pageOf,
  QueryList,
  RequiredText,
  Text,
} from './common.ts';
import { CheckinMode, Person } from './rooms.ts';
import { ReviewPhotos } from './photos.ts';

export const BOOKING_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'revoked',
  'expired',
] as const;
export const BookingStatus = z.enum(BOOKING_STATUSES);
export type BookingStatus = z.infer<typeof BookingStatus>;

export const ATTENDANCE_STATES = ['expected', 'checked_in', 'no_show', 'excused'] as const;
export const Attendance = z.enum(ATTENDANCE_STATES);
export type Attendance = z.infer<typeof Attendance>;

export const Attendees = z.number().int().min(1).max(100_000);

export const CandidateRow = z
  .object({ roomId: Id, day: Day, start: Minute, end: Minute })
  .refine((r) => r.start < r.end, { path: ['end'], message: 'start must be before end' });

export const PreviewRequest = z.object({
  rows: z.array(CandidateRow).min(1).max(MAX_BATCH_ROWS),
  attendees: Attendees,
});
export type PreviewRequest = z.input<typeof PreviewRequest>;

export const Reason = z.object({
  /** A BookingReason code (see PHYSICAL_REASONS and RULE_REASONS). */
  code: z.string(),
  params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
});
export type Reason = z.infer<typeof Reason>;

export const ROW_CLASSES = ['blocked', 'pending', 'auto'] as const;
export const RowClass = z.enum(ROW_CLASSES);
export type RowClass = z.infer<typeof RowClass>;

export const PreviewRow = z.object({
  roomId: Id,
  day: Day,
  start: Minute,
  end: Minute,
  /** blocked = cannot be booked; pending = needs approval; auto = approved at once. */
  class: RowClass,
  reasons: z.array(Reason),
  /** Rules this user may bypass as a manager of the room (shown as warnings). */
  bypassed: z.array(Reason),
  /** Other people's requests waiting for an overlapping time. */
  competing: z.number().int(),
  /** Echo back when submitting; a changed outcome makes the submission fail with fresh rows. */
  stamp: z.string(),
});
export type PreviewRow = z.infer<typeof PreviewRow>;

export const PreviewResponse = z.object({
  rows: z.array(PreviewRow),
  summary: z.object({
    total: z.number().int(),
    blocked: z.number().int(),
    pending: z.number().int(),
    auto: z.number().int(),
  }),
});
export type PreviewResponse = z.infer<typeof PreviewResponse>;

/** One file of any type may accompany a submission. It is staged first, then claimed by ID. */
export const BOOKING_ATTACHMENT_FIELD = 'file';
export const AttachmentUploadBody = z
  .object({ [BOOKING_ATTACHMENT_FIELD]: z.file().describe('Booking attachment (any type)') })
  .catchall(z.string());

/** A staged upload that a submission can claim within a day. */
export const StagedAttachment = z.object({
  id: Id,
  name: z.string(),
  bytes: z.number().int(),
});
export type StagedAttachment = z.infer<typeof StagedAttachment>;

/** `url` is relative to the application base and always downloads the file. */
export const BookingAttachment = z.object({
  name: z.string(),
  bytes: z.number().int(),
  url: z.string(),
});
export type BookingAttachment = z.infer<typeof BookingAttachment>;

export const SubmitRequest = z.object({
  /** Client-generated per submission; retries with the same key replay the first result. */
  idempotencyKey: z.string().regex(/^[A-Za-z0-9_-]{16,100}$/),
  purpose: RequiredText(200),
  attendees: Attendees,
  /** A staged attachment of this user (see StagedAttachment), shared by every session. */
  attachmentId: Id.optional(),
  /** Submit the bookable rows and skip the blocked ones. */
  onlyAvailable: z.boolean().default(false),
  rows: z
    .array(
      z.object({ roomId: Id, day: Day, start: Minute, end: Minute, stamp: z.string().max(64) }),
    )
    .min(1)
    .max(MAX_BATCH_ROWS),
});
export type SubmitRequest = z.input<typeof SubmitRequest>;

export const BatchResult = z.object({
  batchId: Id,
  bookingIds: z.array(Id),
  approved: z.number().int(),
  pending: z.number().int(),
});
export type BatchResult = z.infer<typeof BatchResult>;

export const BookingRoom = z.object({
  id: Id,
  code: z.string(),
  name: z.string(),
  nameEn: z.string().nullable(),
});

export const CheckinState = z.object({
  mode: CheckinMode,
  opensAt: Instant.nullable(),
  closesAt: Instant.nullable(),
  attendance: Attendance.nullable(),
  checkedInAt: Instant.nullable(),
});
export type CheckinState = z.infer<typeof CheckinState>;

export const BookingOut = z.object({
  id: Id,
  batchId: Id,
  room: BookingRoom,
  day: Day,
  start: Minute,
  end: Minute,
  startsAt: Instant,
  endsAt: Instant,
  status: BookingStatus,
  attendees: z.number().int(),
  purpose: z.string(),
  /** Shared by every booking of the submission. */
  attachment: BookingAttachment.nullable(),
  outcome: z.object({
    reason: z.enum(OUTCOME_REASONS).nullable(),
    note: z.string().nullable(),
    decidedAt: Instant.nullable(),
  }),
  checkin: CheckinState,
  review: z
    .object({
      score: z.number().int(),
      body: z.string(),
      hidden: z.boolean(),
      photos: ReviewPhotos,
    })
    .nullable(),
  applicant: Person,
  createdAt: Instant,
});
export type BookingOut = z.infer<typeof BookingOut>;

export const MyBookingsQuery = PageQuery.extend({
  when: z.enum(['upcoming', 'past', 'all']).default('upcoming'),
  status: QueryList(BookingStatus, 6).optional(),
});
export const BookingPage = pageOf(BookingOut);
export type BookingPage = z.infer<typeof BookingPage>;

export const IdsRequest = z.object({ ids: z.array(Id).min(1).max(300) });

export const ItemResult = z.object({
  id: Id,
  ok: z.boolean(),
  /** Failure code (DecisionFailure, NOT_CANCELLABLE, …) when not ok. */
  code: z.string().nullable(),
});
export const ItemResults = z.object({
  results: z.array(ItemResult),
  succeeded: z.number().int(),
  failed: z.number().int(),
});
export type ItemResults = z.infer<typeof ItemResults>;

export const DECISIONS = ['approve', 'reject', 'revoke'] as const;
export const DecideRequest = z.object({
  action: z.enum(DECISIONS),
  ids: z.array(Id).min(1).max(300),
  /** Shown to the applicant; required for revoking. */
  note: OptionalText(500),
});
export type DecideRequest = z.input<typeof DecideRequest>;

export const ApprovalQuery = PageQuery.extend({
  roomId: Id.optional(),
  from: Day.optional(),
  to: Day.optional(),
});

export const ApprovalItem = BookingOut.extend({
  /** Other waiting requests overlapping this one. */
  competing: z.number().int(),
  /** Overlaps an approved booking: can no longer be approved. */
  conflict: z.boolean(),
});
export type ApprovalItem = z.infer<typeof ApprovalItem>;
export const ApprovalPage = pageOf(ApprovalItem);
export type ApprovalPage = z.infer<typeof ApprovalPage>;

// Only the selected starting points are limited by IdsRequest. A conflict group can span pages.
export const LotteryEntry = BookingOut.pick({
  id: true,
  room: true,
  day: true,
  start: true,
  end: true,
  applicant: true,
  attendees: true,
});
export type LotteryEntry = z.infer<typeof LotteryEntry>;
export const LotteryPlan = z.object({
  token: z.string(),
  groups: z.array(z.array(LotteryEntry).min(2)),
  /** Not in the draw, but may overlap a winner. Listed once across the entire batch. */
  affected: z.array(LotteryEntry),
  /** Selected requests with no eligible conflict, or no longer available. */
  skipped: z.array(Id),
});
export type LotteryPlan = z.infer<typeof LotteryPlan>;
export const LotteryApplyRequest = IdsRequest.extend({ token: z.string().min(1).max(200) });
export type LotteryApplyRequest = z.infer<typeof LotteryApplyRequest>;
export const LotteryResult = z.object({
  drawId: Id,
  /** Same order as the preview. */
  groups: z.array(z.object({ approved: z.array(Id), rejected: z.array(Id) })),
  superseded: z.array(Id),
});
export type LotteryResult = z.infer<typeof LotteryResult>;

export const AdminBookingsQuery = PageQuery.extend({
  roomId: Id.optional(),
  status: QueryList(BookingStatus, 6).optional(),
  attendance: QueryList(Attendance, 4).optional(),
  from: Day.optional(),
  to: Day.optional(),
  /** Applicant name or username. */
  q: Text(64).optional(),
});
export const AdminBookingsExportQuery = AdminBookingsQuery.omit({ page: true, pageSize: true });
