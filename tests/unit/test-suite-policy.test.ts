import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PlaywrightTestConfig } from "@playwright/test";
import { describe, expect, it, vi } from "vitest";

const testFiles = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" })
  .map(file => file.replaceAll("\\", "/")).filter(file => isTest(file)).sort();

/** Every file in the repository that Git tracks or would add. */
const repositoryFiles = () => execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "--deduplicate"], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  .split("\n").filter(file => file && existsSync(file));

/** The names that `pnpm test:unit`, `pnpm test:integration` and Playwright look for, and the folder for tests of real providers. */
const runsSomewhere = (file: string) => /^tests\/(?:(?:unit|live)\/.+\.test\.m?[jt]s|integration\/.+\.integration\.test\.ts|e2e\/.+\.e2e\.test\.ts)$/u.test(file);
const isTest = (file: string) => /\.(?:test|spec)\.[cm]?[jt]sx?$/u.test(file);

/** Loads a configuration by path. The container build type-checks this file without the Playwright configurations. */
const playwrightConfig = async (file: string) => (await import(/* @vite-ignore */ pathToFileURL(resolve(file)).href) as { default: PlaywrightTestConfig }).default;

/** Test code that may call `.screenshot(` itself. The scripts in tests/fixtures are run by hand to make pictures. */
const screenshotCallers = [
  "tests/e2e/helpers/evidence.ts", // the helper that everything else uses
  "tests/e2e/legacy-ui-accessibility.e2e.test.ts" // measures text contrast from the pixels
];

const runsLegacyCode = "Runs functions cut out of the legacy page scripts, which cannot be imported one at a time.";
const checksPage = "Queries the parsed page for structure and accessibility.";
const checksOwnership = "Checks which module may own or import a capability.";
const checksColors = "Calculates contrast and theme tokens from the stylesheets.";

/** Unit tests that read application source. A test belongs here only if running the code cannot show the same thing. */
const sourceReaders: Record<string, string> = {
  "asset-import-ownership-inventory.test.ts": checksOwnership,
  "campaign-cast-context-preview-policy.test.ts": checksOwnership,
  "character-doors.test.ts": runsLegacyCode,
  "client-boundaries.test.ts": checksOwnership,
  "csp-ui.test.ts": "Checks that no page relies on inline scripts, which the content security policy blocks.",
  "dashboard-ui.test.ts": runsLegacyCode,
  "deployment-cors.test.ts": "Compares package manifests with the deployment files.",
  "illustration-application-adapter.test.ts": checksOwnership,
  "legacy-campaign-creation-ui.test.ts": runsLegacyCode,
  "legacy-campaign-edit-session.test.ts": runsLegacyCode,
  "legacy-page-contract.test.ts": checksPage,
  "legacy-story-memory-ui.test.ts": checksPage,
  "legacy-world-navigation.test.ts": runsLegacyCode,
  "management-ui.test.ts": runsLegacyCode,
  "memory-cutover.test.ts": checksOwnership,
  "nexus-world-character-editor.test.ts": runsLegacyCode,
  "nexus-world-roster-lists.test.ts": runsLegacyCode,
  "portable-import-export-composition.test.ts": checksOwnership,
  "private-storage-boundaries.test.ts": checksOwnership,
  "production-import-binding.test.ts": checksOwnership,
  "provider-ownership-inventory.test.ts": checksOwnership,
  "runtime-illustration-composition.test.ts": checksOwnership,
  "story-action-draft-races.test.ts": checksPage,
  "story-activity.test.ts": checksPage,
  "story-empty-copy.test.ts": runsLegacyCode,
  "story-player-ui.test.ts": runsLegacyCode,
  "web-build-contract.test.ts": "Checks the files that the production builds emit.",
  "web-next-theme.test.ts": checksColors,
  "web-next-world-creation-design.test.ts": checksColors,
  "web-next-world-editor-design.test.ts": checksColors
};

function readsApplicationSource(source: string): boolean {
  if (!/\b(?:readFile|readFileSync|readdir|readdirSync|createReadStream)\b|\?raw/u.test(source)) return false;
  const withoutImports = source.replace(/(?:\bfrom|\bimport\(?|\b(?:mock|doMock|importActual|importOriginal)(?:<[^(]*>)?\()\s*["'`][^"'`]*["'`]/gu, "");
  return /["'`](?:\.{1,2}\/)*(?:apps|packages|services)(?:\/[^"'`\s]*)?["'`]/u.test(withoutImports);
}

describe("test suite policy", () => {
  it("keeps every test file where a test command runs it", () => {
    const tests = repositoryFiles().filter(isTest);
    expect(tests.length).toBeGreaterThan(0);
    expect(tests.filter(file => !runsSomewhere(file)), "See the layers in docs/workflows/testing.md.").toEqual([]);
  });

  it("runs every browser file in one of the two Playwright configurations", async () => {
    vi.stubEnv("IQ_UI_RUNTIME_BASE_URL", "http://127.0.0.1:1");
    vi.stubEnv("IQ_UI_TEST_CAMPAIGN_ID", "unused");
    try {
      const browserConfig = await playwrightConfig("playwright.config.ts");
      const runtimeConfig = await playwrightConfig("playwright.story-only-runtime.config.ts");
      expect(browserConfig.testIgnore).toEqual(runtimeConfig.testMatch);
      expect(browserConfig.testMatch).toBeUndefined();
      for (const file of runtimeConfig.testMatch as string[]) expect(existsSync(`tests/e2e/${file}`), file).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("names test files after what they protect", () => {
    expect(repositoryFiles().filter(file => /^tests\/(?:.*\/)?task-[^/]*\.[cm]?[jt]sx?$/u.test(file)), "Use the feature, not the task number.").toEqual([]);
  });

  it("takes screenshots only through the evidence helper", () => {
    const callers = repositoryFiles()
      .filter(file => /^tests\/(?!fixtures\/).*\.[cm]?[jt]sx?$/u.test(file) && file !== "tests/unit/test-suite-policy.test.ts")
      .filter(file => /\.screenshot\(/u.test(readFileSync(file, "utf8"))).sort();
    expect(callers, "Use captureEvidence from tests/e2e/helpers/evidence.ts.").toEqual(screenshotCallers);
  });

  it("lists every unit test that reads application source, with a reason", () => {
    const readers = testFiles("tests/unit")
      .filter(file => file !== "test-suite-policy.test.ts" && readsApplicationSource(readFileSync(`tests/unit/${file}`, "utf8")));
    expect(readers, "Test behavior by running the code. If that is impossible, add the file to sourceReaders with a reason.")
      .toEqual(Object.keys(sourceReaders).sort());
  });

  it("recognizes source reads but not imports", () => {
    expect(readsApplicationSource('readFileSync("apps/web/src/story.js", "utf8")')).toBe(true);
    expect(readsApplicationSource('readFile(new URL("../../services/api/src/server.ts", import.meta.url))')).toBe(true);
    expect(readsApplicationSource('import { x } from "../../packages/domain/src/x.js"; readFileSync("tests/fixtures/x.json")')).toBe(false);
  });
});
