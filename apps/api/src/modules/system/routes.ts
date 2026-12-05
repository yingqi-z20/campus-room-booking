import {
  MailRetryRequest,
  MailRetryResult,
  MailTestRequest,
  MailTestResult,
  SystemStatus,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { retryMail, sendTestMail, systemStatus } from './service.ts';

export function systemRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get('/admin/system/status', { schema: { response: { 200: SystemStatus } } }, async (req) =>
      systemStatus(ctx, requireAuth(req).user.id),
    );
    app.post(
      '/admin/system/mail/retry',
      { schema: { body: MailRetryRequest, response: { 200: MailRetryResult } } },
      async (req) => retryMail(ctx, actorOf(req), req.body),
    );
    app.post(
      '/admin/system/mail/test',
      { schema: { body: MailTestRequest, response: { 200: MailTestResult } } },
      async (req) => sendTestMail(ctx, actorOf(req), requireAuth(req).user, req.body),
    );
  };
}
