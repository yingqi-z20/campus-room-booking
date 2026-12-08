import type { ErrorBody } from '@rooms/shared';
import { API_BASE, toQuery, type QueryValue } from './base.ts';

type Issue = NonNullable<ErrorBody['error']['issues']>[number];

/** A failed API call, carrying the server's error code and message parameters. */
export class ApiError extends Error {
  readonly status: number;
  /** An ErrorCode from the server, or NETWORK when the request did not get through. */
  readonly code: string;
  readonly params: Record<string, string | number>;
  readonly issues: Issue[];
  readonly data: unknown;
  readonly requestId: string | undefined;

  constructor(status: number, body: Partial<ErrorBody['error']> | null) {
    const code = body?.code ?? (status === 0 ? 'NETWORK' : 'INTERNAL');
    super(code);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.params = body?.params ?? {};
    this.issues = body?.issues ?? [];
    this.data = body?.data;
    this.requestId = body?.requestId;
  }
}

export const isApiError = (err: unknown, code?: string): err is ApiError =>
  err instanceof ApiError && (code === undefined || err.code === code);

let csrfToken: string | null = null;
let refreshSession: (() => Promise<unknown>) | null = null;
let onSignedOut: (() => void) | null = null;

/** The session provider refreshes the CSRF token on demand and learns about expired sessions. */
export function configureApi(options: {
  refreshSession: () => Promise<unknown>;
  onSignedOut: () => void;
}): void {
  refreshSession = options.refreshSession;
  onSignedOut = options.onSignedOut;
}

export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
}

async function send<T>(
  method: Method,
  path: string,
  options: RequestOptions,
  retried: boolean,
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body: BodyInit | undefined;
  if (options.body instanceof FormData) {
    body = options.body;
  } else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers['content-type'] = 'application/json';
  }
  if (method !== 'GET' && csrfToken) headers['x-csrf-token'] = csrfToken;

  let res: Response;
  try {
    res = await fetch(`${API_BASE}${path}${toQuery(options.query)}`, {
      method,
      headers,
      body,
      signal: options.signal,
      credentials: 'same-origin',
      // Answers depend on who is signed in: never take one from the browser cache, even when a
      // proxy rewrites the API's no-store (an `expires` in an nginx server block once made
      // Safari keep a signed-out /auth/session for a day, so every sign-in seemed to fail).
      cache: 'no-store',
    });
  } catch (err) {
    if (options.signal?.aborted) throw err;
    throw new ApiError(0, null);
  }
  if (res.ok) {
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }
  let error: Partial<ErrorBody['error']> | null;
  try {
    error = ((await res.json()) as Partial<ErrorBody>).error ?? null;
  } catch {
    error = null;
  }
  const failure = new ApiError(res.status, error);
  // A stale page (new session, rotated token): fetch a fresh token once and retry.
  if (failure.code === 'CSRF_FAILED' && !retried && refreshSession) {
    await refreshSession();
    return send(method, path, options, true);
  }
  if (failure.code === 'UNAUTHENTICATED') onSignedOut?.();
  throw failure;
}

export const api = {
  get: <T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal) =>
    send<T>('GET', path, { query, signal }, false),
  post: <T>(
    path: string,
    body?: unknown,
    query?: Record<string, QueryValue>,
    signal?: AbortSignal,
  ) => send<T>('POST', path, { body, query, signal }, false),
  put: <T>(path: string, body?: unknown) => send<T>('PUT', path, { body }, false),
  patch: <T>(path: string, body?: unknown) => send<T>('PATCH', path, { body }, false),
  del: <T>(path: string) => send<T>('DELETE', path, {}, false),
};
