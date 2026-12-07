import { PhotoMediaType, type Photo } from '@rooms/shared/contracts';
import type { FastifyRequest } from 'fastify';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { uuidv7 } from '../../lib/ids.ts';
import { roomPredicate } from '../access/access.ts';
import { visibleReview } from '../reviews/visible.ts';
import { processPhoto, removeImage, storeImage } from './images.ts';

type PhotoKind = 'room_photo' | 'review_photo';
const MAX_CONCURRENT_PHOTO_CONVERSIONS = 2;
let processingPhotos = 0;

function assertPhotoCapacity() {
  if (processingPhotos >= MAX_CONCURRENT_PHOTO_CONVERSIONS) throw new AppError('BUSY');
}

export const photoUrls = (id: string): Photo => ({
  id,
  thumb: `api/v1/files/${id}/thumb.webp`,
  large: `api/v1/files/${id}/large.webp`,
});

export async function uploadedImage(req: FastifyRequest): Promise<Buffer> {
  if (!req.isMultipart()) throw new AppError('UNSUPPORTED_MEDIA_TYPE');
  // Reject before buffering when already full. A slow upload does not reserve a slot.
  assertPhotoCapacity();
  let image: Buffer | undefined;
  // Consume the whole form so the configured one-file and field limits also apply after the photo.
  for await (const part of req.files()) {
    if (!PhotoMediaType.safeParse(part.mimetype).success) {
      part.file.resume();
      throw new AppError('INVALID_IMAGE');
    }
    image = await part.toBuffer();
  }
  if (!image) throw new AppError('BAD_REQUEST');
  return image;
}

async function processUpload(upload: Buffer, reserveQuota?: () => Promise<void>) {
  // Other uploads may have started while this body was being read and checked.
  assertPhotoCapacity();
  processingPhotos++;
  try {
    await reserveQuota?.();
    return await processPhoto(upload);
  } finally {
    processingPhotos--;
  }
}

/** Encode before locking the room or booking. Both variants are on disk before the file row is visible. */
export async function storePhotoUpload(
  ctx: AppContext,
  actor: Actor,
  kind: PhotoKind,
  upload: Buffer,
  options: {
    reserveQuota?: () => Promise<void>;
    link: (tx: Tx, fileId: string) => Promise<void>;
  },
): Promise<string> {
  const image = await processUpload(upload, options.reserveQuota);
  const id = uuidv7();
  const dir = ctx.config.uploads.dir;
  try {
    await storeImage(dir, id, image);
    await ctx.db.tx(async (tx) => {
      await tx.query(sql`
        insert into files (id, kind, sha256, width, height, bytes, created_by)
        values (${id}, ${kind}, ${image.sha256}, ${image.width}, ${image.height},
                ${image.variants.large.length}, ${actor.userId})`);
      await options.link(tx, id);
    });
  } catch (err) {
    await removeImage(dir, id);
    throw err;
  }
  return id;
}

/** Check current visibility before opening either variant, even for a previously issued URL. */
export async function authorizePhotoRead(q: Queryable, viewerId: string, fileId: string) {
  const file = await q.one<{ kind: PhotoKind }>(sql`
    select f.kind from files f where f.id = ${fileId} and
      (f.kind = 'room_photo' or (f.kind = 'review_photo' and exists (
        select 1 from review_photos p
        join reviews v on v.booking_id = p.booking_id
        join bookings b on b.id = v.booking_id
        join rooms r on r.id = v.room_id
        where p.file_id = f.id and
          (${visibleReview('v', 'b')} or v.user_id = ${viewerId} or ${roomPredicate(viewerId, 'manage')})
      )))`);
  if (!file) throw new AppError('NOT_FOUND');
  return file.kind;
}
