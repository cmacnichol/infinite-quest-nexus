import { expect, test, type Page } from "@playwright/test";
import { providerListResponseSchema, worldListResponseSchema } from "../../packages/contracts/src/index.js";
import { mockAuthoringSession } from "./helpers/authoring-session.js";
import { chooseOption, tick } from "./helpers/controls.js";
import { captureEvidence } from "./helpers/evidence.js";

test.use({ baseURL: `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}` });
test.beforeEach(mockAuthoringSession);

const evidence = "test-results/review-assets/web-next-worlds-and-campaigns";
const at = "2026-12-01T10:00:00.000Z", id = (number: number) => `aaaaaaaa-aaaa-4aaa-8aaa-00000000000${number}`;
const worldId = id(1), campaignId = id(2), oldVersion = id(3), newVersion = id(4), providerId = id(5);
const version = (versionId: string, versionNumber: number, releaseNotes = "") => ({
  id: versionId, versionNumber, sourceHash: null, releaseNotes, createdFromRevision: versionNumber, publishedAt: at, createdAt: at, deletable: true,
  deletionBlockers: { currentCampaigns: 0, campaignMigrations: 0, campaignTransfers: 0, chronicleMemories: 0, modelChains: 0 }, detachments: { drafts: 0, forks: 0, imports: 0 }
});
const content = { schemaVersion: 5, world: { title: "Glass Atlas", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" }, playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {} };
const world = { id: worldId, title: "Glass Atlas", status: "active", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null, createdAt: at, updatedAt: at, draftRevision: 1, draftContent: content, draftBasedOnWorldVersionId: null, draftUpdatedAt: at, versions: [version(oldVersion, 1), version(newVersion, 2, "The maps fade.")], campaigns: [] };
const worlds = worldListResponseSchema.parse({ worlds: [{ ...world, campaignCount: 0, latestVersionId: newVersion, latestVersionNumber: 2, latestPublishedAt: at, latestPreview: null, draftPreview: null }] });
const providers = providerListResponseSchema.parse({ providers: [{
  id: providerId, name: "Writer", providerType: "openai_compatible", providerRole: "text", baseUrl: "http://fixture.test/v1", defaultModel: "small", contextWindowTokens: 32000, maxOutputTokens: 4096, temperature: 0.7,
  requestTimeoutMs: 60000, configuration: {}, enabled: true, isDefault: true, healthStatus: "healthy", consecutiveFailures: 0, lastHealthCheckAt: null, lastHealthError: null, hasApiKey: false, createdAt: at, updatedAt: at
}] });
const stats = { turnCount: 7, memoryCount: 9, assetCount: 3 };

/** The import screen, on a server that answers with `answers` and otherwise knows one world and one text provider. */
async function open(page: Page, answers: Record<string, (body: any, asked: number) => object | [status: number, body: object]>) {
  const sent: { path: string; body: any }[] = [];
  await page.route("**/api/v1/**", (route) => {
    const request = route.request(), path = new URL(request.url()).pathname.replace("/api/v1/", ""), form = request.headers()["content-type"]?.startsWith("multipart/");
    if (path === "session") return route.fallback();
    if (path === "meta") return route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "1.0.0", commit: null, builtAt: null }, capabilities: { systemArchive: false } } });
    if (path === "worlds") return route.fulfill({ json: worlds });
    if (path === `worlds/${worldId}`) return route.fulfill({ json: world });
    if (path === "providers") return route.fulfill({ json: providers });
    if (path === `providers/${providerId}/models`) return route.fulfill({ json: { models: [{ id: "big", displayName: "Big model" }] } });
    const answer = answers[path];
    if (!answer) return route.fulfill({ status: 404, json: { error: "not_found", message: `No answer for ${path}.` } });
    const body = form ? request.postData() : request.method() === "GET" ? null : request.postDataJSON();
    sent.push({ path, body });
    const reply = answer(body, sent.filter((item) => item.path === path).length), [status, json] = Array.isArray(reply) ? reply : [200, reply];
    return route.fulfill({ status, json });
  });
  await page.goto("/app/data-transfer");
  const screen = page.locator("#import");
  await expect(screen.getByRole("heading", { name: "Import a world or a campaign" })).toBeVisible();
  return { screen, sent, choose: (name: string, text: string) => screen.locator('input[type="file"]').setInputFiles({ name, mimeType: "application/octet-stream", buffer: Buffer.from(text) }) };
}

const archive = (operation: string) => ({
  valid: true, previewToken: "token", warnings: [], campaign: { title: "The faded mirror", acceptedTurnCount: 7, selectedCharacter: { id: "mara", name: "Mara" } }, world: { title: "Glass Atlas", versionNumber: 2 },
  chronicle: { memoryCount: 9, summaryCount: 1 }, assets: { originalCount: 3 }, destination: { operation }
});

test("a campaign backup goes into a chosen version of a world, and a late import is checked again", async ({ page }) => {
  const { screen, sent, choose } = await open(page, {
    "imports/campaign-archive/preview": (body) => archive(body.includes(oldVersion) ? "attach_existing_world_version" : "create_world"),
    "imports/campaign-archive": (_body, asked) => asked === 1 ? [409, { error: "archive-preview-stale", code: "archive-preview-stale", message: "The preview is no longer valid." }] : { worldId, campaignId, duplicate: false, stats }
  });
  await choose("backup.zip", "PK archive");
  await expect(screen.getByText("Ready to import.")).toBeVisible();
  await expect(screen.getByText("A new world", { exact: true })).toBeVisible();
  const go = screen.getByRole("button", { name: "Import", exact: true });
  await screen.getByRole("radio", { name: "Into a world I already have" }).click();
  await expect(go).toBeDisabled();
  await chooseOption(screen.locator('[data-import-field="world"]'), worldId);
  await expect(screen.locator('[data-import-field="version"]')).toHaveJSProperty("value", newVersion);
  await chooseOption(screen.locator('[data-import-field="version"]'), oldVersion);
  await expect(screen.getByText("The world you chose", { exact: true })).toBeVisible();
  await captureEvidence(page, { path: `${evidence}/import-campaign.png` });
  await go.click();
  const again = screen.getByRole("button", { name: "Check again" });
  await expect(again).toBeFocused();
  await expect(go).toBeDisabled();
  await page.keyboard.press("Enter");
  await expect(screen.getByText("Ready to import.")).toBeVisible();
  await go.click();
  await expect(screen.getByText("The campaign is imported: 7 turns, 9 Chronicle memories, 3 images.")).toBeFocused();
  await expect(screen.getByRole("link", { name: "Read the story" })).toHaveAttribute("href", `/app/story/${campaignId}`);
  expect(sent.filter(({ path }) => path === "imports/campaign-archive").at(-1)!.body).toEqual({ previewToken: "token", destination: { kind: "existing_world_version", worldVersionId: oldVersion } });
});

test("a pasted story text asks for its world and its character", async ({ page }) => {
  const { screen, sent } = await open(page, {
    "imports/infinite-worlds/preview": () => ({ kind: "story_text", valid: false, warnings: [], diagnostics: [], counts: { turns: 2 }, characters: [{ id: "mira", name: "Mira Vale" }, { id: "tobin", name: "Tobin Reed" }], selectedCharacterId: null }),
    "imports/infinite-worlds": () => ({ kind: "campaign", worldId, campaignId, duplicate: false, stats })
  });
  const paste = screen.getByRole("button", { name: "Paste the text instead" });
  await paste.focus();
  await page.keyboard.press("Enter");
  await expect(screen.getByRole("textbox", { name: "Copied text" })).toBeFocused();
  await page.keyboard.insertText("-- Turn 1 --\nThe gate opens.");
  await screen.getByRole("button", { name: "Check the text" }).click();
  await expect(screen.getByText(/^Choose the world this story was played in/u)).toBeVisible();
  await chooseOption(screen.locator('[data-import-field="world"]'), worldId);
  await chooseOption(screen.locator('[data-import-field="character"]'), "tobin");
  const go = screen.getByRole("button", { name: "Import", exact: true });
  await expect(go).toBeEnabled();
  await tick(screen.getByRole("checkbox", { name: "Write choices for the last turn" }), true);
  await expect(screen.locator('[data-import-field="provider"]')).toHaveJSProperty("value", providerId);
  await expect(go).toBeEnabled();
  // The server allows only a few import requests a minute, so choices that the check does not need send none.
  expect(sent.map(({ path }) => path)).toEqual(["imports/infinite-worlds/preview"]);
  await go.click();
  await expect(screen.getByRole("link", { name: "Open the campaign" })).toBeVisible();
  expect(sent.at(-1)!.body).toMatchObject({ sourceText: "-- Turn 1 --\nThe gate opens.", targetWorldVersionId: newVersion, selectedCharacterId: "tobin", enrichFinalTurn: true, providerProfileId: providerId });
});

for (const width of [1280, 390]) test(`a story becomes a world with the chosen model at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  let finish: () => void = () => undefined;
  const { screen, sent, choose } = await open(page, {
    "imports/infinite-worlds/preview": ({ providerProfileId }) => ({ kind: "cyoa_json", valid: Boolean(providerProfileId), requiresProvider: true, warnings: providerProfileId ? [] : ["Select a text provider."], counts: { topLevelTitle: "The old road", layer1ChaptersCount: 3 } }),
    "imports/progress": () => ({ progressPercent: 40, message: "Writing the characters" })
  });
  await page.route("**/api/v1/imports/infinite-worlds", async (route) => {
    sent.push({ path: "import", body: route.request().postDataJSON() });
    await new Promise<void>((resolve) => { finish = resolve; });
    await route.fulfill({ status: 201, json: { kind: "world", worldId, duplicate: false } });
  });
  await choose("old-road.json", JSON.stringify({ info: {}, chapters: { 1: {} } }));
  await expect(screen.getByRole("heading", { name: "The old road" })).toBeVisible();
  await expect(screen.locator('[data-import-field="model"] wa-option')).toHaveCount(2);
  await chooseOption(screen.locator('[data-import-field="model"]'), "big");
  const go = screen.getByRole("button", { name: "Import", exact: true });
  await expect(go).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await captureEvidence(page, { path: `${evidence}/import-${width}.png`, fullPage: true });
  await go.click();
  await expect(screen.getByText("40% Writing the characters")).toBeVisible();
  await expect(screen.locator('input[type="file"]')).toBeDisabled();
  finish();
  await expect(screen.getByRole("link", { name: "Open the world" })).toHaveAttribute("href", `/app/worlds/${worldId}`);
  expect(sent.find(({ path }) => path === "import")!.body).toMatchObject({ sourceName: "old-road.json", sourceKind: "cyoa_json", model: "big" });
});

test("a file that cannot be imported is explained, and the library leads here", async ({ page }) => {
  const { screen, choose } = await open(page, {});
  await choose("package.json", JSON.stringify({ name: "something else" }));
  await expect(screen.getByRole("status")).toHaveText("This is not a world, a campaign or an export that can be imported.");
  await page.goto("/app/worlds");
  await page.getByRole("link", { name: "Import", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Import a world or a campaign" })).toBeInViewport();
});
