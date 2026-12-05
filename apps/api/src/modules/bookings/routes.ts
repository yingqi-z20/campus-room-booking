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
  MyBookingsQuery,
  PreviewRequest,
  PreviewResponse,
  SubmitRequest,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import { decideBookings } from './decide.ts';
import { adminBookings, approvalQueue, getBooking, myBookings } from './queries.ts';
import { cancelBookings, previewBooking, submitBooking } from './submit.ts';

const IdParams = z.object({ id: Id });

export function bookingRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/bookings/preview',
      { schema: { body: PreviewRequest, response: { 200: PreviewResponse } } },
      async (req) => previewBooking(ctx, requireAuth(req).user.id, req.body),
    );
    app.post(
      '/bookings',
      { schema: { body: SubmitRequest, response: { 200: BatchResult } } },
      async (req) => submitBooking(ctx, actorOf(req), req.body),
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
