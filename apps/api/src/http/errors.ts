import type { ErrorBody, ErrorCode } from '@rooms/shared';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  hasZodFastifySchemaValidationErrors,
  isResponseSerializationError,
} from 'fastify-type-provider-zod';
import { AppError } from '../lib/errors.ts';
import { closeUnreadBody, discardRejectedUpload } from './request.ts';

function send(
  reply: FastifyReply,
  req: FastifyRequest,
  status: number,
  code: ErrorCode,
  extra: Omit<ErrorBody['error'], 'code' | 'requestId'> = {},
) {
  const body: ErrorBody = { error: { code, ...extra, requestId: req.id } };
  return reply.status(status).header('cache-control', 'no-store').send(body);
}

function statusCode(err: unknown): number | undefined {
  const s = (err as { statusCode?: unknown }).statusCode;
  return typeof s === 'number' ? s : undefined;
}

export function registerErrorHandling(app: FastifyInstance, maxFileBytes: number): void {
  app.setErrorHandler((err: FastifyError | AppError | Error, req, reply) => {
    // The session queue and body timers can expire in either order.
    if (err instanceof AppError && err.code === 'BUSY') {
      reply.header('retry-after', '1');
      if (req.routeOptions.config.booking && !req.raw.complete) closeUnreadBody(req, reply);
    }
    // onRequest checks can reject an upload before the multipart parser marks the request.
    if (req.mediaType === 'multipart/form-data' && reply.getHeader('connection') !== 'close')
      discardRejectedUpload(req.raw, maxFileBytes);
    if (err instanceof AppError) {
      if (err.status >= 500) req.log.warn({ code: err.code, cause: err.cause }, 'request failed');
      return send(reply, req, err.status, err.code, {
        params: err.params,
        issues: err.issues,
        data: err.data,
      });
    }
    if (hasZodFastifySchemaValidationErrors(err)) {
      return send(reply, req, 400, 'VALIDATION_FAILED', {
        issues: err.validation.map((v) => ({
          path: v.instancePath.replace(/^\//, '').replaceAll('/', '.'),
          code: v.keyword,
          message: v.message,
        })),
      });
    }
    if (isResponseSerializationError(err)) {
      req.log.error({ err, issues: err.cause.issues }, 'response failed its schema');
      return send(reply, req, 500, 'INTERNAL');
    }
    const status = statusCode(err);
    if (status === 429) return send(reply, req, 429, 'RATE_LIMITED');
    if (status === 413) return send(reply, req, 413, 'PAYLOAD_TOO_LARGE');
    if (status === 415) return send(reply, req, 415, 'UNSUPPORTED_MEDIA_TYPE');
    if (status === 404) return send(reply, req, 404, 'NOT_FOUND');
    if (status !== undefined && status >= 400 && status < 500) {
      return send(reply, req, status, 'BAD_REQUEST');
    }
    req.log.error({ err }, 'unhandled error');
    return send(reply, req, 500, 'INTERNAL');
  });
}

export function sendNotFound(req: FastifyRequest, reply: FastifyReply) {
  return send(reply, req, 404, 'NOT_FOUND');
}
