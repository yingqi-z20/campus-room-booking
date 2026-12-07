import { aligned, overlaps, type Span } from '@rooms/shared';
import type { CalendarBooking, CalendarDay } from '@rooms/shared/contracts';

type Slot = CalendarDay['slots'][number];

interface SlotItem extends Span {
  kind: 'slot';
  slot: Slot;
  bookings: CalendarBooking[];
  /** Off-schedule bookings that affect whether the whole slot can be picked. */
  conflicts: CalendarBooking[];
}

interface RetainedItem extends Span {
  kind: 'retained';
  /** Reservations with exactly these times, displayed together. */
  bookings: CalendarBooking[];
}

export type DayItem = SlotItem | RetainedItem;

interface DayGroup extends Span {
  items: DayItem[];
}

/** A booking that no longer matches the timetable keeps its own card and time boundaries. */
export function dayItems(day: Pick<CalendarDay, 'slots' | 'bookings'>): DayItem[] {
  const slots: SlotItem[] = day.slots.map((slot) => ({
    kind: 'slot',
    start: slot.start,
    end: slot.end,
    slot,
    bookings: [],
    conflicts: [],
  }));
  const retained = new Map<string, RetainedItem>();
  for (const booking of day.bookings) {
    const onSchedule = aligned(day.slots, booking.start, booking.end);
    for (const item of slots) {
      if (overlaps(item, booking)) {
        (onSchedule ? item.bookings : item.conflicts).push(booking);
      }
    }
    if (!onSchedule) {
      const key = `${booking.start}-${booking.end}`;
      const item = retained.get(key);
      if (item) item.bookings.push(booking);
      else
        retained.set(key, {
          kind: 'retained',
          start: booking.start,
          end: booking.end,
          bookings: [booking],
        });
    }
  }
  return [...slots, ...retained.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** Only overlapping cards need to share the width of a day. The input is in start-time order. */
export function overlapGroups(items: readonly DayItem[]): DayGroup[] {
  const groups: DayGroup[] = [];
  for (const item of items) {
    const group = groups.at(-1);
    if (group && item.start < group.end) {
      group.end = Math.max(group.end, item.end);
      group.items.push(item);
    } else {
      groups.push({ start: item.start, end: item.end, items: [item] });
    }
  }
  return groups;
}

/**
 * The times at which any stretch of the week starts or ends, in order. They are the lines
 * between the rows that the days of a week share: a stretch lies between the line of its
 * start and the line of its end, so the same time is at the same height in every day.
 */
export function timeLines(days: readonly (readonly Span[])[]): number[] {
  const times = new Set<number>();
  for (const day of days) {
    for (const item of day) times.add(item.start).add(item.end);
  }
  return [...times].sort((a, b) => a - b);
}

/** The rows a stretch covers, as a CSS `grid-row` value (lines count from 1). */
export function rowsOf(lines: readonly number[], span: Span): string {
  return `${lines.indexOf(span.start) + 1} / ${lines.indexOf(span.end) + 1}`;
}
