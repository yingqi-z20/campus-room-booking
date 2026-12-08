import type { BookingAttachment, StagedAttachment } from '@rooms/shared/contracts';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable, type Tx } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { AppError } from '../../lib/errors.ts';
import { sha256Hex, uuidv7 } from '../../lib/ids.ts';
import { roomPredicate } from '../access/access.ts';
import { rateCount, rateHit } from '../auth/rate-limit.ts';
import { attachmentName, removeAttachment, storeAttachment } from '../files/attachments.ts';
import { withUploadSlot, type Upload } from '../files/uploads.ts';

export const BOOKING_ATTACHMENT_UPLOADS_PER_DAY = 24;
const DAY_MS = 86_400_000;
const ATTEMPT_WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS_PER_WINDOW = 8;

const uploadLimitError = () =>
  new AppError('ATTACHMENT_UPLOAD_LIMIT', { params: { max: BOOKING_ATTACHMENT_UPLOADS_PER_DAY } });

export const attachmentUrl = (bookingId: string) => `api/v1/bookings/${bookingId}/attachment`;

export function toAttachment(
  bookingId: string,
  name: string | null,
  bytes: number | null,
): BookingAttachment | null {
  return name === null || bytes === null ? null : { name, bytes, url: attachmentUrl(bookingId) };
}

/**
 * Keeps an uploaded file for a booking submission to claim. The file is on disk before
 * its row is visible; a file no submission claims within a day is removed by cleanup.
 */
export async function stageBookingAttachment(
  ctx: AppContext,
  actor: Actor,
  readUpload: () => Promise<Upload>,
): Promise<StagedAttachment> {
  const quotaKey = `booking-attachment:${actor.userId}`;
  if ((await rateCount(ctx.db, quotaKey, DAY_MS)) >= BOOKING_ATTACHMENT_UPLOADS_PER_DAY) {
    throw uploadLimitError();
  }
  // Count starts across API processes, even if the upload disconnects before it is staged.
  const attempts = await rateHit(
    ctx.db,
    `booking-attachment-attempt:${actor.userId}`,
    ATTEMPT_WINDOW_MS,
  );
  if (attempts > MAX_ATTEMPTS_PER_WINDOW) throw new AppError('RATE_LIMITED');
  return withUploadSlot(actor.userId, async () => {
    const upload = await readUpload();
    if (upload.data.length === 0) throw new AppError('BAD_REQUEST');
    const id = uuidv7();
    const name = attachmentName(upload.filename);
    const bytes = upload.data.length;
    const dir = ctx.config.uploads.dir;
    await storeAttachment(dir, id, upload.data);
    const hash = sha256Hex(upload.data);
    let awaitingCommit = false;
    try {
      await ctx.db.tx(async (tx) => {
        awaitingCommit = false;
        // Another upload can take the last slot while this file is being written.
        const staged = await rateHit(tx, quotaKey, DAY_MS);
        if (staged > BOOKING_ATTACHMENT_UPLOADS_PER_DAY) throw uploadLimitError();
        await tx.query(sql`
          insert into files (id, kind, sha256, bytes, name, created_by)
          values (${id}, 'booking_attachment', ${hash}, ${bytes}, ${name}, ${actor.userId})`);
        awaitingCommit = true;
      });
    } catch (err) {
      // A lost COMMIT reply can mean the row exists. Let the worker check before unlinking.
      if (!awaitingCommit) await removeAttachment(dir, id).catch(() => undefined);
      throw err;
    }
    return { id, name, bytes };
  });
}

/**
 * Locks a staged attachment for the submission being written and checks that it may claim
 * it: uploaded by the applicant within the last day and not claimed yet. The caller holds
 * the applicant's lock, so their own submissions cannot claim it at the same time.
 */
export async function claimAttachment(tx: Tx, userId: string, fileId: string): Promise<void> {
  // Cleanup skips a locked file; after cleanup has deleted it, this finds nothing.
  const owned = await tx.one<{ id: string }>(sql`
    select id from files
    where id = ${fileId} and kind = 'booking_attachment' and created_by = ${userId}
    for no key update`);
  if (!owned) throw new AppError('ATTACHMENT_EXPIRED');
  const file = await tx.one<{ id: string }>(sql`
    select f.id from files f
    where f.id = ${fileId} and f.created_at >= app_now() - interval '24 hours'
      and not exists (select 1 from booking_batches bb where bb.attachment_id = f.id)`);
  if (!file) throw new AppError('ATTACHMENT_EXPIRED');
}

/** The attachment of a booking's submission, for its applicant or the room's managers. */
export async function bookingAttachment(
  q: Queryable,
  viewerId: string,
  bookingId: string,
): Promise<{ id: string; name: string }> {
  const file = await q.one<{ id: string; name: string }>(sql`
    select f.id, f.name
    from bookings b
    join booking_batches bb on bb.id = b.batch_id
    join files f on f.id = bb.attachment_id
    join rooms r on r.id = b.room_id
    where b.id = ${bookingId} and (b.user_id = ${viewerId} or ${roomPredicate(viewerId, 'manage')})`);
  if (!file) throw new AppError('NOT_FOUND');
  return file;
}
