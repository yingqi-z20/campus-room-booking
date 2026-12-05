import { AssistantReply, AssistantRequest } from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.ts';
import { actorOf } from '../../http/request.ts';
import { advise } from './service.ts';

export function assistantRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/assistant',
      { schema: { body: AssistantRequest, response: { 200: AssistantReply } } },
      async (req) => advise(ctx, actorOf(req), req.body),
    );
  };
}
