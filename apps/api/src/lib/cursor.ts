import { Instant } from '@rooms/shared/contracts';
import { sql, type SQL } from 'drizzle-orm';
import { AppError } from './errors.ts';

// Both cursor versions emit UTC in the common AD year range, with three or six fractional digits.
const cursorInstant = Instant.refine(
  (at) => !at.startsWith('0000-') && /\.\d{3}(?:\d{3})?Z$/.test(at),
);

/** Preserve PostgreSQL's microseconds when projecting a timestamp for a page cursor. */
export function cursorTimestamp(column: SQL): SQL {
  return sql`to_char(${column} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}

/**
 * Opaque keyset cursors: the sort key of the last row returned, as base64url JSON.
 * Clients pass them back unchanged; malformed cursors are rejected as bad requests.
 */
export function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify([at, id])).toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { at: string; id: string } | null {
  if (!cursor) return null;
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value[1]) &&
      cursorInstant.safeParse(value[0]).success
    ) {
      return { at: value[0], id: value[1] };
    }
  } catch {
    // fall through
  }
  throw new AppError('BAD_REQUEST', { params: { field: 'cursor' } });
}

/** `source` supplies FROM and WHERE for the rows visible to this caller. */
export function beforeCursor(
  cursor: string | undefined,
  createdAt: SQL,
  id: SQL,
  source: SQL,
): SQL {
  const after = decodeCursor(cursor);
  if (!after) return sql``;
  const at = sql`${after.at}::timestamptz`;
  // Older cursors kept only milliseconds. Recover the anchor while it is still visible.
  const boundary = /\.\d{3}Z$/.test(after.at)
    ? sql`coalesce((select ${createdAt} ${source}
                    and ${id} = ${after.id} and date_trunc('milliseconds', ${createdAt}) = ${at}), ${at})`
    : at;
  return sql`and (${createdAt}, ${id}) < (${boundary}, ${after.id})`;
}
