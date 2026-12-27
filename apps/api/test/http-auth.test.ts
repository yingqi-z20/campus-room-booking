import type { SessionResponse, SessionUser } from '@rooms/shared/contracts';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from '../src/db/client.ts';
import { safeReturnTo } from '../src/modules/auth/routes.ts';
import {
  API,
  TEST_BASE,
  TEST_ORIGIN,
  createTestApp,
  errorCode,
  multipart,
  seedLocalUser,
  type TestApp,
} from './support/app.ts';

let t: TestApp;
const PASSWORD = 'correct horse battery';

beforeAll(async () => {
  t = await createTestApp({ METRICS_TOKEN: 'metrics-token-for-tests-only' });
});
afterAll(async () => {
  await t.close();
});
afterEach(async () => {
  await t.tdb.setClock(null);
});

let seq = 0;
const uniqueName = (prefix: string) => `${prefix}${++seq}x${Date.now() % 100000}`;

describe('session endpoint', () => {
  it('describes the site to anonymous visitors', async () => {
    const res = await t.client().get(`${API}/auth/session`);
    expect(res.statusCode).toBe(200);
    const body = res.json<SessionResponse>();
    expect(body.user).toBeNull();
    expect(body.csrfToken).toBeNull();
    expect(body.auth).toEqual({ local: true, sso: null });
    expect(body.site.campusTz).toBe('Asia/Shanghai');
    expect(body.site.today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['x-request-id']).toBeTruthy();
    expect(res.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(res.headers['strict-transport-security']).toBeTruthy();
  });

  it('echoes a well-formed request id and puts it in error bodies', async () => {
    const res = await t.client().get(`${API}/nope`, { 'x-request-id': 'trace-12345678' });
    expect(res.statusCode).toBe(404);
    expect(res.headers['x-request-id']).toBe('trace-12345678');
    expect(res.json()).toEqual({ error: { code: 'NOT_FOUND', requestId: 'trace-12345678' } });
  });

  it('clears a cookie that no longer maps to a session', async () => {
    const c = t.client();
    c.jar.set('__Secure-rooms_session', 'x'.repeat(43));
    const res = await c.get(`${API}/auth/session`);
    expect(res.json<SessionResponse>().user).toBeNull();
    expect(String(res.headers['set-cookie'])).toMatch(/__Secure-rooms_session=;/);
    expect(c.jar.has('__Secure-rooms_session')).toBe(false);
  });
});

describe('local sign-in', () => {
  it('opens a session with a hardened cookie and bootstraps configured admins', async () => {
    const userId = await seedLocalUser(t.ctx.db, 'admin', PASSWORD);
    const c = t.client();
    const res = await c.post(`${API}/auth/login`, { username: ' Admin ', password: PASSWORD });
    expect(res.statusCode).toBe(200);
    const cookie = String(res.headers['set-cookie']);
    expect(cookie).toMatch(/^__Secure-rooms_session=[\w-]{40,};/);
    expect(cookie).toContain('Path=/rooms/');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('SameSite=Lax');
    const body = res.json<SessionResponse>();
    expect(body.user?.id).toBe(userId);
    expect(body.user?.roles.schoolAdmin).toBe(true);
    expect(body.user?.hasPassword).toBe(true);
    expect(body.csrfToken).toBeTruthy();

    const again = await c.get(`${API}/auth/session`);
    expect(again.json<SessionResponse>().user?.username).toBe('admin');

    const audit = await t.ctx.db.query<{ action: string; actor_id: string | null }>(sql`
      select action, actor_id from audit_log where target_id = ${userId} order by created_at, id`);
    expect(audit.map((a) => a.action)).toEqual(['admin.bootstrap', 'auth.login']);
    expect(audit[1]?.actor_id).toBe(userId);
  });

  it('rejects wrong passwords and unknown accounts alike, then throttles', async () => {
    const name = uniqueName('pw');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    const wrong = await c.post(`${API}/auth/login`, { username: name, password: 'nope' });
    expect(wrong.statusCode).toBe(401);
    expect(errorCode(wrong)).toBe('LOGIN_FAILED');
    const unknown = await c.post(`${API}/auth/login`, { username: 'ghost', password: 'nope' });
    expect(errorCode(unknown)).toBe('LOGIN_FAILED');
    for (let i = 0; i < 9; i++) {
      await c.post(`${API}/auth/login`, { username: name, password: 'nope' });
    }
    // Ten failures for this account: even the right password is refused for a while.
    const blocked = await t
      .client()
      .post(`${API}/auth/login`, { username: name, password: PASSWORD });
    expect(blocked.statusCode).toBe(429);
    expect(errorCode(blocked)).toBe('RATE_LIMITED');
  });

  it('refuses disabled accounts and drops their sessions', async () => {
    const name = uniqueName('off');
    const id = await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    await t.ctx.db.query(sql`update users set enabled = false where id = ${id}`);
    expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user).toBeNull();
    const res = await t.client().post(`${API}/auth/login`, { username: name, password: PASSWORD });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe('ACCOUNT_DISABLED');
  });

  it('validates the request body', async () => {
    const res = await t.client().post(`${API}/auth/login`, { username: '', password: 1 });
    expect(res.statusCode).toBe(400);
    const body = res.json<{ error: { code: string; issues: { path: string }[] } }>();
    expect(body.error.code).toBe('VALIDATION_FAILED');
    expect(body.error.issues.map((i) => i.path).sort()).toEqual(['password', 'username']);
  });

  it('replaces the previous session when signing in again', async () => {
    const name = uniqueName('re');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    const first = c.jar.get('__Secure-rooms_session');
    await c.login(name, PASSWORD);
    expect(c.jar.get('__Secure-rooms_session')).not.toBe(first);
    const rows = await t.ctx.db.query(sql`
      select 1 from sessions s join users u on u.id = s.user_id where u.username = ${name}`);
    expect(rows).toHaveLength(1);
  });

  it('rolls back the new session when replacing the old one returns BUSY', async () => {
    const name = uniqueName('replace');
    const db = t.ctx.db;
    const userId = await seedLocalUser(db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    const before = c.jar.get('__Secure-rooms_session');
    await db.query(sql`create function busy_session_delete() returns trigger language plpgsql as $$
      begin raise lock_not_available; end $$`);
    await db.query(sql`create trigger busy_session_delete before delete on sessions
      for each row execute function busy_session_delete()`);
    try {
      const res = await c.post(`${API}/auth/login`, { username: name, password: PASSWORD });
      expect(errorCode(res)).toBe('BUSY');
      expect(c.jar.get('__Secure-rooms_session')).toBe(before);
      expect(await db.query(sql`select id from sessions where user_id = ${userId}`)).toHaveLength(
        1,
      );
      expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user?.id).toBe(userId);
    } finally {
      await db.query(sql`drop trigger busy_session_delete on sessions`);
      await db.query(sql`drop function busy_session_delete()`);
    }
  });
});

describe('CSRF protection', () => {
  it('requires the session token on state-changing requests', async () => {
    const name = uniqueName('csrf');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    const token = c.csrfToken;
    c.csrfToken = null;
    const missing = await c.post(`${API}/auth/logout`);
    expect(missing.statusCode).toBe(403);
    expect(errorCode(missing)).toBe('CSRF_FAILED');
    c.csrfToken = 'x'.repeat(token?.length ?? 32);
    expect((await c.post(`${API}/auth/logout`)).statusCode).toBe(403);
    c.csrfToken = token;
    const ok = await c.post(`${API}/auth/logout`);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ ok: true, redirect: null });
    expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user).toBeNull();
  });

  it('rejects foreign origins, even for sign-in', async () => {
    const c = t.client();
    c.origin = 'https://evil.example';
    const res = await c.post(`${API}/auth/login`, { username: 'admin', password: PASSWORD });
    expect(res.statusCode).toBe(403);
    expect(errorCode(res)).toBe('CSRF_FAILED');
    c.origin = null;
    const crossSite = await c.post(
      `${API}/auth/login`,
      { username: 'admin', password: PASSWORD },
      { 'sec-fetch-site': 'cross-site' },
    );
    expect(errorCode(crossSite)).toBe('CSRF_FAILED');
  });
});

describe('session expiry', () => {
  it('ends idle sessions and enforces the absolute lifetime', async () => {
    const name = uniqueName('idle');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    const start = Date.now();
    await t.tdb.setClock(new Date(start + 11 * 3_600_000));
    expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user).not.toBeNull();
    await t.tdb.setClock(new Date(start + 22 * 3_600_000));
    // Last seen 11 h ago: still within the 12 h idle window.
    expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user).not.toBeNull();
    await t.tdb.setClock(new Date(start + 35 * 3_600_000));
    expect((await c.get(`${API}/auth/session`)).json<SessionResponse>().user).toBeNull();

    const d = t.client();
    await t.tdb.setClock(null);
    await d.login(name, PASSWORD);
    const later = new Date(Date.now() + 169 * 3_600_000);
    await t.tdb.setClock(later);
    await t.ctx.db.query(sql`
      update sessions set last_seen_at = ${later}
      where user_id = (select id from users where username = ${name})`);
    expect((await d.get(`${API}/auth/session`)).json<SessionResponse>().user).toBeNull();
  });
});

describe('own account', () => {
  it('updates language and email preferences', async () => {
    const name = uniqueName('me');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const c = t.client();
    await c.login(name, PASSWORD);
    const res = await c.patch(`${API}/me`, { locale: 'en', emailPrefs: { approvals: false } });
    expect(res.statusCode).toBe(200);
    const user = res.json<SessionUser>();
    expect(user.locale).toBe('en');
    expect(user.emailPrefs).toEqual({ decisions: true, approvals: false, attendance: true });
    const bad = await c.patch(`${API}/me`, { locale: 'fr' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json<{ error: { issues: { path: string }[] } }>().error.issues[0]?.path).toBe(
      'locale',
    );
  });

  it('requires a session', async () => {
    const res = await t.client().patch(`${API}/me`, { locale: 'en' });
    expect(res.statusCode).toBe(401);
    expect(errorCode(res)).toBe('UNAUTHENTICATED');
  });

  it('changes the password and signs out other sessions', async () => {
    const name = uniqueName('chg');
    await seedLocalUser(t.ctx.db, name, PASSWORD);
    const a = t.client();
    const b = t.client();
    await a.login(name, PASSWORD);
    await b.login(name, PASSWORD);

    const wrong = await a.post(`${API}/me/password`, {
      current: 'nope',
      next: 'another long secret',
    });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json()).toMatchObject({
      error: { code: 'VALIDATION_FAILED', issues: [{ path: 'current', code: 'incorrect' }] },
    });
    const weak = await a.post(`${API}/me/password`, { current: PASSWORD, next: 'aaaaaaaaaaaaab' });
    expect(weak.json()).toMatchObject({
      error: { code: 'PASSWORD_POLICY', params: { min: 12 }, data: { rule: 'variety' } },
    });
    const withName = await a.post(`${API}/me/password`, {
      current: PASSWORD,
      next: `my-${name}-secret`,
    });
    expect(withName.json()).toMatchObject({ error: { data: { rule: 'username' } } });

    const ok = await a.post(`${API}/me/password`, {
      current: PASSWORD,
      next: 'a brand new secret',
    });
    expect(ok.statusCode).toBe(200);
    expect((await a.get(`${API}/auth/session`)).json<SessionResponse>().user).not.toBeNull();
    expect((await b.get(`${API}/auth/session`)).json<SessionResponse>().user).toBeNull();
    await t.client().login(name, 'a brand new secret');
  });
});

describe('SSO when not configured', () => {
  it('reports it as disabled', async () => {
    const res = await t.client().get(`${API}/auth/sso/start`);
    expect(res.statusCode).toBe(404);
    expect(errorCode(res)).toBe('SSO_DISABLED');
  });
});

describe('return paths', () => {
  it('only allows paths inside the app', () => {
    expect(safeReturnTo('/rooms', '/rooms/my?tab=1#x')).toBe('/rooms/my?tab=1#x');
    expect(safeReturnTo('/rooms', undefined)).toBe('/rooms/');
    expect(safeReturnTo('/rooms', 'https://evil.example/rooms/')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '//evil.example/rooms/')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '/\\evil.example')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '/other')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '/roomsx/')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '/rooms/api/v1/auth/logout')).toBe('/rooms/');
    expect(safeReturnTo('/rooms', '/rooms/../admin')).toBe('/rooms/');
    expect(safeReturnTo('', '/bookings')).toBe('/bookings');
  });
});

describe('web client hosting', () => {
  it('serves index.html with the deployment base for client routes', async () => {
    const c = t.client();
    for (const path of [`${TEST_BASE}/`, `${TEST_BASE}/rooms/abc`, `${TEST_BASE}/index.html`]) {
      const res = await c.get(path);
      expect(res.statusCode, path).toBe(200);
      expect(res.headers['content-type']).toContain('text/html');
      expect(res.headers['cache-control']).toBe('no-cache');
      expect(res.body).toContain('<base href="/rooms/" />');
    }
    const bare = await c.get(TEST_BASE);
    expect(bare.statusCode).toBe(302);
    expect(bare.headers.location).toBe('/rooms/');
    // A shared directory link (the client router leaves out the slash) keeps its filters.
    const filtered = await c.get(`${TEST_BASE}?campus=abc&seats=30`);
    expect(filtered.statusCode).toBe(302);
    expect(filtered.headers.location).toBe('/rooms/?campus=abc&seats=30');
  });

  it('serves assets with long-lived caching and 404s for missing files', async () => {
    const c = t.client();
    const asset = await c.get(`${TEST_BASE}/assets/app-abc123.js`);
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
    const robots = await c.get(`${TEST_BASE}/robots.txt`);
    expect(robots.headers['cache-control']).toBe('public, max-age=3600');
    const missing = await c.get(`${TEST_BASE}/assets/missing.js`);
    expect(missing.statusCode).toBe(404);
    expect(errorCode(missing)).toBe('NOT_FOUND');
    const outside = await c.get('/elsewhere');
    expect(outside.statusCode).toBe(404);
  });
});

describe('operations endpoints', () => {
  it('reports health and readiness', async () => {
    const c = t.client();
    expect((await c.get('/healthz')).json()).toEqual({ ok: true });
    expect((await c.get('/readyz')).json()).toEqual({ ok: true });
    // Also reachable through a proxy that only forwards the base path.
    expect((await c.get('/rooms/healthz')).json()).toEqual({ ok: true });
    expect((await c.get('/rooms/readyz')).json()).toEqual({ ok: true });
    expect((await c.get('/rooms/metrics')).body).not.toContain('rooms_http_request');
  });

  it('protects metrics with a bearer token', async () => {
    const c = t.client();
    expect((await c.get('/metrics')).statusCode).toBe(401);
    const wrong = await c.get('/metrics', { authorization: 'Bearer wrong' });
    expect(wrong.statusCode).toBe(401);
    const ok = await c.get('/metrics', { authorization: 'Bearer metrics-token-for-tests-only' });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('rooms_http_request_duration_seconds');
    expect(ok.body).toContain('rooms_db_pool_total');
  });

  it.each(['', TEST_BASE])('publishes session and CSRF requirements under "%s"', async (base) => {
    const api = `${base}/api/v1`;
    const site = await createTestApp({ APP_BASE_URL: TEST_ORIGIN + base }, { tdb: t.tdb });
    const res = await site
      .client()
      .get(`${api}/openapi.json`)
      .finally(() => site.close());
    type Operation = {
      security?: Record<string, string[]>[];
      parameters?: { in: string; name: string; required?: boolean; description?: string }[];
    };
    const doc = res.json<{
      security: Operation['security'];
      paths: Record<string, Record<string, Operation>>;
    }>();
    const session = [{ session: [] }];
    const optional = [...session, {}];
    expect(doc.security).toEqual(session);
    expect(doc.paths['/metrics']?.get?.security).toEqual([{ metricsToken: [] }]);
    for (const path of ['/healthz', '/readyz', `${base}/healthz`, `${base}/readyz`]) {
      expect(doc.paths[path]?.get?.security).toEqual([]);
    }
    for (const [path, methods] of Object.entries(doc.paths)) {
      if (!path.startsWith(api + '/')) continue;
      const route = path.slice(api.length);
      const anonymous = ['/auth/login', '/auth/sso/start', '/auth/sso/callback'].includes(route);
      const optionalSession = route === '/auth/session' || route === '/auth/logout';
      for (const [method, operation] of Object.entries(methods)) {
        expect(operation.security ?? doc.security, path).toEqual(
          anonymous ? [] : optionalSession ? optional : session,
        );
        const csrf =
          operation.parameters?.filter((p) => p.in === 'header' && p.name === 'X-CSRF-Token') ?? [];
        if (['post', 'put', 'patch', 'delete'].includes(method) && !anonymous) {
          expect(csrf, path).toEqual([expect.objectContaining({ required: !optionalSession })]);
          expect(csrf[0]?.description, path).toContain(`GET ${api}/auth/session`);
        } else {
          expect(csrf, path).toHaveLength(0);
        }
      }
    }
  });

  it('publishes file upload and download formats in OpenAPI', async () => {
    const res = await t.client().get(`${API}/openapi.json`);
    expect(res.statusCode).toBe(200);
    const doc = res.json<{ paths: Record<string, Record<string, { parameters?: unknown[] }>> }>();
    expect(Object.keys(doc.paths)).toEqual(
      expect.arrayContaining([`${API}/auth/login`, `${API}/auth/session`, `${API}/me`]),
    );
    for (const [path, method, field] of [
      ['/admin/import/{kind}/preview', 'post', 'file'],
      ['/admin/import/{kind}/apply', 'post', 'file'],
      ['/admin/rooms/{id}/photo', 'put', 'photo'],
      ['/admin/rooms/{id}/gallery', 'post', 'photo'],
      ['/bookings/{id}/review/photos', 'post', 'photo'],
      ['/bookings/attachments', 'post', 'file'],
    ] as const) {
      const binary = { type: 'string', format: 'binary' };
      const image = { contentType: 'image/jpeg, image/png, image/webp' };
      expect(doc.paths[API + path]).toMatchObject({
        [method]: {
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  maxProperties: 11,
                  required: [field],
                  properties: { [field]: binary },
                  additionalProperties: { type: 'string' },
                },
                ...(field === 'photo' && { encoding: { photo: image } }),
              },
            },
          },
        },
      });
      expect(doc.paths[API + path]?.[method]?.parameters).toContainEqual(
        expect.objectContaining({ in: 'header', name: 'X-CSRF-Token', required: true }),
      );
    }
    for (const [path, type] of [
      ['/admin/import/{kind}/template.csv', 'text/csv'],
      ['/admin/bookings.csv', 'text/csv'],
      ['/admin/stats.csv', 'text/csv'],
      ['/admin/rooms/{id}/qr.svg', 'image/svg+xml'],
      ['/files/{id}/{variant}', 'image/webp'],
      ['/bookings/{id}/attachment', 'application/octet-stream'],
    ] as const) {
      expect(doc.paths[API + path]).toMatchObject({
        get: { responses: { 200: { content: { [type]: { schema: { type: 'string' } } } } } },
      });
    }
  });
});

describe('deployment switches', () => {
  it('marks every response noindex and applies the global rate limit', async () => {
    const other = await createTestApp(
      { SITE_NOINDEX: 'true', RATE_LIMIT_PER_MINUTE: '3' },
      { tdb: t.tdb },
    );
    try {
      const c = other.client();
      const page = await c.get(`${TEST_BASE}/`);
      expect(page.headers['x-robots-tag']).toBe('noindex, nofollow');
      expect(page.body).toContain('<meta name="robots" content="noindex, nofollow" />');
      await c.get(`${API}/auth/session`);
      await c.get(`${API}/auth/session`);
      // Three requests per minute allowed: the fourth is refused.
      const form = multipart('text/plain', Buffer.from('agenda'));
      const limited = await c.post(`${API}/bookings/attachments`, form.payload, {
        ...form.headers,
        connection: 'keep-alive',
      });
      expect(limited.statusCode).toBe(429);
      expect(errorCode(limited)).toBe('RATE_LIMITED');
      expect(limited.headers['retry-after']).toBeTruthy();
      expect(limited.headers.connection).not.toBe('close');
    } finally {
      await other.close();
    }
  });
});
