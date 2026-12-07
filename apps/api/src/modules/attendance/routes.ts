import {
  AttendanceRecord,
  AttendanceRequest,
  BookingOut,
  CheckinRequest,
  Id,
  ItemResults,
  LiftRequest,
  Restriction,
  RestrictionPage,
  RestrictionQuery,
  RestrictRequest,
  RoomCheckinRequest,
} from '@rooms/shared/contracts';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { actorOf, requireAuth } from '../../http/request.ts';
import {
  attendanceRecord,
  checkIn,
  checkInAtRoom,
  correctAttendance,
  liftRestriction,
  listRestrictions,
  restrictUser,
} from './service.ts';

const IdParams = z.object({ id: Id });

export function attendanceRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  return async (app) => {
    app.post(
      '/bookings/:id/checkin',
      { schema: { params: IdParams, body: CheckinRequest, response: { 200: BookingOut } } },
      async (req) => checkIn(ctx, actorOf(req), req.params.id, req.body.token ?? null),
    );
    app.post(
      '/checkin',
      { schema: { body: RoomCheckinRequest, response: { 200: BookingOut } } },
      async (req) => checkInAtRoom(ctx, actorOf(req), req.body.roomId, req.body.token),
    );
    app.get('/me/attendance', { schema: { response: { 200: AttendanceRecord } } }, async (req) => {
      const userId = requireAuth(req).user.id;
      return ctx.db.readSnapshot((q) => attendanceRecord(q, userId, userId));
    });

    app.post(
      '/admin/bookings/attendance',
      { schema: { body: AttendanceRequest, response: { 200: ItemResults } } },
      async (req) => correctAttendance(ctx, actorOf(req), req.body),
    );
    app.get(
      '/admin/users/:id/attendance',
      { schema: { params: IdParams, response: { 200: AttendanceRecord } } },
      async (req) => {
        const viewerId = requireAuth(req).user.id;
        return ctx.db.readSnapshot((q) => attendanceRecord(q, viewerId, req.params.id));
      },
    );
    app.get(
      '/admin/restrictions',
      { schema: { querystring: RestrictionQuery, response: { 200: RestrictionPage } } },
      async (req) => listRestrictions(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.post(
      '/admin/restrictions',
      { schema: { body: RestrictRequest, response: { 200: Restriction } } },
      async (req) => restrictUser(ctx, actorOf(req), req.body),
    );
    app.post(
      '/admin/restrictions/:id/lift',
      { schema: { params: IdParams, body: LiftRequest, response: { 200: Restriction } } },
      async (req) => liftRestriction(ctx, actorOf(req), req.params.id, req.body.note),
    );
  };
}
