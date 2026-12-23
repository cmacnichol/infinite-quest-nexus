import { expect, test, type Page } from "@playwright/test";
import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { characterCompleteness } from "../../packages/contracts/src/character-completeness.js";
import { importInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { captureEvidence } from "./helpers/evidence.js";

const legacy = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const webNext = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const evidence = resolve("test-results/sdd-evidence/infinite-worlds-import");
const worldId = "10000000-0000-4000-8000-000000000001";
const sourceText = readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8");
const { world: imported, report: { warnings, ...source } } = importInfiniteWorldsWorld(JSON.parse(sourceText));
const preview = {
  kind: "world_json", valid: true, title: imported.title, duplicate: false, existingWorldId: null, source, warnings,
  characters: imported.content.playableCharacters.map((character, index) => ({ index, name: character.name, completeness: characterCompleteness(character) })),
  counts: { entities: 0, relationships: 0, triggers: imported.content.eventTriggers.length }
};

/** Serves the imported world the way the API does, and records each saved draft. */
async function installWorld(page: Page) {
  const saved: { content: typeof imported.content }[] = [];
  const time = "2026-12-22T12:00:00.000Z";
  let content = structuredClone(imported.content), revision = 1;
  const world = () => ({
    id: worldId, title: imported.title, status: "active", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null, createdAt: time, updatedAt: time,
    draftRevision: revision, draftContent: content, draftBasedOnWorldVersionId: null, draftUpdatedAt: time, latestVersionId: null, latestVersionNumber: null, versions: [], campaigns: []
  });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    if (path === "/api/v1/meta") return route.fulfill({ json: { application: { version: "synthetic" }, capabilities: {} } });
    if (path === "/api/v1/session") return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path === "/api/v1/imports/infinite-worlds/preview") return route.fulfill({ json: preview });
    if (path === "/api/v1/imports/infinite-worlds") return route.fulfill({ status: 201, json: { kind: "world", worldId, duplicate: false } });
    if (path === "/api/v1/worlds") return route.fulfill({ json: { worlds: [{ ...world(), campaignCount: 0, latestPreview: content.world, draftPreview: content.world }] } });
    if (path === `/api/v1/worlds/${worldId}`) return route.fulfill({ json: world() });
    if (path === `/api/v1/worlds/${worldId}/draft` && method === "PUT") {
      const body = request.postDataJSON() as { content: typeof content };
      saved.push(body); content = body.content; revision += 1;
      return route.fulfill({ json: { id: worldId, revision, content, updatedAt: time } });
    }
    if (path === "/api/v1/campaigns") return route.fulfill({ json: { campaigns: [] } });
    if (path === "/api/v1/providers") return route.fulfill({ json: { providers: [] } });
    if (path === "/api/v1/dashboard/stats") return route.fulfill({ json: { worlds: { total: 1 }, campaigns: { total: 0 }, turns: { total: 0 }, costs: { totals: [] } } });
    return route.fulfill({ json: {} });
  });
  return saved;
}

async function expectNoSidewaysScroll(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}

const sizes = [{ name: "phone", width: 390, height: 844 }, { name: "desktop", width: 1280, height: 900 }];
test.beforeAll(() => { mkdirSync(evidence, { recursive: true }); });

for (const size of sizes) {
  test.describe(size.name, () => {
    test.use({ viewport: { width: size.width, height: size.height } });

    test("Nexus shows what the file will become, then says what is left to do", async ({ page }) => {
      await installWorld(page);
      // The page asks for providers after its scripts have attached their listeners.
      const ready = page.waitForResponse("**/api/v1/providers");
      await page.goto(`${legacy}/nexus/index.html#imports`);
      await ready;
      await page.locator("#storyFile").setInputFiles({ name: "lanterns.json", mimeType: "application/json", buffer: Buffer.from(sourceText) });
      const shown = page.locator("#importPreview");
      await expect(shown).toContainText("all 3 playable characters retained");
      await expect(shown.getByText("Tobin Reed (Ferryman): needs expansion (personality, motivation)")).toBeVisible();
      await expect(shown.getByText("Ansel: only a name")).toBeVisible();
      await expect(shown.getByText(/^Kept with the world, not used by stories: design notes/u)).toBeVisible();
      await expect(shown.getByText("Not recognised, kept with the world: harbourBells")).toBeVisible();
      await expect(shown.getByText(/first-person or third-person narration/u)).toBeVisible();
      await expectNoSidewaysScroll(page);
      await captureEvidence(page.locator("#imports"), { path: resolve(evidence, `nexus-preview-${size.name}.png`) });
      await page.locator("#importStory").click();
      await expect(page.locator("#importStatus")).toContainText("3 characters need expansion. Each one is marked under Characters in the world editor.");
    });

    test("Nexus marks characters and shows the original file, which a save keeps", async ({ page }) => {
      const saved = await installWorld(page);
      await page.goto(`${legacy}/nexus/index.html#world-library`);
      await page.locator(`#worldManagementCarousel [data-world-id="${worldId}"]`).click();
      await page.locator("#editWorldDraft").click();
      await page.locator("#worldAuthorTabLore").click();
      const original = page.locator("#worldOriginalFile");
      await expect(original.getByText("DESIGN-NOTE-MARKER")).toBeHidden();
      await original.locator("summary").focus();
      await page.keyboard.press("Enter");
      await expect(original.getByText("DESIGN-NOTE-MARKER")).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(original.locator(".original-file-body")).toBeFocused();
      await expectNoSidewaysScroll(page);
      await captureEvidence(page, { path: resolve(evidence, `nexus-original-${size.name}.png`) });
      await page.locator("#worldAuthorTabCharacter").click();
      const roster = page.locator('[data-roster-list="canStartAs"]');
      await expect(roster.locator(".character-roster-card", { hasText: "Mira Vale" })).toContainText("Needs expansion: personality, motivation");
      await expect(roster.locator(".character-roster-card", { hasText: "Ansel" })).toContainText("Only a name so far");
      await expect(roster.locator(".world-roster-note")).toHaveCount(2);
      await captureEvidence(page, { path: resolve(evidence, `nexus-roster-${size.name}.png`) });
      await page.locator("#worldAuthorTabBasics").click();
      await page.locator("#worldTitle").fill("The Lantern Canal, revised");
      await page.locator("#saveWorldDraft").click();
      await expect.poll(() => saved.length).toBe(1);
      expect(saved[0]!.content.sourceMaterial).toEqual(imported.content.sourceMaterial);
    });

    test("Web-Next marks characters and shows the original file, which a save keeps", async ({ page }) => {
      const saved = await installWorld(page);
      await page.goto(`${webNext}/app/worlds/${worldId}`);
      const original = page.locator("[data-original-file]");
      await expect(original.locator("summary")).toBeVisible();
      await expect(original.getByText("DESIGN-NOTE-MARKER")).toBeHidden();
      await original.locator("summary").focus();
      await page.keyboard.press("Enter");
      await expect(original.getByText("DESIGN-NOTE-MARKER")).toBeVisible();
      await expectNoSidewaysScroll(page);
      await original.scrollIntoViewIfNeeded();
      await captureEvidence(page, { path: resolve(evidence, `web-next-original-${size.name}.png`) });
      await page.locator('[data-section-target="characters"]').click();
      const roster = page.locator('[data-roster-list="canStartAs"]');
      await expect(roster.locator(".world-roster-note")).toHaveText(["Needs expansion: personality, motivation", "Needs expansion: personality, motivation"]);
      await expect(roster.locator("[data-collection-row]", { hasText: "Ansel" })).toContainText("Only a name so far");
      // Playwright does not follow a description that is handed over as an element.
      expect(await roster.getByRole("button", { name: "Mira Vale" }).evaluate((item) => item.ariaDescribedByElements?.map((note) => note.textContent)))
        .toEqual(["Needs expansion: personality, motivation"]);
      await captureEvidence(page, { path: resolve(evidence, `web-next-roster-${size.name}.png`) });
      await page.locator('[data-section-target="overview"]').click();
      await page.locator(':is(input, textarea)[name="world.tone"]').fill("Loud");
      await page.locator('[data-action="save-draft"]').click();
      await expect.poll(() => saved.length).toBe(1);
      expect(saved[0]!.content.sourceMaterial).toEqual(imported.content.sourceMaterial);
    });
  });
}
