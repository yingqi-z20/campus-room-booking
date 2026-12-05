import type { CheckinState } from '@rooms/shared/contracts';
import { expect, it } from 'vitest';
import { checkinView } from '../src/features/mine/checkin.ts';

// Window 14:45–15:15 campus time for a 15:00 booking.
const opensAt = '2026-12-08T06:45:00.000Z';
const closesAt = '2026-12-08T07:15:00.000Z';
const during = Date.parse('2026-12-08T07:05:00.000Z');

function booking(attendance: CheckinState['attendance'], mode: CheckinState['mode'] = 'app') {
  return {
    status: 'approved' as const,
    checkin: { mode, opensAt, closesAt, attendance, checkedInAt: null },
  };
}

it('offers checking in over a no-show marked while the window is open', () => {
  expect(checkinView(booking('no_show'), during)).toBe('open-app');
  expect(checkinView(booking('no_show', 'qr'), during)).toBe('open-qr');
});

it('offers nothing once the window has closed, no-show or not', () => {
  expect(checkinView(booking('no_show'), Date.parse(closesAt))).toBe('closed');
  expect(checkinView(booking('expected'), Date.parse(closesAt))).toBe('closed');
});

it('offers nothing once the attendance is settled otherwise', () => {
  expect(checkinView(booking('checked_in'), during)).toBe('none');
  expect(checkinView(booking('excused'), during)).toBe('none');
});
