import { z } from 'zod';
import { AttendanceRecord, Restriction } from './attendance.ts';
import { NamedRef } from './auth.ts';
import { BookingOut, BookingStatus } from './bookings.ts';
import { Code } from './catalog.ts';
import { CursorQuery, Day, Id, RequiredText, Text } from './common.ts';
import { NotificationList } from './notifications.ts';
import { PublicReview, RoomReviews } from './reviews.ts';
import {
  CalendarBooking,
  CalendarDay,
  MAX_ROOM_SEARCH_LENGTH,
  RoomContact,
  RoomDetail,
  RoomPhoto,
} from './rooms.ts';

export const RatingPreference = z.object({
  highestRated: z
    .boolean()
    .optional()
    .describe('Prioritize resources with the highest public rating'),
  minRating: z
    .number()
    .min(1)
    .max(5)
    .optional()
    .describe('Minimum average rating explicitly requested'),
});

const item = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe('Number of an item in the last list of this kind, for a follow-up');
export const RoomInfoArgs = RatingPreference.extend({
  resources: z
    .array(RequiredText(MAX_ROOM_SEARCH_LENGTH))
    .max(6)
    .default([])
    .describe(
      'Names or codes, in display order for comparisons. Use the codes from earlier results for references such as the first room.',
    ),
  sections: z
    .array(z.enum(['details', 'rating', 'reviews', 'rules', 'calendar', 'contacts', 'photos']))
    .min(1)
    .max(7)
    .default(['details'])
    .describe(
      'Use reviews for score distribution and comments, rules for booking and check-in policies, and contacts or photos for site cards',
    ),
  campus: RequiredText(120).optional(),
  building: RequiredText(120).optional(),
  department: RequiredText(120).optional(),
  attendees: z.number().int().min(1).max(100_000).optional().describe('Required capacity'),
  tags: z.array(Code).max(20).optional().describe('Required amenity codes from the catalog'),
  from: Day.optional().describe('First campus day when asking about a calendar'),
  days: z.number().int().min(1).max(7).optional(),
});
export const MyBookingArgs = z.object({
  when: z.enum(['upcoming', 'past', 'all']).optional(),
  from: Day.optional(),
  to: Day.optional(),
  resource: RequiredText(120).optional(),
  resourceNameContains: RequiredText(120)
    .optional()
    .describe(
      'Use instead of resource only when explicitly asked to include names containing this text',
    ),
  status: z.array(BookingStatus).max(6).optional(),
  item,
  page: z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .optional()
    .describe('For another page of the last booking list, supply only the page number'),
});
export const MyNotificationArgs = z.object({
  unread: z.boolean().optional(),
  item,
  older: z
    .boolean()
    .optional()
    .describe('Continue after the last displayed page of my notifications'),
});
export const MyAttendanceArgs = z.object({});
export const AssistantInfoQuery = z.discriminatedUnion('topic', [
  RoomInfoArgs.extend({ topic: z.literal('rooms') }),
  MyBookingArgs.extend({ topic: z.literal('bookings') }),
  MyAttendanceArgs.extend({ topic: z.literal('attendance') }),
  MyNotificationArgs.extend({ topic: z.literal('notifications') }),
]);
export type AssistantInfoQuery = z.infer<typeof AssistantInfoQuery>;

export const AssistantInfoRoom = RoomDetail.pick({
  id: true,
  code: true,
  name: true,
  nameEn: true,
  campus: true,
  building: true,
  floor: true,
  capacity: true,
  department: true,
  tags: true,
  description: true,
  descriptionEn: true,
  rating: true,
  rules: true,
  checkin: true,
}).extend({
  contacts: z.array(RoomContact).optional(),
  photos: z.array(RoomPhoto).optional(),
  reviews: RoomReviews.pick({ histogram: true })
    .extend({
      items: z.array(PublicReview.pick({ score: true, body: true, createdAt: true })),
    })
    .optional(),
  calendar: z
    .array(
      CalendarDay.omit({ bookings: true }).extend({
        bookings: z.array(CalendarBooking.pick({ start: true, end: true, status: true })),
      }),
    )
    .optional(),
});
export type AssistantInfoRoom = z.infer<typeof AssistantInfoRoom>;
export const AssistantBooking = BookingOut.pick({
  id: true,
  room: true,
  day: true,
  start: true,
  end: true,
  status: true,
  attendees: true,
  purpose: true,
  outcome: true,
  checkin: true,
});
export const AssistantAttendance = AttendanceRecord.extend({
  /** Older replies saved in this tab have only the recent history. */
  allTime: AttendanceRecord.shape.allTime.optional(),
  restrictions: z.array(
    Restriction.pick({
      source: true,
      startsAt: true,
      endsAt: true,
      active: true,
      note: true,
    }).extend({
      lifted: Restriction.shape.lifted.unwrap().pick({ at: true, note: true }).nullable(),
    }),
  ),
});
const locationField = z.enum(['campus', 'building', 'department']);
export const AssistantFacts = z.discriminatedUnion('topic', [
  z.object({
    topic: z.literal('rooms'),
    sections: RoomInfoArgs.shape.sections,
    items: z.array(AssistantInfoRoom),
    /** More matching resources exist than the card can display. */
    hasMore: z.boolean().optional(),
    /** Resolved filters for continuing this lookup in the directory. */
    directoryFilters: z
      .object({
        campusId: Id.optional(),
        buildingId: Id.optional(),
        departmentId: Id.optional(),
        tagIds: z.array(Id).max(20).optional(),
        minCapacity: RoomInfoArgs.shape.attendees,
        minRating: RatingPreference.shape.minRating,
        /** Terms with additional ranked results, each continued separately. */
        terms: RoomInfoArgs.shape.resources.removeDefault().optional(),
      })
      .optional(),
    location: z
      .object({
        field: locationField,
        term: z.string(),
        matches: z.array(NamedRef.extend({ campus: NamedRef.nullable() })),
        hasMore: z.boolean(),
      })
      .optional(),
    /** Unresolved search terms with alternative resources, or an empty list for no match. */
    choices: z.array(
      z.object({ term: z.string(), matches: z.array(NamedRef), hasMore: z.boolean().optional() }),
    ),
  }),
  z.object({
    topic: z.literal('bookings'),
    items: z.array(AssistantBooking),
    total: z.number().int(),
    page: z.number().int(),
    broaderName: z.string().optional(),
  }),
  AssistantAttendance.extend({ topic: z.literal('attendance') }),
  NotificationList.extend({
    topic: z.literal('notifications'),
  }),
]);
export type AssistantFacts = z.infer<typeof AssistantFacts>;

/** Only query conditions and ordered references cross turns. Card contents stay in the browser. */
export const AssistantInfoTurn = z.object({
  role: z.literal('info'),
  query: AssistantInfoQuery,
  shown: z.array(z.object({ id: Id, room: Code.optional() })).max(36),
  /** Alternatives in card order, with codes in display order within each search term. */
  roomChoices: z
    .array(z.object({ term: Text(MAX_ROOM_SEARCH_LENGTH), codes: z.array(Code).max(6) }))
    .max(6)
    .optional(),
  locationChoices: z
    .object({
      field: locationField,
      matches: z.array(z.object({ code: Code, campus: Code.optional() })).max(6),
    })
    .optional(),
  broaderName: MyBookingArgs.shape.resourceNameContains,
  nextCursor: CursorQuery.shape.cursor,
});

/** A personal list still on screen whose original turn is outside the chat history window. */
const listIds = z.array(Id).max(6);
export const AssistantListRef = z.discriminatedUnion('topic', [
  MyBookingArgs.omit({ item: true }).extend({ topic: z.literal('bookings'), ids: listIds }),
  z.object({
    topic: z.literal('notifications'),
    ids: listIds,
    unread: MyNotificationArgs.shape.unread,
    nextCursor: CursorQuery.shape.cursor,
  }),
]);
export type AssistantListRef = z.infer<typeof AssistantListRef>;

export const AssistantInfoReply = z.object({
  kind: z.literal('info'),
  query: AssistantInfoQuery,
  facts: AssistantFacts,
  message: z.string().nullable(),
});
