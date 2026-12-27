import type { Locale } from '@rooms/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { IncomingMessage } from 'node:http';
import { AppError } from '../lib/errors.ts';

export interface SessionInfo {
  id: string;
  csrfToken: string;
  method: 'sso' | 'local';
  idToken: string | null;
}

export interface CurrentUser {
  id: string;
  username: string;
  name: string;
  email: string | null;
  departmentId: string | null;
  locale: Locale;
}

export interface Auth {
  session: SessionInfo;
  user: CurrentUser;
}

/** Who performs an operation; recorded in audit entries. */
export interface Actor {
  userId: string;
  ip: string;
  requestId: string;
  locale: Locale;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: Auth | null;
    locale: Locale;
  }
}

export function requireAuth(req: FastifyRequest): Auth {
  if (!req.auth) throw new AppError('UNAUTHENTICATED');
  return req.auth;
}

export function actorOf(req: FastifyRequest): Actor {
  const auth = requireAuth(req);
  return { userId: auth.user.id, ip: req.ip, requestId: req.id, locale: req.locale };
}

/** Discard in-flight bytes after an early rejection so the browser can read its response. */
export function discardRejectedUpload(raw: IncomingMessage, maxFileBytes: number): void {
  if (raw.readableEnded || raw.destroyed) return;
  raw.unpipe();
  let remaining = maxFileBytes + 64 * 1024; // Allow room for multipart headers and boundaries.
  const deadline = setTimeout(() => {
    if (raw.complete) raw.resume();
    else raw.destroy();
  }, 2000).unref();
  const discard = (chunk: Buffer) => {
    remaining -= chunk.length;
    if (remaining < 0 && !raw.complete) raw.pause();
  };
  const cleanup = () => {
    clearTimeout(deadline);
    raw.off('data', discard);
  };
  raw.once('end', cleanup);
  raw.once('close', cleanup);
  // Start consuming before sending the response, or Node will discard the body itself.
  raw.on('data', discard).resume();
}

/** Stop reading a rejected body and close the connection after sending the error. */
export function closeUnreadBody(req: FastifyRequest, reply: FastifyReply): void {
  if (req.raw.readableEnded || req.raw.destroyed) return;
  req.raw.unpipe();
  req.raw.pause();
  reply.header('connection', 'close');
  reply.raw.once('finish', () => req.raw.destroy());
}
