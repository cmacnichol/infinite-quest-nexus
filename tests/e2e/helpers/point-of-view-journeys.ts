import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { generationRequestSchema, pointOfViewSelectionSchema, type PointOfViewSelection } from "../../../packages/contracts/src/index.js";
import { quietLeafApiPayloads } from "../../fixtures/quiet-leaf-payloads.js";
import { captureEvidence } from "./evidence.js";
import { chooseOption, chosenValue } from "./controls.js";
import { webNextStory } from "./web-next-story.js";

export type Surface = "legacy" | "web-next";
const origins = {
  legacy: `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}/story/`,
  "web-next": `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}/app/story/`
} as const;
const controls = {
  legacy: { draft: "#freeAction", submit: "#btnTakeAction", choice: "#choiceArea .choice", list: "#pointOfViewSelect", detail: "#pointOfViewDetail", recovery: "#generationRecoveryPanel", discard: "#btnDiscardGenerationRecovery" },
  "web-next": { draft: webNextStory.draft, submit: webNextStory.submit, choice: webNextStory.choice, list: "#pointOfViewSelect [part~='combobox']", detail: "#pointOfViewSelect [part~='hint']", recovery: "[data-story-recovery]", discard: "[data-action='discard-generation']" }
} as const;

const jobId = "55555555-5555-4555-8555-555555555555";
const timestamp = "2026-09-18T00:00:00.000Z";
export const people = { iven: "a1111111-1111-4111-8111-111111111111", sera: "a2222222-2222-4222-8222-222222222222", tobin: "a3333333-3333-4333-8333-333333333333" } as const;

type Outcome = "queued" | "refused" | "unavailable" | "completed";
export interface PointOfViewApi {
  readonly campaignId: string;
  readonly writes: Array<Record<string, unknown>>;
  readonly errors: string[];
  readonly unhandled: string[];
  listReads: number;
  list: PointOfViewSelection;
  /** What the next submission leads to. */
  next: Outcome;
  job: Exclude<Outcome, "refused"> | null;
}

function selection(change: Partial<PointOfViewSelection> = {}): PointOfViewSelection {
  const person = (characterId: string, name: string, more: Partial<PointOfViewSelection["candidates"][number]> = {}) =>
    ({ characterId, name, startingCharacter: false, status: "alive", thin: false, lastKnownLocation: null, ...more });
  return pointOfViewSelectionSchema.parse({
    playMode: "story_only", available: true, unavailableReason: null, startingCharacterId: people.iven, selectedCharacterId: people.iven, fallback: null,
    candidates: [
      person(people.iven, "Iven", { startingCharacter: true }),
      person(people.sera, "Sera", { lastKnownLocation: { value: "The lighthouse", turnNumber: 1 } }),
      person(people.tobin, "Tobin", { thin: true })
    ], ...change
  });
}

/** Opens the Story page of a campaign with one accepted turn, led by the Starting Character. Every test has its own state. */
async function openStory(page: Page, surface: Surface, options: { game?: boolean; list?: Partial<PointOfViewSelection> } = {}): Promise<PointOfViewApi> {
  const fixture = quietLeafApiPayloads({ turnControlStyle: options.game ? "flexible_action" : "flexible_scene" }), { campaignId } = fixture;
  const api: PointOfViewApi = { campaignId, writes: [], errors: [], unhandled: [], listReads: 0, list: selection(options.list), next: "completed", job: null };
  const job = { id: jobId, campaignId, expectedTurnNumber: 2, action: "", requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit", operationKind: "append",
    replacementTurnId: null, attempts: 1, resultTurnId: null as string | null, createdAt: timestamp, updatedAt: timestamp, partialNarration: null };
  const snapshot = () => api.job === "completed" ? { ...job, status: "completed", resultTurnId: "88888888-8888-4888-8888-888888888888", errorCode: null, errorMessage: null }
    : api.job === "unavailable" ? { ...job, status: "recoverable", errorCode: "generation_failed", errorMessage: "Generation could not be completed.",
      diagnostic: { code: "pov_character_unavailable", operation: "story_generation", action: "discard_and_reenqueue" } }
      : { ...job, status: "generating", errorCode: null, errorMessage: null };
  const ledBy = () => api.writes.at(-1)?.pointOfViewCharacterId ?? null;
  const acceptedTurn = () => ({ id: "88888888-8888-4888-8888-888888888888", turnNumber: 2, action: job.action, inputMode: "scene", inputModeSource: "explicit", narration: "Accepted fixture turn.",
    choices: ["Light the lamp"], customActionSuggestion: "", imagePrompt: "", imageUrl: null, acceptedAt: timestamp, chronicleRetrieval: null, reportedCost: null, pointOfViewCharacterId: ledBy() });
  const turns = () => api.job === "completed" ? { ...fixture.turns, turns: [...fixture.turns.turns, acceptedTurn()] } : fixture.turns;
  const sync = () => {
    const activeTurnNumber = api.job === "completed" ? 2 : 1;
    return { ...fixture.syncStatus, campaign: { ...fixture.syncStatus.campaign, activeTurnNumber }, activeTurnNumber, turns: turns(),
      pendingGeneration: api.job === "queued" ? snapshot() : null, generationRecovery: api.job === "unavailable" ? snapshot() : null };
  };
  page.on("pageerror", (error) => api.errors.push(error.message));
  page.on("console", (message) => { if (message.type() === "error" && !/status of (?:409|422)/u.test(message.text())) api.errors.push(message.text()); });
  await page.addInitScript(() => Object.defineProperty(window, "EventSource", { configurable: true, value: undefined }));
  await page.route("**/vendor/photoswipe/photoswipe.css", (route) => route.fulfill({ contentType: "text/css", body: "" }));
  const base = `/api/v1/campaigns/${campaignId}`;
  const reads: Record<string, () => unknown> = {
    "/api/v1/session": () => fixture.session,
    "/api/v1/meta": () => ({ application: { name: "Infinite Quest Nexus", version: "test", commit: null, builtAt: null }, capabilities: { systemArchive: false } }),
    "/api/v1/providers": () => ({ providers: [{ id: "77777777-7777-4777-8777-777777777777", name: "Fixture text provider", providerType: "openai_compatible", providerRole: "text" }] }),
    "/api/v1/campaigns": () => fixture.campaigns,
    "/api/v1/worlds": () => fixture.worlds,
    [`${base}/sync-status`]: sync,
    [`${base}/turns`]: turns,
    [`${base}/state`]: () => fixture.runtimeState,
    [`${base}/state/inspection`]: () => fixture.runtimeState,
    [`${base}/story-memory`]: () => ({ level: "off", reviewMode: "off", availableLevels: ["off"] }),
    [`${base}/illustration-config`]: () => fixture.illustrationConfig,
    [`${base}/illustration-segments`]: () => fixture.illustrationSegments,
    [`${base}/image-jobs`]: () => ({ jobs: [] }),
    [`${base}/cast/point-of-view`]: () => { api.listReads += 1; return api.list; },
    "/api/v1/turns/88888888-8888-4888-8888-888888888888/illustration-resolution": () => ({ id: "99999999-9999-4999-8999-999999999999", campaignId, turnId: "88888888-8888-4888-8888-888888888888",
      sourcePolicy: "library_only", matchingScope: "campaign", confidenceProfile: "strict", status: "no_match", selectedAssetId: null, selectedScore: null, resolvedThreshold: null,
      algorithmVersion: "fixture-v1", imageJobId: null, reasonCode: null, createdAt: timestamp, updatedAt: timestamp, completedAt: timestamp, candidates: [] }),
    [`/api/v1/generation-jobs/${jobId}`]: snapshot,
    [`/api/v1/generation-jobs/${jobId}/result`]: () => ({ ...snapshot(), ...acceptedTurn(), id: jobId, modelMetadata: null, mechanics: null, stateSnapshot: {} }),
    [`${base}/activity`]: () => ({ version: 1, events: [], nextBefore: null, nextAfter: null, hasMore: false,
      coverage: { capturedSince: timestamp, retentionDays: 30, oldestAvailableSequence: null, latestPublishedSequence: "0", pendingPublication: false, incomplete: false, resetRequired: false } })
  };
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname, method = request.method();
    const respond = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (method === "GET" && path === `/api/v1/generation-jobs/${jobId}/stream`) return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify(snapshot())}\n\n` });
    if (method === "GET" && reads[path]) return respond(reads[path]());
    if (method === "POST" && path === `${base}/generations`) {
      const body = generationRequestSchema.parse(request.postDataJSON());
      api.writes.push(body); job.action = body.action;
      if (api.next === "refused") {
        // The character was removed meanwhile, so the next list no longer offers them.
        api.list = { ...api.list, candidates: api.list.candidates.filter((person) => person.characterId !== body.pointOfViewCharacterId) };
        return respond({ error: "The point-of-view character was removed or merged. Choose another point of view.", code: "pov_character_unavailable" }, 422);
      }
      api.job = api.next;
      if (api.job === "completed" && body.pointOfViewCharacterId) api.list = { ...api.list, selectedCharacterId: body.pointOfViewCharacterId };
      return respond({ id: jobId, status: "queued", duplicate: false, operationKind: "append", replacementTurnId: null }, 202);
    }
    // The workflow retries a first recoverable attempt by itself. The server refuses that for this error.
    if (method === "POST" && path === `/api/v1/generation-jobs/${jobId}/retry`) return respond({ error: "This generation job cannot be retried." }, 409);
    if (method === "POST" && path === `/api/v1/generation-jobs/${jobId}/discard`) { api.job = null; return respond({ id: jobId, status: "discarded", duplicate: false, operationKind: "append", replacementTurnId: null }, 202); }
    api.unhandled.push(`${method} ${path}`);
    return respond({ error: `Missing fixture route: ${method} ${path}` }, 404);
  });
  if (surface === "legacy") {
    const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
    await page.route(`**/story/${campaignId}`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  }
  await page.goto(`${origins[surface]}${campaignId}`);
  await expect(page.locator(controls[surface].draft)).toBeVisible();
  return api;
}

const selector = (page: Page) => page.getByRole("combobox", { name: "Point of view" });
const expectClean = (api: PointOfViewApi) => { expect(api.unhandled).toEqual([]); expect(api.errors).toEqual([]); };

/** The Story page's point-of-view journeys. Both clients must behave the same. */
export function pointOfViewJourneys(surface: Surface): void {
  const ui = controls[surface];

  test("switching sends the chosen id and the placeholder names them", async ({ page }) => {
    const api = await openStory(page, surface);
    await expect.poll(() => chosenValue(selector(page))).toBe(people.iven);
    await expect(page.locator(ui.draft)).toHaveAttribute("placeholder", "What does Iven do?");
    await chooseOption(selector(page), people.sera);
    await expect(page.locator(ui.draft)).toHaveAttribute("placeholder", "What does Sera do?");
    await expect(page.locator(ui.detail)).toHaveText("Last seen: The lighthouse (turn 1)");
    await page.locator(ui.draft).fill("She climbs the stairs.");
    await page.locator(ui.submit).click();
    await expect(page.getByText("Accepted fixture turn.", { exact: true }).first()).toBeVisible();
    expect(api.writes).toHaveLength(1);
    expect(api.writes[0]).toMatchObject({ action: "She climbs the stairs.", pointOfViewCharacterId: people.sera });
    // The new turn was written for Sera, so its choices are shown for Sera.
    await expect.poll(() => chosenValue(selector(page))).toBe(people.sera);
    await expect(page.locator(ui.detail)).toContainText("Current");
    await expect(page.locator(ui.choice)).toHaveCount(1);
    expectClean(api);
  });

  test("a thin character shows the notice and can still be chosen", async ({ page }) => {
    const api = await openStory(page, surface);
    await chooseOption(selector(page), people.tobin);
    await expect(page.locator("#pointOfViewNotice")).toHaveText("Only a name so far.");
    await expect(page.getByRole("button", { name: "Flesh out", exact: true })).toBeVisible();
    await page.locator(ui.draft).fill("He steps out of the crowd.");
    await page.locator(ui.submit).click();
    await expect.poll(() => api.writes.length).toBe(1);
    expect(api.writes[0]).toMatchObject({ pointOfViewCharacterId: people.tobin });
    expectClean(api);
  });

  test("a refused turn keeps the direction and reads the list again", async ({ page }) => {
    const api = await openStory(page, surface);
    api.next = "refused";
    await chooseOption(selector(page), people.sera);
    await page.locator(ui.draft).fill("She climbs the stairs.");
    await page.locator(ui.submit).click();
    await expect.poll(() => chosenValue(selector(page))).toBe(people.iven);
    await expect(page.locator("#pointOfViewNotice")).toHaveText("Sera is no longer available as point of view. The next turn follows Iven.");
    await expect(page.locator(ui.draft)).toHaveValue("She climbs the stairs.");
    expect(api.writes).toHaveLength(1);
    expectClean(api);
  });

  test("a turn whose character became unavailable offers to choose again", async ({ page }) => {
    const api = await openStory(page, surface);
    api.next = "unavailable";
    await chooseOption(selector(page), people.sera);
    await page.locator(ui.draft).fill("She climbs the stairs.");
    await page.locator(ui.submit).click();
    await expect(page.locator(ui.recovery)).toContainText("The chosen point-of-view character can no longer lead this turn. Discard it, then choose again.");
    api.list = { ...api.list, candidates: api.list.candidates.filter((person) => person.characterId !== people.sera) };
    await expect(page.locator(ui.discard)).toHaveText("Discard and choose again");
    await page.locator(ui.discard).click();
    await expect(page.locator(ui.draft)).toHaveValue("She climbs the stairs.");
    await expect.poll(() => chosenValue(selector(page))).toBe(people.iven);
    await expect(selector(page)).toBeEnabled();
    expectClean(api);
  });

  test("without Story Memory the control explains what to turn on", async ({ page }) => {
    const api = await openStory(page, surface, { list: { available: false, unavailableReason: "story_memory_off" } });
    await expect(selector(page)).toBeDisabled();
    await expect(page.locator("#pointOfViewNotice")).toHaveText("Turn on Story Memory to change the point of view.");
    expectClean(api);
  });

  test("a Game campaign has no selector and does not ask for the list", async ({ page }) => {
    const api = await openStory(page, surface, { game: true });
    await expect(page.locator(ui.choice).first()).toBeVisible();
    await expect(selector(page)).toHaveCount(0);
    expect(api.listReads).toBe(0);
    expectClean(api);
  });

  test("switching hides the last turn's choices, keeps typed text, and switching back restores them", async ({ page }) => {
    const api = await openStory(page, surface);
    await expect(page.locator(ui.choice)).toHaveCount(3);
    await page.locator(ui.draft).fill("A bell rings somewhere.");
    await selector(page).focus();
    await chooseOption(selector(page), people.sera);
    await expect(page.locator(ui.choice)).toHaveCount(0);
    await expect(page.locator(ui.draft)).toHaveValue("A bell rings somewhere.");
    await expect(selector(page)).toBeFocused();
    await chooseOption(selector(page), people.iven);
    await expect(page.locator(ui.choice)).toHaveCount(3);
    await expect(page.locator(ui.draft)).toHaveValue("A bell rings somewhere.");
    // A choice that was selected for Iven is not sent for Sera.
    await page.locator(ui.draft).fill("");
    await page.locator(ui.choice).last().click();
    await expect(page.locator(ui.draft)).toHaveValue("Wait for a signal");
    await chooseOption(selector(page), people.sera);
    await expect(page.locator(ui.draft)).toHaveValue("");
    expectClean(api);
  });

  test("the selector and the input fit at 390 pixels", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const api = await openStory(page, surface);
    api.list = selection({ candidates: api.list.candidates.map((person) => person.characterId === people.sera ? { ...person, name: "Seraphina of the Long Northern Lighthouse Road".padEnd(120, " Keeper") } : person) });
    await page.reload();
    await chooseOption(selector(page), people.sera);
    await selector(page).scrollIntoViewIfNeeded();
    for (const locator of [selector(page), page.locator(ui.draft)]) {
      const box = (await locator.boundingBox())!;
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
    }
    expect((await page.locator(ui.list).boundingBox())!.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
    await captureEvidence(page, { path: `test-results/review-assets/point-of-view/${surface}-390.png` });
    expectClean(api);
  });

  test("a page reload during generation keeps the submitted character", async ({ page }) => {
    const api = await openStory(page, surface);
    api.next = "queued";
    await chooseOption(selector(page), people.sera);
    await page.locator(ui.draft).fill("She climbs the stairs.");
    await page.locator(ui.submit).click();
    await expect.poll(() => api.writes.length).toBe(1);
    // Nexus hides the input while a turn is being written, and Web-Next locks it. It comes back when the turn needs attention.
    if (surface === "legacy") await expect(selector(page)).toBeHidden(); else await expect(selector(page)).toBeDisabled();
    await page.reload();
    await expect.poll(() => api.listReads).toBe(2);
    api.job = "unavailable";
    await expect(page.locator(ui.discard)).toHaveText("Discard and choose again");
    await page.locator(ui.discard).click();
    await expect.poll(() => chosenValue(selector(page))).toBe(people.sera);
    await expect(selector(page)).toBeEnabled();
    expect(api.writes).toHaveLength(1);
    expectClean(api);
  });
}
