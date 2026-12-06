import type { Locator, Page } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

/** A card of the statistics page, by its heading. */
const card = (page: Page, title: string) =>
  page
    .locator('section')
    .filter({ has: page.getByRole('heading', { level: 2, name: title, exact: true }) });

/** The rows of a figure table: a table on wide screens, a list on narrow ones. */
const rowsOf = (section: Locator, phone: boolean, label: string) =>
  phone
    ? section.getByRole('list', { name: label, exact: true }).getByRole('listitem')
    : section.locator('tbody > tr');

/** The utilization printed in each row, null where a room has no opening hours. */
async function utilizations(rows: Locator): Promise<(number | null)[]> {
  return (await rows.allInnerTexts()).map((text) => {
    const percent = /(\d+(?:\.\d+)?)%/.exec(text)?.[1];
    return percent === undefined ? null : Number(percent);
  });
}

test('distinguishes locations with the same name across campuses', async ({
  db,
  page,
  signIn,
  phone,
}) => {
  const east = await db.one<{ id: string; name: string }>(
    "select id, name from buildings where code = 'kj'",
  );
  try {
    await db.rows(
      "update buildings set name = (select name from buildings where code = 'jx') where id = $1",
      [east.id],
    );
    await signIn('demo.admin');
    await page.goto('admin/stats');
    const groups = card(page, '院系与地点');
    await groups.getByRole('radio', { name: '地点' }).click();
    const locations = rowsOf(groups, phone, '地点');
    for (const label of ['教学楼 · jx', '教学楼 · kj', '图书馆']) {
      await expect(locations.getByText(label, { exact: true })).toBeVisible();
    }
  } finally {
    await db.rows('update buildings set name = $1 where id = $2', [east.name, east.id]);
  }
});

test('distinguishes applicant departments with the same localized name', async ({
  db,
  page,
  signIn,
}) => {
  const physics = await db.one<{ id: string; name: string }>(
    "select id, name from departments where code = 'phys'",
  );
  try {
    await db.rows(
      "update departments set name = (select name from departments where code = 'cs') where id = $1",
      [physics.id],
    );
    await signIn('demo.admin');
    await page.goto('admin/stats');
    const applicants = card(page, '使用者院系');
    for (const code of ['cs', 'phys']) {
      await expect(applicants.getByText(`计算机学院 · ${code}`, { exact: true })).toBeVisible();
    }
  } finally {
    await db.rows('update departments set name = $1 where id = $2', [physics.name, physics.id]);
  }
});

test('loads and sorts resource details while the overview is delayed or fails', async ({
  page,
  signIn,
  phone,
  today,
}) => {
  await signIn('demo.teacher');
  const release = Promise.withResolvers<void>();
  await page.route(
    /\/admin\/stats\/overview\?/,
    async (route) => {
      await release.promise;
      await route.fulfill({ status: 422, json: { error: { code: 'VALIDATION_FAILED' } } });
    },
    { times: 1 },
  );
  const rooms = card(page, '资源明细');
  const rows = rowsOf(rooms, phone, '资源明细');
  try {
    await page.goto(`admin/stats?from=${today}&to=${today}`);
    await expect(rows).toHaveCount(2);
    await expect(card(page, '趋势')).toHaveCount(0);
  } finally {
    release.resolve();
  }
  const error = page.getByRole('alert').filter({ hasText: '加载失败' });
  await expect(error).toBeVisible();
  await rooms.getByLabel('排序').selectOption('requests');
  await expect(page).toHaveURL(/[?&]sort=requests/);
  await expect(rooms.locator('[aria-busy]')).toHaveCount(0);
  await expect(rows).toHaveCount(2);
  await error.getByRole('button', { name: '重试' }).click();
  await expect(card(page, '趋势')).toBeVisible();
  await expect(rows).toHaveCount(2);
});

test('shows a school administrator the whole picture', async ({ page, signIn, phone }) => {
  await signIn('demo.admin');
  await page.goto('admin/stats');
  await expect(page.getByRole('heading', { level: 1, name: '使用统计' })).toBeVisible();
  for (const title of ['趋势', '时段分布', '申请结果', '使用者院系', '院系与地点', '资源明细']) {
    await expect(page.getByRole('heading', { level: 2, name: title, exact: true })).toBeVisible();
  }
  await page.waitForLoadState('networkidle');
  await expectNoOverflow(page);
  await snap(page, 'stats');
  const download = page.waitForEvent('download');
  await page.getByRole('link', { name: '导出 CSV' }).click();
  const csv = await readFile(await (await download).path(), 'utf8');
  expect(csv).toMatch(/^\uFEFF资源编号,资源名称,院系,/);

  // The trend reads out its busiest day, and any other one stepped to.
  const trend = card(page, '趋势');
  const readout = trend.locator('[aria-live=polite]');
  await expect(readout).toContainText('使用率最高');
  await trend.getByRole('group', { name: '趋势图，可用左右方向键逐个查看' }).focus();
  await page.keyboard.press('End');
  await expect(readout).not.toContainText('使用率最高');
  await expect(readout).toContainText('申请');
  await page.keyboard.press('Escape');
  await expect(readout).toContainText('使用率最高');
  // The figures behind it: one row a day over the last 30 days.
  await trend.getByText('查看数据表').click();
  await expect(trend.getByRole('table').getByRole('row')).toHaveCount(31);

  // Weekday by hour, the working week at least.
  const hours = page.getByRole('table', { name: '按星期和钟点的使用率' });
  await expect(hours.getByRole('columnheader', { name: '周五' })).toBeVisible();
  expect(await hours.getByRole('rowheader').count()).toBeGreaterThan(3);

  await expect(
    card(page, '申请结果').getByRole('list', { name: '申请结果' }).getByRole('listitem'),
  ).toHaveCount(6);
  expect(
    await card(page, '使用者院系')
      .getByRole('list', { name: '使用者院系' })
      .getByRole('listitem')
      .count(),
  ).toBeGreaterThan(1);

  // Buildings side by side, then one department picked from the comparison.
  const groups = card(page, '院系与地点');
  const groupBy = groups.getByRole('radiogroup', { name: '按院系或地点汇总' });
  await groupBy.getByRole('radio', { name: '地点' }).click();
  await expect(rowsOf(groups, phone, '地点')).toHaveCount(4);
  await groupBy.getByRole('radio', { name: '院系' }).click();
  const cs = rowsOf(groups, phone, '院系').filter({
    has: page.getByRole('button', { name: '计算机学院', exact: true }),
  });
  const roomCount = Number(/(\d+) 项资源/.exec(await cs.innerText())?.[1]);
  expect(roomCount).toBeGreaterThan(0);
  await cs.getByRole('button', { name: '计算机学院', exact: true }).click();
  await expect(page).toHaveURL(/[?&]departmentId=/);
  await expect(
    page.getByRole('combobox', { name: '院系', exact: true }).locator('option:checked'),
  ).toHaveText('计算机学院');
  const rooms = card(page, '资源明细');
  await expect(rowsOf(rooms, phone, '资源明细')).toHaveCount(roomCount);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(rowsOf(rooms, phone, '资源明细')).toHaveCount(14);

  // Busiest rooms first; rooms without opening hours last.
  await rooms.getByLabel('排序').selectOption({ label: '使用率从高到低' });
  await expect(page).toHaveURL(/[?&]sort=utilization(&|$)/);
  expect(page.url()).not.toContain('order=');
  await page.waitForLoadState('networkidle');
  await expect(rooms.locator('[aria-busy]')).toHaveCount(0);
  if (!phone) {
    await expect(rooms.getByRole('columnheader', { name: '使用率' })).toHaveAttribute(
      'aria-sort',
      'descending',
    );
  }
  const shares = await utilizations(rowsOf(rooms, phone, '资源明细'));
  expect(shares).toHaveLength(14);
  const known = shares.filter((s) => s !== null);
  expect(known).toEqual(known.toSorted((a, b) => b - a));
  expect(shares.slice(known.length).every((s) => s === null)).toBe(true);
  await expectNoOverflow(page);
});

test('shows a room manager their own rooms only', async ({ page, signIn, phone }) => {
  await signIn('demo.teacher');
  await page.goto('admin/stats');
  await expect(page.getByRole('heading', { level: 2, name: '时段分布' })).toBeVisible();
  await page.waitForLoadState('networkidle');
  // Two rooms of one department in one building: nothing to compare.
  await expect(page.getByRole('heading', { name: '院系与地点' })).toHaveCount(0);
  await expect(rowsOf(card(page, '资源明细'), phone, '资源明细')).toHaveCount(2);
  await expectNoOverflow(page);
  await snap(page, 'stats-manager');
});

test('refreshes the trend, departments and weekday cells when the period changes', async ({
  page,
  signIn,
  phone,
}) => {
  await signIn('demo.admin');
  await page.goto('admin/stats');
  const trend = card(page, '趋势');
  const readout = trend.locator('[aria-live=polite]');
  const chart = trend.getByRole('group', { name: '趋势图，可用左右方向键逐个查看' });
  await expect(readout).toContainText('使用率最高');
  await trend.locator('summary').click();
  const table = trend.getByRole('table');
  await expect(table.locator('tbody tr')).toHaveCount(30);
  if (phone) {
    const width = await chart.evaluate((el) => el.clientWidth);
    await chart.tap({ position: { x: width - 2, y: 30 } });
  } else {
    await chart.focus();
    await page.keyboard.press('End');
  }
  await expect(readout).not.toContainText('使用率最高');
  await expect(readout).toContainText('已批准');
  const department = card(page, '院系与地点').getByRole('button', {
    name: '计算机学院',
    exact: true,
  });
  await expect(department).toBeVisible();
  const release = Promise.withResolvers<void>();
  await page.route(
    /\/admin\/stats\/overview\?/,
    async (route) => {
      await release.promise;
      const response = await route.fetch();
      const overview = (await response.json()) as Record<string, unknown>;
      const hours = Array.from({ length: 7 }, (_, i) => ({
        weekday: i + 1,
        hour: 9,
        openMinutes: 600_000,
        approvedMinutes: 1,
      }));
      await route.fulfill({ response, json: { ...overview, hours } });
    },
    { times: 1 },
  );
  try {
    await page.getByLabel('统计期间').selectOption('d7');
    await expect(trend).toBeVisible();
    await expect(department).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(department).toBeVisible();
  await expect(readout).toContainText('使用率最高');
  await expect(table.locator('tbody tr')).toHaveCount(7);

  // The full percentages fit their own weekday cells, even across a narrow screen.
  const hours = page.getByRole('table', { name: '按星期和钟点的使用率' });
  const cells = hours.getByRole('cell', { name: '0.00017%', exact: true });
  await expect(cells).toHaveCount(7);
  expect(
    await cells.evaluateAll((cells) =>
      cells.every((cell) => {
        const range = document.createRange();
        range.selectNodeContents(cell);
        const text = range.getBoundingClientRect();
        const bounds = cell.getBoundingClientRect();
        return text.left >= bounds.left - 1 && text.right <= bounds.right + 1;
      }),
    ),
  ).toBe(true);
  await expectNoOverflow(page);
});
