import { SettingsPatch, SettingsResponse } from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { getSettings, updateSettings } from './service.ts';

export function settingsRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get('/admin/settings', { schema: { response: { 200: SettingsResponse } } }, async (req) =>
      getSettings(ctx.db, requireAuth(req).user.id),
    );
    app.put(
      '/admin/settings',
      { schema: { body: SettingsPatch, response: { 200: SettingsResponse } } },
      async (req) => updateSettings(ctx, actorOf(req), req.body),
    );
  };
}
