import type { ErrorBody } from '@rooms/shared';
import { apiUrl, type QueryValue } from './base.ts';

export const SESSION_PATH = '/auth/session';

type Issue = NonNullable<ErrorBody['error']['issues']>[number];
const fallbackCodes: Partial<Record<number, string>> = {
  0: 'NETWORK',
  401: 'UNAUTHENTICATED',
  404: 'NOT_FOUND',
};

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
    const code = body?.code ?? fallbackCodes[status] ?? 'INTERNAL';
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
let sessionUserId: string | null = null;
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

export function setApiSession(userId: string | null, token: string | null): void {
  sessionUserId = userId;
  csrfToken = token;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, QueryValue>;
  signal?: AbortSignal;
  accept?: string;
  retryOnCsrf?: boolean;
}

async function request(method: Method, url: string, options: RequestOptions): Promise<Response> {
  const userId = sessionUserId;
  const headers: Record<string, string> = { accept: options.accept ?? 'application/json' };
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
    res = await fetch(url, {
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
  if (res.ok) return res;
  let error: Partial<ErrorBody['error']> | null;
  try {
    error = ((await res.json()) as Partial<ErrorBody>).error ?? null;
  } catch {
    error = null;
  }
  const failure = new ApiError(res.status, error);
  // The session read is itself the recovery request. Let its caller handle a gateway error.
  if (method === 'GET' && url === apiUrl(SESSION_PATH, options.query)) throw failure;
  // A stale page (new session, rotated token): fetch a fresh token once and retry.
  if (failure.code === 'CSRF_FAILED' && options.retryOnCsrf !== false && refreshSession) {
    await refreshSession();
    if (userId === sessionUserId) return request(method, url, { ...options, retryOnCsrf: false });
  }
  if (failure.code === 'UNAUTHENTICATED') onSignedOut?.();
  throw failure;
}

async function send<T>(method: Method, path: string, options: RequestOptions): Promise<T> {
  const res = await request(method, apiUrl(path, options.query), options);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export const api = {
  get: <T>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal) =>
    send<T>('GET', path, { query, signal }),
  post: <T>(
    path: string,
    body?: unknown,
    query?: Record<string, QueryValue>,
    signal?: AbortSignal,
  ) => send<T>('POST', path, { body, query, signal }),
  /** Return a CSRF rejection directly so the caller can ask for a fresh confirmation. */
  postOnce: <T>(path: string, body: unknown) => send<T>('POST', path, { body, retryOnCsrf: false }),
  put: <T>(path: string, body?: unknown) => send<T>('PUT', path, { body }),
  patch: <T>(path: string, body?: unknown) => send<T>('PATCH', path, { body }),
  del: <T>(path: string) => send<T>('DELETE', path, {}),
  download: async (url: string, signal: AbortSignal): Promise<Blob> => {
    const res = await request('GET', url, { accept: 'application/octet-stream', signal });
    if (
      res.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !==
      'application/octet-stream'
    ) {
      throw new Error('Unexpected attachment content type');
    }
    return res.blob();
  },
};
