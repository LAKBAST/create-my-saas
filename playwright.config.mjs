import { defineConfig } from '@playwright/test';

const combination = `${process.env.E2E_BACKEND ?? 'fastapi'}-${process.env.E2E_FRONTEND ?? 'nextjs'}`;

export default defineConfig({
  testDir: './tests/browser',
  testMatch: 'generated-project.spec.mjs',
  outputDir: `test-results/${combination}`,
  globalTimeout: 20 * 60 * 1_000,
  timeout: 2 * 60 * 1_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: process.env.CI
    ? [['line'], ['html', { outputFolder: 'playwright-report', open: 'never' }]]
    : [['list'], ['html', { outputFolder: 'playwright-report', open: 'never' }]],
  use: {
    baseURL: `http://127.0.0.1:${process.env.E2E_FRONTEND_PORT ?? 3100}`,
    browserName: 'chromium',
    headless: true,
    trace: process.env.CI_LOCAL ? 'off' : 'retain-on-failure',
    screenshot: process.env.CI_LOCAL ? 'off' : 'only-on-failure',
    video: process.env.CI_LOCAL ? 'off' : 'retain-on-failure',
  },
});
