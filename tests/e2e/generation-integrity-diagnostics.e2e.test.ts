import { expect, test, type Page } from "@playwright/test";
import { mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { captureEvidence, evidenceEnabled } from "./helpers/evidence.js";
import { startingCharacterCast } from "./helpers/starting-character-cast.js";
import { webNextStory } from "./helpers/web-next-story.js";

const PRIVATE_CANARY = "PRIVATE_PROMPT_AND_PROVIDER_ERROR_CANARY";
const generationId = "55555555-5555-4555-8555-555555555555";
const legacyOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_LEGACY_PORT ?? "43173"}`;
const webNextOrigin = `http://127.0.0.1:${process.env.PLAYWRIGHT_WEB_NEXT_PORT ?? "43174"}`;

/** The two interfaces name the same two decisions differently. */
const discardLabel = (surface: "legacy" | "web-next") => surface === "legacy" ? "Discard generation job" : "Discard this attempt";
const retryLabel = /^(?:Retry generation|Try again)/;

function recoveryFixture() {
  const payloads = quietLeafApiPayloads();
  return {
    ...payloads,
    syncStatus: {
      ...payloads.syncStatus,
      pendingGeneration: null,
      generationRecovery: {
        id: generationId,
        status: "recoverable",
        operationKind: "append",
        replacementTurnId: null,
        expectedTurnNumber: 2,
        attempts: 2,
        errorCode: "generation_failed",
        errorMessage: "Generation could not be completed.",
        diagnostic: {
          code: "context_evidence_omitted",
          operation: "story_generation",
          action: "adjust_context",
          protocolIdentity: "story-v14-continuity-context|story-output-v2|current-continuity-v3",
          queryVariantCount: 4,
          reasonCodes: ["recent_gap", "context_limit"],
          policyIdentity: "story-memory-v1",
          counts: { recentTurnsTarget: 3, recentTurnsIncluded: 1, optionalEvidenceOmitted: 2, worldReferencesIncluded: 4, worldReferencesOmitted: 1, excerptsComplete: 2, excerptsPartial: 1, sourceValidationFailures: 1 },
          protectedComponents: { world_canon: 12, current_state: 4, direction: 3 },
          review: { status: "uncertain", automaticRepair: "not_consumed" }
        },
        resultTurnId: null,
        responseFormat: {
          version: 1,
          savedPolicy: "required",
          effectiveMode: "unavailable",
          schemaVersion: null,
          schemaHash: null,
          operation: "story",
          streaming: true,
          requestedModel: "fixture-story-model",
          returnedModel: null,
          returnedRoute: null,
          preflight: "unknown",
          preflightDiagnostic: null,
          diagnosticCode: null
        },
        privatePromptAndProviderError: `${PRIVATE_CANARY} PRIVATE_TRACKER_CANARY`
      }
    }
  };
}

async function installRecoveryApi(page: Page, options: { failureDiagnostic?: { code: string; message: string; providerFailure?: Record<string, unknown> }; liveFailure?: boolean; operation?: "append" | "replace_latest"; incompatible?: boolean; legacyDiagnostic?: boolean; diagnostic?: unknown; responseFormat?: Record<string, unknown>; review?: Record<string, unknown>; streamLoss?: boolean; profileConflict?: boolean } = {}) {
  const payloads = recoveryFixture();
  const requests: string[] = [];
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const recovery = payloads.syncStatus.generationRecovery as any;
  recovery.operationKind = options.operation ?? "append";
  recovery.replacementTurnId = options.operation === "replace_latest" ? payloads.turns.turns[0]!.id : null;
  if (options.failureDiagnostic) { recovery.status = "failed"; recovery.failureDiagnostic = options.failureDiagnostic; }
  if (options.incompatible) recovery.diagnostic = { code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue" };
  if (options.legacyDiagnostic) delete recovery.diagnostic;
  if (options.diagnostic) recovery.diagnostic = options.diagnostic;
  if (options.responseFormat) Object.assign(recovery.responseFormat, options.responseFormat);
  if (options.review) recovery.review = options.review;
  const snapshot = { ...recovery, campaignId: payloads.campaignId, action: "Preserve the unsent scene.", requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit", partialNarration: "" };
  // Web-next reads Cast editing from the cast list: off, its Characters button opens the Starting Character's own page.
  const cast = startingCharacterCast({ name: "Mira Vale", profile: { story: { role: "Harbor scout", keyRelationships: "Trusts the lighthouse keeper." } }, revision: 4, selectedCharacterId: "mira-vale", inheritedFromSnapshot: true });
  let discarded = false;
  let profileSaveAttempts = 0;
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    requests.push(`${request.method()} ${path}`);
    const respond = (body: unknown, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "GET" && path === "/api/v1/session") return respond(payloads.session);
    if (request.method() === "GET" && path === "/api/v1/campaigns") return respond(payloads.campaigns);
    if (request.method() === "GET" && path === "/api/v1/worlds") return respond(payloads.worlds);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${payloads.campaignId}/sync-status`) return respond({ ...payloads.syncStatus,
      pendingGeneration: options.liveFailure && !requests.some(value => value.endsWith(`/${generationId}/stream`)) ? {
        id: generationId, status: "generating", action: snapshot.action, expectedTurnNumber: recovery.expectedTurnNumber,
        createdAt: "2026-10-03T14:14:35.000Z", updatedAt: "2026-10-03T14:14:35.000Z", operationKind: recovery.operationKind, replacementTurnId: recovery.replacementTurnId
      } : null,
      generationRecovery: discarded || (options.liveFailure && !requests.some(value => value.endsWith(`/${generationId}/stream`))) ? null : { ...recovery, attempts: snapshot.attempts } });
    if (request.method() === "GET" && path === `/api/v1/campaigns/${payloads.campaignId}/turns`) return respond(payloads.turns);
    if (path === `/api/v1/campaigns/${payloads.campaignId}/state`) {
      if (request.method() === "PATCH") {
        const body = request.postDataJSON(); writes.push({ path, body });
        if (!discarded || body.expectedRevision !== payloads.runtimeState.revision) return respond({ error: "Current state is locked or changed.", code: "invalid_transition" }, 409);
        Object.assign(payloads.runtimeState, body, { revision: payloads.runtimeState.revision + 1 });
      }
      return respond(payloads.runtimeState);
    }
    const castPath = `/api/v1/campaigns/${payloads.campaignId}/cast`;
    if (path.startsWith(castPath)) {
      const body = request.method() === "GET" ? undefined : request.postDataJSON() as Record<string, unknown>;
      if (body && path.endsWith("/starting-profile")) {
        writes.push({ path, body });
        profileSaveAttempts += 1;
        if (!discarded) return respond({ error: "Conflict", message: "Generation is active.", code: "cast_generation_active", details: { code: "cast_generation_active" }, correlationId: "fixture-lock" }, 409);
        if (options.profileConflict && profileSaveAttempts === 1) cast.changeElsewhere({});
      }
      const answer = cast.answer(request.method(), path.slice(castPath.length), body);
      if (answer) return respond(answer.json, answer.status);
    }
    if (request.method() === "POST" && path === `/api/v1/campaigns/${payloads.campaignId}/generations`) {
      writes.push({ path, body: request.postDataJSON() });
      return respond({ id: "77777777-7777-4777-8777-777777777777", status: "queued", duplicate: false, operationKind: "append", replacementTurnId: null }, 202);
    }
    if (path.includes("77777777-7777-4777-8777-777777777777")) return respond({ ...snapshot, id: "77777777-7777-4777-8777-777777777777", status: "recoverable" });
    if (request.method() === "GET" && path === `/api/v1/campaigns/${payloads.campaignId}/state/inspection`) return respond(payloads.runtimeState);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${payloads.campaignId}/illustration-config`) return respond(payloads.illustrationConfig);
    if (request.method() === "GET" && path === `/api/v1/campaigns/${payloads.campaignId}/illustration-segments`) return respond(payloads.illustrationSegments);
    if (request.method() === "GET" && path === `/api/v1/generation-jobs/${generationId}`) return respond(snapshot);
    if (path === `/api/v1/generation-jobs/${generationId}/stream` && options.streamLoss) return route.abort("failed");
    if (path === `/api/v1/generation-jobs/${generationId}/stream`) return route.fulfill({ status: 200, contentType: "text/event-stream", body: `data: ${JSON.stringify(snapshot)}\n\n` });
    if (request.method() === "POST" && path === `/api/v1/generation-jobs/${generationId}/retry`) {
      if (options.incompatible) return respond({ error: "conflict", reason: "retry_protocol_incompatible" }, 409);
      snapshot.attempts += 1;
      return respond({ id: generationId, operationKind: recovery.operationKind, replacementTurnId: recovery.replacementTurnId, status: recovery.operationKind === "append" ? "queued" : "replacement_queued" }, 202);
    }
    if (request.method() === "POST" && path === `/api/v1/generation-jobs/${generationId}/discard`) {
      discarded = true;
      return respond({ id: generationId, status: "discarded", operationKind: recovery.operationKind, replacementTurnId: recovery.replacementTurnId });
    }
    return respond({ error: `Unexpected fixture request: ${request.method()} ${path}` }, 404);
  });
  return { ...payloads, requests, writes };
}

test("Manifest gateway concurrency guidance survives reloading a failed Story", async ({ page }) => {
  const payloads = await installRecoveryApi(page, { liveFailure: true, legacyDiagnostic: true,
    responseFormat: { savedPolicy: "legacy", effectiveMode: "legacy", preflight: "selected", requestedModel: "auto" },
    failureDiagnostic: {
      code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying.",
      providerFailure: { version: 1, source: "http_error", httpStatus: 429, upstreamStatus: null, reason: "rate_limit",
        manifestCode: "M203", limitSource: "unknown", retryAfterMs: null, retryAt: null }
    }
  });
  await page.setViewportSize({ width: 1440, height: 1200 });
  await page.goto(`${webNextOrigin}/app/story/${payloads.campaignId}`);
  const recovery = page.locator("[data-story-recovery]");
  await expect(recovery).toContainText("Manifest M203. Too many requests are in progress.");
  await page.reload();
  await expect(recovery).toContainText("Manifest M203. Too many requests are in progress.");
  await expect(recovery).not.toContainText("did not identify");
  await expect(page.locator("body")).not.toContainText(PRIVATE_CANARY);
  expect(payloads.requests.filter(value => value.startsWith("POST "))).toEqual([]);
  await captureEvidence(page, { path: "test-results/manifest-errors/story.png", fullPage: true, animations: "disabled" });
});

for (const [source, message, retryAt, timing] of [
  ["upstream_provider", "An upstream provider reported a rate limit.", "2099-10-03T14:14:37.000Z", "Provider suggested retry time:"],
  ["unknown", "The provider did not identify which limit was reached.", "2020-10-03T14:14:37.000Z", "The suggested wait has elapsed; you can retry."]
] as const) test(`provider failure web-next Story ${source} live and reload permits explicit retry`, async ({ page }) => {
  const payloads = await installRecoveryApi(page, { liveFailure: true, failureDiagnostic: {
    code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying.",
    providerFailure: { version: 1, source: "http_error", httpStatus: 429, upstreamStatus: null, reason: "rate_limit",
      limitSource: source, retryAfterMs: 2000, retryAt }
  } });
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", event => { if (event.type() === "error") errors.push(event.text()); });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${webNextOrigin}/app/story/${payloads.campaignId}`);
  const recovery = page.locator("[data-story-recovery]");
  await expect(recovery.locator(".story-failure-cause")).toHaveText("The text provider has received too many requests.");
  await expect(recovery).toContainText(message);
  await expect(recovery).toContainText(timing);
  expect(payloads.requests.filter(value => value.startsWith("POST "))).toEqual([]);
  await expect(page.locator("body")).not.toContainText(PRIVATE_CANARY);
  await mkdir("test-results/review-assets/provider-failure-diagnostics", { recursive: true });
  await captureEvidence(page, { path: `test-results/review-assets/provider-failure-diagnostics/${source}-live-desktop.png`, fullPage: true });
  if (evidenceEnabled) {
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: `test-results/review-assets/provider-failure-diagnostics/${source}-live-mobile.png`, fullPage: true });
  }
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.reload();
  await expect(recovery.locator(".story-failure-cause")).toHaveText("The text provider has received too many requests.");
  await expect(recovery).toContainText(message);
  await expect(recovery).toContainText(timing);
  await captureEvidence(page, { path: `test-results/review-assets/provider-failure-diagnostics/${source}-reload-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(recovery.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  await captureEvidence(page, { path: `test-results/review-assets/provider-failure-diagnostics/${source}-reload-mobile.png`, fullPage: true });
  await recovery.getByRole("button", { name: "Try again", exact: true }).click();
  await expect.poll(() => payloads.requests.some(request => request === `POST /api/v1/generation-jobs/${generationId}/retry`)).toBe(true);
  expect(payloads.requests.filter(request => request === `POST /api/v1/generation-jobs/${generationId}/retry`)).toHaveLength(1);
  expect(errors).toEqual([]);
});

test("shows the model, provider and first fallback for Manifest in Story recovery", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1440 });
  const fixture = await installRecoveryApi(page, {
    legacyDiagnostic: true,
    responseFormat: {
      savedPolicy: "legacy", effectiveMode: "legacy", requestedModel: "auto", preflight: "unknown",
      returnedModel: "vendor/served", returnedRoute: "gateway-provider", usageReported: false,
      manifestRouting: { model: "vendor/served", provider: "gateway-provider", tier: "standard", fallbackFrom: "vendor/primary", fallbackIndex: 0 }
    }
  });
  await page.goto(`${webNextOrigin}/app/story/${fixture.campaignId}`);
  const recovery = page.locator("[data-story-recovery]");
  await expect(recovery).toContainText("Actual served model: vendor/served.");
  await expect(recovery).toContainText("Actual provider route: gateway-provider.");
  await expect(recovery).toContainText("Manifest tier: standard.");
  await expect(recovery).toContainText("Token usage was not reported.");
  await expect(recovery).toContainText("Fallback 1 from vendor/primary.");
  await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
  await captureEvidence(page, {
    path: "test-results/manifest-response-integrity/routing.png", fullPage: true, animations: "disabled"
  });
});

test("web-next Story renders only safe recovery guidance and recovery actions", async ({ page }) => {
  const payloads = await installRecoveryApi(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.goto(`${webNextOrigin}/app/story/${payloads.campaignId}`);

  await expect(page).toHaveURL(`${webNextOrigin}/app/story/${payloads.campaignId}`);
  await expect(page).toHaveTitle(/Infinite Quest/u);
  await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);

  const recovery = page.locator("[data-story-recovery]");
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText("This turn was not finished");
  // What was only left out did not stop the turn, so the panel does not name it as the cause.
  await expect(recovery.locator(".story-failure-cause")).toHaveText("The turn stopped before it was finished. The reason is not known.");
  await expect(recovery.getByText("Some optional story evidence was omitted")).toBeHidden();
  await recovery.getByText("Technical details", { exact: true }).click();
  await expect(recovery.getByText("Some optional story evidence was omitted")).toBeVisible();
  await expect(recovery).toContainText("Some optional story evidence was omitted to fit the current context.");
  await expect(recovery).toContainText("Recent turns: 1 of 3 included.");
  await expect(recovery).toContainText("World references: 4 included, 1 omitted.");
  await expect(recovery).toContainText("Historical excerpts: 2 complete, 1 limited.");
  await expect(recovery).toContainText("Protected context estimates: world canon 12, current state 4, direction 3.");
  await expect(recovery).toContainText("Continuity review is uncertain; it was not a full-history pass.");
  await expect(recovery).toContainText("Saved response format: Required");
  await expect(recovery).toContainText("Effective mode: Unavailable for the saved story operation.");
  await expect(recovery).toContainText("Historical jobs keep their saved response-format selection.");
  await expect(recovery.getByRole("button", { name: "Try again", exact: true })).toBeVisible();
  await expect(recovery.getByRole("button", { name: "Discard this attempt", exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(PRIVATE_CANARY);
  await captureEvidence(page, { path: "test-results/review-assets/structured-output/story-web-next-response-format-desktop.png", fullPage: true });

  if (evidenceEnabled) {
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: "test-results/review-assets/structured-output/story-web-next-response-format-mobile.png", fullPage: true });
  }
  expect(errors).toEqual([]);
});

test("legacy Story renders safe recovery guidance without private diagnostic data", async ({ page }) => {
  const payloads = await installRecoveryApi(page);
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1000 });
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${legacyOrigin}/story/${payloads.campaignId}`);

  await expect(page).toHaveURL(`${legacyOrigin}/story/${payloads.campaignId}`);
  await expect(page).toHaveTitle(/Infinite Quest/u);
  await expect(page.locator("vite-error-overlay")).toHaveCount(0);

  const recovery = page.locator("#generationRecoveryPanel");
  await expect(recovery).toBeVisible();
  await expect(recovery).toContainText("Review the campaign context settings, then retry the generation.");
  await expect(recovery).toContainText("Recent turns: 1 of 3 included.");
  await expect(recovery).toContainText("World references: 4 included, 1 omitted.");
  await expect(recovery).toContainText("Protected context estimates: world canon 12, current state 4, direction 3.");
  await expect(recovery).toContainText("Continuity review is uncertain; it was not a full-history pass.");
  await expect(recovery).toContainText("Saved response format: Required");
  await expect(recovery).toContainText("Effective mode: Unavailable for the saved story operation.");
  await expect(recovery).toContainText("Historical jobs keep their saved response-format selection.");
  await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
  await expect(recovery.getByRole("button", { name: "Resume monitoring", exact: true })).toBeVisible();
  await expect(recovery.getByRole("button", { name: "Retry generation job", exact: true })).toBeVisible();
  await expect(recovery.getByRole("button", { name: "Discard generation job", exact: true })).toBeVisible();
  await expect(page.locator("body")).not.toContainText(PRIVATE_CANARY);
  await captureEvidence(page, { path: "test-results/review-assets/structured-output/story-legacy-response-format-desktop.png", fullPage: true });

  if (evidenceEnabled) {
    await page.setViewportSize({ width: 390, height: 844 });
    await captureEvidence(page, { path: "test-results/review-assets/structured-output/story-legacy-response-format-mobile.png", fullPage: true });
  }
  expect(errors).toEqual([]);
});

for (const scope of ["application", "campaign"] as const) test(`Prompt Library saves ${scope} prompt overrides implicitly`, async ({ page }) => {
  const campaign = quietLeafApiPayloads();
  const enrolledProtocol = "story-v14-continuity-context|story-output-v2|current-continuity-v3";
  let savedOverride: Record<string, unknown> | null = null;
  const template = {
    ...PROMPT_TEMPLATE_CATALOG.story_system,
    title: "Story system",
    effectiveSource: "shipped",
    effectiveContent: "Keep the established creative voice.",
    compatibility: {
      acknowledged: false,
      requiredShapeVersion: "story-output-v2",
      protocolIdentity: "story-protocol-fixture",
      requiredShapePreview: "{ narration, choices, currentContinuity }"
    }
  };
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const respond = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (request.method() === "GET" && path === "/api/v1/session") return respond({ user: { id: "66666666-6666-4666-8666-666666666666", displayName: "Fixture", settings: {} }, authentication: "deferred" });
    if (request.method() === "GET" && path === "/api/v1/providers") return respond({ providers: [] });
    if (request.method() === "GET" && path === "/api/v1/worlds") return respond({ worlds: [] });
    if (request.method() === "GET" && path === "/api/v1/campaigns") return respond(campaign.campaigns);
    if (request.method() === "GET" && path === "/api/v1/prompt-library") return respond({ templates: [{ ...template, compatibility: { ...template.compatibility, protocolIdentity: new URL(request.url()).searchParams.has("campaignId") ? enrolledProtocol : template.compatibility.protocolIdentity } }] });
    if (request.method() === "PUT" && path === "/api/v1/prompt-library/overrides") {
      savedOverride = JSON.parse(request.postData() ?? "{}") as Record<string, unknown>;
      return respond({ library: { templates: [{ ...template, effectiveSource: "application" }] } });
    }
    return respond({});
  });

  await page.goto(scope === "campaign" ? `${webNextOrigin}/app/campaigns/${campaign.campaignId}/prompts` : `${legacyOrigin}/nexus/index.html#prompt-library`);
  await expect(page.getByRole("heading", { name: "Story system", exact: true })).toBeVisible();
  await page.locator(".prompt-editor-form summary").click();
  await expect(page.locator(".prompt-editor-form details pre")).toHaveText("{ narration, choices, currentContinuity }");
  await expect(page.getByText("This text was saved for earlier rules. Save it again before a turn can use it.")).toBeVisible();
  await page.getByRole("textbox", { name: "Instructions" }).fill("Keep the established creative voice. Edited.");
  await page.getByRole("button", { name: "Save prompt", exact: true }).click();
  await expect.poll(() => savedOverride).not.toBeNull();
  await captureEvidence(page, { path: join(tmpdir(), `prompt-library-default-${scope}.png`), fullPage: true });
  expect(savedOverride).toMatchObject({
    key: "story_system",
    scope,
    ...(scope === "campaign" ? { campaignId: campaign.campaignId } : {})
  });
  expect(savedOverride).toHaveProperty("content", "Keep the established creative voice. Edited.");
  expect(savedOverride).not.toHaveProperty("compatibilityAcknowledgement");
});

test("Prompt Library previews current cast settings and unresolved direct-model encoding", async ({ page }) => {
  const campaign = quietLeafApiPayloads();
  const ownerUserId = "66666666-6666-4666-8666-666666666666";
  // Playwright's loader cannot resolve workspace TypeScript exports; tsx can.
  const { tsImport } = await import("tsx/esm/api");
  const { createPromptRepository } = await tsImport("../../packages/database/src/prompt-repository.ts", import.meta.url) as typeof import("../../packages/database/src/prompt-repository.js");
  const prompts = createPromptRepository({
    query: async (sql: string) => {
      if (sql.includes("FROM campaigns")) return { rows: [{ turn_control_style: "flexible_action", text_provider_profile_id: null }] };
      if (sql.includes("FROM campaign_story_memory_enrollments")) return { rows: [{ exists: 1 }] };
      if (sql.includes("FROM generation_jobs")) return { rows: [{ contextOptions: { storyMemoryPolicy: { promptProtocol: "story-v16-fact-wire-distinction" } } }] };
      if (sql.includes("FROM provider_profiles")) return { rows: [{ text_selection: { kind: "model", modelId: "fixture-model" } }] };
      return { rows: [] };
    }
  } as never, { castContextEnabled: true });
  await page.route("**/api/v1/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    const respond = (body: unknown) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.pathname === "/api/v1/session") return respond({ user: { id: ownerUserId, displayName: "Fixture", settings: {} }, authentication: "deferred" });
    if (url.pathname === "/api/v1/providers") return respond({ providers: [] });
    if (url.pathname === "/api/v1/worlds") return respond({ worlds: [] });
    if (url.pathname === "/api/v1/campaigns") return respond(campaign.campaigns);
    if (url.pathname === "/api/v1/prompt-library") return respond(await prompts.listPromptLibrary(url.searchParams.has("campaignId")
      ? { ownerUserId, scope: "campaign", campaignId: campaign.campaignId }
      : { ownerUserId, scope: "application" }));
    if (url.pathname === "/api/v1/prompt-library/preview") {
      const body = request.postDataJSON();
      return respond(await prompts.previewPrompt({ ...body, ownerUserId }));
    }
    return respond({});
  });

  await page.goto(`${webNextOrigin}/app/campaigns/${campaign.campaignId}/prompts`);
  await page.getByRole("button", { name: "Preview sample request", exact: true }).click();
  const preview = page.getByRole("region", { name: "Sample request" });
  await expect(preview).toContainText("System prompt preview (output encoding pending)");
  await expect(preview).toContainText("Campaign cast authority:");
  await expect(preview).toContainText("Protocol story-v18-fiction-cast from the current runtime settings.");
  await expect(preview).toContainText("This preview omits that contract");
  await expect(preview).not.toContainText("this campaign's direct model uses the story-native-v2 wire");
  await preview.evaluate((element) => { element.scrollTop = element.scrollHeight; });
  await preview.scrollIntoViewIfNeeded();
  await mkdir("test-results/review-assets/prompt-system-review", { recursive: true });
  await captureEvidence(page, { path: "test-results/review-assets/prompt-system-review/preview.png", fullPage: true });
});

for (const surface of ["legacy", "web-next"] as const) {
  for (const operation of ["append", "replace_latest"] as const) {
    test(`${surface} ${operation} recovery retries and discards without losing the local draft`, async ({ page }) => {
      const payloads = await installRecoveryApi(page, { operation });
      if (surface === "legacy") {
        const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
        await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      }
      await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
      const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
      await expect(recovery).toBeVisible();
      const draft = page.locator(surface === "legacy" ? "#freeAction" : webNextStory.draft);
      await draft.fill("Keep this unsent scene while I repair the profile.");
      await expect(draft).toHaveValue("Keep this unsent scene while I repair the profile.");
      const retry = recovery.getByRole("button", { name: surface === "legacy" ? "Retry generation job" : "Try again", exact: true });
      await expect(retry).toBeEnabled();
      await retry.click();
      await expect.poll(() => payloads.requests.filter((request) => request.endsWith(`/${generationId}/retry`)).length).toBe(1);
      await expect(recovery).toBeVisible();
      await expect(draft).toHaveValue("Keep this unsent scene while I repair the profile.");
      await recovery.getByRole("button", { name: discardLabel(surface), exact: true }).click();
      await expect.poll(() => payloads.requests.filter((request) => request.endsWith(`/${generationId}/discard`)).length).toBe(1);
      await expect(draft).toHaveValue("Keep this unsent scene while I repair the profile.");
      await expect(recovery).toBeHidden();
      await page.reload();
      await expect(recovery).toBeHidden();
    });
  }
  test(`${surface} saved provider identity mismatch requires a new submission after reload`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1200 });
    const payloads = await installRecoveryApi(page, {
      legacyDiagnostic: true, responseFormat: { savedPolicy: "auto", preflight: "identity_mismatch", effectiveMode: "unknown" }
    });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toContainText("saved provider identity no longer matches this job");
    await expect(recovery.getByRole("button", { name: retryLabel })).toBeHidden();
    await page.reload();
    await expect(recovery).toContainText(surface === "legacy" ? "Discard this generation and submit the turn again." : "Discard this attempt, then start the turn again.");
    await expect(recovery).not.toContainText("Try again when the text provider is ready.");
    await expect(recovery.getByRole("button", { name: retryLabel })).toBeHidden();
    await expect(recovery.getByRole("button", { name: "Resume monitoring" })).toBeHidden();
    await recovery.getByRole("button", { name: discardLabel(surface), exact: true }).scrollIntoViewIfNeeded();
    await captureEvidence(page, { path: `test-results/review-assets/structured-output/identity-mismatch-${surface}.png` });
    expect(payloads.requests.filter(request => request.startsWith("POST "))).toEqual([]);
    await recovery.getByRole("button", { name: discardLabel(surface), exact: true }).click();
    await expect(recovery).toBeHidden();
    expect(payloads.requests.filter(request => request.startsWith("POST "))).toEqual([`POST /api/v1/generation-jobs/${generationId}/discard`]);
  });
  test(`${surface} incompatible saved protocol exposes discard and never retry`, async ({ page }) => {
    const payloads = await installRecoveryApi(page, { incompatible: true });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toContainText(surface === "legacy" ? "Discard this generation and submit the turn again." : "Discard this attempt, then start the turn again.");
    await expect(recovery.getByRole("button", { name: retryLabel })).toBeHidden();
    await recovery.getByRole("button", { name: discardLabel(surface), exact: true }).click();
    await expect.poll(() => payloads.requests.some((request) => request.endsWith(`/${generationId}/discard`))).toBe(true);
    expect(payloads.requests.some((request) => request.endsWith(`/${generationId}/retry`))).toBe(false);
  });
}

for (const surface of ["legacy", "web-next"] as const) {
  test(`${surface} retains the server-authorized format repair offer with saved response metadata after reload`, async ({ page }) => {
    const payloads = await installRecoveryApi(page, {
      review: {
        version: 2,
        reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
        revision: 1,
        state: "pending",
        stage: "structure",
        candidateScope: "final",
        reasons: ["invalid_structure"],
        canKeep: false,
        canRetry: true,
        canRepairFormat: true,
        formatRepair: {
          planHash: "a".repeat(64),
          changedFactCount: 1,
          description: "Repair fact formatting and keep the narration unchanged."
        }
      }
    });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toContainText("Saved response format: Required");
    await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeVisible();
    await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
    await page.reload();
    await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeVisible();
  });
}

for (const surface of ["legacy", "web-next"] as const) {
  for (const [label, responseFormat, message] of [
    ["preflight", { preflight: "unavailable", diagnosticCode: null }, "saved response-format preflight is unavailable"],
    ["unsupported-adapter", { preflight: "unavailable", preflightDiagnostic: "unsupported_adapter", diagnosticCode: null }, "saved provider adapter does not support response formats"],
    ["schema", { preflight: "selected", diagnosticCode: "provider_schema_invalid" }, "saved response schema was rejected as invalid"],
    ["refusal", { preflight: "selected", diagnosticCode: "provider_refusal" }, "provider refused the request under the saved response format"]
  ] as const) {
    test(`${surface} safely presents saved response-format ${label} guidance after reload`, async ({ page }) => {
      const payloads = await installRecoveryApi(page, { responseFormat });
      if (surface === "legacy") {
        const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
        await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      }
      await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
      const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
      await expect(recovery).toContainText(message);
      await expect(recovery.getByRole("button", { name: "Keep this turn", exact: true })).toBeHidden();
      await expect(recovery.getByRole("button", { name: "Repair fact formatting", exact: true })).toBeHidden();
      await page.reload();
      await expect(recovery).toContainText(message);
    });
  }
}

for (const surface of ["legacy", "web-next"] as const) {
  for (const status of ["off", "observed", "passed", "conflict", "uncertain", "unavailable", "old", "unknown", "profile_changed", "tracker_identity"] as const) {
    test(`${surface} recovery safely presents ${status} and preserves discard`, async ({ page }) => {
      const messages = { off: "Continuity review was off.", observed: "Continuity review was observed; it did not block this generation.", passed: "Continuity review passed for the supplied scope only.", conflict: "Continuity review found a conflict in the supplied scope.", uncertain: "Continuity review is uncertain; it was not a full-history pass.", unavailable: "Continuity review was unavailable; no pass was recorded." };
      const diagnostic = status === "unknown" ? { code: "future_unknown_code", action: "retry", private: PRIVATE_CANARY }
        : status === "tracker_identity" ? { code: "tracker_update_identity_invalid", operation: "story_generation", action: "repair_authority" }
        : status === "profile_changed" ? { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" }
        : status === "old" ? undefined : { code: "context_evidence_omitted", operation: "story_generation", action: "adjust_context", review: { status, automaticRepair: status === "conflict" ? "consumed" : "not_consumed" } };
      const payloads = await installRecoveryApi(page, { legacyDiagnostic: status === "old", diagnostic });
      const errors: string[] = []; page.on("pageerror", (error) => errors.push(error.message));
      if (surface === "legacy") {
        const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
        await page.route(`**/story/${payloads.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
      }
      await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${payloads.campaignId}` : `${webNextOrigin}/app/story/${payloads.campaignId}`);
      const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
      await expect(recovery).toBeVisible();
      if (status in messages) await expect(recovery).toContainText(messages[status as keyof typeof messages]);
      if (status === "conflict") await expect(recovery).toContainText("The one automatic repair attempt was already used.");
      if (status === "profile_changed" || status === "tracker_identity") {
        await expect(recovery).toContainText(surface === "legacy"
          ? "Discard this attempt, correct the campaign state or character profile, then generate a new turn."
          : "Correct the campaign state, discard this attempt, then start the turn again.");
        await expect(recovery.getByRole("button", { name: retryLabel })).toBeHidden();
      }
      await expect(page.locator("body")).not.toContainText(PRIVATE_CANARY);
      if (status === "tracker_identity") await expect(page.locator("body")).not.toContainText("PRIVATE_TRACKER_CANARY");
      await expect(page.locator("vite-error-overlay")).toHaveCount(0);
      const discard = recovery.getByRole("button", { name: discardLabel(surface), exact: true });
      await discard.focus(); await expect(discard).toBeFocused();
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await captureEvidence(page, { path: `test-results/review-assets/generation-integrity-diagnostics/${surface}-${status}-${viewport.width}.png`, fullPage: true });
      }
      await discard.click();
      await expect.poll(() => payloads.requests.some((request) => request.endsWith(`/${generationId}/discard`))).toBe(true);
      await expect(recovery).toBeHidden(); expect(errors).toEqual([]);
    });
  }
}

for (const surface of ["legacy", "web-next"] as const) for (const operation of ["append", "replace_latest"] as const) {
  test(`${surface} ${operation} discards stale authority, saves revision-checked state, and submits retained intent`, async ({ page }) => {
    const api = await installRecoveryApi(page, { operation, diagnostic: { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" } });
    if (surface === "legacy") {
      const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
      await page.route(`${legacyOrigin}/story/${api.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    }
    await page.goto(surface === "legacy" ? `${legacyOrigin}/story/${api.campaignId}` : `${webNextOrigin}/app/story/${api.campaignId}`);
    const recovery = page.locator(surface === "legacy" ? "#generationRecoveryPanel" : "[data-story-recovery]");
    await expect(recovery).toBeVisible();
    if (surface === "web-next") await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
    const draft = page.locator(surface === "legacy" ? "#freeAction" : webNextStory.draft);
    await draft.fill("Remember the corrected harbor before continuing.");
    await expect(draft).toHaveValue("Remember the corrected harbor before continuing.");
    const toolsToggle = surface === "legacy" ? page.getByRole("button", { name: "Setup", exact: true }) : page.locator(webNextStory.tools);
    await toolsToggle.click();
    const edit = page.locator(surface === "legacy" ? "#btnOpenEditState" : "wa-dropdown-item[value='edit-campaign-state']");
    await expect(edit).toBeDisabled();
    await toolsToggle.click();
    await recovery.getByRole("button", { name: discardLabel(surface), exact: true }).click();
    await expect(recovery).toBeHidden();
    await expect(draft).toHaveValue("Remember the corrected harbor before continuing.");
    if (!await edit.isVisible()) await toolsToggle.click();
    await expect(edit).toBeEnabled();
    await edit.click();
    await expect(draft).toHaveValue("Remember the corrected harbor before continuing.");
    await page.locator(surface === "legacy" ? "#editStateContinuitySummary" : "[data-continuity-summary] textarea").fill("The harbor authority is corrected.");
    await expect(draft).toHaveValue("Remember the corrected harbor before continuing.");
    await page.locator(surface === "legacy" ? "#btnSaveEditState" : "[data-action=save-current-state]").click();
    await expect.poll(() => api.writes.filter(write => write.path.endsWith("/state")).length).toBe(1);
    expect(api.writes[0]!.body).toMatchObject({ expectedTurnNumber: 1, expectedRevision: 1, effectiveTurnNumber: 1, continuitySummary: "The harbor authority is corrected." });
    await expect(draft).toHaveValue("Remember the corrected harbor before continuing.");
    await page.locator(surface === "legacy" ? "#btnTakeAction" : webNextStory.submit).click();
    await expect.poll(() => api.writes.filter(write => write.path.endsWith("/generations")).length).toBe(1);
    expect(api.writes.at(-1)!.body).toMatchObject({ action: "Remember the corrected harbor before continuing." });
  });
}

for (const operation of ["append", "replace_latest"] as const) {
  // Web-next Story: the header's Characters button opens the Starting Character's page in the shared Characters workspace.
  test(`web-next ${operation} locks the Starting Character page until the stale job is discarded, then saves the revision-checked profile and submits retained intent`, async ({ page }) => {
    const api = await installRecoveryApi(page, { operation, diagnostic: { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" } });
    await page.goto(`${webNextOrigin}/app/story/${api.campaignId}`);
    const recovery = page.locator("[data-story-recovery]");
    await expect(recovery).toBeVisible();
    const draft = page.locator(webNextStory.draft);
    await draft.fill("Keep this harbor profile repair with the new turn.");
    const characters = page.locator(webNextStory.characters), workspace = page.locator("dialog.cast-dialog");
    const story = workspace.locator('.character-page-section[data-section="Identity"]');
    await characters.click();
    await expect(workspace.locator(".character-page h1")).toHaveText("Mira Vale");
    await expect(workspace.locator(".character-page-lock")).toContainText("Finish or resolve the current generation before editing characters.");
    await expect(story.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
    await workspace.getByRole("button", { name: "Close", exact: true }).click();
    await recovery.getByRole("button", { name: "Discard this attempt", exact: true }).click();
    await expect(recovery).toBeHidden();
    await expect(draft).toHaveValue("Keep this harbor profile repair with the new turn.");
    await characters.click();
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(story.getByLabel("Role", { exact: true })).toHaveValue("Harbor scout");
    if (operation === "append") {
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await captureEvidence(page, { path: `test-results/review-assets/generation-integrity-diagnostics/web-next-profile-recovery-editor-${viewport.width}.png`, fullPage: true });
      }
    }
    await expect(draft).toHaveValue("Keep this harbor profile repair with the new turn.");
    await story.getByLabel("Name", { exact: true }).fill("Mira Vale, Harbor Warden");
    await story.getByLabel("Role", { exact: true }).fill("Harbor warden");
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Name and Role.");
    const saved = api.writes.filter(write => write.path.endsWith("/starting-profile"));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.body).toMatchObject({ expectedProfileRevision: 4, name: "Mira Vale, Harbor Warden",
      profile: { story: { role: "Harbor warden", keyRelationships: "Trusts the lighthouse keeper." } } });
    await workspace.getByRole("button", { name: "Close", exact: true }).click();
    await expect(draft).toHaveValue("Keep this harbor profile repair with the new turn.");
    await page.locator(webNextStory.submit).click();
    await expect.poll(() => api.writes.filter(write => write.path.endsWith("/generations")).length).toBe(1);
    expect(api.writes.at(-1)!.body).toMatchObject({ action: "Keep this harbor profile repair with the new turn." });
  });

  // Legacy Story: the Starting Character's page in the Characters workspace (Cast editing is off in this fixture).
  test(`legacy ${operation} locks the Starting Character page until the stale job is discarded, then saves the revision-checked profile and submits retained intent`, async ({ page }) => {
    const api = await installRecoveryApi(page, { operation, diagnostic: { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" } });
    await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "fixture", commit: null, builtAt: null }, capabilities: { castEditing: false, systemArchive: false } } }));
    const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
    await page.route(`${legacyOrigin}/story/${api.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
    await page.goto(`${legacyOrigin}/story/${api.campaignId}`);
    // Story reads Cast editing from /meta; the version label shows once it has answered.
    await expect(page.locator("#storyNexusVersion")).toHaveText("Nexus vfixture");
    const recovery = page.locator("#generationRecoveryPanel");
    await expect(recovery).toBeVisible();
    const draft = page.locator("#freeAction");
    await draft.fill("Keep this harbor profile repair with the new turn.");
    const characters = page.locator("#btnOpenCast"), workspace = page.locator("#campaignCastDialog");
    const story = workspace.locator('.character-page-section[data-section="Identity"]');
    await characters.click();
    await expect(workspace.locator(".character-page h1")).toHaveText("Mira Vale");
    await expect(workspace.locator(".character-page-lock")).toContainText("Finish or resolve the current generation before editing characters.");
    await expect(story.getByRole("button", { name: "Edit", exact: true })).toBeDisabled();
    await workspace.getByRole("button", { name: "Close", exact: true }).click();
    await recovery.getByRole("button", { name: "Discard generation job", exact: true }).click();
    await expect(recovery).toBeHidden();
    await expect(draft).toHaveValue("Keep this harbor profile repair with the new turn.");
    await characters.click();
    await story.getByRole("button", { name: "Edit", exact: true }).click();
    await expect(story.getByLabel("Role", { exact: true })).toHaveValue("Harbor scout");
    if (operation === "append") {
      for (const viewport of [{ width: 1440, height: 1000 }, { width: 390, height: 844 }]) {
        await page.setViewportSize(viewport);
        await captureEvidence(page, { path: `test-results/review-assets/generation-integrity-diagnostics/legacy-profile-recovery-editor-${viewport.width}.png`, fullPage: true });
      }
    }
    await story.getByLabel("Name", { exact: true }).fill("Mira Vale, Harbor Warden");
    await story.getByLabel("Role", { exact: true }).fill("Harbor warden");
    await story.getByRole("button", { name: "Save", exact: true }).click();
    await expect(story.getByRole("status")).toContainText("Saved Name and Role.");
    const saved = api.writes.filter(write => write.path.endsWith("/starting-profile"));
    expect(saved).toHaveLength(1);
    expect(saved[0]!.body).toMatchObject({ expectedProfileRevision: 4, name: "Mira Vale, Harbor Warden",
      profile: { story: { role: "Harbor warden", keyRelationships: "Trusts the lighthouse keeper." } } });
    await workspace.getByRole("button", { name: "Close", exact: true }).click();
    await expect(draft).toHaveValue("Keep this harbor profile repair with the new turn.");
    await page.locator("#btnTakeAction").click();
    await expect.poll(() => api.writes.filter(write => write.path.endsWith("/generations")).length).toBe(1);
    expect(api.writes.at(-1)!.body).toMatchObject({ action: "Keep this harbor profile repair with the new turn." });
  });
}

test("web-next keeps the Starting Character's section edits and story draft through a revision conflict, then saves after Compare latest", async ({ page }) => {
  const api = await installRecoveryApi(page, {
    diagnostic: { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" },
    profileConflict: true
  });
  await page.goto(`${webNextOrigin}/app/story/${api.campaignId}`);
  const recovery = page.locator("[data-story-recovery]");
  await expect(recovery).toBeVisible();
  const draft = page.locator(webNextStory.draft);
  await draft.fill("Keep this draft while the profile conflict is repaired.");
  await recovery.getByRole("button", { name: "Discard this attempt", exact: true }).click();
  await expect(recovery).toBeHidden();
  await page.locator(webNextStory.characters).click();
  const workspace = page.locator("dialog.cast-dialog"), story = workspace.locator('.character-page-section[data-section="Identity"]');
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  const role = story.getByLabel("Role", { exact: true }), name = story.getByLabel("Name", { exact: true });
  await name.fill("Mira Vale, Signal Keeper");
  await role.fill("Signal keeper");
  const save = story.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(story.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
  await expect(role).toHaveValue("Signal keeper");
  await expect(name).toHaveValue("Mira Vale, Signal Keeper");
  await expect(draft).toHaveValue("Keep this draft while the profile conflict is repaired.");
  await story.getByRole("button", { name: "Compare latest", exact: true }).click();
  await expect(role).toHaveValue("Signal keeper");
  await save.click();
  await expect(story.getByRole("status")).toContainText("Saved Name and Role.");
  const revisedProfile = { story: { role: "Signal keeper", keyRelationships: "Trusts the lighthouse keeper." } };
  const profileWrites = api.writes.filter(write => write.path.endsWith("/starting-profile"));
  expect(profileWrites).toHaveLength(2);
  expect(profileWrites[0]!.body).toMatchObject({ expectedProfileRevision: 4, name: "Mira Vale, Signal Keeper", profile: revisedProfile });
  expect(profileWrites[1]!.body).toMatchObject({ expectedProfileRevision: 5, name: "Mira Vale, Signal Keeper", profile: revisedProfile });
  await workspace.getByRole("button", { name: "Close", exact: true }).click();
  await expect(draft).toHaveValue("Keep this draft while the profile conflict is repaired.");
  await page.locator(webNextStory.submit).click();
  await expect.poll(() => api.writes.filter(write => write.path.endsWith("/generations")).length).toBe(1);
  expect(api.writes.at(-1)!.body).toMatchObject({ action: "Keep this draft while the profile conflict is repaired." });
});

test("legacy keeps the Starting Character's section edits and story draft through a revision conflict, then saves after Compare latest", async ({ page }) => {
  const api = await installRecoveryApi(page, {
    diagnostic: { code: "authoritative_context_invalid", operation: "story_generation", action: "repair_authority" },
    profileConflict: true
  });
  await page.route("**/api/v1/meta", route => route.fulfill({ json: { application: { name: "Infinite Quest Nexus", version: "fixture", commit: null, builtAt: null }, capabilities: { castEditing: false, systemArchive: false } } }));
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`${legacyOrigin}/story/${api.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${legacyOrigin}/story/${api.campaignId}`);
  // Story reads Cast editing from /meta; the version label shows once it has answered.
  await expect(page.locator("#storyNexusVersion")).toHaveText("Nexus vfixture");
  const recovery = page.locator("#generationRecoveryPanel");
  await expect(recovery).toBeVisible();
  const draft = page.locator("#freeAction");
  await draft.fill("Keep this draft while the profile conflict is repaired.");
  await recovery.getByRole("button", { name: "Discard generation job", exact: true }).click();
  await expect(recovery).toBeHidden();
  await page.locator("#btnOpenCast").click();
  const workspace = page.locator("#campaignCastDialog"), story = workspace.locator('.character-page-section[data-section="Identity"]');
  await story.getByRole("button", { name: "Edit", exact: true }).click();
  const role = story.getByLabel("Role", { exact: true }), name = story.getByLabel("Name", { exact: true });
  await name.fill("Mira Vale, Signal Keeper");
  await role.fill("Signal keeper");
  const save = story.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(story.getByRole("alert")).toContainText("This character changed. Your edit is kept; compare the latest before saving.");
  await expect(role).toHaveValue("Signal keeper");
  await expect(name).toHaveValue("Mira Vale, Signal Keeper");
  await expect(draft).toHaveValue("Keep this draft while the profile conflict is repaired.");
  await story.getByRole("button", { name: "Compare latest", exact: true }).click();
  await expect(role).toHaveValue("Signal keeper");
  await save.click();
  await expect(story.getByRole("status")).toContainText("Saved Name and Role.");
  const revisedProfile = { story: { role: "Signal keeper", keyRelationships: "Trusts the lighthouse keeper." } };
  const profileWrites = api.writes.filter(write => write.path.endsWith("/starting-profile"));
  expect(profileWrites).toHaveLength(2);
  expect(profileWrites[0]!.body).toMatchObject({ expectedProfileRevision: 4, name: "Mira Vale, Signal Keeper", profile: revisedProfile });
  expect(profileWrites[1]!.body).toMatchObject({ expectedProfileRevision: 5, name: "Mira Vale, Signal Keeper", profile: revisedProfile });
  await workspace.getByRole("button", { name: "Close", exact: true }).click();
  await expect(draft).toHaveValue("Keep this draft while the profile conflict is repaired.");
  await page.locator("#btnTakeAction").click();
  await expect.poll(() => api.writes.filter(write => write.path.endsWith("/generations")).length).toBe(1);
  expect(api.writes.at(-1)!.body).toMatchObject({ action: "Keep this draft while the profile conflict is repaired." });
});

test("stream loss falls back to polling and the same recovery survives an interface handoff", async ({ page }) => {
  const api = await installRecoveryApi(page, { streamLoss: true });
  const html = (await readFile("apps/web/public/story.html", "utf8")).replace("/nexus/legacy-client.js", "/nexus/src/legacy-client-entry.ts");
  await page.route(`${legacyOrigin}/story/${api.campaignId}`, route => route.fulfill({ contentType: "text/html", body: html }));
  await page.goto(`${webNextOrigin}/app/story/${api.campaignId}`);
  await expect(page.locator("[data-page=story-player]")).toHaveAttribute("aria-busy", "false");
  await expect.poll(() => api.requests.some(request => request.endsWith(`/${generationId}/stream`))).toBe(true);
  await expect.poll(() => api.requests.some(request => request === `GET /api/v1/generation-jobs/${generationId}`)).toBe(true);
  await expect(page.locator("[data-story-recovery]")).toContainText("Continuity review is uncertain");
  await page.goto(`${legacyOrigin}/story/${api.campaignId}`);
  await expect(page.locator("#generationRecoveryPanel")).toContainText("Continuity review is uncertain");
  await expect(page.locator("#freeAction")).toBeEnabled();
  await page.locator("#freeAction").fill("Keep the handoff draft.");
  await page.locator("#generationRecoveryPanel").getByRole("button", { name: "Discard generation job", exact: true }).click();
  await expect.poll(() => api.requests.some((request) => request.endsWith(`/${generationId}/discard`))).toBe(true);
  await expect(page.locator("#freeAction")).toHaveValue("Keep the handoff draft.");
  await page.goto(`${webNextOrigin}/app/story/${api.campaignId}`);
  await expect(page.locator("[data-story-recovery]")).toBeHidden();
});
