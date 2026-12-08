import { z } from 'zod';
import { Day, Id, Instant, LocaleSchema, Minute, Phone, RequiredText } from './common.ts';

export const NamedRef = z.object({
  id: Id,
  code: z.string(),
  name: z.string(),
  nameEn: z.string().nullable(),
});
export type NamedRef = z.infer<typeof NamedRef>;

export const EmailPrefs = z.object({
  decisions: z.boolean(),
  approvals: z.boolean(),
  attendance: z.boolean(),
});
export type EmailPrefs = z.infer<typeof EmailPrefs>;

export const Roles = z.object({
  /** University-wide administrator. */
  schoolAdmin: z.boolean(),
  /** Departments administered (empty for school admins, who manage everything). */
  departments: z.array(NamedRef),
  /** Number of rooms managed through room grants. */
  grantedRooms: z.number().int(),
});
export type Roles = z.infer<typeof Roles>;

export const SessionUser = z.object({
  id: Id,
  username: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  department: NamedRef.nullable(),
  locale: LocaleSchema,
  emailPrefs: EmailPrefs,
  roles: Roles,
  /** Bookings are blocked until this instant (no-show restriction). */
  restrictedUntil: Instant.nullable(),
  hasPassword: z.boolean(),
});
export type SessionUser = z.infer<typeof SessionUser>;

export const SessionResponse = z.object({
  user: SessionUser.nullable(),
  /** Send back in the X-CSRF-Token header on every state-changing request. */
  csrfToken: z.string().nullable(),
  auth: z.object({
    local: z.boolean(),
    sso: z.object({ label: z.string() }).nullable(),
  }),
  site: z.object({
    campusTz: z.string(),
    serverTime: Instant,
    today: Day,
    nowMinute: Minute,
    assistant: z.boolean(),
    mail: z.boolean(),
    /** The largest file an upload may carry (UPLOAD_MAX_MB). */
    uploadMaxBytes: z.number().int(),
  }),
});
export type SessionResponse = z.infer<typeof SessionResponse>;

/** Password length bounds are measured in Unicode code points. */
export const MIN_PASSWORD_LENGTH = 12;
export const MAX_PASSWORD_LENGTH = 256;
const Password = z.string().max(MAX_PASSWORD_LENGTH);
export const NewPassword = Password.min(MIN_PASSWORD_LENGTH);

export const LoginRequest = z.object({
  username: RequiredText(64),
  password: Password.min(1),
});
export type LoginRequest = z.infer<typeof LoginRequest>;

export const LogoutResponse = z.object({
  ok: z.literal(true),
  /** Identity-provider logout page to visit next, if any. */
  redirect: z.string().nullable(),
});

export const UpdateMeRequest = z.object({
  locale: LocaleSchema.optional(),
  emailPrefs: EmailPrefs.partial().optional(),
  /** Own contact number; null or "" removes it. Absent = unchanged. */
  phone: Phone.optional(),
});
export type UpdateMeRequest = z.input<typeof UpdateMeRequest>;

export const ChangePasswordRequest = z.object({
  current: Password.min(1),
  next: NewPassword,
});
