import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

vi.stubGlobal('document', { baseURI: 'https://example.edu/rooms/', documentElement: {} });
const { applyLocale, loadAdminMessages } = await import('../src/i18n/index.ts');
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
