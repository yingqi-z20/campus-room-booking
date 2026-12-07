import { z } from 'zod';
import {
  AssistantInfoReply,
  AssistantInfoTurn,
  AssistantListRef,
  MyBookingArgs,
  RatingPreference,
  RoomInfoArgs,
} from './assistant-info.ts';
import { NamedRef } from './auth.ts';
import { Code } from './catalog.ts';
import { Day, Id, LongText, Minute, RequiredText, Text } from './common.ts';
import { RoomSummary } from './rooms.ts';

/** Chat accepts resource questions, personal lookups and searches for bookable times. */
const TurnText = LongText(1000).pipe(z.string().min(1));

export const MAX_KEYWORDS = 5;
/** Words looked for in room names and descriptions ("piano", "quiet"). */
const Keywords = z.array(Text(30).pipe(z.string().min(1))).max(MAX_KEYWORDS);
/** Null for an open-ended search. Older searches only carried keywords. */
export const AssistantResourceTerm = RequiredText(120).nullable().optional();

/**
 * A search the assistant ran earlier and the options it showed. It goes back to the model as
 * a call of its tool with the result, not as text: a model shown answers written as text
 * imitates them and makes rooms up instead of searching again.
 */
export const AssistantSearchTurn = z.object({
  role: z.literal('search'),
  query: RatingPreference.extend({
    day: Day,
    attendees: z.number().int().min(1).max(100_000),
    earliest: Minute,
    latest: Minute,
    duration: z.number().int().min(1).max(1440).nullable(),
    tags: z.array(Code).max(20),
    campus: Code.nullable(),
    resource: AssistantResourceTerm,
    keywords: Keywords.default([]),
  }),
  shown: z.array(z.object({ room: Code, start: Minute, end: Minute })).max(6),
  /** What the assistant said about the options it picked. */
  note: TurnText.optional(),
});
export type AssistantSearchTurn = z.infer<typeof AssistantSearchTurn>;

export const AssistantTurn = z.discriminatedUnion('role', [
  z.object({ role: z.literal('user'), content: TurnText }),
  /** A question the assistant asked back. */
  z.object({ role: z.literal('assistant'), content: TurnText }),
  AssistantSearchTurn,
  AssistantInfoTurn,
]);
export type AssistantTurn = z.input<typeof AssistantTurn>;

export const ASSISTANT_HISTORY_LENGTH = 6;
export const AssistantRequest = z
  .object({
    message: LongText(1000).pipe(z.string().min(1)),
    /** A room choice from a previous card, with that card's other lookup conditions. */
    roomInfo: RoomInfoArgs.optional(),
    /** An explicit request to broaden the name match from a personal booking card. */
    bookingInfo: MyBookingArgs.pick({
      when: true,
      from: true,
      to: true,
      status: true,
      resourceNameContains: true,
    })
      .required({ resourceNameContains: true })
      .optional(),
    /** The earlier turns of this conversation (the last few are used). */
    history: z.array(AssistantTurn).max(8).default([]),
    /** At most the latest earlier list of each personal topic, in display order. */
    earlierLists: z
      .array(AssistantListRef)
      .max(2)
      .refine((lists) => lists.length < 2 || lists[0]?.topic !== lists[1]?.topic)
      .optional(),
  })
  .refine((r) => !(r.roomInfo && r.bookingInfo), { message: 'Choose one lookup' });
export type AssistantRequest = z.input<typeof AssistantRequest>;

export const AssistantQuery = RatingPreference.extend({
  day: Day,
  attendees: z.number().int().min(1).max(100_000),
  /** Earliest start and latest end, minutes from midnight (campus time). */
  earliest: Minute,
  latest: Minute,
  /** Minutes needed in one go; null = one period. */
  duration: z.number().int().min(1).max(1440).nullable(),
  tags: z.array(NamedRef),
  campus: NamedRef.nullable(),
  resource: AssistantResourceTerm,
  /** Rooms whose name or description mentions these come first. */
  keywords: Keywords,
});
export type AssistantQuery = z.infer<typeof AssistantQuery>;

export const AssistantOption = z.object({
  room: z.object({
    id: Id,
    code: z.string(),
    name: z.string(),
    nameEn: z.string().nullable(),
    capacity: z.number().int(),
    floor: z.string().nullable(),
    campus: NamedRef,
    building: NamedRef,
    /** Older conversations were saved before ratings were included. */
    rating: RoomSummary.shape.rating.optional(),
  }),
  day: Day,
  start: Minute,
  end: Minute,
  /** pending = needs approval; auto = confirmed at once. */
  class: z.enum(['pending', 'auto']),
  /** Other people's requests waiting for the same time. */
  competing: z.number().int(),
});
export type AssistantOption = z.infer<typeof AssistantOption>;

export const AssistantClarifyReply = z.object({
  kind: z.literal('clarify'),
  message: z.string().nullable(),
  detail: z
    .discriminatedUnion('reason', [
      z.object({ reason: z.literal('reversedBookingDates'), from: Day, to: Day }),
      z.object({ reason: z.literal('endOfBookings'), lastPage: z.number().int().positive() }),
      z.object({ reason: z.literal('noMatchingBookings') }),
      z.object({ reason: z.literal('endOfNotifications') }),
      z.object({ reason: z.literal('itemOutOfRange'), count: z.number().int().min(0).max(6) }),
    ])
    .optional(),
});
export type AssistantClarifyReply = z.infer<typeof AssistantClarifyReply>;

export const AssistantReply = z.discriminatedUnion('kind', [
  AssistantInfoReply,
  AssistantClarifyReply,
  z.object({
    kind: z.literal('results'),
    query: AssistantQuery,
    /** Best fit first: the model ranked them after reading the rooms' descriptions. */
    options: z.array(AssistantOption),
    /** The model's words on why these fit (plain text), if it gave any. */
    message: z.string().nullable(),
    /** Bookable candidates existed, but neither the model nor the server could confirm a fit. */
    unconfirmed: z.literal(true).optional(),
  }),
]);
export type AssistantReply = z.infer<typeof AssistantReply>;
