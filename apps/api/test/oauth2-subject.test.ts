import { pino } from 'pino';
import { afterEach, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import { accountClaims, SsoClient } from '../src/modules/auth/sso.ts';

const env = {
  APP_BASE_URL: 'https://rooms.test',
  DATABASE_URL: 'unused',
  AUTH_SSO_MODE: 'oauth2',
  SSO_CLIENT_ID: 'rooms',
  SSO_AUTHORIZATION_ENDPOINT: 'https://gitlab.test/oauth/authorize',
  SSO_TOKEN_ENDPOINT: 'https://gitlab.test/oauth/token',
  SSO_USERINFO_ENDPOINT: 'https://gitlab.test/api/v4/user',
};
const customFields = {
  SSO_CLAIM_SUBJECT: 'campus_id',
  SSO_CLAIM_USERNAME: 'student_no',
};
function oauth2Config(overrides: NodeJS.ProcessEnv = {}) {
  const sso = loadConfig({ ...env, ...overrides }).auth.sso;
  if (!sso) throw new Error('OAuth2 test configuration missing');
  return sso;
}
const config = oauth2Config({ ...customFields, SSO_OAUTH2_SUBJECT_TYPE: 'string' });
const logger = pino({ level: 'silent' });
const clients = {
  string: new SsoClient(config, logger),
  number: new SsoClient(
    oauth2Config({ ...customFields, SSO_OAUTH2_SUBJECT_TYPE: 'number' }),
    logger,
  ),
};
const callbackUrl = config.callbackUrl;

afterEach(() => vi.restoreAllMocks());

it.each([
  { SSO_AUTHORIZATION_ENDPOINT: 'https://gitlab.test/other/authorize' },
  { SSO_TOKEN_ENDPOINT: 'https://gitlab.test/other/token' },
  { SSO_USERINFO_ENDPOINT: 'https://gitlab.test/other/user' },
  { SSO_CLAIM_USERNAME: 'student_id' },
  { SSO_CLAIM_SUBJECT: 'student_id' },
  { SSO_OAUTH2_SUBJECT_TYPE: 'string' },
])('isolates OAuth2 cookies even for a same-origin configuration change (%j)', (change) => {
  const first = new SsoClient(oauth2Config(), logger);
  const next = new SsoClient(oauth2Config(change), logger);
  expect(first.provider).toBe(next.provider);
  for (const kind of ['login', 'session'] as const) {
    expect(first.cookieHash(kind, 'test')).not.toBe(next.cookieHash(kind, 'test'));
  }
});

async function complete(client: SsoClient, userinfo: string) {
  vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ access_token: 'test', token_type: 'Bearer' }))
    .mockResolvedValueOnce(new Response(userinfo));
  const checks = client.newChecks();
  const callback = new URL(callbackUrl);
  callback.search = new URLSearchParams({ code: 'test-code', state: checks.state }).toString();
  return client.complete(callback, checks);
}

function profile(rawId: string, type: 'string' | 'number', rawUsername = '"test.user"') {
  return complete(clients[type], `{"campus_id":${rawId},"student_no":${rawUsername},"name":3.5}`);
}

it('uses the GitLab scope, numeric id and username with no mapping overrides', async () => {
  const client = new SsoClient(oauth2Config(), logger);
  const url = await client.authorizationUrl(client.newChecks());
  expect(url.searchParams.get('scope')).toBe('read_user');
  await expect(complete(client, '{"id":42,"username":"s01"}')).resolves.toMatchObject({
    provider: 'oauth2:https://gitlab.test',
    subject: '42',
    username: 's01',
  });
  await expect(complete(client, '{"id":"42","username":"s01"}')).rejects.toMatchObject({
    code: 'SSO_INVALID_CLAIM',
    params: { claim: 'id' },
  });
});

it.each([
  ['42', '42'],
  ['42.0', '42'],
  ['1e3', '1000'],
  ['3.50', '3.5'],
  ['0.01200e+2', '1.2'],
  ['9007199254740991', '9007199254740991'],
])('maps an exact numeric OAuth2 identifier (%s)', async (raw, subject) => {
  await expect(profile(raw, 'number')).resolves.toMatchObject({ subject, name: '3.5' });
});

it.each(['9223372036854775807', '42', '00042', 's'.repeat(200)])(
  'preserves a string OAuth2 identifier',
  async (subject) => {
    await expect(profile(JSON.stringify(subject), 'string')).resolves.toMatchObject({ subject });
  },
);

it.each(['null', '9007199254740992', '12.0000000000000001', '"42"'])(
  'rejects an invalid numeric subject (%s)',
  async (raw) => {
    await expect(profile(raw, 'number')).rejects.toMatchObject({
      code: 'SSO_INVALID_CLAIM',
      params: { claim: 'campus_id' },
    });
  },
);

it.each(['42', '" padded "', '"control\\ninside"', '"\\ud800"', JSON.stringify('s'.repeat(201))])(
  'rejects a subject outside the string contract (%s)',
  async (raw) => {
    await expect(profile(raw, 'string')).rejects.toMatchObject({
      code: 'SSO_INVALID_CLAIM',
      params: { claim: 'campus_id' },
    });
  },
);

it.each(['20210000000000001', '12.0000000000000001'])(
  'rejects a rounded username before account binding (%s)',
  async (raw) => {
    await expect(profile('"a1"', 'string', raw)).rejects.toMatchObject({
      code: 'SSO_INVALID_CLAIM',
      params: { claim: 'student_no' },
    });
  },
);

it.each([
  ['42', '42'],
  ['"0020210000000000001"', '0020210000000000001'],
])('keeps an exact student number (%s)', async (raw, username) => {
  await expect(profile('"a1"', 'string', raw)).resolves.toMatchObject({ username });
});

const oidc = { ...config, mode: 'oidc' as const };
it.each([200, 201, 255])('preserves all %i characters of an OIDC subject', (length) => {
  const sub = 'S'.repeat(length);
  expect(accountClaims({ sub, student_no: 'Student' }, oidc)).toEqual({
    subject: sub,
    username: 'student',
  });
});

it.each(['S'.repeat(256), '非ASCII', ' trailing', 'inside\nvalue', 42])(
  'rejects an invalid OIDC subject',
  (sub) => {
    expect(() => accountClaims({ sub, student_no: 's' }, oidc)).toThrowError(
      expect.objectContaining({ code: 'SSO_INVALID_CLAIM', params: { claim: 'sub' } }),
    );
  },
);

it('distinguishes an absent subject from an invalid one', () => {
  expect(() => accountClaims({ student_no: 's' }, oidc)).toThrowError(
    expect.objectContaining({ code: 'SSO_MISSING_CLAIM', params: { claim: 'sub' } }),
  );
});
