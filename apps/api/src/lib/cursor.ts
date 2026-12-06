import { Instant } from '@rooms/shared/contracts';
import { AppError } from './errors.ts';

/**
 * Opaque keyset cursors: the sort key of the last row returned, as base64url JSON.
 * Clients pass them back unchanged; malformed cursors are rejected as bad requests.
 */
export function encodeCursor(at: Date | string, id: string): string {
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
      Instant.safeParse(value[0]).success
    ) {
      return { at: value[0], id: value[1] };
    }
  } catch {
    // fall through
  }
  throw new AppError('BAD_REQUEST', { params: { field: 'cursor' } });
}
