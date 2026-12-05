import { z } from 'zod';
import { NamedRef, Roles } from './auth.ts';
import { Id, Instant, PageQuery, pageOf, Phone, QueryBool, RequiredText, Text } from './common.ts';
import { Person } from './rooms.ts';

/** Same rule as identities from the identity provider (lower-cased). */
export const Username = Text(64)
  .transform((s) => s.toLowerCase())
  .pipe(z.string().regex(/^[\p{L}\p{N}._@+-]{1,64}$/u));

/** An e-mail address; empty input means none. */
export const Email = Text(254)
  .nullish()
  .transform((s) => (s ? s : null))
  .pipe(z.email().nullable());

export const USER_SOURCES = ['sso', 'local', 'import', 'admin'] as const;

export const AdminUser = z.object({
  id: Id,
  username: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  /** Shown under the same rule as the e-mail address. */
  phone: z.string().nullable(),
  department: NamedRef.nullable(),
  enabled: z.boolean(),
  source: z.enum(USER_SOURCES),
  /** Signs in with the identity provider (has a linked identity). */
  sso: z.boolean(),
  hasPassword: z.boolean(),
  roles: Roles,
  restrictedUntil: Instant.nullable(),
  lastLoginAt: Instant.nullable(),
  createdAt: Instant,
});
export type AdminUser = z.infer<typeof AdminUser>;

export const USER_ROLE_FILTERS = ['school', 'department', 'manager', 'none'] as const;

export const UserListQuery = PageQuery.extend({
  /** Name, username or e-mail. */
  q: Text(64).optional(),
  departmentId: Id.optional(),
  role: z.enum(USER_ROLE_FILTERS).optional(),
  enabled: QueryBool.optional(),
});
export const UserPage = pageOf(AdminUser);
export type UserPage = z.infer<typeof UserPage>;

export const CreateUserRequest = z.object({
  username: Username,
  name: RequiredText(80),
  email: Email,
  phone: Phone,
  departmentId: Id.nullable().default(null),
});
export type CreateUserRequest = z.input<typeof CreateUserRequest>;

export const UpdateUserRequest = z.object({
  name: RequiredText(80),
  email: Email,
  phone: Phone,
  departmentId: Id.nullable(),
  /** Disabling signs the person out and withdraws their upcoming bookings. */
  enabled: z.boolean(),
});
export type UpdateUserRequest = z.input<typeof UpdateUserRequest>;

export const SetRolesRequest = z.object({
  schoolAdmin: z.boolean(),
  /** Departments this person administers. */
  departmentIds: z.array(Id).max(100),
});
export type SetRolesRequest = z.input<typeof SetRolesRequest>;

export const UpdateUserResponse = z.object({
  user: AdminUser,
  /** Upcoming bookings withdrawn because the account was disabled. */
  withdrawn: z.number().int(),
});
export type UpdateUserResponse = z.infer<typeof UpdateUserResponse>;

// ---- Room grants (room managers) ----

export const GRANT_ACTIONS = ['grant', 'revoke'] as const;
export const MAX_GRANT_PAIRS = 300;

export const GrantChangeRequest = z
  .object({
    action: z.enum(GRANT_ACTIONS),
    roomIds: z.array(Id).min(1).max(150),
    userIds: z.array(Id).min(1).max(100),
  })
  .refine((r) => new Set(r.roomIds).size * new Set(r.userIds).size <= MAX_GRANT_PAIRS, {
    path: ['userIds'],
    message: `at most ${MAX_GRANT_PAIRS} room × person pairs`,
  });
export type GrantChangeRequest = z.input<typeof GrantChangeRequest>;

export const GrantApplyRequest = z.object({
  action: z.enum(GRANT_ACTIONS),
  roomIds: z.array(Id).min(1).max(150),
  userIds: z.array(Id).min(1).max(100),
  token: z.string().max(200),
});
export type GrantApplyRequest = z.input<typeof GrantApplyRequest>;

export const GrantPlanRow = z.object({
  room: z.object({ id: Id, code: z.string(), name: z.string(), nameEn: z.string().nullable() }),
  user: Person,
  /** The person already manages the room. */
  exists: z.boolean(),
  /** Applying changes this pair (grant: not yet granted; revoke: granted). */
  changes: z.boolean(),
});

export const GrantPlan = z.object({
  token: z.string(),
  rows: z.array(GrantPlanRow),
  changes: z.number().int(),
});
export type GrantPlan = z.infer<typeof GrantPlan>;

export const GrantApplyResult = z.object({ changed: z.number().int() });
export type GrantApplyResult = z.infer<typeof GrantApplyResult>;
