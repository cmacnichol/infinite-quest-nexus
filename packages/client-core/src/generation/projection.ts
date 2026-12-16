import {
  projectSafeGenerationDiagnostic,
  providerFailureProjectionSchema,
  generationResponseFormatProjectionSchema,
  generationReviewDetailSchema,
  generationReviewSummarySchema,
  generationReviewTechnicalDiagnosticSchema,
  type GenerationResult,
  type GenerationStreamSnapshot,
  type SafeGenerationDiagnostic,
  type TurnSummary
} from "@infinite-quest/contracts";
import { ApiContractError, NexusApiError } from "../errors.js";

export type GenerationOperation =
  | { readonly operationKind: "append"; readonly replacementTurnId: null }
  | { readonly operationKind: "replace_latest"; readonly replacementTurnId: string };

export interface SafeUnavailableError {
  readonly message: string;
  readonly correlationId: string | null;
}

export const GENERIC_FAILURE_MESSAGE = "Generation could not complete.";
export const GENERIC_UNAVAILABLE_MESSAGE = "Accepted result is temporarily unavailable. Try loading it again.";

export type GenerationRecoveryGuidance = Readonly<{
  message: string;
  retryable: boolean;
  /** Replaces the discard button's own label. */
  discardLabel?: string;
}>;

export type GenerationDiagnosticPresentation = GenerationRecoveryGuidance & Readonly<{
  details: readonly string[];
}>;

export type GenerationResponseFormatPresentation = Readonly<{
  heading: string;
  details: readonly string[];
  retryable: boolean;
  /** Only a permanent mismatch overrides ordinary recovery, never an authorized review decision. */
  recovery?: GenerationRecoveryGuidance;
}>;

export type GenerationReviewPresentation =
  | Readonly<{
      state: "review";
      message: string;
      canKeep: boolean;
      canRetry: boolean;
      canRepairFormat: boolean;
      keepDescription: string;
      retryDescription: string;
      repairDescription: string | null;
      repairPlanHash: string | null;
      retryFailure: string | null;
    }>
  | Readonly<{
      state: "unsupported";
      message: string;
      canKeep: false;
      canRetry: false;
      canRepairFormat: false;
      keepDescription: string;
      retryDescription: string;
      repairDescription: null;
      repairPlanHash: null;
      retryFailure: null;
    }>;

const recoveryGuidanceByAction: Readonly<Record<SafeGenerationDiagnostic["action"], GenerationRecoveryGuidance>> = {
  adjust_context: { message: "Review the campaign context settings, then retry the generation.", retryable: true },
  adjust_output_or_state: { message: "Review the current campaign state or output settings, then retry the generation.", retryable: true },
  check_provider_window: { message: "Review the selected provider context window, then retry the generation.", retryable: true },
  repair_authority: { message: "Discard this attempt, correct the campaign state or character profile, then generate a new turn. Your draft can be reused.", retryable: false },
  update_prompt: { message: "Review the active prompt override, then retry the generation.", retryable: true },
  discard_and_reenqueue: { message: "Discard this generation and submit the turn again.", retryable: false },
  retry_event: { message: "Retry the generation to re-evaluate the event.", retryable: true },
  shorten_or_replace_turn: { message: "Shorten or replace the current turn context, then retry the generation.", retryable: true }
};

function recoveryGuidanceFor(diagnostic: SafeGenerationDiagnostic): GenerationRecoveryGuidance {
  return diagnostic.code === "pov_character_unavailable"
    ? { message: "The chosen point-of-view character can no longer lead this turn. Discard it, then choose again.", retryable: false, discardLabel: "Discard and choose again" }
    : recoveryGuidanceByAction[diagnostic.action];
}

/** Converts only a validated public diagnostic into a legacy-player recovery instruction. */
export function generationRecoveryGuidance(value: unknown): GenerationRecoveryGuidance | null {
  const diagnostic = projectSafeGenerationDiagnostic(value);
  return diagnostic ? recoveryGuidanceFor(diagnostic) : null;
}

/**
 * Presents review actions solely from the server's review authority. Legacy
 * diagnostics remain explanatory and must not remove a server-offered Keep.
 */
export function generationReviewPresentation(review: unknown, _diagnostic?: unknown, detail?: unknown): GenerationReviewPresentation {
  const summary = generationReviewSummarySchema.safeParse(review);
  if (!summary.success) {
    return {
      state: "unsupported",
      message: "This generation review needs a newer client before a decision can be made.",
      canKeep: false,
      canRetry: false,
      canRepairFormat: false,
      keepDescription: "Keep is unavailable until the saved review can be verified.",
      retryDescription: "Reload the generation status for safe recovery guidance.",
      repairDescription: null,
      repairPlanHash: null,
      retryFailure: null
    };
  }
  const parsedDetail = generationReviewDetailSchema.safeParse(detail);
  const matchesDetail = parsedDetail.success
    && parsedDetail.data.reviewId === summary.data.reviewId
    && parsedDetail.data.revision === summary.data.revision;
  const fallbackMessage = summary.data.reasons.includes("invalid_structure")
    ? "The candidate does not meet the required story structure."
    : "This turn needs your review.";
  const technical = summary.data.technicalDiagnostic;
  const technicalMessage = technical?.state === "retrying"
    ? "Retrying continuity review"
    : technical?.category === "output_limit"
      ? "Continuity review reached its output limit. Your story is saved."
      : technical ? "Continuity review remains incomplete. Your story is saved." : null;
  return {
    state: "review",
    message: technicalMessage ?? fallbackMessage,
    canKeep: summary.data.canKeep,
    canRetry: summary.data.canRetry,
    canRepairFormat: summary.data.version === 2 && summary.data.canRepairFormat,
    keepDescription: summary.data.candidateScope === "main"
      ? "Keep this text and finish the turn; normal event content may still be added."
      : "Keep this saved turn exactly as reviewed.",
    retryDescription: technical
      ? "Retry the continuity review; your saved story candidate will be reviewed again."
      : summary.data.version === 2 && summary.data.canRepairFormat
      ? "Retry replaces this candidate with a new generation."
      : matchesDetail ? parsedDetail.data.retryDescription : "Retry this generation stage.",
    repairDescription: summary.data.version === 2 && summary.data.formatRepair !== null
      ? summary.data.formatRepair.description : null,
    repairPlanHash: summary.data.version === 2 && summary.data.formatRepair !== null
      ? summary.data.formatRepair.planHash : null,
    retryFailure: matchesDetail ? parsedDetail.data.retryFailure : null
  };
}

/** Fixed public status text for an automatic continuity-review fallback. */
export function generationReviewTechnicalDiagnosticMessage(value: unknown): string | null {
  const parsed = generationReviewTechnicalDiagnosticSchema.safeParse(value);
  if (!parsed.success) return null;
  if (parsed.data.state === "retrying") return "Retrying continuity review";
  return parsed.data.category === "output_limit"
    ? "Continuity review reached its output limit. Your story is saved."
    : "Continuity review remains incomplete. Your story is saved.";
}

/**
 * Presents only the allowlisted diagnostic projection. The detail strings are
 * deliberately derived from fixed labels and numeric counts, never persisted
 * prompt text, source IDs, excerpts, or provider errors.
 */
export function generationDiagnosticPresentation(value: unknown): GenerationDiagnosticPresentation {
  const diagnostic = projectSafeGenerationDiagnostic(value);
  if (!diagnostic) return {
    message: "Generation needs attention. Reload its status before choosing a recovery action.",
    retryable: false,
    details: []
  };
  const guidance = recoveryGuidanceFor(diagnostic);
  const details: string[] = [];
  if (diagnostic.code === "context_evidence_omitted") {
    details.push("Some optional story evidence was omitted to fit the current context.");
  }
  if (diagnostic.protocolIdentity) details.push(`Prompt protocol: ${diagnostic.protocolIdentity}.`);
  if (diagnostic.policyIdentity) details.push(`Story Memory policy: ${diagnostic.policyIdentity}.`);
  if (diagnostic.queryVariantCount !== undefined) details.push(`Context queries: ${diagnostic.queryVariantCount}.`);
  const counts = diagnostic.counts;
  if (counts?.recentTurnsTarget !== undefined && counts.recentTurnsIncluded !== undefined) {
    details.push(`Recent turns: ${counts.recentTurnsIncluded} of ${counts.recentTurnsTarget} included.`);
  }
  if (counts?.optionalEvidenceOmitted) details.push(`Optional evidence: ${counts.optionalEvidenceOmitted} omitted.`);
  if (counts?.worldReferencesIncluded !== undefined || counts?.worldReferencesOmitted !== undefined) {
    details.push(`World references: ${counts.worldReferencesIncluded ?? 0} included, ${counts.worldReferencesOmitted ?? 0} omitted.`);
  }
  if (counts?.excerptsComplete !== undefined || counts?.excerptsPartial !== undefined) {
    details.push(`Historical excerpts: ${counts.excerptsComplete ?? 0} complete, ${counts.excerptsPartial ?? 0} limited.`);
  }
  if (counts?.sourceValidationFailures) details.push(`Source validation: ${counts.sourceValidationFailures} issue${counts.sourceValidationFailures === 1 ? "" : "s"}.`);
  if (counts?.duplicateSources) details.push(`Duplicate sources omitted: ${counts.duplicateSources}.`);
  if (diagnostic.reasonCodes?.length) details.push(`Context limits: ${diagnostic.reasonCodes.join(", ")}.`);
  if (diagnostic.protectedComponents) {
    const labels: Readonly<Record<keyof typeof diagnostic.protectedComponents, string>> = {
      rules: "rules", world_canon: "world canon", character_profile: "character profile",
      current_state: "current state", current_scene: "current scene", direction: "direction"
    };
    const estimates = (Object.entries(diagnostic.protectedComponents) as Array<[keyof typeof diagnostic.protectedComponents, number | undefined]>)
      .filter((entry): entry is [keyof typeof diagnostic.protectedComponents, number] => entry[1] !== undefined)
      .map(([key, value]) => `${labels[key]} ${value}`);
    if (estimates.length) details.push(`Protected context estimates: ${estimates.join(", ")}.`);
  }
  if (diagnostic.review) {
    const reviewDetail = diagnostic.review.status === "passed"
      ? "Continuity review passed for the supplied scope only."
      : diagnostic.review.status === "observed"
        ? "Continuity review was observed; it did not block this generation."
        : diagnostic.review.status === "off"
          ? "Continuity review was off."
          : diagnostic.review.status === "conflict"
            ? "Continuity review found a conflict in the supplied scope."
            : diagnostic.review.status === "uncertain"
              ? "Continuity review is uncertain; it was not a full-history pass."
              : "Continuity review was unavailable; no pass was recorded.";
    details.push(reviewDetail);
    if (diagnostic.review.automaticRepair === "consumed") details.push("The one automatic repair attempt was already used.");
    if (diagnostic.review.automaticRepair === "unavailable") details.push("Automatic repair was unavailable for this generation.");
  }
  return {
    message: diagnostic.code === "context_evidence_omitted"
      ? "Some optional story evidence was omitted to fit the current context."
      : guidance.message,
    retryable: guidance.retryable,
    ...(guidance.discardLabel ? { discardLabel: guidance.discardLabel } : {}),
    details
  };
}

/**
 * Renders the finite saved job projection without treating a recorded
 * invocation as the policy of every operation in the job.
 */
export function generationResponseFormatPresentation(value: unknown): GenerationResponseFormatPresentation | null {
  const parsed = generationResponseFormatProjectionSchema.safeParse(value);
  if (!parsed.success) return null;
  const format = parsed.data;
  const policyLabels: Readonly<Record<string, string>> = {
    legacy: "Legacy",
    auto: "Auto",
    required: "Required",
    unknown: "Unknown"
  };
  const heading = `Saved response format: ${policyLabels[format.savedPolicy] ?? "Unknown"}`;
  const operation = format.operation === "story"
    ? "story"
    : format.operation === "choices"
      ? "choices"
      : format.operation === "continuity_review"
        ? "continuity review"
        : null;
  const modeLabels: Readonly<Record<string, string>> = {
    legacy: "Legacy JSON",
    json_object: "JSON object",
    json_schema: "Verified schema",
    unavailable: "Unavailable",
    unknown: "Unknown"
  };
  const mode = format.version === 2 && format.effectiveMode === "json_schema"
    ? format.assurance === "trusted_preset" ? "Trusted preset schema"
      : format.assurance === "verified_model" ? "Verified Model schema"
        : "Schema (assurance unknown)"
    : modeLabels[format.effectiveMode] ?? "Unknown";
  const details = [
    operation === null
      ? `Effective mode: ${mode}.`
      : `Effective mode: ${mode} for the saved ${operation} operation.`
  ];
  if (format.version === 2) {
    const requested = format.requestedSelection;
    details.push(requested === null
      ? "Requested selection: Unknown."
      : requested.kind === "model"
        ? `Requested selection: Model ${requested.modelId}.`
        : `Requested selection: Preset ${requested.slug}.`);
    const actual = format.actualServedIdentity;
    details.push(`Actual served model: ${actual.status === "known" && actual.model !== null ? actual.model : "Unknown"}.`);
    details.push(`Actual provider route: ${actual.status === "known" && actual.providerRoute !== null ? actual.providerRoute : "Unknown"}.`);
  }
  if (format.usageReported === false) details.push("Token usage was not reported.");
  const routing = format.manifestRouting;
  if (routing) {
    if (format.version === 1) {
      details.push(`Actual served model: ${format.returnedModel ?? "Unknown"}.`);
      details.push(`Actual provider route: ${format.returnedRoute ?? "Unknown"}.`);
    }
    if (routing.tier) details.push(`Manifest tier: ${routing.tier}.`);
    if (routing.fallbackExhausted) details.push("Manifest exhausted all fallback models.");
    else if (routing.fallbackIndex !== undefined || routing.fallbackFrom) {
      const position = routing.fallbackIndex === undefined ? "" : " " + (routing.fallbackIndex + 1);
      const origin = routing.fallbackFrom ? " from " + routing.fallbackFrom : "";
      details.push(`Fallback${position}${origin}.`);
    }
  }
  if (format.preflightDiagnostic === "unsupported_adapter") {
    details.push("The saved provider adapter does not support response formats. Review the provider settings before starting a new generation.");
  } else if (format.preflight === "unavailable") {
    details.push("The saved response-format preflight is unavailable. Review the provider settings before starting a new generation.");
  } else if (format.preflight === "identity_mismatch") {
    details.push("The saved provider identity no longer matches this job. Review the provider settings before starting a new generation.");
  } else if (format.diagnosticCode === "provider_schema_unsupported") {
    details.push("The provider does not support the saved response schema. Review the provider settings before starting a new generation.");
  } else if (format.diagnosticCode === "provider_schema_invalid") {
    details.push("The saved response schema was rejected as invalid. Review the provider settings before starting a new generation.");
  } else if (format.diagnosticCode === "provider_route_unavailable") {
    details.push("The saved provider route is unavailable. Review the provider settings before starting a new generation.");
  } else if (format.diagnosticCode === "provider_refusal") {
    details.push("The provider refused the request under the saved response format. Review the provider settings before starting a new generation.");
  }
  details.push("Historical jobs keep their saved response-format selection.");
  return {
    heading,
    details,
    ...(format.preflight === "identity_mismatch" ? { recovery: recoveryGuidanceByAction.discard_and_reenqueue } : {}),
    retryable: format.preflight !== "unavailable" && format.preflight !== "identity_mismatch"
      && format.preflightDiagnostic === null && format.diagnosticCode === null
  };
}

/** Advisory copy only; a browser clock never changes generation authority. */
export function generationProviderFailurePresentation(value: unknown, nowMs: number, time: {
  parseTimestamp(value: string): number;
  formatTimestamp(value: string): string;
}): { details: readonly string[]; retryAt: string | null } | null {
  const parsed = providerFailureProjectionSchema.safeParse(value);
  if (!parsed.success) return null;
  const failure = parsed.data;
  const details: string[] = [];
  if (failure.manifestCode) {
    const code = failure.manifestCode;
    const guidance = code === "M203" ? " Too many requests are in progress. Wait for some to finish."
      : code === "M201" ? " The gateway request rate was exceeded."
      : code === "M202" ? " Too many requests came from this IP address."
      : code === "M302" ? " Refresh the model list with the same harness key."
      : code === "fallback_exhausted" ? " All configured fallback routes failed."
      : "";
    details.push("Manifest " + code + "." + guidance);
  } else if (failure.reason === "rate_limit") {
    details.push(failure.limitSource === "upstream_provider" || failure.limitSource === "upstream_provider_shared_pool"
      ? "An upstream provider reported a rate limit."
      : failure.limitSource === "unknown"
        ? "The provider did not identify which limit was reached."
        : "OpenRouter reported a platform limit.");
  }
  if (failure.retryAt !== null) {
    details.push(time.parseTimestamp(failure.retryAt) <= nowMs
      ? "The suggested wait has elapsed; you can retry."
      : `Provider suggested retry time: ${time.formatTimestamp(failure.retryAt)}.`);
  }
  return { details, retryAt: failure.retryAt };
}

export function copyOperation(value: GenerationOperation): GenerationOperation {
  return value.operationKind === "append"
    ? { operationKind: "append", replacementTurnId: null }
    : { operationKind: "replace_latest", replacementTurnId: value.replacementTurnId };
}

export function copySnapshot(snapshot: GenerationStreamSnapshot): GenerationStreamSnapshot {
  return snapshot.operationKind === "append"
    ? {
        id: snapshot.id,
        campaignId: snapshot.campaignId,
        expectedTurnNumber: snapshot.expectedTurnNumber,
        status: snapshot.status,
        action: snapshot.action,
        operationKind: "append",
        replacementTurnId: null,
        attempts: snapshot.attempts,
        partialNarration: snapshot.partialNarration,
        resultTurnId: snapshot.resultTurnId,
        errorCode: snapshot.errorCode,
        errorMessage: snapshot.errorMessage,
        ...(snapshot.failureDiagnostic === undefined ? {} : { failureDiagnostic: snapshot.failureDiagnostic ? copyValue(snapshot.failureDiagnostic) : null }),
        ...(snapshot.diagnostic === undefined ? {} : { diagnostic: snapshot.diagnostic }),
        ...(snapshot.review === undefined ? {} : { review: snapshot.review }),
        ...(snapshot.continuityReviewDiagnostic === undefined ? {} : { continuityReviewDiagnostic: snapshot.continuityReviewDiagnostic }),
        ...(snapshot.responseFormat === undefined ? {} : { responseFormat: snapshot.responseFormat })
      }
    : {
        id: snapshot.id,
        campaignId: snapshot.campaignId,
        expectedTurnNumber: snapshot.expectedTurnNumber,
        status: snapshot.status,
        action: snapshot.action,
        operationKind: "replace_latest",
        replacementTurnId: snapshot.replacementTurnId,
        attempts: snapshot.attempts,
        partialNarration: snapshot.partialNarration,
        resultTurnId: snapshot.resultTurnId,
        errorCode: snapshot.errorCode,
        errorMessage: snapshot.errorMessage,
        ...(snapshot.failureDiagnostic === undefined ? {} : { failureDiagnostic: snapshot.failureDiagnostic ? copyValue(snapshot.failureDiagnostic) : null }),
        ...(snapshot.diagnostic === undefined ? {} : { diagnostic: snapshot.diagnostic }),
        ...(snapshot.review === undefined ? {} : { review: snapshot.review }),
        ...(snapshot.continuityReviewDiagnostic === undefined ? {} : { continuityReviewDiagnostic: snapshot.continuityReviewDiagnostic }),
        ...(snapshot.responseFormat === undefined ? {} : { responseFormat: snapshot.responseFormat })
      };
}

export function turnFromGenerationResult(result: GenerationResult): TurnSummary {
  return {
    id: result.resultTurnId,
    turnNumber: result.turnNumber,
    action: result.action,
    inputMode: result.inputMode,
    inputModeSource: result.inputModeSource,
    narration: result.narration,
    choices: [...result.choices],
    customActionSuggestion: result.customActionSuggestion,
    imagePrompt: result.imagePrompt,
    imageUrl: null,
    acceptedAt: result.acceptedAt,
    chronicleRetrieval: copyValue(result.chronicleRetrieval),
    reportedCost: copyValue(result.reportedCost),
    ...(result.pointOfViewCharacterId === undefined ? {} : { pointOfViewCharacterId: result.pointOfViewCharacterId })
  };
}

export function copyStateSnapshot(snapshot: Record<string, unknown>): Record<string, unknown> {
  return copyValue(snapshot);
}

export function safeFailureMessage(error: Error): string {
  return error instanceof NexusApiError || error instanceof ApiContractError
    ? error.message
    : GENERIC_FAILURE_MESSAGE;
}

export function safeUnavailableError(error: Error): SafeUnavailableError {
  if (error instanceof NexusApiError || error instanceof ApiContractError) {
    return { message: error.message, correlationId: error.correlationId };
  }
  return { message: GENERIC_UNAVAILABLE_MESSAGE, correlationId: null };
}

function copyValue<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => copyValue(item)) as T;
  if (value !== null && typeof value === "object") {
    const copied: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copied[key] = copyValue(item);
    return copied as T;
  }
  return value;
}
