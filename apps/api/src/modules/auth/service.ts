import type { Locale } from '@rooms/shared';
import { zonedClock } from '@rooms/shared';
import {
  MIN_PASSWORD_LENGTH,
  type SessionResponse,
  type SessionUser,
  type UpdateMeRequest,
} from '@rooms/shared/contracts';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import type { Actor, Auth } from '../../http/request.ts';
import {
  hashPassword,
  needsRehash,
  passwordProblem,
  verifyDummy,
  verifyPassword,
} from '../../lib/password.ts';
import { audit } from '../audit/audit.ts';
import { rateCount, rateHit, rateReset } from './rate-limit.ts';
import { createSession, destroySession, type CreatedSession } from './sessions.ts';
import type { SsoProfile } from './sso.ts';

export interface ClientMeta {
  ip: string;
  userAgent: string | undefined;
  requestId: string;
  locale: Locale;
}

const LOGIN_WINDOW_MS = 15 * 60_000;
const MAX_FAILURES_PER_USER = 10;
const MAX_FAILURES_PER_IP = 50;

async function grantBootstrapAdmin(tx: Tx, ctx: AppContext, userId: string, username: string) {
  if (!ctx.config.auth.bootstrapAdmins.includes(username)) return;
  const inserted = await tx.query(sql`
    insert into admin_roles (id, user_id, department_id) values (${uuidv7()}, ${userId}, null)
    on conflict do nothing returning id`);
  if (inserted.length > 0) {
    await audit(tx, null, {
      action: 'admin.bootstrap',
      targetType: 'user',
      targetId: userId,
      data: { username },
    });
  }
}

/** Finds or provisions the account for an SSO identity and opens a session. */
export async function ssoLogin(
  ctx: AppContext,
  profile: SsoProfile,
  meta: ClientMeta,
  previousSessionId?: string,
): Promise<{ userId: string; session: CreatedSession }> {
  const sso = ctx.sso;
  if (!sso || sso.provider !== profile.provider) throw new AppError('SSO_STATE_INVALID');
  return ctx.db.tx(async (tx) => {
    let user = await tx.one<{ id: string; enabled: boolean; username: string }>(sql`
      select u.id, u.enabled, u.username from user_identities i join users u on u.id = i.user_id
      where i.provider = ${profile.provider} and i.subject = ${profile.subject}
      for no key update of u`);
    if (!user) {
      // First sign-in: provision the account, or adopt one created by an administrator or a
      // CSV import under the same username.
      await tx.query(sql`
        insert into users (id, username, name, email, locale, source)
        values (${uuidv7()}, ${profile.username}, ${profile.name ?? profile.username},
                ${profile.email}, ${meta.locale}, 'sso')
        on conflict (username) do nothing`);
      const existing = await tx.one<{
        id: string;
        enabled: boolean;
        username: string;
        conflict: boolean;
      }>(sql`
        select u.id, u.enabled, u.username,
               u.password_hash is not null or exists (
                 select 1 from user_identities i
                 where i.user_id = u.id and i.provider = ${profile.provider}
                   and i.subject <> ${profile.subject}) as conflict
        from users u where u.username = ${profile.username}
        for no key update`);
      if (!existing) throw new Error('user upsert failed');
      // Never attach an SSO identity to a password account or to another person's identity.
      if (existing.conflict) {
        throw new AppError('SSO_ACCOUNT_CONFLICT', { params: { username: profile.username } });
      }
      user = existing;
      await tx.query(sql`
        insert into user_identities (id, user_id, provider, subject)
        values (${uuidv7()}, ${user.id}, ${profile.provider}, ${profile.subject})
        on conflict (provider, subject) do nothing`);
    }
    if (!user.enabled) throw new AppError('ACCOUNT_DISABLED');
    await tx.query(sql`
      update users set
        name = coalesce(${profile.name}, name),
        email = coalesce(${profile.email}, email),
        department_id = coalesce(
          (select id from departments where code = ${profile.departmentCode}), department_id),
        last_login_at = app_now()
      where id = ${user.id}`);
    await tx.query(sql`
      update user_identities set last_seen_at = app_now()
      where provider = ${profile.provider} and subject = ${profile.subject}`);
    await grantBootstrapAdmin(tx, ctx, user.id, user.username);
    const session = await createSession(tx, {
      userId: user.id,
      method: 'sso',
      sso,
      idToken: profile.idToken,
      ip: meta.ip,
      userAgent: meta.userAgent,
      absoluteMs: ctx.config.auth.sessionAbsoluteMs,
    });
    await audit(
      tx,
      { userId: user.id, ip: meta.ip, requestId: meta.requestId },
      {
        action: 'auth.login',
        targetType: 'user',
        targetId: user.id,
        data: { method: 'sso' },
      },
    );
    if (previousSessionId) await destroySession(tx, previousSessionId);
    return { userId: user.id, session };
  });
}

/** Password login for break-glass accounts, throttled per account and per address. */
export async function localLogin(
  ctx: AppContext,
  input: { username: string; password: string },
  meta: ClientMeta,
  previousSessionId?: string,
): Promise<{ token: string; response: SessionResponse }> {
  if (!ctx.config.auth.localEnabled) throw new AppError('LOCAL_LOGIN_DISABLED');
  const username = input.username.trim().toLowerCase();
  const userKey = `login:user:${username}`;
  const ipKey = `login:ip:${meta.ip}`;
  const db = ctx.db;
  if (
    (await rateCount(db, userKey, LOGIN_WINDOW_MS)) >= MAX_FAILURES_PER_USER ||
    (await rateCount(db, ipKey, LOGIN_WINDOW_MS)) >= MAX_FAILURES_PER_IP
  ) {
    throw new AppError('RATE_LIMITED');
  }
  const user = await db.one<{ id: string; enabled: boolean; password_hash: string | null }>(
    sql`select id, enabled, password_hash from users where username = ${username}`,
  );
  const ok = user?.password_hash
    ? await verifyPassword(input.password, user.password_hash)
    : await verifyDummy(input.password);
  if (!user || !ok) {
    await rateHit(db, userKey, LOGIN_WINDOW_MS);
    await rateHit(db, ipKey, LOGIN_WINDOW_MS);
    throw new AppError('LOGIN_FAILED');
  }
  if (!user.enabled) throw new AppError('ACCOUNT_DISABLED');
  const rehash =
    user.password_hash && needsRehash(user.password_hash)
      ? await hashPassword(input.password)
      : null;
  return db.tx(async (tx) => {
    await tx.query(sql`
      update users set last_login_at = app_now(), password_hash = coalesce(${rehash}, password_hash)
      where id = ${user.id}`);
    await grantBootstrapAdmin(tx, ctx, user.id, username);
    const session = await createSession(tx, {
      userId: user.id,
      method: 'local',
      ip: meta.ip,
      userAgent: meta.userAgent,
      absoluteMs: ctx.config.auth.sessionAbsoluteMs,
    });
    await audit(
      tx,
      { userId: user.id, ip: meta.ip, requestId: meta.requestId },
      {
        action: 'auth.login',
        targetType: 'user',
        targetId: user.id,
        data: { method: 'local' },
      },
    );
    if (previousSessionId) await destroySession(tx, previousSessionId);
    await rateReset(tx, userKey);
    const response = await buildSessionResponse(
      tx,
      ctx,
      { userId: user.id, csrfToken: session.csrfToken },
      meta.locale,
    );
    return { token: session.token, response };
  });
}

interface UserDetailsRow {
  id: string;
  username: string;
  name: string;
  email: string | null;
  phone: string | null;
  locale: Locale;
  email_decisions: boolean;
  email_approvals: boolean;
  email_attendance: boolean;
  has_password: boolean;
  department: { id: string; code: string; name: string; nameEn: string | null } | null;
  admin_departments: { id: string; code: string; name: string; nameEn: string | null }[] | null;
  school_admin: boolean;
  granted_rooms: number;
  restricted_until: Date | null;
}

export async function loadSessionUser(q: Queryable, userId: string): Promise<SessionUser | null> {
  const row = await q.one<UserDetailsRow>(sql`
    select u.id, u.username, u.name, u.email, u.phone, u.locale, u.email_decisions, u.email_approvals,
           u.email_attendance, u.password_hash is not null as has_password,
           (select json_build_object('id', d.id, 'code', d.code, 'name', d.name, 'nameEn', d.name_en)
              from departments d where d.id = u.department_id) as department,
           (select json_agg(json_build_object('id', d.id, 'code', d.code, 'name', d.name,
                                              'nameEn', d.name_en) order by d.sort, d.code)
              from admin_roles ar join departments d on d.id = ar.department_id
              where ar.user_id = u.id) as admin_departments,
           exists (select 1 from admin_roles ar where ar.user_id = u.id and ar.department_id is null)
             as school_admin,
           (select count(*) from room_grants g where g.user_id = u.id)::int as granted_rooms,
           (select max(r.ends_at) from booking_restrictions r
              where r.user_id = u.id and r.lifted_at is null
                and r.starts_at <= app_now() and r.ends_at > app_now()) as restricted_until
    from users u where u.id = ${userId}`);
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    name: row.name,
    email: row.email,
    phone: row.phone,
    department: row.department,
    locale: row.locale,
    emailPrefs: {
      decisions: row.email_decisions,
      approvals: row.email_approvals,
      attendance: row.email_attendance,
    },
    roles: {
      schoolAdmin: row.school_admin,
      departments: row.admin_departments ?? [],
      grantedRooms: row.granted_rooms,
    },
    restrictedUntil: row.restricted_until?.toISOString() ?? null,
    hasPassword: row.has_password,
  };
}

/** The signed-in user (if any) plus site facts the client needs before rendering. */
export async function buildSessionResponse(
  q: Queryable,
  ctx: AppContext,
  session: { userId: string; csrfToken: string } | null,
  requestLocale: Locale,
): Promise<SessionResponse> {
  const [user, clock] = await Promise.all([
    session ? loadSessionUser(q, session.userId) : Promise.resolve(null),
    q.one<{ now: Date }>(sql`select app_now() as now`),
  ]);
  const now = clock?.now ?? new Date();
  const local = zonedClock(now.getTime(), ctx.config.campusTz);
  return {
    user,
    csrfToken: user && session ? session.csrfToken : null,
    auth: {
      local: ctx.config.auth.localEnabled,
      sso: ctx.sso ? { label: ctx.sso.label[user?.locale ?? requestLocale] } : null,
    },
    site: {
      campusTz: ctx.config.campusTz,
      serverTime: now.toISOString(),
      today: local.day,
      nowMinute: local.minute,
      assistant: ctx.config.assistant !== null,
      mail: ctx.config.mail.enabled,
      uploadMaxBytes: ctx.config.uploads.maxBytes,
    },
  };
}

/**
 * Updates the signed-in user's own preferences and contact number. The number is shown to
 * everyone on the pages of rooms they manage, so changing it is logged.
 */
export async function updateMe(
  ctx: AppContext,
  actor: Actor,
  input: z.output<typeof UpdateMeRequest>,
): Promise<SessionUser> {
  const userId = actor.userId;
  const prefs = input.emailPrefs ?? {};
  const phone = input.phone;
  return ctx.db.tx(async (tx) => {
    const before = await tx.one<{ username: string; phone: string | null }>(
      sql`select username, phone from users where id = ${userId} for no key update`,
    );
    if (!before) throw new AppError('UNAUTHENTICATED');
    await tx.query(sql`
      update users set
        locale = coalesce(${input.locale ?? null}, locale),
        email_decisions = coalesce(${prefs.decisions ?? null}::boolean, email_decisions),
        email_approvals = coalesce(${prefs.approvals ?? null}::boolean, email_approvals),
        email_attendance = coalesce(${prefs.attendance ?? null}::boolean, email_attendance),
        phone = case when ${phone !== undefined} then ${phone ?? null} else phone end
      where id = ${userId}`);
    if (phone !== undefined && phone !== before.phone) {
      await audit(tx, actor, {
        action: 'user.update',
        targetType: 'user',
        targetId: userId,
        data: { username: before.username, changed: ['phone'], self: true },
      });
    }
    const user = await loadSessionUser(tx, userId);
    if (!user) throw new AppError('UNAUTHENTICATED');
    return user;
  });
}

const PASSWORD_WINDOW_MS = 15 * 60_000;
const MAX_PASSWORD_FAILURES = 10;

/** Changes a local password and signs out the user's other sessions. */
export async function changePassword(
  ctx: AppContext,
  auth: Auth,
  input: { current: string; next: string },
  meta: ClientMeta,
): Promise<void> {
  const key = `password:user:${auth.user.id}`;
  if ((await rateCount(ctx.db, key, PASSWORD_WINDOW_MS)) >= MAX_PASSWORD_FAILURES) {
    throw new AppError('RATE_LIMITED');
  }
  const row = await ctx.db.one<{ password_hash: string | null }>(
    sql`select password_hash from users where id = ${auth.user.id}`,
  );
  if (!row?.password_hash) throw new AppError('FORBIDDEN');
  if (!(await verifyPassword(input.current, row.password_hash))) {
    await rateHit(ctx.db, key, PASSWORD_WINDOW_MS);
    throw new AppError('VALIDATION_FAILED', { issues: [{ path: 'current', code: 'incorrect' }] });
  }
  const rule =
    input.next === input.current ? 'reuse' : passwordProblem(input.next, auth.user.username);
  if (rule) {
    throw new AppError('PASSWORD_POLICY', { params: { min: MIN_PASSWORD_LENGTH }, data: { rule } });
  }
  const hash = await hashPassword(input.next);
  await ctx.db.tx(async (tx) => {
    await tx.query(sql`update users set password_hash = ${hash} where id = ${auth.user.id}`);
    await tx.query(
      sql`delete from sessions where user_id = ${auth.user.id} and id <> ${auth.session.id}`,
    );
    await audit(
      tx,
      { userId: auth.user.id, ip: meta.ip, requestId: meta.requestId },
      {
        action: 'auth.password_changed',
        targetType: 'user',
        targetId: auth.user.id,
      },
    );
    await rateReset(tx, key);
  });
}
