import { installLegacyUiFixture, legacyUiFixture } from "./helpers/legacy-ui-fixtures.js";
import { characterProfileSchema } from "../../packages/contracts/src/index.js";
import { openNexusCampaign } from "./helpers/campaign-characters-fixture.js";
import { tabTo } from "./helpers/keyboard.js";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { chromium, expect, test, type Page, type Route, type Locator } from "@playwright/test";

import { resolve } from "node:path";
import { captureEvidence, evidenceEnabled } from "./helpers/evidence.js";
import { phoneNightly } from "../helpers/test-scope.js";
import { webNextStory } from "./helpers/web-next-story.js";
import { chooseOption, chosenValue, optionsOf } from "./helpers/controls.js";
import { routeWorldDraftPromotion, saveWithDefaultChoices } from "./helpers/world-draft-promotion.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const worldId = "33333333-3333-4333-8333-333333333333";
const versionId = "44444444-4444-4444-8444-444444444444";
const protagonistId = "66666666-6666-4666-8666-666666666666";
const candidateId = "88888888-8888-4888-8888-888888888888";
const screenshotRoot = process.env.CAST_SCREENSHOT_ROOT;

async function openTrackingTools(dialog: Locator) {
  const details = dialog.locator(".cast-roster-tools");
  await expect(details).toBeVisible();
  if (!await details.evaluate(el => (el as HTMLDetailsElement).open)) await details.locator("summary").click();
}

async function openReview(dialog: Locator) {
  if (await dialog.getAttribute("id") === "campaignCastDialog") {
    await dialog.getByRole("button", { name: /^Needs attention(?: \(\d+\))?$/ }).click();
    await expect(dialog.getByText("Loading identity questions…")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Review identity questions and details", exact: true }).click();
  } else { await openTrackingTools(dialog); await dialog.getByRole("button", { name: "Review character changes", exact: true }).click(); }
}

async function recoveryWorkspace(page: Page, kind: "forward" | "scan") {
  await page.route("**/cast/workspace-status", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    revision: 0, boundary: { turnNumber: 1, timelineRevision: 0 }, capabilities: { editing: true, discovery: true, autoMatch: true, backfill: true, context: true },
    contextDisabledReason: null, counts: { identities: 0, details: 0, conflicts: 0 },
    tracking: { enabled: true, state: "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0,
      firstGap: { turnNumber: 1, jobId: candidateId, status: "failed", diagnosticCode: "provider_timeout" } },
    recovery: { kind, turnNumber: 1, jobId: candidateId, scanId: kind === "scan" ? candidateId : null, scanStatus: kind === "scan" ? "failed" : null }
  }) }));
}

for (const width of [1280, 390]) test(`legacy previews and controls an explicit history scan at ${width}px`, phoneNightly(width), async ({ page }) => {
  const pageErrors: string[] = [];
  const consoleErrors: { text: string; url: string }[] = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push({ text: message.text(), url: message.location().url }); });
  await page.setViewportSize({ width, height: 1000 });
  await fixture(page);
  let scan: any = null;
  const starts: any[] = [];
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  await page.route("**/cast/scans**", async route => {
    const path = new URL(route.request().url()).pathname;
    const send = (value: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    if (path.endsWith("/preview")) return send({ fromTurn: 1, throughTurn: 1, boundary, turnCount: 1, factPolicy: "outfit_v3", estimatedChunkRequests: 1,
      completedChunkReceipts: 0, completedTurns: 0, manualScanTurns: [], providerProfileId: versionId, selection: { kind: "model", modelId: "fixture-model" } });
    if (route.request().method() === "GET") return send({ scan, capabilities: { castBackfill: true } });
    if (path.endsWith("/scans")) {
      starts.push(route.request().postDataJSON());
      scan = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 0, firstFailedTurn: null, pendingReviewCount: 0, status: "queued" };
    } else scan.status = path.endsWith("/pause") ? "paused" : path.endsWith("/resume") ? "queued" : "cancelled";
    return send(scan);
  });
  await open(page);
  await expect(page).toHaveURL(new RegExp(`/story/${campaignId}$`));
  const dialog = page.locator("#campaignCastDialog");
  await openTrackingTools(dialog);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/roster-${width}.png` });
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Start scan", exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Preview scan", exact: true }).click();
  await expect(dialog).toContainText("fixture-model");
  await expect(dialog).toContainText("1 estimated request");
  await expect(dialog).toContainText("Character tracking uses V3 and can include status observations and changes of clothes.");
  expect(starts).toEqual([]);
  if (screenshotRoot) await captureEvidence(page, { path: `${screenshotRoot}/scan-preview-${width}.png`, fullPage: true });
  await dialog.getByRole("button", { name: "Start scan", exact: true }).click();
  await expect(dialog).toContainText("0 of 1 turns complete");
  expect(starts).toHaveLength(1);
  expect(starts[0]).toMatchObject({ fromTurn: 1, throughTurn: 1, expectedBoundary: boundary });
  await dialog.getByRole("button", { name: "Pause scan", exact: true }).click();
  await expect(dialog).toContainText("Scan paused");
  await dialog.getByRole("button", { name: "Resume scan", exact: true }).click();
  await expect(dialog).toContainText("Scan queued");
  await dialog.getByRole("button", { name: "Cancel scan", exact: true }).click();
  await expect(dialog).toContainText("Scan cancelled");
  await expect(dialog).toContainText("keeps characters already discovered");
  if (screenshotRoot) await captureEvidence(page, { path: `${screenshotRoot}/scan-cancelled-${width}.png`, fullPage: true });
  expect(pageErrors).toEqual([]);
  // The isolated Vite fixture does not copy the optional PhotoSwipe stylesheet.
  expect(consoleErrors.filter(error => !(error.url.endsWith("/vendor/photoswipe/photoswipe.css")
    && error.text === "Failed to load resource: the server responded with a status of 404 (Not Found)")
    && !(error.url.endsWith("/nexus/@vite/client") && (error.text.includes("ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS") || error.text.startsWith("[vite] failed to connect to websocket") || error.text.startsWith("Failed to send error to Vite server"))))).toEqual([]);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
});

for (const surface of ["legacy", "next"]) test(`history scan updates progress and automatic jobs without refresh on ${surface}`, async ({ page }) => {
  await fixture(page);
  const scan = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 0, pendingReviewCount: 0, status: "running" };
  const jobs = { queued: 8, runningTurn: 9 as number | null, retryWait: 1, failed: 2, complete: 4 };
  await page.route("**/cast/discovery", route => route.fulfill({ json: {
    enabled: true, activeTurnNumber: 16, coverageStartTurn: 1, trackedThroughTurn: 0, state: "catching_up",
    unresolvedCount: 0, firstGap: null, automaticJobs: jobs
  } }));
  await page.route("**/cast/scans**", route => route.fulfill({ json: route.request().url().endsWith("/scans")
    ? { scan, capabilities: { castBackfill: true } } : scan }));
  if (surface === "legacy") await open(page);
  else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click();
  await expect(dialog).toContainText("processing turn 9");
  await expect(dialog).toContainText("8 queued · 1 waiting to retry · 2 failed · 4 complete");
  await expect(dialog).toContainText("Scan running");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/live-scan-${surface}.png` });
  jobs.runningTurn = null;
  jobs.complete++;
  scan.status = "complete";
  scan.completeTurns = 1;
  await expect(dialog).toContainText("1 of 1 turns complete");
  await expect(dialog).toContainText("no turn running");
  await expect(dialog).toContainText("5 complete");
});

/** The scans endpoint of a campaign whose earlier turns are read by the server itself. */
async function automaticReading(page: Page, state: { automatic: Record<string, unknown>; scan: Record<string, unknown> | null }) {
  const asked: unknown[] = [];
  await page.route("**/cast/scans**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/automatic")) {
      asked.push(route.request().postDataJSON());
      state.automatic = { state: "waiting", untrackedTurns: 6, problem: null };
      return route.fulfill({ status: 202, json: { automatic: state.automatic } });
    }
    if (path.endsWith("/scans")) return route.fulfill({ json: { scan: state.scan, automatic: state.automatic, capabilities: { castBackfill: true } } });
    return route.fulfill({ json: state.scan });
  });
  return asked;
}
const readingScan = { id: candidateId, fromTurn: 1, throughTurn: 6, completeTurns: 0, failedTurns: 0, firstFailedTurn: null, pendingReviewCount: 0, status: "running" };

for (const width of [1280, 390]) test(`the character list follows the reading of the earlier story without a click at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page);
  const state: Parameters<typeof automaticReading>[1] = { automatic: { state: "waiting", untrackedTurns: 6, problem: null }, scan: null };
  const asked = await automaticReading(page, state);
  await openNext(page);
  const dialog = page.locator("#campaignCastDialog"), line = dialog.locator("[data-story-reading]");
  await expect(line).toHaveText("6 earlier turns have not been read for characters yet. This starts by itself in a moment.");
  await expect(dialog.getByRole("button", { name: "Retry character tracking", exact: true })).toHaveCount(0);
  state.automatic = { state: "scanning", untrackedTurns: 4, problem: null }; state.scan = { ...readingScan, completeTurns: 2 };
  await expect(line).toHaveText("Reading the story for characters: 2 of 6 turns read.", { timeout: 15_000 });
  await captureEvidence(dialog, { path: info.outputPath(`reading-${width}.png`) });
  state.automatic = { state: "up_to_date", untrackedTurns: 0, problem: null }; state.scan = { ...readingScan, completeTurns: 6, status: "complete" };
  await expect(line).toHaveCount(0, { timeout: 15_000 });
  expect(asked).toEqual([]);
  // The dialog has the same sentence. Ranges and details are there for a closer look only.
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click();
  await expect(dialog).toContainText("The whole story has been read for characters.");
  await expect(dialog.getByRole("button", { name: "Preview scan", exact: true })).toBeHidden();
  await dialog.getByText("Details, or choose turns yourself", { exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Preview scan", exact: true })).toBeVisible();
  await captureEvidence(dialog, { path: info.outputPath(`reading-dialog-${width}.png`) });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});

test("the character list says what stands in the way of reading, and tries again when asked", async ({ page }, info) => {
  await fixture(page);
  const state: Parameters<typeof automaticReading>[1] = { automatic: { state: "blocked", untrackedTurns: 6, problem: "invalid_answer" }, scan: null };
  const asked = await automaticReading(page, state);
  await openNext(page);
  const dialog = page.locator("#campaignCastDialog"), line = dialog.locator("[data-story-reading]");
  await expect(line).toContainText("The model did not copy a short test text correctly.");
  await captureEvidence(dialog, { path: info.outputPath("reading-blocked.png") });
  await dialog.getByRole("button", { name: "Try again now", exact: true }).click();
  await expect(line).toHaveAttribute("data-story-reading", "waiting");
  expect(asked).toEqual([{}]);
});

test("a cancelled reading starts again with one button in the scan dialog", async ({ page }) => {
  await fixture(page);
  const state: Parameters<typeof automaticReading>[1] = { automatic: { state: "stopped", untrackedTurns: 6, problem: null }, scan: { ...readingScan, status: "cancelled" } };
  const asked = await automaticReading(page, state);
  await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  // The player decided this, so the list does not bring it up.
  await expect(dialog.locator(".cast-roster-card").first()).toBeVisible();
  await expect(dialog.locator("[data-story-reading]")).toHaveCount(0);
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click();
  await expect(dialog).toContainText("You cancelled this, so it does not start by itself.");
  await dialog.getByRole("button", { name: "Read the earlier story", exact: true }).click();
  await expect(dialog).toContainText("This starts by itself in a moment.");
  expect(asked).toEqual([{}]);
  // The scan that the server starts takes the place of the cancelled one.
  state.automatic = { state: "scanning", untrackedTurns: 6, problem: null }; state.scan = { ...readingScan, id: versionId, completeTurns: 1 };
  await expect(dialog).toContainText("Reading the story for characters: 1 of 6 turns read.", { timeout: 15_000 });
  await expect(dialog.getByRole("button", { name: "Pause scan", exact: true })).toBeVisible();
});

test("legacy retains a failed scan retry key and keeps cancellation available after capability loss", async ({ page }) => {
  const fixtureApi = await fixture(page);
  let enabled = true;
  const scan = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 1, firstFailedTurn: 1, pendingReviewCount: 2, status: "failed" };
  const retries: any[] = [];
  await page.route("**/cast/scans**", route => {
    const path = new URL(route.request().url()).pathname;
    const send = (value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (route.request().method() === "GET") return send({ scan, capabilities: { castBackfill: enabled } });
    if (path.endsWith("/retry")) {
      retries.push(route.request().postDataJSON());
      return send({ code: "cast_discovery_unavailable", error: "CampaignCastError", message: "Unavailable", correlationId: "fixture", details: {} }, 503);
    }
    scan.status = "cancelled"; return send(scan);
  });
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click();
  await expect(dialog).toContainText("2 character matches need review");
  const retry = dialog.getByRole("button", { name: "Retry turn 1", exact: true });
  await retry.click(); await expect(dialog).toContainText("Could not update the scan");
  await retry.click(); await expect(dialog).toContainText("Could not update the scan");
  expect(retries).toHaveLength(2); expect(retries[0]).toEqual(retries[1]);
  enabled = false;
  fixtureApi.trackingUnavailable();
  await dialog.getByRole("button", { name: "Refresh scan", exact: true }).click();
  await expect(retry).toBeDisabled();
  await dialog.getByRole("button", { name: "Cancel scan", exact: true }).click();
  await expect(dialog).toContainText("Scan cancelled");
});

test("legacy discovery retry requires refresh after conflict and respects editing capability loss", async ({ page }) => {
  const api = await fixture(page);
  await recoveryWorkspace(page, "forward");
  let requests = 0;
  await page.route("**/cast/discovery", (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    enabled: true, state: "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0,
    firstGap: { turnNumber: 1, jobId: candidateId, status: "failed", diagnosticCode: "provider_failed" }
  }) }));
  await page.route(`**/cast/discovery/${candidateId}/retry`, (route) => {
    requests++;
    return route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ code: "cast_revision_conflict",
      error: "CampaignCastError", message: "Conflict", correlationId: "fixture", details: {} }) });
  });
  await open(page);
  const dialog = page.locator("#campaignCastDialog"), retry = dialog.getByRole("button", { name: "Retry character tracking", exact: true });
  await openTrackingTools(dialog);
  await retry.click(); await expect(retry).toBeDisabled();
  await expect(dialog).toContainText("Refresh characters before retrying");
  if (screenshotRoot) await captureEvidence(page, { path: `${screenshotRoot}/retry-conflict-desktop.png`, fullPage: true });
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Refresh characters", exact: true }).click(); await openTrackingTools(dialog); await expect(retry).toBeEnabled();
  api.disable();
  await openTrackingTools(dialog);
  // With Cast editing turned off the workspace shows only the Starting Character's page, so no retry is offered.
  await dialog.getByRole("button", { name: "Refresh characters", exact: true }).click();
  await expect(dialog).toContainText("Character editing for other Cast members is turned off for this installation.");
  await expect(retry).toHaveCount(0);
  expect(requests).toBe(1);
});

test("legacy retries character discovery only and retains the request key after a recovery failure", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  await recoveryWorkspace(page, "forward");
  let queued = false;
  const retries: any[] = [], storyWrites: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && !request.url().includes("/cast/")) storyWrites.push(request.url()); });
  await page.route(`**/cast/discovery`, (route) => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    enabled: true, state: queued ? "catching_up" : "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0,
    firstGap: { turnNumber: 1, jobId: candidateId, status: queued ? "queued" : "failed", diagnosticCode: queued ? null : "admission_unavailable" }
  }) }));
  await page.route(`**/cast/discovery/${candidateId}/retry`, (route) => {
    retries.push(route.request().postDataJSON());
    if (retries.length === 1) return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ code: "cast_discovery_unavailable", error: "CampaignCastError", message: "Unavailable", correlationId: "fixture", details: {} }) });
    queued = true;
    return route.fulfill({ contentType: "application/json", body: JSON.stringify({ jobId: candidateId, retryGeneration: 1 }) });
  });
  await open(page);
  const dialog = page.locator("#campaignCastDialog"), retry = dialog.getByRole("button", { name: "Retry character tracking", exact: true });
  await expect(dialog).toContainText("1 turn couldn’t be tracked. Later turns are still tracked, and your story is saved.");
  await openTrackingTools(dialog);
  await retry.click(); await expect(dialog).toContainText("Check the text provider settings");
  if (screenshotRoot) await captureEvidence(page, { path: `${screenshotRoot}/retry-recovery-390.png`, fullPage: true });
  await openTrackingTools(dialog);
  await retry.click(); await expect(dialog).toContainText("Character tracking is catching up");
  expect(retries).toHaveLength(2); expect(retries[0]).toEqual(retries[1]);
  expect(retries[0]).toMatchObject({ expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 } });
  expect(storyWrites).toEqual([]);
  await expect(retry).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await expect(page.locator("#storyArea")).toContainText("Mara waits at the gate");
});

for (const width of [1280, 390]) test(`legacy filters handled identities from matches at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const api = await fixture(page, true);
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  if (width === 390) {
    await chooseOption(dialog.getByLabel("Existing character", { exact: true }), protagonistId);
    await dialog.getByRole("button", { name: "Same as Iven", exact: true }).click();
  } else await dialog.getByRole("button", { name: "New character", exact: true }).click();
  await expect(dialog).toContainText("Proposed: gatekeeper");
  await expect(dialog.getByRole("button", { name: "New character", exact: true })).toHaveCount(0);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/filtered-matches-${width}.png` });
  expect(api.writes).toHaveLength(1);
});

test("legacy match targets are independent of the roster search", async ({ page }) => {
  await fixture(page);
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByLabel("Search characters", { exact: true }).fill("No such character");
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(dialog).toContainText("No characters match this search.");
  await openReview(dialog);
  const select = dialog.getByLabel("Existing character", { exact: true });
  await expect(select.locator(`option[value="${protagonistId}"]`)).toHaveCount(1);
  await chooseOption(select, protagonistId);
  await expect(dialog.getByRole("button", { name: "Same as Iven", exact: true })).toBeEnabled();
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/unfiltered-match-targets.png` });
});

test("legacy Add asks only for a name and the page offers clear-edit only for an edited field", async ({ page }) => {
  const api = await fixture(page);
  api.characters.push({ id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Add character", exact: true }).click();
  await expect(dialog).toContainText("Only a name is required. Add details on the character's page.");
  await expect(dialog.getByLabel("Role", { exact: true })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(identity.getByRole("button", { name: /^(Use discovered value|Use story value|Clear my edit)$/ })).toHaveCount(0);
  await identity.getByLabel("Role", { exact: true }).fill("Guide");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Role.");
  expect(api.writes.at(-1)).toMatchObject({ setOverrides: { "story.role": "Guide" } });
  // Once the field holds the author's edit, its section offers the way back.
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByRole("button", { name: "Clear my edit", exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(api.writes.at(-1)).toMatchObject({ clearOverrides: ["story.role"] });
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/simplified-supporting-legacy.png` });
});

async function fixture(page: Page, deferredDetails = false, conflictFixture = false, presetFixture = false, applyFixture = false, seededFixture = false, deepLink = false, eligible = false, reviewFixture = false, observationFixture = false) {
  let stalePreset = presetFixture;
  let liveLock = false;
  let revision = 0, enabled = true, conflict = false, trackingComplete = false, trackingUnavailable = false, pendingMatch = true;
  let reviewDismissed = false; let reviewRevision = 0; let retracted = false; let sourceInvalid = false; let campaignWriteFails = false;
  let resolvedCharacterId: string | undefined;
  const characters: any[] = [{ id: protagonistId, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null },
    profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 1 }];
  if (conflictFixture) characters.push({ id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  if (seededFixture) {
    const person = characters.find(item => item.id === candidateId)!;
    person.originProfile = { seedEventId: protagonistId, worldVersionId: versionId, entityId: "world-scout", rosterName: "Mara", rosterAliases: [], legacyCharacterText: "", profile: { story: { role: "Guide", goals: "Find home" } }, evidence: { kind: "world", worldVersionId: versionId, sourcePath: "/playableCharacters/0" } };
    person.campaignProfile = { story: { role: "Captain", personality: "Patient", goals: "Find home" } };
    person.fieldSources = { "story.role": "campaign_edit", "story.personality": "campaign_edit", "story.goals": "authored" };
  }
  const overrides = new Map<string, Record<string, string>>();
  const startingProfile = { name: "Iven", profile: characterProfileSchema.parse({}), revision: 0, inheritedFromSnapshot: false, legacyCharacterText: "Iven" };
  const writes: any[] = [], profileWrites: any[] = [], campaignWrites: any[] = [];
  const campaign: Record<string, any> = { id: campaignId, title: "Cast fixture", status: "active", activeTurnNumber: 1, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", worldId, worldTitle: "Fixture world",
    worldVersionId: versionId, worldVersionNumber: 1, latestWorldVersionNumber: 1, worldUpdateAvailable: false,
    selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null,
    characterProfileRevision: 0, storyLengthProfile: "standard", storyContextBudgetTokens: 32000, characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false,
    characterMatching: "confident_v3", nonCharacterRules: ["the crowd", "Guards"],
    turnControlStyle: "flexible_action", textProviderProfileId: null, imageProviderProfileId: null, costInformation: [] };
  const turn = { id: "55555555-5555-4555-8555-555555555555", turnNumber: 1, action: "Look around.", narration: "Mara waits at the gate.",
    inputMode: "action", inputModeSource: "explicit", choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
    acceptedAt: "2026-09-16T12:00:00.000Z", chronicleRetrieval: null, reportedCost: null };
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const send = (route: Route, value: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
  await page.route("**/api/v1/**", async (route) => {
    const request = route.request(), url = new URL(request.url()), path = url.pathname;
    if (path.includes("/cast")) {
      const id = path.split("/cast/")[1];
      if (seededFixture && id === `${candidateId}/authored-profile` && request.method() === "POST") {
        const input = request.postDataJSON(); writes.push(input);
        if (conflict) { conflict = false; revision++; return send(route, { code: "cast_revision_conflict" }, 409); }
        const person = characters.find(item => item.id === candidateId)!; revision++; person.revision++;
        return send(route, { character: person, revision, boundary });
      }
      if (presetFixture && id === "from-world" && request.method() === "GET") return send(route, { characters: [{ characterId: "world-scout", name: "Scout", alwaysInContext: true }] });
      if (presetFixture && id === "from-world-preview") return send(route, { worldVersionId: versionId, characterId: "world-scout", eligibleTargets: applyFixture ? [{ id: candidateId, name: "Mara", revision: 0 }] : [], ...(applyFixture && url.searchParams.has("targetCastCharacterId") ? { targetCastCharacterId: candidateId, characterRevision: 0 } : {}), castRevision: revision, boundary, choices: [], changes: [{ path: "identity", old: null, proposed: { name: "Scout", aliases: [] }, effect: "create" }], previewFingerprint: "a".repeat(64) });
      if (presetFixture && id === "from-world" && request.method() === "POST") {
        if (stalePreset) { stalePreset = false; return send(route, { code: "cast_revision_conflict", message: "Changed" }, 409); }
        const person = applyFixture ? characters.find((item) => item.id === candidateId) : { id: candidateId, name: "Scout", aliases: [], profile: {}, origin: { kind: "manual" }, pinned: true, ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: 1 };
        if (!applyFixture) characters.push(person); revision++; return send(route, { character: person, revision, boundary });
      }
      if (id === "context-preview") return send(route, { mode: "estimate", boundary, castRevision: revision, budgetTokens: 500, usedTokens: 25, coverage: { fromTurn: 1, throughTurn: 1, baseTurn: 1, current: true }, selected: [{ characterId: protagonistId, name: "Iven", reason: "pinned" }], omitted: [{ characterId: candidateId, reason: "budget" }], disabledReason: null });
      if (id === "workspace-status") return send(route, { revision, boundary, capabilities: { editing: enabled, discovery: true, autoMatch: true, backfill: true, context: true, ...(reviewFixture ? { reviewDecisions: true, reviewDecisionReadVersion: 1 } : {}), ...(observationFixture ? { observationDecisions: true } : {}) }, contextDisabledReason: null, counts: { identities: pendingMatch ? 1 : 0, details: 0, conflicts: 1 }, tracking: { enabled: true, state: trackingComplete ? "complete" : "catching_up", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: trackingComplete ? 1 : 0, unresolvedCount: pendingMatch ? 1 : 0, firstGap: trackingComplete ? null : { turnNumber: 1, jobId: null, status: "missing", diagnosticCode: null } },
        characterTracking: { setting: campaign.characterTracking, effective: campaign.characterTracking ?? "track_and_use", limitedBy: null },
        characterMatching: { setting: campaign.characterMatching, effective: campaign.characterMatching ?? "confident_v3", limitedBy: null } });
      if (id === "non-character-rules" && request.method() === "POST") campaign.nonCharacterRules.push(request.postDataJSON().phrase);
      if (id === "non-character-rules") return send(route, { rules: campaign.nonCharacterRules });
      if (id === "non-character-rules/remove") {
        campaign.nonCharacterRules = campaign.nonCharacterRules.filter((rule: string) => rule !== request.postDataJSON().phrase);
        return send(route, { rules: campaign.nonCharacterRules });
      }
      if (id === "discovery") return trackingUnavailable ? send(route, {}, 503) : send(route, {
        enabled: true, state: trackingComplete ? "complete" : "catching_up", activeTurnNumber: 1,
        coverageStartTurn: 1, trackedThroughTurn: trackingComplete ? 1 : 0, unresolvedCount: pendingMatch ? 1 : 0,
        firstGap: trackingComplete ? null : { turnNumber: 1, jobId: null, status: "missing", diagnosticCode: null } });
      if (reviewFixture && id === "review-decisions") return send(route, { revision, boundary, reviewRevision, nextCursor: null, decisions: reviewDismissed ? [{ decisionId: versionId, candidateId, canRestore: true, source: { scope: { campaignId, ownerUserId: worldId }, turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), timelineRevision: 0, paragraphs: [{ id: "p1", text: turn.narration }] }, target: { kind: "identity", proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: turn.narration }], observations: [] } } }] : [] });
      if (reviewFixture && id === `candidates/${candidateId}/review-decisions`) { const input = request.postDataJSON(); writes.push(input); reviewDismissed = input.action !== "restore"; reviewRevision++; return send(route, { decisionId: versionId, candidateId, reviewRevision, revision, boundary, disposition: input.action }); }
      if (id === "candidates") return send(route, { revision, boundary, nextCursor: null, candidates: pendingMatch && !reviewDismissed && !(url.searchParams.get("view") === "matches" && resolvedCharacterId) ? [{ id: candidateId,
        ...(resolvedCharacterId ? { resolvedCharacterId, details: [{ observationIndex: 0, field: "story.role", value: "gatekeeper", quote: turn.narration, reason: "claim_not_fact", sourceHash: "a".repeat(64) }] } : {}),
        reason: "identity_needs_review", ...(reviewFixture ? { reviewRevision, reviewDetails: [] } : {}), proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null,
          identityEvidence: [{ paragraphId: "p1", quote: turn.narration }], observations: deferredDetails ? [{ field: "story.role", value: "gatekeeper",
            mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: turn.narration }] : [] },
        source: { turnId: turn.id, turnNumber: 1, narrationRevision: 0, ...(reviewFixture ? { sourceHash: "a".repeat(64) } : {}) } }] : [] });
      if (id === `candidates/${candidateId}/resolve`) {
        const input = request.postDataJSON(); writes.push(input);
        if (!enabled) return send(route, { code: "cast_editing_disabled" }, 503);
        if (input.expectedCastRevision !== revision) return send(route, { code: "cast_revision_conflict" }, 409);
        revision++; pendingMatch = deferredDetails;
        const person = input.action === "attach" ? characters.find((p) => p.id === input.characterId) : {
          id: crypto.randomUUID(), name: "Mara", aliases: [], profile: {}, origin: { kind: "discovered" },
          pinned: false, ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: 1 };
        if (input.action === "create") characters.push(person);
        resolvedCharacterId = person.id;
        return send(route, { candidateId, character: person, revision, boundary, observationIds: [],
          ...(deferredDetails ? { pendingObservations: [{ index: 0, reason: "claim_not_fact" }] } : {}) });
      }
      if (observationFixture && id?.startsWith(`characters/${candidateId}/observations/`)) {
        const observation = { id: protagonistId, characterId: candidateId, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: turn.narration } };
        if (id.endsWith("decision-preview")) return send(route, { field: observation.field, currentValue: retracted ? null : "guide", projectedValue: retracted ? "guide" : null, currentConflict: false, projectedConflict: false, source: observation, castRevision: revision, characterRevision: 0, boundary });
        const input = request.postDataJSON(); writes.push(input); retracted = input.action === "retract";
        return send(route, { character: characters.find(c => c.id === candidateId), revision, boundary, observationId: protagonistId, decisionEventId: versionId, disposition: retracted ? "retracted" : "restored" });
      }
      if (id === `${protagonistId}/starting-profile`) {
        const input = request.postDataJSON(), person = characters.find((c) => c.id === protagonistId); profileWrites.push(input);
        if (input.expectedCastRevision !== revision) return send(route, { code: "cast_revision_conflict" }, 409);
        revision++; person.revision++; person.name = input.name;
        return send(route, { character: person, revision, boundary, startingProfile: Object.assign(startingProfile, { name: input.name, profile: input.profile, revision: input.expectedProfileRevision + 1 }) });
      }
      if (request.method() !== "GET") {
        const input = request.postDataJSON(); writes.push(input);
        if (!enabled) return send(route, { code: "cast_editing_disabled" }, 503);
        if (conflict) { conflict = false; revision++; return send(route, { code: "cast_revision_conflict" }, 409); }
        if (input.expectedCastRevision !== revision) return send(route, { code: "cast_revision_conflict" }, 409);
        revision++;
        let person = characters.find((c) => c.id === id);
        if (!person) { person = { id: crypto.randomUUID(), name: input.name, aliases: input.aliases, profile: input.profile,
          origin: { kind: "manual" }, pinned: false, ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: 1 }; characters.push(person); overrides.set(person.id, { ...input.profile }); }
        else {
          for (const key of ["name", "aliases", "pinned", "ignored"]) if (key in input) person[key] = input[key];
          const current = overrides.get(id!) ?? {}; Object.assign(current, input.setOverrides ?? {});
          for (const field of input.clearOverrides ?? []) delete current[field]; overrides.set(id!, current);
          person.profile = { "appearance.eyes": "blue eyes", ...current }; person.revision++;
        }
        return send(route, { character: person, revision, boundary }, id ? 200 : 201);
      }
      if (id) {
        const person = characters.find((c) => c.id === id);
        if (observationFixture && id === candidateId) return send(route, { character: person, revision, boundary, capabilities: { castEditing: true, castObservationDecisions: true }, observations: sourceInvalid ? [] : [{ id: protagonistId, characterId: candidateId, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: turn.narration } }], observationDecisionStatus: [{ observationId: protagonistId, state: sourceInvalid ? "read_only" : retracted ? "retracted" : "eligible", retractionEventId: retracted ? versionId : null, reason: sourceInvalid ? "source_invalid" : null }], retractedObservationHistory: sourceInvalid ? [{ id: protagonistId, characterId: candidateId, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: turn.narration } }] : [], overrides: [], identityEvents: [], unresolvedCandidateIds: [] });
        if (conflictFixture && id === candidateId) return send(route, { character: person, draftFromStoryEligible: eligible, revision, boundary, capabilities: { castEditing: enabled },
          // The campaign edits behind the seeded profile's role and personality, at turn 1.
          ...(seededFixture ? { authoredHistory: [{ eventId: versionId, seedEventId: protagonistId, effectiveTurnNumber: 1, set: { "story.role": "Captain", "story.personality": "Patient" }, reset: [] }] } : {}), observations: ["guide", "guard"].map((value, index) => ({ id: index ? "77777777-7777-4777-8777-777777777778" : "77777777-7777-4777-8777-777777777777", characterId: id, field: "story.role", value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: turn.narration } })), overrides: [], identityEvents: [], unresolvedCandidateIds: [] });
        return send(route, { character: person, revision, boundary, capabilities: { castEditing: enabled, ...(reviewFixture ? { castLifecycle: false } : {}) }, ...(id === protagonistId ? { startingProfile } : {}), observations: id === protagonistId ? [] : [{
          id: "77777777-7777-4777-8777-777777777777", characterId: id, field: "story.role", value: "gatekeeper", mode: "claim",
          speakerCharacterId: protagonistId, supersedesObservationId: null,
          evidence: { kind: "turn", turnId: turn.id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: turn.narration }
        }],
          overrides: Object.entries(overrides.get(id) ?? {}).map(([field, value]) => ({ field, value, evidence: { kind: "user", editId: protagonistId, effectiveTurnNumber: 1 } })),
          identityEvents: [], unresolvedCandidateIds: [] });
      }
      const query = url.searchParams.get("query")?.toLowerCase() ?? "";
      const matches = characters.filter((c) => (url.searchParams.get("filter") !== "conflicts" || c.id === (conflictFixture ? candidateId : protagonistId)) && [c.name, ...c.aliases].some((name: string) => name.toLowerCase().includes(query)));
      const cursor = url.searchParams.get("cursor"), offset = cursor ? matches.findIndex((person) => person.id === cursor) + 1 : 0;
      const page = matches.slice(offset, offset + 2);
      return send(route, { revision, boundary, characters: page, attention: page.filter((person) => person.id === protagonistId).map((person) => ({ characterId: person.id, review: true, conflict: true, reviewCount: 2, conflictCount: 1 })),
        nextCursor: offset + page.length < matches.length ? page.at(-1).id : null, capabilities: { castEditing: enabled, castPresets: presetFixture, ...(observationFixture ? { castObservationDecisions: true } : {}), ...(reviewFixture ? { castReviewDecisions: true, castReviewDecisionReadVersion: 1 } : {}) } });
    }
    if (path === "/api/v1/session") return send(route, { user: { id: worldId, displayName: "Fixture owner", settings: { autoSubmitTurnChoices: true, continuousReading: false, defaultTurnControlStyle: "flexible_action" } }, authentication: "deferred" });
    if (path === "/api/v1/meta") return send(route, { application: { name: "Nexus", version: "test", commit: null, builtAt: null }, capabilities: { castEditing: enabled, systemArchive: false } });
    if (path === "/api/v1/providers") return send(route, { providers: [{ id: versionId, name: "Fixture OpenAI", providerType: "openai", providerRole: "text", enabled: true, isDefault: true }] });
    if (path === "/api/v1/campaigns") return send(route, { campaigns: [campaign] });
    if (path === `/api/v1/campaigns/${campaignId}` && request.method() === "PATCH") {
      const input = request.postDataJSON(); campaignWrites.push(input);
      if (campaignWriteFails) return send(route, { code: "internal_error", message: "Fixture write failed." }, 500);
      Object.assign(campaign, input); return send(route, campaign);
    }
    if (path.endsWith("/sync-status")) return send(route, { ...campaign, campaign, world: { id: worldId, title: "Fixture world", versionNumber: 1, genre: "test", tone: "quiet", premise: "Fixture premise", backgroundStory: "", character: "Iven", firstAction: "Look around.", rules: "", playableCharacters: [] }, playerConfig: { selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null, characterProfileRevision: 0, rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false }, pendingGeneration: liveLock ? { id: candidateId, status: "generating", action: "Look", expectedTurnNumber: 2, createdAt: "2026-09-16T12:00:00.000Z", updatedAt: "2026-09-16T12:00:00.000Z", operationKind: "append", replacementTurnId: null } : null, generationRecovery: null, syncToken: "fixture-1", turnWindowMode: "replace", turns: { campaignId, turns: [turn], nextCursor: null } });
    if (path.endsWith("/turns")) return send(route, { campaignId, turns: [turn], nextCursor: null });
    if (path.endsWith("/state")) return send(route, { campaignId, activeTurnNumber: 1, revision: 1, viewedTurnNumber: 1, isCurrent: true, updatedAt: "2026-09-16T12:00:00.000Z", canonicalFacts: [], openThreads: [], continuitySummary: "", scratchpad: "", rpgStats: [], trackers: [], eventTriggers: [], pendingEventTriggers: [], recordedResolution: null });
    if (path.endsWith("/story-memory")) return send(route, { level: "standard", reviewMode: "observe", availableLevels: ["off", "standard", "enhanced", "max"] });
    if (path.endsWith("/memory/metrics")) return send(route, { turns: 1, estimatedCompleteHistoryTokens: 10, memoryCount: 0, embeddedMemories: 0, semanticHealth: { indexedMemories: 0, jobStatus: "idle" } });
    if (path.endsWith("/cost-summary")) return send(route, { hasReportedCosts: false, totals: [] });
    if (path.endsWith("/memory/embedding-config")) return send(route, { enabled: false, retrievalImplementation: "disabled", retrievalShadowEnabled: false, model: null, documentPrefix: null, queryPrefix: null, batchSize: 1 });
    if (path.endsWith("/illustration-config")) return send(route, { enabled: false, sourcePolicy: "off", matchingScope: "world", confidenceProfile: "balanced", repetitionWindow: 5, maxAttempts: 3, segmentWordCount: 500, imagesPerSegment: 1, segmentPromptMode: "direct" });
    if (path.endsWith("/illustrations/segments")) return send(route, { segments: [] });
    if (path.includes("context-preview") && url.searchParams.get("view") === "characters") return send(route, { mode: "estimate", boundary, castRevision: revision, budgetTokens: 500, usedTokens: 25, coverage: { fromTurn: 1, throughTurn: 1, baseTurn: 1, current: true }, selected: [{ characterId: protagonistId, name: "Iven", reason: "pinned" }], omitted: [{ characterId: candidateId, reason: "budget" }], disabledReason: null });
    if (path.includes("context-preview")) return send(route, { selectedCompression: "none", retrieval: { mode: "local" }, budget: { estimatedSelectedTokens: 0, configuredTokens: 32000, truncated: false }, scopes: { chronicle: [] } });
    return send(route, {});
  });
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/story/${campaignId}*`, (route) => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/story/${campaignId}${deepLink ? `?character=${candidateId}` : ""}`);
  await expect(page.locator("#storyTitle")).toHaveText("Cast fixture");
  return { characters, writes, profileWrites, startingProfile, campaign, campaignWrites, failCampaignWrites: () => { campaignWriteFails = true; }, setInvalidSource: () => { sourceInvalid = true; retracted = true; }, advanceRevision: () => { revision++; }, setLock: (value: boolean) => { liveLock = value; }, conflict: () => { conflict = true; }, disable: () => { enabled = false; },
    publishDiscovery: () => {
      revision++; trackingComplete = true; pendingMatch = false;
      let person = characters.find((character) => character.origin.kind === "discovered");
      if (!person) {
        person = { id: "88888888-8888-4888-8888-888888888888", name: "Mara", aliases: ["The Watcher"],
          origin: { kind: "discovered" }, profile: {}, pinned: false, ignored: false, revision: 0,
          firstObservedTurn: 1, lastObservedTurn: 1 };
        characters.push(person);
      }
      person.revision++;
      person.profile = { "appearance.eyes": "blue eyes", "story.role": "gatekeeper", ...overrides.get(person.id) };
    },
    finishTracking: () => { trackingComplete = true; }, trackingUnavailable: () => { trackingUnavailable = true; } };
}
async function open(page: Page) {
  // The Story view's Characters button sits beside the story, outside the Setup menu.
  await page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Characters", exact: true })).toBeVisible();
}

/** Web-next's story view: the header's Characters button opens the shared Characters workspace. */
async function openNext(page: Page) {
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}/app/story/${campaignId}`);
  const characters = page.locator(webNextStory.characters);
  await expect(characters).toBeEnabled();
  await characters.click();
  await expect(page.locator("#campaignCastDialog")).toBeVisible();
}

async function openNexusCampaignCharacters(page: Page) {
  await openNexusCampaign(page);
  await page.locator("#editCampaignCharacter").click();
}

test("legacy cast search keeps keyboard focus and caret after results", async ({ page }) => {
  await fixture(page); await open(page);
  const search = page.locator("#campaignCastDialog #cast-search");
  await search.focus(); await search.evaluate(el => { el.dataset.renderMarker = "first"; }); await page.keyboard.type("Iven");
  await expect.poll(async () => page.locator("#campaignCastDialog #cast-search").evaluate(el => el === document.activeElement)).toBe(true);
  await expect(page.locator("#campaignCastDialog .cast-roster-row")).toHaveCount(1);
  // Wait for the debounced response and rendered replacement, then edit at a nonterminal caret.
  await page.waitForResponse(response => response.url().includes("/cast?") && response.url().includes("Iven"));
  await expect(search).not.toHaveAttribute("data-render-marker", "first");
  await expect(search).toBeFocused();
  await search.evaluate((el: HTMLInputElement) => { el.setSelectionRange(2, 2); el.dataset.renderMarker = "second"; });
  await page.keyboard.type("x");
  await expect(search).toHaveValue("Ivxen");
  await page.waitForResponse(response => response.url().includes("/cast?") && response.url().includes("Ivxen"));
  await expect(search).not.toHaveAttribute("data-render-marker", "second");
  await expect(search).toBeFocused();
  expect(await search.evaluate((el: HTMLInputElement) => el.selectionStart)).toBe(3);
  await page.keyboard.type("y"); await expect(search).toHaveValue("Ivxyen");
});

test("legacy renders completed discovery and preserves edited and ignored characters on refresh", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 1000 });
  const api = await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.getByRole("button", { name: "Mara", exact: true })).toHaveCount(0);
  api.publishDiscovery();
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Refresh characters", exact: true }).click();
  await expect(dialog).toContainText("Character tracking is up to date");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  const appearance = dialog.locator('.character-page-section[data-section="Appearance"]');
  await appearance.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(appearance.getByLabel("Eyes", { exact: true })).toHaveValue("blue eyes");
  await appearance.getByLabel("Eyes", { exact: true }).fill("green eyes");
  await appearance.getByRole("button", { name: "Save", exact: true }).click();
  await expect(appearance.getByRole("status")).toContainText("Saved Eyes.");
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "Ignore", exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(api.writes[1]).toMatchObject({ ignored: true });
  api.publishDiscovery();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await expect(dialog).toContainText("Ignored");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(appearance).toContainText("green eyes");
  await expect(dialog.locator(".character-page-badges")).toContainText("Ignored");
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(dialog.getByRole("menuitem", { name: "Stop ignoring", exact: true })).toBeVisible();
  expect(api.writes).toHaveLength(2);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/discovery-refresh-390.png` });
});

for (const width of [1440, 390]) test(`legacy cast add, edit, reset, conflict and capability loss at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
  const api = await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toContainText("Character tracking is catching up");
  await expect(dialog).toContainText("1 character match needs review");
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Refresh characters", exact: true }).click();
  await expect(dialog).toContainText("Tracking starts at turn 1");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/tracking-${width}.png` });
  api.finishTracking();
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Refresh characters", exact: true }).click();
  await expect(dialog).toContainText("Character tracking is up to date");
  await expect(dialog).toContainText("Tracked turns 1–1");
  // Add asks only for a name; the rest is edited section by section on the new character's page.
  await dialog.getByRole("button", { name: "Add character", exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Mara");
  await dialog.getByRole("button", { name: "Save character", exact: true }).click();
  await expect.poll(() => api.characters.length).toBe(2);
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  const section = (name: string) => dialog.locator(`.character-page-section[data-section="${name}"]`);
  const identity = section("Identity"), appearance = section("Appearance");
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Mara");
  await identity.getByLabel("Aliases", { exact: true }).fill("The Watcher");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Aliases.");
  await appearance.getByRole("button", { name: "Edit", exact: true }).click();
  await appearance.getByLabel("Eyes", { exact: true }).fill("green eyes");
  await appearance.getByRole("button", { name: "Save", exact: true }).click();
  await expect(appearance.getByRole("status")).toContainText("Saved Eyes.");
  await dialog.getByRole("button", { name: "Pin", exact: true }).click();
  await expect.poll(() => api.characters[1].pinned).toBe(true);
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await dialog.getByRole("menuitem", { name: "Ignore", exact: true }).click();
  await expect.poll(() => api.characters[1].ignored).toBe(true);
  // Clearing the author's appearance edit falls back to what the story recorded.
  await appearance.getByRole("button", { name: "Edit", exact: true }).click();
  await appearance.getByRole("button", { name: "Clear my edit", exact: true }).click();
  await expect.poll(() => api.writes.at(-1)?.clearOverrides).toEqual(["appearance.eyes"]);
  await appearance.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(appearance).toContainText("blue eyes");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/detail-${width}.png` });
  api.conflict();
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByLabel("Name", { exact: true }).fill("Mara Reed");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Mara Reed");
  await identity.getByRole("button", { name: "Compare latest", exact: true }).click();
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Mara Reed");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/conflict-${width}.png` });
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => api.characters[1].name).toBe("Mara Reed");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByLabel("Search characters").fill("Watcher");
  await dialog.getByRole("button", { name: "Search", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Mara Reed", exact: true })).toBeVisible();
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/roster-${width}.png` });
  await dialog.getByRole("button", { name: "Mara Reed", exact: true }).click();
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  api.disable();
  const writesBefore = api.writes.length;
  await identity.getByLabel("Name", { exact: true }).fill("Kept draft");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  // The server refuses the write; the section stays open with the author's draft.
  await expect.poll(() => api.writes.length).toBe(writesBefore + 1);
  await expect(identity.getByRole("status")).toBeVisible();
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Kept draft");
  expect(api.characters[1].name).toBe("Mara Reed");
  expect(errors).toEqual([]);
  expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
for (const action of ["create", "attach"] as const) test(`legacy cast reviews a source and resolves it by ${action}`, async ({ page }) => {
  await page.setViewportSize({ width: action === "create" ? 1440 : 390, height: 1000 });
  const api = await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  await expect(dialog).toContainText("Mara waits at the gate.");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/review-${action}.png` });
  if (action === "attach") {
    await chooseOption(dialog.getByLabel("Existing character", { exact: true }), protagonistId);
    await dialog.getByRole("button", { name: "Same as Iven", exact: true }).click();
  } else await dialog.getByRole("button", { name: "New character", exact: true }).click();
  await expect(dialog).toContainText("Nothing needs review.");
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0].action).toBe(action);
  expect(api.characters).toHaveLength(action === "create" ? 2 : 1);
});
test("Nexus campaign editor displays a pending match and attaches it to an existing character", async ({ page }, info) => {
  const api = await fixture(page, false, true);
  await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toContainText("identity matches: 1");
  await dialog.getByRole("button", { name: "Needs attention" }).click();
  await dialog.getByRole("region", { name: "Mara", exact: true }).getByRole("button", { name: "One at a time", exact: true }).click();
  await chooseOption(dialog.getByLabel("Existing character", { exact: true }), candidateId);
  await captureEvidence(dialog, { path: info.outputPath("campaign-match.png") });
  api.setLock(true);
  await dialog.getByRole("button", { name: "Same as Mara", exact: true }).click();
  await expect(dialog).toContainText("Finish or resolve generation");
  expect(api.writes).toHaveLength(0);
  api.setLock(false);
  await dialog.getByRole("button", { name: "Same as Mara", exact: true }).click();
  await expect(dialog).toContainText("Nothing needs review.");
  expect(api.writes).toHaveLength(1);
  expect(api.writes[0]).toMatchObject({ action: "attach", characterId: candidateId });
  expect(api.characters).toHaveLength(2);
});

test("changing Character tracking in campaign settings saves and the Characters workspace shows it", async ({ page }) => {
  const api = await fixture(page);
  await openNexusCampaign(page);
  await page.locator("#campaignTabStory").click();
  const section = page.getByRole("region", { name: "Character tracking and matching", exact: true });
  const select = section.getByRole("combobox", { name: "Character tracking", exact: true });
  await expect(select).toBeEnabled();
  await expect(select.locator("option:checked")).toHaveText("Installation default");
  await expect(section).toContainText("Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.");
  await expect(section).toContainText("Character tracking: Installation default (Track and use in story).");
  await select.selectOption("track");
  await expect(section).toContainText("Character tracking: Track characters.");
  expect(api.campaignWrites).toEqual([{ characterTracking: "track" }]);
  await expect(select.locator("option")).toHaveText(["Off", "Track characters", "Track and use in story"]);
  await page.locator("#campaignTabOverview").click();
  await page.locator("#editCampaignCharacter").click();
  const dialog = page.locator("#campaignCastDialog");
  await openTrackingTools(dialog);
  await expect(dialog.locator("[data-character-tracking-status]")).toHaveText("Character tracking: Track characters.");
});

test("the Tracking provider in campaign settings saves, is kept when the campaign is opened again, and can be cleared", async ({ page }, info) => {
  const api = await fixture(page);
  api.campaign.characterTrackingProviderChoice = "default";
  let problem: string | null = "invalid_answer";
  await page.route("**/cast/tracking-default**", (route) => {
    if (route.request().method() === "POST") problem = null;
    return route.fulfill({ json: { auxiliary: { providerProfileId: "77777777-7777-4777-8777-777777777777", name: "House auxiliary", model: "fixture-small" }, problem } });
  });
  await openNexusCampaign(page);
  await page.locator("#campaignTabStory").click();
  const section = page.getByRole("region", { name: "Character tracking and matching", exact: true });
  const picker = section.getByRole("combobox", { name: "Tracking provider", exact: true });
  await expect(picker.locator("option")).toHaveText(["Default: story model", "Story provider", "Fixture OpenAI"]);
  await expect(picker.locator("option:checked")).toHaveText("Default: story model");
  await expect(section).toContainText("Default now uses the story model instead of House auxiliary.");
  await captureEvidence(section, { path: info.outputPath("nexus-tracking-default-refused.png") });
  await section.getByRole("button", { name: "Check again" }).click();
  await expect(picker.locator("option:checked")).toHaveText("Default: House auxiliary");
  await expect(picker).toBeFocused();
  await expect(section.getByRole("button", { name: "Check again" })).toHaveCount(0);
  expect((await picker.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await picker.selectOption({ label: "Fixture OpenAI" });
  await expect(section.getByRole("status").filter({ hasText: "Tracking provider saved. It applies to turns from now on." })).toBeVisible();
  expect(api.campaignWrites).toHaveLength(1);
  expect(api.campaignWrites[0]).toEqual({ characterTrackingProviderChoice: api.campaign.characterTrackingProviderChoice });
  expect(api.campaign.characterTrackingProviderChoice).toMatch(/^[0-9a-f-]{36}$/u);
  // The server checks this model by itself, so nobody is sent to do it.
  await expect(section).not.toContainText("Verify character tracking");
  await captureEvidence(section, { path: info.outputPath("nexus-tracking-provider.png") });
  await page.reload();
  await openNexusCampaign(page);
  await page.locator("#campaignTabStory").click();
  await expect(picker.locator("option:checked")).toHaveText("Fixture OpenAI");
  await picker.selectOption("story");
  await expect.poll(() => api.campaignWrites.length).toBe(2);
  expect(api.campaignWrites[1]).toEqual({ characterTrackingProviderChoice: "story" });
  await expect(picker.locator("option:checked")).toHaveText("Story provider");
});

test("a failed Character tracking save shows the saved value and keeps the error", async ({ page }) => {
  const api = await fixture(page);
  api.failCampaignWrites();
  await openNexusCampaign(page);
  await page.locator("#campaignTabStory").click();
  const section = page.getByRole("region", { name: "Character tracking and matching", exact: true });
  const select = section.getByRole("combobox", { name: "Character tracking", exact: true });
  await expect(select).toBeEnabled();
  await select.selectOption("off");
  await expect(section.getByRole("status").filter({ hasText: "Character tracking was not saved:" })).toBeVisible();
  expect(api.campaignWrites).toEqual([{ characterTracking: "off" }]);
  await expect(select).toHaveValue("");
  await expect(select.locator("option:checked")).toHaveText("Installation default");
  await expect(select).toBeEnabled();
});

test("the upgrade notice and the campaign settings show the same matching choice, and a rule can be removed", async ({ page }, info) => {
  const api = await fixture(page);
  api.campaign.characterMatching = null;
  await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog"), notice = "Characters are now matched automatically when the match is clear. This applies to new turns only.";
  await expect(dialog).toContainText(notice);
  await captureEvidence(dialog, { path: info.outputPath("upgrade-notice.png") });
  api.setLock(true);
  await dialog.getByRole("button", { name: "Always ask", exact: true }).click();
  await expect(dialog).toContainText("Finish or resolve the current generation before editing characters.");
  expect(api.campaignWrites).toEqual([]);
  api.setLock(false);
  await expect(dialog.getByRole("button", { name: "Always ask", exact: true })).toBeFocused();
  await dialog.getByRole("button", { name: "Always ask", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved: Always ask." })).toBeVisible();
  await expect(dialog).not.toContainText(notice);
  await expect(dialog.locator("#cast-title")).toBeFocused();
  expect(api.campaignWrites).toEqual([{ characterMatching: "strict" }]);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#campaignTabStory").click();
  const section = page.getByRole("region", { name: "Character tracking and matching", exact: true });
  await expect(section.getByRole("radio", { name: "Always ask", exact: true })).toBeChecked();
  for (const control of [section.getByRole("combobox"), section.locator("label", { hasText: "Always ask" }), section.getByRole("button", { name: "Remove “the crowd”", exact: true })]) expect((await control.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await captureEvidence(section, { path: info.outputPath("nexus-character-settings.png") });
  await section.getByRole("radio", { name: "Automatic when confident", exact: true }).check();
  await expect(section).toContainText("Character matching: Automatic when confident.");
  expect(api.campaignWrites).toEqual([{ characterMatching: "strict" }, { characterMatching: "confident_v3" }]);
  await section.getByRole("button", { name: "Remove “the crowd”", exact: true }).click();
  await expect(section.getByRole("status").filter({ hasText: "“the crowd” can be suggested again." })).toBeVisible();
  await expect(section.getByRole("button", { name: "Remove “Guards”", exact: true })).toBeFocused();
  await expect(section.getByRole("listitem")).toHaveCount(1);
});

test("an opened Story behavior tab shows a phrase that was answered Not a character since, and keeps unsaved edits", async ({ page }) => {
  const api = await fixture(page, false, false, false, false, false, false, false, true);
  let memoryReads = 0;
  page.on("request", request => { if (request.url().endsWith("/story-memory")) memoryReads++; });
  await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog"), section = page.getByRole("region", { name: "Character tracking and matching", exact: true });
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#campaignTabStory").click();
  await expect(section.getByRole("listitem")).toHaveCount(2);
  // The retired Story fields still hold a draft of the campaign form.
  const draft = page.locator("#campaignStoryLengthProfile");
  await draft.evaluate((select: HTMLSelectElement) => { select.value = "long"; });
  await page.locator("#campaignTabOverview").click();
  await page.locator("#campaignTitle").fill("Unsaved title");
  await page.locator("#editCampaignCharacter").click();
  await dialog.getByRole("button", { name: /^Needs attention/ }).click();
  const group = dialog.getByRole("region", { name: "Mara", exact: true });
  await group.getByRole("radio", { name: "Not a character", exact: true }).check();
  await group.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(dialog).toContainText("No identity questions.");
  expect(api.campaign.nonCharacterRules).toEqual(["the crowd", "Guards", "Mara"]);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.locator("#campaignTabStory").click();
  await expect(section.getByRole("button", { name: "Remove “Mara”", exact: true })).toBeVisible();
  await expect(draft).toHaveValue("long");
  await expect(page.locator("#campaignTitle")).toHaveValue("Unsaved title");
  expect(memoryReads).toBe(1);
});

test("legacy candidate review distinguishes same-name targets and previews their profiles", async ({ page }) => {
  const api = await fixture(page);
  for (const [id, role] of [["99999999-9999-4999-8999-999999999999", "eastern guide"], ["aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "western guide"]]) {
    api.characters.push({ id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: { "story.role": role },
      pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  }
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Load more characters", exact: true }).click();
  await openReview(dialog);
  const options = await dialog.getByLabel("Existing character", { exact: true }).locator("option").allTextContents();
  expect(new Set(options).size).toBe(options.length);
  await chooseOption(dialog.getByLabel("Existing character", { exact: true }), "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
  await expect(dialog).toContainText("Role: western guide");
});
test("legacy cast keeps characters available when tracking status fails", async ({ page }) => {
  const api = await fixture(page); api.trackingUnavailable(); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toContainText("Character tracking status is unavailable");
  await expect(dialog.getByRole("button", { name: "Iven", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Add character", exact: true })).toBeEnabled();
  expect(api.writes).toEqual([]);
});
test("legacy cast protects unsaved drafts and restores keyboard focus", async ({ page }) => {
  await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  const opener = page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true });
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(opener).toBeFocused();
  await open(page);
  await dialog.getByRole("button", { name: "Iven", exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByLabel("Name", { exact: true }).fill("Unfinished");
  await page.keyboard.press("Escape");
  const decision = identity.getByRole("alertdialog");
  await expect(decision).toContainText("Discard unsaved changes to Identity?");
  await expect(decision.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await decision.getByRole("button", { name: "Keep editing" }).click();
  await expect(identity.getByLabel("Name", { exact: true })).toHaveValue("Unfinished");
  await page.keyboard.press("Escape");
  await decision.getByRole("button", { name: "Discard changes" }).click();
  await expect(dialog).not.toBeVisible();
  await expect(opener).toBeFocused();
});
test("legacy cast creates separate same-name people after a conflict and edits the Starting Character on its own page", async ({ page }) => {
  const api = await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Iven", exact: true }).click();
  // The Starting Character is edited on its page; there is no second editor to open.
  await expect(dialog.locator(".character-page h1")).toHaveText("Iven");
  await expect(dialog.locator(".character-page-badges")).toContainText("Started as");
  await expect(dialog.getByRole("button", { name: /Edit main character|Edit Character Profile|Edit character/ })).toHaveCount(0);
  await expect(page.locator("#editCharacterProfileDialog")).toHaveCount(0);
  await expect(dialog.locator('.character-page-section[data-section="Identity"]').getByRole("button", { name: "Edit", exact: true })).toBeEnabled();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  for (let index = 0; index < 2; index++) {
    await dialog.getByRole("button", { name: "Add character", exact: true }).click();
    await dialog.getByLabel("Name", { exact: true }).fill("Mara");
    if (index === 0) api.conflict();
    await dialog.getByRole("button", { name: "Save character", exact: true }).click();
    if (index === 0) {
      await expect(dialog.getByRole("alert")).toContainText("Your name is kept; save again to add the character.");
      await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Mara");
      await dialog.getByRole("button", { name: "Save character", exact: true }).click();
    }
    await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
    await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  }
  await dialog.getByRole("button", { name: "Load more characters", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Mara", exact: true })).toHaveCount(2);
  expect(new Set(api.characters.map((person) => person.id)).size).toBe(3);
  await dialog.getByRole("button", { name: "Close", exact: true }).click();
  await page.reload(); await open(page);
  await dialog.getByRole("button", { name: "Load more characters", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Mara", exact: true })).toHaveCount(2);
  await dialog.getByRole("button", { name: "Mara", exact: true }).first().click();
  await dialog.getByText("Sources and edit history", { exact: true }).click();
  await expect(dialog).toContainText("Claim: Role — gatekeeper");
  await dialog.getByRole("button", { name: "Turn 1", exact: true }).click();
  await expect(dialog).not.toBeVisible();
  await expect(page.locator("#storyArea")).toContainText("Mara waits at the gate");
});

for (const surface of ["legacy", "next"] as const) for (const width of [1440, 390]) test(`shared character sheet and profile fields ${surface} ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 }); const api = await fixture(page); api.characters.push({ id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  if (surface === "legacy") await open(page);
  else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("conflicts: 1");
  await expect(dialog.getByRole("button", { name: "Iven", exact: true })).toBeVisible();
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/roster-${surface}-${width}.png` });
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Likely included for this input", exact: true }).click();
  await dialog.getByRole("button", { name: "Refresh estimate", exact: true }).click(); await expect(dialog).toContainText("Estimate at turn 1");
  await expect(dialog).toContainText("Estimated usage: 25 of 500 tokens");
  await expect(dialog).toContainText("Included: Iven · pinned");
  await expect(dialog).toContainText("Omitted: Mara · budget");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/context-${surface}-${width}.png` });
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Iven", exact: true }).click();
  // The Story view edits the Starting Character on its page, section by section.
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/sheet-${surface}-${width}.png` });
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(identity.getByText("Profile JSON", { exact: true })).toHaveCount(0);
  await identity.getByLabel("Pronouns", { exact: true }).fill("they/them");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Pronouns.");
  await expect.poll(() => api.profileWrites.length).toBe(1);
  expect(api.profileWrites[0].profile.identity.pronouns).toBe("they/them");
});

for (const surface of ["legacy", "next", "campaign"] as const) for (const width of [1440, 390]) test(`shared review and undo ${surface} ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, true);
  const supportingId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const supporting = { id: supportingId, name: "Iven", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
  api.characters.push(supporting);
  const eventId = "99999999-9999-4999-8999-999999999999", boundary = { turnNumber: 1, timelineRevision: 0 };
  const writes: any[] = []; let detached = false;
  const send = (route: Route, value: unknown) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
  await page.route(`**/cast/${protagonistId}`, route => send(route, { startingProfile: api.startingProfile, revision: 0, boundary, capabilities: { castEditing: true }, character: { id: protagonistId, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 1 }, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: detached ? [] : [{ eventId, characterId: protagonistId, basis: "unique_name", sourceRanges: [{ turnId: "55555555-5555-4555-8555-555555555555", narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: 4 }], observationIds: [], turnNumber: 1, quote: "Iven is the gatekeeper." }] }));
  await page.route(`**/cast/${protagonistId}/attachments/${eventId}/detach`, route => { writes.push(route.request().postDataJSON()); detached = true; return send(route, { revision: 1, boundary, detachedEventId: eventId, character: { id: protagonistId, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 1 } }); });
  await page.route(`**/cast/${supportingId}`, route => send(route, { revision: 0, boundary, character: supporting, observations: [], overrides: [], autoMatches: [], identityEvents: [], unresolvedCandidateIds: [] }));
  let remainingDetails = 2; const decisions: any[] = [];
  await page.route("**/cast/candidates?**", route => {
    const url = new URL(route.request().url()); if (url.searchParams.get("view") === "review") return send(route, { revision: 0, boundary, nextCursor: null, candidates: remainingDetails ? [{ id: candidateId, reason: "detail_needs_review", resolvedCharacterId: supportingId, proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Iven is the gatekeeper." }], observations: [] }, source: { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0 }, details: [{ observationIndex: 2 - remainingDetails, field: "story.role", value: "gatekeeper", quote: "Iven is the gatekeeper.", reason: "unverified", canAcceptObservation: true, allowedActions: remainingDetails === 2 ? ["accept", "dismiss"] : ["dismiss"], sourceHash: "a".repeat(64) }] }] : [] });
    if (url.searchParams.get("view") !== "details") return route.fallback();
    return send(route, { revision: 0, boundary, nextCursor: null, candidates: remainingDetails ? [{ id: candidateId, reason: "detail_needs_review", resolvedCharacterId: supportingId, proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Iven is the gatekeeper." }], observations: [] }, source: { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0 }, details: [{ observationIndex: 2 - remainingDetails, field: "story.role", value: "gatekeeper", quote: "Iven is the gatekeeper.", reason: "unverified", canAcceptObservation: true, allowedActions: remainingDetails === 2 ? ["accept", "dismiss"] : ["dismiss"], sourceHash: "a".repeat(64) }] }] : [] });
  });
  await page.route(`**/cast/candidates/${candidateId}/details/resolve`, route => { const input = route.request().postDataJSON(); decisions.push(input); remainingDetails--; return send(route, { revision: 0, boundary, character: supporting, candidateId, observationIndex: input.observationIndex, disposition: input.action }); });
  if (surface === "campaign") await openNexusCampaignCharacters(page);
  else if (surface === "legacy") await open(page);
  else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  await expect(dialog).toContainText("gatekeeper");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/review-${surface}-${width}.png` });
  await dialog.getByRole("button", { name: "Apply and next", exact: true }).click();
  await expect.poll(() => decisions.length).toBe(1);
  await expect(dialog.getByRole("button", { name: "Dismiss detail", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Apply and next", exact: true })).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Keep as override", exact: true })).toHaveCount(0);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/fixed-field-${surface}-${width}.png` });
  await dialog.getByRole("button", { name: "Dismiss detail", exact: true }).click();
  await expect.poll(() => decisions.length).toBe(2); expect(decisions.map(item => item.action)).toEqual(["accept", "dismiss"]); expect(decisions[0]).not.toHaveProperty("confirmedValue");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Iven", exact: true }).first().click();
  await dialog.getByRole("button", { name: "Not this person", exact: true }).click();
  await expect.poll(() => writes.length).toBe(1); await expect(dialog.getByRole("button", { name: "Not this person", exact: true })).toHaveCount(0);
});

for (const surface of ["legacy", "next"] as const) test(`character accessibility at 200 percent ${surface}`, async ({ page }) => {
  await page.setViewportSize({ width: 720, height: 500 }); await page.emulateMedia({ reducedMotion: "reduce" }); await fixture(page);
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.getByRole("button", { name: "Iven", exact: true })).toBeVisible();
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/zoom-${surface}.png` });
  await dialog.getByRole("button", { name: "Close", exact: true }).click(); await expect(dialog).not.toBeVisible();
  if (surface === "legacy") await expect(page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true })).toBeFocused();
  else await expect(page.locator(webNextStory.characters)).toBeFocused();
});

for (const surface of ["legacy", "next"] as const) test(`conflict field can be corrected ${surface}`, async ({ page }) => {
  await fixture(page, false, true);
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: /^Needs attention(?: \(\d+\))?$/ }).click();
  await dialog.getByRole("button", { name: "Mara · Role", exact: true }).click();
  // The conflict opens Mara's page focused on the conflicting row, which lists both story values.
  const row = dialog.locator('.character-page [data-path="story.role"]');
  await expect(row).toBeFocused();
  await expect(row.locator(".character-page-choice")).toHaveCount(2);
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.getByRole("button", { name: "Use this", exact: true }).first().click();
  await expect(identity.getByLabel("Role", { exact: true })).toHaveValue(/^(guide|guard)$/);
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Role.");
});

test("legacy exposes recovery for a failed tracking gap", async ({ page }) => {
  await fixture(page);
  await recoveryWorkspace(page, "scan");
  await page.route("**/cast/discovery", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({
    enabled: true, state: "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0,
    firstGap: { turnNumber: 1, jobId: candidateId, status: "failed", diagnosticCode: "provider_timeout" }
  }) }));
  await page.route("**/cast/scans**", route => {
    const scan = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 1, firstFailedTurn: 1, pendingReviewCount: 0, status: "failed" };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(new URL(route.request().url()).pathname.endsWith("/scans") ? { scan, capabilities: { castBackfill: true } } : scan) });
  });
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toContainText("The text provider timed out.");
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Open tracking recovery", exact: true }).click();
  await expect(dialog).toContainText("First tracking gap: turn 1");
  await expect(dialog.getByRole("button", { name: "Retry turn 1", exact: true })).toBeEnabled();
  if (screenshotRoot) await captureEvidence(page, { path: `${screenshotRoot}/tracking-recovery.png`, fullPage: true });
});

for (const surface of ["legacy", "next"] as const) test(`starting another scan from tracking recovery follows the new scan on ${surface}`, async ({ page }) => {
  await fixture(page);
  await recoveryWorkspace(page, "scan");
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  await page.route("**/cast/discovery", route => route.fulfill({ json: {
    enabled: true, state: "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0,
    firstGap: { turnNumber: 1, jobId: candidateId, status: "failed", diagnosticCode: "provider_timeout" }
  } }));
  const old = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 1, firstFailedTurn: 1, pendingReviewCount: 0, status: "failed" };
  const next = { ...old, id: versionId, failedTurns: 0, firstFailedTurn: null, status: "queued" };
  let latest = old.id, previews = 0;
  const starts: unknown[] = [];
  await page.route("**/cast/scans**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/preview") && ++previews === 2) return route.fulfill({ status: 503,
      json: { code: "cast_discovery_unavailable", error: "CampaignCastError", message: "Unavailable", correlationId: "fixture", details: {} } });
    if (path.endsWith("/preview")) return route.fulfill({ json: { fromTurn: 1, throughTurn: 1, boundary, turnCount: 1, factPolicy: "strict",
      estimatedChunkRequests: 1, completedChunkReceipts: 0, completedTurns: 0, manualScanTurns: [],
      providerProfileId: versionId, selection: { kind: "model", modelId: "fixture" } } });
    if (path.endsWith("/scans")) {
      if (route.request().method() === "POST") {
        starts.push(route.request().postDataJSON());
        if (starts.length === 1) return route.abort("connectionreset");
        latest = next.id;
        return route.fulfill({ json: next });
      }
      return route.fulfill({ json: { scan: latest === old.id ? old : next, capabilities: { castBackfill: true } } });
    }
    const scan = path.includes(old.id) ? old : next;
    if (path.endsWith("/cancel")) scan.status = "cancelled";
    if (path.endsWith("/pause")) scan.status = "paused";
    return route.fulfill({ json: scan });
  });
  if (surface === "legacy") await open(page);
  else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await openTrackingTools(dialog);
  await button("Open tracking recovery").click();
  await button("Cancel scan").click();
  await button("Preview scan").click();
  await expect(dialog).toContainText("Character tracking uses strict V1. Status observations are unavailable.");
  await button("Preview scan").click();
  await expect(dialog).toContainText("The scan cannot start. Unavailable");
  await expect(button("Start scan")).toHaveCount(0);
  await button("Preview scan").click();
  await button("Start scan").click();
  await expect(dialog).toContainText("Could not update the scan");
  await button("Start scan").click();
  await expect(dialog.getByRole("heading", { name: "Scan queued" })).toBeVisible();
  expect(starts).toHaveLength(2);
  expect(starts[1]).toEqual(starts[0]);
  next.status = "running";
  await button("Refresh scan").click();
  await expect(dialog.getByRole("heading", { name: "Scan running" })).toBeVisible();
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/replacement-scan-${surface}.png` });
  await button("Pause scan").click();
  await expect(dialog.getByRole("heading", { name: "Scan paused" })).toBeVisible();
  await button("Cancel scan").click();
  await expect(dialog.getByRole("heading", { name: "Scan cancelled" })).toBeVisible();
  expect(next.status).toBe("cancelled");
});

for (const kind of ["forward", "scan"] as const) test(`next routes ${kind} recovery to its owner`, async ({ page }) => {
  await fixture(page);
  await recoveryWorkspace(page, kind);
  let retries = 0;
  await page.route(`**/cast/discovery/${candidateId}/retry`, route => { retries++; return route.fulfill({ contentType: "application/json", body: JSON.stringify({ jobId: candidateId, retryGeneration: 1 }) }); });
  await page.route("**/cast/discovery", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ enabled: true, state: "failed", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 0, unresolvedCount: 0, firstGap: { turnNumber: 1, jobId: candidateId, status: "failed", diagnosticCode: "provider_timeout" } }) }));
  await page.route("**/cast/scans**", route => {
    const scan = { id: candidateId, fromTurn: 1, throughTurn: 1, completeTurns: 0, failedTurns: 1, firstFailedTurn: 1, pendingReviewCount: 0, status: "failed" };
    return route.fulfill({ contentType: "application/json", body: JSON.stringify(new URL(route.request().url()).pathname.endsWith("/scans") ? { scan, capabilities: { castBackfill: true } } : scan) });
  });
  await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  if (kind === "forward") {
    await expect(dialog.getByRole("button", { name: "Open tracking recovery" })).toHaveCount(0);
  await openTrackingTools(dialog);
    await dialog.getByRole("button", { name: "Retry character tracking" }).click();
    await expect.poll(() => retries).toBe(1);
  } else {
    await expect(dialog.getByRole("button", { name: "Retry character tracking" })).toHaveCount(0);
  await openTrackingTools(dialog);
    await dialog.getByRole("button", { name: "Open tracking recovery" }).click();
    await expect(dialog.getByRole("button", { name: "Retry turn 1" })).toBeEnabled();
    expect(retries).toBe(0);
  }
});

for (const surface of ["legacy", "next"] as const) test(`review paginates and groups evidence without reloading on skip ${surface}`, async ({ page }) => {
  await fixture(page);
  const boundary = { turnNumber: 2, timelineRevision: 0 }, turnId1 = "55555555-5555-4555-8555-555555555555", turnId2 = "77777777-7777-4777-8777-777777777777";
  const secondCandidate = "99999999-9999-4999-8999-999999999999", requests: string[] = [], writes: unknown[] = [];
  const candidate = (id: string, turnNumber: number, turnId: string, quote: string) => ({ id, reason: "detail_needs_review", resolvedCharacterId: protagonistId,
    proposal: { localKey: `person${turnNumber}`, name: "Iven", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote }], observations: [] },
    source: { turnId, turnNumber, narrationRevision: 0 }, details: [{ observationIndex: 0, field: "story.role", value: `guide ${turnNumber}`, quote, reason: "unverified", sourceHash: "a".repeat(64), canAcceptObservation: true }] });
  const send = (route: Route, data: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
  await page.route("**/cast/candidates?**", route => { const url = new URL(route.request().url()); requests.push(url.search); const cursor = url.searchParams.get("cursor");
    return send(route, { revision: 0, boundary, nextCursor: cursor ? null : candidateId, candidates: cursor ? [candidate(secondCandidate, 1, turnId1, "Earlier evidence.")] : [candidate(candidateId, 2, turnId2, "Later evidence.")] }); });
  await page.route("**/cast?**", route => { const url = new URL(route.request().url()); if (!url.searchParams.has("expectedRevision")) return route.fallback();
    return send(route, { revision: 0, boundary, nextCursor: null, capabilities: { castEditing: true }, characters: [{ id: protagonistId, name: "Iven", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, profile: { "story.role": "watcher" }, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 2 }] }); });
  await page.route("**/reader/turns/1**", route => send(route, { campaignId, turn: { id: turnId1, turnNumber: 1, action: "Look", inputMode: "action", inputModeSource: "explicit", narration: "Before. Earlier evidence. After.", choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null, acceptedAt: "2026-09-16T12:00:00.000Z", chronicleRetrieval: null, reportedCost: null } }));
  await page.route("**/cast/candidates/**/details/resolve", route => { writes.push(route.request().postDataJSON()); return send(route, {}, 500); });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  await expect(dialog).toContainText("2 suggestions left in this pass, in 1 decision."); await expect(dialog).toContainText("Current: watcher");
  const evidence = dialog.locator("section blockquote"); await expect(evidence).toHaveText(["Earlier evidence.", "Later evidence."]);
  const expectedRequests = 4;
  expect(requests).toHaveLength(expectedRequests); expect(requests.every(query => new URLSearchParams(query).get("view") === "review")).toBe(true);
  await dialog.getByRole("button", { name: "Source turn 1", exact: true }).click();
  await expect(dialog.locator("mark")).toHaveText("Earlier evidence."); await expect(dialog).toContainText("Before. Earlier evidence. After.");
  await expect(dialog).toContainText("2 suggestions left in this pass, in 1 decision."); await expect(dialog.getByRole("button", { name: "Open full turn in story" })).toBeVisible();
  const count = requests.length; await dialog.getByRole("button", { name: "Skip for now", exact: true }).click();
  await expect(dialog).toContainText("Review complete for this pass."); expect(requests).toHaveLength(count); expect(writes).toHaveLength(0);
});

for (const mode of ["stale", "fallback"] as const) test(`review handles ${mode === "stale" ? "a changed revision" : "an older server"}`, async ({ page }) => {
  await fixture(page); const calls: string[] = [], writes: string[] = [], boundary = { turnNumber: 1, timelineRevision: 0 };
  await page.route("**/cast/candidates?**", route => { const url = new URL(route.request().url()), view = url.searchParams.get("view")!; calls.push(view);
    if (mode === "fallback" && view === "review") return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ code: "invalid_request" }) });
    const cursor = url.searchParams.get("cursor"); return route.fulfill({ contentType: "application/json", body: JSON.stringify({ revision: mode === "stale" && cursor ? 1 : 0, boundary, candidates: [], nextCursor: mode === "stale" && !cursor ? candidateId : null }) }); });
  await page.route("**/cast/candidates/**/resolve", route => { writes.push(route.request().url()); return route.abort(); });
  await open(page); const dialog = page.locator("#campaignCastDialog"); await openReview(dialog);
  if (mode === "stale") { await expect(dialog).toContainText("The story or cast changed. Reload review."); expect(calls.slice(-2)).toEqual(["review", "review"]); }
  else { await expect(dialog).toContainText("Nothing needs review."); expect(calls.slice(-3)).toEqual(["review", "matches", "details"]); }
  expect(writes).toHaveLength(0);
});

test("replacement character tools ignore a scan response after closing and reopening", async ({ page }) => {
  await fixture(page); let release!: () => void; let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; }), received = new Promise<void>(resolve => { started = resolve; });
  // The roster reads the latest scan when it opens; only the read that Scan earlier story starts is held back.
  let scanReads = 0;
  await page.route("**/cast/scans**", async route => { if (++scanReads === 2) { started(); await gate; } return route.fulfill({ contentType: "application/json", body: JSON.stringify({ scan: null, capabilities: { castBackfill: true } }) }); });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? 43174}/app/story/${campaignId}`);
  const openWorkspace = async () => { await expect(page.locator(webNextStory.characters)).toBeEnabled(); await page.locator(webNextStory.characters).click(); };
  await openWorkspace(); const dialog = page.locator("#campaignCastDialog");
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Scan earlier story", exact: true }).click(); await received;
  await page.keyboard.press("Escape"); await expect(dialog).not.toBeVisible(); await openWorkspace();
  await openTrackingTools(dialog);
  await dialog.getByRole("button", { name: "Likely included for this input", exact: true }).click();
  const response = page.waitForResponse(value => value.url().includes("/cast/scans")); release(); await response;
  await expect(dialog.getByRole("heading", { name: "Likely included for this input" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Scan earlier story" })).toHaveCount(0);
});

for (const surface of ["legacy", "next"] as const) for (const suggested of [true, false]) test(`identity review ${suggested ? "preselects a server suggestion" : "leaves an ambiguous match unselected"} ${surface}`, async ({ page }) => {
  const api = await fixture(page); const targetId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  api.characters.push({ id: targetId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  await page.route("**/cast/candidates?**", route => route.fulfill({ contentType: "application/json", body: JSON.stringify({ revision: 0, boundary, nextCursor: null, candidates: [{ id: candidateId, reason: "identity_needs_review", ...(suggested ? { suggestedCharacterId: targetId } : {}), proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Mara waits at the gate." }], observations: [] }, source: { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0 } }] }) }));
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  await expect.poll(() => chosenValue(dialog.getByLabel("Existing character", { exact: true }))).toBe(suggested ? targetId : "");
  if (suggested) await expect(dialog.getByRole("button", { name: "Same as Mara", exact: true })).toBeEnabled();
  else await expect(dialog.getByRole("button", { name: "Same as…", exact: true })).toBeDisabled();
});
for (const width of [1440, 390]) test(`legacy needs attention routes individual items by keyboard at ${width}px`, phoneNightly(width), async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page, false, true);
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const source = { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0 };
  const proposal = { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Mara waits at the gate." }], observations: [] };
  const views: string[] = [];
  await page.route("**/cast/workspace-status", route => route.fulfill({ json: {
    revision: 0, boundary, capabilities: { editing: true, discovery: true, autoMatch: true, backfill: true, context: true },
    contextDisabledReason: null, counts: { identities: 1, details: 1, conflicts: 1 },
    tracking: { enabled: true, state: "complete", activeTurnNumber: 1, coverageStartTurn: 1, trackedThroughTurn: 1, unresolvedCount: 2, firstGap: null }
  } }));
  await page.route("**/cast/candidates?**", route => {
    const view = new URL(route.request().url()).searchParams.get("view") || ""; views.push(view);
    return route.fulfill({ json: { revision: 0, boundary, nextCursor: null, candidates: [
      { id: candidateId, reason: "identity_needs_review", proposal, source },
      { id: "99999999-9999-4999-8999-999999999999", reason: "detail_needs_review", resolvedCharacterId: protagonistId, proposal: { ...proposal, name: "Iven" }, source,
        details: [{ observationIndex: 0, field: "story.role", value: "guide", quote: "Mara waits at the gate.", reason: "unverified", sourceHash: "a".repeat(64), canAcceptObservation: true }] }
    ] } });
  });
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  const attention = dialog.getByRole("button", { name: /^Needs attention(?: \(\d+\))?$/ });
  await attention.focus(); await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading", { name: "Identity questions (1)" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Withheld details (1)" })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Conflicts (1)" })).toBeVisible();
  const identity = dialog.getByRole("region", { name: "Mara", exact: true }).getByRole("button", { name: "One at a time", exact: true });
  const detail = dialog.getByRole("button", { name: "Iven · Role · turn 1", exact: true });
  const conflict = dialog.getByRole("button", { name: "Mara · Role", exact: true });
  await expect(identity).toBeVisible(); await expect(detail).toBeVisible(); await expect(conflict).toBeVisible();
  expect(await identity.evaluate((element, later) => Boolean(element.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING), await detail.elementHandle())).toBe(true);
  expect(await detail.evaluate((element, later) => Boolean(element.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING), await conflict.elementHandle())).toBe(true);
  await conflict.focus();
  await captureEvidence(dialog, { path: `test-results/review-assets/unified-character-editor-phase-2/cast-inbox-${width}.png` });
  await identity.focus(); await page.keyboard.press("Enter");
  await expect(dialog).toContainText("Mara waits at the gate.");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Iven · Role · turn 1", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(dialog).toContainText("Proposed: guide");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await dialog.getByRole("button", { name: "Mara · Role", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expect(dialog.locator('.character-page [data-path="story.role"]')).toBeFocused();
  await expect(dialog.locator('.character-page-section[data-section="Identity"]').getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  // Three inbox reads plus two targeted review reads, each within its own revision fence.
  expect(views.filter(view => view === "review").length).toBe(5);
});

for (const width of [1440, 390]) test(`legacy Starting Character page opens and edits by keyboard at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page);
  const opener = page.locator("#storyContainer").getByRole("button", { name: "Characters", exact: true });
  await tabTo(page, opener);
  await page.keyboard.press("Enter");
  const dialog = page.locator("#campaignCastDialog");
  await tabTo(page, dialog.getByRole("button", { name: "Iven", exact: true }));
  await page.keyboard.press("Enter");
  await expect(dialog.locator(".character-page h1")).toHaveText("Iven");
  const roster = dialog.getByRole("navigation", { name: "Characters" });
  if (width === 390) {
    await tabTo(page, roster.locator("summary"));
    await page.keyboard.press("Enter");
  }
  await expect(roster.getByRole("button", { name: "Iven" })).toHaveAttribute("aria-current", "true");
  // Empty fields stay out of the read view; a section's Edit shows them all.
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await expect(identity.getByText("Pronouns", { exact: true })).toHaveCount(0);
  await tabTo(page, identity.getByRole("button", { name: "Edit", exact: true }));
  await page.keyboard.press("Enter");
  await expect(identity.getByLabel("Name", { exact: true })).toBeFocused();
  await expect(identity.getByLabel("Pronouns", { exact: true })).toBeVisible();
  await tabTo(page, identity.getByRole("button", { name: "Cancel", exact: true }));
  await page.keyboard.press("Enter");
  await expect(identity.getByLabel("Name", { exact: true })).toHaveCount(0);
});

test("supporting character warns on a roster alias without blocking save", async ({ page }) => {
  const api = await fixture(page); api.publishDiscovery(); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Add character", exact: true }).click();
  await dialog.locator("#cast-name").fill("the watcher");
  await expect(dialog).toContainText("A character with this name already exists");
  await expect(dialog.locator("#cast-save")).toBeEnabled();
  await dialog.getByRole("button", { name: "Save character", exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({ name: "the watcher" });
  await expect(dialog.locator(".character-page h1")).toHaveText("the watcher");
});

for (const width of [1440, 390]) test(`Add from world refreshes a stale preview at ${width}px`, phoneNightly(width), async ({ page }) => {
  await page.setViewportSize({ width, height: 1000 });
  await fixture(page, false, false, true); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Add from world" }).click();
  await chooseOption(dialog.getByLabel("World character"), "world-scout");
  await expect(dialog).toContainText("Campaign identity: Scout");
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/world-add-preview-${width}.png` });
  await dialog.getByRole("button", { name: "Add to campaign" }).click();
  await expect(dialog).toContainText("Review a fresh preview");
  await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await dialog.getByRole("button", { name: "Add to campaign" }).click();
  await expect(dialog).toContainText("Scout");
});

test("Apply world profile requires a fresh preview after a conflict", async ({ page }) => {
  await fixture(page, false, true, true, true); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Add from world" }).click();
  await chooseOption(dialog.getByLabel("World character"), "world-scout");
  await dialog.getByRole("button", { name: `Mara · ${candidateId}` }).click();
  await dialog.getByRole("button", { name: "Apply world profile to Mara" }).click();
  await expect(dialog).toContainText("Review a fresh preview");
  await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await dialog.getByRole("button", { name: `Mara · ${candidateId}` }).click();
  await dialog.getByRole("button", { name: "Apply world profile to Mara" }).click();
  await expect(dialog).toContainText("Mara");
});

test("live generation locks character editing and preserves the unsaved draft", async ({ page }) => {
  const api = await fixture(page); await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Iven", exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  const name = identity.getByLabel("Name", { exact: true }), save = identity.getByRole("button", { name: "Save", exact: true });
  await name.fill("Draft companion");
  // Story polls the lock while a character page is open.
  api.setLock(true);
  await expect(save).toBeDisabled({ timeout: 7000 });
  await expect(dialog.locator(".character-page-lock")).toContainText("Finish or resolve");
  await expect(name).toHaveValue("Draft companion");
  api.setLock(false);
  await expect(save).toBeEnabled({ timeout: 7000 });
  await expect(name).toHaveValue("Draft companion");
  expect(api.profileWrites).toEqual([]);
});

test("a generation on an open page disables Organize with AI and leaves its proposal and focus", async ({ page }, info) => {
  const api = await fixture(page); await open(page);
  await page.route("**/character-profile/organize", route => route.fulfill({ json: { candidate: characterProfileSchema.parse({ story: { goals: "Find the ferry" } }), evidence: [], conflicts: [], warnings: [], unassignedText: [], protocolVersion: "fixture" } }));
  Object.assign(api.startingProfile, { profile: characterProfileSchema.parse({ story: { role: "Scout" } }), revision: 1 });
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Iven", exact: true }).click();
  const organize = dialog.getByRole("button", { name: "Organize with AI", exact: true }), goals = dialog.locator('.profile-organize-review input[data-profile-path="story.goals"]');
  await organize.click(); await goals.focus();
  api.setLock(true);
  await expect(organize).toBeDisabled({ timeout: 7000 });
  await expect(dialog.locator(".cast-organize")).toContainText("Finish or resolve the current generation before editing characters.");
  await expect(goals).toBeFocused(); await expect(goals).toBeChecked();
  await captureEvidence(dialog, { path: info.outputPath("organize-locked.png") });
  api.setLock(false);
  await expect(organize).toBeEnabled({ timeout: 7000 }); await expect(goals).toBeFocused();
});

test("a generation that starts and ends under the keyboard keeps the focus on the page", async ({ page }) => {
  const api = await fixture(page, false, true, false, false, true); await open(page);
  const dialog = page.locator("#campaignCastDialog"), lock = dialog.locator(".character-page-lock");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  const more = dialog.getByRole("button", { name: "More actions", exact: true }), menu = dialog.getByRole("menu", { name: "More actions", exact: true });
  await more.click(); api.setLock(true); await expect(lock).toBeVisible({ timeout: 7000 });
  await expect(menu).toBeVisible(); await expect(more).toBeFocused();
  await page.keyboard.press("Escape"); await expect(menu).toHaveCount(0); await expect(dialog).toBeVisible(); await expect(more).toBeFocused();
  await lock.getByRole("button", { name: "Check again", exact: true }).focus(); api.setLock(false); await expect(lock).toHaveCount(0, { timeout: 7000 });
  await expect(dialog.locator(".character-page h1")).toBeFocused();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  const role = identity.locator('[data-path="story.role"]').getByRole("textbox"); await role.fill("Harbor scout");
  await role.evaluate((input: HTMLInputElement) => input.setSelectionRange(0, 6)); api.setLock(true); await expect(lock).toBeVisible({ timeout: 7000 });
  await expect(role).toBeFocused(); await page.keyboard.type("Marsh"); await expect(role).toHaveValue("Marsh scout");
  api.setLock(false); await expect(lock).toHaveCount(0, { timeout: 7000 }); await page.keyboard.type("land"); await expect(role).toHaveValue("Marshland scout");
});

for (const surface of ["Story", "Nexus"]) test(`${surface} Add character asks before it drops a typed name`, async ({ page }, info) => {
  const api = await fixture(page); if (surface === "Story") await open(page); else await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog"), question = dialog.getByRole("alertdialog", { name: "Discard the new name?", exact: true });
  await dialog.getByRole("button", { name: "Add character", exact: true }).click();
  const name = dialog.locator("#cast-name");
  await name.fill("Sera"); await page.keyboard.press("Escape");
  await expect(question.getByRole("button", { name: "Keep editing", exact: true })).toBeFocused();
  await captureEvidence(dialog, { path: info.outputPath("add-form-question.png") });
  await page.keyboard.press("Enter");
  await expect(question).toHaveCount(0); await expect(name).toBeFocused(); await expect(name).toHaveValue("Sera");
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await question.getByRole("button", { name: "Discard", exact: true }).click();
  await expect(dialog.locator("#cast-search")).toBeVisible();
  expect(api.writes).toEqual([]);
});

for (const surface of ["Story", "Nexus"]) test(`${surface} world profile reset, clear and restore save from the page`, async ({ page }) => {
  const api = await fixture(page, false, true, false, false, true); if (surface === "Story") await open(page); else await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]'), story = dialog.locator('.character-page-section[data-section="Story"]');
  await expect(identity.locator('[data-path="story.role"]')).toContainText("Captain");
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await identity.locator('[data-path="story.role"]').getByRole("button", { name: "Reset to world", exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({ reset: ["story.role"] });
  await identity.getByRole("button", { name: "Cancel", exact: true }).click();
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  await story.locator('[data-path="story.personality"]').getByRole("button", { name: /^(Reset to world|Clear my edit)$/ }).click();
  await expect.poll(() => api.writes.length).toBe(2);
  expect(api.writes[1]).toMatchObject({ reset: ["story.personality"] });
  await story.locator('[data-path="story.goals"]').getByRole("button", { name: "Restore authored goals", exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(3);
  expect(api.writes[2]).toMatchObject({ restoreAuthoredGoals: true });
});

test("Story opens the character named by the deep link", async ({ page }) => {
  await fixture(page, false, true, false, false, false, true);
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  await expect(dialog.locator('.character-page-section[data-section="Identity"]').getByRole("button", { name: "Edit", exact: true })).toBeVisible();
});

for (const surface of ["Story", "Nexus"]) test(`${surface} world profile conflict keeps the section draft and saves after Compare latest`, async ({ page }) => {
  const api = await fixture(page, false, true, false, false, true); if (surface === "Story") await open(page); else await openNexusCampaignCharacters(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]'), role = identity.getByLabel("Role", { exact: true });
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  await role.fill("Navigator");
  api.conflict();
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
  await expect(role).toHaveValue("Navigator");
  await identity.getByRole("button", { name: "Compare latest" }).click();
  await expect(role).toHaveValue("Navigator");
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect(identity.getByRole("status")).toContainText("Saved Role.");
  expect(api.writes).toHaveLength(2);
  expect(api.writes.at(-1).set["story.role"]).toBe("Navigator");
});

for (const surface of ["Story", "Nexus"]) for (const seeded of [false, true]) test(`${surface} reviews fenced facts on the ${seeded ? "Starting Cast" : "supporting"} page`, async ({ page }) => {
  if (!seeded) await page.setViewportSize({ width: 390, height: 844 });
  const api = await fixture(page, false, true, false, false, seeded, surface === "Story", true);
  if (surface === "Nexus") { await openNexusCampaignCharacters(page); await page.locator("#campaignCastDialog").getByRole("button", { name: "Mara", exact: true }).click(); }
  const quote = "Mara was raised at the lighthouse.", path = "story.background", value = "raised at the lighthouse";
  const span = { evidenceId: worldId, characterId: candidateId, turnId: versionId, turnNumber: 1, narrationRevision: 0,
    sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: quote.length, quote };
  const fence = { path, value, evidence: [span] };
  let previews = 0, rejected = false;
  const previewBodies: any[] = [];
  await page.route("**/flesh-out-preview", async route => {
    previews++; previewBodies.push(route.request().postDataJSON());
    await route.fulfill({ json: { boundary: { turnNumber: 1, timelineRevision: 0 }, castRevision: 0, characterRevision: 0, profileRevision: null,
      proposals: [{ path, value, tag: "story", evidence: [span] }, ...(seeded ? [{ path: "story.otherGuidance", value: "Let the tide set the mood.", tag: "suggested", evidence: [] }] : [])],
      omitted: [{ path: "story.role", reason: "unavailable" }] } });
  });
  const rejectedBodies: any[] = [];
  await page.route(seeded ? "**/authored-profile" : `**/cast/${candidateId}`, async route => {
    if (route.request().method() === "GET" || rejected) return route.fallback();
    rejectedBodies.push(route.request().postDataJSON()); rejected = true;
    if (!seeded) api.advanceRevision();
    return route.fulfill({ status: 409, json: { code: "cast_draft_evidence_changed", message: "Evidence changed" } });
  });
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  await dialog.locator(".character-page-actions").getByRole("button", { name: "Flesh out", exact: true }).click();
  const region = dialog.locator(".cast-flesh-out"), draft = region.getByRole("button", { name: /^(Generate complete character|Generate again|Try again)$/ });
  await region.getByLabel("Direction (optional)").fill("Early years");
  if (surface === "Story") {
    // Drafting re-reads the generation lock first and does not read the story while it is held.
    api.setLock(true); await draft.click();
    await expect(region).toContainText("Finish or resolve the current generation before editing characters.");
    await expect(draft).toBeDisabled();
    expect(previews).toBe(0); api.setLock(false);
    // Story polls the lock while the page is open, and Flesh out follows it.
    await expect(draft).toBeEnabled({ timeout: 7000 });
  }
  await draft.click();
  await expect(region.getByText(quote, { exact: true })).toBeVisible(); await expect(region.getByRole("button", { name: "Turn 1", exact: true }).first()).toBeVisible();
  await expect(region.getByText("From the story", { exact: true })).toBeVisible();
  const expectSuggested = async () => { if (seeded) { const row = region.locator('[data-path="story.otherGuidance"]'); await expect(row).toContainText("Suggested"); await expect(row.getByRole("checkbox")).toBeChecked(); } };
  await expectSuggested();
  expect(previewBodies[0]).toEqual({ expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, direction: "Early years" });
  await region.getByRole("button", { name: "Save selected" }).scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: `test-results/review-assets/unified-character-editor-phase-5/flesh-out-${seeded ? "preset" : "supporting"}.png` });
  await region.getByRole("button", { name: "Save selected" }).click();
  await expect(region).toContainText("The story or this character changed. Generate the values again.");
  expect(rejectedBodies[0].draftEvidenceFences).toEqual([fence]); expect(api.writes).toEqual([]);
  await draft.click();
  await expect.poll(() => previews).toBe(2); await expect(region).toContainText("Nothing is saved yet.");
  await expectSuggested();
  // The retry reads the character as it is now, not as it was before the rejection.
  expect(previewBodies[1]).toMatchObject({ expectedCastRevision: seeded ? 0 : 1 });
  await region.getByRole("button", { name: "Save selected" }).click();
  await expect(dialog.locator(".character-page > .character-page-notice")).toContainText("Saved Background"); await expect(region).toBeHidden();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0].draftEvidenceFences).toEqual([fence]); expect(previews).toBe(2);
  if (seeded) expect(api.writes[0].set["story.otherGuidance"]).toBe("Let the tide set the mood.");
});

test("Story keeps manual editing available with an offline provider", async ({ page }) => {
  const api = await fixture(page, false, true, false, false, false, true, false);
  let previews = 0;
  const unverified = "The text model is not verified for this task. Open its provider profile in Settings, then change Structured output from “Require verified schema” or verify the model.";
  await page.route("**/flesh-out-preview", route => { previews++; return route.fulfill({ status: 503, json: previews === 1 ? { code: "cast_model_unverified", message: unverified } : { code: "cast_discovery_unavailable" } }); });
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.locator(".character-page h1")).toHaveText("Mara");
  await dialog.locator(".character-page-actions").getByRole("button", { name: "Flesh out", exact: true }).click();
  const region = dialog.locator(".cast-flesh-out");
  await region.getByRole("button", { name: "Generate complete character" }).click(); await expect(region).toContainText(unverified);
  await region.getByRole("button", { name: "Try again" }).click(); await expect(region).toContainText("Check the campaign's text provider"); await expect(region.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(api.writes).toEqual([]);
  const story = dialog.locator('.character-page-section[data-section="Story"]'), field = story.getByLabel("Background", { exact: true });
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  await field.fill("Written by hand");
  await story.getByRole("button", { name: "Save", exact: true }).click();
  await expect(story.getByRole("status")).toContainText("Saved Background.");
  await expect.poll(() => api.writes.length).toBe(1); expect(api.writes[0].draftEvidenceFences).toBeUndefined();
  expect(previews).toBe(2);
});

for (const width of [1280, 390]) test(`lifecycle review, merge, undo, remove and promotion at ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await fixture(page, false, true);
  const sourceId = "99999999-9999-4999-8999-999999999999", mergeId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const boundary = { turnNumber: 1, timelineRevision: 0 }, writes: any[] = [];
  const undoAliases = [...Array.from({ length: 20 }, (_, index) => "Alias " + (index + 1)), "Harbor guide"];
  let retryUndo = true;
  let revision = 0, removed = false, merged = false, stale = true, delayPreview = false;
  let releasePreview: (() => void) | undefined;
  const previewGate = new Promise<void>(resolve => { releasePreview = resolve; });
  const person = () => ({ id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: { "story.role": "Guide" }, pinned: false, ignored: false, revision, firstObservedTurn: 1, lastObservedTurn: 1, removed, activeMerges: merged ? [{ mergeEventId: mergeId, sourceCharacterId: sourceId, sourceName: "Sera", canUndo: true }] : [] });
  const source = () => ({ id: sourceId, name: "Sera", aliases: [], origin: { kind: "discovered" }, profile: { "story.role": "Guard" }, pinned: false, ignored: false, removed: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  const detail = (character: any) => ({ character, revision, boundary, observations: [], overrides: [], autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], capabilities: { castEditing: true, castLifecycle: true } });
  await page.route("**/api/v1/**", async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname, tail = path.split("/cast/")[1];
    const send = (json: unknown, status = 200) => route.fulfill({ status, json });
    if (path === "/api/v1/worlds") return send({ worlds: [{ id: worldId, title: "Fixture world", status: "active" }] });
    if (path.endsWith("/cast")) {
      const filter = url.searchParams.get("filter"), people = filter === "removed" ? (removed ? [person()] : []) : [person(), ...(merged ? [] : [source()])].filter(item => !item.removed);
      return send({ revision, boundary, characters: people, nextCursor: null, capabilities: { castEditing: true, castLifecycle: true } });
    }
    if (tail === candidateId) return send(detail(person()));
    if (tail === sourceId) return send(detail(source()));
    if (tail === `${candidateId}/merge-preview`) { if (delayPreview) await previewGate; return send({ target: (({ capabilities, ...rest }) => rest)(detail(person())), source: (({ capabilities, ...rest }) => rest)(detail(source())), aliasCandidates: Array.from({ length: 21 }, (_, i) => `Alias ${i + 1}`), fields: [{ path: "story.role", target: "Guide", source: "Guard", choiceRequired: true, defaultChoice: null, allowedChoices: ["target", "source"] }] }); }
    if (tail === `${candidateId}/unmerge-preview`) return send({ target: { ...person(), aliases: undoAliases }, source: source(), revision, boundary, expectedCharacterRevision: revision, expectedSourceCharacterRevision: 0 });
    if (tail === `${candidateId}/promotion-preview`) return send({ worldId, draftRevision: stale ? 1 : 2, characterRevision: revision, castRevision: revision, boundary,
      destinations: [{ path: "name", candidates: [{ sourcePath: "name", value: "Mara" }], tickedByDefault: true, requiredOnAdd: true }, { path: "appearance.otherVisualDetails", candidates: [{ sourcePath: "authored.appearance.otherVisualDetails", value: "Brown coat" }, { sourcePath: "observed.appearance.description", value: "Blue coat" }], tickedByDefault: false, requiredOnAdd: false }, { path: "story.goals", candidates: [{ sourcePath: "observed.story.goals", value: "Find home" }], tickedByDefault: false, requiredOnAdd: false }], matches: [{ characterId: "existing", name: "Mara" }] });
    if (tail && req.method() === "POST") {
      const input = req.postDataJSON(); writes.push({ tail, input });
      if (tail.endsWith("/unmerge") && retryUndo) { retryUndo = false; return send({ code: "unavailable", message: "Try again" }, 503); }
      if (tail.endsWith("/promote")) { if (stale) { stale = false; return send({ code: "cast_promotion_conflict", message: "Changed" }, 409); } return send({ worldId, draftRevision: 3, characterId: input.targetCharacterId ?? "new" }); }
      revision++; if (tail.endsWith("/merge")) merged = true; if (tail.endsWith("/unmerge")) merged = false;
      if (tail.endsWith("/remove")) removed = true; if (tail.endsWith("/restore")) removed = false;
      return send({ character: person(), revision, boundary });
    }
    return route.fallback();
  });
  const root = "test-results/review-assets/unified-character-editor-phase-6"; await mkdir(root, { recursive: true });
  const capture = async (name: string) => captureEvidence(page, { path: `${root}/${name}-${width}.png` });
  if (width === 390) await openNexusCampaignCharacters(page);
  else await open(page);
  const workspace = page.locator("#campaignCastDialog");
  await workspace.getByRole("button", { name: "Mara", exact: true }).click();
  // Lifecycle actions live in the page's More actions menu.
  const more = workspace.getByRole("button", { name: "More actions", exact: true });
  const menuAction = async (name: string) => { await more.click(); await workspace.getByRole("menuitem", { name, exact: true }).click(); };
  await more.click();
  expect(await workspace.getByRole("menuitem").allTextContents()).toEqual(["Merge", "Remove", "Add to world draft", "Ignore"]);
  await workspace.getByRole("menuitem", { name: "Merge", exact: true }).focus(); await page.keyboard.press("Enter");
  await expect(page.locator("dialog.cast-lifecycle")).toBeVisible();
  await page.keyboard.press("Escape"); await expect(page.locator("dialog.cast-lifecycle")).toHaveCount(0);
  delayPreview = true; await menuAction("Merge");
  let dialog = page.locator("dialog.cast-lifecycle"); await dialog.getByRole("button", { name: "Sera", exact: true }).click();
  await expect(dialog).toContainText("Loading both characters"); await dialog.getByRole("button", { name: "Cancel" }).click();
  delayPreview = false; releasePreview!(); await expect(dialog).toHaveCount(0); expect(writes).toHaveLength(0);
  if (width === 390) {
    await workspace.getByRole("button", { name: "Back to characters" }).click();
    await workspace.getByRole("button", { name: "Sera", exact: true }).click();
    await menuAction("Merge");
    await expect(dialog.getByLabel("Character to keep")).toHaveValue("selected");
    await expect(dialog.getByRole("button", { name: "Mara", exact: true })).toBeVisible();
    await capture("merge-destination");
    await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  } else {
    await menuAction("Merge");
    await dialog.getByRole("button", { name: "Sera", exact: true }).click();
  }
  await expect(dialog).toContainText("Merge Sera into Mara.");
  await expect(dialog.getByText("Aliases to keep")).toBeVisible(); await capture("merge");
  await dialog.getByRole("button", { name: "Confirm merge" }).click(); await expect(dialog).toContainText("Select at most 20 aliases"); await capture("merge-validation"); expect(writes).toHaveLength(0);
  await dialog.getByLabel("Alias 21").uncheck(); await dialog.getByRole("button", { name: "Confirm merge" }).click(); await expect(dialog).toContainText("Choose a value for"); expect(writes).toHaveLength(0);
  await chooseOption(dialog.locator("select, wa-select"), "source"); await dialog.getByRole("button", { name: "Confirm merge" }).click();
  await expect(dialog).toHaveCount(0); expect(writes.at(-1).input.reviewedAliases).toHaveLength(20); expect(writes.at(-1).input.choices["story.role"]).toBe("source");
  expect(writes.at(-1)).toMatchObject({ tail: `${candidateId}/merge`, input: { sourceCharacterId: sourceId } });
  await workspace.getByRole("button", { name: "Undo merge" }).click(); dialog = page.locator("dialog.cast-lifecycle"); await expect(dialog.getByText("Review undo merge")).toBeVisible(); await capture("undo");
  const confirmUndo = dialog.getByRole("button", { name: "Confirm undo merge" });
  await expect(confirmUndo).toBeDisabled();
  await expect(dialog.getByLabel("Harbor guide")).toBeChecked();
  await expect(dialog.getByText("21 selected (maximum 20)")).toBeVisible();
  const finalRoot = "test-results/review-assets/unified-character-editor-final-review";
  await mkdir(finalRoot, { recursive: true });
  await captureEvidence(page, { path: `${finalRoot}/undo-alias-selection-${width}.png` });
  await dialog.getByLabel("Alias 1", { exact: true }).uncheck();
  await expect(dialog.getByText("20 selected (maximum 20)")).toBeVisible();
  await confirmUndo.click(); await expect(confirmUndo).toBeEnabled();
  const attemptedUndo = writes.at(-1).input;
  expect(attemptedUndo.reviewedAliases).toEqual(undoAliases.slice(1));
  await confirmUndo.click(); await expect(dialog).toHaveCount(0);
  expect(writes.at(-1).input).toEqual(attemptedUndo);
  await menuAction("Remove"); dialog = page.locator("dialog.cast-lifecycle"); await capture("removed"); await dialog.getByRole("button", { name: "Confirm remove" }).click();
  await expect(dialog).toHaveCount(0);
  // A removed character is found under the Removed filter and restored from its page.
  await workspace.locator('.cast-roster-chip[data-filter="removed"]').click();
  await workspace.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(workspace.locator(".character-page-badges")).toContainText("Removed");
  await capture("held-name");
  await menuAction("Restore"); dialog = page.locator("dialog.cast-lifecycle"); await capture("restore"); await dialog.getByRole("button", { name: "Restore character" }).click(); await expect(dialog).toHaveCount(0);
  await expect(workspace.locator(".character-page h1")).toHaveText("Mara");
  await menuAction("Add to world draft"); dialog = page.locator("dialog.cast-lifecycle"); await dialog.getByRole("button", { name: "Review fields" }).click(); await expect(dialog.getByText("Review world draft fields")).toBeVisible();
  await expect(optionsOf(dialog).filter({ hasText: /Authored profile.*Brown coat/ })).toHaveCount(1);
  await expect(optionsOf(dialog).filter({ hasText: /Observed in story.*Blue coat/ })).toHaveCount(1);
  await expect(dialog).not.toContainText("observed.story.goals"); await capture("promote");
  await dialog.getByRole("button", { name: "Confirm draft change" }).click(); await expect(dialog).toContainText("changed"); await capture("promote-stale"); await dialog.getByRole("button", { name: "Refresh preview" }).click();
  await chooseOption(dialog.getByLabel("Destination"), "existing"); await dialog.getByLabel("Other visual details", { exact: true }).check(); await chooseOption(dialog.getByLabel("Source for Other visual details"), "observed.appearance.description");
  await dialog.getByRole("button", { name: "Confirm draft change" }).click(); await expect(dialog).toHaveCount(0);
  expect(writes.at(-1).input).toMatchObject({ mode: "replace", targetCharacterId: "existing", selections: [{ destinationPath: "appearance.otherVisualDetails", sourcePath: "observed.appearance.description" }] });
  await menuAction("Add to world draft"); dialog = page.locator("dialog.cast-lifecycle");
  await dialog.getByRole("button", { name: "Review fields" }).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toBeChecked();
  await expect(dialog.getByLabel("Goals", { exact: true })).not.toBeChecked();
  await dialog.getByRole("button", { name: "Confirm draft change" }).click(); await expect(dialog).toHaveCount(0);
  expect(writes.at(-1).input).toMatchObject({ mode: "add", selections: [{ destinationPath: "name", sourcePath: "name" }] });
});


for (const castLifecycle of [false, true]) test(`campaign settings shows whether character merging is enabled: ${castLifecycle}`, async ({ page }) => {
  const data = legacyUiFixture({ turnCount: 1, campaignCount: 1, worldCount: 1 });
  await installLegacyUiFixture(page, data);
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const person = { id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 };
  const capabilities = { castEditing: true, castLifecycle };
  await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Nexus", version: "test", commit: null, builtAt: null }, capabilities } }));
  await page.route("**/cast**", route => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith(`/cast/${candidateId}`)) return route.fulfill({ json: { character: person, revision: 0, boundary, observations: [], overrides: [], autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], capabilities } });
    if (path.endsWith("/cast")) return route.fulfill({ json: { revision: 0, boundary, characters: [person], nextCursor: null, capabilities } });
    return route.fallback();
  });
  await page.goto(`http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? 43173}/nexus/index.html#campaigns`);
  await page.locator(`#campaignList [data-campaign-id="${data.campaignId}"]`).click();
  await page.locator("#editCampaignCharacter").click();
  const sheet = page.locator("#campaignCastDialog"); await sheet.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(sheet.locator(".character-page h1")).toHaveText("Mara");
  // Without the lifecycle capability, More actions offers only what needs no lifecycle support.
  await sheet.getByRole("button", { name: "More actions", exact: true }).click();
  expect(await sheet.getByRole("menuitem").allTextContents()).toEqual(castLifecycle ? ["Merge", "Remove", "Add to world draft", "Ignore"] : ["Ignore"]);
});


test("rollback keeps Removed readable while lifecycle actions are unavailable", async ({ page }) => {
  await fixture(page, false, true);
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const person = { id: candidateId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, removed: true, revision: 1, firstObservedTurn: 1, lastObservedTurn: 1 };
  let writes = 0;
  await page.route("**/api/v1/**", route => {
    const req = route.request(), url = new URL(req.url());
    if (!url.pathname.includes("/cast")) return route.fallback();
    if (req.method() !== "GET") { writes++; return route.fulfill({ status: 503, json: { code: "cast_lifecycle_disabled" } }); }
    if (url.pathname.endsWith(`/cast/${candidateId}`)) return route.fulfill({ json: { character: person, revision: 1, boundary, observations: [], overrides: [], autoMatches: [], identityEvents: [], unresolvedCandidateIds: [], capabilities: { castEditing: true, castLifecycle: false } } });
    if (url.pathname.endsWith("/cast")) return route.fulfill({ json: { revision: 1, boundary, characters: url.searchParams.get("filter") === "removed" ? [person] : [], nextCursor: null, capabilities: { castEditing: true, castLifecycle: false } } });
    return route.fallback();
  });
  await open(page); const sheet = page.locator("#campaignCastDialog");
  const removed = sheet.locator('.cast-roster-chip[data-filter="removed"]');
  await expect(removed).toHaveCount(1);
  await removed.click(); await sheet.getByRole("button", { name: "Mara", exact: true }).click();
  await expect(sheet.locator(".character-page-badges")).toContainText("Removed");
  const more = sheet.getByRole("button", { name: "More actions", exact: true });
  if (await more.count()) { await more.click(); await expect(sheet.getByRole("menuitem", { name: /^(Restore|Merge|Remove)$/ })).toHaveCount(0); }
  expect(writes).toBe(0);
});

for (const width of [1280, 390]) test(`Nexus Add creates a named character and its page edits the rest at ${width}px`, phoneNightly(width), async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page); await openNexusCampaignCharacters(page);
  const dialog = page.locator('#campaignCastDialog');
  await dialog.getByRole('button', { name: 'Add character', exact: true }).click();
  await expect(dialog.getByLabel('Role', { exact: true })).toHaveCount(0);
  await dialog.getByLabel('Name', { exact: true }).fill('Quick companion');
  await dialog.getByRole('button', { name: 'Save character', exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0]).toMatchObject({ name: 'Quick companion', aliases: [], profile: {} });
  await expect(dialog.locator('.character-page h1')).toHaveText('Quick companion');
  const identity = dialog.locator('.character-page-section[data-section="Identity"]'), story = dialog.locator('.character-page-section[data-section="Story"]');
  await identity.getByRole('button', { name: 'Edit', exact: true }).click();
  await identity.getByLabel('Role', { exact: true }).fill('Guide');
  await identity.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(identity.getByRole('status')).toContainText('Saved Role.');
  await story.getByRole('button', { name: 'Edit', exact: true }).click();
  await story.getByLabel('Personality', { exact: true }).fill('Patient');
  await story.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(story.getByRole('status')).toContainText('Saved Personality.');
  expect(api.writes.slice(1).map(write => write.setOverrides)).toEqual([{ 'story.role': 'Guide' }, { 'story.personality': 'Patient' }]);
  await captureEvidence(page, { path: process.env.CAST_SCREENSHOT_ROOT ? `${process.env.CAST_SCREENSHOT_ROOT}/campaign-supporting-detail-${width}.png` : info.outputPath(`campaign-supporting-detail-${width}.png`) });
});

/** A Nexus Cast page for Mara with lifecycle support and an Identity section left unsaved. */
async function dirtyMaraPage(page: Page, api: Awaited<ReturnType<typeof fixture>>) {
  const boundary = { turnNumber: 1, timelineRevision: 0 }, capabilities = { castEditing: true, castLifecycle: true };
  const person = api.characters.find(item => item.id === candidateId);
  await page.route("**/cast?*", route => route.fulfill({ json: { revision: 0, boundary, characters: api.characters, nextCursor: null, capabilities } }));
  await page.route(`**/cast/${candidateId}`, route => route.request().method() === "GET"
    ? route.fulfill({ json: { revision: 0, boundary, character: person, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], capabilities } })
    : route.fallback());
  await openNexusCampaignCharacters(page);
  const sheet = page.locator("#campaignCastDialog");
  await sheet.getByRole("button", { name: "Mara", exact: true }).click();
  const identity = sheet.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole("button", { name: "Edit", exact: true }).click();
  const role = identity.getByLabel("Role", { exact: true });
  await role.fill("Uncommitted guide");
  const menuAction = async (name: string) => { await sheet.getByRole("button", { name: "More actions", exact: true }).click(); await sheet.getByRole("menuitem", { name, exact: true }).click(); };
  return { sheet, identity, role, boundary, person, menuAction };
}

test("Nexus unsaved section guards every lifecycle action and Remove goes ahead after Discard", async ({ page }, info) => {
  const api = await fixture(page, false, true);
  let removals = 0;
  await page.route(`**/cast/${candidateId}/remove`, route => { removals++; const person = api.characters.find(item => item.id === candidateId); return route.fulfill({ json: { character: { ...person, removed: true, revision: 1 }, revision: 1, boundary: { turnNumber: 1, timelineRevision: 0 } } }); });
  const { sheet, identity, role, menuAction } = await dirtyMaraPage(page, api);
  for (const action of ["Merge", "Remove", "Add to world draft"]) {
    await menuAction(action);
    const prompt = identity.getByRole("alertdialog");
    await expect(prompt).toContainText("Discard unsaved changes to Identity?");
    await expect(prompt.getByRole("button", { name: "Keep editing", exact: true })).toBeFocused();
    await expect(page.locator("dialog.cast-lifecycle")).toHaveCount(0);
    await prompt.getByRole("button", { name: "Keep editing", exact: true }).click();
    await expect(role).toHaveValue("Uncommitted guide");
  }
  expect(removals).toBe(0); expect(api.writes).toEqual([]);
  await role.scrollIntoViewIfNeeded();
  await captureEvidence(page, { path: process.env.CAST_SCREENSHOT_ROOT ? `${process.env.CAST_SCREENSHOT_ROOT}/inline-draft-remove.png` : info.outputPath("inline-draft-remove.png") });
  await menuAction("Remove");
  await identity.getByRole("alertdialog").getByRole("button", { name: "Discard changes", exact: true }).click();
  const lifecycle = page.locator("dialog.cast-lifecycle");
  await expect(lifecycle).toBeVisible(); expect(removals).toBe(0);
  await lifecycle.getByRole("button", { name: "Confirm remove" }).click();
  await expect.poll(() => removals).toBe(1);
  await expect(lifecycle).toHaveCount(0);
  await expect(sheet).toBeVisible();
});

test("Nexus refreshes after promotion without asking to discard the same section draft again", async ({ page }) => {
  const api = await fixture(page, false, true);
  await page.route("**/api/v1/worlds", route => route.fulfill({ json: { worlds: [{ id: worldId, title: "Fixture world", status: "active" }] } }));
  await page.route(`**/cast/${candidateId}/promotion-preview**`, route => route.fulfill({ json: { worldId, draftRevision: 1, characterRevision: 0, castRevision: 0, boundary: { turnNumber: 1, timelineRevision: 0 }, destinations: [{ path: "name", candidates: [{ sourcePath: "name", value: "Mara" }], tickedByDefault: true, requiredOnAdd: true }], matches: [] } }));
  let promotions = 0;
  await page.route(`**/cast/${candidateId}/promote`, route => { promotions++; return route.fulfill({ json: { worldId, draftRevision: 2, characterId: "new" } }); });
  const { sheet, identity, menuAction } = await dirtyMaraPage(page, api);
  await menuAction("Add to world draft");
  await identity.getByRole("alertdialog").getByRole("button", { name: "Discard changes", exact: true }).click();
  const lifecycle = page.locator("dialog.cast-lifecycle");
  await lifecycle.getByRole("button", { name: "Review fields" }).click();
  await lifecycle.getByRole("button", { name: "Confirm draft change" }).click();
  await expect.poll(() => promotions).toBe(1);
  await expect(lifecycle).toHaveCount(0);
  await expect(sheet).toContainText("Saved to the world draft.");
  await expect(sheet.getByRole("alertdialog")).toHaveCount(0);
});

test("Nexus Add to world draft shows what cannot be copied, and names the field when the save is refused", async ({ page }) => {
  await fixture(page, false, true);
  const requests = await routeWorldDraftPromotion(page, candidateId);
  await openNexusCampaignCharacters(page);
  const sheet = page.locator("#campaignCastDialog");
  await sheet.getByRole("button", { name: "Mara", exact: true }).click();
  await sheet.getByRole("button", { name: "More actions", exact: true }).click();
  await sheet.getByRole("menuitem", { name: "Add to world draft", exact: true }).click();
  await saveWithDefaultChoices(page.locator("dialog.cast-lifecycle"), requests);
  await expect(sheet).toContainText("Saved to the world draft.");
});

test("Nexus blocks transitions while a section write is pending", async ({ page }) => {
  const api = await fixture(page, false, true);
  let release!: () => void, started = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const { sheet, identity, boundary, person } = await dirtyMaraPage(page, api);
  await page.route(`**/cast/${candidateId}`, async route => {
    if (route.request().method() === "GET") return route.fallback();
    started = true; await gate; return route.fulfill({ json: { character: { ...person, profile: { "story.role": "Uncommitted guide" }, revision: 1 }, revision: 1, boundary } });
  });
  await identity.getByRole("button", { name: "Save", exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await sheet.getByRole("button", { name: "Back to characters", exact: true }).click();
  await sheet.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(sheet.getByRole("menuitem", { name: "Remove", exact: true })).toBeDisabled();
  await expect(page.locator("dialog.cast-lifecycle")).toHaveCount(0);
  await expect(sheet.locator(".character-page h1")).toHaveText("Mara");
  await expect(identity.getByLabel("Role", { exact: true })).toHaveValue("Uncommitted guide");
  release(); await expect(identity.getByRole("status")).toContainText("Saved Role.");
});

test("Nexus Starting Cast page refuses an empty name without losing the section draft", async ({ page }) => {
  const api = await fixture(page, false, true, false, false, true); await openNexusCampaignCharacters(page);
  const dialog = page.locator('#campaignCastDialog');
  await dialog.getByRole('button', { name: 'Mara', exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]'), name = identity.getByLabel('Name', { exact: true });
  await identity.getByRole('button', { name: 'Edit', exact: true }).click();
  await name.fill('');
  await identity.getByLabel('Role', { exact: true }).fill('Navigator');
  await identity.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(identity.getByRole('status')).toBeVisible();
  expect(api.writes).toEqual([]);
  await expect(identity.getByLabel('Role', { exact: true })).toHaveValue('Navigator');
  await name.fill('Repaired Mara');
  await identity.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0].set).toMatchObject({ 'story.role': 'Navigator' });
  expect(JSON.stringify(api.writes[0])).toContain('Repaired Mara');
  await expect(identity.getByRole('status')).toContainText('Saved Name and Role.');
});

for (const seeded of [false, true]) test(`Nexus ${seeded ? 'Starting Cast' : 'supporting'} page ignores a late Flesh out answer after switching character`, async ({ page }) => {
  await fixture(page, false, true, false, false, seeded, false, true); await openNexusCampaignCharacters(page);
  const dialog = page.locator('#campaignCastDialog');
  await dialog.getByRole('button', { name: 'Mara', exact: true }).click();
  await dialog.locator('.character-page-actions').getByRole('button', { name: 'Flesh out', exact: true }).click();
  let release!: () => void; let started = false;
  const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route('**/flesh-out-preview', async route => { started = true; await gate; await route.fulfill({ json: { boundary: { turnNumber: 1, timelineRevision: 0 }, castRevision: 0, characterRevision: 0, profileRevision: null, proposals: [{ path: 'story.otherGuidance', value: 'Late old-character advice', tag: 'suggested', evidence: [] }], omitted: [] } }); });
  await dialog.locator('.cast-flesh-out').getByRole('button', { name: 'Generate complete character', exact: true }).click();
  await expect.poll(() => started).toBe(true);
  await dialog.getByRole('button', { name: 'Back to characters', exact: true }).click();
  await dialog.getByRole('button', { name: 'Iven', exact: true }).click();
  release();
  await expect(dialog.locator('.character-page h1')).toHaveText('Iven');
  await expect(dialog).not.toContainText('Late old-character advice');
  await expect(dialog.getByRole('button', { name: 'Save selected', exact: true })).toHaveCount(0);
});

test("Nexus Add needs a name before it saves", async ({ page }) => {
  const api = await fixture(page); await openNexusCampaignCharacters(page);
  const dialog = page.locator('#campaignCastDialog');
  await dialog.getByRole('button', { name: 'Add character', exact: true }).click();
  const save = dialog.getByRole('button', { name: 'Save character', exact: true }), name = dialog.getByLabel('Name', { exact: true });
  await expect(name).toBeFocused();
  await expect(save).toBeDisabled();
  await name.fill('   ');
  await expect(save).toBeDisabled();
  await name.fill('Remember this guide');
  await expect(save).toBeEnabled();
  expect(api.writes).toEqual([]);
});

test("Nexus page Use discovered value clears the author's override in one write", async ({ page }) => {
  const api = await fixture(page, false, true);
  await page.route(`**/cast/${candidateId}`, route => {
    if (route.request().method() !== 'GET') return route.fallback();
    return route.fulfill({ json: { revision: 0, boundary: { turnNumber: 1, timelineRevision: 0 }, capabilities: { castEditing: true },
      character: { ...api.characters.find(person => person.id === candidateId), profile: { 'story.role': 'Captain' } },
      observations: [{ id: "77777777-7777-4777-8777-777777777777", characterId: candidateId, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara waits at the gate." } }],
      identityEvents: [], unresolvedCandidateIds: [],
      overrides: [{ field: 'story.role', value: 'Captain', evidence: { kind: 'user', editId: protagonistId, effectiveTurnNumber: 1 } }] } });
  });
  await openNexusCampaignCharacters(page);
  const dialog = page.locator('#campaignCastDialog');
  await dialog.getByRole('button', { name: 'Mara', exact: true }).click();
  const identity = dialog.locator('.character-page-section[data-section="Identity"]');
  await identity.getByRole('button', { name: 'Edit', exact: true }).click();
  await identity.locator('[data-path="story.role"]').getByRole('button', { name: /^(Use discovered value|Use story value)$/ }).click();
  await expect.poll(() => api.writes.length).toBe(1);
  expect(api.writes[0].clearOverrides).toEqual(['story.role']);
});

for (const surface of ["legacy", "next"] as const) for (const width of [1440, 390]) test(`recoverable review dismissal ${surface} ${width}`, phoneNightly(width), async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, false, false, false, false, false, false, false, true);
  api.characters.push({ id: candidateId, name: "Supporting", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1 });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Supporting", exact: true }).click();
  // Without the lifecycle capability the page offers no Remove or Restore.
  await dialog.getByRole("button", { name: "More actions", exact: true }).click();
  await expect(dialog.getByRole("menuitem", { name: /^(Remove|Restore)$/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: "Back to characters", exact: true }).click();
  await openReview(dialog);
  await expect(dialog.getByRole("button", { name: "Dismiss", exact: true })).toBeVisible();
  await captureEvidence(dialog, { path: info.outputPath(`pending-${surface}-${width}.png`) });
  await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dialog.getByText("Dismissed.", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Nothing needs review." })).toBeFocused();
  await captureEvidence(dialog, { path: info.outputPath(`dismissed-${surface}-${width}.png`) });
  await dialog.getByRole("button", { name: "Dismissed", exact: true }).click();
  await expect(dialog).toContainText("Dismissals made with this review workflow");
  const undoKeys: string[] = [];
  await page.route(`**/cast/candidates/${candidateId}/review-decisions`, route => {
    const input = route.request().postDataJSON(); undoKeys.push(input.idempotencyKey);
    return undoKeys.length === 1 ? route.fulfill({ status: 503, json: { code: "unavailable" } }) : route.fallback();
  });
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(dialog).toContainText("Could not restore this dismissal.");
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(dialog).toContainText("Dismissal undone.");
  expect(undoKeys).toHaveLength(2); expect(undoKeys[0]).toBe(undoKeys[1]);
  await expect(dialog.getByRole("heading", { name: "Identity: Mara" })).toBeFocused();
  expect(api.writes.map((write: any) => write.action)).toEqual(["dismiss_identity", "restore"]);
  await dialog.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Nothing needs review." })).toBeFocused();
  await page.route(`**/cast/candidates/${candidateId}/review-decisions`, route => route.fulfill({ status: 409, json: { code: "cast_revision_conflict" } }));
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(dialog).toContainText("The source or review changed. Reload before deciding.");
  await expect(dialog.getByRole("button", { name: "Undo", exact: true })).toBeDisabled();
  await dialog.getByRole("button", { name: "Reload review", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Nothing needs review." })).toBeFocused();
});

for (const surface of ["legacy", "next"] as const) test(`review waits for dismissal and keeps focus on the result ${surface}`, async ({ page }) => {
  const api = await fixture(page, false, false, false, false, false, false, false, true);
  let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; }); let calls = 0;
  await page.route(`**/cast/candidates/${candidateId}/review-decisions`, async route => {
    calls++; if (calls > 1) return route.fallback(); await gate; return route.fulfill({ status: 503, json: { code: "unavailable" } });
  });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await openReview(dialog);
  const dismiss = dialog.getByRole("button", { name: "Dismiss", exact: true }); await dismiss.click();
  await expect.poll(() => calls).toBe(1);
  await expect(dialog.getByRole("button", { name: "Dismissed", exact: true })).toBeDisabled();
  await expect(dialog.getByRole("button", { name: "Back to characters", exact: true })).toBeDisabled();
  await expect(dismiss).toBeDisabled();
  await expect(dialog).toContainText("Identity: Mara");
  await dialog.getByRole("button", { name: "Dismissed", exact: true }).evaluate((button: HTMLButtonElement) => button.click());
  await dismiss.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  expect(calls).toBe(1); await expect(dialog).toContainText("Identity: Mara");
  release(); await expect(dialog).toContainText("Could not confirm this decision");
  await expect(dismiss).toBeEnabled(); await expect(dialog.getByRole("button", { name: "Dismissed", exact: true })).toBeEnabled();
  expect(calls).toBe(1); expect(api.writes).toHaveLength(0);
  await dismiss.click(); await expect(dialog.getByRole("heading", { name: "Nothing needs review." })).toBeFocused();
  expect(calls).toBe(2); expect(api.writes).toHaveLength(1);
});

for (const surface of ["legacy", "next"] as const) test(`review focuses the next card after a keyboard dismissal ${surface}`, async ({ page }) => {
  await fixture(page, false, false, false, false, false, false, false, true);
  const secondId = "99999999-9999-4999-8999-999999999999", boundary = { turnNumber: 1, timelineRevision: 0 }, hash = "a".repeat(64);
  let dismissed = false;
  const makeCandidate = (id: string, name: string) => ({ id, reason: "identity_needs_review", reviewRevision: dismissed ? 1 : 0, reviewDetails: [], proposal: { localKey: name, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: `${name} waits.` }], observations: [] }, source: { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: hash } });
  await page.route("**/cast/candidates?**", route => route.fulfill({ json: { revision: 0, boundary, nextCursor: null, candidates: dismissed ? [makeCandidate(secondId, "Bea")] : [makeCandidate(candidateId, "Ada"), makeCandidate(secondId, "Bea")] } }));
  await page.route(`**/cast/candidates/${candidateId}/review-decisions`, route => { dismissed = true; return route.fulfill({ json: { decisionId: versionId, candidateId, reviewRevision: 1, revision: 0, boundary, disposition: "dismiss_identity" } }); });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog"); await openReview(dialog);
  await expect(dialog.getByRole("heading", { name: "Identity: Ada" })).toBeFocused();
  const dismiss = dialog.getByRole("button", { name: "Dismiss", exact: true }); await tabTo(page, dismiss); await page.keyboard.press("Enter");
  await expect(dialog.getByRole("heading", { name: "Identity: Bea" })).toBeFocused();
  await expect(dialog.getByRole("button", { name: "Undo", exact: true })).toBeVisible();
});

for (const surface of ["legacy", "next"] as const) for (const width of [1280, 390]) test(`Needs attention settles groups and undoes a dismissal ${surface} at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, false, false, false, false, false, false, false, true);
  const boundary = { turnNumber: 1, timelineRevision: 0 }, hash = "a".repeat(64), source = { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: hash };
  const items = ["Iven", "Mara", "Mara"].map((name, index) => ({ id: `9999999${index}-9999-4999-8999-999999999999`, name,
    suggestion: name === "Iven" ? { answer: "same_as", targets: [{ characterId: protagonistId, reason: "exact_name" }] } : { answer: "new_character", targets: [] } }));
  const pending = new Set(items.map(item => item.id)); let revision = 0, reviewRevision = 0; const writes: any[] = [];
  await page.route("**/cast/candidates?**", route => route.fulfill({ json: { revision, boundary, nextCursor: null, counts: { identities: pending.size, details: 0 }, candidates: items.filter(item => pending.has(item.id)).map(item => ({ id: item.id, reason: "identity_needs_review", reviewRevision, reviewDetails: [], suggestion: item.suggestion,
    proposal: { localKey: item.id, name: item.name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: `${item.name} waits at the gate, passage ${item.id[7]}.` }], observations: [] }, source })) } }));
  await page.route("**/cast/candidates/*/resolve", route => { const input = route.request().postDataJSON(), id = route.request().url().split("/").at(-2)!; writes.push(input); pending.delete(id); return route.fulfill({ json: { candidateId: id, character: api.characters[0], revision, boundary, observationIds: [] } }); });
  await page.route("**/cast/candidates/*/review-decisions", route => { const input = route.request().postDataJSON(), id = route.request().url().split("/").at(-2)!; writes.push(input); if (input.action === "restore") pending.add(id); else pending.delete(id); return route.fulfill({ json: { decisionId: versionId, candidateId: id, reviewRevision: ++reviewRevision, revision, boundary, disposition: input.action } }); });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: /^Needs attention(?: \(\d+\))?$/ }).click();
  await expect(dialog.getByRole("heading", { name: "Identity questions (3)" })).toBeVisible();
  const mara = dialog.getByRole("region", { name: "Mara", exact: true });
  await expect(mara).toContainText("2 passages");
  await expect(dialog.getByRole("region", { name: "Iven", exact: true }).getByRole("radio", { name: "Same as Iven", exact: true })).toBeChecked();
  await captureEvidence(dialog, { path: info.outputPath(`groups-${surface}-${width}.png`) });
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  for (const target of await dialog.locator(".review-groups button, .review-groups select, .review-groups .cast-choice").all()) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await mara.getByRole("button", { name: "Dismiss", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Dismissed “Mara”." })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Identity questions (1)" })).toBeFocused();
  await dialog.getByRole("button", { name: "Undo", exact: true }).click();
  await expect(mara.getByRole("heading", { name: "Mara" })).toBeFocused();
  await expect(dialog.getByRole("status").filter({ hasText: "Undone. It is back in review." })).toBeVisible();
  await dialog.getByRole("button", { name: "Accept all suggestions (2)", exact: true }).click();
  await expect(dialog.getByRole("status").filter({ hasText: "Saved all 2 groups." })).toBeVisible();
  await expect(dialog).toContainText("No identity questions.");
  expect(writes.map(write => write.action)).toEqual(["dismiss_identity", "dismiss_identity", "restore", "restore", "attach", "create", "attach"]);
});

for (const surface of ["legacy", "next"] as const) for (const width of [1280, 390]) test(`Matched automatically undoes a match and the page removes a Learned alias ${surface} at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const { startingProfile } = await fixture(page);
  const boundary = { turnNumber: 1, timelineRevision: 0 }, writes: any[] = [], names = ["your mother", "the captain"]; let revision = 0;
  const person = () => ({ id: protagonistId, name: "Iven", aliases: [], ...(names.length ? { learnedAliases: names.map(alias => ({ alias, learnedFromTurn: 1 })) } : {}), origin: { kind: "protagonist", selectedCharacterId: null }, profile: {}, pinned: false, ignored: false, revision, firstObservedTurn: 0, lastObservedTurn: 1 });
  const eventId = (index: number) => `9999999${index}-9999-4999-8999-999999999999`, events = [...names];
  await page.route("**/cast/matches?**", route => route.fulfill({ json: { revision, boundary, nextCursor: null, matches: events.filter(alias => names.includes(alias)).map(alias => ({ eventId: eventId(events.indexOf(alias)), characterId: protagonistId, characterName: "Iven", characterRevision: revision, kind: "confirmed", turnNumber: 1, quote: `${alias} waits at the gate.`, matchedName: alias, learnedAlias: alias })) } }));
  const write = (route: Route, alias: string, extra: object = {}) => { writes.push(route.request().postDataJSON()); names.splice(names.indexOf(alias), 1); revision++; return route.fulfill({ json: { revision, boundary, character: person(), ...extra } }); };
  await page.route("**/cast/*/attachments/*/detach", route => write(route, "your mother", { detachedEventId: eventId(0) }));
  await page.route("**/cast/*/forget-alias", route => write(route, route.request().postDataJSON().alias));
  await page.route(`**/cast/${protagonistId}`, route => route.fulfill({ json: { startingProfile, revision, boundary, capabilities: { castEditing: true }, character: person(), observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [] } }));
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  const fits = async (selector: string) => {
    expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
    for (const target of await dialog.locator(selector).all()) expect(Math.round((await target.boundingBox())!.height * 100) / 100).toBeGreaterThanOrEqual(44);
  };
  await dialog.getByRole("button", { name: "Matched automatically", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Matched automatically" })).toBeFocused();
  const first = dialog.getByRole("region", { name: "“your mother” is Iven" });
  await expect(first).toContainText("You confirmed this. “your mother” is now a name for Iven.");
  await captureEvidence(dialog, { path: info.outputPath(`feed-${surface}-${width}.png`) }); await fits(".match-feed button");
  await first.getByRole("button", { name: "Not this person", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "“the captain” is Iven" })).toBeFocused();
  await expect(dialog.getByRole("status").filter({ hasText: "“your mother” is no longer a name for Iven." })).toBeVisible();
  await dialog.getByRole("button", { name: "Open Iven", exact: true }).click();
  const remove = dialog.getByRole("button", { name: "Remove “the captain”", exact: true });
  await expect(remove).toBeVisible(); await fits("[data-learned-alias] button");
  await captureEvidence(dialog.locator('[data-section="Identity"]'), { path: info.outputPath(`alias-${surface}-${width}.png`) });
  await remove.click();
  await expect(dialog.getByRole("status").filter({ hasText: "“the captain” was removed. It affects future turns only." })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Identity", exact: true })).toBeFocused(); await expect(remove).toHaveCount(0);
  expect(writes).toMatchObject([{ expectedCastRevision: 0, expectedCharacterRevision: 0 }, { expectedCastRevision: 1, expectedCharacterRevision: 1, alias: "the captain" }]);
  await dialog.getByRole("button", { name: "Back to Matched automatically", exact: true }).click();
  await expect(dialog).toContainText("No automatic matches yet.");
});

for (const width of [1280, 390]) test(`New character from review asks before losing a changed name at ${width}px`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, false, false, false, false, false, false, false, true);
  await open(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: /^Needs attention(?: \(\d+\))?$/ }).click();
  const mara = dialog.getByRole("region", { name: "Mara", exact: true });
  await mara.getByText("New character", { exact: true }).click();
  await mara.getByRole("button", { name: "Accept", exact: true }).click();
  await dialog.getByLabel("Name", { exact: true }).fill("Mara Reed");
  await page.keyboard.press("Escape");
  await expect(dialog.getByRole("alertdialog", { name: "Discard the new name?" })).toBeVisible();
  await captureEvidence(dialog, { path: info.outputPath(`create-form-${width}.png`) });
  // Under the question neither the button nor Enter in the name submits: the name cannot take focus, and a submit is refused.
  const box = (await dialog.locator("form button[type=submit]").boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  expect(await dialog.locator("#review-create-name").evaluate((input: HTMLInputElement) => { input.focus(); return document.activeElement === input; })).toBe(false);
  await dialog.locator("form").evaluate((form: HTMLFormElement) => form.requestSubmit());
  await page.waitForTimeout(300);
  await expect(dialog.getByRole("alertdialog", { name: "Discard the new name?" })).toBeVisible();
  expect(api.writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(dialog.getByLabel("Name", { exact: true })).toBeFocused();
  expect(api.writes).toHaveLength(0);
  expect(await dialog.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
  await dialog.getByRole("button", { name: "Create character", exact: true }).click();
  await expect(dialog.getByRole("button", { name: "Back to review", exact: true })).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "Mara Reed" }).first()).toBeVisible();
  expect(api.writes[0].action).toBe("create"); expect(api.writes).toHaveLength(2);
  await dialog.getByRole("button", { name: "Back to review", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Needs attention" })).toBeFocused();
});

test("review controls work at native Chromium 200 percent zoom", async ({}, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const owned = await mkdtemp(resolve(info.outputDir, "review-native-zoom-"));
  const extension = resolve(owned, "extension"); await mkdir(extension);
  await writeFile(resolve(extension, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Review owned zoom probe", version: "1.0.0", permissions: ["tabs"], background: { service_worker: "worker.js" } }));
  await writeFile(resolve(extension, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});\n");
  const options = { channel: "chromium", headless: true, viewport: null, args: ["--window-size=1280,900", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`] };
  Reflect.set(options, "deviceScaleFactor", undefined);
  const context = await chromium.launchPersistentContext(resolve(owned, "profile"), options);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await fixture(page, false, false, false, false, false, false, false, true);
    await open(page); const dialog = page.locator("#campaignCastDialog"); await openReview(dialog);
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const tabId = await worker.evaluate(async expectedOrigin => {
      const chrome = (globalThis as any).chrome;
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      const matches = tabs.filter((tab: any) => tab.url && new URL(tab.url).origin === expectedOrigin);
      if (matches.length !== 1) throw new Error("Owned review tab not found");
      await chrome.tabs.setZoomSettings(matches[0].id, { mode: "automatic", scope: "per-tab" });
      await chrome.tabs.setZoom(matches[0].id, 2); return matches[0].id;
    }, new URL(page.url()).origin);
    await expect.poll(() => worker.evaluate(id => (globalThis as any).chrome.tabs.getZoom(id), tabId)).toBe(2);
    const dismiss = dialog.getByRole("button", { name: "Dismiss", exact: true });
    await dismiss.focus(); await expect(dismiss).toBeFocused(); await expect(dismiss).toBeInViewport();
    const geometry = await dialog.evaluate(element => { const box = element.getBoundingClientRect(); return { left: box.left, right: box.right, viewportWidth: innerWidth, scrollWidth: element.scrollWidth, clientWidth: element.clientWidth }; });
    await writeFile(info.outputPath("review-native-zoom-200-geometry.json"), JSON.stringify(geometry, null, 2));
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth + 1);
    const capture = async (name: string) => {
      if (!evidenceEnabled) return;
      const cdp = await context.newCDPSession(page);
      try { const shot = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }); await writeFile(info.outputPath(name), Buffer.from(shot.data, "base64")); }
      finally { await cdp.detach(); }
    };
    await capture("review-native-zoom-200.png");
    await page.keyboard.press("Enter"); await expect(dialog.getByRole("heading", { name: "Nothing needs review." })).toBeFocused();
    await dialog.getByRole("button", { name: "Dismissed", exact: true }).click();
    const undo = dialog.getByRole("button", { name: "Undo", exact: true }); await undo.focus(); await expect(undo).toBeInViewport();
    await capture("review-native-zoom-200-dismissed.png");
    await page.keyboard.press("Enter"); await expect(dialog).toContainText("Dismissal undone.");
  } finally { await context.close(); }
});

for (const surface of ["legacy", "next"] as const) for (const width of [1440, 390]) test(`fact correction preview ${surface} ${width}`, phoneNightly(width), async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  const api = await fixture(page, false, true, false, false, false, false, false, false, true);
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog");
  await dialog.getByRole("button", { name: "Mara", exact: true }).click();
  await dialog.getByText("Sources and edit history").click();
  await dialog.getByRole("button", { name: "Retract fact" }).click();
  await expect(dialog).toContainText("Before: guide"); await expect(dialog).toContainText("After: Unknown");
  await captureEvidence(dialog, { path: info.outputPath(`fact-preview-${surface}-${width}.png`) });
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click(); expect(api.writes).toHaveLength(0);
  await dialog.getByRole("button", { name: "Retract fact" }).click();
  await dialog.getByRole("button", { name: "Confirm retraction" }).click();
  await expect(dialog.getByRole("button", { name: "Restore fact" })).toBeVisible();
  await dialog.getByRole("button", { name: "Restore fact" }).click();
  await dialog.getByRole("button", { name: "Confirm restore" }).click();
  await expect(dialog.getByRole("button", { name: "Retract fact" })).toBeVisible();
  expect(api.writes.map(w => w.action)).toEqual(["retract", "restore"]);
});

for (const surface of ["legacy", "next"] as const) test(`fact correction native zoom ${surface}`, async ({}, info) => {
  await mkdir(info.outputDir, { recursive: true });
  const owned = await mkdtemp(resolve(info.outputDir, "fact-zoom-"));
  const extension = resolve(owned, "extension"); await mkdir(extension);
  await writeFile(resolve(extension, "manifest.json"), JSON.stringify({ manifest_version: 3, name: "Fact zoom probe", version: "1.0", permissions: ["tabs"], background: { service_worker: "worker.js" } }));
  await writeFile(resolve(extension, "worker.js"), "chrome.runtime.onInstalled.addListener(() => {});\n");
  const options = { channel: "chromium", headless: true, viewport: null, args: ["--window-size=1280,900", `--disable-extensions-except=${extension}`, `--load-extension=${extension}`] };
  Reflect.set(options, "deviceScaleFactor", undefined);
  const context = await chromium.launchPersistentContext(resolve(owned, "profile"), options);
  try {
    const page = context.pages()[0] ?? await context.newPage(); await fixture(page, false, true, false, false, false, false, false, false, true);
    if (surface === "legacy") await open(page); else await openNext(page);
    const dialog = page.locator("#campaignCastDialog");
    await dialog.getByRole("button", { name: "Mara", exact: true }).click(); await dialog.getByText("Sources and edit history").click();
    const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker");
    const tab = await worker.evaluate(async origin => { const chrome = (globalThis as any).chrome; const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); const found = tabs.find((item: any) => item.url && new URL(item.url).origin === origin); if (!found) throw new Error("Owned tab missing"); await chrome.tabs.setZoomSettings(found.id, { mode: "automatic", scope: "per-tab" }); await chrome.tabs.setZoom(found.id, 2); return found.id; }, new URL(page.url()).origin);
    await expect.poll(() => worker.evaluate(id => (globalThis as any).chrome.tabs.getZoom(id), tab)).toBe(2);
    await dialog.getByRole("button", { name: "Retract fact" }).click(); await expect(dialog.getByRole("button", { name: "Confirm retraction" })).toBeFocused();
    const geometry = await dialog.evaluate(el => ({ scrollWidth: el.scrollWidth, clientWidth: el.clientWidth })); expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1);
    if (evidenceEnabled) { const cdp = await context.newCDPSession(page); const capture = await cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false }); await writeFile(info.outputPath(`fact-native-200-${surface}.png`), Buffer.from(capture.data, "base64")); }
  } finally { await context.close(); }
});
for (const surface of ["legacy", "next"] as const) test(`fact correction safeguards ${surface}`, async ({ page }, info) => {
  const api = await fixture(page, false, true, false, false, false, false, false, false, true);
  const boundary = { turnNumber: 1, timelineRevision: 0 };
  const source = { id: protagonistId, characterId: candidateId, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara waits at the gate." } };
  let previewCalls = 0; const keys: string[] = []; let release!: () => void; const gate = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/decision-preview", route => {
    previewCalls++; if (previewCalls === 1) return route.fulfill({ status: 409, json: { code: "cast_revision_conflict" } });
    const restore = route.request().postDataJSON().action === "restore";
    return route.fulfill({ json: { field: "story.role", currentValue: "captain", projectedValue: restore ? null : "captain", currentConflict: false, projectedConflict: restore, source, castRevision: 0, characterRevision: 0, boundary } });
  });
  await page.route("**/decision", async route => { const input = route.request().postDataJSON(); if (input.action === "restore") return route.fallback(); keys.push(input.idempotencyKey); if (keys.length === 1) { await gate; return route.fulfill({ status: 503, json: { code: "unavailable" } }); } if (keys.length === 2) return route.fulfill({ status: 409, json: { code: "cast_revision_conflict" } }); return route.fallback(); });
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog"); await dialog.getByRole("button", { name: "Mara", exact: true }).click(); await dialog.getByText("Sources and edit history").click();
  await dialog.getByRole("button", { name: "Retract fact" }).click(); await expect(dialog).toContainText("Refresh before trying again"); await expect(dialog.getByRole("button", { name: "Confirm retraction" })).toHaveCount(0);
  const reload = dialog.getByRole("button", { name: "Reload character" }); await expect(reload).toBeFocused();
  await captureEvidence(dialog, { path: info.outputPath(`fact-stale-reload-${surface}.png`) });
  await reload.click(); await expect(dialog.getByText("Sources and edit history")).toBeFocused();
  await dialog.getByRole("button", { name: "Retract fact" }).click(); await expect(dialog).toContainText("displayed value will remain unchanged");
  const confirm = dialog.getByRole("button", { name: "Confirm retraction" }); await confirm.click(); await expect.poll(() => keys.length).toBe(1); await expect(confirm).toBeDisabled(); await confirm.evaluate((el: HTMLButtonElement) => el.click()); expect(keys).toHaveLength(1); release();
  await expect(dialog).toContainText("Retry to check the same request"); await confirm.click();
  await expect(dialog.getByRole("button", { name: "Reload character" })).toBeFocused(); expect(keys[0]).toBe(keys[1]);
  await dialog.getByRole("button", { name: "Reload character" }).click(); await expect(dialog.getByText("Sources and edit history")).toBeFocused();
  await dialog.getByRole("button", { name: "Retract fact" }).click(); await dialog.getByRole("button", { name: "Confirm retraction" }).click();
  await expect(dialog.getByRole("button", { name: "Restore fact" })).toBeVisible(); expect(keys[2]).not.toBe(keys[1]);
  await dialog.getByRole("button", { name: "Restore fact" }).click(); await expect(dialog).toContainText("After: Conflicting observations"); await dialog.getByRole("button", { name: "Confirm restore" }).click(); await expect(dialog.getByRole("button", { name: "Retract fact" })).toBeVisible(); expect(api.writes.map(w => w.action)).toEqual(["retract", "restore"]);
});

for (const surface of ["legacy", "next"] as const) for (const invalid of [false, true]) test(`fact correction ${invalid ? "invalid history" : "old API"} ${surface}`, async ({ page }) => {
  const api = await fixture(page, false, true, false, false, false, false, false, false, invalid); if (invalid) api.setInvalidSource();
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog"); await dialog.getByRole("button", { name: "Mara", exact: true }).click(); await dialog.getByText("Sources and edit history").click();
  if (invalid) { await expect(dialog).toContainText("Retracted fact"); await expect(dialog).toContainText("no longer eligible for restoration"); }
  await expect(dialog.getByRole("button", { name: "Restore fact" })).toHaveCount(0); await expect(dialog.getByRole("button", { name: "Retract fact" })).toHaveCount(0); expect(api.writes).toHaveLength(0);
});
for (const surface of ["legacy", "next"] as const) test(`pending retracted source keeps explicit override ${surface}`, async ({ page }) => {
  const api = await fixture(page, false, true); const boundary = { turnNumber: 1, timelineRevision: 0 };
  const candidate = { id: candidateId, reason: "detail_needs_review", resolvedCharacterId: candidateId, proposal: { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Mara waits." }], observations: [] }, source: { turnId: "55555555-5555-4555-8555-555555555555", turnNumber: 1, narrationRevision: 0 }, details: [{ observationIndex: 4, field: "story.role", value: "guide", quote: "Mara waits.", reason: "unverified", canAcceptObservation: false, acceptDisabledReason: "retracted_source", allowedActions: ["confirm", "dismiss"], sourceHash: "a".repeat(64) }] };
  await page.route("**/cast/candidates?**", route => route.fulfill({ json: { revision: 0, boundary, nextCursor: null, candidates: [candidate] } }));
  if (surface === "legacy") await open(page); else await openNext(page);
  const dialog = page.locator("#campaignCastDialog"); await openReview(dialog);
  await expect(dialog).toContainText("This source was retracted"); await expect(dialog.getByRole("button", { name: "Apply and next" })).toHaveCount(0); await dialog.getByText("Set an override", { exact: true }).click(); await expect(dialog.getByRole("button", { name: "Keep as override" })).toBeVisible(); expect(api.writes).toHaveLength(0);
});

for (const width of [1280, 390]) test(`web-next roster search and world picker at ${width}px`, async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", message => { if (message.type() === "error" && !(message.location().url.endsWith("/vendor/photoswipe/photoswipe.css") && message.text() === "Failed to load resource: the server responded with a status of 404 (Not Found)") && !(message.location().url.endsWith("/nexus/@vite/client") && (message.text().includes("ERR_BLOCKED_BY_LOCAL_NETWORK_ACCESS_CHECKS") || message.text().startsWith("[vite] failed to connect to websocket") || message.text().startsWith("Failed to send error to Vite server")))) errors.push(message.text() + " @ " + message.location().url); });
  await page.setViewportSize({ width, height: 1000 });
  await fixture(page, false, false, true);
  await openNext(page);
  await expect(page).toHaveURL(new RegExp(`/app/story/${campaignId}$`));
  expect(await page.title()).not.toBe("");
  const dialog = page.locator("#campaignCastDialog");
  await expect(dialog.locator(".cast-roster-row").first()).toBeVisible();
  await expect(dialog.locator(".cast-roster-status")).toBeVisible();
  expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/web-next-roster-${width}.png` });
  const search = dialog.getByLabel("Search characters", { exact: true });
  await search.fill("Iven");
  await expect(dialog.locator(".cast-roster-row")).toHaveCount(1);
  await expect(search).toBeFocused();
  await search.fill("");
  await expect(dialog.locator(".cast-roster-row")).not.toHaveCount(0);
  await dialog.getByRole("button", { name: "Add from world" }).click();
  await expect(dialog.getByRole("combobox", { name: "World character" })).toBeVisible();
  await chooseOption(dialog.getByLabel("World character"), "world-scout");
  await expect(dialog.getByRole("button", { name: "Add to campaign" })).toBeVisible();
  if (screenshotRoot) await captureEvidence(dialog, { path: `${screenshotRoot}/web-next-world-picker-${width}.png` });
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);
  expect(errors).toEqual([]);
});
