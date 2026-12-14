import type { Locale } from '@rooms/shared';
import { sql, type Queryable } from '../../db/client.ts';
import type { Auth } from '../../http/request.ts';
import { randomToken, sha256Hex, uuidv7 } from '../../lib/ids.ts';
import type { SsoClient } from './sso.ts';

export type NewSession = {
  userId: string;
  ip: string;
  userAgent: string | undefined;
  absoluteMs: number;
} & ({ method: 'local' } | { method: 'sso'; sso: SsoClient; idToken: string | null });

export interface CreatedSession {
  token: string;
  csrfToken: string;
  expiresAt: Date;
}

export async function createSession(q: Queryable, s: NewSession): Promise<CreatedSession> {
  const token = randomToken(32);
  const hash = s.method === 'sso' ? s.sso.cookieHash('session', token) : sha256Hex(token);
  const csrfToken = randomToken(24);
  const row = await q.one<{ expires_at: Date }>(sql`
    insert into sessions (id, token_hash, user_id, csrf_token, method, id_token, ip, user_agent, expires_at)
    values (${uuidv7()}, ${hash}, ${s.userId}, ${csrfToken}, ${s.method},
            ${s.method === 'sso' ? s.idToken : null}, ${s.ip}::inet, ${s.userAgent?.slice(0, 400) ?? null},
            app_now() + make_interval(secs => ${s.absoluteMs / 1000}))
    returning expires_at`);
  if (!row) throw new Error('session insert returned nothing');
  return { token, csrfToken, expiresAt: row.expires_at };
}

// Only local sessions can use a plain token hash. This also rejects pre-upgrade SSO
// sessions, whose original issuer cannot be established from their database row.
function sessionMatch(token: string, sso: SsoClient | null) {
  const local = sql`(s.method = 'local' and s.token_hash = ${sha256Hex(token)})`;
  if (!sso) return local;
  return sql`(${local} or (s.method = 'sso' and s.token_hash = ${sso.cookieHash('session', token)}))`;
}

interface SessionRow {
  session_id: string;
  csrf_token: string;
  method: 'sso' | 'local';
  id_token: string | null;
  stale: boolean;
  user_id: string;
  username: string;
  name: string;
  email: string | null;
  department_id: string | null;
  locale: Locale;
}

/** Resolves a session cookie, enforcing absolute and idle expiry against the DB clock. */
export async function resolveSession(
  q: Queryable,
  token: string,
  idleMs: number,
  sso: SsoClient | null,
): Promise<Auth | null> {
  if (token.length < 20 || token.length > 100) return null;
  const row = await q.one<SessionRow>(sql`
    select s.id as session_id, s.csrf_token, s.method, s.id_token,
           s.last_seen_at < app_now() - interval '60 seconds' as stale,
           u.id as user_id, u.username, u.name, u.email, u.department_id, u.locale
    from sessions s join users u on u.id = s.user_id
    where ${sessionMatch(token, sso)}
      and s.expires_at > app_now()
      and s.last_seen_at > app_now() - make_interval(secs => ${idleMs / 1000})
      and u.enabled`);
  if (!row) return null;
  if (row.stale) {
    await q.query(sql`update sessions set last_seen_at = app_now() where id = ${row.session_id}`);
  }
  return {
    session: {
      id: row.session_id,
      csrfToken: row.csrf_token,
      method: row.method,
      idToken: row.id_token,
    },
    user: {
      id: row.user_id,
      username: row.username,
      name: row.name,
      email: row.email,
      departmentId: row.department_id,
      locale: row.locale,
    },
  };
}

export async function destroySession(q: Queryable, sessionId: string): Promise<void> {
  await q.query(sql`delete from sessions where id = ${sessionId}`);
}

export async function destroyUserSessions(q: Queryable, userId: string): Promise<void> {
  await q.query(sql`delete from sessions where user_id = ${userId}`);
}

export async function destroySessionByToken(
  q: Queryable,
  token: string,
  sso: SsoClient | null,
): Promise<void> {
  await q.query(sql`delete from sessions s where ${sessionMatch(token, sso)}`);
}
