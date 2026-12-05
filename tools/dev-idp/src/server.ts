import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { IdpConfig } from './config.ts';
import { createSigner } from './jwt.ts';
import { loginPage, messagePage, type LoginValues } from './pages.ts';
import { DEPARTMENT, EMAIL, PRESETS, USERNAME, type IdpUser } from './users.ts';

const CODE_TTL_MS = 60_000;
const TOKEN_TTL_S = 600;
const MAX_BODY_BYTES = 16 * 1024;
const MAX_PARAM_LENGTH = 2048;
const PASSPHRASE_WINDOW_MS = 10 * 60_000;
const MAX_PASSPHRASE_FAILURES = 30;
const AUTH_PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'scope',
  'state',
  'nonce',
  'code_challenge',
  'code_challenge_method',
] as const;

export type IdpLog = (msg: string, fields?: Record<string, unknown>) => void;

interface AuthorizationRequest {
  redirectUri: string;
  state: string | null;
  nonce: string | null;
  codeChallenge: string;
  scope: string;
}

interface CodeGrant extends AuthorizationRequest {
  user: IdpUser;
  authTime: number;
  expiresAt: number;
}

interface AccessGrant {
  user: IdpUser;
  expiresAt: number;
}

type Checked =
  | { kind: 'ok'; request: AuthorizationRequest }
  | { kind: 'fatal'; message: string }
  | { kind: 'redirect'; location: string };

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const digest = (s: string) => createHash('sha256').update(s).digest();
const sameSecret = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const randomId = () => randomBytes(32).toString('base64url');

function decodeFormComponent(s: string): string | null {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const type = (req.headers['content-type'] ?? '').split(';', 1)[0]?.trim().toLowerCase();
  if (type !== 'application/x-www-form-urlencoded') {
    throw new HttpError(415, 'expected application/x-www-form-urlencoded');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'request body too large');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

export interface Idp {
  readonly server: Server;
  /** Issuer identifier as published in discovery and ID tokens. */
  issuer(): string;
  listen(port: number, host: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

/**
 * A deliberately small OpenID Connect provider: authorization code flow with PKCE (S256),
 * ES256 ID tokens, user info and RP-initiated logout. State lives in memory. The login page
 * lets anyone pick any identity, so it must never face real users.
 */
export function createIdp(config: IdpConfig, log: IdpLog = () => undefined): Idp {
  const signer = createSigner();
  const codes = new Map<string, CodeGrant>();
  const tokens = new Map<string, AccessGrant>();
  let failures = { count: 0, resetAt: 0 };

  // Read from `config` on every request so tests can set the issuer after listening.
  const issuer = () => config.issuer.href.replace(/\/$/, '');
  const prefix = () => config.issuer.pathname.replace(/\/$/, '');
  const endpoint = (path: string) => `${issuer()}${path}`;
  const redirectOrigins = () => [
    ...new Set(config.client.redirectUris.map((uri) => new URL(uri).origin)),
  ];
  const subject = (username: string) =>
    createHash('sha256').update(`${issuer()}|${username}`).digest('hex').slice(0, 24);
  const profileClaims = (user: IdpUser) => ({
    preferred_username: user.username,
    name: user.name,
    email: user.email,
    email_verified: true,
    ...(user.department ? { department: user.department } : {}),
  });

  function send(
    res: ServerResponse,
    status: number,
    body: string,
    type: string,
    headers: Record<string, string> = {},
  ) {
    res.writeHead(status, {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...headers,
    });
    res.end(body);
  }

  const json = (
    res: ServerResponse,
    status: number,
    value: unknown,
    headers: Record<string, string> = {},
  ) => send(res, status, JSON.stringify(value), 'application/json; charset=utf-8', headers);

  const html = (res: ServerResponse, status: number, page: string) =>
    send(res, status, page, 'text/html; charset=utf-8', {
      'content-security-policy': [
        "default-src 'none'",
        "style-src 'unsafe-inline'",
        `form-action 'self' ${redirectOrigins().join(' ')}`,
        "frame-ancestors 'none'",
        "base-uri 'none'",
      ].join('; '),
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
    });

  const redirect = (res: ServerResponse, location: string) => {
    res.writeHead(302, { location, 'cache-control': 'no-store' });
    res.end();
  };

  function sweep(now: number) {
    for (const [key, grant] of codes) if (grant.expiresAt <= now) codes.delete(key);
    for (const [key, grant] of tokens) if (grant.expiresAt <= now) tokens.delete(key);
  }

  function metadata() {
    return {
      issuer: issuer(),
      authorization_endpoint: endpoint('/authorize'),
      token_endpoint: endpoint('/token'),
      userinfo_endpoint: endpoint('/userinfo'),
      jwks_uri: endpoint('/jwks'),
      end_session_endpoint: endpoint('/logout'),
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['ES256'],
      token_endpoint_auth_methods_supported: ['client_secret_basic', 'client_secret_post'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: ['openid', 'profile', 'email'],
      claims_supported: [
        'sub',
        'preferred_username',
        'name',
        'email',
        'email_verified',
        'department',
      ],
    };
  }

  function checkAuthorization(p: URLSearchParams): Checked {
    for (const key of AUTH_PARAMS) {
      if ((p.get(key)?.length ?? 0) > MAX_PARAM_LENGTH) {
        return { kind: 'fatal', message: `${key} is too long` };
      }
    }
    const redirectUri = p.get('redirect_uri');
    if (p.get('client_id') !== config.client.id) {
      return { kind: 'fatal', message: 'Unknown client_id.' };
    }
    if (!redirectUri || !config.client.redirectUris.includes(redirectUri)) {
      return { kind: 'fatal', message: 'redirect_uri is not registered for this client.' };
    }
    const state = p.get('state');
    const fail = (error: string, description: string): Checked => {
      const target = new URL(redirectUri);
      target.searchParams.set('error', error);
      target.searchParams.set('error_description', description);
      if (state !== null) target.searchParams.set('state', state);
      return { kind: 'redirect', location: target.href };
    };
    if (p.get('response_type') !== 'code') {
      return fail('unsupported_response_type', 'only response_type=code is supported');
    }
    const challenge = p.get('code_challenge');
    if (
      p.get('code_challenge_method') !== 'S256' ||
      !challenge ||
      !/^[A-Za-z0-9_-]{43}$/.test(challenge)
    ) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    return {
      kind: 'ok',
      request: {
        redirectUri,
        state,
        nonce: p.get('nonce'),
        codeChallenge: challenge,
        scope: p.get('scope') ?? '',
      },
    };
  }

  function carried(p: URLSearchParams): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of AUTH_PARAMS) {
      const value = p.get(key);
      if (value !== null) out[key] = value;
    }
    return out;
  }

  function resolveUser(v: LoginValues): IdpUser | string {
    const email = v.email?.trim() ?? '';
    if (email && !EMAIL.test(email)) return '邮箱格式不正确 · Invalid e-mail address.';
    if (v.account && v.account !== 'custom') {
      const preset = PRESETS.find((p) => p.username === v.account);
      if (!preset) return '未知账号 · Unknown account.';
      return {
        username: preset.username,
        name: preset.name,
        department: preset.department,
        email: email || `${preset.username}@${config.emailDomain}`,
      };
    }
    const username = v.username?.trim().toLowerCase() ?? '';
    if (!USERNAME.test(username)) {
      return '用户名须为 1–32 位小写字母、数字或 . _ - · Username: 1–32 lowercase letters, digits, . _ -';
    }
    const department = v.department?.trim().toLowerCase() ?? '';
    if (department && !DEPARTMENT.test(department)) {
      return '院系代码格式不正确 · Invalid department code.';
    }
    const name = (v.name ?? '')
      .replace(/\p{Cc}/gu, '')
      .trim()
      .slice(0, 40);
    return {
      username,
      name: name || username,
      department: department || null,
      email: email || `${username}@${config.emailDomain}`,
    };
  }

  function authorizeGet(url: URL, res: ServerResponse) {
    const checked = checkAuthorization(url.searchParams);
    if (checked.kind === 'fatal') {
      return html(res, 400, messagePage('无效的登录请求 · Invalid request', checked.message));
    }
    if (checked.kind === 'redirect') return redirect(res, checked.location);
    return html(
      res,
      200,
      loginPage({
        action: `${prefix()}/authorize`,
        params: carried(url.searchParams),
        clientId: config.client.id,
        needPassphrase: config.passphrase !== null,
        emailDomain: config.emailDomain,
        error: null,
        values: {},
      }),
    );
  }

  async function authorizePost(req: IncomingMessage, res: ServerResponse) {
    const form = await readForm(req);
    const checked = checkAuthorization(form);
    if (checked.kind === 'fatal') {
      return html(res, 400, messagePage('无效的登录请求 · Invalid request', checked.message));
    }
    if (checked.kind === 'redirect') return redirect(res, checked.location);
    const values: LoginValues = {
      account: form.get('account') ?? undefined,
      username: form.get('username') ?? undefined,
      name: form.get('name') ?? undefined,
      department: form.get('department') ?? undefined,
      email: form.get('email') ?? undefined,
    };
    const rerender = (status: number, error: string) =>
      html(
        res,
        status,
        loginPage({
          action: `${prefix()}/authorize`,
          params: carried(form),
          clientId: config.client.id,
          needPassphrase: config.passphrase !== null,
          emailDomain: config.emailDomain,
          error,
          values,
        }),
      );

    const now = Date.now();
    if (config.passphrase !== null) {
      if (now > failures.resetAt) failures = { count: 0, resetAt: now + PASSPHRASE_WINDOW_MS };
      if (failures.count >= MAX_PASSPHRASE_FAILURES) {
        return rerender(429, '尝试次数过多，请稍后再试 · Too many attempts. Try again later.');
      }
      if (!sameSecret(form.get('passphrase') ?? '', config.passphrase)) {
        failures.count++;
        log('passphrase rejected', { failures: failures.count });
        return rerender(403, '访问口令不正确 · Wrong passphrase.');
      }
    }
    const user = resolveUser(values);
    if (typeof user === 'string') return rerender(400, user);

    const code = randomId();
    codes.set(code, { ...checked.request, user, authTime: now, expiresAt: now + CODE_TTL_MS });
    log('authorization code issued', { username: user.username });
    const target = new URL(checked.request.redirectUri);
    target.searchParams.set('code', code);
    if (checked.request.state !== null) target.searchParams.set('state', checked.request.state);
    return redirect(res, target.href);
  }

  function clientAuthenticated(req: IncomingMessage, form: URLSearchParams): boolean {
    let id: string | null;
    let secret: string | null;
    const header = req.headers.authorization;
    if (header?.startsWith('Basic ')) {
      const decoded = Buffer.from(header.slice(6), 'base64').toString('utf8');
      const colon = decoded.indexOf(':');
      if (colon < 0) return false;
      id = decodeFormComponent(decoded.slice(0, colon));
      secret = decodeFormComponent(decoded.slice(colon + 1));
    } else {
      id = form.get('client_id');
      secret = form.get('client_secret');
    }
    return id === config.client.id && secret !== null && sameSecret(secret, config.client.secret);
  }

  async function token(req: IncomingMessage, res: ServerResponse) {
    const form = await readForm(req);
    if (!clientAuthenticated(req, form)) {
      return json(res, 401, { error: 'invalid_client' }, { 'www-authenticate': 'Basic' });
    }
    if (form.get('grant_type') !== 'authorization_code') {
      return json(res, 400, { error: 'unsupported_grant_type' });
    }
    const code = form.get('code') ?? '';
    const grant = codes.get(code);
    codes.delete(code); // single use, whatever the outcome
    const now = Date.now();
    const invalid = (description: string) =>
      json(res, 400, { error: 'invalid_grant', error_description: description });
    if (!grant || grant.expiresAt <= now) return invalid('unknown, used or expired code');
    if (form.get('redirect_uri') !== grant.redirectUri) return invalid('redirect_uri mismatch');
    const verifier = form.get('code_verifier') ?? '';
    if (
      !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
      createHash('sha256').update(verifier).digest('base64url') !== grant.codeChallenge
    ) {
      return invalid('PKCE verification failed');
    }
    const accessToken = randomId();
    tokens.set(accessToken, { user: grant.user, expiresAt: now + TOKEN_TTL_S * 1000 });
    const body: Record<string, unknown> = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: TOKEN_TTL_S,
      scope: grant.scope,
    };
    if (grant.scope.split(' ').includes('openid')) {
      const iat = Math.floor(now / 1000);
      body.id_token = signer.sign({
        iss: issuer(),
        sub: subject(grant.user.username),
        aud: config.client.id,
        iat,
        exp: iat + TOKEN_TTL_S,
        auth_time: Math.floor(grant.authTime / 1000),
        ...(grant.nonce ? { nonce: grant.nonce } : {}),
        ...profileClaims(grant.user),
      });
    }
    log('tokens issued', { username: grant.user.username });
    return json(res, 200, body, { pragma: 'no-cache' });
  }

  function userinfo(req: IncomingMessage, res: ServerResponse) {
    const header = req.headers.authorization ?? '';
    const grant = header.startsWith('Bearer ') ? tokens.get(header.slice(7)) : undefined;
    if (!grant || grant.expiresAt <= Date.now()) {
      return json(
        res,
        401,
        { error: 'invalid_token' },
        { 'www-authenticate': 'Bearer error="invalid_token"' },
      );
    }
    return json(res, 200, { sub: subject(grant.user.username), ...profileClaims(grant.user) });
  }

  function logout(url: URL, res: ServerResponse) {
    const target = url.searchParams.get('post_logout_redirect_uri');
    if (target) {
      if (URL.canParse(target) && redirectOrigins().includes(new URL(target).origin)) {
        return redirect(res, target);
      }
    }
    return html(
      res,
      200,
      messagePage(
        '已退出 · Signed out',
        '你已退出模拟身份源。You have signed out of the development identity provider.',
      ),
    );
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://idp.invalid');
    const base = prefix();
    if (base && url.pathname !== base && !url.pathname.startsWith(`${base}/`)) {
      return json(res, 404, { error: 'not_found' });
    }
    const path = url.pathname.slice(base.length) || '/';
    sweep(Date.now());
    switch (`${req.method ?? 'GET'} ${path}`) {
      case 'GET /.well-known/openid-configuration':
        return json(res, 200, metadata(), { 'cache-control': 'public, max-age=60' });
      case 'GET /jwks':
        return json(res, 200, { keys: [signer.jwk] }, { 'cache-control': 'public, max-age=60' });
      case 'GET /authorize':
        return authorizeGet(url, res);
      case 'POST /authorize':
        return authorizePost(req, res);
      case 'POST /token':
        return token(req, res);
      case 'GET /userinfo':
      case 'POST /userinfo':
        return userinfo(req, res);
      case 'GET /logout':
        return logout(url, res);
      case 'GET /':
        return html(
          res,
          200,
          messagePage('模拟统一身份认证 · Development identity provider', `Issuer: ${issuer()}`, {
            href: endpoint('/.well-known/openid-configuration'),
            label: 'Discovery document',
          }),
        );
      default:
        return json(res, 404, { error: 'not_found' });
    }
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (err instanceof HttpError) {
        if (!res.headersSent) json(res, err.status, { error: err.message });
        return;
      }
      log('request failed', { error: err instanceof Error ? err.message : String(err) });
      if (res.headersSent) res.destroy();
      else json(res, 500, { error: 'server_error' });
    });
  });

  return {
    server,
    issuer,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          server.off('error', reject);
          resolve(server.address() as AddressInfo);
        });
      });
    },
    close() {
      return new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
        server.closeAllConnections();
      });
    },
  };
}
