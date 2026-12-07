import { overlaps, type Span } from '@rooms/shared';
import type { CalendarBooking } from '@rooms/shared/contracts';
import { useSyncExternalStore } from 'react';
import { onTabStateReset } from '../../lib/tab-state.ts';

/*
 * Whether the week calendar spells out who booked a slot and what for. Off unless asked for:
 * names and purposes on a screen others can see are a choice. Kept for this tab like the
 * booking list, so it lasts from room to room and ends with the session (see lib/tab-state.ts).
 */
const STORAGE_KEY = 'rooms.calendar.details';
const listeners = new Set<() => void>();

function load(): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false; // storage may be unavailable (private mode)
  }
}

let shown = load();

onTabStateReset(() => {
  shown = false;
  for (const listener of listeners) listener();
});

export const calendarDetailsShown = (): boolean => shown;

export function setCalendarDetails(on: boolean): void {
  shown = on;
  try {
    if (on) sessionStorage.setItem(STORAGE_KEY, '1');
    else sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // Not kept for a reload; it still applies now.
  }
  for (const listener of listeners) listener();
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

export const useCalendarDetails = (): boolean =>
  useSyncExternalStore(subscribe, calendarDetailsShown);

/** What the viewer may know about one booking of a slot. */
export interface BookingDetail {
  key: string;
  /** Left out for the viewer's own bookings: the slot already says they are theirs. */
  applicant: { name: string; username: string } | null;
  purpose: string | null;
  attendees: number | null;
}

/**
 * The bookings overlapping `span` that the server described to this viewer: their own, and
 * everyone's in a room they manage. Other people's stay anonymous and are left out.
 */
export function bookingDetails(bookings: readonly CalendarBooking[], span: Span): BookingDetail[] {
  return bookings
    .filter((b) => overlaps(b, span) && b.applicant)
    .map((b) => ({
      key: b.id ?? `${b.start}-${b.end}-${b.applicant?.username}`,
      applicant: b.mine || !b.applicant ? null : b.applicant,
      purpose: b.purpose || null,
      attendees: b.attendees,
    }));
}
