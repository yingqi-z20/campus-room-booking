import type { Locale } from '@rooms/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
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

/** Stop reading a rejected upload, then close the connection once the error has been sent. */
export function closeUnreadUpload(req: FastifyRequest, reply: FastifyReply): void {
  if (req.raw.readableEnded || req.raw.destroyed) return;
  req.raw.unpipe();
  req.raw.pause();
  reply.header('connection', 'close');
  reply.raw.once('finish', () => req.raw.destroy());
}
