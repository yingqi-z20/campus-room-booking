import { setTimeout as delay } from 'node:timers/promises';
import { test as base, expect, type BrowserContext, type Page } from '@playwright/test';
import { StackDb } from './db.ts';
import { BASE_PATH, IDP_ISSUER, IDP_PASSPHRASE, type StackName } from './stacks.ts';

export interface Options {
  /** Which application stack the project runs against (see stacks.ts). */
  stack: StackName;
}

interface Fixtures {
  /** Every test starts at 09:30 on the stack's demo Monday (set before the test). */
  morning: void;
  /** Signs the page in through the development identity provider. */
  signIn: (username: string, page?: Page) => Promise<void>;
  /** True on the phone project. */
  phone: boolean;
  /** Someone else in a browser of their own, signed in (closed after the test). */
  person: (username: string) => Promise<Page>;
}

interface WorkerFixtures {
  db: StackDb;
  /** The demo data's "today": a Monday, the day the stack was created. */
  today: string;
}

/** Console noise that is not a failure: the browser logs every 4xx/5xx a test provokes. */
const EXPECTED_CONSOLE = [/Failed to load resource/];

/** Collects uncaught errors and console errors of a page. */
function watch(page: Page, problems: string[]): void {
  page.on('pageerror', (err) => problems.push(`page error: ${err.message}`));
  page.on('console', (message) => {
    if (message.type() !== 'error') return;
    const text = message.text();
    if (!EXPECTED_CONSOLE.some((re) => re.test(text))) problems.push(`console: ${text}`);
  });
}

export const test = base.extend<Fixtures, WorkerFixtures & Options>({
  stack: ['desk', { option: true, scope: 'worker' }],

  db: [
    async ({ stack }, use) => {
      const db = new StackDb(stack);
      await use(db);
      await db.close();
    },
    { scope: 'worker' },
  ],

  today: [
    async ({ db }, use) => {
      const seed = await db.one<{ day: string }>(
        `select data->>'to' as day from audit_log where action = 'demo.seed'`,
      );
      await use(seed.day);
    },
    { scope: 'worker' },
  ],

  morning: [
    async ({ db, today }, use) => {
      await db.setNow(today, '09:30');
      await use();
    },
    { auto: true },
  ],

  phone: async ({ isMobile }, use) => {
    await use(isMobile);
  },

  // Every page fails its test on an uncaught error or a console error.
  page: async ({ page }, use) => {
    const problems: string[] = [];
    watch(page, problems);
    await use(page);
    expect(problems, 'errors on the page').toEqual([]);
  },

  person: async ({ browser, signIn }, use) => {
    const contexts: BrowserContext[] = [];
    const problems: string[] = [];
    await use(async (username) => {
      const context = await browser.newContext();
      contexts.push(context);
      const page = await context.newPage();
      watch(page, problems);
      await signIn(username, page);
      return page;
    });
    for (const context of contexts) await context.close();
    expect(problems, 'errors on the other pages').toEqual([]);
  },

  signIn: async ({ page }, use) => {
    await use(async (username, target = page) => {
      await target.goto('login');
      const [start] = await Promise.all([
        target.waitForResponse((response) =>
          new URL(response.url()).pathname.endsWith('/auth/sso/start'),
        ),
        target.getByRole('button', { name: /统一身份认证|University SSO/ }).click(),
      ]);
      // All browser contexts share an IP and count toward the same SSO limit.
      if (start.status() === 429) {
        const seconds = Number(await start.headerValue('retry-after'));
        expect(seconds, 'SSO rate limit retry interval').toBeGreaterThan(0);
        await delay(seconds * 1000);
        await target.goto(start.url());
      }
      await target.waitForURL(`${IDP_ISSUER}/**`);
      await target.locator('input[name=passphrase]').fill(IDP_PASSPHRASE);
      await target.locator(`input[name=account][value="${username}"]`).check();
      await target.getByRole('button', { name: '登录 · Sign in' }).click();
      await expect(target.getByRole('button', { name: /^(当前账号|Signed in as)/ })).toBeVisible();
    });
  },
});

export { expect };

/** Sign out from the open account menu and wait for the IdP to return to the app. */
export async function signOutThroughSso(page: Page) {
  // Clearing the session can show /login in the old document while the IdP is still
  // redirecting. Wait for a new navigation even when signing out from the home page.
  const home = new URL(`${BASE_PATH}/`, page.url()).href;
  await Promise.all([
    page.waitForEvent(
      'framenavigated',
      (frame) => frame === page.mainFrame() && frame.url() === home,
    ),
    page.getByRole('menuitem', { name: '退出登录' }).click(),
  ]);
  await expect(page).toHaveURL(/\/rooms\/login/);
}

/** The page is no wider than the screen (nothing scrolls sideways). */
export async function expectNoOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, `horizontal overflow on ${page.url()}`).toBeLessThanOrEqual(0);
}

/**
 * Saves the full page by default, or the current viewport for a fixed dialog. Transitions
 * finish first so a freshly selected slot doesn't appear halfway between two colours.
 */
export async function snap(page: Page, name: string, { fullPage = true } = {}): Promise<void> {
  const project = test.info().project.name;
  await page.screenshot({
    path: `e2e/.screenshots/${project}/${name}.png`,
    fullPage,
    animations: 'disabled',
  });
}

/** Waits for a toast with the given text. */
export async function expectToast(page: Page, text: string | RegExp): Promise<void> {
  await expect(page.locator('[data-sonner-toast]').filter({ hasText: text }).first()).toBeVisible();
}
