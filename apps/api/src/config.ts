import { isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

export const LOCALES = ['zh-CN', 'en'] as const;
export type Locale = (typeof LOCALES)[number];

const flag = z.stringbool();
const list = z.string().transform((s) =>
  s
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x.length > 0),
);
const httpUrl = z.url({ protocol: /^https?$/ });

function isTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const EnvSchema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    APP_BASE_URL: httpUrl,
    HOST: z.string().default('127.0.0.1'),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    TRUST_PROXY: z.string().default('loopback'),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).max(100_000).default(600),

    DATABASE_URL: z.string().min(1),
    DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(200).default(10),
    BOOKING_MAX_IN_FLIGHT: z.coerce.number().int().min(1).max(20_000).default(5000),
    BOOKING_PREVIEW_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(6),
    BOOKING_SUBMIT_CONCURRENCY: z.coerce.number().int().min(1).max(200).default(6),
    BOOKING_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1).max(120_000).default(3000),
    BOOKING_MANUAL_QUEUE_TIMEOUT_MS: z.coerce.number().int().min(1).max(120_000).default(30_000),

    CAMPUS_TZ: z.string().default('Asia/Shanghai').refine(isTimeZone, 'unknown IANA time zone'),
    DEFAULT_LOCALE: z.enum(LOCALES).default('zh-CN'),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),

    AUTH_LOCAL_ENABLED: flag.default(true),
    AUTH_SSO_MODE: z.enum(['off', 'oidc', 'oauth2']).default('off'),
    SSO_ISSUER_URL: httpUrl.optional(),
    SSO_INTERNAL_ISSUER_URL: httpUrl.optional(),
    SSO_CLIENT_ID: z.string().optional(),
    SSO_CLIENT_SECRET: z.string().optional(),
    SSO_SCOPES: z.string().optional(),
    SSO_AUTHORIZATION_ENDPOINT: httpUrl.optional(),
    SSO_TOKEN_ENDPOINT: httpUrl.optional(),
    SSO_USERINFO_ENDPOINT: httpUrl.optional(),
    SSO_CLAIM_SUBJECT: z.string().default('id'),
    SSO_OAUTH2_SUBJECT_TYPE: z.enum(['string', 'number']).default('number'),
    SSO_CLAIM_USERNAME: z.string().optional(),
    SSO_CLAIM_NAME: z.string().default('name'),
    SSO_CLAIM_EMAIL: z.string().default('email'),
    SSO_CLAIM_DEPARTMENT: z.string().optional(),
    SSO_LABEL_ZH: z.string().default('统一身份认证'),
    SSO_LABEL_EN: z.string().default('University SSO'),
    SSO_ALLOW_HTTP: flag.default(false),
    SSO_END_SESSION: flag.default(true),
    BOOTSTRAP_ADMIN_USERNAMES: list.default([]),
    SESSION_IDLE_MINUTES: z.coerce.number().int().min(5).max(43_200).default(720),
    SESSION_ABSOLUTE_HOURS: z.coerce.number().int().min(1).max(2_160).default(168),

    MAIL_ENABLED: flag.default(false),
    SMTP_HOST: z.string().optional(),
    // The name the mail server's certificate is checked against, when SMTP_HOST is an address.
    SMTP_TLS_SERVERNAME: z
      .string()
      .regex(/^(?=.*[a-z])[a-z0-9-]+(\.[a-z0-9-]+)*$/i, 'a host name, not an address')
      .optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(465),
    SMTP_SECURE: flag.default(true),
    SMTP_REQUIRE_TLS: flag.default(true),
    SMTP_USER: z.string().optional(),
    SMTP_PASS: z.string().optional(),
    SMTP_FROM: z.string().optional(),
    MAIL_RECIPIENT_DOMAINS: list.default([]),

    UPLOAD_DIR: z.string().default('./data/uploads'),
    UPLOAD_MAX_MB: z.coerce.number().positive().max(50).default(10),
    WEB_DIST_DIR: z.string().optional(),
    METRICS_TOKEN: z.string().min(16).optional(),
    SITE_NOINDEX: flag.default(false),

    LLM_BASE_URL: httpUrl.optional(),
    LLM_API_KEY: z.string().optional(),
    LLM_MODEL: z.string().optional(),
  })
  .superRefine((env, ctx) => {
    if (env.BOOKING_MANUAL_QUEUE_TIMEOUT_MS <= env.BOOKING_QUEUE_TIMEOUT_MS) {
      ctx.addIssue({
        code: 'custom',
        path: ['BOOKING_MANUAL_QUEUE_TIMEOUT_MS'],
        message: 'must exceed BOOKING_QUEUE_TIMEOUT_MS',
      });
    }
    const need = (key: keyof typeof env, why: string) => {
      if (env[key] === undefined) ctx.addIssue({ code: 'custom', path: [key], message: why });
    };
    // Zod can run this check even when httpUrl has already reported a malformed URL.
    const base = URL.parse(env.APP_BASE_URL);
    if (base?.search || base?.hash) {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_BASE_URL'],
        message: 'must not contain a query string or fragment',
      });
    }
    if (base && env.NODE_ENV === 'production' && base.protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        path: ['APP_BASE_URL'],
        message: 'must use https in production',
      });
    }
    if (env.AUTH_SSO_MODE === 'oidc') {
      need('SSO_ISSUER_URL', 'required when AUTH_SSO_MODE=oidc');
      need('SSO_CLIENT_ID', 'required when AUTH_SSO_MODE=oidc');
      if (env.SSO_SCOPES && !env.SSO_SCOPES.split(' ').includes('openid')) {
        ctx.addIssue({
          code: 'custom',
          path: ['SSO_SCOPES'],
          message: 'must include the openid scope when AUTH_SSO_MODE=oidc',
        });
      }
    }
    if (env.AUTH_SSO_MODE === 'oauth2') {
      need('SSO_CLIENT_ID', 'required when AUTH_SSO_MODE=oauth2');
      need('SSO_AUTHORIZATION_ENDPOINT', 'required when AUTH_SSO_MODE=oauth2');
      need('SSO_TOKEN_ENDPOINT', 'required when AUTH_SSO_MODE=oauth2');
      need('SSO_USERINFO_ENDPOINT', 'required when AUTH_SSO_MODE=oauth2');
    }
    if (env.SSO_ALLOW_HTTP && env.NODE_ENV === 'production') {
      // Tokens and the identity provider's answers would travel unencrypted.
      ctx.addIssue({
        code: 'custom',
        path: ['SSO_ALLOW_HTTP'],
        message: 'only for development; not allowed when NODE_ENV=production',
      });
    }
    if (!env.AUTH_LOCAL_ENABLED && env.AUTH_SSO_MODE === 'off') {
      ctx.addIssue({
        code: 'custom',
        path: ['AUTH_SSO_MODE'],
        message: 'at least one login method must be enabled',
      });
    }
    if (env.MAIL_ENABLED) {
      need('SMTP_HOST', 'required when MAIL_ENABLED=true');
      need('SMTP_FROM', 'required when MAIL_ENABLED=true');
    }
    const llm = [env.LLM_BASE_URL, env.LLM_API_KEY, env.LLM_MODEL].filter((v) => v !== undefined);
    if (llm.length > 0 && llm.length < 3) {
      ctx.addIssue({
        code: 'custom',
        path: ['LLM_BASE_URL'],
        message: 'LLM_BASE_URL, LLM_API_KEY and LLM_MODEL must be set together',
      });
    }
  });

export interface SsoConfig {
  mode: 'oidc' | 'oauth2';
  oauth2SubjectType: 'string' | 'number';
  issuer: URL | null;
  /** Server-side fetches to the issuer are rewritten to this origin (e.g. a container network name). */
  internalIssuer: URL | null;
  clientId: string;
  clientSecret: string | null;
  scopes: string;
  endpoints: { authorization: URL; token: URL; userinfo: URL } | null;
  claims: {
    /** Subject claim in OAuth2 mode (OIDC always uses `sub`). */
    subject: string;
    username: string;
    name: string;
    email: string;
    department: string | null;
  };
  label: Record<Locale, string>;
  allowHttp: boolean;
  endSession: boolean;
  callbackUrl: string;
}

export interface AppConfig {
  env: 'development' | 'test' | 'production';
  /** Public URL without trailing slash, e.g. https://example.edu/rooms */
  baseUrl: string;
  /** Path prefix without trailing slash: '' or '/rooms' */
  basePath: string;
  origin: string;
  http: {
    host: string;
    port: number;
    trustProxy: boolean | number | string[];
    /** Requests per minute per user (or address when anonymous); 0 disables. */
    rateLimitPerMinute: number;
  };
  db: { url: string; poolMax: number };
  booking: {
    maxInFlight: number;
    previewConcurrency: number;
    submitConcurrency: number;
    queueTimeoutMs: number;
    manualQueueTimeoutMs: number;
  };
  campusTz: string;
  defaultLocale: Locale;
  logLevel: string;
  auth: {
    localEnabled: boolean;
    sso: SsoConfig | null;
    bootstrapAdmins: string[];
    sessionIdleMs: number;
    sessionAbsoluteMs: number;
  };
  mail: {
    enabled: boolean;
    from: string | null;
    recipientDomains: string[];
    smtp: {
      host: string;
      /** SMTP_TLS_SERVERNAME: checked against the certificate instead of `host`. */
      tlsServername: string | null;
      port: number;
      secure: boolean;
      requireTls: boolean;
      user: string | null;
      pass: string | null;
    } | null;
  };
  uploads: { dir: string; maxBytes: number };
  webDistDir: string;
  metricsToken: string | null;
  siteNoindex: boolean;
  assistant: { baseUrl: string; apiKey: string; model: string } | null;
}

export class ConfigError extends Error {
  override name = 'ConfigError';
}

function parseTrustProxy(raw: string): boolean | number | string[] {
  const v = raw.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false' || v === '') return false;
  if (/^\d+$/.test(v)) return Number(v);
  return v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

export function loadConfig(source: NodeJS.ProcessEnv = process.env): AppConfig {
  // Treat empty values as unset so that `KEY=` lines in .env files fall back to defaults.
  const cleaned = Object.fromEntries(
    Object.entries(source).filter(
      (e): e is [string, string] => typeof e[1] === 'string' && e[1].trim() !== '',
    ),
  );
  const parsed = EnvSchema.safeParse(cleaned);
  if (!parsed.success) {
    throw new ConfigError(`Invalid configuration:\n${z.prettifyError(parsed.error)}`);
  }
  const env = parsed.data;
  const url = new URL(env.APP_BASE_URL);
  const basePath = url.pathname.replace(/\/+$/, '');
  const baseUrl = `${url.origin}${basePath}`;

  let sso: SsoConfig | null = null;
  if (env.AUTH_SSO_MODE !== 'off') {
    const isOAuth2 = env.AUTH_SSO_MODE === 'oauth2';
    sso = {
      mode: env.AUTH_SSO_MODE,
      oauth2SubjectType: env.SSO_OAUTH2_SUBJECT_TYPE,
      issuer: env.SSO_ISSUER_URL ? new URL(env.SSO_ISSUER_URL) : null,
      internalIssuer: env.SSO_INTERNAL_ISSUER_URL ? new URL(env.SSO_INTERNAL_ISSUER_URL) : null,
      clientId: env.SSO_CLIENT_ID ?? '',
      clientSecret: env.SSO_CLIENT_SECRET ?? null,
      scopes: env.SSO_SCOPES ?? (isOAuth2 ? 'read_user' : 'openid profile email'),
      endpoints: isOAuth2
        ? {
            authorization: new URL(env.SSO_AUTHORIZATION_ENDPOINT ?? ''),
            token: new URL(env.SSO_TOKEN_ENDPOINT ?? ''),
            userinfo: new URL(env.SSO_USERINFO_ENDPOINT ?? ''),
          }
        : null,
      claims: {
        subject: isOAuth2 ? env.SSO_CLAIM_SUBJECT : 'sub',
        username: env.SSO_CLAIM_USERNAME ?? (isOAuth2 ? 'username' : 'preferred_username'),
        name: env.SSO_CLAIM_NAME,
        email: env.SSO_CLAIM_EMAIL,
        department: env.SSO_CLAIM_DEPARTMENT ?? null,
      },
      label: { 'zh-CN': env.SSO_LABEL_ZH, en: env.SSO_LABEL_EN },
      allowHttp: env.SSO_ALLOW_HTTP,
      endSession: env.SSO_END_SESSION,
      callbackUrl: `${baseUrl}/api/v1/auth/sso/callback`,
    };
  }

  const resolvePath = (p: string) => (isAbsolute(p) ? p : resolve(process.cwd(), p));

  return {
    env: env.NODE_ENV,
    baseUrl,
    basePath,
    origin: url.origin,
    http: {
      host: env.HOST,
      port: env.PORT,
      trustProxy: parseTrustProxy(env.TRUST_PROXY),
      rateLimitPerMinute: env.RATE_LIMIT_PER_MINUTE,
    },
    db: { url: env.DATABASE_URL, poolMax: env.DATABASE_POOL_MAX },
    booking: {
      maxInFlight: env.BOOKING_MAX_IN_FLIGHT,
      previewConcurrency: env.BOOKING_PREVIEW_CONCURRENCY,
      submitConcurrency: env.BOOKING_SUBMIT_CONCURRENCY,
      queueTimeoutMs: env.BOOKING_QUEUE_TIMEOUT_MS,
      manualQueueTimeoutMs: env.BOOKING_MANUAL_QUEUE_TIMEOUT_MS,
    },
    campusTz: env.CAMPUS_TZ,
    defaultLocale: env.DEFAULT_LOCALE,
    logLevel: env.LOG_LEVEL,
    auth: {
      localEnabled: env.AUTH_LOCAL_ENABLED,
      sso,
      bootstrapAdmins: env.BOOTSTRAP_ADMIN_USERNAMES.map((u) => u.toLowerCase()),
      sessionIdleMs: env.SESSION_IDLE_MINUTES * 60_000,
      sessionAbsoluteMs: env.SESSION_ABSOLUTE_HOURS * 3_600_000,
    },
    mail: {
      enabled: env.MAIL_ENABLED,
      from: env.SMTP_FROM ?? null,
      recipientDomains: env.MAIL_RECIPIENT_DOMAINS.map((d) => d.toLowerCase().replace(/^@/, '')),
      smtp: env.SMTP_HOST
        ? {
            host: env.SMTP_HOST,
            tlsServername: env.SMTP_TLS_SERVERNAME ?? null,
            port: env.SMTP_PORT,
            secure: env.SMTP_SECURE,
            requireTls: env.SMTP_REQUIRE_TLS,
            user: env.SMTP_USER ?? null,
            pass: env.SMTP_PASS ?? null,
          }
        : null,
    },
    uploads: {
      dir: resolvePath(env.UPLOAD_DIR),
      maxBytes: Math.round(env.UPLOAD_MAX_MB * 1024 * 1024),
    },
    webDistDir: env.WEB_DIST_DIR
      ? resolvePath(env.WEB_DIST_DIR)
      : fileURLToPath(new URL('../../web/dist', import.meta.url)),
    metricsToken: env.METRICS_TOKEN ?? null,
    siteNoindex: env.SITE_NOINDEX,
    assistant:
      env.LLM_BASE_URL && env.LLM_API_KEY && env.LLM_MODEL
        ? { baseUrl: env.LLM_BASE_URL, apiKey: env.LLM_API_KEY, model: env.LLM_MODEL }
        : null,
  };
}

/** A log-safe summary of the configuration (no secrets). */
export function describeConfig(c: AppConfig): Record<string, unknown> {
  return {
    env: c.env,
    baseUrl: c.baseUrl,
    campusTz: c.campusTz,
    localLogin: c.auth.localEnabled,
    sso: c.auth.sso ? { mode: c.auth.sso.mode, issuer: c.auth.sso.issuer?.href ?? null } : 'off',
    mail: c.mail.enabled ? { host: c.mail.smtp?.host, domains: c.mail.recipientDomains } : 'off',
    assistant: c.assistant ? { model: c.assistant.model } : 'off',
  };
}
