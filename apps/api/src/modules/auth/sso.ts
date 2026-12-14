import * as oidc from 'openid-client';
import type { Logger } from 'pino';
import type { SsoConfig } from '../../config.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex } from '../../lib/ids.ts';

export interface SsoChecks {
  state: string;
  nonce: string;
  codeVerifier: string;
}

export interface SsoProfile {
  provider: string;
  subject: string;
  username: string;
  name: string | null;
  email: string | null;
  departmentCode: string | null;
  idToken: string | null;
}

const USERNAME = /^[\p{L}\p{N}._@+-]{1,64}$/u;
const OIDC_SUBJECT = /^[\x20-\x7e]{1,255}$/;
const EMAIL = /^[^\s@<>"',;]{1,64}@[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u;

function displayClaim(claims: Record<string, unknown>, key: string | null): string | null {
  if (!key) return null;
  const value = claims[key];
  let text: string;
  if (typeof value === 'string') text = value;
  else if (typeof value === 'number' && Number.isFinite(value)) text = String(value);
  else return null;
  const clean = text.replace(/\p{Cc}/gu, ' ').trim();
  return clean.slice(0, 200) || null;
}

function invalidClaim(key: string): AppError {
  return new AppError('SSO_INVALID_CLAIM', { params: { claim: key } });
}

/** Read an account key using its declared JSON type. Keep string keys verbatim. */
function accountText(
  claims: Record<string, unknown>,
  key: string,
  type: 'string' | 'number' | 'either',
): string {
  if (!Object.hasOwn(claims, key)) {
    throw new AppError('SSO_MISSING_CLAIM', { params: { claim: key } });
  }
  const value = claims[key];
  let text: string;
  if (type !== 'number' && typeof value === 'string') text = value;
  else if (type !== 'string' && typeof value === 'number' && Number.isFinite(value)) {
    text = String(value);
  } else throw invalidClaim(key);
  if (!text || text !== text.trim() || /\p{Cc}/u.test(text) || !text.isWellFormed()) {
    throw invalidClaim(key);
  }
  return text;
}

export function accountClaims(claims: Record<string, unknown>, config: SsoConfig) {
  const isOidc = config.mode === 'oidc';
  const key = isOidc ? 'sub' : config.claims.subject;
  const subject = accountText(claims, key, isOidc ? 'string' : config.oauth2SubjectType);
  const validSubject = isOidc ? OIDC_SUBJECT.test(subject) : subject.length <= 200;
  if (!validSubject) throw invalidClaim(key);
  const username = accountText(
    claims,
    config.claims.username,
    isOidc ? 'string' : 'either',
  ).toLowerCase();
  if (!USERNAME.test(username)) throw invalidClaim(config.claims.username);
  return { subject, username };
}

/** Compare JSON decimal values without rounding, including exponent and trailing-zero forms. */
function decimalKey(literal: string): string {
  const [, sign, whole, fraction = '', exponent = '0'] =
    /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(literal)!;
  const digits = `${whole}${fraction}`.replace(/^0+/, '');
  if (!digits) return '0';
  let end = digits.length;
  while (digits[end - 1] === '0') end--;
  const power = Number(exponent) - fraction.length + digits.length - end;
  return `${sign}${digits.slice(0, end)}e${power}`;
}

function oauth2Claims(json: string, keys: SsoConfig['claims']): Record<string, unknown> {
  const parsed: unknown = JSON.parse(
    json,
    (key: string, value: unknown, context?: { source?: string }) => {
      if (typeof value !== 'number' || (key !== keys.subject && key !== keys.username))
        return value;
      // The string we store must still denote the exact identifier the provider sent.
      if (!context?.source || Math.abs(value) > Number.MAX_SAFE_INTEGER) return null;
      return decimalKey(context.source) === decimalKey(String(value)) ? value : null;
    },
  );
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  return parsed as Record<string, unknown>;
}

const emailClaim = (value: string | null) => (value && EMAIL.test(value) ? value : null);

/**
 * OpenID Connect (discovery, authorization code + PKCE, nonce, ID token validation) or
 * plain OAuth 2.0 with manually configured endpoints and a user-info endpoint.
 */
export class SsoClient {
  readonly provider: string;
  private configuration: Promise<oidc.Configuration> | null = null;
  private readonly binding: string;
  private readonly cfg: SsoConfig;
  private readonly log: Logger;

  constructor(cfg: SsoConfig, log: Logger) {
    this.cfg = cfg;
    this.log = log;
    this.provider =
      cfg.mode === 'oidc'
        ? `oidc:${cfg.issuer?.href ?? ''}`
        : `oauth2:${cfg.endpoints?.authorization.origin ?? ''}`;
    // Account keys stay stable across client changes. Cookies have a narrower scope:
    // even two OAuth clients on one origin can use different directories.
    this.binding = sha256Hex(
      JSON.stringify([
        cfg.mode,
        cfg.issuer?.href,
        cfg.internalIssuer?.href,
        cfg.endpoints?.authorization.href,
        cfg.endpoints?.token.href,
        cfg.endpoints?.userinfo.href,
        cfg.clientId,
        cfg.callbackUrl,
        cfg.claims.username,
        cfg.claims.subject,
        cfg.mode === 'oauth2' ? cfg.oauth2SubjectType : null,
      ]),
    );
  }

  /** A pending login or session must resolve under the same SSO configuration that issued it. */
  cookieHash(purpose: 'login' | 'session', token: string): string {
    return sha256Hex(`${this.binding}:${purpose}:${token}`);
  }

  get label(): SsoConfig['label'] {
    return this.cfg.label;
  }

  /** Rewrites issuer URLs to the internal address for server-side requests. */
  private readonly fetchImpl: oidc.CustomFetch = (url, options) => {
    const { issuer, internalIssuer } = this.cfg;
    let target = url;
    if (issuer && internalIssuer) {
      const from = issuer.href.replace(/\/$/, '');
      if (url === from || url.startsWith(`${from}/`)) {
        target = internalIssuer.href.replace(/\/$/, '') + url.slice(from.length);
      }
    }
    return fetch(target, options);
  };

  private async load(): Promise<oidc.Configuration> {
    const c = this.cfg;
    const auth = c.clientSecret ? oidc.ClientSecretBasic(c.clientSecret) : oidc.None();
    if (c.mode === 'oidc') {
      if (!c.issuer) throw new Error('SSO issuer missing');
      return oidc.discovery(c.issuer, c.clientId, undefined, auth, {
        execute: c.allowHttp ? [oidc.allowInsecureRequests] : [],
        [oidc.customFetch]: this.fetchImpl,
        timeout: 10,
      });
    }
    if (!c.endpoints) throw new Error('OAuth2 endpoints missing');
    const config = new oidc.Configuration(
      {
        issuer: c.endpoints.authorization.origin,
        authorization_endpoint: c.endpoints.authorization.href,
        token_endpoint: c.endpoints.token.href,
        userinfo_endpoint: c.endpoints.userinfo.href,
      },
      c.clientId,
      undefined,
      auth,
    );
    if (c.allowHttp) oidc.allowInsecureRequests(config);
    config[oidc.customFetch] = this.fetchImpl;
    return config;
  }

  private async config(): Promise<oidc.Configuration> {
    this.configuration ??= this.load().catch((err: unknown) => {
      this.configuration = null;
      throw err;
    });
    return this.configuration;
  }

  newChecks(): SsoChecks {
    return {
      state: oidc.randomState(),
      nonce: oidc.randomNonce(),
      codeVerifier: oidc.randomPKCECodeVerifier(),
    };
  }

  async authorizationUrl(checks: SsoChecks): Promise<URL> {
    let config: oidc.Configuration;
    try {
      config = await this.config();
    } catch (err) {
      this.log.error({ err }, 'SSO discovery failed');
      throw new AppError('UPSTREAM_FAILED', { cause: err });
    }
    const params: Record<string, string> = {
      redirect_uri: this.cfg.callbackUrl,
      scope: this.cfg.scopes,
      state: checks.state,
      code_challenge: await oidc.calculatePKCECodeChallenge(checks.codeVerifier),
      code_challenge_method: 'S256',
    };
    if (this.cfg.mode === 'oidc') params.nonce = checks.nonce;
    return oidc.buildAuthorizationUrl(config, params);
  }

  /** Exchanges the code at `callbackUrl` and maps the identity claims. */
  async complete(callbackUrl: URL, checks: SsoChecks): Promise<SsoProfile> {
    const config = await this.config();
    const isOidc = this.cfg.mode === 'oidc';
    const tokens = await oidc.authorizationCodeGrant(config, callbackUrl, {
      pkceCodeVerifier: checks.codeVerifier,
      expectedState: checks.state,
      ...(isOidc ? { expectedNonce: checks.nonce } : {}),
      idTokenExpected: isOidc,
    });
    let claims: Record<string, unknown>;
    if (isOidc) {
      const idClaims = tokens.claims();
      if (!idClaims) throw new Error('ID token missing');
      claims = { ...idClaims };
      if (config.serverMetadata().userinfo_endpoint) {
        try {
          const info = await oidc.fetchUserInfo(config, tokens.access_token, idClaims.sub);
          claims = { ...info, ...idClaims };
        } catch (err) {
          this.log.warn({ err }, 'SSO userinfo request failed; using ID token claims only');
        }
      }
    } else {
      const res = await oidc.fetchProtectedResource(
        config,
        tokens.access_token,
        this.cfg.endpoints?.userinfo ?? new URL('about:blank'),
        'GET',
      );
      if (!res.ok) throw new Error(`userinfo responded ${res.status}`);
      claims = oauth2Claims(await res.text(), this.cfg.claims);
    }
    return {
      provider: this.provider,
      ...accountClaims(claims, this.cfg),
      name: displayClaim(claims, this.cfg.claims.name),
      email: emailClaim(displayClaim(claims, this.cfg.claims.email)),
      departmentCode: displayClaim(claims, this.cfg.claims.department),
      idToken: tokens.id_token ?? null,
    };
  }

  /** Identity-provider logout URL (RP-initiated logout), if supported. */
  async endSessionUrl(idToken: string | null, postLogoutRedirect: string): Promise<string | null> {
    if (!this.cfg.endSession || this.cfg.mode !== 'oidc') return null;
    try {
      const config = await this.config();
      if (!config.serverMetadata().end_session_endpoint) return null;
      const params: Record<string, string> = { post_logout_redirect_uri: postLogoutRedirect };
      if (idToken) params.id_token_hint = idToken;
      else params.client_id = this.cfg.clientId;
      return oidc.buildEndSessionUrl(config, params).href;
    } catch (err) {
      this.log.warn({ err }, 'SSO end-session URL unavailable');
      return null;
    }
  }
}
