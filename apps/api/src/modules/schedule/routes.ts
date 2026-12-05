import {
  CreatedId,
  Id,
  Ok,
  ScheduleApplyRequest,
  ScheduleApplyResult,
  ScheduleChangeRequest,
  SchedulePlan,
  TemplateFamily,
  TemplateInput,
  TemplateListQuery,
  TemplateVersionInput,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { applyScheduleChange, planScheduleChange } from './changes.ts';
import {
  addTemplateVersion,
  createTemplate,
  listTemplates,
  setTemplateArchived,
} from './templates.ts';

const FamilyParams = z.object({ familyId: Id });

export function scheduleRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/admin/templates',
      { schema: { querystring: TemplateListQuery, response: { 200: z.array(TemplateFamily) } } },
      async (req) => listTemplates(ctx.db, ctx, requireAuth(req).user.id, req.query),
    );
    app.post(
      '/admin/templates',
      { schema: { body: TemplateInput, response: { 200: CreatedId } } },
      async (req) => createTemplate(ctx, actorOf(req), req.body),
    );
    app.post(
      '/admin/templates/:familyId/versions',
      {
        schema: { params: FamilyParams, body: TemplateVersionInput, response: { 200: CreatedId } },
      },
      async (req) => addTemplateVersion(ctx, actorOf(req), req.params.familyId, req.body),
    );
    app.post(
      '/admin/templates/:familyId/archive',
      {
        schema: {
          params: FamilyParams,
          body: z.object({ archived: z.boolean() }),
          response: { 200: Ok },
        },
      },
      async (req) => {
        await setTemplateArchived(ctx, actorOf(req), req.params.familyId, req.body.archived);
        return { ok: true as const };
      },
    );

    app.post(
      '/admin/schedule/plan',
      { schema: { body: ScheduleChangeRequest, response: { 200: SchedulePlan } } },
      async (req) => planScheduleChange(ctx, actorOf(req), req.body),
    );
    app.post(
      '/admin/schedule/apply',
      { schema: { body: ScheduleApplyRequest, response: { 200: ScheduleApplyResult } } },
      async (req) => applyScheduleChange(ctx, actorOf(req), req.body),
    );
  };
}
