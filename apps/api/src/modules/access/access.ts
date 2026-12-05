import type { SQL } from 'drizzle-orm';
import { sql, type Queryable } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';

export interface Access {
  userId: string;
  schoolAdmin: boolean;
  /** Departments administered (school admins administer all of them implicitly). */
  departmentIds: string[];
}

/**
 * Room capability levels:
 * - `manage`: approve, reject, revoke, see applicants, attendance, reviews, stats, logs
 *   (room managers via grants, plus department and school administrators);
 * - `edit`: the room record, rules, templates, schedule and grants (administrators only).
 */
export type RoomLevel = 'manage' | 'edit';

/** The user's roles; a disabled account keeps them but may not use them. */
export async function loadAccess(q: Queryable, userId: string): Promise<Access> {
  const rows = await q.query<{ department_id: string | null }>(sql`
    select ar.department_id from admin_roles ar join users u on u.id = ar.user_id
    where ar.user_id = ${userId} and u.enabled`);
  return {
    userId,
    schoolAdmin: rows.some((r) => r.department_id === null),
    departmentIds: rows.flatMap((r) => (r.department_id ? [r.department_id] : [])),
  };
}

export const isAdministrator = (a: Access) => a.schoolAdmin || a.departmentIds.length > 0;

export function canAdministerDepartment(a: Access, departmentId: string | null): boolean {
  return a.schoolAdmin || (departmentId !== null && a.departmentIds.includes(departmentId));
}

export function requireSchoolAdmin(a: Access): void {
  if (!a.schoolAdmin) throw new AppError('FORBIDDEN');
}

export function requireAdministrator(a: Access): void {
  if (!isAdministrator(a)) throw new AppError('FORBIDDEN');
}

/**
 * SQL predicate: `userId` may act on the room aliased as `alias` at `level`. Evaluated
 * against committed data, so it can re-check permissions inside a transaction. Always true
 * or false, never null, so it can also be selected as a flag. A disabled account keeps its
 * roles and grants but may not use them.
 *
 * The subqueries do not refer to the room, so PostgreSQL runs each of them once per
 * statement (the IN lists as hashed subplans) instead of once per row: this predicate
 * filters lists of a great many bookings.
 */
export function roomPredicate(userId: string, level: RoomLevel, alias = 'r'): SQL {
  const r = sql.raw(alias);
  const enabled = sql`exists (select 1 from users where id = ${userId} and enabled)`;
  const admin = sql`exists (select 1 from admin_roles where user_id = ${userId} and department_id is null)
    or coalesce(${r}.department_id in (select department_id from admin_roles
                where user_id = ${userId} and department_id is not null), false)`;
  if (level === 'edit') return sql`(${enabled} and (${admin}))`;
  return sql`(${enabled} and (${admin}
    or ${r}.id in (select room_id from room_grants where user_id = ${userId})))`;
}

/** Does the user manage at least one room (grant or administrator role)? */
export async function managesAnyRoom(q: Queryable, userId: string): Promise<boolean> {
  const row = await q.one<{ ok: boolean }>(sql`
    select exists (select 1 from users where id = ${userId} and enabled)
       and (exists (select 1 from admin_roles where user_id = ${userId})
         or exists (select 1 from room_grants where user_id = ${userId})) as ok`);
  return row?.ok ?? false;
}

/**
 * The rooms among `roomIds` that the user may act on at `level`, asked in a statement of
 * its own.
 *
 * A change that locks rows asks this after taking its locks, never in the locking statement
 * itself: a statement that waits for a row lock still reads the other tables as they were
 * when it started, so a predicate selected alongside `for update` can be older than a grant
 * or role taken away while it waited.
 */
export async function allowedRooms(
  q: Queryable,
  userId: string,
  roomIds: readonly string[],
  level: RoomLevel,
): Promise<Set<string>> {
  const ids = [...new Set(roomIds)];
  if (ids.length === 0) return new Set();
  const rows = await q.query<{ id: string }>(sql`
    select r.id from rooms r
    where r.id = any(${sql.param(ids)}::uuid[]) and ${roomPredicate(userId, level)}`);
  return new Set(rows.map((r) => r.id));
}

/**
 * Throws NOT_FOUND for unknown rooms and FORBIDDEN when any room is out of scope. Like
 * `allowedRooms`, a change that locks rows calls this after locking them.
 */
export async function assertRoomAccess(
  q: Queryable,
  userId: string,
  roomIds: readonly string[],
  level: RoomLevel,
): Promise<void> {
  const ids = [...new Set(roomIds)];
  if (ids.length === 0) return;
  const rows = await q.query<{ id: string; allowed: boolean }>(sql`
    select r.id, ${roomPredicate(userId, level)} as allowed
    from rooms r where r.id = any(${sql.param(ids)}::uuid[])`);
  if (rows.length < ids.length) throw new AppError('NOT_FOUND');
  if (rows.some((r) => !r.allowed)) throw new AppError('FORBIDDEN');
}

/**
 * Asks once more, as the last statement of a change, whether the user may still act on
 * every room in `roomIds`, and throws FORBIDDEN otherwise, which rolls the change back.
 *
 * A change can wait again after its first check: for the bookings it approves or closes,
 * for a recipient's e-mail digest, or for someone inserting the same room code or username
 * until they commit or roll back. No lock it holds keeps a role from being taken away or
 * the account from being disabled meanwhile (nor a grant, unless it holds the room), so the
 * first answer may be stale. The last check sees revocations committed before that
 * statement starts under READ COMMITTED.
 *
 * A change needs no second check when nothing can make it wait after the first one: it
 * takes its locks before checking and then writes only rows it holds or new rows with keys
 * nobody else can be inserting. Nor do changes that hold the lock taken by everything that
 * removes roles or disables accounts (`lockAdminChanges`).
 */
export async function recheckRoomAccess(
  q: Queryable,
  userId: string,
  roomIds: readonly string[],
  level: RoomLevel,
): Promise<void> {
  const ids = [...new Set(roomIds)];
  if ((await allowedRooms(q, userId, ids, level)).size < ids.length) {
    throw new AppError('FORBIDDEN');
  }
}

/**
 * Throws FORBIDDEN unless the user administers every department in `departmentIds`. Also
 * the second check, last, of a change that touches rooms by department.
 */
export async function assertAdministers(
  q: Queryable,
  userId: string,
  departmentIds: readonly string[],
): Promise<void> {
  const access = await loadAccess(q, userId);
  requireAdministrator(access);
  if (!departmentIds.every((d) => canAdministerDepartment(access, d))) {
    throw new AppError('FORBIDDEN');
  }
}

/** Like `recheckRoomAccess`, for changes only school administrators may make. */
export async function recheckSchoolAdmin(q: Queryable, userId: string): Promise<void> {
  requireSchoolAdmin(await loadAccess(q, userId));
}
