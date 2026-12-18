import { defineConfig } from "@playwright/test";

/**
 * The demo seed places appointments at local clinic hours of the machine that
 * runs the seed, so the browser is pinned to that same zone (override with
 * DEMO_TIMEZONE if the stack runs elsewhere).
 */
const timezoneId =
  process.env.DEMO_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone;

export default defineConfig({
  testDir: "./e2e",
  timeout: 180_000,
  expect: { timeout: 15_000 },
  workers: 1,
  retries: 0,
  reporter: [["list"]],
  outputDir: "./test-results",
  use: {
    viewport: { width: 1280, height: 800 },
    timezoneId,
    locale: "en-US",
    colorScheme: "light",
    trace: "off",
  },
});
