import helmet from '@fastify/helmet';
import { resolveLocale } from '@rooms/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.ts';
import { AppError } from '../lib/errors.ts';
import { safeEqual } from '../lib/ids.ts';
import { resolveSession } from '../modules/auth/sessions.ts';
import { BookingAdmission, runDirect } from '../modules/bookings/admission.ts';

export const CSRF_METHODS = ['post', 'put', 'patch', 'delete'] as const;
const UNSAFE = new Set(CSRF_METHODS.map((method) => method.toUpperCase()));

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Skip the X-CSRF-Token check (the Origin check still applies). Only for sign-in. */
    csrfExempt?: boolean;
  }
}

const isHttps = (ctx: AppContext) => ctx.config.baseUrl.startsWith('https:');

/** `__Secure-` names make browsers refuse the cookie unless it is set over HTTPS. */
export function cookieNames(ctx: AppContext): { session: string; sso: string } {
  return isHttps(ctx)
    ? { session: '__Secure-rooms_session', sso: '__Secure-rooms_sso' }
    : { session: 'rooms_session', sso: 'rooms_sso' };
}

function cookieOptions(ctx: AppContext, path: string, maxAgeSeconds?: number) {
  return {
    httpOnly: true,
    secure: isHttps(ctx),
    sameSite: 'lax' as const,
    path,
    ...(maxAgeSeconds === undefined ? {} : { maxAge: maxAgeSeconds }),
  };
}

export function setSessionCookie(ctx: AppContext, reply: FastifyReply, token: string): void {
  const maxAge = Math.floor(ctx.config.auth.sessionAbsoluteMs / 1000);
  reply.setCookie(
    cookieNames(ctx).session,
    token,
    cookieOptions(ctx, `${ctx.config.basePath}/`, maxAge),
  );
}

export function clearSessionCookie(ctx: AppContext, reply: FastifyReply): void {
  reply.clearCookie(cookieNames(ctx).session, cookieOptions(ctx, `${ctx.config.basePath}/`));
}

/** Short-lived cookie binding an SSO sign-in to the browser that started it. */
export function ssoCookieOptions(ctx: AppContext, maxAgeSeconds?: number) {
  return cookieOptions(ctx, `${ctx.config.basePath}/api/v1/auth/sso/`, maxAgeSeconds);
}

function checkCsrf(ctx: AppContext, req: FastifyRequest): void {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    if (origin !== ctx.config.origin) throw new AppError('CSRF_FAILED');
  } else {
    // Browsers always send Origin on cross-site POSTs; Sec-Fetch-Site covers the rest.
    const site = req.headers['sec-fetch-site'];
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      throw new AppError('CSRF_FAILED');
    }
  }
  if (!req.auth || req.routeOptions.config.csrfExempt) return;
  const header = req.headers['x-csrf-token'];
  if (typeof header !== 'string' || !safeEqual(header, req.auth.session.csrfToken)) {
    throw new AppError('CSRF_FAILED');
  }
}

/**
 * Security headers, session resolution and CSRF protection. Must run before any route is
 * registered; the hooks apply to every route (API, static files and the SPA fallback).
 */
export async function registerSecurity(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const https = isHttps(ctx);
  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:', 'blob:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'"],
        objectSrc: ["'none'"],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        ...(https ? { upgradeInsecureRequests: [] } : {}),
      },
    },
    crossOriginEmbedderPolicy: false,
    referrerPolicy: { policy: 'same-origin' },
    strictTransportSecurity: https ? { maxAge: 31_536_000 } : false,
  });

  app.decorateRequest('auth', null);
  app.decorateRequest('locale', ctx.config.defaultLocale);
  app.decorateRequest('runBooking', runDirect);
  const admission = new BookingAdmission(ctx.config, ctx.metrics);

  const names = cookieNames(ctx);
  const apiPrefix = `${ctx.config.basePath}/api/`;

  app.addHook('onRequest', async (req, reply) => {
    req.locale = resolveLocale(req.headers['accept-language'], ctx.config.defaultLocale);
    if (ctx.config.siteNoindex) reply.header('x-robots-tag', 'noindex, nofollow');
    if (!req.url.startsWith(apiPrefix)) return;
    reply.header('cache-control', 'no-store');
    const endpoint = req.routeOptions.config.booking;
    if (endpoint) {
      req.runBooking = admission.enter(endpoint, reply.raw);
      admission.watchBody(endpoint, reply);
    }
    const token = req.cookies[names.session];
    if (token) {
      const auth = await req.runBooking('session', (check) => {
        const db = endpoint ? ctx.db.withCheckoutCheck(check) : ctx.db;
        return resolveSession(db, token, ctx.config.auth.sessionIdleMs, ctx.sso);
      });
      // The body deadline can send a response while the session query is running.
      if (reply.sent) return;
      req.auth = auth;
      if (req.auth) req.locale = req.auth.user.locale;
    }
    if (UNSAFE.has(req.method)) checkCsrf(ctx, req);
  });
}
