import { createHash, createPublicKey, randomBytes, verify, type JsonWebKey } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { IdpConfig } from '../src/config.ts';
import { createIdp, type Idp } from '../src/server.ts';

const REDIRECT = 'https://rooms.test/rooms/api/v1/auth/sso/callback';
const config: IdpConfig = {
  host: '127.0.0.1',
  port: 0,
  issuer: new URL('http://127.0.0.1/idp'),
  client: { id: 'rooms-test', secret: 's3cret value', redirectUris: [REDIRECT] },
  passphrase: 'open sesame',
  emailDomain: 'example.edu',
};
let idp: Idp;
let base: string;

beforeAll(async () => {
  idp = createIdp(config);
  const address = await idp.listen(0, '127.0.0.1');
  config.issuer = new URL(`http://127.0.0.1:${address.port}/idp`);
  base = config.issuer.href;
});
afterAll(async () => {
  await idp.close();
});

function pkce() {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
}

function authParams(challenge: string, extra: Record<string, string> = {}) {
  return new URLSearchParams({
    client_id: 'rooms-test',
    redirect_uri: REDIRECT,
    response_type: 'code',
    scope: 'openid profile email',
    state: 'state-123',
    nonce: 'nonce-456',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    ...extra,
  });
}

const form = (body: Record<string, string> | URLSearchParams) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(body).toString(),
  redirect: 'manual' as const,
});

async function authorize(challenge: string, fields: Record<string, string>, extra = {}) {
  const params = authParams(challenge, extra);
  for (const [k, v] of Object.entries({ passphrase: 'open sesame', ...fields })) params.set(k, v);
  return fetch(`${base}/authorize`, form(params));
}

async function codeFor(account: string, challenge: string, extra: Record<string, string> = {}) {
  const res = await authorize(challenge, { account }, extra);
  expect(res.status).toBe(302);
  const location = new URL(res.headers.get('location') ?? '');
  return location.searchParams.get('code') ?? '';
}

function tokenRequest(code: string, verifier: string, secret = 's3cret value') {
  return fetch(`${base}/token`, {
    ...form({
      grant_type: 'authorization_code',
      code,
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    }),
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      authorization: `Basic ${Buffer.from(`rooms-test:${encodeURIComponent(secret).replace(/%20/g, '+')}`).toString('base64')}`,
    },
  });
}

describe('dev identity provider', () => {
  it('publishes discovery metadata under the issuer path', async () => {
    const res = await fetch(`${base}/.well-known/openid-configuration`);
    const meta = (await res.json()) as Record<string, unknown>;
    expect(meta.issuer).toBe(base);
    expect(meta.token_endpoint).toBe(`${base}/token`);
    expect(meta.code_challenge_methods_supported).toEqual(['S256']);
    expect(
      (await fetch(`${base.replace('/idp', '')}/.well-known/openid-configuration`)).status,
    ).toBe(404);
  });

  it('refuses unknown clients and unregistered redirect URIs without redirecting', async () => {
    const { challenge } = pkce();
    const unknown = await fetch(
      `${base}/authorize?${authParams(challenge, { client_id: 'x' }).toString()}`,
    );
    expect(unknown.status).toBe(400);
    const elsewhere = await fetch(
      `${base}/authorize?${authParams(challenge, { redirect_uri: 'https://evil.example/cb' }).toString()}`,
      { redirect: 'manual' },
    );
    expect(elsewhere.status).toBe(400);
  });

  it('requires PKCE and reports errors back to the client', async () => {
    const res = await fetch(
      `${base}/authorize?${authParams('', { code_challenge_method: 'plain' }).toString()}`,
      {
        redirect: 'manual',
      },
    );
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.searchParams.get('error')).toBe('invalid_request');
    expect(location.searchParams.get('state')).toBe('state-123');
  });

  it('renders an escaped login page with a strict CSP', async () => {
    const { challenge } = pkce();
    const res = await fetch(
      `${base}/authorize?${authParams(challenge, { state: '"><script>alert(1)</script>' }).toString()}`,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('content-security-policy')).toContain(
      "form-action 'self' https://rooms.test",
    );
    const page = await res.text();
    expect(page).not.toContain('<script>');
    expect(page).toContain('&quot;&gt;&lt;script&gt;');
    expect(page).toContain('name="passphrase"');
  });

  it('checks the passphrase and the chosen identity', async () => {
    const { challenge } = pkce();
    expect((await authorize(challenge, { account: 'demo.admin', passphrase: 'nope' })).status).toBe(
      403,
    );
    const bad = await authorize(challenge, { account: 'custom', username: 'Not Valid!' });
    expect(bad.status).toBe(400);
    expect(await bad.text()).toContain('Username');
  });

  it('issues signed ID tokens and user info for a valid code exchange', async () => {
    const { verifier, challenge } = pkce();
    const code = await codeFor('demo.teacher', challenge);
    const res = await tokenRequest(code, verifier);
    expect(res.status).toBe(200);
    const tokens = (await res.json()) as { access_token: string; id_token: string };

    const [header, payload, signature] = tokens.id_token.split('.') as [string, string, string];
    const jwks = (await (await fetch(`${base}/jwks`)).json()) as { keys: JsonWebKey[] };
    const key = createPublicKey({ key: jwks.keys[0] ?? {}, format: 'jwk' });
    const valid = verify(
      'sha256',
      Buffer.from(`${header}.${payload}`),
      { key, dsaEncoding: 'ieee-p1363' },
      Buffer.from(signature, 'base64url'),
    );
    expect(valid).toBe(true);
    const claims = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<
      string,
      unknown
    >;
    expect(claims).toMatchObject({
      iss: base,
      aud: 'rooms-test',
      nonce: 'nonce-456',
      preferred_username: 'demo.teacher',
      name: '演示 · 李老师',
      email: 'demo.teacher@example.edu',
      department: 'phys',
    });

    const info = await fetch(`${base}/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(await info.json()).toMatchObject({
      sub: claims.sub,
      preferred_username: 'demo.teacher',
    });
    const denied = await fetch(`${base}/userinfo`, { headers: { authorization: 'Bearer nope' } });
    expect(denied.status).toBe(401);
  });

  it('accepts custom identities and e-mail overrides', async () => {
    const { verifier, challenge } = pkce();
    const res = await authorize(challenge, {
      account: 'custom',
      username: 'guest.01',
      name: '访客',
      department: 'arts',
      email: 'someone@example.edu',
    });
    const code = new URL(res.headers.get('location') ?? '').searchParams.get('code') ?? '';
    const tokens = (await (await tokenRequest(code, verifier)).json()) as { access_token: string };
    const info = await fetch(`${base}/userinfo`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(await info.json()).toMatchObject({
      preferred_username: 'guest.01',
      name: '访客',
      department: 'arts',
      email: 'someone@example.edu',
    });
  });

  it('rejects wrong client secrets, PKCE mismatches and code reuse', async () => {
    const { verifier, challenge } = pkce();
    const code = await codeFor('demo.student1', challenge);
    expect((await tokenRequest(code, verifier, 'wrong')).status).toBe(401);
    // The failed attempt above did not consume the code (client authentication comes first).
    const mismatch = await tokenRequest(code, pkce().verifier);
    expect(mismatch.status).toBe(400);
    expect(await mismatch.json()).toMatchObject({ error: 'invalid_grant' });
    const reused = await tokenRequest(code, verifier);
    expect(await reused.json()).toMatchObject({ error: 'invalid_grant' });
  });

  it('omits the ID token for plain OAuth 2.0 requests', async () => {
    const { verifier, challenge } = pkce();
    const code = await codeFor('demo.student3', challenge, { scope: 'profile' });
    const body = (await (await tokenRequest(code, verifier)).json()) as Record<string, unknown>;
    expect(body.access_token).toBeTruthy();
    expect(body.id_token).toBeUndefined();
  });

  it('only redirects after logout to registered origins', async () => {
    const ok = await fetch(
      `${base}/logout?post_logout_redirect_uri=${encodeURIComponent('https://rooms.test/rooms/')}`,
      { redirect: 'manual' },
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get('location')).toBe('https://rooms.test/rooms/');
    const foreign = await fetch(
      `${base}/logout?post_logout_redirect_uri=${encodeURIComponent('https://evil.example/')}`,
      { redirect: 'manual' },
    );
    expect(foreign.status).toBe(200);
  });
});
