import type { Locale } from '@rooms/shared';
import {
  IMPORT_HEADERS,
  ImportApplyQuery,
  ImportKind,
  ImportPreview,
  ImportResult,
} from '@rooms/shared/contracts';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sendCsv } from '../../http/csv.ts';
import { csvUpload, fileDownload } from '../../http/openapi.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { loadAccess, requireAdministrator, requireSchoolAdmin } from '../access/access.ts';
import { applyRoomImport, previewRoomImport } from './rooms.ts';
import { applyUserImport, previewUserImport } from './users.ts';

const KindParams = z.object({ kind: ImportKind });

/** The uploaded file of a multipart request (field name is not significant). */
async function uploadedFile(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  const part = await req.file();
  if (!part) throw new AppError('BAD_REQUEST', { params: { field: 'file' } });
  return part.toBuffer();
}

/** Header row of a blank import file: Chinese or English column names. */
function templateHeader(kind: ImportKind, locale: Locale): string[] {
  return Object.values(IMPORT_HEADERS[kind]).map((names: readonly string[]) =>
    locale === 'en'
      ? (names[0] ?? '')
      : (names.find((n) => /\p{Script=Han}/u.test(n)) ?? names[0] ?? ''),
  );
}

export function importRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/admin/import/:kind/template.csv',
      { config: fileDownload('text/csv'), schema: { params: KindParams } },
      async (req, reply) => {
        const access = await loadAccess(ctx.db, requireAuth(req).user.id);
        if (req.params.kind === 'users') requireSchoolAdmin(access);
        else requireAdministrator(access);
        return sendCsv(reply, `${req.params.kind}-import.csv`, [
          templateHeader(req.params.kind, req.locale),
        ]);
      },
    );
    app.post(
      '/admin/import/:kind/preview',
      { config: csvUpload, schema: { params: KindParams, response: { 200: ImportPreview } } },
      async (req) => {
        const viewerId = requireAuth(req).user.id;
        const file = await uploadedFile(req);
        return req.params.kind === 'users'
          ? previewUserImport(ctx.db, viewerId, file)
          : previewRoomImport(ctx.db, ctx, viewerId, file);
      },
    );
    app.post(
      '/admin/import/:kind/apply',
      {
        config: csvUpload,
        schema: {
          params: KindParams,
          querystring: ImportApplyQuery,
          response: { 200: ImportResult },
        },
      },
      async (req) => {
        const actor = actorOf(req);
        const file = await uploadedFile(req);
        return req.params.kind === 'users'
          ? applyUserImport(ctx, actor, file, req.query.token)
          : applyRoomImport(ctx, actor, file, req.query.token);
      },
    );
  };
}
