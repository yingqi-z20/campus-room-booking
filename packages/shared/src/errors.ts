/**
 * Error and reason codes shared by the API and the web client. Every message shown to
 * users is rendered from a code plus parameters via the message catalogs (see ./i18n).
 */

/** HTTP-level error codes and their status. */
export const ERROR_STATUS = {
  // Generic
  VALIDATION_FAILED: 400,
  BAD_REQUEST: 400,
  UNAUTHENTICATED: 401,
  CSRF_FAILED: 403,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  CONFLICT: 409,
  /** A booking preview no longer matches; the response carries fresh rows. */
  STALE_PREVIEW: 409,
  /** A confirmation token (schedule change, grants, …) no longer matches; re-preview. */
  STALE_PLAN: 409,
  PAYLOAD_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  /** Same idempotency key reused with a different request body. */
  IDEMPOTENCY_MISMATCH: 422,
  RATE_LIMITED: 429,
  INTERNAL: 500,
  /** A database operation timed out or photo processing is at capacity. The request can be retried. */
  BUSY: 503,
  FEATURE_DISABLED: 503,
  UPSTREAM_FAILED: 502,

  // Authentication
  LOGIN_FAILED: 401,
  LOCAL_LOGIN_DISABLED: 403,
  SSO_DISABLED: 404,
  SSO_FAILED: 400,
  SSO_STATE_INVALID: 400,
  SSO_MISSING_CLAIM: 400,
  SSO_INVALID_CLAIM: 400,
  SSO_ACCOUNT_CONFLICT: 409,
  ACCOUNT_DISABLED: 403,
  PASSWORD_POLICY: 400,

  // Administration
  DUPLICATE: 409,
  IN_USE: 409,
  INVALID_REFERENCE: 400,
  TEMPLATE_NOT_APPLICABLE: 400,
  TEMPLATE_EMPTY: 400,
  DAY_IN_PAST: 400,
  TOO_MANY_ITEMS: 400,
  LAST_ADMIN: 409,
  /** Administrators cannot disable themselves or drop their own university role. */
  SELF_LOCKOUT: 409,
  IMPORT_INVALID: 400,
  /** No address to send a test e-mail to. */
  EMAIL_MISSING: 409,
  /** SMTP accepted the test message. Retrying would send another copy. */
  MAIL_SENT_AUDIT_FAILED: 500,
  /** The recipient's domain is outside MAIL_RECIPIENT_DOMAINS. */
  RECIPIENT_NOT_ALLOWED: 409,

  // Bookings
  NO_BOOKABLE_ROWS: 409,
  CONFLICTS_UNRESOLVED: 409,
  NOT_CANCELLABLE: 409,
  REASON_REQUIRED: 400,
  REVIEW_NOT_ALLOWED: 409,
  REVIEW_EXISTS: 409,
  REVIEW_HIDDEN: 409,
  CHECKIN_NOT_REQUIRED: 409,
  CHECKIN_NOT_OPEN: 409,
  CHECKIN_CLOSED: 409,
  CHECKIN_TOKEN_INVALID: 400,
  /** No booking of yours in this room has its check-in window open now. */
  CHECKIN_NO_BOOKING: 404,

  // Files
  INVALID_IMAGE: 400,
  PHOTO_UPLOAD_TIMEOUT: 408,
  UPLOAD_TIMEOUT: 408,
  REVIEW_PHOTO_UPLOAD_LIMIT: 429,
  /** The room already has the most gallery photos it may have. */
  GALLERY_FULL: 409,
  /** The staged booking attachment is gone, older than a day, someone else's, or already used. */
  ATTACHMENT_EXPIRED: 400,
  ATTACHMENT_UPLOAD_LIMIT: 429,
} as const;

export type ErrorCode = keyof typeof ERROR_STATUS;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_STATUS, value);
}

/** Why a booking row cannot be booked by anyone (not overridable). */
export const PHYSICAL_REASONS = [
  'ROOM_UNAVAILABLE',
  'START_PASSED',
  'CAPACITY_EXCEEDED',
  'NOT_ALIGNED',
  'DAY_CLOSED',
  'CONFLICT_APPROVED',
  'NONEXISTENT_LOCAL_TIME',
  /** The applicant already has a request waiting for this time in this room. */
  'ALREADY_REQUESTED',
] as const;

/** Booking rules a room's managers may bypass for their own requests. */
export const RULE_REASONS = [
  'RULE_TOO_FAR_AHEAD',
  'RULE_TOO_LATE',
  'RULE_MAX_DURATION',
  'RULE_QUOTA',
  'RULE_DEPARTMENT_ONLY',
  'USER_RESTRICTED',
] as const;

export type PhysicalReason = (typeof PHYSICAL_REASONS)[number];
export type RuleReason = (typeof RULE_REASONS)[number];
export type BookingReason = PhysicalReason | RuleReason;

/** Per-item failure codes of list operations (approve / reject / revoke / cancel). */
export const DECISION_FAILURES = [
  'NOT_FOUND',
  'FORBIDDEN',
  'ALREADY_DECIDED',
  'BOOKING_STARTED',
  'REASON_REQUIRED',
  ...PHYSICAL_REASONS,
] as const;
export type DecisionFailure = (typeof DECISION_FAILURES)[number];

/** Why a booking left the pending/approved states (stored with the booking). */
export const OUTCOME_REASONS = [
  'manual',
  'superseded',
  'schedule_changed',
  'room_disabled',
  'expired',
  'user',
  /** Withdrawn because an administrator disabled the account. */
  'account_disabled',
] as const;
export type OutcomeReason = (typeof OUTCOME_REASONS)[number];

/**
 * Message parameters named `until` or ending in `At` are ISO-8601 instants; clients
 * render them as campus wall time in the reader's language.
 */
export const INSTANT_PARAMS = /^(until|.+At)$/;

export interface ErrorBody {
  error: {
    code: ErrorCode;
    /** Interpolation parameters for the message catalog. */
    params?: Record<string, string | number> | undefined;
    /** Field-level problems for VALIDATION_FAILED / IMPORT_INVALID. */
    issues?: { path: string; code: string; message?: string | undefined }[] | undefined;
    /** Extra machine-readable data (e.g. fresh preview rows for STALE_PREVIEW). */
    data?: unknown;
    requestId?: string | undefined;
  };
}
