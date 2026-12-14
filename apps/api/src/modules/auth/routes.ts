import {
  ChangePasswordRequest,
  LoginRequest,
  LogoutResponse,
  Ok,
  SessionResponse,
  SessionUser,
  UpdateMeRequest,
} from '@rooms/shared/contracts';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql } from '../../db/client.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import {
  clearSessionCookie,
  cookieNames,
  setSessionCookie,
  ssoCookieOptions,
} from '../../http/security.ts';
import { AppError, isAppError } from '../../lib/errors.ts';
import { randomToken } from '../../lib/ids.ts';
import {
  buildSessionResponse,
  changePassword,
  localLogin,
  ssoLogin,
  updateMe,
  type ClientMeta,
} from './service.ts';
import { destroySession } from './sessions.ts';
import type { SsoProfile } from './sso.ts';

const SSO_REQUEST_TTL_SECONDS = 600;

export function clientMeta(req: FastifyRequest): ClientMeta {
  return {
    ip: req.ip,
    userAgent: req.headers['user-agent'],
    requestId: req.id,
    locale: req.locale,
  };
}

/**
 * Where to go after signing in: a path inside the app (never the API, never another site).
 * Anything else falls back to the home page.
 */
export function safeReturnTo(basePath: string, value: string | undefined): string {
  const home = `${basePath}/`;
  if (!value || value.length > 1000 || !value.startsWith('/') || value.startsWith('//')) {
    return home;
  }
  if (/[\\\p{Cc}]/u.test(value)) return home;
  let url: URL;
  try {
    url = new URL(value, 'http://app.invalid');
  } catch {
    return home;
  }
  if (url.origin !== 'http://app.invalid' || !url.pathname.startsWith(home)) return home;
  if (url.pathname.startsWith(`${basePath}/api/`)) return home;
  return `${url.pathname}${url.search}${url.hash}`;
}

interface PendingSso {
  nonce: string;
  code_verifier: string;
  return_to: string;
  expired: boolean;
}

export function authRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  const { basePath } = ctx.config;
  const names = cookieNames(ctx);

  /** SSO endpoints are browser navigations: failures go back to the sign-in page. */
  const ssoFailure = (req: FastifyRequest, reply: FastifyReply, err: unknown) => {
    const code = isAppError(err) ? err.code : 'SSO_FAILED';
    if (code === 'SSO_FAILED' || code === 'UPSTREAM_FAILED') {
      req.log.warn({ code, err: isAppError(err) ? (err.cause ?? err) : err }, 'SSO sign-in failed');
    } else {
      req.log.info({ code }, 'SSO sign-in rejected');
    }
    // Message parameters travel in the query string so the sign-in page can render them.
    const query = new URLSearchParams({ error: code });
    if (isAppError(err) && err.params) {
      for (const [key, value] of Object.entries(err.params)) query.set(key, String(value));
    }
    return reply.redirect(`${basePath}/login?${query.toString()}`);
  };

  return async (app) => {
    app.get(
      '/auth/session',
      { schema: { security: [{ session: [] }, {}], response: { 200: SessionResponse } } },
      async (req, reply) => {
        if (!req.auth && req.cookies[names.session]) clearSessionCookie(ctx, reply);
        const session = req.auth
          ? { userId: req.auth.user.id, csrfToken: req.auth.session.csrfToken }
          : null;
        return buildSessionResponse(ctx, session, req.locale);
      },
    );

    app.post(
      '/auth/login',
      {
        schema: { security: [], body: LoginRequest, response: { 200: SessionResponse } },
        config: { csrfExempt: true, rateLimit: { max: 20, timeWindow: 60_000 } },
      },
      async (req, reply) => {
        const { userId, session } = await localLogin(ctx, req.body, clientMeta(req));
        if (req.auth) await destroySession(ctx.db, req.auth.session.id);
        setSessionCookie(ctx, reply, session.token);
        return buildSessionResponse(ctx, { userId, csrfToken: session.csrfToken }, req.locale);
      },
    );

    app.post(
      '/auth/logout',
      { schema: { security: [{ session: [] }, {}], response: { 200: LogoutResponse } } },
      async (req, reply) => {
        clearSessionCookie(ctx, reply);
        const auth = req.auth;
        if (!auth) return { ok: true as const, redirect: null };
        await destroySession(ctx.db, auth.session.id);
        const redirect =
          auth.session.method === 'sso' && ctx.sso
            ? await ctx.sso.endSessionUrl(auth.session.idToken, `${ctx.config.baseUrl}/`)
            : null;
        return { ok: true as const, redirect };
      },
    );

    app.get(
      '/auth/sso/start',
      {
        schema: {
          security: [],
          querystring: z.object({ returnTo: z.string().max(2000).optional() }),
        },
        config: { rateLimit: { max: 30, timeWindow: 60_000 } },
      },
      async (req, reply) => {
        const sso = ctx.sso;
        if (!sso) throw new AppError('SSO_DISABLED');
        try {
          const checks = sso.newChecks();
          const url = await sso.authorizationUrl(checks);
          const binding = randomToken(24);
          await ctx.db.query(sql`
            insert into auth_requests (id, binding_hash, nonce, code_verifier, return_to, expires_at)
            values (${checks.state}, ${sso.cookieHash('login', binding)}, ${checks.nonce}, ${checks.codeVerifier},
                    ${safeReturnTo(basePath, req.query.returnTo)},
                    app_now() + make_interval(secs => ${SSO_REQUEST_TTL_SECONDS}))`);
          reply.setCookie(names.sso, binding, ssoCookieOptions(ctx, SSO_REQUEST_TTL_SECONDS));
          return await reply.redirect(url.href);
        } catch (err) {
          return ssoFailure(req, reply, err);
        }
      },
    );

    app.get(
      '/auth/sso/callback',
      {
        schema: {
          security: [],
          querystring: z.looseObject({ state: z.string().max(512).optional() }),
        },
      },
      async (req, reply) => {
        const sso = ctx.sso;
        const ssoConfig = ctx.config.auth.sso;
        if (!sso || !ssoConfig) throw new AppError('SSO_DISABLED');
        const binding = req.cookies[names.sso];
        reply.clearCookie(names.sso, ssoCookieOptions(ctx));
        try {
          const state = req.query.state;
          if (!state || !binding) throw new AppError('SSO_STATE_INVALID');
          // Only the browser that started the sign-in can use it, and only once: a leaked
          // callback URL neither works elsewhere nor cancels the rightful sign-in.
          const pending = await ctx.db.one<PendingSso>(sql`
            delete from auth_requests
            where id = ${state} and binding_hash = ${sso.cookieHash('login', binding)}
            returning nonce, code_verifier, return_to, expires_at <= app_now() as expired`);
          if (!pending || pending.expired) throw new AppError('SSO_STATE_INVALID');
          // Validate against the public callback URL, not whatever host the proxy used.
          const callback = new URL(ssoConfig.callbackUrl);
          const q = req.url.indexOf('?');
          callback.search = q >= 0 ? req.url.slice(q) : '';
          let profile: SsoProfile;
          try {
            profile = await sso.complete(callback, {
              state,
              nonce: pending.nonce,
              codeVerifier: pending.code_verifier,
            });
          } catch (err) {
            throw isAppError(err) ? err : new AppError('SSO_FAILED', { cause: err });
          }
          const { session } = await ssoLogin(ctx, profile, clientMeta(req));
          if (req.auth) await destroySession(ctx.db, req.auth.session.id);
          setSessionCookie(ctx, reply, session.token);
          return await reply.redirect(pending.return_to);
        } catch (err) {
          return ssoFailure(req, reply, err);
        }
      },
    );

    app.patch(
      '/me',
      { schema: { body: UpdateMeRequest, response: { 200: SessionUser } } },
      async (req) => updateMe(ctx, actorOf(req), req.body),
    );

    app.post(
      '/me/password',
      { schema: { body: ChangePasswordRequest, response: { 200: Ok } } },
      async (req) => {
        await changePassword(ctx, requireAuth(req), req.body, clientMeta(req));
        return { ok: true as const };
      },
    );
  };
}
