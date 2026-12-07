import { sql, type Tx } from '../../db/client.ts';
import { AppError } from '../../lib/errors.ts';
import { photoUrls } from '../files/photos.ts';

/** Project photos from the current review (v) without multiplying booking or rating rows. */
export const reviewPhotoIds = sql`array(
  select p.file_id from review_photos p where p.booking_id = v.booking_id order by p.position
) as photo_ids`;

/** Start the cleanup grace period and return the removed IDs in their former display order. */
export async function clearReviewPhotos(tx: Tx, bookingId: string) {
  const removed = await tx.query<{ file_id: string }>(sql`
    with detached as (
      delete from review_photos where booking_id = ${bookingId} returning file_id, position
    ), marked as (
      update files set review_link_changed_at = app_now()
      where id in (select file_id from detached)
    )
    select file_id from detached order by position`);
  return removed.map((row) => row.file_id);
}

/** The caller has locked the booking and upserted its review in this transaction. */
export async function replaceReviewPhotos(
  tx: Tx,
  userId: string,
  bookingId: string,
  ids: string[],
  expectedIds: string[] | undefined,
) {
  const fileIds = sql`${sql.param(ids)}::uuid[]`;
  if (expectedIds !== undefined) {
    // A retry after a lost response is safe if the requested photos are already attached.
    const conflict = await tx.one<{ photo_ids: string[] }>(sql`
      select photo_ids from (select ${reviewPhotoIds} from reviews v where v.booking_id = ${bookingId}) current_review
      where photo_ids <> ${sql.param(expectedIds)}::uuid[] and photo_ids <> ${fileIds}`);
    if (conflict) throw new AppError('CONFLICT', { data: conflict.photo_ids.map(photoUrls) });
  }
  if (ids.length > 0) {
    const allowed = await tx.query<{ id: string }>(sql`
      select f.id from files f
      where f.id = any(${fileIds}) and f.kind = 'review_photo' and f.created_by = ${userId}
        and ((f.pending_review_booking_id = ${bookingId} and f.created_at >= app_now() - interval '1 day')
          or exists (select 1 from review_photos p where p.booking_id = ${bookingId} and p.file_id = f.id))
      order by f.id for update of f`);
    if (allowed.length !== ids.length) {
      const allowedIds = new Set(allowed.map((file) => file.id));
      throw new AppError('INVALID_REFERENCE', { data: ids.filter((id) => !allowedIds.has(id)) });
    }
  }
  const previousPhotoIds = await clearReviewPhotos(tx, bookingId);
  if (ids.length > 0) {
    await tx.query(sql`
      insert into review_photos (booking_id, file_id, position)
      select ${bookingId}, file_id, ord - 1 from unnest(${fileIds}) with ordinality as p(file_id, ord)`);
    await tx.query(sql`
      update files set pending_review_booking_id = null, review_link_changed_at = app_now()
      where id = any(${fileIds}) and pending_review_booking_id = ${bookingId}`);
  }
  return { previousPhotoIds, photoIds: ids };
}
