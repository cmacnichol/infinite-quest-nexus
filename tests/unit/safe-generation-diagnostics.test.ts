import { generationRecoverySchema } from "../../packages/contracts/src/client-api.js";
import { generationStreamSnapshotSchema } from "../../packages/contracts/src/generation.js";
import { describe, expect, it } from "vitest";
import { projectSafeGenerationContextDiagnostic, projectSafeGenerationDiagnostic, safeGenerationDiagnosticSchema } from "../../packages/contracts/src/story-prompt.js";
import { generationFailureDiagnosticProjectionSchema, projectGenerationFailureDiagnostic } from "../../packages/contracts/src/generation-review.js";
import { NexusApiError } from "../../packages/client-core/src/errors.js";
import { generationFailurePresentation, generationStartFailurePresentation } from "../../packages/client-core/src/generation/failure-presentation.js";
import { generationProviderFailurePresentation, generationDiagnosticPresentation, generationResponseFormatPresentation, generationReviewPresentation } from "../../packages/client-core/src/generation/projection.js";

describe("safe public generation diagnostics", () => {
  it("offers to choose again when the point-of-view character is gone", () => {
    expect(generationDiagnosticPresentation({ code: "pov_character_unavailable", operation: "story_generation", action: "discard_and_reenqueue" }))
      .toMatchObject({ retryable: false, discardLabel: "Discard and choose again" });
    expect(generationDiagnosticPresentation({ code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue" }))
      .not.toHaveProperty("discardLabel");
  });

  it("projects fixed timeout and empty-output failure messages without private error details", () => {
    const privateMessage = "https://private.example/token?key=SECRET PRIVATE_NARRATION";
    expect(projectGenerationFailureDiagnostic({
      version: 1, category: "provider_timeout", code: "provider_request_timeout", phase: "story_generation", attemptNumber: 1,
      occurredAt: "2026-09-18T00:00:00.000Z", message: privateMessage
    })).toEqual({ code: "provider_request_timeout", message: "The provider request timed out." });
    expect(projectGenerationFailureDiagnostic({
      version: 1, category: "output_incomplete", code: "empty_output", phase: "story_validation", attemptNumber: 2,
      occurredAt: "2026-09-18T00:00:00.000Z", response: privateMessage
    })).toEqual({ code: "empty_output", message: "The provider returned no usable output. Check the model and chat template for visible assistant content." });
    expect(projectGenerationFailureDiagnostic({ code: "private_provider_token", message: privateMessage })).toBeNull();
  });
  it("preserves rate limits through the public failure and recovery contracts", () => {
    const failureDiagnostic = projectGenerationFailureDiagnostic({
      version: 1, category: "provider_rejection", code: "provider_rate_limited", phase: "story_generation",
      attemptNumber: 1, occurredAt: "2026-10-03T14:14:35.000Z", message: "PRIVATE_PROVIDER_CANARY"
    });
    expect(failureDiagnostic).toEqual({ code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying." });
    const recovery = generationRecoverySchema.parse({ id: "55555555-5555-4555-8555-555555555555", status: "failed",
      expectedTurnNumber: 2, attempts: 1, operationKind: "append", replacementTurnId: null, resultTurnId: null,
      errorCode: "generation_failed", errorMessage: "Generation could not be completed.", failureDiagnostic });
    expect(recovery.failureDiagnostic).toEqual(failureDiagnostic);
    expect(JSON.stringify(recovery)).not.toContain("PRIVATE_PROVIDER_CANARY");
  });
  it("accepts only the repair-authority action for tracker identity diagnostics", () => {
    const diagnostic = {
      code: "tracker_update_identity_invalid",
      operation: "story_generation",
      action: "repair_authority"
    };
    expect(safeGenerationDiagnosticSchema.parse(diagnostic)).toEqual(diagnostic);
    expect(safeGenerationDiagnosticSchema.safeParse({ ...diagnostic, action: "discard_and_reenqueue" }).success).toBe(false);
    expect(JSON.stringify(projectSafeGenerationDiagnostic(diagnostic))).not.toMatch(/tracker name|tracker value|private/i);
    const snapshot = {
      id: "55555555-5555-4555-8555-555555555555", campaignId: "66666666-6666-4666-8666-666666666666",
      expectedTurnNumber: 2, status: "recoverable", action: "Open the gate", operationKind: "append",
      replacementTurnId: null, attempts: 1, partialNarration: null, errorCode: "generation_failed",
      errorMessage: "Generation could not be completed.", resultTurnId: null, diagnostic
    };
    expect(generationStreamSnapshotSchema.parse(snapshot).diagnostic).toEqual(diagnostic);
    expect(generationRecoverySchema.parse({ ...snapshot, resultTurnId: null }).diagnostic).toEqual(diagnostic);
    expect(JSON.stringify(snapshot)).not.toMatch(/PRIVATE|Gate tracker value/);
  });
  it("uses server review eligibility ahead of an older discard-and-reenqueue diagnostic", () => {
    const presentation = generationReviewPresentation({
      version: 1, reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", revision: 1, state: "pending",
      stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], canKeep: true, canRetry: true
    }, {
      code: "context_budget_exceeded", operation: "story_generation", action: "discard_and_reenqueue"
    });

    expect(presentation).toMatchObject({ state: "review", canKeep: true, canRetry: true });
  });

  it("keeps an unknown review version non-authoritative", () => {
    expect(generationReviewPresentation({ version: 2, reviewId: "future", revision: 9, canKeep: true }))
      .toEqual(expect.objectContaining({ state: "unsupported", canKeep: false, canRetry: false }));
  });

  it("keeps bounded omission/review details and rejects private content", () => {
    const privateCanary = "PRIVATE_PROMPT_PROVIDER_AND_SCRATCHPAD_CANARY";
    const source = {
      code: "context_evidence_omitted", operation: "story_generation", action: "adjust_context",
      protocolIdentity: "story-v14-continuity-context|story-output-v2|current-continuity-v3",
      counts: { recentTurnsTarget: 3, recentTurnsIncluded: 1, optionalEvidenceOmitted: 2 },
      reasonCodes: ["recent_gap", "context_limit"], review: { status: "uncertain", automaticRepair: "not_consumed" },
      privatePrompt: privateCanary
    };
    expect(safeGenerationDiagnosticSchema.safeParse(source).success).toBe(false);
    const { privatePrompt: _privatePrompt, ...safeInput } = source;
    const presentation = generationDiagnosticPresentation(projectSafeGenerationDiagnostic(safeInput));
    expect(presentation.details).toEqual(expect.arrayContaining([
      "Recent turns: 1 of 3 included.", "Optional evidence: 2 omitted.",
      "Continuity review is uncertain; it was not a full-history pass."
    ]));
    expect(JSON.stringify(presentation)).not.toContain(privateCanary);
  });

  it("reduces private planning layers to fixed counts and reason codes", () => {
    const privateId = "PRIVATE_EXCERPT_AND_SOURCE_ID";
    const safe = projectSafeGenerationContextDiagnostic({
      layers: { recent: { target: 3, included: 1, firstGapReason: "recent_gap" }, duplicateSourceCount: 2, components: { rules: 120 }, excerptsComplete: 2, excerptsPartial: 1, sourceValidationFailures: 1,
        omitted: [{ id: privateId, reason: "context_limit" }, { id: privateId, reason: "serializer_guard" }],
        history: { version: "history-coverage-diagnostics-v1", sourceId: privateId, content: "PRIVATE_HISTORY_CANARY" } },
      worldReferenceOmissions: { unrecognizedRecordCount: 1, missingEndpointCount: 2, entityCapCount: 3 }
    });
    expect(safe).toMatchObject({ reasonCodes: expect.arrayContaining(["recent_gap", "context_limit", "unsupported_world_shape", "duplicate_source", "source_validation_failed"]), counts: { authorityComponents: 1, optionalEvidenceOmitted: 2, excerptsComplete: 2, excerptsPartial: 1, sourceValidationFailures: 1, worldReferencesOmitted: 6 } });
    expect(JSON.stringify(safe)).not.toMatch(/PRIVATE_EXCERPT_AND_SOURCE_ID|PRIVATE_HISTORY_CANARY|serializer_guard/);
  });

  it("reports corrected ledger coverage without interpreting the overlapping counts from older jobs", () => {
    const project = (ledger: object) => projectSafeGenerationContextDiagnostic({ layers: { history: { ledger } } });
    const old = { sentCount: 25, coveredByRecentCount: 2, omittedCount: 2, privateText: "PRIVATE" };
    expect(project(old).counts).toBeUndefined();
    expect(project({ ...old, omittedCount: 0, missingTurnCount: 1, filteredDirectionCount: 2, oversizedDirectionCount: 3,
      unreadThroughTurn: 40 }).counts).toEqual({ ledgerSent: 25, ledgerCoveredByRecent: 2, ledgerBudgetOmitted: 0,
      ledgerMissing: 1, ledgerFiltered: 2, ledgerOversized: 3, ledgerUnreadThroughTurn: 40 });
  });

  it("renders only allowlisted protected component estimates", () => {
    const source = { code: "context_budget_exceeded", operation: "story_generation", action: "adjust_context", protectedComponents: { rules: 120, world_canon: 240, character_profile: 360 }, privateRule: "PRIVATE" };
    expect(safeGenerationDiagnosticSchema.safeParse(source).success).toBe(false);
    const { privateRule: _privateRule, ...safeInput } = source;
    expect(generationDiagnosticPresentation(safeInput).details).toContain("Protected context estimates: rules 120, world canon 240, character profile 360.");
  });
  it("keeps old-client recovery usable while dropping an unknown private diagnostic", () => {
    const parsed = generationRecoverySchema.parse({ id: "55555555-5555-4555-8555-555555555555", status: "recoverable", expectedTurnNumber: 2, attempts: 1, operationKind: "append", replacementTurnId: null, resultTurnId: null, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", diagnostic: { code: "future_code", private: "PRIVATE_CANARY" } });
    expect(parsed.diagnostic).toBeNull(); expect(JSON.stringify(parsed)).not.toContain("PRIVATE_CANARY");
  });

  it("presents a saved required preflight failure without inventing review authority", () => {
    const presentation = generationResponseFormatPresentation({
      version: 1,
      savedPolicy: "required",
      effectiveMode: "unavailable",
      schemaVersion: null,
      schemaHash: null,
      operation: "story",
      streaming: true,
      requestedModel: "saved-story-model",
      returnedModel: null,
      returnedRoute: null,
      preflight: "identity_mismatch",
      preflightDiagnostic: null,
      diagnosticCode: null
    });

    expect(presentation).toEqual({
      heading: "Saved response format: Required",
      details: [
        "Effective mode: Unavailable for the saved story operation.",
        "The saved provider identity no longer matches this job. Review the provider settings before starting a new generation.",
        "Historical jobs keep their saved response-format selection."
      ],
      recovery: { message: "Discard this generation and submit the turn again.", retryable: false },
      retryable: false
    });
  });

  it("presents the finite unsupported-adapter marker without changing review authority", () => {
    expect(generationResponseFormatPresentation({
      version: 1,
      savedPolicy: "auto",
      effectiveMode: "unavailable",
      schemaVersion: null,
      schemaHash: null,
      operation: null,
      streaming: null,
      requestedModel: null,
      returnedModel: null,
      returnedRoute: null,
      preflight: "unavailable",
      preflightDiagnostic: "unsupported_adapter",
      diagnosticCode: null
    })).toEqual(expect.objectContaining({
      heading: "Saved response format: Auto",
      retryable: false,
      details: expect.arrayContaining(["The saved provider adapter does not support response formats. Review the provider settings before starting a new generation."])
    }));
  });

  it("distinguishes verified Models from trusted Presets and reports requested and served identities", () => {
    expect(generationResponseFormatPresentation({
      version: 2, savedPolicy: "required", effectiveMode: "json_schema", schemaVersion: "story-native-v1",
      schemaHash: "a".repeat(64), operation: "story", streaming: true, preflight: "selected",
      preflightDiagnostic: null, diagnosticCode: null,
      requestedSelection: { kind: "openrouter_preset", slug: "night-shift" }, assurance: "trusted_preset",
      actualServedIdentity: { status: "known", model: "served-model", providerRoute: null }
    })?.details).toEqual(expect.arrayContaining([
      "Effective mode: Trusted preset schema for the saved story operation.",
      "Requested selection: Preset night-shift.",
      "Actual served model: served-model.",
      "Actual provider route: Unknown."
    ]));

    expect(generationResponseFormatPresentation({
      version: 2, savedPolicy: "auto", effectiveMode: "json_schema", schemaVersion: "story-native-v1",
      schemaHash: "b".repeat(64), operation: "story", streaming: true, preflight: "selected",
      preflightDiagnostic: null, diagnosticCode: null,
      requestedSelection: { kind: "model", modelId: "requested-model" }, assurance: "verified_model",
      actualServedIdentity: { status: "unknown", model: null, providerRoute: null }
    })?.details).toEqual(expect.arrayContaining([
      "Effective mode: Verified Model schema for the saved story operation.",
      "Requested selection: Model requested-model.",
      "Actual served model: Unknown.",
      "Actual provider route: Unknown."
    ]));
  });
});

describe("optional provider failure compatibility", () => {
  it("preserves the fixed public failure when nested evidence is malformed or unknown", () => {
    for (const providerFailure of [{ version: 2, raw: "PRIVATE_CANARY" }, { version: 1, source: "bad" }]) {
      expect(projectGenerationFailureDiagnostic({ version: 1, category: "provider_timeout", code: "provider_request_timeout",
        phase: "story_generation", attemptNumber: 1, occurredAt: "2026-10-03T14:00:00.000Z", providerFailure }))
        .toEqual({ code: "provider_request_timeout", message: "The provider request timed out." });
    }
  });
});

describe("a failed turn in plain words", () => {
  const time = { parseTimestamp: (value: string) => Date.parse(value), formatTimestamp: () => "4:00 PM" };
  const present = (failure: Partial<Parameters<typeof generationFailurePresentation>[0]>) =>
    generationFailurePresentation({ status: "failed", ...failure }, Date.parse("2026-10-03T15:00:00Z"), time);
  const answer = (changes: Record<string, unknown>) => ({
    version: 1, source: "http_error", httpStatus: null, upstreamStatus: null, reason: "unknown", limitSource: "unknown", retryAfterMs: null, retryAt: null, ...changes
  }) as never;
  const failed = (code: string, providerFailure?: never) =>
    ({ failureDiagnostic: { code, message: "PRIVATE_CANARY", ...(providerFailure ? { providerFailure } : {}) } }) as never;
  const note = (code: string, action: string, changes = {}) => ({ diagnostic: { code, operation: "story_generation", action, ...changes } });

  it("gives every known cause one next step, and Retry only where the same attempt can still succeed", () => {
    for (const code of generationFailureDiagnosticProjectionSchema.shape.code.options) {
      const view = present(failed(code));
      expect([code, view.cause.match(/[.]/gu)?.length], code).toEqual([code, code === "generation_failed" ? 2 : 1]);
      expect(view.nextStep.toLowerCase().includes("discard this attempt"), code).toBe(!view.retryable);
      expect(view.nextStep.toLowerCase().includes("try again"), code).toBe(view.retryable);
      expect(JSON.stringify(view)).not.toMatch(/PRIVATE_CANARY|HTTP|schema|protocol|job/u);
      // A setting is named in the sentence and has a link.
      expect(view.nextStep.includes("settings"), code).toBe(view.setting !== null);
    }
  });

  it.each([
    [answer({ httpStatus: 503, reason: "provider_unavailable" }), "not available right now", true, null],
    [answer({ httpStatus: 401, reason: "authentication" }), "did not accept the API key", false, "providers"],
    [answer({ httpStatus: 404, reason: "model_unavailable" }), "does not offer the selected model", false, "providers"],
    [answer({ httpStatus: 402 }), "credit or spending limit", true, null],
    [answer({ httpStatus: 429, reason: "rate_limit", limitSource: "openrouter_credits" }), "credit or spending limit", true, null],
    [answer({ httpStatus: 400 }), "rejected the request", false, "providers"],
    [answer({ httpStatus: 500 }), "reported an error of its own", true, null],
    [answer({ source: "transport_error", reason: "ambiguous_transport" }), "connection to the text provider failed", true, null],
    [answer({ source: "sse_error" }), "The reason is not known.", true, null],
    [undefined, "The reason is not known.", true, null]
  ])("reads the provider's answer when the failure has no code of its own (%#)", (providerFailure, cause, retryable, setting) => {
    const view = present(failed("generation_failed", providerFailure));
    expect(view.cause).toContain(cause);
    expect(view).toMatchObject({ retryable, setting });
  });

  it("names the setting that a story does not fit into", () => {
    expect(present({ status: "recoverable", ...note("context_budget_exceeded", "adjust_context", { scope: "campaign_context" }) })).toMatchObject({ retryable: false, setting: "campaign_story" });
    expect(present({ status: "recoverable", ...note("context_budget_exceeded", "adjust_context", { scope: "provider_request" }) }).nextStep).toContain("Context window in the provider settings");
    expect(present({ status: "recoverable", ...note("pov_character_unavailable", "discard_and_reenqueue") })).toMatchObject({ retryable: false, discardLabel: "Discard and choose again" });
  });

  it("uses what stopped this try, not what an earlier one left behind", () => {
    const upgrade = note("prompt_protocol_upgrade_required", "discard_and_reenqueue"), limited = failed("provider_rate_limited") as object;
    expect(present({ ...upgrade, ...limited }).cause).toContain("too many requests");
    expect(present({ status: "recoverable", ...upgrade, ...limited }).cause).toContain("earlier version");
    // Something that was only left out did not stop the turn.
    expect(present({ status: "recoverable", ...note("context_evidence_omitted", "adjust_context") }).cause).toContain("The reason is not known.");
  });

  it("ends the attempt when its settings changed or the server does not start it again", () => {
    const gone = { retryable: false, setting: null, nextStep: "Discard this attempt, then start the turn again." };
    expect(present({ ...(failed("provider_rate_limited") as object), responseFormat: { preflight: "identity_mismatch" } })).toMatchObject(gone);
    expect(present({ ...(failed("provider_rate_limited") as object), retryRefusal: 409 })).toMatchObject(gone);
    expect(present({ ...(failed("provider_model_unavailable") as object), retryRefusal: 409 })).toMatchObject({ setting: "providers" });
    // Limits, imports and faults of the server say nothing about the attempt.
    for (const retryRefusal of [408, 429, 500, 503]) {
      expect(present({ ...(failed("provider_rate_limited") as object), retryRefusal })).toMatchObject({ retryable: true, nextStep: "Wait a minute, then try again." });
    }
    expect(present({ status: "recoverable", responseFormat: { preflight: "unavailable" } })).toMatchObject({ retryable: false, setting: "providers" });
  });

  it("says why a turn did not start, and quotes only the server's own coded refusals", () => {
    const refusal = (statusCode: number, code?: string) => generationStartFailurePresentation(
      new NexusApiError("Words of the server.", { statusCode, correlationId: "request-7", ...(code ? { details: { code } } : {}) }));
    expect(refusal(409, "required_response_schema_unverified")).toEqual({
      cause: "The selected model cannot give the answer format that its provider profile requires.",
      nextStep: "Choose another model or change Structured output in the provider settings, then send the turn again.",
      setting: "providers", outcomeUnknown: false, details: ["Words of the server.", "Answer of the server: HTTP 409.", "Correlation ID: request-7"]
    });
    expect(refusal(422, "pov_not_eligible").nextStep).toBe("Choose another point of view, then send the turn again.");
    expect(refusal(400)).toMatchObject({ outcomeUnknown: false, cause: "The server did not accept this turn.", details: ["Answer of the server: HTTP 400.", "Correlation ID: request-7"] });
    for (const unknown of [refusal(500, "internal"), refusal(408), generationStartFailurePresentation(new TypeError("fetch failed PRIVATE_CANARY"))]) {
      expect(unknown).toMatchObject({ outcomeUnknown: true, setting: null });
      expect(JSON.stringify(unknown)).not.toMatch(/PRIVATE_CANARY|Words of the server/u);
    }
  });
});

describe("provider failure presentation", () => {
  const time = { parseTimestamp: (value: string) => Date.parse(value), formatTimestamp: () => "October 3, 2026, 11:00:15 AM" };
  const evidence = { version: 1, source: "http_error", httpStatus: 429, upstreamStatus: null,
    reason: "rate_limit", limitSource: "unknown", retryAfterMs: 15000, retryAt: "2026-10-03T15:00:15.000Z" };
  it.each([
    ["openrouter_platform", "OpenRouter reported a platform limit."],
    ["openrouter_key_limit", "OpenRouter reported a platform limit."],
    ["openrouter_in_flight_budget", "OpenRouter reported a platform limit."],
    ["upstream_provider", "An upstream provider reported a rate limit."],
    ["upstream_provider_shared_pool", "An upstream provider reported a rate limit."],
    ["unknown", "The provider did not identify which limit was reached."]
  ])("presents fixed source copy for %s", (limitSource, message) => {
    expect(generationProviderFailurePresentation({ ...evidence, limitSource }, Date.parse("2026-10-03T15:00:00Z"), time))
      .toEqual({ details: [message, "Provider suggested retry time: October 3, 2026, 11:00:15 AM."], retryAt: evidence.retryAt });
  });
  it("names Manifest concurrency limits and rejects unrecognized gateway codes", () => {
    expect(generationProviderFailurePresentation({ ...evidence, manifestCode: "M203" }, 0, time)?.details)
      .toEqual(["Manifest M203. Too many requests are in progress. Wait for some to finish.",
        "Provider suggested retry time: October 3, 2026, 11:00:15 AM."]);
    expect(generationProviderFailurePresentation({ ...evidence, manifestCode: "PRIVATE" }, 0, time)).toBeNull();
  });
  it("presents elapsed time without changing retry authority", () => {
    expect(generationProviderFailurePresentation(evidence, Date.parse(evidence.retryAt), time))
      .toEqual({ details: ["The provider did not identify which limit was reached.", "The suggested wait has elapsed; you can retry."], retryAt: evidence.retryAt });
  });
  it("omits absent timing and unsupported evidence", () => {
    expect(generationProviderFailurePresentation({ ...evidence, retryAt: null, retryAfterMs: null }, 0, time))
      .toEqual({ details: ["The provider did not identify which limit was reached."], retryAt: null });
    for (const invalid of [null, {}, { ...evidence, version: 2 }, { ...evidence, retryAt: "<script>private</script>" }])
      expect(generationProviderFailurePresentation(invalid, 0, time)).toBeNull();
  });
});
