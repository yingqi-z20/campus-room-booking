import { z } from 'zod';
import { BookingRoom } from './bookings.ts';
import {
  CursorQuery,
  cursorPageOf,
  Day,
  Id,
  Instant,
  LongText,
  Minute,
  OptionalText,
  PageQuery,
  pageOf,
  QueryBool,
} from './common.ts';
import { Person } from './rooms.ts';
import { MAX_REVIEW_PHOTOS, ReviewPhotos } from './photos.ts';

export const Score = z.number().int().min(1).max(5);

/** Returned with NOT_FOUND when an eligible booking's review is missing during an edit. */
export const MissingBookingReview = z.object({ reviewDeleted: z.literal(true) });

export const ReviewPhotoIds = z
  .array(Id.toLowerCase())
  .max(MAX_REVIEW_PHOTOS)
  .refine((ids) => new Set(ids).size === ids.length);

/** Reviews are anonymous to other users; the body may be empty. */
const ReviewFields = z.object({
  score: Score,
  body: LongText(1000),
  /** Omit to keep the current photos. An empty list clears them. */
  photoIds: ReviewPhotoIds.optional(),
  /** When replacing photos, detect edits since the client saw this ordered list. */
  expectedPhotoIds: ReviewPhotoIds.optional(),
  /** Increasing sequence within one editor, including retries with a changed draft. */
  editAttempt: z
    .object({ editorId: Id, sequence: z.number().int().positive().max(2_147_483_647) })
    .optional(),
});
export const ReviewInput = ReviewFields.extend({
  body: ReviewFields.shape.body.default(''),
  /** Return the existing review as a conflict when another request already created it. */
  createOnly: z.boolean().optional(),
});
export type ReviewInput = z.input<typeof ReviewInput>;

/** Change only the supplied fields of an existing review. */
export const ReviewPatch = ReviewFields.partial();
export type ReviewPatch = z.input<typeof ReviewPatch>;

/** A room's public reviews: no names. */
export const PublicReview = z.object({
  score: Score,
  body: z.string(),
  photos: ReviewPhotos,
  createdAt: Instant,
  /** The reviewer is the viewer. */
  mine: z.boolean(),
});
export type PublicReview = z.infer<typeof PublicReview>;

export const RoomReviews = cursorPageOf(PublicReview).extend({
  average: z.number().nullable(),
  count: z.number().int(),
  /** Number of visible reviews per score, index 0 = 1 star. */
  histogram: z.array(z.number().int()).length(5),
});
export type RoomReviews = z.infer<typeof RoomReviews>;
export const RoomReviewQuery = CursorQuery;

/** For managers of the room: with the reviewer and moderation state. */
export const AdminReview = z.object({
  bookingId: Id,
  room: BookingRoom,
  day: Day,
  start: Minute,
  end: Minute,
  reviewer: Person,
  score: Score,
  body: z.string(),
  photos: ReviewPhotos,
  hidden: z.boolean(),
  /** The session was recorded as a no-show: the review is not shown or counted (until corrected). */
  noShow: z.boolean(),
  moderation: z
    .object({ note: z.string().nullable(), by: Person.nullable(), at: Instant })
    .nullable(),
  createdAt: Instant,
  updatedAt: Instant,
});
export type AdminReview = z.infer<typeof AdminReview>;

export const AdminReviewQuery = PageQuery.extend({
  roomId: Id.optional(),
  hidden: QueryBool.optional(),
  maxScore: z.coerce.number().int().min(1).max(5).optional(),
});
export const AdminReviewPage = pageOf(AdminReview);
export type AdminReviewPage = z.infer<typeof AdminReviewPage>;

export const ModerateRequest = z.object({
  hidden: z.boolean(),
  note: OptionalText(500),
});
export type ModerateRequest = z.input<typeof ModerateRequest>;
