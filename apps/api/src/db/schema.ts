/**
 * Drizzle Kit generates tables, columns, indexes and checks from this schema.
 * migrations/0000_initial.sql also defines the PostgreSQL extensions, app_now(),
 * triggers, booking exclusion constraint and trigram indexes.
 */
import type { OutcomeReason, Slot, WeeklySlots } from '@rooms/shared';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { uuidv7 } from '../lib/ids.ts';

const id = () => uuid().primaryKey().$defaultFn(uuidv7);
const tz = () => timestamp({ withTimezone: true });
const createdAt = () =>
  tz()
    .notNull()
    .default(sql`app_now()`);
const updatedAt = () =>
  tz()
    .notNull()
    .default(sql`app_now()`);
const day = () => date({ mode: 'string' });
const userRef = () => uuid().references(() => users.id, { onDelete: 'set null' });

export const BOOKING_STATUSES = [
  'pending',
  'approved',
  'rejected',
  'cancelled',
  'revoked',
  'expired',
] as const;
export type BookingStatus = (typeof BOOKING_STATUSES)[number];
export const ATTENDANCE = ['expected', 'checked_in', 'no_show', 'excused'] as const;
export type Attendance = (typeof ATTENDANCE)[number];
export const CHECKIN_MODES = ['none', 'app', 'qr'] as const;
export type CheckinMode = (typeof CHECKIN_MODES)[number];
export const APPROVAL_MODES = ['manual', 'auto'] as const;
export type ApprovalMode = (typeof APPROVAL_MODES)[number];

const inList = (values: readonly string[]) =>
  sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', '));

// ---------------------------------------------------------------------------
// Instance

/** Single row fixing instance-wide facts that stored data depends on. */
export const instance = pgTable(
  'instance',
  {
    id: boolean().primaryKey().default(true),
    campusTz: text().notNull(),
    createdAt: createdAt(),
  },
  (t) => [check('instance_singleton', sql`${t.id}`)],
);

// ---------------------------------------------------------------------------
// Catalog

export const campuses = pgTable('campuses', {
  id: id(),
  code: text().notNull().unique(),
  name: text().notNull(),
  nameEn: text(),
  sort: integer().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const buildings = pgTable(
  'buildings',
  {
    id: id(),
    campusId: uuid()
      .notNull()
      .references(() => campuses.id),
    code: text().notNull().unique(),
    name: text().notNull(),
    nameEn: text(),
    sort: integer().notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [unique('buildings_id_campus').on(t.id, t.campusId), index().on(t.campusId)],
);

export const departments = pgTable('departments', {
  id: id(),
  /** Code used by SSO claims and CSV imports. */
  code: text().notNull().unique(),
  name: text().notNull(),
  nameEn: text(),
  sort: integer().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const tags = pgTable('tags', {
  id: id(),
  code: text().notNull().unique(),
  name: text().notNull(),
  nameEn: text(),
  sort: integer().notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const terms = pgTable(
  'terms',
  {
    id: id(),
    name: text().notNull(),
    nameEn: text(),
    firstDay: day().notNull(),
    lastDay: day().notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [check('terms_range', sql`${t.firstDay} <= ${t.lastDay}`), index().on(t.firstDay)],
);

// ---------------------------------------------------------------------------
// People and access

export const users = pgTable(
  'users',
  {
    id: id(),
    username: text().notNull().unique(),
    name: text().notNull(),
    email: text(),
    /** Contact number, shown on the pages of rooms the person manages. */
    phone: text(),
    departmentId: uuid().references(() => departments.id, { onDelete: 'set null' }),
    locale: text().notNull().default('zh-CN'),
    emailDecisions: boolean().notNull().default(true),
    emailApprovals: boolean().notNull().default(true),
    emailAttendance: boolean().notNull().default(true),
    passwordHash: text(),
    enabled: boolean().notNull().default(true),
    /** How the account was created: sso | local | import | admin */
    source: text().notNull(),
    lastLoginAt: tz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('users_username_lower', sql`${t.username} = lower(${t.username})`),
    check('users_locale', sql`${t.locale} in ('zh-CN', 'en')`),
    check('users_source', sql`${t.source} in ('sso', 'local', 'import', 'admin')`),
    index().on(t.departmentId),
  ],
);

export const userIdentities = pgTable(
  'user_identities',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    provider: text().notNull(),
    subject: text().notNull(),
    createdAt: createdAt(),
    lastSeenAt: tz(),
  },
  (t) => [unique().on(t.provider, t.subject), index().on(t.userId)],
);

/** department_id NULL = university-wide administrator. */
export const adminRoles = pgTable(
  'admin_roles',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    departmentId: uuid().references(() => departments.id, { onDelete: 'cascade' }),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('admin_roles_user_department').on(t.userId, t.departmentId).nullsNotDistinct(),
    index().on(t.departmentId),
  ],
);

export const sessions = pgTable(
  'sessions',
  {
    id: id(),
    tokenHash: text().notNull().unique(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    csrfToken: text().notNull(),
    /** sso | local */
    method: text().notNull(),
    idToken: text(),
    ip: inet(),
    userAgent: text(),
    createdAt: createdAt(),
    lastSeenAt: tz()
      .notNull()
      .default(sql`app_now()`),
    expiresAt: tz().notNull(),
  },
  (t) => [index().on(t.userId), index().on(t.expiresAt)],
);

/** Pending SSO logins (state → PKCE verifier, nonce, return path). Single use. */
export const authRequests = pgTable(
  'auth_requests',
  {
    id: text().primaryKey(),
    bindingHash: text().notNull(),
    nonce: text().notNull(),
    codeVerifier: text().notNull(),
    returnTo: text().notNull(),
    createdAt: createdAt(),
    expiresAt: tz().notNull(),
  },
  (t) => [index().on(t.expiresAt)],
);

export const rateLimits = pgTable('rate_limits', {
  key: text().primaryKey(),
  windowStart: tz().notNull(),
  count: integer().notNull(),
});

// ---------------------------------------------------------------------------
// Rooms

/**
 * Uploaded files. Photos (`room_photo`, `review_photo`) are re-encoded images with a size;
 * a `booking_attachment` is stored as uploaded and keeps the uploader's file name.
 */
export const files = pgTable(
  'files',
  {
    id: id(),
    kind: text().notNull(),
    sha256: text().notNull(),
    width: integer(),
    height: integer(),
    bytes: integer().notNull(),
    /** The sanitised original file name of a booking attachment. */
    name: text(),
    createdBy: userRef(),
    createdAt: createdAt(),
    /** A staged review upload can be claimed only by this booking. Cleared on publication. */
    pendingReviewBookingId: uuid().references((): AnyPgColumn => bookings.id, {
      onDelete: 'set null',
    }),
    /** Starts the cleanup grace period again when a review attaches or removes a photo. */
    reviewLinkChangedAt: tz(),
  },
  (t) => [
    check(
      'files_shape',
      sql`case when ${t.kind} = 'booking_attachment'
        then ${t.name} is not null and ${t.width} is null and ${t.height} is null
        else ${t.name} is null and ${t.width} is not null and ${t.height} is not null end`,
    ),
  ],
);

export const rooms = pgTable(
  'rooms',
  {
    id: id(),
    code: text().notNull().unique(),
    name: text().notNull(),
    nameEn: text(),
    campusId: uuid().notNull(),
    buildingId: uuid().notNull(),
    departmentId: uuid()
      .notNull()
      .references(() => departments.id),
    floor: text(),
    capacity: integer().notNull(),
    description: text().notNull().default(''),
    descriptionEn: text(),
    photoId: uuid().references(() => files.id, { onDelete: 'set null' }),
    enabled: boolean().notNull().default(true),
    /** Static token printed in the room's check-in QR code. */
    qrToken: text().notNull().unique(),
    /** Bumped by every schedule change (templates, exceptions); part of plan tokens. */
    scheduleVersion: bigint({ mode: 'number' }).notNull().default(0),
    /** Optimistic concurrency for admin edits of the room record. */
    revision: integer().notNull().default(1),
    // Booking rules
    approvalMode: text().$type<ApprovalMode>().notNull().default('manual'),
    maxAdvanceDays: integer().default(180),
    minLeadMinutes: integer(),
    maxDurationMinutes: integer(),
    maxActiveBookings: integer(),
    departmentOnly: boolean().notNull().default(false),
    // Check-in
    checkinMode: text().$type<CheckinMode>().notNull().default('none'),
    checkinOpenBefore: integer().notNull().default(15),
    checkinCloseAfter: integer().notNull().default(15),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    foreignKey({
      name: 'rooms_building_campus_fk',
      columns: [t.buildingId, t.campusId],
      foreignColumns: [buildings.id, buildings.campusId],
    }),
    check('rooms_capacity', sql`${t.capacity} between 1 and 100000`),
    check('rooms_approval_mode', sql`${t.approvalMode} in (${inList(APPROVAL_MODES)})`),
    check('rooms_checkin_mode', sql`${t.checkinMode} in (${inList(CHECKIN_MODES)})`),
    check(
      'rooms_rules',
      sql`(${t.maxAdvanceDays} is null or ${t.maxAdvanceDays} between 0 and 3650)
        and (${t.minLeadMinutes} is null or ${t.minLeadMinutes} between 0 and 43200)
        and (${t.maxDurationMinutes} is null or ${t.maxDurationMinutes} between 1 and 1440)
        and (${t.maxActiveBookings} is null or ${t.maxActiveBookings} between 1 and 10000)`,
    ),
    check(
      'rooms_checkin_window',
      sql`${t.checkinOpenBefore} between 0 and 1440 and ${t.checkinCloseAfter} between 1 and 1440`,
    ),
    index().on(t.departmentId),
    index().on(t.buildingId),
    index().on(t.campusId),
    index()
      .on(t.photoId)
      .where(sql`${t.photoId} is not null`),
  ],
);

export const roomTags = pgTable(
  'room_tags',
  {
    roomId: uuid()
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    tagId: uuid()
      .notNull()
      .references(() => tags.id, { onDelete: 'cascade' }),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.tagId] }), index().on(t.tagId)],
);

/** Further photos of a room besides its cover (`rooms.photo_id`), in display order. */
export const roomPhotos = pgTable(
  'room_photos',
  {
    roomId: uuid()
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    fileId: uuid()
      .notNull()
      .unique()
      .references(() => files.id, { onDelete: 'cascade' }),
    position: integer().notNull(),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.fileId] }), index().on(t.roomId, t.position)],
);

export const roomGrants = pgTable(
  'room_grants',
  {
    roomId: uuid()
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.userId] }), index().on(t.userId)],
);

// ---------------------------------------------------------------------------
// Timetables

/** Immutable template versions; a family groups the versions of one template. */
export const timeTemplates = pgTable(
  'time_templates',
  {
    id: id(),
    familyId: uuid().notNull(),
    version: integer().notNull(),
    name: text().notNull(),
    nameEn: text(),
    /** NULL = available to every department. */
    departmentId: uuid().references(() => departments.id),
    weekly: jsonb().$type<WeeklySlots>().notNull(),
    archivedAt: tz(),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.familyId, t.version),
    check('time_templates_version', sql`${t.version} >= 1`),
    index().on(t.departmentId),
  ],
);

/** The template in force for a room from `effective_from` until the next assignment. */
export const roomTemplateAssignments = pgTable(
  'room_template_assignments',
  {
    roomId: uuid()
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    effectiveFrom: day().notNull(),
    templateId: uuid()
      .notNull()
      .references(() => timeTemplates.id),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.effectiveFrom] }), index().on(t.templateId)],
);

/** Per-day override of a room's slots; empty slots = closed all day. */
export const roomDayExceptions = pgTable(
  'room_day_exceptions',
  {
    roomId: uuid()
      .notNull()
      .references(() => rooms.id, { onDelete: 'cascade' }),
    day: day().notNull(),
    slots: jsonb().$type<Slot[]>().notNull(),
    note: text().notNull().default(''),
    createdBy: userRef(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.roomId, t.day] })],
);

// ---------------------------------------------------------------------------
// Bookings

export interface BatchResult {
  batchId: string;
  bookingIds: string[];
  approved: number;
  pending: number;
}

export const bookingBatches = pgTable(
  'booking_batches',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    idempotencyKey: text().notNull(),
    requestHash: text().notNull(),
    purpose: text().notNull(),
    attendees: integer().notNull(),
    /** A staged `booking_attachment` file claimed by this submission. */
    attachmentId: uuid()
      .unique()
      .references(() => files.id),
    result: jsonb().$type<BatchResult>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.userId, t.idempotencyKey),
    check('booking_batches_attendees', sql`${t.attendees} between 1 and 100000`),
  ],
);

export const bookings = pgTable(
  'bookings',
  {
    id: id(),
    batchId: uuid()
      .notNull()
      .references(() => bookingBatches.id),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    roomId: uuid()
      .notNull()
      .references(() => rooms.id),
    day: day().notNull(),
    startMin: integer().notNull(),
    endMin: integer().notNull(),
    /** Derived from (day, start_min, end_min) and the campus time zone by trigger. */
    startsAt: tz().notNull(),
    endsAt: tz().notNull(),
    status: text().$type<BookingStatus>().notNull(),
    attendees: integer().notNull(),
    decidedAt: tz(),
    decidedBy: userRef(),
    outcomeReason: text().$type<OutcomeReason>(),
    outcomeNote: text(),
    checkinMode: text().$type<CheckinMode>().notNull().default('none'),
    checkinOpensAt: tz(),
    checkinClosesAt: tz(),
    /** NULL when the room does not require check-in. */
    attendance: text().$type<Attendance>(),
    checkedInAt: tz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('bookings_status', sql`${t.status} in (${inList(BOOKING_STATUSES)})`),
    check(
      'bookings_span',
      sql`${t.startMin} >= 0 and ${t.endMin} <= 1440 and ${t.startMin} < ${t.endMin}`,
    ),
    check('bookings_attendance', sql`${t.attendance} in (${inList(ATTENDANCE)})`),
    check('bookings_checkin_mode', sql`${t.checkinMode} in (${inList(CHECKIN_MODES)})`),
    check(
      'bookings_checkin_consistent',
      sql`(${t.checkinMode} = 'none') = (${t.attendance} is null)
        and (${t.checkinMode} = 'none') = (${t.checkinClosesAt} is null)`,
    ),
    index('bookings_room_day_active')
      .on(t.roomId, t.day, t.startMin)
      .where(sql`${t.status} in ('pending', 'approved')`),
    index('bookings_user_recent').on(
      t.userId,
      t.startsAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('bookings_user_room_active')
      .on(t.userId, t.roomId, t.endsAt)
      .where(sql`${t.status} in ('pending', 'approved')`),
    index('bookings_room_pending')
      .on(t.roomId, t.startsAt, t.id)
      .where(sql`${t.status} = 'pending'`),
    index('bookings_pending_start')
      .on(t.startsAt, t.id)
      .where(sql`${t.status} = 'pending'`),
    index('bookings_checkin_due')
      .on(t.checkinClosesAt)
      .where(sql`${t.status} = 'approved' and ${t.attendance} = 'expected'`),
    index('bookings_room_starts').on(t.roomId, t.startsAt),
    // Administrators' booking lists, newest first.
    index('bookings_recent').on(t.startsAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    // Which rooms are taken at a time on a day, across all rooms (directory "free at").
    index('bookings_day_approved')
      .on(t.day, t.roomId, t.startMin, t.endMin)
      .where(sql`${t.status} = 'approved'`),
    index().on(t.batchId),
  ],
);

export const attendanceEvents = pgTable(
  'attendance_events',
  {
    id: id(),
    bookingId: uuid()
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    /** checked_in | no_show | excused | restored */
    kind: text().notNull(),
    actorId: userRef(),
    note: text(),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.bookingId)],
);

export const bookingRestrictions = pgTable(
  'booking_restrictions',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    startsAt: tz().notNull(),
    endsAt: tz().notNull(),
    /** auto | manual */
    source: text().notNull(),
    note: text(),
    createdBy: userRef(),
    liftedAt: tz(),
    liftedBy: userRef(),
    liftNote: text(),
    createdAt: createdAt(),
  },
  (t) => [
    check('booking_restrictions_range', sql`${t.startsAt} < ${t.endsAt}`),
    check('booking_restrictions_source', sql`${t.source} in ('auto', 'manual')`),
    index().on(t.userId, t.endsAt),
  ],
);

export const noShowStrikes = pgTable(
  'no_show_strikes',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    bookingId: uuid()
      .notNull()
      .unique()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    occurredAt: tz().notNull(),
    /** Set when the no-show was overturned. */
    voided: boolean().notNull().default(false),
    /** The automatic restriction this strike counted towards (strikes count once). */
    restrictionId: uuid().references(() => bookingRestrictions.id),
    createdAt: createdAt(),
  },
  (t) => [index().on(t.userId, t.occurredAt), index().on(t.restrictionId)],
);

export const reviews = pgTable(
  'reviews',
  {
    bookingId: uuid()
      .primaryKey()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    userId: uuid()
      .notNull()
      .references(() => users.id),
    roomId: uuid()
      .notNull()
      .references(() => rooms.id),
    score: smallint().notNull(),
    body: text().notNull(),
    hidden: boolean().notNull().default(false),
    moderationNote: text(),
    moderatedBy: userRef(),
    moderatedAt: tz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check('reviews_score', sql`${t.score} between 1 and 5`),
    index().on(t.roomId, t.createdAt.desc().nullsFirst()),
    // Administrators' review lists, newest first.
    index('reviews_recent').on(t.createdAt.desc().nullsFirst(), t.bookingId.desc().nullsFirst()),
  ],
);

export const reviewPhotos = pgTable(
  'review_photos',
  {
    bookingId: uuid()
      .notNull()
      .references(() => reviews.bookingId, { onDelete: 'cascade' }),
    fileId: uuid()
      .notNull()
      .unique()
      .references(() => files.id),
    position: smallint().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bookingId, t.position] }),
    check('review_photos_position', sql`${t.position} between 0 and 2`),
  ],
);

/** Keep an editor's last accepted attempt across deletion and re-creation of the review. */
export const reviewEditAttempts = pgTable(
  'review_edit_attempts',
  {
    bookingId: uuid()
      .notNull()
      .references(() => bookings.id, { onDelete: 'cascade' }),
    editorId: uuid().notNull(),
    sequence: integer().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.bookingId, t.editorId] }),
    check('review_edit_attempts_sequence', sql`${t.sequence} > 0`),
  ],
);

// ---------------------------------------------------------------------------
// Notifications and email

export const emailOutbox = pgTable(
  'email_outbox',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    /** open → sending → sent | retry | failed | skipped */
    status: text().notNull().default('open'),
    sendAfter: tz().notNull(),
    attempts: integer().notNull().default(0),
    leaseUntil: tz(),
    lastError: text(),
    sentAt: tz(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    check(
      'email_outbox_status',
      sql`${t.status} in ('open', 'sending', 'retry', 'sent', 'failed', 'skipped')`,
    ),
    uniqueIndex('email_outbox_one_open')
      .on(t.userId)
      .where(sql`${t.status} = 'open'`),
    index('email_outbox_due')
      .on(t.sendAfter)
      .where(sql`${t.status} in ('open', 'retry')`),
    index('email_outbox_leased')
      .on(t.leaseUntil)
      .where(sql`${t.status} = 'sending'`),
  ],
);

export const notifications = pgTable(
  'notifications',
  {
    id: id(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    type: text().notNull(),
    /** One business operation (all notifications it produced share this id). */
    opId: uuid().notNull(),
    payload: jsonb().$type<Record<string, unknown>>().notNull(),
    readAt: tz(),
    emailId: uuid().references(() => emailOutbox.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    unique().on(t.opId, t.userId, t.type),
    index('notifications_user_recent').on(
      t.userId,
      t.createdAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    index('notifications_user_unread')
      .on(t.userId)
      .where(sql`${t.readAt} is null`),
    index().on(t.emailId),
  ],
);

// ---------------------------------------------------------------------------
// Audit, settings, jobs

export const auditLog = pgTable(
  'audit_log',
  {
    id: id(),
    actorId: userRef(),
    ip: inet(),
    requestId: text(),
    action: text().notNull(),
    targetType: text(),
    targetId: text(),
    roomId: uuid(),
    departmentId: uuid(),
    data: jsonb().$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index('audit_log_recent').on(t.createdAt.desc().nullsFirst(), t.id.desc().nullsFirst()),
    index('audit_log_room').on(t.roomId, t.createdAt.desc().nullsFirst()),
    index('audit_log_department').on(t.departmentId, t.createdAt.desc().nullsFirst()),
    index('audit_log_actor').on(t.actorId, t.createdAt.desc().nullsFirst()),
  ],
);

export const settings = pgTable('settings', {
  key: text().primaryKey(),
  value: jsonb().notNull(),
  updatedBy: userRef(),
  updatedAt: updatedAt(),
});

export const jobRuns = pgTable('job_runs', {
  name: text().primaryKey(),
  lastStartedAt: tz(),
  lastFinishedAt: tz(),
  lastStatus: text(),
  lastError: text(),
  runs: bigint({ mode: 'number' }).notNull().default(0),
});
