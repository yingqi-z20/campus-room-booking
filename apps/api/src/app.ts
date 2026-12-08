import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import Fastify, { LogController, type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from 'fastify-type-provider-zod';
import type { AppContext } from './context.ts';
import { registerErrorHandling } from './http/errors.ts';
import { registerHealth } from './http/health.ts';
import { describeOperations, MAX_UPLOAD_FIELDS } from './http/openapi.ts';
import { cookieNames, registerSecurity } from './http/security.ts';
import { registerSpa } from './http/spa.ts';
import { AppError } from './lib/errors.ts';
import { uuidv7 } from './lib/ids.ts';
import { assistantRoutes } from './modules/assistant/routes.ts';
import { attendanceRoutes } from './modules/attendance/routes.ts';
import { auditRoutes } from './modules/audit/routes.ts';
import { authRoutes } from './modules/auth/routes.ts';
import { bookingRoutes } from './modules/bookings/routes.ts';
import { catalogRoutes } from './modules/catalog/routes.ts';
import { importRoutes } from './modules/imports/routes.ts';
import { notificationRoutes } from './modules/notifications/routes.ts';
import { reviewRoutes } from './modules/reviews/routes.ts';
import { roomRoutes } from './modules/rooms/routes.ts';
import { scheduleRoutes } from './modules/schedule/routes.ts';
import { settingsRoutes } from './modules/settings/routes.ts';
import { statsRoutes } from './modules/stats/routes.ts';
import { systemRoutes } from './modules/system/routes.ts';
import { userRoutes } from './modules/users/routes.ts';

const REQUEST_ID = /^[A-Za-z0-9._:-]{8,80}$/;

/** Builds the HTTP application: API under `<base>/api/v1`, web client under `<base>/`. */
export async function buildApp(ctx: AppContext): Promise<FastifyInstance> {
  const { config } = ctx;
  const proxies = config.http.trustProxy;
  // Typed as the base logger so the instance keeps Fastify's default generics.
  const loggerInstance: FastifyBaseLogger = ctx.log;
  const app = Fastify({
    loggerInstance,
    // One line per request comes from the onResponse hook below.
    logController: new LogController({ disableRequestLogging: true }),
    // A hop count trusts that many proxies in front of the server.
    trustProxy:
      typeof proxies === 'number' ? (_addr: string, hop: number) => hop < proxies : proxies,
    bodyLimit: 1024 * 1024,
    requestIdHeader: false,
    genReqId: (req) => {
      const header = req.headers['x-request-id'];
      return typeof header === 'string' && REQUEST_ID.test(header) ? header : uuidv7();
    },
    return503OnClosing: true,
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  registerErrorHandling(app, config.uploads.maxBytes);

  const apiPrefix = `${config.basePath}/api/`;
  const apiV1 = `${apiPrefix}v1`;
  app.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? 'unmatched';
    const status = reply.statusCode;
    const seconds = reply.elapsedTime / 1000;
    ctx.metrics.httpDuration.observe(
      { method: req.method, route, status: String(status) },
      seconds,
    );
    const path = req.url.split('?', 1)[0] ?? '';
    const fields = {
      method: req.method,
      path,
      status,
      ms: Math.round(reply.elapsedTime),
      user: req.auth?.user.id,
    };
    if (status >= 500) req.log.error(fields, 'request failed');
    else if (path.startsWith(apiPrefix)) req.log.info(fields, 'request');
    else req.log.debug(fields, 'request');
  });

  await app.register(cookie);
  await app.register(multipart, {
    limits: {
      fileSize: config.uploads.maxBytes,
      files: 1,
      fields: MAX_UPLOAD_FIELDS,
      parts: 1 + MAX_UPLOAD_FIELDS,
      headerPairs: 100,
    },
  });
  await registerSecurity(app, ctx);
  await app.register(rateLimit, {
    // Per-route limits (sign-in) always apply; the global limit can be switched off.
    global: config.http.rateLimitPerMinute > 0,
    max: config.http.rateLimitPerMinute || 1000,
    timeWindow: 60_000,
    keyGenerator: (req) => (req.auth ? `user:${req.auth.user.id}` : `ip:${req.ip}`),
    errorResponseBuilder: () => new AppError('RATE_LIMITED'),
  });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Campus Resource Booking API', version: '1.0.0' },
      servers: [{ url: config.origin }],
      security: [{ session: [] }],
      components: {
        securitySchemes: {
          session: { type: 'apiKey', in: 'cookie', name: cookieNames(ctx).session },
          metricsToken: { type: 'http', scheme: 'bearer' },
        },
      },
    },
    transform(input) {
      const result = jsonSchemaTransform(input);
      // Health checks, metrics and static pages live outside the session-authenticated API.
      if (result.url.startsWith(apiPrefix)) return result;
      return { ...result, schema: { security: [], ...result.schema } };
    },
    transformObject: (document) => describeOperations(document, `${apiV1}/auth/session`),
  });

  registerHealth(app, ctx);

  await app.register(
    async (api) => {
      const r = api.withTypeProvider<ZodTypeProvider>();
      await r.register(authRoutes(ctx));
      await r.register(catalogRoutes(ctx));
      await r.register(roomRoutes(ctx));
      await r.register(scheduleRoutes(ctx));
      await r.register(bookingRoutes(ctx));
      await r.register(attendanceRoutes(ctx));
      await r.register(reviewRoutes(ctx));
      await r.register(notificationRoutes(ctx));
      await r.register(statsRoutes(ctx));
      await r.register(settingsRoutes(ctx));
      await r.register(userRoutes(ctx));
      await r.register(importRoutes(ctx));
      await r.register(auditRoutes(ctx));
      await r.register(assistantRoutes(ctx));
      await r.register(systemRoutes(ctx));
      r.get('/openapi.json', { schema: { hide: true } }, () => app.swagger());
    },
    { prefix: apiV1 },
  );

  await registerSpa(app, ctx);
  return app;
}
