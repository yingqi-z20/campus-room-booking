import { AuditPage, AuditQuery } from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.ts';
import { requireAuth } from '../../http/request.ts';
import { listAudit } from './service.ts';

export function auditRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/admin/audit',
      { schema: { querystring: AuditQuery, response: { 200: AuditPage } } },
      async (req) => listAudit(ctx.db, ctx, requireAuth(req).user.id, req.query),
    );
  };
}
