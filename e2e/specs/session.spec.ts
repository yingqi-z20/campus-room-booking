import { expect, test } from '../support/test.ts';

test('drops the previous account’s form and cached data on a direct session switch', async ({
  page,
  context,
  signIn,
}) => {
  await signIn('demo.student2');
  const unread = '**/api/v1/notifications/unread';
  await page.route(unread, (route) => route.fulfill({ json: { unread: 3 } }));
  await page.goto('book');
  await expect(page.getByRole('link', { name: /3 条未读/ })).toBeVisible();
  const csvTab = page.getByRole('tab', { name: '导入 CSV' });
  const csv = page.getByLabel('CSV 内容');
  await csvTab.click();
  await csv.fill('A-101,2026-12-11,09:00,10:00');
  const navigations: string[] = [];
  page.on('framenavigated', (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });

  // The cookie expires while this tab is idle. The next session it sees belongs to someone else.
  const other = await context.newPage();
  const releaseCount = Promise.withResolvers<void>();
  await page.route(unread, async (route) => {
    await releaseCount.promise;
    await route.fulfill({ json: { unread: 7 } });
  });
  try {
    await context.clearCookies();
    await signIn('demo.student1', other);
    await expect(page.getByRole('button', { name: '当前账号：演示 · 王同学' })).toBeVisible();
    await expect(page.getByRole('link', { name: /3 条未读/ })).toHaveCount(0);
  } finally {
    releaseCount.resolve();
  }
  await expect(page.getByRole('link', { name: /7 条未读/ })).toBeVisible();
  await expect(page).toHaveURL(/\/rooms\/book$/);
  expect(navigations).toEqual([]);
  await expect(page.getByRole('tab', { name: '指定日期' })).toHaveAttribute(
    'aria-selected',
    'true',
  );
  await csvTab.click();
  await expect(csv).toHaveValue('');
});
