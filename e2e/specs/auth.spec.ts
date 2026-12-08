import type { Page } from '@playwright/test';
import { hashPassword } from '../../apps/api/src/lib/password.ts';
import { expect, expectNoOverflow, test } from '../support/test.ts';

const sessionUrl = '**/api/v1/auth/session';

/** Hold the response of a focus refresh after the server has read the current session. */
async function holdSessionRefresh(page: Page) {
  const captured = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route(
    sessionUrl,
    async (route) => {
      const prior = await route.fetch();
      captured.resolve();
      await release.promise;
      await route.fulfill({ response: prior });
    },
    { times: 1 },
  );
  const [request] = await Promise.all([
    page.waitForRequest(sessionUrl),
    page.evaluate(() => window.dispatchEvent(new Event('visibilitychange'))),
  ]);
  await captured.promise;
  return { request, release: release.resolve };
}

test.describe('sign-in', () => {
  test('signs in through university SSO and comes back to the page asked for', async ({
    page,
    signIn,
  }) => {
    // A link to a page that needs an account leads to sign-in first.
    await page.goto('me/bookings');
    await expect(page).toHaveURL(/\/rooms\/login/);
    await expect(page.getByRole('heading', { name: '登录校园资源预约系统' })).toBeVisible();
    await expect(
      page.getByText('按地点和开放时段，查找并预约教室、设备、运动场地和现场服务。'),
    ).toBeVisible();
    // The test site keeps itself out of search engines.
    await expect(page.locator('meta[name=robots]')).toHaveAttribute('content', /noindex/);
    await expectNoOverflow(page);

    await page.getByRole('button', { name: '使用统一身份认证登录' }).click();
    // The development identity provider asks for the test passphrase.
    await page.locator('input[name=passphrase]').fill('not-the-passphrase');
    await page.locator('input[name=account][value="demo.student1"]').check();
    await page.getByRole('button', { name: '登录 · Sign in' }).click();
    await expect(page.getByRole('alert')).toHaveText('访问口令不正确 · Wrong passphrase.');
    await page.locator('input[name=passphrase]').fill('e2e-passphrase');
    await page.locator('input[name=account][value="demo.student1"]').check();
    await page.getByRole('button', { name: '登录 · Sign in' }).click();

    await expect(page).toHaveURL(/\/rooms\/me\/bookings$/);
    await expect(page.getByRole('heading', { level: 1, name: '我的预约' })).toBeVisible();
    await expect(page.getByRole('button', { name: '当前账号：演示 · 王同学' })).toBeVisible();
    await expectNoOverflow(page);

    // Signing out ends the session here.
    await page.getByRole('button', { name: '当前账号：演示 · 王同学' }).click();
    await page.getByRole('menuitem', { name: '退出登录' }).click();
    await expect(page).toHaveURL(/\/rooms\/login/);
    await page.goto('me/bookings');
    await expect(page).toHaveURL(/\/rooms\/login/);

    // Signing in again keeps the profile from the identity provider.
    await signIn('demo.student1');
    await expect(page.getByRole('button', { name: '当前账号：演示 · 王同学' })).toBeVisible();
  });

  test('keeps a local sign-in when an earlier anonymous session refresh is pending', async ({
    page,
    db,
  }) => {
    const username = 'e2e.local';
    const password = 'Local sign-in test password';
    await db.rows(
      `insert into users (id, username, name, source, password_hash)
       values (uuidv7(), $1, '本地测试用户', 'local', $2) on conflict (username) do nothing`,
      [username, await hashPassword(password)],
    );
    await page.goto('login');
    await page.getByRole('button', { name: '应急管理员登录' }).click();
    await page.locator('input[name="username"]').fill(username);
    await page.locator('input[name="password"]').fill(password);
    const refresh = await holdSessionRefresh(page);
    try {
      await page.getByRole('button', { name: '登录', exact: true }).click();
      const account = page.getByRole('button', { name: '当前账号：本地测试用户' });
      await expect(account).toBeVisible();
      refresh.release();
      expect(await refresh.request.response()).toBeNull();
      await expect(account).toBeVisible();
    } finally {
      refresh.release();
    }
  });

  test('shows sign-in when a gateway rejects a cached session refresh', async ({
    page,
    signIn,
  }) => {
    await signIn('demo.student1');
    await page.route(
      sessionUrl,
      (route) => route.fulfill({ status: 401, contentType: 'text/plain', body: 'Expired' }),
      { times: 1 },
    );
    await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
    await expect(page.getByRole('button', { name: '使用统一身份认证登录' })).toBeVisible();
    await expect(page).toHaveURL(/\/rooms\/login/);
  });

  test('switches the language and remembers it across a pending session refresh', async ({
    page,
    signIn,
  }) => {
    await signIn('demo.student2');
    const refresh = await holdSessionRefresh(page);
    try {
      await page.getByRole('button', { name: '语言' }).click();
      await Promise.all([
        page.waitForResponse(sessionUrl),
        page.getByRole('menuitem', { name: 'English' }).click(),
      ]);
      refresh.release();
      expect(await refresh.request.response()).toBeNull();
    } finally {
      refresh.release();
    }
    await expect(page.getByRole('heading', { level: 1, name: 'Resource directory' })).toBeVisible();
    await expect(page).toHaveTitle('Resource directory · Campus Resource Booking');
    await expect(page.getByLabel('Location', { exact: true })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await expectNoOverflow(page);

    // The choice is saved to the profile, so it holds after a reload.
    await page.reload();
    await expect(page.getByRole('heading', { level: 1, name: 'Resource directory' })).toBeVisible();
    await page.getByRole('link', { name: 'My bookings' }).click();
    await expect(page.getByRole('heading', { level: 1, name: 'My bookings' })).toBeVisible();
    await expectNoOverflow(page);

    await page.getByRole('button', { name: 'Language' }).click();
    await page.getByRole('menuitem', { name: '中文' }).click();
    await expect(page.getByRole('heading', { level: 1, name: '我的预约' })).toBeVisible();
    await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN');
  });
});
