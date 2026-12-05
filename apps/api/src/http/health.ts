import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.ts';
import { sql } from '../db/client.ts';
import { AppError } from '../lib/errors.ts';
import { safeEqual } from '../lib/ids.ts';

/**
 * Liveness, readiness and Prometheus metrics at the server root (outside the public base
 * path, so a reverse proxy that only forwards `/rooms/` keeps metrics internal). Liveness
 * and readiness are also served under the base path for external uptime checks.
 */
export function registerHealth(app: FastifyInstance, ctx: AppContext): void {
  const quiet = { logLevel: 'warn' as const, config: { rateLimit: false as const } };

  const prefixes = ctx.config.basePath ? ['', ctx.config.basePath] : [''];
  for (const prefix of prefixes) {
    app.get(`${prefix}/healthz`, quiet, async () => ({ ok: true }));

    app.get(`${prefix}/readyz`, quiet, async (req, reply) => {
      try {
        await ctx.db.query(sql`select 1`);
        return { ok: true };
      } catch (err) {
        req.log.warn({ err }, 'readiness check failed');
        return reply.code(503).send({ ok: false });
      }
    });
  }

  app.get(
    '/metrics',
    { ...quiet, schema: { security: [{ metricsToken: [] }] } },
    async (req, reply) => {
      const token = ctx.config.metricsToken;
      if (!token) throw new AppError('NOT_FOUND');
      const header = req.headers.authorization ?? '';
      if (!header.startsWith('Bearer ') || !safeEqual(header.slice(7), token)) {
        reply.header('www-authenticate', 'Bearer');
        throw new AppError('UNAUTHENTICATED');
      }
      reply.type(ctx.metrics.registry.contentType);
      return ctx.metrics.registry.metrics();
    },
  );
}
