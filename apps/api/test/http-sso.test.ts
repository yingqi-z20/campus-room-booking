import type { IdpConfig } from '@rooms/dev-idp/config';
import { createIdp, type Idp } from '@rooms/dev-idp/server';
import type { LogoutResponse, SessionResponse } from '@rooms/shared/contracts';
import type { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql } from '../src/db/client.ts';
import { sha256Hex, uuidv7 } from '../src/lib/ids.ts';
import { ssoLogin, type ClientMeta } from '../src/modules/auth/service.ts';
import {
  API,
  TEST_ORIGIN,
  createTestApp,
  seedLocalUser,
  type Client,
  type TestApp,
} from './support/app.ts';

const CALLBACK = `${TEST_ORIGIN}${API}/auth/sso/callback`;
const PASSPHRASE = 'open sesame';
const idpConfig: IdpConfig = {
  host: '127.0.0.1',
  port: 0,
  issuer: new URL('http://127.0.0.1/idp'),
  client: { id: 'rooms-test', secret: 'test client secret', redirectUris: [CALLBACK] },
  passphrase: PASSPHRASE,
  emailDomain: 'example.edu',
};
let idp: Idp;
let t: TestApp;

function ssoEnv(extra: Record<string, string> = {}) {
  return {
    AUTH_SSO_MODE: 'oidc',
    SSO_ISSUER_URL: idp.issuer(),
    SSO_CLIENT_ID: 'rooms-test',
    SSO_CLIENT_SECRET: 'test client secret',
    SSO_ALLOW_HTTP: 'true',
    SSO_CLAIM_DEPARTMENT: 'department',
    ...extra,
  };
}

beforeAll(async () => {
  idp = createIdp(idpConfig);
  const address = await idp.listen(0, '127.0.0.1');
  idpConfig.issuer = new URL(`http://127.0.0.1:${address.port}/idp`);
  t = await createTestApp(ssoEnv());
  await t.ctx.db.query(sql`
    insert into departments (id, code, name) values (${uuidv7()}, 'phys', '物理学院')`);
});
afterAll(async () => {
  await t.close();
  await idp.close();
});
afterEach(async () => {
  await t.tdb.setClock(null);
});

/** Starts sign-in at the app and returns the identity provider's authorization URL. */
async function start(c: Client, returnTo?: string): Promise<URL> {
  const query = returnTo ? `?returnTo=${encodeURIComponent(returnTo)}` : '';
  const res = await c.get(`${API}/auth/sso/start${query}`);
  expect(res.statusCode).toBe(302);
  return new URL(String(res.headers.location));
}

/** Signs in at the identity provider and returns the app callback path it redirects to. */
async function approve(authUrl: URL, fields: Record<string, string>): Promise<string> {
  const form = new URLSearchParams(authUrl.searchParams);
  form.set('passphrase', PASSPHRASE);
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const res = await fetch(`${idp.issuer()}/authorize`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
    redirect: 'manual',
  });
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location') ?? '');
  return `${location.pathname}${location.search}`;
}

async function signIn(c: Client, fields: Record<string, string>, returnTo?: string) {
  const callback = await approve(await start(c, returnTo), fields);
  return c.get(callback);
}

async function session(c: Client): Promise<SessionResponse> {
  const body = (await c.get(`${API}/auth/session`)).json<SessionResponse>();
  c.csrfToken = body.csrfToken;
  return body;
}

function resume(site: TestApp, browser: Client): Client {
  const client = site.client();
  for (const [key, value] of browser.jar) client.jar.set(key, value);
  client.csrfToken = browser.csrfToken;
  return client;
}

const loginError = (location: unknown) => new URL(String(location), TEST_ORIGIN).searchParams;

describe('single sign-on (OpenID Connect)', () => {
  it('advertises the sign-in button in the visitor language', async () => {
    const zh = await session(t.client());
    expect(zh.auth.sso).toEqual({ label: '统一身份认证' });
    const en = (
      await t.client().get(`${API}/auth/session`, { 'accept-language': 'en-US,en;q=0.9' })
    ).json<SessionResponse>();
    expect(en.auth.sso).toEqual({ label: 'University SSO' });
  });

  it('provisions the account from the identity claims and returns to the requested page', async () => {
    const c = t.client();
    const authUrl = await start(c, '/rooms/rooms/abc?day=2026-09-07');
    expect(`${authUrl.origin}${authUrl.pathname}`).toBe(`${idp.issuer()}/authorize`);
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(c.jar.has('__Secure-rooms_sso')).toBe(true);

    const done = await c.get(await approve(authUrl, { account: 'demo.teacher' }));
    expect(done.statusCode).toBe(302);
    expect(done.headers.location).toBe('/rooms/rooms/abc?day=2026-09-07');
    expect(c.jar.has('__Secure-rooms_sso')).toBe(false);

    const me = await session(c);
    expect(me.user).toMatchObject({
      username: 'demo.teacher',
      name: '演示 · 李老师',
      email: 'demo.teacher@example.edu',
      department: { code: 'phys' },
      hasPassword: false,
      roles: { schoolAdmin: false },
    });
    const identities = await t.ctx.db.query<{ provider: string }>(sql`
      select provider from user_identities i join users u on u.id = i.user_id
      where u.username = 'demo.teacher'`);
    expect(identities).toEqual([{ provider: `oidc:${idp.issuer()}` }]);
  });

  it('keeps one account per identity and refreshes the profile on each sign-in', async () => {
    const fields = { account: 'custom', username: 'guest.07', name: '访客甲' };
    await signIn(t.client(), fields);
    await signIn(t.client(), { ...fields, name: '访客乙', email: 'guest07@example.edu' });
    const rows = await t.ctx.db.query<{ name: string; email: string }>(
      sql`select name, email from users where username = 'guest.07'`,
    );
    expect(rows).toEqual([{ name: '访客乙', email: 'guest07@example.edu' }]);
  });

  it('grants the bootstrap administrator role', async () => {
    const c = t.client();
    await signIn(c, { account: 'custom', username: 'admin' });
    expect((await session(c)).user?.roles.schoolAdmin).toBe(true);
  });

  it('adopts an imported account but never a password account', async () => {
    const importedId = uuidv7();
    await t.ctx.db.query(sql`
      insert into users (id, username, name, source)
      values (${importedId}, 'imported.user', '导入用户', 'import')`);
    const c = t.client();
    await signIn(c, { account: 'custom', username: 'imported.user' });
    expect((await session(c)).user?.id).toBe(importedId);

    await seedLocalUser(t.ctx.db, 'local.only', 'a long local password');
    const res = await signIn(t.client(), { account: 'custom', username: 'local.only' });
    expect(res.statusCode).toBe(302);
    const params = loginError(res.headers.location);
    expect(params.get('error')).toBe('SSO_ACCOUNT_CONFLICT');
    expect(params.get('username')).toBe('local.only');
  });

  it('retains the original user after a verified legacy subject is rekeyed', async () => {
    const userId = uuidv7();
    const identityId = uuidv7();
    const subject = 's'.repeat(255);
    const oldSubject = subject.slice(0, 200);
    const profile = {
      provider: `oidc:${idp.issuer()}`,
      subject,
      username: 'legacy.student',
      name: null,
      email: null,
      departmentCode: null,
      idToken: null,
    };
    const meta: ClientMeta = {
      ip: '127.0.0.1',
      userAgent: undefined,
      requestId: uuidv7(),
      locale: 'en',
    };
    await t.ctx.db.query(sql`
      insert into users (id, username, name, source) values (${userId}, ${profile.username}, 'Legacy', 'sso')`);
    await t.ctx.db.query(sql`
      insert into user_identities (id, user_id, provider, subject)
      values (${identityId}, ${userId}, ${profile.provider}, ${oldSubject})`);
    await expect(ssoLogin(t.ctx, profile, meta)).rejects.toMatchObject({
      code: 'SSO_ACCOUNT_CONFLICT',
    });
    await t.ctx.db.query(sql`
      update user_identities set subject = ${subject}
      where id = ${identityId} and provider = ${profile.provider} and user_id = ${userId} and subject = ${oldSubject}`);
    await expect(
      ssoLogin(t.ctx, { ...profile, username: 'renamed.student' }, meta),
    ).resolves.toMatchObject({ userId });
  });

  it('refuses disabled accounts', async () => {
    await signIn(t.client(), { account: 'custom', username: 'leaver' });
    await t.ctx.db.query(sql`update users set enabled = false where username = 'leaver'`);
    const res = await signIn(t.client(), { account: 'custom', username: 'leaver' });
    expect(loginError(res.headers.location).get('error')).toBe('ACCOUNT_DISABLED');
  });

  it('accepts each callback once, only in the browser that started it, within ten minutes', async () => {
    const a = t.client();
    const callback = await approve(await start(a), { account: 'demo.student1' });
    const binding = a.jar.get('__Secure-rooms_sso') ?? '';
    const stolen = await t.client().get(callback);
    expect(loginError(stolen.headers.location).get('error')).toBe('SSO_STATE_INVALID');
    // The stolen attempt did not cancel the rightful sign-in.
    const ok = await a.get(callback);
    expect(ok.headers.location).toBe('/rooms/');
    expect((await session(a)).user?.username).toBe('demo.student1');
    // Replaying the same callback, even with the original cookie, fails.
    const replayer = t.client();
    replayer.jar.set('__Secure-rooms_sso', binding);
    const replay = await replayer.get(callback);
    expect(loginError(replay.headers.location).get('error')).toBe('SSO_STATE_INVALID');

    const b = t.client();
    const late = await approve(await start(b), { account: 'demo.student1' });
    await t.tdb.setClock(new Date(Date.now() + 11 * 60_000));
    expect(loginError((await b.get(late)).headers.location).get('error')).toBe('SSO_STATE_INVALID');
  });

  it('turns identity provider errors into a sign-in page message', async () => {
    const c = t.client();
    const state = (await start(c)).searchParams.get('state') ?? '';
    const res = await c.get(
      `${API}/auth/sso/callback?error=access_denied&state=${encodeURIComponent(state)}`,
    );
    expect(res.statusCode).toBe(302);
    expect(loginError(res.headers.location).get('error')).toBe('SSO_FAILED');
    expect((await session(c)).user).toBeNull();
  });

  it('signs out at the identity provider too', async () => {
    const c = t.client();
    await signIn(c, { account: 'demo.student3' });
    await session(c);
    const res = await c.post(`${API}/auth/logout`);
    expect(res.statusCode).toBe(200);
    const body = res.json<z.infer<typeof LogoutResponse>>();
    const redirect = new URL(body.redirect ?? '');
    expect(`${redirect.origin}${redirect.pathname}`).toBe(`${idp.issuer()}/logout`);
    expect(redirect.searchParams.get('post_logout_redirect_uri')).toBe(`${TEST_ORIGIN}/rooms/`);
    expect(redirect.searchParams.get('id_token_hint')).toBeTruthy();
    expect((await session(c)).user).toBeNull();
  });

  it.each(['issuer', 'client', 'disabled'] as const)(
    'rejects old SSO cookies after an SSO change (%s)',
    async (change) => {
      const original = t.client();
      await signIn(original, { account: 'demo.student3' });
      expect((await session(original)).user).not.toBeNull();
      const pending = t.client();
      const callback = await approve(await start(pending), { account: 'demo.student2' });
      const local = t.client();
      const username = `local.${change}`;
      await seedLocalUser(t.ctx.db, username, 'a long local password');
      await local.login(username, 'a long local password');
      const overrides = {
        issuer: { SSO_ISSUER_URL: `${idp.issuer()}/other` },
        client: { SSO_CLIENT_ID: 'another-client' },
        disabled: { AUTH_SSO_MODE: 'off' },
      };
      const next = await createTestApp(ssoEnv(overrides[change]), { tdb: t.tdb });
      try {
        const old = resume(next, original);
        expect((await session(old)).user).toBeNull();
        expect(old.jar.has('__Secure-rooms_session')).toBe(false);
        const logoutUrl = next.ctx.sso && vi.spyOn(next.ctx.sso, 'endSessionUrl');
        const logout = await resume(next, original).post(`${API}/auth/logout`);
        expect(logout.json()).toEqual({ ok: true, redirect: null });
        if (logoutUrl) expect(logoutUrl).not.toHaveBeenCalled();
        const exchange = next.ctx.sso && vi.spyOn(next.ctx.sso, 'complete');
        const result = await resume(next, pending).get(callback);
        if (exchange) {
          expect(exchange).not.toHaveBeenCalled();
          expect(loginError(result.headers.location).get('error')).toBe('SSO_STATE_INVALID');
        } else {
          expect(result.statusCode).toBe(404);
        }
        expect((await session(resume(next, local))).user?.username).toBe(username);
      } finally {
        await next.close();
      }
    },
  );

  it('keeps matching SSO cookies across restarts and client secret rotation', async () => {
    const browser = t.client();
    await signIn(browser, { account: 'demo.student3' });
    const next = await createTestApp(ssoEnv({ SSO_CLIENT_SECRET: 'rotated' }), { tdb: t.tdb });
    try {
      expect((await session(resume(next, browser))).user?.username).toBe('demo.student3');
    } finally {
      await next.close();
    }
  });

  it('rejects legacy SSO sessions and pending logins without a provider binding', async () => {
    const browser = t.client();
    await signIn(browser, { account: 'custom', username: 'legacy.unbound' });
    const userId = (await session(browser)).user?.id;
    const token = browser.jar.get('__Secure-rooms_session')!;
    await t.ctx.db.query(sql`
      update sessions set token_hash = ${sha256Hex(token)} where user_id = ${userId}`);
    expect((await session(browser)).user).toBeNull();
    const authUrl = await start(browser);
    const binding = browser.jar.get('__Secure-rooms_sso')!;
    await t.ctx.db.query(sql`
      update auth_requests set binding_hash = ${sha256Hex(binding)}
      where id = ${authUrl.searchParams.get('state')}`);
    const res = await browser.get(await approve(authUrl, { account: 'demo.student2' }));
    expect(loginError(res.headers.location).get('error')).toBe('SSO_STATE_INVALID');
  });

  it('reports a missing username claim', async () => {
    const other = await createTestApp(ssoEnv({ SSO_CLAIM_USERNAME: 'student_id' }), {
      tdb: t.tdb,
    });
    try {
      const c = other.client();
      const res = await c.get(
        await approve(new URL(String((await c.get(`${API}/auth/sso/start`)).headers.location)), {
          account: 'demo.student1',
        }),
      );
      const params = loginError(res.headers.location);
      expect(params.get('error')).toBe('SSO_MISSING_CLAIM');
      expect(params.get('claim')).toBe('student_id');
    } finally {
      await other.close();
    }
  });

  it('reports an unreachable identity provider', async () => {
    const other = await createTestApp(ssoEnv({ SSO_ISSUER_URL: 'http://127.0.0.1:9/idp' }), {
      tdb: t.tdb,
    });
    try {
      const res = await other.client().get(`${API}/auth/sso/start`);
      expect(res.statusCode).toBe(302);
      expect(loginError(res.headers.location).get('error')).toBe('UPSTREAM_FAILED');
    } finally {
      await other.close();
    }
  });
});
