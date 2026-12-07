import { MAX_SLOTS_PER_DAY, addDays } from '@rooms/shared';
import { DEFAULT_CHECKIN, DEFAULT_RULES, type AssistantInfoRoom } from '@rooms/shared/contracts';
import { expect, it } from 'vitest';
import { infoForModel } from '../src/modules/assistant/info.ts';

it('bounds weekly comparisons while preserving gaps, booking statuses and the full calendar card', () => {
  const slots = Array.from({ length: MAX_SLOTS_PER_DAY }, (_, i) => ({
    // Each adjacent pair is followed by a gap.
    start: Math.floor(i / 2) * 20 + (i % 2) * 5,
    end: Math.floor(i / 2) * 20 + (i % 2) * 5 + 5,
    label: 'slot',
  }));
  const bookings = slots.map(({ start, end }, i) => ({
    start,
    end,
    status: i % 2 === 0 ? ('approved' as const) : ('pending' as const),
  }));
  const calendar = Array.from({ length: 7 }, (_, i) => ({
    day: addDays('2026-12-07', i),
    exception: false,
    note: null,
    slots,
    bookings,
  }));
  const ref = { id: crypto.randomUUID(), code: 'A', name: 'A', nameEn: null };
  const items: AssistantInfoRoom[] = Array.from({ length: 6 }, (_, i) => ({
    ...ref,
    id: crypto.randomUUID(),
    code: `R${i}`,
    capacity: 10,
    floor: null,
    campus: ref,
    building: ref,
    department: ref,
    description: '',
    descriptionEn: null,
    tags: [],
    rules: DEFAULT_RULES,
    checkin: DEFAULT_CHECKIN,
    rating: { average: null, count: 0 },
    calendar,
  }));
  const card = { topic: 'rooms' as const, sections: ['calendar' as const], items, choices: [] };
  const projection = infoForModel(
    card,
    { topic: 'rooms', sections: card.sections, resources: items.map((r) => r.code) },
    'UTC',
    new Date('2026-12-07T00:00:00Z'),
  );
  expect(projection).toMatchObject({
    items: items.map(() => ({
      calendar: calendar.map(({ day }) => ({
        day,
        openingHours: ['00:00–00:10', '00:20–00:30'],
        bookings: ['00:00–00:05 approved', '00:05–00:10 pending'],
        slotCount: 144,
        omittedOpeningRanges: 70,
        omittedBookingRanges: 142,
      })),
    })),
  });
  expect(card.items[0]?.calendar?.[0]?.slots).toHaveLength(144);
  expect(slots[0]?.end).toBe(5);
  expect(card.items[0]?.calendar?.[0]?.bookings).toHaveLength(144);
});
