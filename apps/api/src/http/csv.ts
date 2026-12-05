import { toCsv, type CsvValue } from '@rooms/shared';
import type { FastifyReply } from 'fastify';

/** Sends rows as a CSV download (UTF-8 with BOM, so spreadsheet programs detect it). */
export function sendCsv(reply: FastifyReply, name: string, rows: CsvValue[][]) {
  return reply
    .type('text/csv; charset=utf-8')
    .header('cache-control', 'no-store')
    .header('content-disposition', `attachment; filename="${name}"`)
    .send(toCsv(rows));
}
