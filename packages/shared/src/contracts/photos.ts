import { z } from 'zod';
import { Id } from './common.ts';

export const PhotoMediaType = z.enum(['image/jpeg', 'image/png', 'image/webp']);
export const PHOTO_UPLOAD_FIELD = 'photo';
export const PhotoUploadBody = z
  .object({ [PHOTO_UPLOAD_FIELD]: z.file().describe('JPEG, PNG or WebP photo') })
  .catchall(z.string());

/** URLs relative to the application base, including when mounted at a sub-path. */
export const Photo = z.object({ id: Id, thumb: z.string(), large: z.string() });
export type Photo = z.infer<typeof Photo>;

export const MAX_REVIEW_PHOTOS = 3;
export const ReviewPhotos = z.array(Photo).max(MAX_REVIEW_PHOTOS);
