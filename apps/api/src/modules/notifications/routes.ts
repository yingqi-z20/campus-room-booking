import {
  Id,
  MailStatus,
  MarkReadRequest,
  NotificationList,
  NotificationQuery,
  UnreadCount,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { requireAuth } from '../../http/request.ts';
import { listNotifications, markRead, notificationMailStatus, unreadCount } from './service.ts';

export function notificationRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/notifications',
      { schema: { querystring: NotificationQuery, response: { 200: NotificationList } } },
      async (req) => listNotifications(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.get(
      '/notifications/:id/mail',
      {
        schema: {
          params: z.object({ id: Id }),
          response: { 200: z.object({ status: MailStatus.nullable() }) },
        },
      },
      async (req) => notificationMailStatus(ctx.db, requireAuth(req).user.id, req.params.id),
    );
    app.get(
      '/notifications/unread',
      { schema: { response: { 200: UnreadCount } } },
      async (req) => ({ unread: await unreadCount(ctx.db, requireAuth(req).user.id) }),
    );
    app.post(
      '/notifications/read',
      { schema: { body: MarkReadRequest, response: { 200: UnreadCount } } },
      async (req) => {
        const userId = requireAuth(req).user.id;
        return { unread: await ctx.db.tx((tx) => markRead(tx, userId, req.body)) };
      },
    );
  };
}
