import type { CalendarBooking } from '@rooms/shared/contracts';
import { describe, expect, it, vi } from 'vitest';
import {
  dayItems,
  overlapGroups,
  rowsOf,
  timeLines,
} from '../src/features/rooms/calendar-layout.ts';

vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { slotState } = await import('../src/features/rooms/week-calendar.tsx');

const slot = (start: number, end: number) => ({ start, end, label: '' });
const booking = (start: number, end: number, id: string): CalendarBooking => ({
  id,
  start,
  end,
  status: 'pending',
  mine: false,
  applicant: null,
  purpose: null,
  attendees: null,
});

describe('rows shared by the days of a week', () => {
  it('puts a later opening below the earlier one instead of beside it', () => {
    const friday = dayItems({ slots: [slot(480, 540), slot(540, 600)], bookings: [] });
    const saturday = dayItems({ slots: [slot(540, 600)], bookings: [] });
    const lines = timeLines([friday, saturday]);
    expect(lines).toEqual([480, 540, 600]);
    expect(friday.map((item) => rowsOf(lines, item))).toEqual(['1 / 2', '2 / 3']);
    expect(saturday.map((item) => rowsOf(lines, item))).toEqual(['2 / 3']);
  });

  it('lets a long slot cover the rows of the shorter ones beside it', () => {
    const long = dayItems({ slots: [slot(480, 580)], bookings: [] });
    const short = dayItems({
      slots: [slot(480, 530), slot(530, 580), slot(810, 910)],
      bookings: [],
    });
    const lines = timeLines([long, short, []]);
    expect(rowsOf(lines, long[0]!)).toBe('1 / 3');
    // The break before the afternoon is a row of its own, which nothing fills.
    expect(rowsOf(lines, short[2]!)).toBe('4 / 5');
  });

  it('keeps both ends of a booking that partly overlaps a new slot', () => {
    const retained = booking(510, 570, 'retained');
    const items = dayItems({ slots: [slot(540, 600)], bookings: [retained] });
    expect(items).toMatchObject([
      { kind: 'retained', start: 510, end: 570, bookings: [retained] },
      { kind: 'slot', start: 540, end: 600, bookings: [], conflicts: [retained] },
    ]);
    const lines = timeLines([items]);
    expect(lines).toEqual([510, 540, 570, 600]);
    expect(items.map((item) => rowsOf(lines, item))).toEqual(['1 / 3', '2 / 4']);
  });

  it('shows an overlapping slot as past once it starts and keeps actual approvals visible', () => {
    const day = '2026-12-07';
    const span = slot(540, 600);
    const retained = { ...booking(510, 570, 'retained'), status: 'approved' as const };
    const now = { day, minute: span.start };
    expect(slotState(day, span, [], { day, minute: 539 }, [retained])).toBe('blocked');
    expect(slotState(day, span, [], now, [retained])).toBe('past');
    const approved = { ...booking(540, 600, 'aligned'), status: 'approved' as const };
    expect(slotState(day, span, [approved], now)).toBe('taken');
    expect(slotState(day, span, [{ ...approved, mine: true }], now)).toBe('mine');
  });

  it('keeps a multi-slot booking on its slots and gives one crossing a closure its own card', () => {
    const matching = booking(480, 600, 'matching');
    const acrossGap = booking(540, 720, 'across-gap');
    const items = dayItems({
      slots: [slot(480, 540), slot(540, 600), slot(660, 720)],
      bookings: [matching, acrossGap],
    });
    expect(items.filter((item) => item.kind === 'slot')).toMatchObject([
      { bookings: [matching], conflicts: [] },
      { bookings: [matching], conflicts: [acrossGap] },
      { bookings: [], conflicts: [acrossGap] },
    ]);
    expect(items.filter((item) => item.kind === 'retained')).toMatchObject([
      { start: 540, end: 720, bookings: [acrossGap] },
    ]);
  });

  it('positions overlapping retained bookings separately and groups identical spans', () => {
    const items = dayItems({
      slots: [slot(480, 540)],
      bookings: [
        booking(480, 540, 'in-slot'),
        booking(900, 960, 'c'),
        booking(600, 720, 'a'),
        booking(660, 780, 'b'),
        booking(600, 720, 'same-time'),
      ],
    });
    expect(
      items.map((item) => [item.kind, item.start, item.end, item.bookings.map((b) => b.id)]),
    ).toEqual([
      ['slot', 480, 540, ['in-slot']],
      ['retained', 600, 720, ['a', 'same-time']],
      ['retained', 660, 780, ['b']],
      ['retained', 900, 960, ['c']],
    ]);
    expect(timeLines([items])).toEqual([480, 540, 600, 660, 720, 780, 900, 960]);
    expect(
      overlapGroups(items).map((group) => [group.start, group.end, group.items.length]),
    ).toEqual([
      [480, 540, 1],
      [600, 780, 2],
      [900, 960, 1],
    ]);
  });
});
