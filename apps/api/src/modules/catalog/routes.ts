import {
  CatalogEntryInput,
  CatalogKind,
  CatalogResponse,
  CatalogUsage,
  CreatedId,
  Id,
  Ok,
  TermInput,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import {
  deleteCatalogEntry,
  deleteTerm,
  getCatalog,
  getCatalogUsage,
  saveCatalogEntry,
  saveTerm,
} from './service.ts';

const KindParams = z.object({ kind: CatalogKind });
const EntryParams = z.object({ kind: CatalogKind, id: Id });
const IdParams = z.object({ id: Id });

export function catalogRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get('/catalog', { schema: { response: { 200: CatalogResponse } } }, async (req) => {
      requireAuth(req);
      return getCatalog(ctx.db);
    });

    app.get('/admin/catalog/usage', { schema: { response: { 200: CatalogUsage } } }, async (req) =>
      getCatalogUsage(ctx, actorOf(req)),
    );
    app.post(
      '/admin/catalog/:kind',
      { schema: { params: KindParams, body: CatalogEntryInput, response: { 200: CreatedId } } },
      async (req) => saveCatalogEntry(ctx, actorOf(req), req.params.kind, null, req.body),
    );
    app.put(
      '/admin/catalog/:kind/:id',
      { schema: { params: EntryParams, body: CatalogEntryInput, response: { 200: CreatedId } } },
      async (req) => saveCatalogEntry(ctx, actorOf(req), req.params.kind, req.params.id, req.body),
    );
    app.delete(
      '/admin/catalog/:kind/:id',
      { schema: { params: EntryParams, response: { 200: Ok } } },
      async (req) => {
        await deleteCatalogEntry(ctx, actorOf(req), req.params.kind, req.params.id);
        return { ok: true as const };
      },
    );

    app.post(
      '/admin/terms',
      { schema: { body: TermInput, response: { 200: CreatedId } } },
      async (req) => saveTerm(ctx, actorOf(req), null, req.body),
    );
    app.put(
      '/admin/terms/:id',
      { schema: { params: IdParams, body: TermInput, response: { 200: CreatedId } } },
      async (req) => saveTerm(ctx, actorOf(req), req.params.id, req.body),
    );
    app.delete(
      '/admin/terms/:id',
      { schema: { params: IdParams, response: { 200: Ok } } },
      async (req) => {
        await deleteTerm(ctx, actorOf(req), req.params.id);
        return { ok: true as const };
      },
    );
  };
}
