import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const testFiles = (folder: string) => readdirSync(folder, { recursive: true, encoding: "utf8" })
  .map(file => file.replaceAll("\\", "/")).filter(file => file.endsWith(".test.ts")).sort();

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
  "provider-ownership-inventory.test.ts": checksOwnership,
  "runtime-illustration-composition.test.ts": checksOwnership,
  "story-action-draft-races.test.ts": checksPage,
  "story-activity.test.ts": checksPage,
  "story-empty-copy.test.ts": runsLegacyCode,
  "story-player-ui.test.ts": runsLegacyCode,
  "task-14e3d-composition-boundaries.test.ts": checksOwnership,
  "task-14e3d-portable-composition.test.ts": checksOwnership,
  "task-14e3e3-illustration-publication-contracts.test.ts": checksOwnership,
  "task-14e3e4-private-storage-boundaries.test.ts": checksOwnership,
  "task-14e3f-production-composed-boundaries.test.ts": checksOwnership,
  "task-14e3g-production-binding.test.ts": checksOwnership,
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
