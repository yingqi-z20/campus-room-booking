import { z } from 'zod';
import { NamedRef } from './auth.ts';
import { Code } from './catalog.ts';
import {
  Day,
  DaySlots,
  Id,
  Instant,
  LocaleSchema,
  LongText,
  Minute,
  OptionalText,
  PageQuery,
  pageOf,
  QueryBool,
  QueryList,
  RequiredText,
  Text,
  WeeklySchema,
} from './common.ts';

export const APPROVAL_MODES = ['manual', 'auto'] as const;
export const ApprovalMode = z.enum(APPROVAL_MODES);
export const CHECKIN_MODES = ['none', 'app', 'qr'] as const;
export const CheckinMode = z.enum(CHECKIN_MODES);
export type CheckinMode = z.infer<typeof CheckinMode>;

/** Booking rules; managers of the room may bypass all but the approval mode. */
export const RoomRules = z.object({
  approvalMode: ApprovalMode,
  /** Furthest bookable day, counted from today (null = unlimited). */
  maxAdvanceDays: z.number().int().min(0).max(3650).nullable(),
  /** Minimum minutes between booking and start (null = none). */
  minLeadMinutes: z.number().int().min(0).max(43_200).nullable(),
  maxDurationMinutes: z.number().int().min(1).max(1440).nullable(),
  /** Upcoming (pending or approved) sessions per person in this room. */
  maxActiveBookings: z.number().int().min(1).max(10_000).nullable(),
  departmentOnly: z.boolean(),
});
export type RoomRules = z.infer<typeof RoomRules>;

export const CheckinRules = z.object({
  mode: CheckinMode,
  /** The window opens this many minutes before the start … */
  openBefore: z.number().int().min(0).max(1440),
  /** … and closes this many minutes after it. */
  closeAfter: z.number().int().min(1).max(1440),
});
export type CheckinRules = z.infer<typeof CheckinRules>;

export const DEFAULT_RULES: RoomRules = {
  approvalMode: 'manual',
  maxAdvanceDays: 180,
  minLeadMinutes: null,
  maxDurationMinutes: null,
  maxActiveBookings: null,
  departmentOnly: false,
};
export const DEFAULT_CHECKIN: CheckinRules = { mode: 'none', openBefore: 15, closeAfter: 15 };

export const RoomPhotoMediaType = z.enum(['image/jpeg', 'image/png', 'image/webp']);
export const ROOM_PHOTO_UPLOAD_FIELD = 'photo';
export const RoomPhotoUploadBody = z
  .object({ [ROOM_PHOTO_UPLOAD_FIELD]: z.file().describe('Resource photo') })
  .catchall(z.string());

/** Image URLs relative to the application base (the web client sets `<base href>`). */
export const RoomPhoto = z.object({ id: Id, thumb: z.string(), large: z.string() });
export type RoomPhoto = z.infer<typeof RoomPhoto>;
/** Photos a room may have besides its cover. */
export const MAX_GALLERY_PHOTOS = 8;

export const SlotOut = z.object({
  start: Minute,
  end: Minute,
  label: z.string(),
  labelEn: z.string().optional(),
});

export const RoomSummary = z.object({
  id: Id,
  code: z.string(),
  name: z.string(),
  nameEn: z.string().nullable(),
  floor: z.string().nullable(),
  capacity: z.number().int(),
  campus: NamedRef,
  building: NamedRef,
  department: NamedRef,
  tags: z.array(NamedRef),
  photo: RoomPhoto.nullable(),
  enabled: z.boolean(),
  rules: RoomRules,
  checkin: CheckinRules,
  rating: z.object({ average: z.number().nullable(), count: z.number().int() }),
  /** Set when the list is filtered by a free time span: competing pending requests. */
  availability: z.object({ competing: z.number().int() }).nullable(),
});
export type RoomSummary = z.infer<typeof RoomSummary>;

export const CONTACT_ROLES = ['manager', 'department'] as const;

/**
 * Someone to ask about a room: its room managers, or when it has none, the administrators
 * of its department (the people who handle its requests).
 */
export const RoomContact = z.object({
  id: Id,
  name: z.string(),
  role: z.enum(CONTACT_ROLES),
  phone: z.string().nullable(),
  email: z.string().nullable(),
});
export type RoomContact = z.infer<typeof RoomContact>;

export const RoomDetail = RoomSummary.extend({
  description: z.string(),
  descriptionEn: z.string().nullable(),
  /** Further photos besides the cover, in display order. */
  gallery: z.array(RoomPhoto).max(MAX_GALLERY_PHOTOS),
  contacts: z.array(RoomContact),
  revision: z.number().int(),
  canManage: z.boolean(),
  canEdit: z.boolean(),
});
export type RoomDetail = z.infer<typeof RoomDetail>;

export const ROOM_SCOPES = ['bookable', 'managed', 'editable'] as const;

export const ROOM_LIST_SORTS = [
  'default',
  'capacityAsc',
  'capacityDesc',
  'ratingDesc',
  'nameAsc',
  'nameDesc',
  'codeAsc',
  'codeDesc',
] as const;

/** Each of a stored code's 64 characters can fold to up to three, including combining marks. */
export const RoomCodeSpelling = RequiredText(64 * 3);
export const MAX_ROOM_LOOKUP_CODES = 100;
export const MAX_ROOM_SEARCH_LENGTH = 120;

export const RoomListQuery = PageQuery.extend({
  sort: z.enum(ROOM_LIST_SORTS).default('default'),
  /** Interface language for name ordering. Defaults to the reader's language. */
  sortLocale: LocaleSchema.optional(),
  q: Text(MAX_ROOM_SEARCH_LENGTH).optional(),
  /** Continue a resource lookup at its best matching code or name, before other filters. */
  matchResource: RequiredText(MAX_ROOM_SEARCH_LENGTH).optional(),
  minRating: z.coerce.number().min(1).max(5).optional(),
  campusId: Id.optional(),
  buildingId: Id.optional(),
  departmentId: Id.optional(),
  /** Rooms having all of these tags. */
  tagIds: QueryList(Id, 20).optional(),
  minCapacity: z.coerce.number().int().min(1).max(100_000).optional(),
  /** With `start` and `end`: only rooms open and not booked for that span. */
  day: Day.optional(),
  start: z.coerce.number().int().min(0).max(1440).optional(),
  end: z.coerce.number().int().min(0).max(1440).optional(),
  /** Exactly these room IDs, e.g. to label a booking list. */
  ids: QueryList(Id, 100).optional(),
  /** Room codes, compared case-insensitively. */
  codes: QueryList(RoomCodeSpelling, MAX_ROOM_LOOKUP_CODES).optional(),
  /** bookable = enabled rooms; managed / editable = rooms I manage / edit (incl. disabled). */
  scope: z.enum(ROOM_SCOPES).default('bookable'),
  enabled: QueryBool.optional(),
}).refine(
  (q) =>
    (q.day === undefined && q.start === undefined && q.end === undefined) ||
    (q.day !== undefined && q.start !== undefined && q.end !== undefined && q.start < q.end),
  { path: ['end'], message: 'day, start and end go together' },
);
export type RoomListQuery = z.input<typeof RoomListQuery>;
export const RoomPage = pageOf(RoomSummary);
export type RoomPage = z.infer<typeof RoomPage>;

export const RoomCodeLookup = z.object({
  codes: z.array(RoomCodeSpelling).min(1).max(MAX_ROOM_LOOKUP_CODES),
});
export const RoomCodeMatches = z
  .array(
    z.object({
      requested: RoomCodeSpelling,
      room: NamedRef.nullable().describe('Null when multiple resources match and none is exact.'),
    }),
  )
  .describe('One entry per requested code that matches at least one enabled resource.');
export type RoomCodeMatches = z.infer<typeof RoomCodeMatches>;

// ---- Calendar ----

export const CalendarQuery = z.object({
  from: Day,
  days: z.coerce.number().int().min(1).max(42).default(7),
});

export const Person = z.object({ id: Id, name: z.string(), username: z.string() });
export type Person = z.infer<typeof Person>;

export const CalendarBooking = z.object({
  /** Visible for the viewer's own bookings and to managers of the room. */
  id: Id.nullable(),
  start: Minute,
  end: Minute,
  status: z.enum(['pending', 'approved']),
  mine: z.boolean(),
  applicant: Person.nullable(),
  purpose: z.string().nullable(),
  attendees: z.number().int().nullable(),
});
export type CalendarBooking = z.infer<typeof CalendarBooking>;

export const CalendarDay = z.object({
  day: Day,
  /** Open slots of the day (empty = closed). */
  slots: z.array(SlotOut),
  /** True when a one-day exception replaced the regular template. */
  exception: z.boolean(),
  note: z.string().nullable(),
  bookings: z.array(CalendarBooking),
});
export type CalendarDay = z.infer<typeof CalendarDay>;

export const CalendarResponse = z.object({ roomId: Id, days: z.array(CalendarDay) });
export type CalendarResponse = z.infer<typeof CalendarResponse>;

// ---- Administration ----

const OptionalLongText = (max: number) =>
  LongText(max)
    .nullish()
    .transform((s) => (s ? s : null));

export const RoomFields = z.object({
  code: Code,
  name: RequiredText(80),
  nameEn: OptionalText(120),
  campusId: Id,
  buildingId: Id,
  departmentId: Id,
  floor: OptionalText(20),
  capacity: z.number().int().min(1).max(100_000),
  description: LongText(2500).default(''),
  descriptionEn: OptionalLongText(2500),
  tagIds: z.array(Id).max(50).default([]),
});

export const CreateRoomRequest = RoomFields.extend({
  /** Time template applied from today. */
  templateId: Id,
  enabled: z.boolean().default(true),
  rules: RoomRules.partial().optional(),
  checkin: CheckinRules.partial().optional(),
});
export type CreateRoomRequest = z.input<typeof CreateRoomRequest>;

export const AFFECTED_POLICIES = ['keep', 'revoke'] as const;
export const AffectedPolicy = z.enum(AFFECTED_POLICIES);

export const UpdateRoomRequest = RoomFields.extend({
  /** The revision the edit is based on (optimistic concurrency). */
  revision: z.number().int(),
  enabled: z.boolean(),
  /** When disabling: what happens to upcoming approved bookings (pending ones are rejected). */
  approvedPolicy: AffectedPolicy.default('revoke'),
});
export type UpdateRoomRequest = z.input<typeof UpdateRoomRequest>;

export const TemplateRef = z.object({
  id: Id,
  familyId: Id,
  version: z.number().int(),
  name: z.string(),
  nameEn: z.string().nullable(),
});
export type TemplateRef = z.infer<typeof TemplateRef>;

export const AdminRoomDetail = RoomDetail.extend({
  scheduleVersion: z.number().int(),
  upcoming: z.object({ pending: z.number().int(), approved: z.number().int() }),
  assignments: z.array(z.object({ effectiveFrom: Day, template: TemplateRef })),
  managers: z.array(Person),
});
export type AdminRoomDetail = z.infer<typeof AdminRoomDetail>;

export const Impact = z.object({
  rejected: z.number().int(),
  revoked: z.number().int(),
  kept: z.number().int(),
});
export type Impact = z.infer<typeof Impact>;

export const UpdateRoomResponse = z.object({ room: AdminRoomDetail, impact: Impact });

/** The room's gallery photos, all of them, in their new order. */
export const GalleryOrderRequest = z.object({
  fileIds: z.array(Id).max(MAX_GALLERY_PHOTOS),
});
export type GalleryOrderRequest = z.input<typeof GalleryOrderRequest>;
export const GalleryResponse = z.object({ gallery: z.array(RoomPhoto) });

export const UpdateRulesRequest = z.object({
  roomIds: z.array(Id).min(1).max(300),
  rules: RoomRules.partial().default({}),
  checkin: CheckinRules.partial().default({}),
});
export type UpdateRulesRequest = z.input<typeof UpdateRulesRequest>;

export const UpdateRulesResponse = z.object({
  updated: z.number().int(),
  /** Pending requests approved because a room switched to automatic approval. */
  approved: z.number().int(),
  /** … and the overlapping requests that lost to them. */
  rejected: z.number().int(),
});

// ---- Time templates ----

export const TemplateVersion = TemplateRef.extend({
  departmentId: Id.nullable(),
  weekly: z.array(z.array(SlotOut)),
  createdAt: Instant,
});
export type TemplateVersion = z.infer<typeof TemplateVersion>;

export const TemplateFamily = z.object({
  familyId: Id,
  department: NamedRef.nullable(),
  latest: TemplateVersion,
  versions: z.array(
    z.object({ id: Id, version: z.number().int(), name: z.string(), createdAt: Instant }),
  ),
  /** Rooms whose current or future schedule uses a version of this family. */
  rooms: z.number().int(),
  archived: z.boolean(),
  canEdit: z.boolean(),
});
export type TemplateFamily = z.infer<typeof TemplateFamily>;

export const TemplateListQuery = z.object({
  departmentId: Id.optional(),
  archived: QueryBool.default(false),
});

export const TemplateInput = z.object({
  name: RequiredText(70),
  nameEn: OptionalText(100),
  /** null = public template, usable by every department. */
  departmentId: Id.nullable().default(null),
  weekly: WeeklySchema,
});
export type TemplateInput = z.input<typeof TemplateInput>;

export const TemplateVersionInput = TemplateInput.omit({ departmentId: true });
export type TemplateVersionInput = z.input<typeof TemplateVersionInput>;

// ---- Schedule changes ----

export const ScheduleOp = z.discriminatedUnion('kind', [
  /** Switch to a template version from a day on (until the next later switch). */
  z.object({ kind: z.literal('template'), templateId: Id, effectiveFrom: Day }),
  /** Replace the slots of some days (empty slots = closed). */
  z.object({ kind: z.literal('exception'), days: z.array(Day).min(1).max(366), slots: DaySlots }),
  /** Drop one-day exceptions: those days follow the template again. */
  z.object({ kind: z.literal('restore'), days: z.array(Day).min(1).max(366) }),
]);
export type ScheduleOp = z.infer<typeof ScheduleOp>;

export const ScheduleChangeRequest = z.object({
  roomIds: z.array(Id).min(1).max(300),
  op: ScheduleOp,
  /** Upcoming approved bookings that no longer fit: keep them or revoke them. */
  approvedPolicy: AffectedPolicy,
  /** Shown on the calendar for exceptions and to affected applicants. */
  note: OptionalText(160),
});
export type ScheduleChangeRequest = z.input<typeof ScheduleChangeRequest>;

export const ScheduleApplyRequest = ScheduleChangeRequest.extend({ token: z.string().max(200) });
export type ScheduleApplyRequest = z.input<typeof ScheduleApplyRequest>;

export const AffectedBooking = z.object({
  id: Id,
  roomId: Id,
  day: Day,
  start: Minute,
  end: Minute,
  status: z.enum(['pending', 'approved']),
  applicant: Person,
});
export type AffectedBooking = z.infer<typeof AffectedBooking>;

export const SchedulePlan = z.object({
  /** Send back with the same request to apply exactly this plan. */
  token: z.string(),
  roomDays: z.number().int(),
  pendingCount: z.number().int(),
  approvedCount: z.number().int(),
  /** The first affected bookings of each kind (at most 200 each). */
  pending: z.array(AffectedBooking),
  approved: z.array(AffectedBooking),
});
export type SchedulePlan = z.infer<typeof SchedulePlan>;

export const ScheduleApplyResult = Impact;
