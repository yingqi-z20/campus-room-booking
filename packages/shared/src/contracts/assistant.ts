import { z } from 'zod';
import { NamedRef } from './auth.ts';
import { Code } from './catalog.ts';
import { Day, Id, LongText, Minute, RequiredText, Text } from './common.ts';

/**
 * The booking assistant turns a request in plain words into a room search. A language
 * model reads the request and then the descriptions of the rooms that are free, to pick the
 * best fits; which rooms and times are free comes from the same rules as a booking
 * preview, and nothing is booked without the person's own confirmation.
 */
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
  query: z.object({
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
]);
export type AssistantTurn = z.input<typeof AssistantTurn>;

export const AssistantRequest = z.object({
  message: LongText(1000).pipe(z.string().min(1)),
  /** The earlier turns of this conversation (the last few are used). */
  history: z.array(AssistantTurn).max(8).default([]),
});
export type AssistantRequest = z.input<typeof AssistantRequest>;

export const AssistantQuery = z.object({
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

export const AssistantReply = z.discriminatedUnion('kind', [
  /** The model asks for more details (its own words, plain text) or could not tell. */
  z.object({ kind: z.literal('clarify'), message: z.string().nullable() }),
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
