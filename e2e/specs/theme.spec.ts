import type { Page } from '@playwright/test';
import { expect, expectNoOverflow, snap, test } from '../support/test.ts';

/** The page background, which is the `paper` colour (apps/web/src/styles.css). */
const background = (page: Page) =>
  page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
const DARK_PAPER = 'rgb(17, 13, 17)';
const LIGHT_PAPER = 'rgb(250, 246, 250)';

test('follows the system until a choice is made, and keeps that choice', async ({
  page,
  signIn,
}) => {
  const html = page.locator('html');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('login');
  await expect(html).toHaveAttribute('data-theme', 'dark');
  expect(await background(page)).toBe(DARK_PAPER);
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute('content', '#1b151c');
  await expectNoOverflow(page);
  await snap(page, 'dark-login');
  // A change of the system setting applies at once.
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(html).toHaveAttribute('data-theme', 'light');
  expect(await background(page)).toBe(LIGHT_PAPER);

  await signIn('demo.student1');
  await page.getByRole('button', { name: '外观：跟随系统' }).click();
  await expect(page.getByRole('menuitemradio', { name: '跟随系统' })).toBeChecked();
  await snap(page, 'theme-menu');
  await page.getByRole('menuitemradio', { name: '深色' }).click();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.locator('meta[name=theme-color]')).toHaveAttribute('content', '#1b151c');

  // Kept in this browser: dark although the system is light.
  await page.reload();
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: '外观：深色' })).toBeVisible();

  // The settings page shows the same choice and can hand it back to the system.
  await page.goto('settings');
  const appearance = page.getByRole('radiogroup', { name: '外观' });
  await expect(appearance.getByRole('radio', { name: '深色' })).toBeChecked();
  await appearance.getByRole('radio', { name: '跟随系统' }).click();
  await expect(html).toHaveAttribute('data-theme', 'light');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).toHaveAttribute('data-theme', 'dark');
  await expect(page.getByRole('button', { name: '外观：跟随系统' })).toBeVisible();
});

test('is in place before the app has loaded, so a dark page never flashes white', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  // Without the app's code the page stays empty, yet is already dark.
  await page.route(/\/assets\/[^/]+\.js$/, (route) =>
    route.fulfill({ contentType: 'text/javascript', body: '' }),
  );
  await page.goto('login');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  expect(await background(page)).toBe(DARK_PAPER);
  await expect(page.getByRole('heading')).toHaveCount(0);
});

test('shows the main pages in dark mode', async ({ page, signIn, db }) => {
  const room = await db.room('KJ-402');
  await page.emulateMedia({ colorScheme: 'dark' });
  await signIn('demo.admin');
  // Picking a time on the room page also puts it on the booking page.
  const pickTime = async () => {
    await page.getByRole('button', { name: /空闲$/ }).first().click();
    await expect(page.locator('button[aria-pressed=true]')).toHaveCount(1);
  };
  // A confirmation over the dimmed page; closed again without rejecting anything.
  const openAndCloseDialog = async () => {
    await page
      .getByRole('button', { name: /^驳回 / })
      .first()
      .click();
    await expect(page.getByRole('alertdialog')).toBeVisible();
    await snap(page, 'dark-dialog');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('alertdialog')).toHaveCount(0);
  };
  const pages: [string, string, (() => Promise<void>)?][] = [
    ['./', 'directory'],
    [`room/${room.id}`, 'room', pickTime],
    ['book', 'book'],
    ['me/bookings', 'my-bookings'],
    ['notifications', 'notifications'],
    ['settings', 'settings'],
    ['admin/approvals', 'approvals', openAndCloseDialog],
    ['admin/stats', 'stats'],
    [`admin/rooms/${room.id}`, 'room-admin'],
  ];
  for (const [path, name, act] of pages) {
    await page.goto(path);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await page.waitForLoadState('networkidle');
    await act?.();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expectNoOverflow(page);
    await snap(page, `dark-${name}`);
  }
});
