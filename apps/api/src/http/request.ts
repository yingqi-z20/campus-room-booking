import type { Locale } from '@rooms/shared';
import type { FastifyRequest } from 'fastify';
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
