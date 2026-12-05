import { AppError } from '../lib/errors.ts';

export interface PgError extends Error {
  code: string;
  constraint?: string | undefined;
  table?: string | undefined;
  detail?: string | undefined;
}

/** Finds the PostgreSQL error inside wrappers such as DrizzleQueryError. */
export function pgErrorOf(err: unknown): PgError | null {
  let current: unknown = err;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return current as PgError;
    current = current.cause;
  }
  return null;
}

export const pgCode = (err: unknown): string | null => pgErrorOf(err)?.code ?? null;

export const RETRYABLE = new Set(['40P01', '40001']);

/** Human-friendly field name for unique constraints, used in DUPLICATE errors. */
function fieldOf(constraint: string | undefined): string {
  if (!constraint) return '';
  const match =
    /_(code|username|key|token_hash|qr_token|provider_subject|family_id_version)_unique$/.exec(
      constraint,
    );
  return match?.[1] ?? constraint;
}

/**
 * Maps database errors to API errors. Unknown errors pass through unchanged and are
 * reported as INTERNAL by the HTTP layer.
 */
export function mapDbError(err: unknown): unknown {
  if (err instanceof AppError) return err;
  const pg = pgErrorOf(err);
  if (!pg) return err;
  switch (pg.code) {
    case '55P03': // lock_not_available (lock_timeout)
    case '57014': // query_canceled (statement_timeout)
    case '40P01': // deadlock_detected (after retries)
    case '40001': // serialization_failure (after retries)
      return new AppError('BUSY', { cause: err });
    case '23505':
      return new AppError('DUPLICATE', { params: { field: fieldOf(pg.constraint) }, cause: err });
    case '23503':
      return new AppError(
        pg.message.startsWith('update or delete') ? 'IN_USE' : 'INVALID_REFERENCE',
        {
          cause: err,
        },
      );
    case '23P01': // exclusion_violation: the double-booking backstop fired
    case 'RM002': // invalid status transition
    case 'RM003': // immutable booking columns
      return new AppError('CONFLICT', { cause: err });
    case 'RM001':
      return new AppError('BAD_REQUEST', {
        params: { reason: 'NONEXISTENT_LOCAL_TIME' },
        cause: err,
      });
    default:
      return err;
  }
}

/** Errors that indicate a broken invariant (should never happen; alert on them). */
export function isInvariantViolation(err: unknown): boolean {
  const code = pgCode(err);
  return (
    code === '23P01' || code === 'RM002' || code === 'RM003' || code === 'RM005' || code === 'RM006'
  );
}
