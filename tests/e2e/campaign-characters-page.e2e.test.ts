import { expect, test, type Locator, type Page, type Route } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { captureViewport, setZoom, zoomContext } from "./helpers/native-zoom.js";

/**
 * One journey per Characters origin on the Story page: open Characters from the story view, open the card,
 * edit one section and save, Undo, and check More actions. The Starting Character also saves a mixed Story
 * section (profile, then cast) and runs Organize with AI. No second editor is reachable from any of them.
 */
const campaignId = "11111111-1111-4111-8111-111111111111";
const worldId = "33333333-3333-4333-8333-333333333333";
const versionId = "44444444-4444-4444-8444-444444444444";
const turnId = "55555555-5555-4555-8555-555555555555";
const ids = {
  starting: "66666666-6666-4666-8666-666666666666",
  startingCast: "77777777-7777-4777-8777-777777777777",
  discovered: "88888888-8888-4888-8888-888888888888",
  added: "99999999-9999-4999-8999-999999999999"
} as const;
type Origin = keyof typeof ids;
const names: Record<Origin, string> = { starting: "Iven", startingCast: "Sera", discovered: "Mara", added: "Tobin" };
const legacyPort = process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173";
const screenshotRoot = process.env.CAST_SCREENSHOT_ROOT ?? "test-results/campaign-characters-page";
/** Lifecycle on: the overflow menu holds Merge, Remove, Add to world draft and Ignore for every non-starting origin. */
const NON_STARTING_ACTIONS = ["Merge", "Remove", "Add to world draft", "Ignore"];

type Write = { method: string; path: string; body: any };

/** `flexible_scene` makes a Storyteller campaign, which shows *Available as point of view*; the default is a Game campaign. */
async function fixture(page: Page, turnControlStyle: "flexible_action" | "flexible_scene" = "flexible_action") {
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  let castRevision = 0;
  const writes: Write[] = [];
  const starting = { name: "Iven", revision: 0, profile: { identity: { aliases: [], pronouns: "" }, story: { role: "Courier", personality: "Quiet", goals: "" }, appearance: {}, unclassifiedNotes: "" } as any };
  const observation = (characterId: string, field: string, value: string) => ({ id: crypto.randomUUID(), characterId, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
    evidence: { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara waits at the gate." } });
  /** Observed (story) values and the user's overrides on top, per cast character. */
  const observed: Record<string, Record<string, string>> = { [ids.starting]: {}, [ids.startingCast]: {}, [ids.discovered]: { "story.role": "Gatekeeper" }, [ids.added]: {} };
  const overrides: Record<string, Record<string, string>> = { [ids.starting]: { "story.goals": "Deliver the letter" }, [ids.startingCast]: {}, [ids.discovered]: {}, [ids.added]: { "story.role": "Smith" } };
  const seed = { story: { role: "Guide", goals: "Find home" } };
  const characters: Record<string, any> = {
    [ids.starting]: { id: ids.starting, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 1 },
    [ids.startingCast]: { id: ids.startingCast, name: "Sera", aliases: [], origin: { kind: "world", worldVersionId: versionId, entityId: "world-sera" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1,
      originProfile: { seedEventId: turnId, worldVersionId: versionId, entityId: "world-sera", rosterName: "Sera", rosterAliases: [], legacyCharacterText: "", profile: seed, evidence: { kind: "world", worldVersionId: versionId, sourcePath: "/playableCharacters/1" } },
      campaignProfile: structuredClone(seed), fieldSources: { "story.role": "authored", "story.goals": "authored" } },
    [ids.discovered]: { id: ids.discovered, name: "Mara", aliases: [], origin: { kind: "discovered" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 },
    [ids.added]: { id: ids.added, name: "Tobin", aliases: [], origin: { kind: "manual" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 }
  };
  const character = (id: string) => {
    const person = characters[id];
    const authored = person.campaignProfile ? { "story.role": person.campaignProfile.story.role ?? "", "story.goals": person.campaignProfile.story.goals ?? "" } : {};
    return { ...person, profile: Object.fromEntries(Object.entries({ ...authored, ...observed[id], ...overrides[id] }).filter(([, value]) => value)) };
  };
  const detail = (id: string) => ({ character: character(id), revision: castRevision, boundary,
    observations: Object.entries(observed[id] ?? {}).map(([field, value]) => observation(id, field, value)),
    overrides: Object.entries(overrides[id] ?? {}).map(([field, value]) => ({ field, value, evidence: { kind: "user", editId: crypto.randomUUID(), effectiveTurnNumber: 1 } })),
    autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], editorDestination: null, capabilities: { castEditing: true, castLifecycle: true } });
  const bump = (id: string) => { castRevision++; characters[id].revision++; return { character: character(id), revision: castRevision, boundary }; };
  const campaign = { id: campaignId, title: "Characters fixture", status: "active", activeTurnNumber: 1, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", worldId, worldTitle: "Fixture world",
    worldVersionId: versionId, worldVersionNumber: 1, latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null,
    characterProfileRevision: 0, storyLengthProfile: "standard", storyContextBudgetTokens: 32000, characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    turnControlStyle, textProviderProfileId: null, imageProviderProfileId: null, costInformation: [] };
  const turn = { id: turnId, turnNumber: 1, action: "Look around.", narration: "Mara waits at the gate.", inputMode: "action", inputModeSource: "explicit", choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
    acceptedAt: "2026-09-16T12:00:00.000Z", chronicleRetrieval: null, reportedCost: null };
  const send = (route: Route, value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
  const profileView = () => ({ campaignId, name: starting.name, profile: starting.profile, revision: starting.revision, characterId: null, storedProfile: null, inheritedFromSnapshot: false,
    legacyCharacterText: "Iven", rpgStats: [], defaultTriggers: [] });
  await page.route("**/api/v1/**", async route => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname, method = request.method();
    if (method !== "GET") writes.push({ method, path, body: request.postDataJSON() });
    if (path.includes("/cast")) {
      const tail = path.split("/cast/")[1];
      if (tail === "workspace-status") return send(route, { revision: castRevision, boundary, capabilities: { editing: true, discovery: true, autoMatch: true, backfill: false, context: true }, contextDisabledReason: null,
        counts: { identities: 0, details: 0, conflicts: 0 }, tracking: { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: 0, firstGap: null } });
      if (tail === "discovery") return send(route, { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: 0, firstGap: null });
      if (tail?.startsWith("scans")) return send(route, { scan: null, capabilities: { castBackfill: false } });
      if (tail === "candidates") return send(route, { revision: castRevision, boundary, nextCursor: null, candidates: [] });
      if (!tail) return send(route, { revision: castRevision, boundary, characters: Object.keys(characters).map(character), nextCursor: null, capabilities: { castEditing: true, castLifecycle: true } });
      const [id, action] = tail.split("/");
      if (!characters[id!]) return send(route, { code: "cast_not_found" }, 404);
      if (method === "GET" && !action) return send(route, detail(id!));
      const body = request.postDataJSON();
      if (method === "PATCH" && !action) {
        for (const [field, value] of Object.entries(body.setOverrides ?? {})) overrides[id!]![field] = value as string;
        for (const field of body.clearOverrides ?? []) delete overrides[id!]![field];
        for (const key of ["pinned", "ignored", "name", "aliases", "pointOfViewEligible"]) if (key in body) characters[id!][key] = body[key];
        return send(route, bump(id!));
      }
      if (method === "POST" && action === "authored-profile") {
        const person = characters[id!];
        for (const [field, value] of Object.entries(body.set ?? {})) { person.campaignProfile.story[field.split(".")[1]!] = value; person.fieldSources[field] = "campaign_edit"; }
        for (const field of body.reset ?? []) { person.campaignProfile.story[field.split(".")[1]!] = (seed.story as any)[field.split(".")[1]!] ?? ""; person.fieldSources[field] = "authored"; }
        return send(route, bump(id!));
      }
      return send(route, { code: "unsupported" }, 400);
    }
    if (path === "/api/v1/session") return send(route, { user: { id: worldId, displayName: "Fixture owner", settings: { autoSubmitTurnChoices: true, continuousReading: false, defaultTurnControlStyle: "flexible_action" } }, authentication: "deferred" });
    if (path === "/api/v1/meta") return send(route, { application: { name: "Infinite Quest Nexus", version: "test", commit: null, builtAt: null }, capabilities: { castEditing: true, systemArchive: false } });
    if (path === "/api/v1/providers") return send(route, { providers: [{ id: versionId, name: "Fixture text", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }] });
    if (path === "/api/v1/campaigns") return send(route, { campaigns: [campaign] });
    if (path.endsWith("/sync-status")) return send(route, { ...campaign, campaign, world: { id: worldId, title: "Fixture world", versionNumber: 1, genre: "test", tone: "quiet", premise: "Fixture premise", backgroundStory: "", character: "Iven", firstAction: "Look around.", rules: "", playableCharacters: [] },
      playerConfig: { selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null, characterProfileRevision: 0, rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false },
      pendingGeneration: null, generationRecovery: null, syncToken: "fixture-1", turnWindowMode: "replace", turns: { campaignId, turns: [turn], nextCursor: null } });
    if (path.endsWith("/turns")) return send(route, { campaignId, turns: [turn], nextCursor: null });
    if (path.endsWith("/state")) return send(route, { campaignId, activeTurnNumber: 1, revision: 1, viewedTurnNumber: 1, isCurrent: true, updatedAt: "2026-09-16T12:00:00.000Z", canonicalFacts: [], openThreads: [], continuitySummary: "", scratchpad: "", rpgStats: [], trackers: [], eventTriggers: [], pendingEventTriggers: [], recordedResolution: null });
    if (path.endsWith("/story-memory")) return send(route, { level: "standard", reviewMode: "observe", availableLevels: ["off", "standard", "enhanced", "max"] });
    if (path.endsWith("/character-profile/organize")) return send(route, { candidate: { ...starting.profile, story: { ...starting.profile.story, motivations: "Keep the letter safe" } },
      evidence: [{ path: "story.motivations", source: "Personality", quote: "Quiet" }], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "fixture-1" });
    if (path.endsWith("/character-profile")) {
      if (method === "PUT") { const body = request.postDataJSON(); starting.name = body.name; starting.profile = body.profile; starting.revision++; return send(route, { campaignId, name: starting.name, profile: starting.profile, revision: starting.revision }); }
      return send(route, profileView());
    }
    if (path.endsWith("/memory/metrics")) return send(route, { turns: 1, estimatedCompleteHistoryTokens: 10, memoryCount: 0, embeddedMemories: 0, semanticHealth: { indexedMemories: 0, jobStatus: "idle" } });
    if (path.endsWith("/cost-summary")) return send(route, { hasReportedCosts: false, totals: [] });
    if (path.endsWith("/memory/embedding-config")) return send(route, { enabled: false, retrievalImplementation: "disabled", retrievalShadowEnabled: false, model: null, documentPrefix: null, queryPrefix: null, batchSize: 1 });
    if (path.endsWith("/illustration-config")) return send(route, { enabled: false, sourcePolicy: "off", matchingScope: "world", confidenceProfile: "balanced", repetitionWindow: 5, maxAttempts: 3, segmentWordCount: 500, imagesPerSegment: 1, segmentPromptMode: "direct" });
    if (path.endsWith("/illustrations/segments")) return send(route, { segments: [] });
    if (path.includes("context-preview")) return send(route, { selectedCompression: "none", retrieval: { mode: "local" }, budget: { estimatedSelectedTokens: 0, configuredTokens: 32000, truncated: false }, scopes: { chronicle: [] } });
    return send(route, {});
  });
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`http://127.0.0.1:${legacyPort}/story/${campaignId}*`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`http://127.0.0.1:${legacyPort}/story/${campaignId}`);
  await expect(page.locator("#storyTitle")).toHaveText("Characters fixture");
  return { writes, starting, overrides, characters };
}

/** The story view's own Characters button, outside the Setup menu. */
async function openCharacters(page: Page): Promise<Locator> {
  const button = page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true });
  await expect(button).toBeVisible();
  await button.click();
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".cast-roster-card")).toHaveCount(4);
  // The Starting Character is listed first.
  await expect(dialog.locator(".cast-roster-card").first()).toHaveAttribute("data-character-id", ids.starting);
  return dialog;
}

async function openCard(dialog: Locator, origin: Origin) {
  await dialog.locator(`.cast-roster-card[data-character-id="${ids[origin]}"]`).getByRole("button", { name: names[origin], exact: true }).click();
  await expect(dialog.locator(".character-page h1")).toHaveText(names[origin]);
}

const section = (dialog: Locator, name: string) => dialog.locator(`.character-page-section[data-section="${name}"]`);

/** No other editor for a campaign character exists or is offered anywhere on the page. */
async function expectNoSecondEditor(page: Page) {
  for (const id of ["editCharacterProfileDialog", "btnOpenEditCharacterProfile", "characterDialog"]) await expect(page.locator(`#${id}`)).toHaveCount(0);
  for (const name of ["Edit main character", "Edit Character Profile", "Edit character"])
    await expect(page.getByRole("button", { name, exact: true, includeHidden: true })).toHaveCount(0);
  await expect(page.locator("#campaignCastDialog")).not.toContainText(/main character/iu);
}

async function expectMoreActions(dialog: Locator, expected: string[]) {
  const more = dialog.getByRole("button", { name: "More actions", exact: true });
  if (!expected.length) { await expect(more).toHaveCount(0); return; }
  await more.click();
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByRole("menu").getByRole("menuitem")).toHaveText(expected);
  await more.click();
  await expect(dialog.getByRole("menu")).toHaveCount(0);
}

async function shoot(page: Page, name: string) {
  await mkdir(screenshotRoot, { recursive: true });
  await page.screenshot({ path: resolve(screenshotRoot, `${name}.png`), fullPage: true });
}

const ROLE_EDITS: Record<Exclude<Origin, "starting">, { before: string; after: string }> = {
  startingCast: { before: "Guide", after: "Lighthouse keeper" },
  discovered: { before: "Gatekeeper", after: "Harbor guide" },
  added: { before: "Smith", after: "Armorer" }
};

for (const width of [1366, 390]) {
  test(`Starting Character journey at ${width}px: mixed Story save, Undo and Organize`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    const api = await fixture(page);
    const dialog = await openCharacters(page);
    await shoot(page, `characters-cards-${width}`);
    await openCard(dialog, "starting");
    await expect(dialog.locator(".character-page-badges")).toContainText("Started as");
    await expect(dialog.locator(".character-page-badges")).toContainText("Point of view");
    await expect(dialog.getByRole("button", { name: "Pin", exact: true })).toHaveCount(0);
    await expectMoreActions(dialog, []);
    await expectNoSecondEditor(page);
    await shoot(page, `characters-starting-${width}`);

    // A mixed Story save: Personality goes to the profile, Goals to the cast, in that order.
    const story = section(dialog, "Story");
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await story.getByLabel("Personality", { exact: true }).fill("Wary");
    await story.getByLabel("Goals", { exact: true }).fill("Reach the coast");
    await shoot(page, `characters-starting-story-edit-${width}`);
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Personality and Goals.");
    const saves = api.writes;
    expect(saves.map(write => `${write.method} ${write.path.split(`/campaigns/${campaignId}`)[1]}`)).toEqual(["PUT /character-profile", `PATCH /cast/${ids.starting}`]);
    expect(saves[0]!.body.profile.story.personality).toBe("Wary");
    expect(saves[1]!.body.setOverrides).toEqual({ "story.goals": "Reach the coast" });
    await expect(story).toContainText("Wary"); await expect(story).toContainText("Reach the coast");

    // Undo puts both back, in the same order.
    await story.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Undone.");
    expect(api.starting.profile.story.personality).toBe("Quiet");
    expect(api.overrides[ids.starting]!["story.goals"]).toBe("Deliver the letter");
    await expect(story).toContainText("Quiet"); await expect(story).toContainText("Deliver the letter");

    // Organize with AI proposes, then applies only the ticked fields through the profile.
    const before = api.writes.length;
    await dialog.getByRole("button", { name: "Organize with AI", exact: true }).click();
    const review = dialog.locator(".profile-organize-review");
    await expect(review).toContainText("Proposed: Keep the letter safe");
    await shoot(page, `characters-starting-organize-${width}`);
    await review.getByRole("button", { name: "Apply selected", exact: true }).click();
    await expect(dialog.locator(".cast-organize")).toContainText("Applied the selected proposals.");
    const organized = api.writes.slice(before).filter(write => write.path.endsWith("/character-profile"));
    expect(organized).toHaveLength(1);
    expect(organized[0]!.body).toMatchObject({ editSource: "ai_organized", profile: { story: { motivations: "Keep the letter safe" } } });
    await expect(story).toContainText("Keep the letter safe");
    await expectNoSecondEditor(page);
    expect(errors).toEqual([]);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  });

  for (const origin of ["startingCast", "discovered", "added"] as const) test(`${origin} journey at ${width}px: Identity Edit, Save, Undo and More actions`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width, height: 900 });
    const api = await fixture(page);
    const dialog = await openCharacters(page);
    await openCard(dialog, origin);
    await expect(dialog.locator(".character-page-badges")).not.toContainText("Point of view");
    await expect(dialog.getByRole("button", { name: "Pin", exact: true })).toBeVisible();
    await expectMoreActions(dialog, NON_STARTING_ACTIONS);
    await expectNoSecondEditor(page);
    await shoot(page, `characters-${origin}-${width}`);

    // Role is in Identity for every origin.
    const { before, after } = ROLE_EDITS[origin];
    const story = section(dialog, "Identity");
    await expect(story).toContainText(before);
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(story.getByLabel("Role", { exact: true })).toHaveValue(before);
    await story.getByLabel("Role", { exact: true }).fill(after);
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Role.");
    await expect(story).toContainText(after);
    const saved = api.writes.at(-1)!;
    if (origin === "startingCast") expect(saved).toMatchObject({ method: "POST", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}/authored-profile`, body: { set: { "story.role": after } } });
    else expect(saved).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids[origin]}`, body: { setOverrides: { "story.role": after } } });
    await shoot(page, `characters-${origin}-saved-${width}`);

    const count = api.writes.length;
    await story.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Undone.");
    expect(api.writes).toHaveLength(count + 1);
    await expect(story).toContainText(before);
    await expect(story).not.toContainText(after);
    await expectNoSecondEditor(page);
    expect(errors).toEqual([]);
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  });
}

test("Available as point of view: tick it in Identity Edit on a Discovered character, Save, reload, and it is still ticked", async ({ page }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  const api = await fixture(page, "flexible_scene");
  let dialog = await openCharacters(page);
  // The Starting Character's box is checked and locked.
  await openCard(dialog, "starting");
  const startingBox = section(dialog, "Identity").getByLabel("Available as point of view", { exact: true });
  await expect(startingBox).toBeChecked(); await expect(startingBox).toBeDisabled();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await openCard(dialog, "discovered");
  const identity = section(dialog, "Identity");
  const box = identity.getByLabel("Available as point of view", { exact: true });
  // Read-only outside Edit; Identity's Edit opens it with the section's other fields.
  await expect(box).not.toBeChecked(); await expect(box).toBeDisabled();
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(box).toBeEnabled();
  await box.check();
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Available as point of view.");
  await expect(box).toBeChecked(); await expect(box).toBeDisabled();
  expect(api.writes.at(-1)).toMatchObject({ method: "PATCH", path: `/api/v1/campaigns/${campaignId}/cast/${ids.discovered}`, body: { pointOfViewEligible: true, expectedCharacterRevision: 0 } });
  await shoot(page, "characters-discovered-point-of-view");
  await page.reload();
  await expect(page.locator("#storyTitle")).toHaveText("Characters fixture");
  dialog = await openCharacters(page);
  await openCard(dialog, "discovered");
  await expect(section(dialog, "Identity").getByLabel("Available as point of view", { exact: true })).toBeChecked();
  await expectNoSecondEditor(page);
  expect(errors).toEqual([]);
});

test("Available as point of view is hidden in a Game campaign", async ({ page }) => {
  await fixture(page);
  const dialog = await openCharacters(page);
  await openCard(dialog, "discovered");
  await expect(section(dialog, "Identity")).toBeVisible();
  await expect(dialog.getByText("Available as point of view")).toHaveCount(0);
});

for (const origin of ["starting", "startingCast", "discovered", "added"] as const) test(`${origin} page opens and cancels a section edit at native 200 percent zoom`, async ({}, info) => {
  const context = await zoomContext(info, "characters-native-zoom-");
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await fixture(page);
    await setZoom(context, page, `http://127.0.0.1:${legacyPort}`);
    const dialog = await openCharacters(page);
    await openCard(dialog, origin);
    await captureViewport(context, page, screenshotRoot, `characters-${origin}-native-zoom-200`);
    const story = section(dialog, "Story");
    const edit = story.getByRole("button", { name: "Edit", exact: true });
    await edit.focus(); await expect(edit).toBeInViewport(); await page.keyboard.press("Enter");
    const save = story.getByRole("button", { name: "Save", exact: true });
    await save.scrollIntoViewIfNeeded(); await expect(save).toBeInViewport();
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    await captureViewport(context, page, screenshotRoot, `characters-${origin}-native-zoom-200-editing`);
    await story.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(save).toHaveCount(0);
    await expectNoSecondEditor(page);
  } finally { await context.close(); }
});
