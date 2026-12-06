import {
  AdminRoomDetail,
  CalendarQuery,
  CalendarResponse,
  CreatedId,
  CreateRoomRequest,
  GalleryOrderRequest,
  GalleryResponse,
  Id,
  Ok,
  RoomCodeLookup,
  RoomCodeMatches,
  RoomDetail,
  RoomListQuery,
  RoomPage,
  RoomPhoto,
  RoomPhotoMediaType,
  UpdateRoomRequest,
  UpdateRoomResponse,
  UpdateRulesRequest,
  UpdateRulesResponse,
} from '@rooms/shared/contracts';
import { WEB_PATHS } from '@rooms/shared';
import type { FastifyRequest } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql } from '../../db/client.ts';
import { fileDownload, photoUpload } from '../../http/openapi.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { roomPredicate } from '../access/access.ts';
import { openImage, VARIANTS, type Variant } from '../files/images.ts';
import {
  addGalleryPhoto,
  clearRoomPhoto,
  orderGallery,
  removeGalleryPhoto,
  setRoomPhoto,
} from './photos.ts';
import { getRoomDetail, listRooms, matchBookableRoomCodes, roomCalendar } from './queries.ts';
import { createRoom, getAdminRoom, rotateQrToken, updateRoom, updateRules } from './service.ts';

const IdParams = z.object({ id: Id });
const GalleryParams = z.object({ id: Id, fileId: Id });
const FileParams = z.object({
  id: Id,
  variant: z.enum(VARIANTS.map((v) => `${v}.webp`) as ['large.webp', 'thumb.webp']),
});

/** The one image of a multipart upload. */
async function uploadedImage(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  const part = await req.file();
  if (!part) throw new AppError('BAD_REQUEST');
  if (!RoomPhotoMediaType.safeParse(part.mimetype).success) throw new AppError('INVALID_IMAGE');
  return part.toBuffer();
}

/** The URL printed as the room's check-in QR code. */
export const checkinUrl = (ctx: AppContext, roomId: string, token: string) =>
  `${ctx.config.baseUrl}${WEB_PATHS.checkin(roomId, token)}`;

export function roomRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/rooms',
      { schema: { querystring: RoomListQuery, response: { 200: RoomPage } } },
      async (req) => {
        const viewerId = requireAuth(req).user.id;
        const query = { ...req.query, sortLocale: req.query.sortLocale ?? req.locale };
        return ctx.db.readSnapshot((q) => listRooms(q, viewerId, query));
      },
    );

    app.post(
      '/rooms/resolve-codes',
      { schema: { body: RoomCodeLookup, response: { 200: RoomCodeMatches } } },
      async (req) => {
        requireAuth(req);
        return matchBookableRoomCodes(ctx.db, req.body.codes);
      },
    );

    app.get(
      '/rooms/:id',
      { schema: { params: IdParams, response: { 200: RoomDetail } } },
      async (req) => (await getRoomDetail(ctx.db, requireAuth(req).user.id, req.params.id)).detail,
    );

    app.get(
      '/rooms/:id/calendar',
      {
        schema: {
          params: IdParams,
          querystring: CalendarQuery,
          response: { 200: CalendarResponse },
        },
      },
      async (req) =>
        roomCalendar(
          ctx.db,
          requireAuth(req).user.id,
          req.params.id,
          req.query.from,
          req.query.days,
        ),
    );

    app.get(
      '/files/:id/:variant',
      { config: fileDownload('image/webp'), schema: { params: FileParams } },
      async (req, reply) => {
        requireAuth(req);
        const variant = req.params.variant.replace(/\.webp$/, '') as Variant;
        const file = await openImage(ctx.config.uploads.dir, req.params.id, variant);
        if (!file) throw new AppError('NOT_FOUND');
        // File ids are never reused, so the content behind a URL never changes.
        return reply
          .type('image/webp')
          .header('content-length', file.size)
          .header('cache-control', 'private, max-age=31536000, immutable')
          .send(file.stream);
      },
    );

    app.post(
      '/admin/rooms',
      { schema: { body: CreateRoomRequest, response: { 200: CreatedId } } },
      async (req) => createRoom(ctx, actorOf(req), req.body),
    );

    app.get(
      '/admin/rooms/:id',
      { schema: { params: IdParams, response: { 200: AdminRoomDetail } } },
      async (req) => getAdminRoom(ctx.db, ctx, requireAuth(req).user.id, req.params.id),
    );

    app.put(
      '/admin/rooms/:id',
      {
        schema: {
          params: IdParams,
          body: UpdateRoomRequest,
          response: { 200: UpdateRoomResponse },
        },
      },
      async (req) => updateRoom(ctx, actorOf(req), req.params.id, req.body),
    );

    app.post(
      '/admin/rooms/rules',
      { schema: { body: UpdateRulesRequest, response: { 200: UpdateRulesResponse } } },
      async (req) => updateRules(ctx, actorOf(req), req.body),
    );

    app.put(
      '/admin/rooms/:id/photo',
      {
        config: photoUpload,
        schema: { params: IdParams, response: { 200: z.object({ photo: RoomPhoto }) } },
      },
      async (req) => {
        const actor = actorOf(req);
        return setRoomPhoto(ctx, actor, req.params.id, await uploadedImage(req));
      },
    );

    app.post(
      '/admin/rooms/:id/gallery',
      {
        config: photoUpload,
        schema: { params: IdParams, response: { 200: z.object({ photo: RoomPhoto }) } },
      },
      async (req) => {
        const actor = actorOf(req);
        return addGalleryPhoto(ctx, actor, req.params.id, await uploadedImage(req));
      },
    );

    app.put(
      '/admin/rooms/:id/gallery',
      {
        schema: {
          params: IdParams,
          body: GalleryOrderRequest,
          response: { 200: GalleryResponse },
        },
      },
      async (req) => orderGallery(ctx, actorOf(req), req.params.id, req.body.fileIds),
    );

    app.delete(
      '/admin/rooms/:id/gallery/:fileId',
      { schema: { params: GalleryParams, response: { 200: Ok } } },
      async (req) => {
        await removeGalleryPhoto(ctx, actorOf(req), req.params.id, req.params.fileId);
        return { ok: true as const };
      },
    );

    app.delete(
      '/admin/rooms/:id/photo',
      { schema: { params: IdParams, response: { 200: Ok } } },
      async (req) => {
        await clearRoomPhoto(ctx, actorOf(req), req.params.id);
        return { ok: true as const };
      },
    );

    app.get(
      '/admin/rooms/:id/qr.svg',
      { config: fileDownload('image/svg+xml'), schema: { params: IdParams } },
      async (req, reply) => {
        const auth = requireAuth(req);
        const room = await ctx.db.one<{ qr_token: string; allowed: boolean }>(sql`
        select r.qr_token, ${roomPredicate(auth.user.id, 'manage')} as allowed
        from rooms r where r.id = ${req.params.id}`);
        if (!room) throw new AppError('NOT_FOUND');
        if (!room.allowed) throw new AppError('FORBIDDEN');
        const svg = await QRCode.toString(checkinUrl(ctx, req.params.id, room.qr_token), {
          type: 'svg',
          margin: 2,
          errorCorrectionLevel: 'M',
        });
        return reply.type('image/svg+xml').send(svg);
      },
    );

    app.post(
      '/admin/rooms/:id/qr/rotate',
      { schema: { params: IdParams, response: { 200: Ok } } },
      async (req) => {
        await rotateQrToken(ctx, actorOf(req), req.params.id);
        return { ok: true as const };
      },
    );
  };
}
