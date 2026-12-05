import { ERROR_STATUS, type ErrorCode } from '@rooms/shared';

export interface AppErrorOptions {
  params?: Record<string, string | number> | undefined;
  issues?: { path: string; code: string; message?: string | undefined }[] | undefined;
  data?: unknown;
  cause?: unknown;
}

/** An expected failure with a stable code; rendered as `{ error: { code, … } }`. */
export class AppError extends Error {
  override name = 'AppError';
  readonly code: ErrorCode;
  readonly params: Record<string, string | number> | undefined;
  readonly issues: AppErrorOptions['issues'];
  readonly data: unknown;

  constructor(code: ErrorCode, options: AppErrorOptions = {}) {
    super(code, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.params = options.params;
    this.issues = options.issues;
    this.data = options.data;
  }

  get status(): number {
    return ERROR_STATUS[this.code];
  }
}

export const isAppError = (e: unknown): e is AppError => e instanceof AppError;

/** Throws `code` unless `condition` holds. */
export function ensure(
  condition: unknown,
  code: ErrorCode,
  options?: AppErrorOptions,
): asserts condition {
  if (!condition) throw new AppError(code, options);
}
