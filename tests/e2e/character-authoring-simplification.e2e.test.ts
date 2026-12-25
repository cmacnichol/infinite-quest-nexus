import { readFileSync } from "node:fs";
import { expect, test } from "@playwright/test";
import { convertInfiniteWorldsWorld } from "../../packages/domain/src/infinite-worlds.js";
import { createPhotoServer } from "./helpers/photo-server.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { captureEvidence } from "./helpers/evidence.js";
import { phoneNightly } from "../helpers/test-scope.js";
import { tick } from "./helpers/controls.js";

const origin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}`;
const screenshots = process.env.CAST_SCREENSHOT_ROOT;
const world = { schemaVersion: 5, world: { title: "Fixture world", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
  playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {} };
const character = { id: "fixture-guide", name: "Mira", characterText: "Retained generated source.",
  profile: characterProfileSchema.parse({ story: { role: "Guide", personality: "Patient" }, appearance: { eyes: "Green" } }),
  rpgStats: [{ name: "Resolve", value: 12 }], defaultTriggers: [{ name: "Light", value: "Unlit", rules: "Lit at dusk" }], source: {} };

for (const width of [1440, 390]) {
  test(`Nexus roster displays the authored story role at ${width}px`, async ({ page }, info) => {
    await installManualWorld(page, width);
    await page.locator("#characterName").fill("Mira");
    await page.locator("#characterRole").fill("Guide");
    await page.locator("#saveCharacter").click();
    // The list a card sits in names its use (Phase 4a), so the card detail starts with the authored role.
    await expect(page.locator("#playableCharacterRoster").getByRole("button", { name: "Edit Mira", exact: true })).toContainText("Guide · ");
    await captureEvidence(page, { path: screenshots ? `${screenshots}/roster-role-${width}.png` : info.outputPath("roster-role.png") });
  });

  for (const existing of [false, true]) test(`Nexus keeps ${existing ? "edited" : "new"} mechanics through Supporting save and reopen at ${width}px`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const saved = await installManualWorld(page, width);
    await page.locator("#characterName").fill("Mira");
    await page.locator("#characterRole").fill("Guide");
    const dialog = page.locator("#worldCharacterEditor");
    await section(page, "Mechanics");
    await dialog.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => { node.open = true; });
    await dialog.locator("#addCharacterStat").click();
    await dialog.locator("#characterStats [data-character-field=name]").fill("Resolve");
    await dialog.locator("#characterStats [data-character-field=value]").fill("12");
    await dialog.locator("#addCharacterTracker").click();
    await dialog.locator("#characterTrackers [data-character-field=name]").fill("Lantern");
    await dialog.locator("#characterTrackers [data-character-field=value]").fill("old");
    if (existing) {
      await dialog.locator("#saveCharacter").click();
      await page.getByRole("button", { name: "Edit Mira", exact: true }).click();
      await section(page, "Mechanics");
    await dialog.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => { node.open = true; });
    }
    await dialog.locator("#characterStats [data-character-field=value]").fill("55");
    await dialog.locator("#characterTrackers [data-character-field=value]").fill("edited");
    await section(page, "Identity");
    await dialog.locator("#worldCharacterStoryStarts").check(); await dialog.locator("#worldCharacterCanStartAs").uncheck();
    await expect(dialog.locator("#characterMechanics")).toBeHidden();
    await dialog.locator("#saveCharacter").click();
    await page.getByRole("button", { name: "Edit Mira", exact: true }).click();
    await section(page, "Identity");
    await dialog.locator("#worldCharacterCanStartAs").check(); await dialog.locator("#worldCharacterStoryNone").check();
    await section(page, "Mechanics");
    await dialog.locator("#characterMechanics").evaluate((node: HTMLDetailsElement) => { node.open = true; });
    await expect(dialog.locator("#characterStats [data-character-field=value]")).toHaveValue("55");
    await expect(dialog.locator("#characterTrackers [data-character-field=value]")).toHaveValue("edited");
    await captureEvidence(page, { path: screenshots ? `${screenshots}/mechanics-${existing ? "edited" : "new"}-${width}.png` : info.outputPath("mechanics.png") });
    if (width === 390) {
      await dialog.locator("#characterTrackers [data-character-field=value]").scrollIntoViewIfNeeded();
      await captureEvidence(page, { path: screenshots ? `${screenshots}/tracker-${existing ? "edited" : "new"}-${width}.png` : info.outputPath("tracker.png") });
    }
    await section(page, "Identity");
    await dialog.locator("#worldCharacterStoryStarts").check(); await dialog.locator("#worldCharacterCanStartAs").uncheck();
    await dialog.locator("#cancelCharacter").click();
    await page.locator("#saveWorldDraft").click();
    await expect.poll(() => saved.body).toBeTruthy();
    expect(saved.body.content.playableCharacters[0]).toMatchObject({ campaignUse: "supporting",
      rpgStats: [{ name: "Resolve", value: 55 }], defaultTriggers: [{ name: "Lantern", value: "edited" }] });
    expect(errors).toEqual([]);
  });
}

async function installManualWorld(page: import("@playwright/test").Page, width: number) {
  const saved: { body?: any } = {};
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path.endsWith("/providers")) return route.fulfill({ json: { providers: [] } });
    if (path.endsWith("/worlds") && route.request().method() === "POST") {
      saved.body = route.request().postDataJSON();
      return route.fulfill({ status: 201, json: { id: "10000000-0000-4000-8000-000000000001" } });
    }
    if (path.endsWith("/worlds")) return route.fulfill({ json: { worlds: [] } });
    if (path.endsWith("/campaigns")) return route.fulfill({ json: { campaigns: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/nexus/index.html#world-library`);
  await expect(page).toHaveTitle("Infinite Quest Nexus");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  await page.locator("#newWorld").click();
  await page.locator("#worldTitle").fill("Mechanics preservation");
  await page.locator('[data-world-author-step="character"]').click();
  await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click();
  return saved;
}

for (const width of [1440, 390]) test(`legacy AI draft is a secondary creation tool and preserves edits at ${width}px`, async ({ page }) => {
  const writes: string[] = [], errors: string[] = [];
  let authored: any;
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") writes.push(path);
    if (path === "/api/v1/session") return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path === "/api/v1/providers") return route.fulfill({ json: { providers: [{ id: "11111111-1111-4111-8111-111111111111", name: "Fixture text", providerType: "lm_studio", providerRole: "text", baseUrl: "http://fixture.invalid", defaultModel: "fixture-model", configuration: {}, enabled: true, isDefault: true, hasApiKey: false, healthStatus: "unknown" }] } });
    if (path === "/api/v1/worlds/playable-characters/generate-preview") return route.fulfill({ json: { character } });
    if (path === "/api/v1/worlds" && route.request().method() === "POST") { authored = route.request().postDataJSON(); return route.fulfill({ status: 201, json: { id: "saved-world" } }); }
    if (path === "/api/v1/worlds") return route.fulfill({ json: { worlds: [] } });
    if (path === "/api/v1/campaigns") return route.fulfill({ json: { campaigns: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/nexus/index.html#world-library`);
  await page.locator("#newWorld").click();
  await page.locator("#worldTitle").fill("Fixture world");
  await page.locator('[data-world-author-step="character"]').click();
  await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click();
  const dialog = page.locator("#worldCharacterEditor");
  const draftId = await dialog.getAttribute("data-character-draft-id");
  await expect(dialog.locator("#characterGenerator")).toHaveJSProperty("open", false);
  await dialog.locator("#characterGenerator > summary").click();
  await expect(dialog.locator("#characterGeneratorPrompt")).toBeVisible();
  await dialog.locator("#characterGeneratorPrompt").fill("A patient guide with green eyes");
  if (screenshots) await captureEvidence(page, { path: `${screenshots}/legacy-ai-character-${width}.png`, fullPage: true });
  await dialog.locator("#generateCharacter").click();
  await expect(dialog.locator("#characterName")).toHaveValue("Mira");
  await expect(dialog.locator("#characterRole")).toHaveValue("Guide");
  await dialog.locator("#characterRole").fill("My edited guide");
  page.once("dialog", confirm => confirm.dismiss());
  await dialog.locator("#generateCharacter").click();
  await expect(dialog.locator("#characterRole")).toHaveValue("My edited guide");
  expect(writes).toEqual(["/api/v1/worlds/playable-characters/generate-preview"]);
  await page.getByRole("button", { name: "Continue in detailed editor" }).click();
  expect(await dialog.getAttribute("data-character-draft-id")).toBe(draftId);
  await section(page, "Appearance");
  await expect(dialog.locator("#characterEyes")).toHaveValue("Green");
  await captureEvidence(page, { path: `C:/Users/chris/.codex/visualizations/2026/11/14/01a1db9c-7f55-7bb1-86e2-0339be08b829/world-generated-detail-${width}.png` });
  const actionBox = await dialog.locator("#saveCharacter").boundingBox();
  expect(actionBox && actionBox.y + actionBox.height <= 900).toBe(true);
  await dialog.locator("#saveCharacter").dblclick();
  await page.locator("#saveWorldDraft").click();
  await expect.poll(() => authored).toBeTruthy();
  expect(authored.content.playableCharacters).toHaveLength(1);
  expect(authored.content.playableCharacters[0]).toMatchObject({ id: draftId, profile: { story: { role: "My edited guide" }, appearance: { eyes: "Green" } } });
  expect(errors).toEqual([]);
});

for (const width of [1440, 390]) test(`AI character creation goes from concept to editable review at ${width}px`, async ({ page, context }) => {
  const errors: string[] = [], writes: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await page.addInitScript(draft => sessionStorage.setItem("iqn:character-workspace:session:simplified", JSON.stringify({
    version: 1, key: "simplified", origin: "world-creation", mode: "create", workflowId: "fixture-flow", parentRoute: "/app/worlds/new",
    expectedWorldRevision: null, parentDraft: draft, worldContext: draft, rosterSummaries: [], candidate: null, expiresAt: Date.now() + 60000
  })), world);
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") writes.push(path);
    if (path === "/api/v1/authoring/capabilities") return route.fulfill({ json: { enabled: false, supportedKinds: ["world_concept", "character"], limits: { activeJobsPerOwner: 5, maximumInputBytes: 2097152, listPageSize: 20 } } });
    if (path === "/api/v1/worlds/playable-characters/generate-preview") return route.fulfill({ json: { character } });
    if (path === "/api/v1/worlds/generate-progress") return route.fulfill({ json: { status: "completed", phase: "completed", progressPercent: 100, message: "Ready" } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`${origin}/app/characters/simplified`);
  await expect(page.locator('wa-radio-group[name="characterMethod"] wa-radio[value="ai"]')).toBeChecked();
  await expect(page.getByRole("button", { name: "Generate character", exact: true })).toBeDisabled();
  await page.evaluate(() => navigator.clipboard.writeText("A patient guide with green eyes"));
  await page.getByRole("button", { name: "Paste into the character concept", exact: true }).first().click();
  await expect(page.getByRole("button", { name: "Generate character", exact: true })).toBeEnabled();
  if (screenshots) await captureEvidence(page, { path: `${screenshots}/character-concept-${width}.png`, fullPage: true });
  await page.getByRole("button", { name: "Generate character", exact: true }).click();
  const review = page.locator("[data-character-review]");
  await expect(review).toContainText("Patient");
  await expect(review).toContainText("Green");
  await expect(review).toContainText("Guide");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  if (width === 390) {
    const exit = page.getByText("Return without using this character", { exact: true });
    await exit.evaluate(el => el.scrollIntoView({ block: "center" }));
    await exit.focus();
    await expect(exit).toBeFocused();
    await expect(exit).toBeInViewport();
    await exit.click({ trial: true });
  }
  if (screenshots) await captureEvidence(page, { path: `${screenshots}/character-review-${width}.png`, fullPage: width !== 390 });
  await page.locator('[data-character-edit-stage="mechanics"]').click();
  await page.getByRole("button", { name: "Remove Resolve" }).click();
  await expect(page.locator('[data-mechanics-table="rpgStats"]').getByRole("textbox", { name: "Name for row 1" })).toHaveCount(0);
  await expect(page.locator('[data-mechanics-table="defaultTriggers"]').getByRole("textbox", { name: "Name for row 1" })).toHaveValue("Light");
  await page.locator('[data-character-stage="review"]').click();
  await expect(page.getByRole("button", { name: "Add to world draft", exact: true })).toBeVisible();
  expect(writes).toEqual(["/api/v1/worlds/playable-characters/generate-preview"]);
  expect(errors).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

for (const width of [1440, 390]) test(`imported characters are readable in their world, completed from the import and saved together at ${width}px`, async ({ page }, info) => {
  const { content } = convertInfiniteWorldsWorld(JSON.parse(readFileSync("tests/fixtures/infinite-worlds-export.json", "utf8")));
  const mira = content.playableCharacters.find(({ name }) => name === "Mira Vale")!;
  mira.defaultTriggers = [{ id: "debt", name: "Debt to the lock guild", value: "Forty crowns, due at the first frost", rules: "Lower it when Mira pays. Raise it when she asks the guild for another favour." }];
  const id = "44444444-4444-4444-8444-444444444444", at = "2026-12-01T00:00:00.000Z", errors: string[] = [], requests: any[] = [], saves: any[] = [], questions: string[] = [];
  page.on("dialog", (question) => { questions.push(question.type()); void question.accept(); });
  const photos = createPhotoServer({ provider: false });
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path.endsWith("/photos")) return route.fulfill({ json: photos.answer("GET", "photos", route.request()).json });
    if (path.endsWith("/cover-job")) return route.fulfill({ json: null });
    if (path === `/api/v1/worlds/${id}/draft`) {
      const body = route.request().postDataJSON(); saves.push(body);
      return route.fulfill({ json: { worldId: id, title: body.content.world.title, revision: body.expectedRevision + 1, content: body.content, updatedAt: at } });
    }
    if (path === `/api/v1/worlds/${id}`) return route.fulfill({ json: { id, title: content.world.title, status: "draft", imageUrl: "", forkedFromWorldId: null, forkedFromWorldVersionId: null,
      createdAt: at, updatedAt: at, draftRevision: 8, draftContent: content, draftBasedOnWorldVersionId: null, draftUpdatedAt: at, versions: [], campaigns: [] } });
    if (path.endsWith("/authoring/capabilities")) return route.fulfill({ json: { enabled: false, supportedKinds: ["character"], limits: { activeJobsPerOwner: 5, maximumInputBytes: 2097152, listPageSize: 20 } } });
    if (path.endsWith("/generate-progress")) return route.fulfill({ json: { status: "completed", phase: "completed", progressPercent: 100, message: "Ready" } });
    if (path.endsWith("/generate-preview")) {
      requests.push(route.request().postDataJSON());
      return route.fulfill({ json: { character: { ...mira, characterText: mira.profile!.story.background, profile: { ...mira.profile, story: { ...mira.profile!.story, goals: "Buy back her mother's boat" } } } } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`${origin}/app/worlds/${id}`);
  await page.locator('[data-section-target="characters"]').click();
  await page.getByRole("button", { name: "Mira Vale" }).click();
  const profile = page.locator("[data-profile-summary]");
  await expect(profile).toContainText("Osterlock");
  await expect(profile).not.toContainText("{");
  await expect(page.getByLabel("Name for row 1").first()).toHaveValue("Piloting");
  await expect(page.getByLabel("Starting value for row 1")).toHaveValue("Forty crowns, due at the first frost");
  // The whole rule can be read without scrolling inside its field.
  expect(await page.locator('[data-row-field="rules:0"] textarea').evaluate((field: HTMLTextAreaElement) => field.scrollHeight - field.clientHeight)).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await captureEvidence(page, { path: screenshots ? `${screenshots}/imported-world-character-${width}.png` : info.outputPath("imported-world-character.png"), fullPage: true });

  await page.getByRole("button", { name: "Edit in character workspace", exact: true }).click();
  // The workspace opens on the method, so completing the import is the first thing it offers.
  const generate = page.getByRole("button", { name: "Generate complete character", exact: true });
  await expect(page.locator('wa-radio-group[name="characterMethod"] wa-radio[value="import"]')).toBeChecked();
  await expect(generate).toBeEnabled();
  await expect(page.locator('[data-prompt="compact"]')).toBeHidden();
  await captureEvidence(page, { path: screenshots ? `${screenshots}/imported-method-${width}.png` : info.outputPath("imported-method.png"), fullPage: true });
  await page.getByRole("radio", { name: "AI-assisted" }).click();
  await expect(page.locator('[data-prompt="compact"]')).toBeVisible();
  await expect(page.getByRole("button", { name: "Generate character", exact: true })).toBeDisabled();
  await page.getByRole("radio", { name: "Use imported data" }).click();
  await generate.click();
  await expect(page.locator("[data-character-review]")).toContainText("Buy back her mother's boat");
  await expect(page.locator("[data-character-review]")).toContainText("Imported draft for The Lantern Canal. This character is not saved yet.");
  // No section looks finished. The one with the generated text says that it is not saved.
  await expect(page.locator("[data-stage-completion]")).toHaveCount(0);
  await expect(page.locator('[data-character-stage="story"]')).toContainText("Not saved");
  await expect(page.locator('[data-character-stage="mechanics"]')).not.toContainText("Not saved");
  expect(requests).toEqual([expect.objectContaining({ characterId: mira.id, completeImport: true })]);
  await captureEvidence(page, { path: screenshots ? `${screenshots}/imported-review-${width}.png` : info.outputPath("imported-review.png"), fullPage: true });
  // The changes can be kept from any section, without going through the rest.
  await page.locator('[data-character-stage="appearance"]').click();
  await page.getByRole("button", { name: "Keep changes", exact: true }).click();
  await expect(profile).toContainText("Buy back her mother's boat");
  const said = page.locator("[data-save-announcement]"), draftState = page.locator("[data-editor-state]");
  await expect(said).toContainText("Mira Vale is in the draft but not saved yet.");
  await expect(draftState).toHaveText("Unsaved changes · 1 character");
  await expect(page.locator(".world-roster-unsaved")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

  // A second character joins it, and both are saved as one revision.
  await page.getByRole("button", { name: "Tobin Reed (Ferryman)" }).click();
  await page.getByRole("button", { name: "Edit in character workspace", exact: true }).click();
  await page.locator('[data-character-stage="story"]').click();
  await page.getByRole("textbox", { name: "Role" }).fill("Night ferryman");
  await page.getByRole("button", { name: "Keep changes", exact: true }).click();
  await expect(said).toContainText("Tobin Reed (Ferryman) is in the draft but not saved yet.");
  await expect(draftState).toHaveText("Unsaved changes · 2 characters");
  await expect(page.locator(".world-roster-unsaved")).toHaveCount(2);
  await captureEvidence(page, { path: screenshots ? `${screenshots}/two-unsaved-characters-${width}.png` : info.outputPath("two-unsaved-characters.png"), fullPage: true });
  expect(saves).toHaveLength(0);
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(said).toHaveText("Draft saved with 2 characters as one revision.");
  await expect(page.locator(".world-roster-unsaved")).toHaveCount(0);
  expect(saves).toHaveLength(1);
  expect(saves[0].expectedRevision).toBe(8);
  expect(saves[0].content.playableCharacters.find((entry: { name: string }) => entry.name === "Tobin Reed (Ferryman)").profile.story.role).toBe("Night ferryman");
  expect(questions).toEqual([]);
  expect(saves[0].content.playableCharacters.find((entry: { id: string }) => entry.id === mira.id).profile.story.goals).toBe("Buy back her mother's boat");
  expect(errors).toEqual([]);
});

for (const width of [1440, 390]) test(`Nexus reviews, stops and retries cast suggestions locally at ${width}px`, phoneNightly(width), async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  let hasProvider = false, seedRequests = 0, release!: () => void;
  const expansions: string[] = [], writes: string[] = [];
  const createdId = "a1111111-1111-4111-8111-111111111111";
  let submitted: Record<string, any> | undefined;
  await page.route("**/api/v1/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path.endsWith("/providers")) return route.fulfill({ json: { providers: hasProvider ? [{
      id: "11111111-1111-4111-8111-111111111111", name: "Fixture", providerType: "lm_studio", providerRole: "text",
      baseUrl: "http://fixture.invalid", defaultModel: "fixture-model", configuration: {}, enabled: true, isDefault: true, hasApiKey: false, healthStatus: "unknown"
    }] : [] } });
    if (path.endsWith("/suggest-cast-preview")) {
      const request = route.request().postDataJSON(); expect(request.content.world.title).toBe("Unsaved world"); expect(request.count).toBe(5);
      seedRequests++; return route.fulfill({ json: { seeds: seedRequests === 1 ? [] : ["Mira", "Vale", "Oren"].map((name, i) => ({
        seedId: `11111111-1111-4111-8111-11111111111${i}`, name, role: "Guide", concept: "Lighthouse keeper"
      })) } });
    }
    if (path.endsWith("/generate-preview")) {
      const body = route.request().postDataJSON(); expect(body.campaignUse).toBe("supporting");
      expansions.push(body.seed.name);
      if (expansions.length === 1) await new Promise<void>(resolve => { release = resolve; });
      if (expansions.length === 2) return route.fulfill({ status: 503, json: {} });
      return route.fulfill({ json: { character: { ...character, name: body.seed.name } } });
    }
    if (route.request().method() !== "GET") writes.push(path);
    if (path.endsWith("/worlds") && route.request().method() === "POST") {
      submitted = route.request().postDataJSON(); return route.fulfill({ status: 201, json: { id: createdId } });
    }
    if (path.endsWith("/worlds/" + createdId)) return route.fulfill({ json: { id: createdId, title: "Unsaved world", draftRevision: 1,
      status: "active", draftContent: submitted?.content, versions: [], campaigns: [] } });
    if (path.endsWith("/worlds")) return route.fulfill({ json: { worlds: [] } });
    if (path.endsWith("/campaigns")) return route.fulfill({ json: { campaigns: [] } });
    return route.fulfill({ json: {} });
  });
  const visit = async () => {
    await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/nexus/index.html#world-library`);
    await page.locator("#newWorld").click(); await page.locator("#worldTitle").fill("Unsaved world");
    await page.locator('[data-world-author-step="character"]').click(); await page.locator("#addStartsInStory").click(); await page.getByRole("menuitem", { name: "Suggest cast" }).click();
  };
  await visit();
  const dialog = page.getByRole("dialog", { name: "Suggest cast" });
  await expect(dialog.getByRole("button", { name: "Suggest seeds" })).toBeDisabled();
  await expect(dialog).toContainText("Configure a default text provider");
  hasProvider = true; await page.reload(); await visit();
  await dialog.getByRole("button", { name: "Suggest seeds" }).click(); await expect(dialog).toContainText("No new names");
  await dialog.getByLabel("Direction").fill("Coastal villages"); await dialog.getByRole("button", { name: "Retry" }).click();
  await dialog.getByLabel("Name", { exact: true }).nth(1).fill("Vale Renamed");
  await dialog.getByRole("button", { name: "Expand selected" }).click(); await expect.poll(() => expansions.length).toBe(1);
  await dialog.getByRole("button", { name: "Stop" }).click(); release(); await expect(dialog.getByText("Not generated", { exact: true })).toHaveCount(2);
  const rows = dialog.locator("fieldset");
  await rows.nth(1).getByRole("button", { name: "Retry" }).click(); await expect(rows.nth(1)).toContainText("Failed to generate");
  await rows.nth(1).getByRole("button", { name: "Retry" }).click(); await expect(rows.nth(1)).toContainText("Generated");
  await rows.nth(2).getByRole("button", { name: "Drop" }).click();
  await rows.first().getByRole("button", { name: "Edit character" }).click();
  await page.locator("#characterName").fill("Vale Renamed"); await page.getByRole("button", { name: "Apply to suggestion" }).click();
  await dialog.getByRole("button", { name: "Add selected to draft" }).click(); await expect(dialog).toContainText("already exists");
  await rows.first().getByRole("button", { name: "Edit character" }).click();
  await page.locator("#characterName").fill("Mira Edited"); await page.getByRole("button", { name: "Apply to suggestion" }).click();
  await expect(rows.first().getByLabel("Name", { exact: true })).toHaveValue("Mira Edited");
  page.once("dialog", confirm => confirm.dismiss()); await page.keyboard.press("Escape"); await expect(dialog).toBeVisible();
  await captureEvidence(page, { path: `test-results/review-assets/unified-character-editor-phase-5/suggest-cast-${width}.png` });
  await dialog.getByRole("button", { name: "Add selected to draft" }).click(); await expect(dialog).toBeHidden();
  await expect(page.locator("#worldAuthorDialog")).toContainText("Mira Edited");
  expect(expansions).toEqual(["Mira", "Vale Renamed", "Vale Renamed"]); expect(writes).toEqual([]);
  await page.locator("#saveWorldDraft").click(); await expect.poll(() => writes).toEqual(["/api/v1/worlds"]);
  const roster = submitted?.content?.playableCharacters;
  expect(roster).toHaveLength(2); expect(new Set(roster.map((row: typeof character) => row.id)).size).toBe(2);
  expect(roster).toMatchObject(["Mira Edited", "Vale Renamed"].map(name => ({
    name, campaignUse: "supporting", startingCastDefault: true, alwaysInContext: false, rpgStats: [], defaultTriggers: []
  })));
});

for (const existing of [false, true]) test(`Web-Next Supporting preview preserves ${existing ? "existing" : "empty"} hidden mechanics with durable authoring enabled`, async ({ page }) => {
  const original = { ...character, id: "existing-support", campaignUse: "supporting", startingCastDefault: false, alwaysInContext: false,
    rpgStats: [{ name: "Kept stat", value: 7 }], defaultTriggers: [{ name: "Kept tracker", value: "Watching", rules: "At night" }] };
  const requests: Array<{ path: string; body: any }> = [];
  await page.addInitScript(({ draft, original, existing }) => sessionStorage.setItem("iqn:character-workspace:session:supporting-proof", JSON.stringify({
    version: 1, key: "supporting-proof", origin: "world-creation", mode: existing ? "edit" : "create", workflowId: "supporting-flow", parentRoute: "/app/worlds/new",
    expectedWorldRevision: null, parentDraft: draft, worldContext: draft, rosterSummaries: [], candidate: existing ? original : null, expiresAt: Date.now() + 60000
  })), { draft: world, original, existing });
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() !== "GET") requests.push({ path, body: route.request().postDataJSON() });
    if (path.endsWith("/authoring/capabilities")) return route.fulfill({ json: { enabled: true, supportedKinds: ["character"], limits: { activeJobsPerOwner: 5, maximumInputBytes: 2097152, listPageSize: 20 } } });
    if (path.endsWith("/generate-preview")) return route.fulfill({ json: { character: { ...character, rpgStats: [{ name: "Generated stat", value: 99 }], defaultTriggers: [{ name: "Generated tracker" }] } } });
    if (path.endsWith("/generate-progress")) return route.fulfill({ json: { status: "completed", phase: "completed", progressPercent: 100, message: "Ready" } });
    return route.fulfill({ json: {} });
  });
  await page.route("**/app/worlds/new", route => route.fulfill({ contentType: "text/html", body: "<title>Returned to draft</title>" }));
  if (!existing) await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`${origin}/app/characters/supporting-proof`);
  if (!existing) { await page.getByRole("radio", { name: "Manual" }).click(); await page.getByRole("button", { name: "Continue", exact: true }).click(); }
  else await page.locator('[data-character-stage="identity"]').click();
  await page.getByRole("radio", { name: "Starts in the story" }).click();
  await tick(page.getByRole("checkbox", { name: "Can start as" }), false);
  if (!existing && screenshots) {
    await page.locator("[data-character-placement]").evaluate(element => element.scrollIntoView({ block: "center" }));
    await captureEvidence(page, { path: `${screenshots}/web-next-supporting-generation-390.png` });
  }
  await page.locator('[data-character-stage="method"]').click();
  await page.locator('wa-radio-group[name="characterMethod"] wa-radio[value="ai"]').click();
  await page.locator('[data-prompt="compact"] textarea').fill("A lighthouse guide");
  await page.getByRole("button", { name: "Generate character", exact: true }).click();
  await page.getByRole("dialog", { name: "Replace what you entered?" }).getByRole("button", { name: "Use the generated character", exact: true }).click();
  await expect(page.locator("[data-character-review]")).toContainText("Guide");
  await expect(page.locator('[data-character-stage="mechanics"]')).toBeHidden();
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({ path: "/api/v1/worlds/playable-characters/generate-preview", body: { campaignUse: "supporting" } });
  await page.getByRole("button", { name: existing ? "Keep changes" : "Add to world draft", exact: true }).click();
  const result = await page.evaluate(() => JSON.parse(sessionStorage.getItem("iqn:character-workspace:result:supporting-proof") || "null"));
  expect(result.result.candidate).toMatchObject({ campaignUse: "supporting", rpgStats: existing ? original.rpgStats : [], defaultTriggers: existing ? original.defaultTriggers : [] });
});

for (const existing of [false, true]) test(`Nexus Supporting generation preserves ${existing ? "existing" : "empty"} hidden mechanics`, async ({ page }) => {
  const bodies: any[] = []; let saved: any;
  await page.route("**/api/v1/**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/session")) return route.fulfill({ json: quietLeafApiPayloads().session });
    if (path.endsWith("/providers")) return route.fulfill({ json: { providers: [{ id: "11111111-1111-4111-8111-111111111111", name: "Fixture", providerType: "lm_studio", providerRole: "text", baseUrl: "http://fixture.invalid", defaultModel: "fixture-model", configuration: {}, enabled: true, isDefault: true, hasApiKey: false, healthStatus: "unknown" }] } });
    if (path.endsWith("/generate-preview")) { bodies.push(route.request().postDataJSON()); return route.fulfill({ json: { character } }); }
    if (path.endsWith("/worlds") && route.request().method() === "POST") { saved = route.request().postDataJSON(); return route.fulfill({ status: 201, json: { id: "10000000-0000-4000-8000-000000000001" } }); }
    if (path.endsWith("/worlds")) return route.fulfill({ json: { worlds: [] } });
    if (path.endsWith("/campaigns")) return route.fulfill({ json: { campaigns: [] } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/nexus/index.html#world-library`);
  await page.locator("#newWorld").click(); await page.locator("#worldTitle").fill("Supporting test");
  await page.locator('[data-world-author-step="character"]').click(); await page.locator("#addCanStartAs").click(); await page.locator("#addCanStartAsBlank").click();
  const dialog = page.locator("#worldCharacterEditor");
  if (existing) {
    await dialog.locator("#characterGenerator > summary").click();
    await dialog.locator("#characterGeneratorPrompt").fill("Initial guide");
    await dialog.locator("#generateCharacter").click();
    await expect(dialog.locator("#characterName")).toHaveValue("Mira");
    await dialog.locator("#saveCharacter").click();
    await page.getByRole("button", { name: "Edit Mira" }).click();
  }
  await dialog.locator("#worldCharacterStoryStarts").check(); await dialog.locator("#worldCharacterCanStartAs").uncheck();
  await dialog.locator("#characterGenerator").evaluate((node: HTMLDetailsElement) => { node.open = true; });
  await dialog.locator("#characterGeneratorPrompt").fill("A new guide");
  if (existing) page.once("dialog", confirm => confirm.accept());
  await dialog.locator("#generateCharacter").click();
  await expect(dialog.locator("#characterName")).toHaveValue("Mira");
  await expect(dialog.locator("#characterMechanics")).toBeHidden();
  await dialog.locator("#saveCharacter").click();
  await page.locator("#saveWorldDraft").click();
  await expect.poll(() => saved).toBeTruthy();
  expect(bodies.at(-1)).toMatchObject({ campaignUse: "supporting" });
  expect(saved.content.playableCharacters[0]).toMatchObject({ campaignUse: "supporting", rpgStats: existing ? character.rpgStats : [], defaultTriggers: existing ? character.defaultTriggers : [] });
});

async function section(page: import("@playwright/test").Page, name: string) {
  const continueButton = page.getByRole("button", { name: "Continue in detailed editor", exact: true });
  if (await continueButton.isVisible()) await continueButton.click();
  const select = page.getByRole("combobox", { name: "Section", exact: true });
  if (await select.isVisible()) await select.selectOption({ label: await select.locator("option").filter({ hasText: name }).first().textContent() as string });
  else await page.getByRole("navigation", { name: "Character sections" }).getByRole("button", { name: new RegExp(`^${name} ·`) }).click();
}
