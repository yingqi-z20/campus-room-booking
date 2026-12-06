import type { UsageFigures } from '@rooms/shared/contracts';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { FUTURE_BAR } from '../src/features/admin/stats/scale.ts';

vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { applyLocale, loadAdminMessages } = await import('../src/i18n/index.ts');
const { FigureTable, Totals } = await import('../src/features/admin/stats/figures.tsx');
const { HourHeat } = await import('../src/features/admin/stats/heat-table.tsx');
const { TrendChart } = await import('../src/features/admin/stats/trend-chart.tsx');
await loadAdminMessages();

it.each([
  ['zh-CN', '没有开放时段', '申请 1 场，已批准 1 场'],
  ['en', 'No opening hours', '1 request, 1 approved'],
] as const)('shows an approval kept outside opening hours in %s', async (locale, closed, count) => {
  await applyLocale(locale);
  const day = '2026-12-07';
  const chart = renderToStaticMarkup(
    createElement(TrendChart, {
      today: day,
      interval: 'day',
      points: [
        { from: day, to: day, openMinutes: 0, approvedMinutes: 0, requests: 1, approved: 1 },
      ],
    }),
  );
  expect(chart).toContain(closed);
  expect(chart).toContain(count);
});

it.each([
  ['zh-CN', '申请 12,345 场，已批准 1,234 场'],
  ['en', '12,345 requests, 1,234 approved'],
] as const)('groups request and approval counts in %s', async (locale, caption) => {
  await applyLocale(locale);
  const day = '2026-12-07';
  const chart = renderToStaticMarkup(
    createElement(TrendChart, {
      today: day,
      interval: 'day',
      points: [
        {
          from: day,
          to: day,
          openMinutes: 60,
          approvedMinutes: 30,
          requests: 12345,
          approved: 1234,
        },
      ],
    }),
  );
  expect(chart).toContain(caption);
});

it.each([
  ['zh-CN', '闲', '忙（50%）', '不开放'],
  ['en', 'Quiet', 'Busy (50%)', 'Closed'],
] as const)(
  'shows the heat scale only when open hours were used in %s',
  async (locale, low, high, closed) => {
    await applyLocale(locale);
    const heat = (approvedMinutes: number) =>
      renderToStaticMarkup(
        createElement(HourHeat, {
          cells: [{ weekday: 1, hour: 9, openMinutes: 60, approvedMinutes }],
        }),
      );
    const unused = heat(0);
    expect(unused).toContain('>0%</td>');
    expect(unused).toContain(closed);
    expect(unused).not.toContain(low);
    expect(heat(30)).toContain(high);
  },
);

it('shows the same utilization in the summary, row layouts and trend for a single day', () => {
  const day = '2026-12-07';
  const figures: UsageFigures = {
    bookings: {
      total: 1,
      pending: 0,
      approved: 1,
      rejected: 0,
      cancelled: 0,
      revoked: 0,
      expired: 0,
    },
    approvedMinutes: 90,
    openMinutes: 510,
    utilization: 0.1765,
    attendance: { checkedIn: 0, noShow: 0, excused: 0 },
    decisionHours: null,
    waitingHours: null,
    rating: { average: null, count: 0 },
  };
  const totals = renderToStaticMarkup(createElement(Totals, { figures }));
  const table = renderToStaticMarkup(
    createElement(FigureTable, {
      rows: [{ key: 'test', head: 'Test', figures }],
      label: 'Resources',
      headLabel: 'Resource',
    }),
  );
  const trend = renderToStaticMarkup(
    createElement(TrendChart, {
      today: day,
      interval: 'day',
      points: [
        { from: day, to: day, openMinutes: 510, approvedMinutes: 90, approved: 1, requests: 1 },
      ],
    }),
  );
  expect(totals).toContain('17.6%');
  expect(table.match(/>17\.6%</g)).toHaveLength(2);
  expect(trend.match(/17\.6%/g)).toHaveLength(2);
});

it('uses the future shade for approved time and requests only after today', () => {
  const today = '2026-12-07';
  const days = [today, '2026-12-08'];
  const chart = renderToStaticMarkup(
    createElement(TrendChart, {
      today,
      interval: 'day',
      points: days.map((day) => ({
        from: day,
        to: day,
        approvedMinutes: 30,
        openMinutes: 60,
        approved: 1,
        requests: 2,
      })),
    }),
  );
  // Only the plotted segments have a height; exclude the swatches in the legend.
  const colors = [...chart.matchAll(/class="[^"]* (bg-[^ "]+)" style="height:/g)].map((m) => m[1]);
  expect(colors).toEqual([
    'bg-brand',
    FUTURE_BAR.className,
    'bg-brand',
    'bg-faint',
    FUTURE_BAR.className,
    'bg-faint',
  ]);
});

it.each([
  ['zh-CN', '本周（含未来日期）'],
  ['en', 'Current week (includes future dates)'],
] as const)('marks a weekly total that spans today in %s', async (locale, label) => {
  await applyLocale(locale);
  const week = (to: string) =>
    renderToStaticMarkup(
      createElement(TrendChart, {
        today: '2026-12-09',
        interval: 'week',
        points: [
          {
            from: '2026-12-07',
            to,
            openMinutes: 60,
            approvedMinutes: 30,
            requests: 2,
            approved: 1,
          },
        ],
      }),
    );
  const mixed = week('2026-12-13');
  // Both charts and the legend use stripes. The readout, legend and data table explain them.
  expect(mixed.match(/repeating-linear-gradient/g)).toHaveLength(3);
  expect(mixed.split(label)).toHaveLength(4);
  const throughToday = week('2026-12-09');
  expect(throughToday).not.toContain(label);
  expect(throughToday).not.toContain('repeating-linear-gradient');
});
