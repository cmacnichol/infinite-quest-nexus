import { defineConfig, devices } from "@playwright/test";
import { fullScope } from "./tests/helpers/test-scope.js";

const legacyPort = Number(process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173");
const webNextPort = Number(process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174");
const reuseExistingServer = process.env.PLAYWRIGHT_REUSE_EXISTING_SERVER === "true";

export default defineConfig({
  testDir: "./tests/e2e",
  // These files need the runtime configured by playwright.story-only-runtime.config.ts.
  testIgnore: ["story-only-campaigns.e2e.test.ts", "story-only-new-ui.e2e.test.ts", "story-only-point-of-view.e2e.test.ts"],
  // The nightly workflow runs these too, with TEST_SCOPE=full.
  ...(fullScope ? {} : { grepInvert: /@nightly/u }),
  // CI shards split by test, so the largest files cannot dominate one shard.
  fullyParallel: true,
  // Zoom and contrast tests launch extra browsers on the shared CI runner.
  workers: process.env.CI ? 2 : 4,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"], ["./scripts/retried-tests-reporter.ts"]] : "line",
  timeout: 30_000,
  expect: { timeout: 8_000 },
  use: {
    ...devices["Desktop Chrome"],
    headless: true,
    trace: "retain-on-failure"
  },
  webServer: [
    {
      command: `corepack pnpm --filter @infinite-quest/web-legacy exec vite --host 127.0.0.1 --port ${legacyPort} --strictPort`,
      env: { PLAYWRIGHT_WEB_NEXT_PORT: String(webNextPort) },
      url: `http://127.0.0.1:${legacyPort}/nexus/index.html`,
      reuseExistingServer,
      timeout: 30_000
    },
    {
      command: `corepack pnpm --filter @infinite-quest/web-next exec vite --host 127.0.0.1 --port ${webNextPort} --strictPort`,
      url: `http://127.0.0.1:${webNextPort}/app/data-transfer`,
      reuseExistingServer,
      timeout: 30_000
    }
  ]
});
