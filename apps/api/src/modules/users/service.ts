import type {
  AdminUser,
  CreateUserRequest,
  SetRolesRequest,
  UpdateUserRequest,
  UserListQuery,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import {
  loadAccess,
  recheckSchoolAdmin,
  requireAdministrator,
  requireSchoolAdmin,
  type Access,
} from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { destroyUserSessions } from '../auth/sessions.ts';
import { closeBookings } from '../bookings/engine.ts';
import { notify } from '../notifications/notify.ts';

interface Row {
  id: string;
  username: string;
  name: string;
  email: string | null;
  phone: string | null;
  department_id: string | null;
  department: AdminUser['department'];
  enabled: boolean;
  source: AdminUser['source'];
  sso: boolean;
  has_password: boolean;
  school_admin: boolean;
  departments: AdminUser['roles']['departments'] | null;
  granted_rooms: number;
  restricted_until: Date | null;
  last_login_at: Date | null;
  created_at: Date;
  total: number;
}

const SELECT = sql`
  select u.id, u.username, u.name, u.email, u.phone, u.department_id, u.enabled, u.source,
         (select json_build_object('id', d.id, 'code', d.code, 'name', d.name, 'nameEn', d.name_en)
            from departments d where d.id = u.department_id) as department,
         exists (select 1 from user_identities i where i.user_id = u.id) as sso,
         u.password_hash is not null as has_password,
         exists (select 1 from admin_roles ar where ar.user_id = u.id and ar.department_id is null)
           as school_admin,
         (select json_agg(json_build_object('id', d.id, 'code', d.code, 'name', d.name,
                                            'nameEn', d.name_en) order by d.sort, d.code)
            from admin_roles ar join departments d on d.id = ar.department_id
            where ar.user_id = u.id) as departments,
         (select count(*) from room_grants g where g.user_id = u.id)::int as granted_rooms,
         (select max(r.ends_at) from booking_restrictions r
            where r.user_id = u.id and r.lifted_at is null
              and r.starts_at <= app_now() and r.ends_at > app_now()) as restricted_until,
         u.last_login_at, u.created_at, count(*) over () as total
  from users u`;

function toUser(r: Row, access: Access): AdminUser {
  // Department administrators see e-mail addresses and phone numbers of their own
  // departments' members only.
  const showEmail =
    access.schoolAdmin ||
    (r.department_id !== null && access.departmentIds.includes(r.department_id));
  return {
    id: r.id,
    username: r.username,
    name: r.name,
    email: showEmail ? r.email : null,
    phone: showEmail ? r.phone : null,
    department: r.department,
    enabled: r.enabled,
    source: r.source,
    sso: r.sso,
    hasPassword: r.has_password,
    roles: {
      schoolAdmin: r.school_admin,
      departments: r.departments ?? [],
      grantedRooms: r.granted_rooms,
    },
    restrictedUntil: r.restricted_until?.toISOString() ?? null,
    lastLoginAt: r.last_login_at?.toISOString() ?? null,
    createdAt: r.created_at.toISOString(),
  };
}

/** People directory for administrators (picking room managers, roles, restrictions). */
export async function listUsers(
  q: Queryable,
  viewerId: string,
  query: z.output<typeof UserListQuery>,
) {
  const access = await loadAccess(q, viewerId);
  requireAdministrator(access);
  const where: SQL[] = [sql`true`];
  if (query.q) {
    const pattern = `%${query.q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    // E-mail addresses match only where the viewer may see them (see toUser). Both
    // expressions have trigram indexes.
    const email = access.schoolAdmin
      ? sql`u.email ilike ${pattern}`
      : sql`(u.email ilike ${pattern}
             and u.department_id = any(${sql.param(access.departmentIds)}::uuid[]))`;
    where.push(sql`((u.username || ' ' || u.name) ilike ${pattern} or ${email})`);
  }
  if (query.departmentId) where.push(sql`u.department_id = ${query.departmentId}`);
  if (query.enabled !== undefined) where.push(sql`u.enabled = ${query.enabled}`);
  const role = query.role;
  if (role === 'school') {
    where.push(
      sql`exists (select 1 from admin_roles ar where ar.user_id = u.id and ar.department_id is null)`,
    );
  } else if (role === 'department') {
    where.push(
      sql`exists (select 1 from admin_roles ar where ar.user_id = u.id and ar.department_id is not null)`,
    );
  } else if (role === 'manager') {
    where.push(sql`exists (select 1 from room_grants g where g.user_id = u.id)`);
  } else if (role === 'none') {
    where.push(sql`not exists (select 1 from admin_roles ar where ar.user_id = u.id)
                   and not exists (select 1 from room_grants g where g.user_id = u.id)`);
  }
  const rows = await q.query<Row>(sql`
    ${SELECT} where ${sql.join(where, sql` and `)}
    order by u.username limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}`);
  return {
    items: rows.map((r) => toUser(r, access)),
    total: rows[0]?.total ?? 0,
    page: query.page,
    pageSize: query.pageSize,
  };
}

export async function getUser(q: Queryable, viewerId: string, id: string): Promise<AdminUser> {
  const access = await loadAccess(q, viewerId);
  requireAdministrator(access);
  const row = await q.one<Row>(sql`${SELECT} where u.id = ${id}`);
  if (!row) throw new AppError('NOT_FOUND');
  return toUser(row, access);
}

/**
 * Serialises changes that could remove the last school administrator: the singleton
 * `instance` row is the mutex (taken before any user row). Permissions are read after
 * taking it, so two administrators demoting each other cannot both succeed.
 */
async function lockAdminChanges(tx: Tx): Promise<void> {
  await tx.query(sql`select id from instance where id for update`);
}

async function assertSchoolAdminRemains(tx: Tx): Promise<void> {
  const row = await tx.one<{ n: number }>(sql`
    select count(*)::int as n from admin_roles ar join users u on u.id = ar.user_id
    where ar.department_id is null and u.enabled`);
  if ((row?.n ?? 0) === 0) throw new AppError('LAST_ADMIN');
}

/** Creates a person before their first sign-in (matched by username on SSO login). */
export async function createUser(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof CreateUserRequest>,
): Promise<AdminUser> {
  return ctx.db.tx(async (tx) => {
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const id = uuidv7();
    await tx.query(sql`
      insert into users (id, username, name, email, phone, department_id, source)
      values (${id}, ${input.username}, ${input.name}, ${input.email}, ${input.phone},
              ${input.departmentId}, 'admin')`);
    await audit(tx, actor, {
      action: 'user.create',
      targetType: 'user',
      targetId: id,
      data: { username: input.username, name: input.name },
    });
    const user = await getUser(tx, actor.userId, id);
    // The insert may have waited for someone adding the same username (a first sign-in,
    // an import), or for someone deleting the department or changing its code.
    await recheckSchoolAdmin(tx, actor.userId);
    return user;
  });
}

/**
 * Edits a person. Disabling signs them out and withdraws their upcoming bookings
 * (cancelled, reason account_disabled), so that rooms are not held for them.
 */
export async function updateUser(
  ctx: AppContext,
  actor: Actor,
  id: string,
  input: z.output<typeof UpdateUserRequest>,
): Promise<{ user: AdminUser; withdrawn: number }> {
  return ctx.db.tx(async (tx) => {
    await lockAdminChanges(tx);
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    if (id === actor.userId && !input.enabled) throw new AppError('SELF_LOCKOUT');
    const current = await tx.one<{
      username: string;
      name: string;
      email: string | null;
      phone: string | null;
      department_id: string | null;
      enabled: boolean;
    }>(sql`
      select username, name, email, phone, department_id, enabled from users where id = ${id}
      for no key update`);
    if (!current) throw new AppError('NOT_FOUND');
    await tx.query(sql`
      update users set name = ${input.name}, email = ${input.email}, phone = ${input.phone},
        department_id = ${input.departmentId}, enabled = ${input.enabled}
      where id = ${id}`);

    let count = 0;
    if (current.enabled && !input.enabled) {
      await assertSchoolAdminRemains(tx);
      await destroyUserSessions(tx, id);
      // The user row lock keeps new submissions out (they lock it and check `enabled`).
      const upcoming = await tx.query<{ id: string }>(sql`
        select id from bookings
        where user_id = ${id} and status in ('pending', 'approved') and starts_at > app_now()`);
      const { changed, events } = await closeBookings(
        tx,
        upcoming.map((b) => ({
          id: b.id,
          status: 'cancelled',
          reason: 'account_disabled',
          note: null,
        })),
        actor,
      );
      await notify(tx, { mail: ctx.config.mail.enabled }, uuidv7(), events);
      count = changed.length;
      if (changed.length > 0) {
        await audit(
          tx,
          actor,
          changed.map((b) => ({
            action: 'booking.withdrawn',
            targetType: 'booking',
            targetId: b.id,
            roomId: b.room_id,
            departmentId: b.department_id,
            data: { applicant: id, reason: 'account_disabled' },
          })),
        );
      }
    }
    const changedFields = (
      [
        ['name', current.name !== input.name],
        ['email', current.email !== input.email],
        ['phone', current.phone !== input.phone],
        ['department', current.department_id !== input.departmentId],
      ] as const
    )
      .filter(([, changed]) => changed)
      .map(([field]) => field);
    await audit(tx, actor, {
      action:
        current.enabled === input.enabled
          ? 'user.update'
          : input.enabled
            ? 'user.enable'
            : 'user.disable',
      targetType: 'user',
      targetId: id,
      data: { username: current.username, changed: changedFields, withdrawn: count },
    });
    return { user: await getUser(tx, actor.userId, id), withdrawn: count };
  });
}

/** Replaces a person's administrator roles; the last school administrator stays. */
export async function setRoles(
  ctx: AppContext,
  actor: Actor,
  id: string,
  input: z.output<typeof SetRolesRequest>,
): Promise<AdminUser> {
  return ctx.db.tx(async (tx) => {
    await lockAdminChanges(tx);
    requireSchoolAdmin(await loadAccess(tx, actor.userId));
    const user = await tx.one<{ username: string }>(
      sql`select username from users where id = ${id} for no key update`,
    );
    if (!user) throw new AppError('NOT_FOUND');
    // The actor is a school administrator (checked above) and may not demote themselves.
    if (id === actor.userId && !input.schoolAdmin) throw new AppError('SELF_LOCKOUT');
    const before = await tx.query<{ department_id: string | null }>(
      sql`select department_id from admin_roles where user_id = ${id}`,
    );
    const wanted = [...new Set(input.departmentIds)].sort();
    await tx.query(sql`
      delete from admin_roles where user_id = ${id}
        and not (department_id is null and ${input.schoolAdmin})
        and (department_id is null or not (department_id = any(${sql.param(wanted)}::uuid[])))`);
    const rows = [
      ...(input.schoolAdmin ? [{ id: uuidv7(), department_id: null }] : []),
      ...wanted.map((d) => ({ id: uuidv7(), department_id: d })),
    ];
    if (rows.length > 0) {
      await tx.query(sql`
        insert into admin_roles (id, user_id, department_id, created_by)
        select v.id, ${id}, v.department_id, ${actor.userId}
        from jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) as v(id uuid, department_id uuid)
        on conflict do nothing`);
    }
    await assertSchoolAdminRemains(tx);
    await audit(tx, actor, {
      action: 'user.roles',
      targetType: 'user',
      targetId: id,
      data: {
        username: user.username,
        before: {
          schoolAdmin: before.some((r) => r.department_id === null),
          departmentIds: before.flatMap((r) => (r.department_id ? [r.department_id] : [])).sort(),
        },
        after: { schoolAdmin: input.schoolAdmin, departmentIds: wanted },
      },
    });
    return getUser(tx, actor.userId, id);
  });
}
