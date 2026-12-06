import { clock, zonedClock, type CsvValue } from '@rooms/shared';
import {
  AdminBookingsExportQuery,
  RoomStatsPage,
  StatsExportQuery,
  StatsOverview,
  StatsOverviewQuery,
  StatsQuery,
  StatsResponse,
} from '@rooms/shared/contracts';
import { catalogs } from '@rooms/shared/i18n';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { AppContext } from '../../context.ts';
import { sendCsv } from '../../http/csv.ts';
import { fileDownload } from '../../http/openapi.ts';
import { requireAuth } from '../../http/request.ts';
import { adminBookingsForExport } from '../bookings/queries.ts';
import { BOOKING_CSV_HEADER } from './csv-headers.ts';
import { roomStats, roomStatsPage, statsCsvRows, statsOverview } from './service.ts';

export function statsRoutes(ctx: AppContext): FastifyPluginAsyncZod {
  const tz = ctx.config.campusTz;
  const local = (iso: string | null) => {
    if (!iso) return '';
    const c = zonedClock(Date.parse(iso), tz);
    return `${c.day} ${clock(c.minute)}`;
  };
  return async (app) => {
    app.get(
      '/admin/stats',
      { schema: { querystring: StatsQuery, response: { 200: StatsResponse } } },
      async (req) => roomStats(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.get(
      '/admin/stats/rooms',
      { schema: { querystring: StatsQuery, response: { 200: RoomStatsPage } } },
      async (req) => roomStatsPage(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.get(
      '/admin/stats/overview',
      { schema: { querystring: StatsOverviewQuery, response: { 200: StatsOverview } } },
      async (req) => statsOverview(ctx.db, requireAuth(req).user.id, req.query),
    );
    app.get(
      '/admin/stats.csv',
      { config: fileDownload('text/csv'), schema: { querystring: StatsExportQuery } },
      async (req, reply) => {
        const rows = await statsCsvRows(ctx.db, requireAuth(req).user.id, req.query, req.locale);
        return sendCsv(reply, `room-stats-${req.query.from}-${req.query.to}.csv`, rows);
      },
    );
    app.get(
      '/admin/bookings.csv',
      { config: fileDownload('text/csv'), schema: { querystring: AdminBookingsExportQuery } },
      async (req, reply) => {
        const m = catalogs[req.locale];
        const en = req.locale === 'en';
        const bookings = await adminBookingsForExport(ctx.db, requireAuth(req).user.id, req.query);
        const rows: CsvValue[][] = [
          BOOKING_CSV_HEADER[req.locale],
          ...bookings.map((b) => [
            b.id,
            b.room.code,
            en ? (b.room.nameEn ?? b.room.name) : b.room.name,
            b.day,
            clock(b.start),
            clock(b.end),
            m.statuses[b.status],
            b.applicant.name,
            b.applicant.username,
            b.attendees,
            b.purpose,
            b.checkin.attendance ? m.attendance[b.checkin.attendance] : '',
            b.outcome.reason ? m.outcomes[b.outcome.reason] : '',
            b.outcome.note,
            local(b.createdAt),
            local(b.outcome.decidedAt),
          ]),
        ];
        return sendCsv(reply, 'bookings.csv', rows);
      },
    );
  };
}
