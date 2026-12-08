import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { configureIntegrationDatabase } from "../tests/integration/ensure-test-database.setup.js";
import { startStoryOnlyRuntime } from "../tests/helpers/story-only-runtime-fixture.js";

// The Story-only browser tests play through a real runtime, so they cannot use the default Playwright configuration.
if (process.platform !== "win32" && !["apps/web/dist", "apps/web-next/dist"].every((path) => existsSync(resolve(path)))) {
  throw new Error("Build the web clients first: pnpm build:web:legacy && pnpm build:web:next");
}
await configureIntegrationDatabase();
const databaseUrl = new URL(process.env.TEST_DATABASE_URL!);
// The fixture accepts only a disposable test target. It creates and drops its own database on this server.
databaseUrl.pathname = `/infinitequest_test_${randomUUID().replaceAll("-", "")}`;

const interrupted = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => interrupted.abort());

const runtime = await startStoryOnlyRuntime({
  databaseUrl: databaseUrl.toString(),
  postgresContainer: process.env.INFINITEQUEST_TEST_POSTGRES_CONTAINER ?? "infinitequest-integration-postgres",
  signal: interrupted.signal
});
try {
  const playwright = resolve(dirname(createRequire(import.meta.url).resolve("@playwright/test/package.json")), "cli.js");
  process.exitCode = await new Promise<number>((done, reject) => {
    const child = spawn(process.execPath, [playwright, "test", "--config", "playwright.story-only-runtime.config.ts", ...process.argv.slice(2)], {
      stdio: "inherit",
      env: {
        ...process.env,
        IQ_UI_RUNTIME_BASE_URL: runtime.baseUrl,
        IQ_UI_TEST_CAMPAIGN_ID: runtime.campaignId,
        IQ_UI_TEST_STORYTELLER_CAMPAIGN_ID: runtime.storytellerCampaignId,
        IQ_UI_TEST_ACTION_ONLY_CAMPAIGN_ID: runtime.actionOnlyCampaignId,
        IQ_UI_TEST_EMPTY_STORY_CAMPAIGN_ID: runtime.emptyStoryCampaignId,
        IQ_UI_TEST_EMPTY_STORY_MOBILE_CAMPAIGN_ID: runtime.emptyStoryCampaignMobileId,
        IQ_UI_TEST_EMPTY_NEW_UI_STORY_CAMPAIGN_ID: runtime.emptyNewUiStoryCampaignId,
        IQ_UI_TEST_EMPTY_NEW_UI_STORY_MOBILE_CAMPAIGN_ID: runtime.emptyNewUiStoryCampaignMobileId
      }
    });
    interrupted.signal.addEventListener("abort", () => child.kill());
    child.once("error", reject);
    child.once("close", (code) => done(code ?? 1));
  });
} finally {
  await runtime.close();
}
