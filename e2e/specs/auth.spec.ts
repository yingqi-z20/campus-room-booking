import { expect, expectNoOverflow, test } from '../support/test.ts';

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

  test('switches the language and remembers it', async ({ page, signIn }) => {
    await signIn('demo.student2');
    await page.getByRole('button', { name: '语言' }).click();
    await page.getByRole('menuitem', { name: 'English' }).click();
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
