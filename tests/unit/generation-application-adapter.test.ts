import { describe, expect, test } from "vitest";
import {
  createGenerationApplicationAdapter,
  mapGenerationApplicationError,
  type GenerationApplicationAdapter,
  type GenerationHttpError
} from "../../services/api/src/generation-application-adapter.js";
import {
  GenerationApplicationError,
  type EnqueueGenerationResult,
  type GenerationApplication,
  type GenerationApplicationErrorDetails,
  type GenerationApplicationErrorKind,
  type GenerationApplicationErrorReason,
  type GenerationJob,
  type GenerationMutationResult,
  type GenerationReviewDecisionResult,
  type OwnerScope
} from "../../packages/application/src/index.js";
import type {
  GenerationRequest,
  GenerationReviewDecisionRequest,
  GenerationResult,
  GenerationRetryLatestRequest
} from "../../packages/contracts/src/index.js";

const ownerScope: OwnerScope = { ownerUserId: "11111111-1111-4111-8111-111111111111" };
const campaignId = "22222222-2222-4222-8222-222222222222";
const jobId = "33333333-3333-4333-8333-333333333333";
const request = {
  action: "Open the observatory.",
  idempotencyKey: "append-request-0001"
} as GenerationRequest;
const replacementRequest = {
  ...request,
  expectedCurrentTurnNumber: 3
} as GenerationRetryLatestRequest;
const reviewDecision = {
  reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  revision: 1,
  decision: "retry"
} as GenerationReviewDecisionRequest;
const pendingGeneration = {
  id: jobId,
  status: "queued",
  action: request.action,
  operationKind: "append",
  expectedTurnNumber: 4
} as const;

type MappingFixture = Readonly<{
  kind: GenerationApplicationErrorKind;
  details: Omit<GenerationApplicationErrorDetails, "reason">;
  expectedStatusCode: number;
  expectedMessage: string;
  expectedDetails?: unknown;
}>;

const mappingFixtures: Record<GenerationApplicationErrorReason, MappingFixture> = {
  idempotency_mismatch: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "The idempotency key was already used for a different generation request.", expectedDetails: { code: "idempotency_mismatch" } },
  provider_profile_changed_refresh_required: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "The selected text provider changed while this generation was being prepared. Refresh and try again.", expectedDetails: { code: "provider_profile_changed_refresh_required" } },
  response_schema_v2_required: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "This provider needs V2 for structured output. Set NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true and verify the model, or choose Legacy JSON in Settings > Provider Profiles > Advanced model and provider settings > Structured output.", expectedDetails: { code: "response_schema_v2_required" } },
  context_window_too_small: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "The context window of the selected model leaves no room for the story beside the answer. Raise Context window or lower Maximum output in Settings > Provider Profiles > Advanced model and provider settings.", expectedDetails: { code: "context_window_too_small" } },
  required_response_schema_incompatible: {
    kind: "conflict", details: { operation: "story" }, expectedStatusCode: 409,
    expectedMessage: "The strict story schema uses constraints that fine-tuned OpenAI models do not support. Choose a model that supports this operation, or choose Legacy JSON under Structured output in the provider profile.",
    expectedDetails: { code: "required_response_schema_incompatible", operation: "story" }
  },
  required_response_schema_unverified: { kind: "conflict", details: { operation: "continuity_review" }, expectedStatusCode: 409,
    expectedMessage: "The selected model lacks current schema verification for continuity review in the required delivery mode. Load matching records through TEXT_SCHEMA_VERIFICATION_FILE and restart the app, choose a verified model, or choose Legacy JSON under Structured output in the provider profile.",
    expectedDetails: { code: "required_response_schema_unverified", operation: "continuity_review" } },
  required_response_schema_unsupported: { kind: "conflict", details: { operation: "story" }, expectedStatusCode: 409,
    expectedMessage: "The selected OpenRouter model does not advertise the structured output support required for story. Choose a verified model that supports structured output, or choose Legacy JSON under Structured output in the provider profile.",
    expectedDetails: { code: "required_response_schema_unsupported", operation: "story" } },
  required_response_schema_inventory_unavailable: { kind: "conflict", details: { operation: "choices" }, expectedStatusCode: 409,
    expectedMessage: "OpenRouter model support for choices could not be confirmed. Refresh the endpoint and select a listed model with verified structured output, or choose Legacy JSON under Structured output in the provider profile.",
    expectedDetails: { code: "required_response_schema_inventory_unavailable", operation: "choices" } },
  native_text_execution_unavailable: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "This OpenRouter preset requires native text execution, which is unavailable. Choose a concrete Model or enable native admission.", expectedDetails: { code: "native_text_execution_unavailable" } },
  action_only_mode: { kind: "invalid_state", details: {}, expectedStatusCode: 400, expectedMessage: "This campaign accepts player actions only." },
  story_only_scene_required: { kind: "invalid_state", details: {}, expectedStatusCode: 400, expectedMessage: "This Story Direction campaign accepts scene input only." },
  turn_control_style_invalid: { kind: "invalid_state", details: {}, expectedStatusCode: 409, expectedMessage: "Campaign turn-control style is invalid. Refresh the campaign before trying again." },
  turn_input_classification_removed: { kind: "invalid_state", details: {}, expectedStatusCode: 410, expectedMessage: "Turn classification was removed. Refresh and use the campaign turn-control setting.", expectedDetails: { code: "turn_input_classification_removed" } },
  explicit_input_mode_mismatch: { kind: "invalid_state", details: {}, expectedStatusCode: 400, expectedMessage: "Explicit turn input mode does not match the resolved mode." },
  classification_id_forbidden: { kind: "invalid_state", details: {}, expectedStatusCode: 400, expectedMessage: "Classification IDs are valid only for Auto input." },
  classification_missing_or_expired: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "The Auto classification is missing, expired, consumed, or does not match this input." },
  classification_mode_mismatch: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "The submitted turn mode does not match the Auto classification." },
  selected_provider_unavailable: { kind: "provider_required", details: {}, expectedStatusCode: 400, expectedMessage: "Enabled text provider profile not found.", expectedDetails: { code: "selected_provider_unavailable" } },
  no_text_provider: { kind: "provider_required", details: {}, expectedStatusCode: 409, expectedMessage: "Select a text provider for this campaign or mark a default text provider.", expectedDetails: { code: "no_text_provider" } },
  stale_current_turn: { kind: "stale_turn", details: { actualTurnNumber: 5, expectedTurnNumber: 3 }, expectedStatusCode: 409, expectedMessage: "Campaign is at turn 5, not 3.", expectedDetails: { code: "stale_current_turn" } },
  missing_latest_turn: { kind: "not_found", details: {}, expectedStatusCode: 404, expectedMessage: "The latest accepted turn was not found." },
  active_generation: {
    kind: "active_job",
    details: { pendingGeneration },
    expectedStatusCode: 409,
    expectedMessage: "This campaign already has an active story generation.",
    expectedDetails: { code: "active_generation_exists", pendingGeneration }
  },
  active_illustration: { kind: "active_job", details: {}, expectedStatusCode: 409, expectedMessage: "Wait for the latest turn illustration to finish before retrying the turn.", expectedDetails: { code: "active_illustration" } },
  result_not_completed: { kind: "invalid_state", details: { generationStatus: "failed" }, expectedStatusCode: 409, expectedMessage: "Generation could not be completed." },
  retry_protocol_incompatible: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "This generation uses an incompatible prompt protocol. Discard it and enqueue a new generation." },
  response_contract_identity_mismatch: {
    kind: "conflict", details: {}, expectedStatusCode: 409,
    expectedMessage: "The saved provider settings no longer match this job. Discard this generation and submit the turn again.",
    expectedDetails: { code: "response_contract_identity_mismatch" }
  },
  story_memory_capability_unavailable: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "Story Memory capability is unavailable. Update the campaign enrollment or operator capability before enqueuing." },
  story_memory_enforce_disabled: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "Story Memory enforce mode is disabled. Update the campaign enrollment or operator configuration before enqueuing." },
  review_decision_required: { kind: "conflict", details: {}, expectedStatusCode: 409, expectedMessage: "This generation is waiting for a review decision. Refresh the story page and use Retry in the review panel.", expectedDetails: { code: "generation_review_required" } },
  retry_source_state: { kind: "invalid_state", details: {}, expectedStatusCode: 409, expectedMessage: "Only recoverable or failed generation jobs can be retried." },
  cancel_source_state: { kind: "invalid_state", details: {}, expectedStatusCode: 409, expectedMessage: "Only active generation jobs can be cancelled." },
  pov_not_in_cast: { kind: "invalid_state", details: {}, expectedStatusCode: 422, expectedMessage: "That character is not part of this campaign. Choose another point of view.", expectedDetails: { code: "pov_not_in_cast" } },
  pov_not_eligible: { kind: "invalid_state", details: {}, expectedStatusCode: 422, expectedMessage: "That character is not available as point of view. Turn it on in their profile, or choose someone else.", expectedDetails: { code: "pov_not_eligible" } },
  pov_character_unavailable: { kind: "invalid_state", details: {}, expectedStatusCode: 422, expectedMessage: "The point-of-view character was removed or merged. Choose another point of view. To replace this turn, rewind first.", expectedDetails: { code: "pov_character_unavailable" } },
  pov_game_mode: { kind: "invalid_state", details: {}, expectedStatusCode: 422, expectedMessage: "The point of view can be changed only in Storyteller campaigns.", expectedDetails: { code: "pov_game_mode" } },
  pov_context_unavailable: { kind: "invalid_state", details: {}, expectedStatusCode: 422, expectedMessage: "Changing the point of view needs Story Memory and character tracking. Turn them on, or continue as the Starting Character.", expectedDetails: { code: "pov_context_unavailable" } },
  discard_source_state: { kind: "invalid_state", details: {}, expectedStatusCode: 409, expectedMessage: "Only recoverable or failed generation jobs can be discarded." }
};

function errorSnapshot(error: GenerationHttpError) {
  return {
    name: error.name,
    message: error.message,
    statusCode: error.statusCode,
    details: error.details,
    hasTopLevelCode: Object.prototype.hasOwnProperty.call(error, "code"),
  };
}

function expectedSnapshot(fixture: MappingFixture) {
  return {
    name: "Error",
    message: fixture.expectedMessage,
    statusCode: fixture.expectedStatusCode,
    details: fixture.expectedDetails,
    hasTopLevelCode: false
  };
}

type ApplicationMethod = keyof GenerationApplication;
type AdapterMethod = keyof GenerationApplicationAdapter;
type ApplicationCall = Readonly<{ method: ApplicationMethod; scope: unknown; request?: unknown }>;

function applicationFake(
  calls: ApplicationCall[],
  rejection?: Readonly<{ method: ApplicationMethod; error: Error }>
) {
  const successes = {
    enqueueAppend: { id: jobId, status: "queued", duplicate: false, operationKind: "append", replacementTurnId: null } as EnqueueGenerationResult,
    enqueueReplacement: { id: jobId, status: "queued", duplicate: false, operationKind: "replace_latest", replacementTurnId: "44444444-4444-4444-8444-444444444444" } as EnqueueGenerationResult,
    getJob: { id: jobId } as GenerationJob,
    getResult: { id: jobId } as GenerationResult,
    getReview: { reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 1 } as never,
    decideReview: { id: jobId, status: "queued", operationKind: "append", replacementTurnId: null, newlyQueued: true } as GenerationReviewDecisionResult,
    retry: { id: jobId, status: "queued", operationKind: "append", replacementTurnId: null } as GenerationMutationResult,
    cancel: { id: jobId, status: "cancelled", operationKind: "append", replacementTurnId: null } as GenerationMutationResult,
    discard: { id: jobId, status: "discarded", operationKind: "append", replacementTurnId: null } as GenerationMutationResult
  };
  const rejected = (method: ApplicationMethod) => {
    if (rejection?.method === method) throw rejection.error;
  };
  const application: GenerationApplication = {
    async enqueueAppend(scope, input) { calls.push({ method: "enqueueAppend", scope, request: input }); rejected("enqueueAppend"); return successes.enqueueAppend; },
    async enqueueReplacement(scope, input) { calls.push({ method: "enqueueReplacement", scope, request: input }); rejected("enqueueReplacement"); return successes.enqueueReplacement; },
    async getJob(scope) { calls.push({ method: "getJob", scope }); rejected("getJob"); return successes.getJob; },
    async getResult(scope) { calls.push({ method: "getResult", scope }); rejected("getResult"); return successes.getResult; },
    async getReview(scope) { calls.push({ method: "getReview", scope }); rejected("getReview"); return successes.getReview; },
    async decideReview(scope, input) { calls.push({ method: "decideReview", scope, request: input }); rejected("decideReview"); return successes.decideReview; },
    async retry(scope) { calls.push({ method: "retry", scope }); rejected("retry"); return successes.retry; },
    async cancel(scope) { calls.push({ method: "cancel", scope }); rejected("cancel"); return successes.cancel; },
    async discard(scope) { calls.push({ method: "discard", scope }); rejected("discard"); return successes.discard; }
  };
  return { application, successes };
}

async function invoke(adapter: GenerationApplicationAdapter, method: AdapterMethod) {
  switch (method) {
    case "enqueueGeneration": return adapter.enqueueGeneration(ownerScope, campaignId, request);
    case "enqueueLatestReplacement": return adapter.enqueueLatestReplacement(ownerScope, campaignId, replacementRequest);
    case "getGenerationJob": return adapter.getGenerationJob(ownerScope, jobId);
    case "getGenerationResult": return adapter.getGenerationResult(ownerScope, jobId);
    case "getGenerationReview": return adapter.getGenerationReview(ownerScope, jobId);
    case "decideGenerationReview": return adapter.decideGenerationReview(ownerScope, jobId, reviewDecision);
    case "retryGeneration": return adapter.retryGeneration(ownerScope, jobId);
    case "cancelGeneration": return adapter.cancelGeneration(ownerScope, jobId);
    case "discardGeneration": return adapter.discardGeneration(ownerScope, jobId);
  }
}

const adapterCases = [
  ["enqueueGeneration", "enqueueAppend", { ownerUserId: ownerScope.ownerUserId, campaignId }, request],
  ["enqueueLatestReplacement", "enqueueReplacement", { ownerUserId: ownerScope.ownerUserId, campaignId }, replacementRequest],
  ["getGenerationJob", "getJob", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined],
  ["getGenerationResult", "getResult", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined],
  ["getGenerationReview", "getReview", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined],
  ["decideGenerationReview", "decideReview", { ownerUserId: ownerScope.ownerUserId, jobId }, reviewDecision],
  ["retryGeneration", "retry", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined],
  ["cancelGeneration", "cancel", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined],
  ["discardGeneration", "discard", { ownerUserId: ownerScope.ownerUserId, jobId }, undefined]
] as const satisfies ReadonlyArray<readonly [AdapterMethod, ApplicationMethod, unknown, unknown]>;

describe("generation application adapter", () => {
  test.each(Object.entries(mappingFixtures) as Array<[GenerationApplicationErrorReason, MappingFixture]>)
  ("maps %s with the legacy transport snapshot", (reason, fixture) => {
    const applicationError = new GenerationApplicationError(fixture.kind, { reason, ...fixture.details });
    const mapped = mapGenerationApplicationError(applicationError);

    expect(errorSnapshot(mapped)).toEqual(expectedSnapshot(fixture));
  });

  test("maps a pending review ordinary retry conflict to actionable guidance", () => {
    const error = mapGenerationApplicationError(new GenerationApplicationError(
      "conflict", { reason: "review_decision_required" }
    ));

    expect(error).toMatchObject({
      statusCode: 409,
      details: { code: "generation_review_required" }
    });
    expect(error.message).toContain("review decision");
  });

  test.each([
    ["missing Auto classification validation", "invalid_state", { reason: "classification_missing_or_expired" }, 400, "Auto input requires a current classification.", undefined],
    ["missing Auto classification conflict", "conflict", { reason: "classification_missing_or_expired" }, 409, "The Auto classification is missing, expired, consumed, or does not match this input.", undefined],
    ...(["failed", "recoverable", "cancelled", "discarded"] as const).map((generationStatus) => ["terminal result " + generationStatus, "invalid_state", { reason: "result_not_completed", generationStatus }, 409, "Generation could not be completed.", undefined] as const),
    ["non-terminal result", "invalid_state", { reason: "result_not_completed", generationStatus: "generating" }, 409, "Generation is generating.", undefined],
    ["concrete stale turn", "stale_turn", { reason: "stale_current_turn", actualTurnNumber: 9, expectedTurnNumber: 6 }, 409, "Campaign is at turn 9, not 6.", { code: "stale_current_turn" }],
    ["active generation without pending job", "active_job", { reason: "active_generation" }, 409, "This campaign already has an active story generation.", { code: "active_generation_exists", pendingGeneration: null }],
    ["not found campaign", "not_found", { campaignId }, 404, "Campaign not found.", undefined],
    ["not found job", "not_found", { jobId }, 404, "Generation job not found.", undefined],
    ["generic fallback", "invalid_state", {}, 409, "Generation command could not be completed.", undefined]
  ] as const)("maps %s with exact legacy parity", (_label, kind, details, statusCode, message, detailsOutput) => {
    const applicationError = new GenerationApplicationError(kind, details);
    const mapped = mapGenerationApplicationError(applicationError);
    expect(errorSnapshot(mapped)).toEqual({ name: "Error", message, statusCode, details: detailsOutput, hasTopLevelCode: false });
  });

  test("shares the active-generation diagnostic allowlist without exposing a top-level code", () => {
    const mapped = mapGenerationApplicationError(new GenerationApplicationError("active_job", {
      reason: "active_generation",
      pendingGeneration
    }));
    const code = (mapped.details as { code: unknown }).code;
    expect(typeof code).toBe("string");
    expect(code).toBe("active_generation_exists");
    expect(Object.prototype.hasOwnProperty.call(mapped, "code")).toBe(false);
  });

  test.each(adapterCases)("delegates %s exactly once with the owner-scoped application input", async (adapterMethod, applicationMethod, scope, input) => {
    const calls: ApplicationCall[] = [];
    const { application, successes } = applicationFake(calls);
    const result = await invoke(createGenerationApplicationAdapter(application), adapterMethod);

    expect(result).toBe(successes[applicationMethod]);
    expect(calls).toEqual(input === undefined
      ? [{ method: applicationMethod, scope }]
      : [{ method: applicationMethod, scope, request: input }]);
  });

  test.each(adapterCases)("maps typed application errors from %s", async (adapterMethod, applicationMethod) => {
    const calls: ApplicationCall[] = [];
    const error = new GenerationApplicationError("active_job", { reason: "active_generation", pendingGeneration });
    const { application } = applicationFake(calls, { method: applicationMethod, error });

    await expect(invoke(createGenerationApplicationAdapter(application), adapterMethod)).rejects.toSatisfy((received) => {
      expect(errorSnapshot(received as GenerationHttpError)).toEqual(errorSnapshot(mapGenerationApplicationError(error)));
      return true;
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe(applicationMethod);
  });

  test.each(adapterCases)("rethrows arbitrary errors by identity from %s", async (adapterMethod, applicationMethod) => {
    const calls: ApplicationCall[] = [];
    const error = new Error("arbitrary failure");
    const { application } = applicationFake(calls, { method: applicationMethod, error });

    await expect(invoke(createGenerationApplicationAdapter(application), adapterMethod)).rejects.toBe(error);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.method).toBe(applicationMethod);
  });
});
