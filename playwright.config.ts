import { defineConfig, devices } from '@playwright/test';
import type { Options } from './e2e/support/test.ts';
import { appUrl, IDP_PORT, LLM_PORT, STACKS } from './e2e/support/stacks.ts';

/**
 * End-to-end tests against a production build: the API serves the built web app under
 * /rooms with its own PostgreSQL database and the development identity provider.
 * `pnpm e2e` builds the web app first. Each viewport gets its own stack and fresh demo data.
 */
const node = JSON.stringify(process.execPath);
const server = (args: string, url: string) => ({
  command: `${node} e2e/stack.ts ${args}`,
  url,
  reuseExistingServer: false,
  timeout: 180_000,
  stdout: 'ignore' as const,
  stderr: 'pipe' as const,
});

export default defineConfig<object, Options>({
  testDir: './e2e/specs',
  outputDir: './test-results',
  // One test at a time per stack: the tests share each stack's database and clock.
  fullyParallel: false,
  workers: 1,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  timeout: 90_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  use: {
    locale: 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'desktop',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        baseURL: `${appUrl('desk')}/`,
        stack: 'desk',
      },
    },
    {
      name: 'phone',
      use: { ...devices['Pixel 7'], baseURL: `${appUrl('mob')}/`, stack: 'mob' },
    },
  ],
  webServer: [
    server('idp', `http://127.0.0.1:${IDP_PORT}/.well-known/openid-configuration`),
    server('llm', `http://127.0.0.1:${LLM_PORT}/health`),
    server('api desk', `http://127.0.0.1:${STACKS.desk.port}/rooms/readyz`),
    server('api mob', `http://127.0.0.1:${STACKS.mob.port}/rooms/readyz`),
  ],
});
