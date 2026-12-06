import type { AssistantFacts } from '@rooms/shared/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { applyLocale } = await import('../src/i18n/index.ts');
const { InfoCards } = await import('../src/features/assistant/info-cards.tsx');

it.each([
  ['cancelled', 'Cancelled'],
  ['revoked', 'Revoked'],
] as const)('hides check-in details for a %s booking', async (status, label) => {
  await applyLocale('en');
  const facts: AssistantFacts = {
    topic: 'bookings',
    total: 1,
    page: 1,
    items: [
      {
        id: '018f2a4e-0000-7000-8000-000000000001',
        room: {
          id: '018f2a4e-0000-7000-8000-000000000002',
          code: 'LAB',
          name: 'Lab',
          nameEn: null,
        },
        day: '2026-12-08',
        start: 480,
        end: 570,
        status,
        purpose: 'Workshop',
        attendees: 2,
        outcome: { reason: null, note: null, decidedAt: null },
        checkin: {
          mode: 'qr',
          opensAt: '2026-12-07T23:45:00Z',
          closesAt: '2026-12-08T00:15:00Z',
          attendance: 'expected',
          checkedInAt: null,
        },
      },
    ],
  };
  const card = renderToStaticMarkup(
    createElement(
      MemoryRouter,
      null,
      createElement(InfoCards, {
        facts,
        query: { topic: 'bookings' },
        busy: false,
        onLookup: vi.fn(),
      }),
    ),
  );
  expect(card).toContain(label);
  expect(card).not.toContain('Not checked in');
  expect(card).not.toContain('Scan the QR code');
});

it.each([
  ['zh-CN', '0 次爽约计入下一次预约限制', '化学实验室'],
  [
    'en',
    '0 no-shows in the rolling 30-day window count toward your next booking restriction',
    'Lab',
  ],
] as const)(
  'shows the next restriction count alongside a previous no-show in %s',
  async (locale, count, room) => {
    await applyLocale(locale);
    const restrictedUntil = '2026-12-10T08:00:00Z';
    const facts: AssistantFacts = {
      topic: 'attendance',
      policy: { threshold: 1, windowDays: 30, restrictDays: 7 },
      restrictedUntil,
      counting: 0,
      allTime: { noShows: 12, voidedNoShows: 2, restrictions: 3 },
      restrictions: [
        {
          source: 'auto',
          startsAt: '2026-12-03T08:00:00Z',
          endsAt: restrictedUntil,
          active: true,
          note: null,
          lifted: null,
        },
      ],
      strikes: [
        {
          bookingId: '018f2a4e-0000-7000-8000-000000000001',
          room: {
            id: '018f2a4e-0000-7000-8000-000000000002',
            code: 'LAB',
            name: '化学实验室',
            nameEn: 'Lab',
          },
          day: '2026-12-03',
          start: 540,
          end: 600,
          occurredAt: '2026-12-03T08:00:00Z',
          voided: false,
          counted: true,
        },
      ],
    };
    const card = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(InfoCards, {
          facts,
          query: { topic: 'attendance' },
          busy: false,
          onLookup: vi.fn(),
        }),
      ),
    );
    expect(card).toContain(count);
    expect(card).toContain(room);
    expect(card).toContain(locale === 'en' ? 'No-shows 12' : '有效爽约 12 次');
    expect(card).toContain(locale === 'en' ? 'No-shows (including voided) 1' : '爽约记录 1 条');
  },
);
