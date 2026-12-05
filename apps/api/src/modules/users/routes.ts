import {
  AdminUser,
  CreateUserRequest,
  GrantApplyRequest,
  GrantApplyResult,
  GrantChangeRequest,
  GrantPlan,
  Id,
  SetRolesRequest,
  UpdateUserRequest,
  UpdateUserResponse,
  UserListQuery,
  UserPage,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { applyGrants, planGrants } from './grants.ts';
import { createUser, getUser, listUsers, setRoles, updateUser } from './service.ts';

const IdParams = z.object({ id: Id });

export function userRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/admin/users',
      { schema: { querystring: UserListQuery, response: { 200: UserPage } } },
      async (req) => listUsers(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.post(
      '/admin/users',
      { schema: { body: CreateUserRequest, response: { 201: AdminUser } } },
      async (req, reply) => {
        const actor = actorOf(req);
        const { id } = await createUser(ctx, actor, req.body);
        return reply.code(201).send(await getUser(ctx.db, actor.userId, id));
      },
    );
    app.get(
      '/admin/users/:id',
      { schema: { params: IdParams, response: { 200: AdminUser } } },
      async (req) => getUser(ctx.db, requireAuth(req).user.id, req.params.id),
    );
    app.put(
      '/admin/users/:id',
      {
        schema: {
          params: IdParams,
          body: UpdateUserRequest,
          response: { 200: UpdateUserResponse },
        },
      },
      async (req) => updateUser(ctx, actorOf(req), req.params.id, req.body),
    );
    app.put(
      '/admin/users/:id/roles',
      { schema: { params: IdParams, body: SetRolesRequest, response: { 200: AdminUser } } },
      async (req) => setRoles(ctx, actorOf(req), req.params.id, req.body),
    );
    app.post(
      '/admin/grants/plan',
      { schema: { body: GrantChangeRequest, response: { 200: GrantPlan } } },
      async (req) => planGrants(ctx.db, requireAuth(req).user.id, req.body),
    );
    app.post(
      '/admin/grants/apply',
      { schema: { body: GrantApplyRequest, response: { 200: GrantApplyResult } } },
      async (req) => applyGrants(ctx, actorOf(req), req.body),
    );
  };
}
