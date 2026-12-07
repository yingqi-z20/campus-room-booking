import { expect, test } from '../support/test.ts';

test('discards a pending assistant reply as soon as the user signs out', async ({
  page,
  signIn,
}) => {
  await signIn('demo.student3');
  await page.goto('assistant');
  const question = '我有哪些未读的预约通知？';
  const inbox = page.getByRole('heading', { name: '本人预约通知' });
  const releaseReply = Promise.withResolvers<void>();
  await page.route('**/api/v1/assistant', async (route) => {
    await releaseReply.promise;
    await route.fulfill({
      json: {
        kind: 'info',
        query: { topic: 'notifications', unread: true },
        facts: { topic: 'notifications', items: [], unread: 0, nextCursor: null },
        message: null,
      },
    });
  });
  await page.getByRole('textbox', { name: '描述你的需求' }).fill(question);
  await Promise.all([
    page.waitForRequest('**/api/v1/assistant'),
    page.getByRole('button', { name: '发送', exact: true }).click(),
  ]);

  // Exercise an in-app logout (no identity-provider redirect) with a delayed session refresh.
  await page.route('**/api/v1/auth/logout', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.fulfill({ response, json: { ok: true, redirect: null } });
  });
  const releaseSession = Promise.withResolvers<void>();
  await page.route('**/api/v1/auth/session', async (route) => {
    await releaseSession.promise;
    await route.continue();
  });
  try {
    await page.getByRole('button', { name: /^当前账号/ }).click();
    await Promise.all([
      page.waitForRequest('**/api/v1/auth/session'),
      page.getByRole('menuitem', { name: '退出登录' }).click(),
    ]);
    const response = page.waitForResponse('**/api/v1/assistant');
    releaseReply.resolve();
    await (await response).finished();
    await expect(page.getByRole('heading', { name: '你想了解什么？' })).toBeVisible();
    await expect(inbox).toHaveCount(0);
  } finally {
    releaseReply.resolve();
    releaseSession.resolve();
  }
  await expect(page).toHaveURL(/\/rooms\/login/);
  await signIn('demo.student1');
  await page.goto('assistant');
  await expect(page.getByRole('heading', { name: '你想了解什么？' })).toBeVisible();
  await expect(page.getByText(question)).toHaveCount(0);
  await expect(inbox).toHaveCount(0);
});
