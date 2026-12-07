import {
  AdminReview,
  AdminReviewPage,
  AdminReviewQuery,
  BookingOut,
  CreatedId,
  Id,
  ModerateRequest,
  Ok,
  ReviewInput,
  ReviewPatch,
  RoomReviewQuery,
  RoomReviews,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { photoUpload } from '../../http/openapi.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { uploadedImage } from '../files/photos.ts';
import {
  adminReviews,
  deleteReview,
  moderateReview,
  roomReviews,
  saveReview,
  stageReviewPhoto,
} from './service.ts';

const IdParams = z.object({ id: Id });

export function reviewRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.get(
      '/rooms/:id/reviews',
      {
        schema: { params: IdParams, querystring: RoomReviewQuery, response: { 200: RoomReviews } },
      },
      async (req) => roomReviews(ctx.db, requireAuth(req).user.id, req.params.id, req.query),
    );
    app.post(
      '/bookings/:id/review/photos',
      { config: photoUpload, schema: { params: IdParams, response: { 200: CreatedId } } },
      async (req, reply) =>
        stageReviewPhoto(ctx, actorOf(req), req.params.id, () => uploadedImage(req, reply)),
    );
    app.put(
      '/bookings/:id/review',
      { schema: { params: IdParams, body: ReviewInput, response: { 200: BookingOut } } },
      async (req) => saveReview(ctx, actorOf(req), req.params.id, { ...req.body, method: 'PUT' }),
    );
    app.patch(
      '/bookings/:id/review',
      { schema: { params: IdParams, body: ReviewPatch, response: { 200: BookingOut } } },
      async (req) => saveReview(ctx, actorOf(req), req.params.id, { ...req.body, method: 'PATCH' }),
    );
    app.delete(
      '/bookings/:id/review',
      { schema: { params: IdParams, response: { 200: Ok } } },
      async (req) => {
        await deleteReview(ctx, actorOf(req), req.params.id);
        return { ok: true as const };
      },
    );
    app.get(
      '/admin/reviews',
      { schema: { querystring: AdminReviewQuery, response: { 200: AdminReviewPage } } },
      async (req) => adminReviews(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.post(
      '/admin/reviews/:id/moderate',
      { schema: { params: IdParams, body: ModerateRequest, response: { 200: AdminReview } } },
      async (req) => moderateReview(ctx, actorOf(req), req.params.id, req.body),
    );
  };
}
