import {
  AdminBookingsQuery,
  ApprovalPage,
  ApprovalQuery,
  BatchResult,
  BookingOut,
  BookingPage,
  DecideRequest,
  Id,
  IdsRequest,
  ItemResults,
  LotteryApplyRequest,
  LotteryPlan,
  LotteryResult,
  MyBookingsQuery,
  PreviewRequest,
  PreviewResponse,
  StagedAttachment,
  SubmitRequest,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { contentDisposition } from '../../http/download.ts';
import { attachmentUpload, fileDownload } from '../../http/openapi.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { openAttachment } from '../files/attachments.ts';
import { uploadedFile } from '../files/uploads.ts';
import { bookingAttachment, stageBookingAttachment } from './attachments.ts';
import { decideBookings } from './decide.ts';
import { applyLottery, planLottery } from './lottery.ts';
import { adminBookings, approvalQueue, getBooking, myBookings } from './queries.ts';
import { cancelBookings, previewBooking, submitBooking } from './submit.ts';

const IdParams = z.object({ id: Id });

export function bookingRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/bookings/preview',
      {
        config: { booking: 'preview' },
        schema: { body: PreviewRequest, response: { 200: PreviewResponse } },
      },
      async (req) => {
        const { user } = requireAuth(req);
        return req.runBooking('preview', (beforeBegin) =>
          previewBooking(ctx, user.id, req.body, beforeBegin),
        );
      },
    );
    app.post(
      '/bookings',
      {
        config: { booking: 'submit' },
        schema: { body: SubmitRequest, response: { 200: BatchResult } },
      },
      async (req) => submitBooking(ctx, actorOf(req), req.body, req.runBooking),
    );
    app.post(
      '/bookings/attachments',
      { config: attachmentUpload, schema: { response: { 200: StagedAttachment } } },
      async (req, reply) =>
        stageBookingAttachment(ctx, actorOf(req), () =>
          uploadedFile(req, reply, { timeout: 'UPLOAD_TIMEOUT' }),
        ),
    );
    // Any type, so never rendered by the browser: a generic type, a download, a sandbox.
    app.get(
      '/bookings/:id/attachment',
      { config: fileDownload('application/octet-stream'), schema: { params: IdParams } },
      async (req, reply) => {
        const viewer = requireAuth(req).user.id;
        const attachment = await bookingAttachment(ctx.db, viewer, req.params.id);
        const file = await openAttachment(ctx.config.uploads.dir, attachment.id);
        if (!file) throw new AppError('NOT_FOUND');
        return reply
          .type('application/octet-stream')
          .header('content-length', file.size)
          .header('content-disposition', contentDisposition(attachment.name))
          .header('content-security-policy', "default-src 'none'; sandbox")
          .header('cache-control', 'private, no-store')
          .send(file.stream);
      },
    );
    app.get(
      '/bookings/mine',
      { schema: { querystring: MyBookingsQuery, response: { 200: BookingPage } } },
      async (req) => myBookings(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.get(
      '/bookings/:id',
      { schema: { params: IdParams, response: { 200: BookingOut } } },
      async (req) => getBooking(ctx.db, requireAuth(req).user.id, req.params.id),
    );
    app.post(
      '/bookings/cancel',
      { schema: { body: IdsRequest, response: { 200: ItemResults } } },
      async (req) => {
        const results = await cancelBookings(ctx, actorOf(req), req.body.ids);
        const succeeded = results.filter((r) => r.ok).length;
        return { results, succeeded, failed: results.length - succeeded };
      },
    );

    app.get(
      '/admin/approvals',
      { schema: { querystring: ApprovalQuery, response: { 200: ApprovalPage } } },
      async (req) => approvalQueue(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.post(
      '/admin/bookings/lottery/plan',
      { schema: { body: IdsRequest, response: { 200: LotteryPlan } } },
      async (req) => planLottery(ctx, actorOf(req), req.body.ids),
    );
    app.post(
      '/admin/bookings/lottery/apply',
      { schema: { body: LotteryApplyRequest, response: { 200: LotteryResult } } },
      async (req) => applyLottery(ctx, actorOf(req), req.body),
    );
    app.post(
      '/admin/bookings/decide',
      { schema: { body: DecideRequest, response: { 200: ItemResults } } },
      async (req) => decideBookings(ctx, actorOf(req), req.body),
    );
    app.get(
      '/admin/bookings',
      { schema: { querystring: AdminBookingsQuery, response: { 200: BookingPage } } },
      async (req) => adminBookings(ctx.db, requireAuth(req).user.id, req.query),
    );
  };
}
