import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import {
  campaignSyncStatusSchema,
  generationJobSnapshotSchema,
  generationReviewDetailSchema,
  projectGenerationReviewDetail
} from "../../packages/contracts/src/index.js";
import { projectGenerationReviewDetailResponse } from "../../services/api/src/generation-review-projection.js";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { captureEvidence, evidenceEnabled } from "./helpers/evidence.js";
import { phoneNightly } from "../helpers/test-scope.js";

const legacyOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const webNextOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;
const reviewId = "66666666-6666-4666-8666-666666666666";
const reofferedReviewId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const jobId = "55555555-5555-4555-8555-555555555555";
const unexpectedFixtureRoutes: string[] = [];

test.afterEach(() => {
  expect(unexpectedFixtureRoutes).toEqual([]);
  unexpectedFixtureRoutes.splice(0);
});

interface ReviewFixtureOptions {
  readonly interrupted?: boolean;
  readonly liveStream?: boolean;
  readonly failReviewDetail?: boolean;
  readonly delayReviewDetailMs?: number;
  readonly failFirstResult?: boolean;
  readonly decisionConflict?: boolean;
  readonly sharedState?: { accepted: boolean };
  readonly conflictWhenAccepted?: boolean;
  readonly replaceLatest?: boolean;
  readonly structureReview?: boolean;
  readonly validationIssues?: readonly { field: "superseded_facts" | "canonical_fact_updates" | "canonical_facts"; code: "missing_array" | "expected_string_item" | "invalid_field_shape" }[];
  readonly malformedReviewDetail?: unknown;
  readonly formatRepair?: boolean;
  readonly ineligibleFormatRepair?: boolean;
  readonly futureReview?: boolean;
  readonly afterRepairContinuity?: boolean;
  readonly decisionNetworkLost?: boolean;
  readonly decisionDelayMs?: number;
  readonly revokeKeepInCurrentDetail?: boolean;
  readonly technicalDiagnostic?: { version: 1; category: "output_limit" | "invalid_output" | "provider_timeout" | "provider_failed" | "context_budget_exceeded" | "evidence_unavailable"; phase: "continuity_review_primary" | "continuity_review_fallback" | "continuity_review_fallback_preparation"; attemptCount: 1 | 2; maxAttempts: 1 | 2; state: "retrying" | "incomplete" };
}

async function installReviewApi(page: Page, canKeep = true, decisionFails = false, decisionCompletes = false, options: ReviewFixtureOptions = {}) {
  const fixture = quietLeafApiPayloads();
  const operationKind = options.replaceLatest ? "replace_latest" : "append";
  const replacementTurnId = options.replaceLatest ? fixture.turns.turns[0]!.id : null;
  const resultTurnNumber = options.replaceLatest ? 1 : 2;
  const review: Record<string, any> = options.futureReview
    ? { version: 3 }
    : options.formatRepair || options.ineligibleFormatRepair
      ? {
          version: 2 as const, reviewId, revision: 1, state: "pending" as const, stage: "structure" as const, candidateScope: "final" as const,
          reasons: ["invalid_structure"] as const, canKeep: false, canRetry: true, canRepairFormat: options.formatRepair === true,
          formatRepair: options.formatRepair ? {
            planHash: "a".repeat(64), changedFactCount: 2,
            description: "Repair fact formatting and keep the narration unchanged." as const
          } : null
        }
      : { version: 1 as const, reviewId, revision: 1, state: "pending" as const, stage: options.structureReview ? "structure" as const : "continuity" as const, candidateScope: "final" as const, reasons: [options.technicalDiagnostic && !options.structureReview ? "review_unavailable" as const : options.structureReview ? "invalid_structure" as const : canKeep ? "narrative_conflict" as const : "invalid_choices" as const], canKeep: options.structureReview ? false : canKeep, canRetry: true };
  if (options.interrupted) { review.reasons = ["provider_interrupted"]; review.canRetry = false; }
  if (options.technicalDiagnostic) {
    review.technicalDiagnostic = options.technicalDiagnostic;
    if (options.technicalDiagnostic.state === "retrying") { review.canKeep = false; review.canRetry = false; }
  }
  const candidateNarration = options.structureReview && !options.formatRepair ? null : "The lighthouse bell answered across the harbor.";
  const candidateChoices = options.structureReview && !options.formatRepair ? [] : ["Follow the bell", "Wait at the quay"];
  const findingMessage = options.technicalDiagnostic
    ? "The automated review was unavailable for this candidate."
    : options.structureReview || options.formatRepair
      ? "The provider response has invalid structure."
      : canKeep
        ? "The candidate may conflict with established story continuity."
        : "The candidate choices do not meet the required structure.";
  const detail: Record<string, any> | null = options.futureReview ? null : { ...review, narration: candidateNarration, choices: candidateChoices, findings: [{ code: review.reasons[0], message: findingMessage }], retryDescription: "Retry this generation stage.", retryFailure: null, omittedFindingCount: 0, ...(options.revokeKeepInCurrentDetail ? { canKeep: false } : {}), ...(options.validationIssues ? { validationIssues: options.validationIssues } : {}) };
  const decisions: Record<string, unknown>[] = [];
  if (options.interrupted && detail) detail.findings = [{ code: "provider_interrupted", message: "The provider stream was interrupted. A complete candidate passed validation and was preserved for your decision." }];
  const writePaths: string[] = [];
  const sharedState = options.sharedState ?? { accepted: false };
  let terminalAction: "cancelled" | "discarded" | null = null;
  let reoffered = false;
  let repairApplied = false;
  let reviewDetailRequests = 0;
  let settledReviewDetailRequests = 0;
  let settledReviewDecisionRequests = 0;
  let resultRequests = 0;
  const acceptedTurn = { ...fixture.turns.turns[0]!, id: "88888888-8888-4888-8888-888888888888", turnNumber: resultTurnNumber, narration: detail?.narration ?? "", choices: detail?.choices ?? [] };
  const completedSync = {
    ...fixture.syncStatus,
    campaign: { ...fixture.syncStatus.campaign, activeTurnNumber: resultTurnNumber },
    activeTurnNumber: resultTurnNumber,
    generationRecovery: null,
    turns: { campaignId: fixture.campaignId, nextCursor: null, turns: options.replaceLatest ? [acceptedTurn] : [...fixture.turns.turns, acceptedTurn] }
  };
  const consoleErrors: string[] = [];
  page.on("pageerror", error => consoleErrors.push(error.message));
  page.on("console", message => { if (message.type() === "error") consoleErrors.push(message.text()); });
  const recovery = { id: jobId, status: "recoverable", operationKind, replacementTurnId, expectedTurnNumber: resultTurnNumber, attempts: 1, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", diagnostic: { code: "context_evidence_omitted", operation: "story_generation", action: "adjust_context" }, resultTurnId: null, review };
  const snapshot = { ...recovery, campaignId: fixture.campaignId, action: "Listen for the bell.", requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit", partialNarration: detail?.narration ?? null, createdAt: "2026-09-17T00:00:00.000Z", updatedAt: "2026-09-17T00:00:00.000Z" };
  const pending = { id: jobId, status: "generating", operationKind, replacementTurnId, action: snapshot.action, expectedTurnNumber: resultTurnNumber, createdAt: snapshot.createdAt, updatedAt: snapshot.updatedAt };
  const generatingSnapshot = { ...snapshot, status: "generating", errorCode: null, errorMessage: null, review: undefined };
  const decidedReview = { ...review, revision: 2, state: "decided" };
  const reofferedReview = { ...review, reviewId: reofferedReviewId, revision: 3, state: "pending" };
  const reofferedDetail = { ...detail, ...reofferedReview };
  const repairedContinuityReview = {
    version: 2, reviewId: reofferedReviewId, revision: 3, state: "pending", stage: "continuity", candidateScope: "final",
    reasons: ["narrative_conflict"], canKeep: true, canRetry: true, canRepairFormat: false, formatRepair: null
  };
  const repairedContinuityDetail = detail === null ? null : {
    ...detail, ...repairedContinuityReview,
    findings: [{ code: "narrative_conflict", message: "The candidate may conflict with established story continuity." }]
  };
  const reofferedDecidedReview = { ...reofferedReview, revision: 4, state: "decided" };
  const queuedSnapshot = { ...snapshot, status: "queued", errorCode: null, errorMessage: null, review: decidedReview };
  const completedSnapshot = { ...snapshot, status: "completed", errorCode: null, errorMessage: null, review: undefined, resultTurnId: acceptedTurn.id };
  const reofferedSnapshot = { ...snapshot, status: "recoverable", attempts: 2, review: reofferedReview };
  const reofferedQueuedSnapshot = { ...snapshot, status: "queued", attempts: 2, errorCode: null, errorMessage: null, review: reofferedDecidedReview };
  const reofferedCompletedSnapshot = { ...completedSnapshot, attempts: 2 };
  const acceptedResult = {
    id: jobId,
    status: "completed",
    campaignId: fixture.campaignId,
    expectedTurnNumber: resultTurnNumber,
    resultTurnId: acceptedTurn.id,
    errorCode: null,
    errorMessage: null,
    turnNumber: resultTurnNumber,
    action: snapshot.action,
    inputMode: "scene",
    inputModeSource: "explicit",
    narration: detail?.narration ?? "",
    choices: detail?.choices ?? [],
    customActionSuggestion: "",
    imagePrompt: "",
    chronicleRetrieval: null,
    modelMetadata: null,
    mechanics: null,
    acceptedAt: snapshot.updatedAt,
    stateSnapshot: {},
    reportedCost: null
  };
  // Keep the browser double aligned with the public decoder. A malformed
  // response only tests the unavailable fallback, never the review controls.
  campaignSyncStatusSchema.parse({ ...fixture.syncStatus, pendingGeneration: null, generationRecovery: recovery });
  generationJobSnapshotSchema.parse(snapshot);
  generationJobSnapshotSchema.parse(generatingSnapshot);
  generationJobSnapshotSchema.parse(queuedSnapshot);
  generationJobSnapshotSchema.parse(completedSnapshot);
  generationJobSnapshotSchema.parse(reofferedSnapshot);
  generationJobSnapshotSchema.parse(reofferedQueuedSnapshot);
  generationJobSnapshotSchema.parse(reofferedCompletedSnapshot);
  if (detail !== null && options.malformedReviewDetail === undefined) generationReviewDetailSchema.parse(detail);
  if (repairedContinuityDetail !== null) generationReviewDetailSchema.parse(repairedContinuityDetail);
  await page.route("**/api/v1/**", async route => {
    const request = route.request(); const path = new URL(request.url()).pathname;
    if (request.method() !== "GET") writePaths.push(`${request.method()} ${path}`);
    const respond = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "GET" && path.endsWith("/activity")) return respond({ version: 1, events: [], nextBefore: null, nextAfter: null, hasMore: false, coverage: { capturedSince: null, retentionDays: 30, oldestAvailableSequence: null, latestPublishedSequence: "0", pendingPublication: false, incomplete: false, resetRequired: false } });
    if (request.method() === "GET" && path === "/api/v1/session") return respond(fixture.session);
    if (request.method() === "GET" && path === "/api/v1/meta") return respond({ application: { name: "Infinite Quest Nexus", version: "test", commit: null, builtAt: null }, capabilities: { systemArchive: false } });
    if (request.method() === "GET" && path === "/api/v1/providers") return respond({ providers: [{
      id: "77777777-7777-4777-8777-777777777777", name: "Fixture text provider", providerType: "openai_compatible", providerRole: "text"
    }] });
    if (request.method() === "GET" && path === "/api/v1/campaigns") return respond(fixture.campaigns);
    if (request.method() === "GET" && path === "/api/v1/worlds") return respond(fixture.worlds);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/sync-status`) return respond(sharedState.accepted ? completedSync : terminalAction ? { ...fixture.syncStatus, pendingGeneration: null, generationRecovery: null } : options.liveStream ? { ...fixture.syncStatus, pendingGeneration: pending, generationRecovery: null } : { ...fixture.syncStatus, pendingGeneration: null, generationRecovery: repairApplied && options.afterRepairContinuity ? { ...recovery, review: repairedContinuityReview } : recovery });
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/turns`) return respond(sharedState.accepted ? completedSync.turns : fixture.turns);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/state`) return respond(fixture.runtimeState);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/state/inspection`) return respond(fixture.runtimeState);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/story-memory`) return respond({ level: "off", reviewMode: "off", availableLevels: ["off"] });
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/illustration-config`) return respond(fixture.illustrationConfig);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/illustration-segments`) return respond(fixture.illustrationSegments);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${fixture.campaignId}/image-jobs`) return respond({ jobs: [] });
    if (request.method() === "GET" && path === `/api/v1/turns/${acceptedTurn.id}/illustration-resolution`) return respond({
      id: "99999999-9999-4999-8999-999999999999",
      campaignId: fixture.campaignId,
      turnId: acceptedTurn.id,
      sourcePolicy: "library_only",
      matchingScope: "world",
      confidenceProfile: "strict",
      status: "no_match",
      selectedAssetId: null,
      selectedScore: null,
      resolvedThreshold: null,
      algorithmVersion: "fixture-v1",
      imageJobId: null,
      reasonCode: null,
      createdAt: snapshot.createdAt,
      updatedAt: snapshot.updatedAt,
      completedAt: snapshot.updatedAt,
      candidates: []
    });
    if (request.method() === "GET" && path === `/api/v1/generation-jobs/${jobId}/review`) {
      reviewDetailRequests += 1;
      if (options.delayReviewDetailMs) await new Promise<void>((resolve) => setTimeout(resolve, options.delayReviewDetailMs));
      settledReviewDetailRequests += 1;
      if (options.failReviewDetail) return respond({ error: "Review detail unavailable" }, 503);
      return respond(repairApplied && options.afterRepairContinuity ? repairedContinuityDetail : reoffered ? reofferedDetail : (options.malformedReviewDetail ?? detail));
    }
    if (request.method() === "POST" && path === `/api/v1/generation-jobs/${jobId}/review-decision`) {
      const decision = request.postDataJSON() as { decision?: string };
      decisions.push(decision);
      if (options.decisionDelayMs) await new Promise<void>((resolve) => setTimeout(resolve, options.decisionDelayMs));
      settledReviewDecisionRequests += 1;
      if (decision.decision === "retry") reoffered = true;
      if (decision.decision === "repair_format") repairApplied = true;
      if (decisionFails) return respond({ error: "Decision unavailable" }, 503);
      if (options.decisionConflict) {
        sharedState.accepted = true;
        return respond({ error: "generation_review_conflict", message: "This review was resolved in another tab." }, 409);
      }
      if (options.conflictWhenAccepted && sharedState.accepted) return respond({ error: "generation_review_conflict", message: "This review was resolved in another tab." }, 409);
      if (decisionCompletes && !options.liveStream) sharedState.accepted = true;
      if (options.conflictWhenAccepted) sharedState.accepted = true;
      if (options.decisionNetworkLost) {
        sharedState.accepted = true;
        return respond({ error: "Decision response unavailable" }, 503);
      }
      return respond({ id: jobId, status: "queued", operationKind, replacementTurnId }, 202);
    }
    if (request.method() === "POST" && (path === `/api/v1/generation-jobs/${jobId}/discard` || path === `/api/v1/generation-jobs/${jobId}/cancel`)) {
      terminalAction = path.endsWith("/discard") ? "discarded" : "cancelled";
      return respond({ id: jobId, status: terminalAction, operationKind, replacementTurnId }, 202);
    }
    if (request.method() === "GET" && path === `/api/v1/generation-jobs/${jobId}/stream`) return route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify(repairApplied && options.afterRepairContinuity ? { ...snapshot, review: repairedContinuityReview } : snapshot)}\n\n` });
    if (request.method() === "GET" && path === `/api/v1/generation-jobs/${jobId}/result`) {
      resultRequests += 1;
      if (options.failFirstResult && resultRequests === 1) return respond({ error: "Result temporarily unavailable" }, 503);
      sharedState.accepted = true;
      return respond(acceptedResult);
    }
    if (request.method() === "GET" && path === `/api/v1/generation-jobs/${jobId}`) return respond(sharedState.accepted ? completedSnapshot : repairApplied && options.afterRepairContinuity ? { ...snapshot, review: repairedContinuityReview } : snapshot);
    unexpectedFixtureRoutes.push(`${request.method()} ${path}`);
    return route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "Missing review fixture route." }) });
  });
  return { fixture, decisions, writePaths, consoleErrors, get reviewDetailRequests() { return reviewDetailRequests; }, get settledReviewDetailRequests() { return settledReviewDetailRequests; }, get settledReviewDecisionRequests() { return settledReviewDecisionRequests; }, get resultRequests() { return resultRequests; }, generatingSnapshot, snapshot, queuedSnapshot, completedSnapshot, reofferedSnapshot, reofferedQueuedSnapshot, reofferedCompletedSnapshot };
}

async function streamedNarration(page: Page, surface: "legacy" | "web-next"): Promise<string> {
  const locator = page.locator(surface === "legacy"
    ? "#streamingPreviewCard .streaming-narration"
    : "[data-story-generation-preview] .story-narration");
  if (await locator.count() === 0) return "";
  return (await locator.allTextContents()).map((text) => text.trim()).filter(Boolean).join(" ");
}

async function acceptedNarration(page: Page, surface: "legacy" | "web-next", turnNumber: number): Promise<string> {
  const locator = surface === "legacy"
    ? page.locator(`#scene-${turnNumber} .scene-narration .narration`)
    : page.locator("[data-story-reader] .story-leaf")
      .filter({ has: page.getByRole("heading", { name: `Turn ${turnNumber}`, exact: true }) })
      .locator(".story-narration");
  await expect(locator.first()).toBeVisible();
  return (await locator.allTextContents()).map((text) => text.trim()).filter(Boolean).join(" ");
}

async function openReview(page: Page, surface: "legacy" | "web-next", campaignId: string): Promise<void> {
  if (surface === "legacy") {
    const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
    await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
    await page.route(`**/story/${campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
  }
  await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${campaignId}` : `${webNextOrigin}/app/story/${campaignId}`);
}

function recoveryFor(page: Page, surface: "legacy" | "web-next") {
  return page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
}

async function captureRepairScenario(page: Page, surface: "legacy" | "web-next", scenario: string, width: number): Promise<void> {
  await captureEvidence(page, { path: `test-results/review-assets/turn-validation-success/${surface}-${scenario}-${width}.png`, fullPage: true });
}

async function installStagedReviewStream(page: Page, snapshots: { readonly generatingSnapshot: unknown; readonly snapshot: unknown; readonly queuedSnapshot: unknown; readonly completedSnapshot: unknown; readonly reofferedSnapshot: unknown; readonly reofferedQueuedSnapshot: unknown; readonly reofferedCompletedSnapshot: unknown }) {
  await page.addInitScript((frames) => {
    const NativeEventSource = window.EventSource;
    let decisionSaved = false;
    let streamCount = 0;
    let reviewSource: StagedReviewEventSource | null = null;
    const completeAfterDecision = () => {
      decisionSaved = true;
      reviewSource?.emit(frames.queuedSnapshot);
      setTimeout(() => reviewSource?.emit(frames.completedSnapshot), 40);
    };
    (window as Window & { __generationReviewFixtureCompleteAfterDecision?: () => void }).__generationReviewFixtureCompleteAfterDecision = completeAfterDecision;
    (window as Window & { __generationReviewFixtureReofferAfterRetry?: () => void }).__generationReviewFixtureReofferAfterRetry = () => {
      reviewSource?.emit(frames.queuedSnapshot);
      setTimeout(() => reviewSource?.emit(frames.reofferedSnapshot), 30);
    };
    (window as Window & { __generationReviewFixtureCompleteReofferedDecision?: () => void }).__generationReviewFixtureCompleteReofferedDecision = () => {
      reviewSource?.emit(frames.reofferedQueuedSnapshot);
      setTimeout(() => reviewSource?.emit(frames.reofferedCompletedSnapshot), 30);
    };
    class StagedReviewEventSource {
      onmessage: ((event: MessageEvent<string>) => void) | null = null;
      onerror: (() => void) | null = null;
      closed = false;
      emit(snapshot: unknown) {
        (window as Window & { __generationReviewFixtureLastSnapshot?: unknown }).__generationReviewFixtureLastSnapshot = snapshot;
        if (!this.closed) this.onmessage?.({ data: JSON.stringify(snapshot) } as MessageEvent<string>);
      }
      constructor(url: string | URL) {
        const pathname = new URL(String(url), window.location.href).pathname;
        if (!pathname.endsWith("/stream")) return new NativeEventSource(url) as unknown as StagedReviewEventSource;
        streamCount += 1;
        (window as Window & { __generationReviewFixtureStreamCount?: number }).__generationReviewFixtureStreamCount = streamCount;
        if (decisionSaved) {
          queueMicrotask(() => this.emit(frames.queuedSnapshot));
          setTimeout(() => this.emit(frames.completedSnapshot), 40);
        } else {
          reviewSource = this;
          queueMicrotask(() => this.emit(frames.generatingSnapshot));
          (window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance = () => this.emit(frames.snapshot);
        }
      }
      close() { this.closed = true; }
    }
    window.EventSource = StagedReviewEventSource as unknown as typeof EventSource;
  }, snapshots);
}

/** Holds the saved review detail, presses Keep, then lets the detail update the panel during the press. */
async function pressKeepDuringPanelUpdate(page: Page) {
  const api = await installReviewApi(page, true, false, true);
  let heldRequests = 0;
  let releaseDetail!: () => void;
  const detailReleased = new Promise<void>(resolve => { releaseDetail = resolve; });
  await page.route("**/generation-jobs/*/review", async route => { heldRequests += 1; await detailReleased; await route.fallback(); });
  await openReview(page, "web-next", api.fixture.campaignId);
  const recovery = recoveryFor(page, "web-next");
  const keep = recovery.getByRole("button", { name: "Keep this turn", exact: true });
  // The page reads the detail on attach and again for the first streamed status. The panel is stable after both.
  await expect.poll(() => heldRequests).toBe(2);
  await expect(async () => {
    await keep.hover({ timeout: 1000 });
    expect(await keep.evaluate(button => button.matches(":hover"))).toBe(true);
  }).toPass();
  const detailLoaded = page.waitForResponse(response => response.url().endsWith("/review"));
  await page.mouse.down();
  expect(await keep.evaluate(button => button.matches(":active"))).toBe(true);
  releaseDetail();
  await (await detailLoaded).finished();
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  return { api, recovery };
}

test("web-next sends the decision when the panel updates while the button is pressed", async ({ page }) => {
  const { api } = await pressKeepDuringPanelUpdate(page);
  await page.mouse.up();
  await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
});

test("web-next shows a panel update that arrived during a press released elsewhere", async ({ page }) => {
  const { api, recovery } = await pressKeepDuringPanelUpdate(page);
  await page.mouse.move(2, 2);
  await page.mouse.up();
  await expect(recovery).toContainText("Saved turn preview");
  expect(api.decisions).toEqual([]);
});

for (const surface of ["legacy", "web-next"] as const) {
  for (const width of [1440, 390]) {
    test(`${surface} ${width} continues retry after duplicate review updates without reloading`, phoneNightly(width), async ({ page }, testInfo) => {
      const api = await installReviewApi(page, true, false, false, { liveStream: true });
      await installStagedReviewStream(page, api);
      await page.setViewportSize({ width, height: 900 });
      await openReview(page, surface, api.fixture.campaignId);
      await expect.poll(() => page.evaluate(() => Boolean((window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance))).toBe(true);
      await page.evaluate(() => {
        const advance = (window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance;
        advance?.();
        advance?.();
      });
      const recovery = recoveryFor(page, surface);
      const retry = recovery.getByRole("button", { name: "Continue with retry", exact: true });
      await expect(retry).toBeVisible();
      await retry.click();
      await expect.poll(() => api.settledReviewDecisionRequests).toBe(1);
      await expect(retry).toBeEnabled();
      await page.evaluate(() => (window as Window & { __generationReviewFixtureCompleteAfterDecision?: () => void }).__generationReviewFixtureCompleteAfterDecision?.());
      await expect.poll(() => api.resultRequests).toBe(1);
      expect(await acceptedNarration(page, surface, 2)).toBe("The lighthouse bell answered across the harbor.");
      await expect(recovery).toBeHidden();
      expect(api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
      expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
      expect(api.consoleErrors).toEqual([]);
      await expect(page).toHaveURL(new RegExp(`/story/${api.fixture.campaignId}$`, "u"));
      await captureEvidence(page, { path: testInfo.outputPath("retry-completed.png"), fullPage: true });
    });
  }
  test(`${surface} explains private continuity conflicts with safe field labels`, async ({ page }) => {
    const api = await installReviewApi(page);
    const detail = projectGenerationReviewDetailResponse(projectGenerationReviewDetail({
      review: api.snapshot.review,
      candidate: { narration: "The lighthouse bell answered across the harbor.", choices: ["Follow the bell", "Wait at the quay"] },
      continuityReview: {
        version: "story-continuity-review-v1", verdict: "conflict",
        findings: ["/continuity_summary", "/canonical_facts/2"].map(path => ({
          kind: "contradiction", category: "character_attribute", severity: "contradiction",
          basis: { kind: "source", evidenceId: "a".repeat(64), quote: "PRIVATE_SOURCE" },
          output: { path, start: 0, end: 14, quote: "PRIVATE_OUTPUT" }, explanation: "PRIVATE_EXPLANATION"
        }))
      }
    }));
    await page.route(`**/generation-jobs/${jobId}/review`, route => route.fulfill({ json: detail }));
    await page.setViewportSize({ width: 1440, height: 1200 });
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("Possible character-detail contradiction in the proposed continuity summary.");
    await expect(recovery).toContainText("Possible character-detail contradiction in a proposed fact.");
    await expect(recovery).not.toContainText(/PRIVATE_|a{64}|\/continuity_summary|\/canonical_facts/);
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeEnabled();
    await expect(recovery.getByRole("button", { name: "Continue with retry", exact: true })).toBeEnabled();
    expect(api.writePaths).toEqual([]);
    await captureEvidence(recovery, { path: `test-results/continuity-419/${surface}.png` });
  });

  test(`${surface} restores the paused candidate while an automatic continuity fallback is still running`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { technicalDiagnostic: {
      version: 1, category: "output_limit", phase: "continuity_review_fallback", attemptCount: 2, maxAttempts: 2, state: "retrying"
    } });
    await openReview(page, surface, api.fixture.campaignId);
    await page.reload();
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("Retrying continuity review");
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    await expect(recovery.getByRole("button", { name: /Keep this turn|Retry continuity review|Continue with retry/u })).toHaveCount(0);
    expect(api.writePaths).toEqual([]);
  });

  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
    test(`${surface} ${viewport.width}x${viewport.height} explains exhausted continuity review and keeps only authorized decisions`, async ({ page }) => {
      const api = await installReviewApi(page, true, false, false, { technicalDiagnostic: {
        version: 1, category: "output_limit", phase: "continuity_review_fallback", attemptCount: 2, maxAttempts: 2, state: "incomplete"
      } });
      await page.setViewportSize(viewport);
      await openReview(page, surface, api.fixture.campaignId);
      const recovery = recoveryFor(page, surface);
      await expect(recovery).toContainText("Continuity review reached its output limit. Your story is saved.");
      await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
      const keep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : recovery.getByRole("button", { name: "Keep this turn", exact: true });
      const retry = surface === "legacy" ? page.locator("#btnRetryGenerationReview") : recovery.getByRole("button", { name: "Retry continuity review", exact: true });
      await expect(keep).toBeVisible();
      await expect(retry).toBeVisible();
      await expect(recovery).not.toContainText("story itself failed validation");
      await captureEvidence(page, { path: `test-results/review-assets/generation-format-recovery/${surface}-continuity-output-limit-${viewport.width}.png`, fullPage: true });
      await retry.click();
      await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
      expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    });
  }

  test(`${surface} reloads a structure review ahead of context advice and posts only its explicit Retry decision`, async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { structureReview: true, validationIssues: [
      { field: "canonical_fact_updates", code: "missing_array" },
      { field: "canonical_facts", code: "expected_string_item" }
    ] });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    const url = surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`;
    await page.goto(url);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const preview = page.locator(surface === "legacy" ? "#streamingPreviewCard" : "[data-story-generation-preview]");
    const acceptedTurns = surface === "legacy"
      ? page.locator("#storyContainer [id^='scene-']")
      : page.getByRole("heading", { name: /^Turn \d+$/u });
    const activeTurn = surface === "legacy"
      ? page.locator("#turnPill")
      : page.getByRole("region", { name: "Story controls", exact: true }).getByText("Active turn 1", { exact: true });
    const turnTwo = surface === "legacy"
      ? page.locator("#scene-2")
      : page.getByRole("heading", { name: "Turn 2", exact: true });
    const acceptedBeforeDecision = await acceptedNarration(page, surface, 1);
    await expect(acceptedTurns).toHaveCount(1);
    await expect(activeTurn).toHaveText(surface === "legacy" ? "Turn 1" : "Active turn 1");
    await expect(turnTwo).toHaveCount(0);
    await expect(recovery).toContainText("invalid structure");
    await expect(recovery).toContainText("The response omitted canonical_fact_updates; an array is required.");
    await expect(recovery).toContainText("canonical_facts must contain text entries.");
    await expect(recovery).not.toContainText("Context evidence was omitted");
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toHaveCount(0);
    await expect(preview).toBeHidden();
    expect(await streamedNarration(page, surface)).toBe("");
    await page.reload();
    await expect(recovery).toContainText("invalid structure");
    await expect(preview).toBeHidden();
    expect(await streamedNarration(page, surface)).toBe("");
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-format-recovery/${surface}-structure-review-1440.png`, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: `test-results/review-assets/generation-format-recovery/${surface}-structure-review-390.png`, fullPage: true });
    const retry = surface === "legacy" ? page.locator("#btnRetryGenerationReview") : recovery.getByRole("button", { name: "Continue with retry", exact: true });
    await retry.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    await expect(preview).toBeHidden();
    expect(await streamedNarration(page, surface)).toBe("");
    expect(await acceptedNarration(page, surface, 1)).toBe(acceptedBeforeDecision);
    await expect(acceptedTurns).toHaveCount(1);
    await expect(activeTurn).toHaveText(surface === "legacy" ? "Turn 1" : "Active turn 1");
    await expect(turnTwo).toHaveCount(0);
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
  });

  test(`${surface} rejects malformed validation issue detail without rendering its canary`, async ({ page }) => {
    const privateCanary = "PRIVATE_MALFORMED_VALIDATION_ISSUE_CANARY";
    const api = await installReviewApi(page, false, false, false, {
      structureReview: true,
      malformedReviewDetail: {
        version: 1, reviewId, revision: 1, state: "pending", stage: "structure", candidateScope: "final",
        reasons: ["invalid_structure"], canKeep: false, canRetry: true, narration: null, choices: [],
        findings: [{ code: "invalid_structure", message: privateCanary }], retryDescription: "Retry this generation stage.",
        retryFailure: null, omittedFindingCount: 0,
        validationIssues: [{ field: privateCanary, code: "raw_provider_message", message: privateCanary }]
      }
    });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toContainText("The candidate does not meet the required story structure.");
    await expect(recovery).not.toContainText(privateCanary);
    await expect(recovery.getByRole("button", { name: "Continue with retry", exact: true })).toBeVisible();
  });

  test(`${surface} preserves interrupted candidate until explicit Keep`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, true, { interrupted: true, replaceLatest: true });
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("The provider stream was interrupted.");
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    await page.reload();
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeVisible();
    expect(api.decisions).toEqual([]);
    await captureEvidence(page, { path: `local-data/interrupted-qa/${surface}-recovery.png`, fullPage: true });
    await recovery.getByRole("button", { name: "Keep this turn", exact: true }).click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    expect(api.consoleErrors).toEqual([]);
  });

  test(`${surface} renders a saved review and posts only an explicit Keep decision`, async ({ page }) => {
    const api = await installReviewApi(page);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeVisible();
    await expect(recovery.getByRole("button", { name: "Continue with retry", exact: true })).toBeVisible();
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    const webAwesome = surface === "web-next"
      && await page.locator(".app-shell").getAttribute("data-ui-implementation") === "web-awesome";
    const continuation = surface === "legacy"
      ? page.locator("#btnTakeAction")
      : webAwesome ? page.getByRole("button", { name: "Continue Story", exact: true }) : page.locator("[data-action='continue-story']");
    const acceptedChoice = surface === "legacy"
      ? page.locator("#choiceArea .choice").first()
      : webAwesome ? page.getByRole("button", { name: "Cross the threshold", exact: true }).first() : page.locator("[data-story-choice]").first();
    await expect(continuation).toBeDisabled();
    await expect(acceptedChoice).toBeDisabled();
    const keep = recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await keep.focus();
    await expect(keep).toBeFocused();
    expect(api.decisions).toEqual([]);
    expect(api.writePaths).toEqual([]);
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-eligible-1440.png`, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-eligible-390.png`, fullPage: true });
    await keep.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await expect.poll(() => api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    expect(api.consoleErrors).toEqual([]);
  });

  test(`${surface} explains blocked candidates without a Keep control`, async ({ page }) => {
    const api = await installReviewApi(page, false);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toContainText("candidate choices do not meet the required structure");
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
    await expect(recovery.getByRole("button", { name: "Discard generation job", exact: true })).toBeVisible();
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-blocked-1440.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-blocked-390.png`, fullPage: true });
    }
    expect(api.consoleErrors).toEqual([]);
  });

  test(`${surface} rehydrates a pending review on reload without posting a decision`, async ({ page }) => {
    const api = await installReviewApi(page);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const keepTurn = recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await expect(keepTurn).toBeEnabled();
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    await page.reload();
    await expect(keepTurn).toBeVisible();
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    expect(api.decisions).toEqual([]);
    expect(api.writePaths).toEqual([]);
    expect(api.consoleErrors).toEqual([]);
  });

  test(`${surface} keeps the exact saved narration after Keep and result reload`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, true);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await recovery.getByRole("button", { name: "Keep this turn", exact: true }).click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await page.reload();
    await expect(page.locator("body")).toContainText("The lighthouse bell answered across the harbor.");
    await expect(recovery).toBeHidden();
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-accepted-1440.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-accepted-390.png`, fullPage: true });
    }
    expect(api.consoleErrors).toEqual([]);
  });

  test(`${surface} streams the saved narration through review, then reloads a lost accepted result without new generation`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { liveStream: true, failFirstResult: true });
    await installStagedReviewStream(page, api);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const preview = page.locator(surface === "legacy" ? "#streamingPreviewCard" : "[data-story-generation-preview]");
    await expect(preview).toContainText("The lighthouse bell answered across the harbor.");
    const previewNarration = await streamedNarration(page, surface);
    expect(previewNarration).toBe("The lighthouse bell answered across the harbor.");
    await page.evaluate(() => (window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance?.());
    await expect.poll(() => page.evaluate(() => (window as Window & { __generationReviewFixtureLastSnapshot?: { review?: { reviewId?: string } } }).__generationReviewFixtureLastSnapshot?.review?.reviewId)).toBe(reviewId);
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThan(0);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const keep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await expect(keep).toBeVisible();
    await keep.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await expect(keep).toBeEnabled();
    await page.evaluate(() => (window as Window & { __generationReviewFixtureCompleteAfterDecision?: () => void }).__generationReviewFixtureCompleteAfterDecision?.());
    await expect.poll(() => api.resultRequests).toBe(1);
    const reloadResult = surface === "legacy" ? page.locator("#btnRetryGeneration") : recovery.getByRole("button", { name: "Load accepted result", exact: true });
    await expect(reloadResult).toBeVisible();
    expect(api.resultRequests).toBe(1);
    await reloadResult.click();
    await expect(page.locator("body")).toContainText("The lighthouse bell answered across the harbor.");
    expect(await acceptedNarration(page, surface, 2)).toBe(previewNarration);
    await expect(recovery).toBeHidden();
    expect(api.resultRequests).toBe(2);
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    expect(await page.evaluate(() => (window as Window & { __generationReviewFixtureStreamCount?: number }).__generationReviewFixtureStreamCount)).toBe(1);
    expect(api.consoleErrors.filter((message) => !message.includes("503 (Service Unavailable)"))).toEqual([]);
  });

  test(`${surface} retains a full streamed preview when the saved review detail is delayed or unavailable`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { liveStream: true, delayReviewDetailMs: 30, failReviewDetail: true });
    await installStagedReviewStream(page, api);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const preview = page.locator(surface === "legacy" ? "#streamingPreviewCard" : "[data-story-generation-preview]");
    await expect(preview).toContainText("The lighthouse bell answered across the harbor.");
    await page.evaluate(() => (window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance?.());
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toBeVisible();
    await expect(preview).toContainText("The lighthouse bell answered across the harbor.");
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThan(0);
    await expect.poll(() => api.settledReviewDetailRequests).toBe(1);
    expect(api.decisions).toEqual([]);
    expect(api.writePaths).toEqual([]);
    expect(api.writePaths).toEqual([]);
  });

  test(`${surface} reoffers the original saved narration after an authorized retry worker failure`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { liveStream: true });
    await installStagedReviewStream(page, api);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    await expect(page.locator(surface === "legacy" ? "#streamingPreviewCard" : "[data-story-generation-preview]")).toContainText("The lighthouse bell answered across the harbor.");
    await page.evaluate(() => (window as Window & { __generationReviewFixtureAdvance?: () => void }).__generationReviewFixtureAdvance?.());
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const retry = surface === "legacy" ? page.locator("#btnRetryGenerationReview") : recovery.getByRole("button", { name: "Continue with retry", exact: true });
    await expect(retry).toBeVisible();
    await retry.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
    await expect(retry).toBeEnabled();
    await page.evaluate(() => (window as Window & { __generationReviewFixtureReofferAfterRetry?: () => void }).__generationReviewFixtureReofferAfterRetry?.());
    await expect.poll(() => page.evaluate(() => (window as Window & { __generationReviewFixtureLastSnapshot?: { review?: { reviewId?: string } } }).__generationReviewFixtureLastSnapshot?.review?.reviewId)).toBe(reofferedReviewId);
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThan(1);
    const keep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await expect(keep).toBeVisible();
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-retry-reoffered-1440.png`, fullPage: true });
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-retry-reoffered-390.png`, fullPage: true });
    await keep.click();
    await expect.poll(() => api.decisions).toEqual([
      { reviewId, revision: 1, decision: "retry" },
      { reviewId: reofferedReviewId, revision: 3, decision: "keep" }
    ]);
    await expect(keep).toBeEnabled();
    await page.evaluate(() => (window as Window & { __generationReviewFixtureCompleteReofferedDecision?: () => void }).__generationReviewFixtureCompleteReofferedDecision?.());
    await expect.poll(() => api.resultRequests).toBe(1);
    await expect(page.locator("body")).toContainText("The lighthouse bell answered across the harbor.");
    await expect(recovery).toBeHidden();
    expect(api.writePaths).toEqual([
      `POST /api/v1/generation-jobs/${jobId}/review-decision`,
      `POST /api/v1/generation-jobs/${jobId}/review-decision`
    ]);
  });

  test(`${surface} keeps the saved review visible after an explicit retry decision fails`, async ({ page }) => {
    const api = await installReviewApi(page, true, true);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const retry = recovery.getByRole("button", { name: "Continue with retry", exact: true });
    await retry.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
    await expect(recovery).toContainText("Your decision could not be saved. The turn remains unchanged.");
    await expect(retry).toBeEnabled();
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    if (evidenceEnabled) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-decision-save-failure-1440.png`, fullPage: true });
      await page.setViewportSize({ width: 390, height: 844 });
      await captureEvidence(page, { path: `test-results/review-assets/generation-rejection-review/${surface}-decision-save-failure-390.png`, fullPage: true });
    }
    expect(api.consoleErrors).toEqual(["Failed to load resource: the server responded with a status of 503 (Service Unavailable)"]);
  });

  test(`${surface} refreshes an accepted turn after a stale review decision from another tab`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { decisionConflict: true });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    if (surface === "web-next") await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
    const keep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await keep.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await expect(page.locator("body")).toContainText("The lighthouse bell answered across the harbor.");
    await expect(recovery).toBeHidden();
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
  });

  test(`${surface} resolves a stale second-tab decision from the authoritative accepted turn`, async ({ page }) => {
    const sharedState = { accepted: false };
    const other = await page.context().newPage();
    const firstApi = await installReviewApi(page, true, false, false, { sharedState, conflictWhenAccepted: true });
    const secondApi = await installReviewApi(other, true, false, false, { sharedState, conflictWhenAccepted: true });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      for (const target of [page, other]) {
        await target.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
        await target.route(`**/story/${firstApi.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      }
    }
    const url = surface === "legacy" ? `${legacyOrigin}/story/${firstApi.fixture.campaignId}` : `${webNextOrigin}/app/story/${firstApi.fixture.campaignId}`;
    await Promise.all([page.goto(url), other.goto(url)]);
    const firstRecovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const secondRecovery = other.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const firstKeep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : firstRecovery.getByRole("button", { name: "Keep this turn", exact: true });
    const secondKeep = surface === "legacy" ? other.locator("#btnKeepGenerationReview") : secondRecovery.getByRole("button", { name: "Keep this turn", exact: true });
    await firstKeep.click();
    await expect.poll(() => firstApi.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await page.reload();
    await expect(firstRecovery).toBeHidden();
    await secondKeep.click();
    await expect.poll(() => secondApi.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await expect(secondRecovery).toBeHidden();
    expect(firstApi.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    expect(secondApi.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
    await other.close();
  });

  test(`${surface} discards a pending review without changing the accepted turn`, async ({ page }) => {
    const api = await installReviewApi(page);
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    const discard = surface === "legacy" ? page.locator("#btnDiscardGenerationRecovery") : recovery.getByRole("button", { name: "Discard generation job", exact: true });
    await expect(discard).toBeVisible();
    await discard.click();
    await expect(recovery).toBeHidden();
    await expect(page.locator("body")).toContainText("The platform is quiet, with three marked paths ahead.");
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/discard`]);
    expect(api.decisions).toEqual([]);
  });

  test(`${surface} preserves the old accepted turn during a replace-latest review until Keep commits`, async ({ page }) => {
    const api = await installReviewApi(page, true, false, true, { replaceLatest: true, technicalDiagnostic: {
      version: 1, category: "output_limit", phase: "continuity_review_fallback", attemptCount: 2, maxAttempts: 2, state: "incomplete"
    } });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route("**/vendor/photoswipe/photoswipe.css", route => route.fulfill({ contentType: "text/css", body: "" }));
      await page.route(`**/story/${api.fixture.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.fixture.campaignId}` : `${webNextOrigin}/app/story/${api.fixture.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(page.locator("body")).toContainText("The platform is quiet, with three marked paths ahead.");
    await expect(recovery).toContainText("Continuity review reached its output limit. Your story is saved.");
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    const keep = surface === "legacy" ? page.locator("#btnKeepGenerationReview") : recovery.getByRole("button", { name: "Keep this turn", exact: true });
    await keep.click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "keep" }]);
    await page.reload();
    await expect(recovery).toBeHidden();
    await expect(page.locator("body")).toContainText("The lighthouse bell answered across the harbor.");
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
  });
}

for (const surface of ["legacy", "web-next"] as const) {
  for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
  test(`${surface} ${viewport.width}x${viewport.height} repairs malformed fact formatting from a freshly fetched review without replacing narration`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, true, { formatRepair: true, decisionDelayMs: 400 });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    const repair = recovery.getByRole("button", { name: "Repair fact formatting", exact: true });
    const retry = recovery.getByRole("button", { name: "Continue with retry", exact: true });
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
    await expect(recovery).toContainText("Repair fact formatting and keep the narration unchanged.");
    await expect(recovery).toContainText("Retry replaces this candidate with a new generation.");
    await captureRepairScenario(page, surface, "repair-success", viewport.width);
    await repair.click();
    await expect(repair).toBeDisabled();
    await expect(retry).toBeDisabled();
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThanOrEqual(2);
    await expect.poll(() => api.decisions).toEqual([{
      reviewId, revision: 1, decision: "repair_format", repairPlanHash: "a".repeat(64)
    }]);
    await expect.poll(() => api.settledReviewDecisionRequests).toBe(1);
    await page.reload();
    await expect(recovery).toBeHidden();
    expect(await acceptedNarration(page, surface, 2)).toBe("The lighthouse bell answered across the harbor.");
    expect(api.writePaths).toEqual([`POST /api/v1/generation-jobs/${jobId}/review-decision`]);
  });

  test(`${surface} ${viewport.width}x${viewport.height} refreshes a stale repair revision without resubmitting it`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { formatRepair: true, decisionConflict: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    await recoveryFor(page, surface).getByRole("button", { name: "Repair fact formatting", exact: true }).click();
    await expect.poll(() => api.decisions).toHaveLength(1);
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThanOrEqual(2);
    await expect.poll(() => api.settledReviewDecisionRequests).toBe(1);
    await captureRepairScenario(page, surface, "stale-revision", viewport.width);
    expect(api.decisions).toEqual([{ reviewId, revision: 1, decision: "repair_format", repairPlanHash: "a".repeat(64) }]);
  });

  test(`${surface} ${viewport.width}x${viewport.height} reconciles a lost repair decision response on reload without a second post`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { formatRepair: true, decisionNetworkLost: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    await recoveryFor(page, surface).getByRole("button", { name: "Repair fact formatting", exact: true }).click();
    await expect.poll(() => api.decisions).toHaveLength(1);
    await expect.poll(() => api.settledReviewDecisionRequests).toBe(1);
    await page.reload();
    await expect(recoveryFor(page, surface)).toBeHidden();
    await captureRepairScenario(page, surface, "network-reload", viewport.width);
    expect(api.decisions).toHaveLength(1);
  });

  test(`${surface} ${viewport.width}x${viewport.height} makes a future review version inert`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { futureReview: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("needs a newer client");
    await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeHidden();
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
    await expect(recovery.getByRole("button", { name: "Continue with retry", exact: true })).toBeHidden();
    await expect(surface === "legacy" ? page.locator("#btnRetryGeneration") : recovery.getByRole("button", { name: "Retry generation", exact: true })).toBeHidden();
    await captureRepairScenario(page, surface, "future-version", viewport.width);
    expect(api.decisions).toEqual([]);
    expect(api.writePaths).toEqual([]);
  });

  test(`${surface} ${viewport.width}x${viewport.height} hides repair and Keep for an ineligible format review`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { ineligibleFormatRepair: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeHidden();
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
    await captureRepairScenario(page, surface, "ineligible", viewport.width);
    expect(api.decisions).toEqual([]);
  });

  test(`${surface} ${viewport.width}x${viewport.height} keeps full Retry as a distinct replacement decision`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { formatRepair: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("Retry replaces this candidate with a new generation.");
    await recovery.getByRole("button", { name: "Continue with retry", exact: true }).click();
    await expect.poll(() => api.decisions).toEqual([{ reviewId, revision: 1, decision: "retry" }]);
    await captureRepairScenario(page, surface, "full-retry", viewport.width);
  });

  test(`${surface} ${viewport.width}x${viewport.height} preserves narration through a repair before the ordinary continuity follow-up`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, false, false, false, { formatRepair: true, afterRepairContinuity: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    await recoveryFor(page, surface).getByRole("button", { name: "Repair fact formatting", exact: true }).click();
    await expect.poll(() => api.decisions).toHaveLength(1);
    await expect.poll(() => api.settledReviewDecisionRequests).toBe(1);
    await page.reload();
    const recovery = recoveryFor(page, surface);
    await expect(recovery).toContainText("candidate may conflict with established story continuity");
    await expect(recovery).toContainText("The lighthouse bell answered across the harbor.");
    await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeHidden();
    await captureRepairScenario(page, surface, "continuity-rejection", viewport.width);
  });

  test(`${surface} ${viewport.width}x${viewport.height} never turns a revoked Keep capability into a replacement Retry`, phoneNightly(viewport.width), async ({ page }) => {
    const api = await installReviewApi(page, true, false, false, { revokeKeepInCurrentDetail: true });
    await page.setViewportSize(viewport);
    await openReview(page, surface, api.fixture.campaignId);
    const recovery = recoveryFor(page, surface);
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeVisible();
    await recovery.getByRole("button", { name: "Keep this turn", exact: true }).click();
    await expect.poll(() => api.reviewDetailRequests).toBeGreaterThanOrEqual(2);
    await expect(recovery).toContainText("no longer offers that decision");
    expect(api.decisions).toEqual([]);
    expect(api.writePaths).toEqual([]);
  });
  }
}
