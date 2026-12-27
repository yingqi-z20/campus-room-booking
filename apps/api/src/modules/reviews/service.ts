import type {
  AdminReview,
  AdminReviewQuery,
  ModerateRequest,
  PublicReview,
  ReviewInput,
  ReviewPatch,
  RoomReviewQuery,
  RoomReviews,
} from '@rooms/shared/contracts';
import type { SQL } from 'drizzle-orm';
import type { z } from 'zod';
import type { AppContext } from '../../context.ts';
import { sql, type Queryable } from '../../db/client.ts';
import type { Actor } from '../../http/request.ts';
import { beforeCursor, cursorTimestamp, encodeCursor } from '../../lib/cursor.ts';
import { AppError } from '../../lib/errors.ts';
import { assertRoomAccess, recheckRoomAccess, roomPredicate } from '../access/access.ts';
import { audit } from '../audit/audit.ts';
import { rateHit } from '../auth/rate-limit.ts';
import { getBooking } from '../bookings/queries.ts';
import { photoUrls, storePhotoUpload } from '../files/photos.ts';
import { clearReviewPhotos, replaceReviewPhotos, reviewPhotoIds } from './photos.ts';
import { visibleReview } from './visible.ts';

export const REVIEW_PHOTO_UPLOADS_PER_DAY = 24;

async function reviewableBooking(q: Queryable, userId: string, bookingId: string, lock: boolean) {
  const b = await q.one<{
    user_id: string;
    room_id: string;
    department_id: string;
    status: string;
    ended: boolean;
    attendance: string | null;
  }>(sql`
    select b.user_id, b.room_id, r.department_id, b.status, b.ends_at <= app_now() as ended,
           b.attendance
    from bookings b join rooms r on r.id = b.room_id
    where b.id = ${bookingId} ${lock ? sql`for no key update of b` : sql``}`);
  if (!b || b.user_id !== userId) throw new AppError('NOT_FOUND');
  if (b.status !== 'approved' || !b.ended || b.attendance === 'no_show') {
    throw new AppError('REVIEW_NOT_ALLOWED');
  }
  return b;
}

export async function stageReviewPhoto(
  ctx: AppContext,
  actor: Actor,
  bookingId: string,
  readUpload: () => Promise<Buffer>,
) {
  await reviewableBooking(ctx.db, actor.userId, bookingId, false);
  const id = await storePhotoUpload(ctx, actor, 'review_photo', readUpload, {
    reserveQuota: () =>
      ctx.db.tx(async (tx) => {
        const attempts = await rateHit(tx, `review-photo:${actor.userId}`, 86_400_000);
        if (attempts > REVIEW_PHOTO_UPLOADS_PER_DAY) {
          throw new AppError('REVIEW_PHOTO_UPLOAD_LIMIT', {
            params: { max: REVIEW_PHOTO_UPLOADS_PER_DAY },
          });
        }
      }),
    link: async (tx, fileId) => {
      await reviewableBooking(tx, actor.userId, bookingId, true);
      await tx.query(
        sql`update files set pending_review_booking_id = ${bookingId} where id = ${fileId}`,
      );
    },
  });
  return { id };
}

/**
 * Reviews a session that took place: approved, ended, and not a no-show. One review per
 * booking; the applicant may edit it (a hidden review stays hidden, and cannot be deleted).
 */
export async function saveReview(
  ctx: AppContext,
  actor: Actor,
  bookingId: string,
  input:
    | (z.output<typeof ReviewInput> & { method: 'PUT' })
    | (z.output<typeof ReviewPatch> & { method: 'PATCH' }),
) {
  return ctx.db.tx(async (tx) => {
    const b = await reviewableBooking(tx, actor.userId, bookingId, true);
    if (input.editAttempt) {
      // A retry can reach the booking lock before the request whose response was lost.
      // Record even a no-op save, and roll this advance back if validation or the write fails.
      const { editorId, sequence } = input.editAttempt;
      const advanced = await tx.exec(sql`
        insert into review_edit_attempts (booking_id, editor_id, sequence)
        values (${bookingId}, ${editorId}, ${sequence})
        on conflict (booking_id, editor_id) do update set sequence = excluded.sequence
        where review_edit_attempts.sequence < excluded.sequence`);
      if (!advanced) {
        const booking = await getBooking(tx, actor.userId, bookingId);
        const { review } = booking;
        if (!review) throw new AppError('NOT_FOUND', { data: { reviewDeleted: true } });
        if (input.method === 'PUT' && input.createOnly) {
          throw new AppError('CONFLICT', { data: review });
        }
        return booking;
      }
    }
    const write =
      input.method === 'PATCH'
        ? sql`update reviews set score = coalesce(${input.score ?? null}, score),
                              body = coalesce(${input.body ?? null}, body)
            where booking_id = ${bookingId}
            returning false as created, score`
        : sql`insert into reviews (booking_id, user_id, room_id, score, body)
            values (${bookingId}, ${actor.userId}, ${b.room_id}, ${input.score}, ${input.body})
            on conflict (booking_id) ${input.createOnly ? sql`do nothing` : sql`do update set score = excluded.score, body = excluded.body`}
            returning (xmax = 0) as created, score`;
    const saved = await tx.one<{ created: boolean; score: number }>(write);
    if (!saved) {
      if (input.method === 'PUT') {
        const { review } = await getBooking(tx, actor.userId, bookingId);
        throw new AppError('CONFLICT', { data: review });
      }
      throw new AppError('NOT_FOUND', { data: { reviewDeleted: true } });
    }
    const photoChange =
      input.photoIds === undefined
        ? undefined
        : await replaceReviewPhotos(
            tx,
            actor.userId,
            bookingId,
            input.photoIds,
            input.expectedPhotoIds,
          );
    await audit(tx, actor, {
      action: saved.created ? 'review.create' : 'review.update',
      targetType: 'booking',
      targetId: bookingId,
      roomId: b.room_id,
      departmentId: b.department_id,
      data: { score: saved.score, ...photoChange },
    });
    return getBooking(tx, actor.userId, bookingId);
  });
}

/**
 * Deletes the applicant's own review. A hidden one stays on record: deleting it and writing
 * a new one would publish the author's words again without a manager looking at them.
 */
export async function deleteReview(ctx: AppContext, actor: Actor, bookingId: string) {
  await ctx.db.tx(async (tx) => {
    const review = await tx.one<{ room_id: string; hidden: boolean }>(sql`
      select room_id, hidden from reviews
      where booking_id = ${bookingId} and user_id = ${actor.userId} for update`);
    if (!review) throw new AppError('NOT_FOUND');
    if (review.hidden) throw new AppError('REVIEW_HIDDEN');
    const previousPhotoIds = await clearReviewPhotos(tx, bookingId);
    await tx.query(sql`delete from reviews where booking_id = ${bookingId}`);
    await audit(tx, actor, {
      action: 'review.delete',
      targetType: 'booking',
      targetId: bookingId,
      roomId: review.room_id,
      data: { previousPhotoIds, photoIds: [] },
    });
  });
}

/** Visible reviews of a room, newest first, without names. */
export async function roomReviews(
  q: Queryable,
  viewerId: string,
  roomId: string,
  query: z.output<typeof RoomReviewQuery>,
): Promise<RoomReviews> {
  const room = await q.one<{ id: string }>(sql`select id from rooms where id = ${roomId}`);
  if (!room) throw new AppError('NOT_FOUND');
  const source = sql`from reviews v where v.room_id = ${roomId} and ${visibleReview('v')}`;
  const before = beforeCursor(query.cursor, sql`v.created_at`, sql`v.booking_id`, source);
  const [rows, stats] = await Promise.all([
    q.query<{
      booking_id: string;
      score: number;
      body: string;
      created_at: Date;
      cursor_at: string;
      mine: boolean;
      photo_ids: string[];
    }>(sql`
      select v.booking_id, v.score, v.body, v.created_at, ${cursorTimestamp(sql`v.created_at`)} as cursor_at,
             v.user_id = ${viewerId} as mine, ${reviewPhotoIds}
      ${source} ${before}
      order by v.created_at desc, v.booking_id desc limit ${query.limit + 1}`),
    q.query<{ score: number; n: number }>(sql`
      select v.score, count(*) as n ${source}
      group by v.score`),
  ]);
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  const histogram = [1, 2, 3, 4, 5].map((s) => stats.find((x) => x.score === s)?.n ?? 0);
  const count = histogram.reduce((a, b) => a + b, 0);
  const sum = histogram.reduce((a, n, i) => a + n * (i + 1), 0);
  return {
    items: page.map((r): PublicReview => ({
      score: r.score,
      body: r.body,
      photos: r.photo_ids.map(photoUrls),
      createdAt: r.created_at.toISOString(),
      mine: r.mine,
    })),
    nextCursor:
      rows.length > query.limit && last ? encodeCursor(last.cursor_at, last.booking_id) : null,
    // Scale the integer total before division so an exact tie such as 169/40 rounds up to 4.23.
    average: count > 0 ? Math.round((sum * 100) / count) / 100 : null,
    count,
    histogram,
  };
}

interface AdminRow {
  booking_id: string;
  photo_ids: string[];
  room: AdminReview['room'];
  day: string;
  start_min: number;
  end_min: number;
  reviewer: AdminReview['reviewer'];
  score: number;
  body: string;
  hidden: boolean;
  no_show: boolean;
  moderation_note: string | null;
  moderated_by: AdminReview['reviewer'] | null;
  moderated_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const ADMIN_SELECT = sql`
  select v.booking_id, ${reviewPhotoIds},
         json_build_object('id', r.id, 'code', r.code, 'name', r.name, 'nameEn', r.name_en) as room,
         b.day, b.start_min, b.end_min,
         json_build_object('id', u.id, 'name', u.name, 'username', u.username) as reviewer,
         v.score, v.body, v.hidden, coalesce(b.attendance = 'no_show', false) as no_show,
         v.moderation_note,
         (select json_build_object('id', m.id, 'name', m.name, 'username', m.username)
            from users m where m.id = v.moderated_by) as moderated_by,
         v.moderated_at, v.created_at, v.updated_at
  from reviews v
  join bookings b on b.id = v.booking_id
  join rooms r on r.id = v.room_id
  join users u on u.id = v.user_id`;

function toAdmin(r: AdminRow): AdminReview {
  return {
    bookingId: r.booking_id,
    room: r.room,
    day: r.day,
    start: r.start_min,
    end: r.end_min,
    reviewer: r.reviewer,
    score: r.score,
    body: r.body,
    photos: r.photo_ids.map(photoUrls),
    hidden: r.hidden,
    noShow: r.no_show,
    moderation: r.moderated_at
      ? { note: r.moderation_note, by: r.moderated_by, at: r.moderated_at.toISOString() }
      : null,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  };
}

/** Reviews of rooms the viewer manages. */
export async function adminReviews(
  q: Queryable,
  viewerId: string,
  query: z.output<typeof AdminReviewQuery>,
) {
  const where: SQL[] = [roomPredicate(viewerId, 'manage')];
  if (query.roomId) where.push(sql`v.room_id = ${query.roomId}`);
  if (query.hidden !== undefined) where.push(sql`v.hidden = ${query.hidden}`);
  if (query.maxScore) where.push(sql`v.score <= ${query.maxScore}`);
  // As with booking lists: pick the page from the reviews alone, count separately, then
  // load the page's details.
  const matching = sql`from reviews v join rooms r on r.id = v.room_id
    where ${sql.join(where, sql` and `)}`;
  const order = sql`order by v.created_at desc, v.booking_id desc`;
  const [ids, count] = await Promise.all([
    q.query<{ booking_id: string }>(sql`
      select v.booking_id ${matching} ${order}
      limit ${query.pageSize} offset ${(query.page - 1) * query.pageSize}`),
    q.one<{ total: number }>(sql`select count(*)::int as total ${matching}`),
  ]);
  const rows = ids.length
    ? await q.query<AdminRow>(sql`
        ${ADMIN_SELECT}
        where v.booking_id = any(${sql.param(ids.map((r) => r.booking_id))}::uuid[]) ${order}`)
    : [];
  return {
    items: rows.map(toAdmin),
    total: count?.total ?? 0,
    page: query.page,
    pageSize: query.pageSize,
  };
}

/** Hides or shows a review (managers of the room); the note stays internal. */
export async function moderateReview(
  ctx: AppContext,
  actor: Actor,
  bookingId: string,
  input: z.output<typeof ModerateRequest>,
): Promise<AdminReview> {
  return ctx.db.tx(async (tx) => {
    const room = await tx.one<{ id: string; department_id: string }>(sql`
      select r.id, r.department_id from rooms r join reviews v on v.room_id = r.id
      where v.booking_id = ${bookingId} for share of r`);
    if (!room) throw new AppError('NOT_FOUND');
    await assertRoomAccess(tx, actor.userId, [room.id], 'manage');
    const updated = await tx.exec(sql`
      update reviews set hidden = ${input.hidden}, moderation_note = ${input.note},
        moderated_by = ${actor.userId}, moderated_at = app_now()
      where booking_id = ${bookingId} and room_id = ${room.id}`);
    if (!updated) throw new AppError('NOT_FOUND');
    await audit(tx, actor, {
      action: input.hidden ? 'review.hide' : 'review.show',
      targetType: 'booking',
      targetId: bookingId,
      roomId: room.id,
      departmentId: room.department_id,
      data: { note: input.note },
    });
    const row = await tx.one<AdminRow>(sql`${ADMIN_SELECT} where v.booking_id = ${bookingId}`);
    if (!row) throw new AppError('NOT_FOUND');
    await recheckRoomAccess(tx, actor.userId, [room.id], 'manage');
    return toAdmin(row);
  });
}
