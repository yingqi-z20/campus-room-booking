import type { ErrorCode } from '@rooms/shared';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { AppError } from '../../lib/errors.ts';

const MAX_BUFFERED_UPLOADS = 4;
const MAX_UPLOADS_PER_USER = 2;
const UPLOAD_READ_TIMEOUT_MS = 120_000;
// One entry per reservation, including concurrent uploads by the same user.
const uploadOwners: string[] = [];

export interface Upload {
  data: Buffer;
  /** As the client named it; never used as a path. */
  filename: string;
}

export interface UploadOptions {
  /** Checks the declared type of the file part before reading it, and throws `invalid` if it fails. */
  accept?: { test: (mimetype: string) => boolean; invalid: ErrorCode };
  /** Thrown when the whole form is not read within two minutes. */
  timeout: ErrorCode;
}

async function readParts(req: FastifyRequest, accept: UploadOptions['accept']): Promise<Upload> {
  let upload: Upload | undefined;
  // Consume the whole form so the configured one-file and field limits also apply after the file.
  for await (const part of req.files()) {
    if (accept && !accept.test(part.mimetype)) {
      part.file.resume();
      throw new AppError(accept.invalid);
    }
    // An application/octet-stream part may arrive without a filename.
    upload = { data: await part.toBuffer(), filename: part.filename ?? '' };
  }
  if (!upload) throw new AppError('BAD_REQUEST');
  return upload;
}

/** Reads the one file of a multipart form into memory (at most UPLOAD_MAX_MB). */
export async function uploadedFile(
  req: FastifyRequest,
  reply: FastifyReply,
  options: UploadOptions,
): Promise<Upload> {
  if (!req.isMultipart()) throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  if (req.raw.destroyed) throw new AppError('BAD_REQUEST');
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    deadline.reject(new AppError(options.timeout));
  }, UPLOAD_READ_TIMEOUT_MS).unref();
  try {
    return await Promise.race([readParts(req, options.accept), deadline.promise]);
  } catch (error) {
    if (!req.raw.readableEnded && !req.raw.destroyed) {
      // Stop parsing before releasing the reader's reservation. Flush the error before closing.
      req.raw.unpipe();
      req.raw.pause();
      reply.header('connection', 'close');
      reply.raw.once('finish', () => req.raw.destroy());
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Bounds the uploads this process buffers in memory: a few at a time in all, fewer per
 * user. Photos and booking attachments share the slots.
 */
export async function withUploadSlot<T>(userId: string, run: () => Promise<T>): Promise<T> {
  if (uploadOwners.length >= MAX_BUFFERED_UPLOADS) throw new AppError('BUSY');
  if (uploadOwners.filter((owner) => owner === userId).length >= MAX_UPLOADS_PER_USER) {
    throw new AppError('RATE_LIMITED');
  }
  uploadOwners.push(userId);
  try {
    return await run();
  } finally {
    uploadOwners.splice(uploadOwners.indexOf(userId), 1);
  }
}
