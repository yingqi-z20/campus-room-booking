import type { CalendarBooking } from '@rooms/shared/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookingDetails,
  calendarDetailsShown,
  setCalendarDetails,
} from '../src/features/rooms/calendar-details.ts';
import { resetTabState } from '../src/lib/tab-state.ts';

const booking = (over: Partial<CalendarBooking>): CalendarBooking => ({
  id: null,
  start: 480,
  end: 570,
  status: 'approved',
  mine: false,
  applicant: null,
  purpose: null,
  attendees: null,
  ...over,
});

describe('booking details of a slot', () => {
  const li = { id: 'u-li', name: '李四', username: 'li4' };
  const me = { id: 'u-me', name: '张三', username: 'zhang3' };

  it("leaves out bookings the server kept anonymous and those outside the slot's time", () => {
    const bookings = [
      booking({}),
      booking({ id: 'b-later', start: 570, end: 660, applicant: li, purpose: '讲座' }),
    ];
    expect(bookingDetails(bookings, { start: 480, end: 570 })).toEqual([]);
  });

  it('names other applicants, and gives only purpose and headcount for my own', () => {
    const bookings = [
      booking({ id: 'b-1', status: 'pending', applicant: li, purpose: '讲座', attendees: 20 }),
      booking({
        id: 'b-2',
        status: 'pending',
        mine: true,
        applicant: me,
        purpose: '组会',
        attendees: 5,
      }),
    ];
    expect(bookingDetails(bookings, { start: 480, end: 570 })).toEqual([
      {
        key: 'b-1',
        applicant: li,
        purpose: '讲座',
        attendees: 20,
      },
      { key: 'b-2', applicant: null, purpose: '组会', attendees: 5 },
    ]);
  });
});

describe('the choice to show booking details', () => {
  const items = new Map<string, string>();
  beforeEach(() => {
    items.clear();
    vi.stubGlobal('sessionStorage', {
      get length() {
        return items.size;
      },
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (key: string) => items.get(key) ?? null,
      setItem: (key: string, value: string) => void items.set(key, value),
      removeItem: (key: string) => void items.delete(key),
    });
  });
  afterEach(() => {
    setCalendarDetails(false);
    vi.unstubAllGlobals();
  });

  it('is off until asked for, and kept in the tab', () => {
    expect(calendarDetailsShown()).toBe(false);
    setCalendarDetails(true);
    expect(calendarDetailsShown()).toBe(true);
    expect(items.get('rooms.calendar.details')).toBe('1');
    setCalendarDetails(false);
    expect(items.has('rooms.calendar.details')).toBe(false);
  });

  it('ends when the tab changes hands', () => {
    setCalendarDetails(true);
    resetTabState();
    expect(calendarDetailsShown()).toBe(false);
    expect(items.has('rooms.calendar.details')).toBe(false);
  });
});
