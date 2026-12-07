import type { AssistantFacts, BookingOut } from '@rooms/shared/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';

vi.mock('sonner', () => ({ toast: vi.fn() }));
vi.mock('../src/lib/now.ts', () => ({ useCampusNow: vi.fn() }));
vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { applyLocale } = await import('../src/i18n/index.ts');
const { InfoCards } = await import('../src/features/assistant/info-cards.tsx');

const opensAt = '2026-12-07T23:45:00Z';
const closesAt = '2026-12-08T00:15:00Z';
const during = '2026-12-08T00:00:00Z';

function card(
  now: string,
  mode: 'app' | 'qr',
  attendance: BookingOut['checkin']['attendance'],
): string {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(now));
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
        status: 'approved',
        purpose: 'Workshop',
        attendees: 2,
        outcome: { reason: null, note: null, decidedAt: null },
        checkin: {
          mode,
          opensAt,
          closesAt,
          attendance,
          checkedInAt: attendance === 'checked_in' ? during : null,
        },
      },
    ],
  };
  return renderToStaticMarkup(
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
}

beforeAll(() => applyLocale('en'));
afterEach(() => vi.restoreAllMocks());

it.each([
  ['2026-12-07T23:44:59Z', 'expected', 'Not checked in', false],
  [opensAt, 'expected', 'Not checked in', true],
  [during, 'no_show', 'No-show', true],
  [closesAt, 'no_show', 'Check-in has closed', false],
  [during, 'checked_in', 'Checked in at', false],
  [during, 'excused', 'Excused', false],
] as const)(
  'shows the recorded status for %s and %s, with instructions only while eligible',
  (now, attendance, label, eligible) => {
    for (const mode of ['app', 'qr'] as const) {
      const html = card(now, mode, attendance);
      expect(html).toContain('07:45');
      expect(html).toContain('08:15');
      expect(html).toContain(label);
      const instruction = mode === 'app' ? 'Check in from My bookings' : 'Scan the QR code on site';
      expect(html.includes(instruction)).toBe(eligible);
    }
  },
);
