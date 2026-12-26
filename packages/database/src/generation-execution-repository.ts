import { manifestRoutingSchema } from "../../contracts/src/manifest-routing.js";
import { logger } from "../../logger/src/index.js";
import { campaignCharacterTracking, recordAcceptedTurnCastMentions } from "./campaign-cast-mentions.js";
import type { CharacterTrackingInstallation, CharacterTrackingSetting } from "../../contracts/src/campaign-character-settings.js";
import { captureGenerationActivity } from "./generation-activity.js";
import { STORY_CONTEXT_BUDGET_TOKEN_VALUES } from "../../contracts/src/story-settings.js";
import { applyCastBoundaryChange } from "./campaign-cast-lifecycle.js";
import { ensureStartingCharacterCastRow } from "./campaign-cast-repository.js";
import { assertPointOfViewCharacter, POINT_OF_VIEW_UNAVAILABLE_MESSAGE, PointOfViewError, pointOfViewRecoveryMetadata } from "./point-of-view-repository.js";
import { enqueueCastDiscoveryWithClient, type CastDiscoveryExecution, type CastStoryFallback, type CastTrackingExecution } from "./campaign-cast-job-repository.js";
import { assertContinuityReviewCommit, assertGenerationReviewAcceptance, bindManifestToProducingRequest, validatedChoiceRequestHashes, continuityReviewCheckpointSchema, continuityReviewReservationId, type ContinuityReviewCheckpoint } from "../../application/src/memory/continuity-review-checkpoint.js";
import { generationReviewCheckpointSchema, generationReviewFindingsHash, type GenerationReviewCheckpoint } from "../../application/src/generation/review-checkpoint.js";
import type { GenerationFailureDiagnostic } from "../../contracts/src/generation-review.js";
import { storyMemoryPolicySnapshotSchema, castContextVersionForProtocol, type StoryMemoryPolicySnapshot } from "../../contracts/src/story-memory-policy.js";
import { assertContinuityReviewPromptSnapshot } from "../../contracts/src/prompt-library.js";
import { sha256Hex } from "../../contracts/src/hash.js";
import { responseFormatDiagnosticCodeSchema, responseInvocationKeySchema, type ResponseInvocationKeyV2 } from "../../contracts/src/text-response-format.js";
import {
  readFrozenResponseContracts,
  readFrozenResponseContractsVersioned,
  readQueuedResponsePolicy,
  readQueuedResponsePolicyVersioned,
  queuedResponsePolicyHash,
  queuedResponsePolicyVersionedHash,
  readAttemptResponseContractAudit,
  readAttemptResponseContractAuditV2,
  readResponseContractInvocationAudit,
  readResponseContractInvocationAuditVersioned,
  responseContractInvocationAuditId,
  responseContractInvocationAuditIdV2,
  responseContractInvocationLedgerLimitV2,
  sceneCoverageReplayCheckpointSchema,
  responseContractOperationV2MatchesInvocation,
  responseContractOperationSchema,
  bindFrozenResponseContractInvocationV2,
  assertDirectResponseContractRouteBasisAuthority,
  assertPresetResponseContractRouteBasisAuthority,
  assertFrozenPresetResponseContractRouteBasisAuthority,
  type AttemptResponseContractAudit,
  type AttemptResponseContractAuditV2,
  type FrozenResponseContracts,
  type FrozenResponseContractsV2,
  type FrozenResponseContractsVersioned,
  type QueuedResponsePolicy,
  type QueuedResponsePolicyVersioned,
  type ResponseInvocationKey,
  type ResponseContractInvocationAudit,
  type ResponseContractInvocationAuditV2,
  type ResponseContractInvocationAuditVersioned,
  type ResponseContractOperation,
  type ResponseContractOperationV2,
  type SceneCoverageReplayCheckpoint
} from "../../contracts/src/generation-response-contract.js";
import { canonicalEvidenceJson, historyCoverageDiagnosticsSchema, type GenerationEvidenceManifest } from "../../application/src/memory/generation-context.js";
import { projectSafeGenerationDiagnostic, type SafeGenerationDiagnostic } from "../../contracts/src/story-prompt.js";
import type {
  CampaignWorldVersionMemoryScope,
  ClaimedGeneration,
  GenerationClaimRepository,
  GenerationExecutionRequest,
  IllustrationGenerationTransactionPort,
  MemoryGenerationTransactionPort
} from "../../application/src/index.js";
import {
  pendingEventTriggerSchema,
  playerEventTriggerSchema,
  playerRpgStatSchema,
  storyTurnOutputSchema,
  type PlayerEventTrigger,
  type PlayerRpgStat,
  type StoryTurnOutput
} from "../../contracts/src/generation.js";
import {
  chronicleRetrievalAuditSchema,
  type ChronicleRetrievalAudit,
  type MemoryContextQuery
} from "../../contracts/src/memory.js";
import type { PromptSnapshot } from "../../contracts/src/prompt-library.js";
import {
  generationPolicyRequiresProtocolUpgrade,
  generationPolicySnapshotSchema,
  storytellerTrackersInactive,
  type GenerationPolicySnapshot
} from "../../contracts/src/campaign-generation-policy.js";
import type { StoryLengthProfile } from "../../contracts/src/story-settings.js";
import {
  applyTriggerHits,
  buildTurnFictionMemory,
  type ActivatedEvent,
  type PrivateRollResolution,
  type ProviderResult
} from "../../story-engine/src/index.js";
import { mechanicsLeakFields } from "../../story-engine/src/output.js";
import {
  buildScopedEntityCatalog,
  applyCampaignTrackerUpdates,
  resolveEntityMetadata,
  stableStringify,
  sha256
} from "../../domain/src/index.js";
import {
  assertGenerationBaseIdentityRecentWindowCompatibility,
  assertGenerationPointOfViewMarkers,
  generationJobNeedsNewerBinary,
  isGenerationBaseIdentityV5,
  hasGenerationCharacterAuthority,
  readFrozenContextLayout,
  readFrozenHistoryRevision,
  readFrozenDialectRevision,
  readFrozenCacheMarkerModel,
  readFrozenChatCompletions,
  readFrozenReasoningEffort,
  readFrozenPromptCacheLifetime,
  readFrozenGenerationPointOfView,
  readGenerationBaseIdentity
} from "../../application/src/memory/generation-context.js";
import {
  resolveGenerationAuthoritySnapshot,
  type GenerationBaseIdentity
} from "./generation-authority.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";
import { readStartingProfile } from "./starting-profile-repository.js";
import { normalizeCampaignEventTriggers } from "../../contracts/src/campaign-event-triggers.js";
import { withTransaction } from "./pool.js";
import { closeIllustrationsOfGeneration } from "./unaccepted-illustrations.js";
import { deriveTextExecutionPlan, textExecutionPlanSchema, textExecutionRouteBasisSchema, type TextExecutionPlan, type TextExecutionRouteBasis } from "../../contracts/src/text-execution-plan.js";
import type { AuxiliaryChoiceRepair, AuxiliaryTextExecutionSnapshot } from "../../contracts/src/auxiliary-text-execution.js";
import { continuityReviewExecutionSnapshotSchema, type ContinuityReviewExecutionSnapshot } from "../../contracts/src/continuity-review-execution.js";
import { stableJsonHash } from "../../contracts/src/provider-output-schema.js";

function storedJobTrackersInactive(value: unknown): boolean {
  const parsed = value === null || value === undefined ? null : generationPolicySnapshotSchema.safeParse(value);
  return storytellerTrackersInactive(parsed?.success === true ? parsed.data : null);
}

async function enqueueChunkIndexBestEffort(
  client: DatabaseClient,
  memory: MemoryGenerationTransactionPort,
  scope: CampaignWorldVersionMemoryScope,
): Promise<void> {
  await client.query("SAVEPOINT accepted_turn_chunk_enqueue");
  try {
    await memory.enqueueChunkIndex(client, scope);
    await client.query("RELEASE SAVEPOINT accepted_turn_chunk_enqueue");
  } catch {
    await client.query("ROLLBACK TO SAVEPOINT accepted_turn_chunk_enqueue");
    await client.query("RELEASE SAVEPOINT accepted_turn_chunk_enqueue");
  }
}

function json(value: unknown): string {
  return JSON.stringify(value ?? null);
}

/** Shared durable v1/v2 invocation budget; exhaustion is intentionally fail-closed. */
const responseContractInvocationLedgerLimit = responseContractInvocationLedgerLimitV2;

/**
 * Exact provider-request evidence is persisted for every new response-contract
 * failure. This is a UTF-16 character ceiling, matching JavaScript string
 * length and the repository validation applied after PostgreSQL retrieval; it
 * is deliberately not a UTF-8 byte transport limit. Historical requests do
 * not use this new evidence path.
 * Allow eight characters per token at the largest supported context setting
 * (currently 4m tokens / 32m characters), including serialization headroom.
 * This is a storage safeguard, not a tokenizer conversion; the independent
 * provider token budget must still pass.
 */
export const responseContractPreparedFailureRequestBodyCharacterLimit = Math.max(...STORY_CONTEXT_BUDGET_TOKEN_VALUES) * 8;

type PreparedResponseFailureEvidence = NonNullable<GenerationOrchestrationState["preparedResponseFailures"]>[number];

function preparedResponseFailures(value: unknown, ledger: readonly ResponseContractInvocationAuditVersioned[] | undefined): readonly PreparedResponseFailureEvidence[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > responseContractInvocationLedgerLimit || !ledger) throw new Error("Prepared response failure evidence is invalid.");
  const ids = new Set<string>();
  return value.map((entry) => {
    if (!entry || typeof entry !== "object") throw new Error("Prepared response failure evidence is invalid.");
    const item = entry as PreparedResponseFailureEvidence;
    if ((item.version !== 1 && item.version !== 2) || typeof item.invocationId !== "string" || ids.has(item.invocationId)
      || typeof item.requestBody !== "string" || item.requestBody.length > responseContractPreparedFailureRequestBodyCharacterLimit
      || typeof item.requestPayloadHash !== "string" || item.requestPayloadHash !== sha256Hex(item.requestBody)
      || !(item.responseId === null || typeof item.responseId === "string" && item.responseId.length <= 256)
      || typeof item.partialContent !== "string" || item.partialContent.length > 1_000_000 || typeof item.partialContentTruncated !== "boolean"
      || !(item.returnedModel === null || typeof item.returnedModel === "string" && item.returnedModel.length <= 256)
      || !(item.returnedProviderRoute === null || typeof item.returnedProviderRoute === "string" && item.returnedProviderRoute.length <= 256)
      || !(item.diagnosticCode === null || responseFormatDiagnosticCodeSchema.safeParse(item.diagnosticCode).success)
      || !ledger.some((audit) => audit.version === item.version && audit.id === item.invocationId
        && (audit.requestPayloadHash === item.requestPayloadHash || audit.response?.physicalRequestPayloadHash === item.requestPayloadHash)
        && (audit.status === "dispatched" || audit.status === "completed"))) throw new Error("Prepared response failure evidence is invalid.");
    ids.add(item.invocationId);
    return item;
  });
}

function responseContractInvocations(value: unknown): readonly ResponseContractInvocationAuditVersioned[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > responseContractInvocationLedgerLimit) throw new Error("Response-contract invocation ledger is invalid.");
  const ids = new Set<string>();
  return value.map((candidate) => {
    const item = readResponseContractInvocationAuditVersioned(candidate);
    if (ids.has(item.id)) throw new Error("Response-contract invocation ledger is invalid.");
    ids.add(item.id);
    return item;
  });
}

async function completedReviewerPhysicalAttempt(
  client: DatabaseClient,
  scope: Readonly<{ jobId: string; ownerUserId: string }>,
  value: GenerationOrchestrationState
): Promise<boolean> {
  const review = continuityReviewCheckpointSchema.safeParse(value.continuityReview);
  const reviewer = continuityReviewExecutionSnapshotSchema.safeParse(value.continuityReviewExecution);
  if (!review.success || review.data.version !== 2 || !reviewer.success || !reviewer.data.enabled || !reviewer.data.primary
    || review.data.status !== "completed" || !review.data.reviewRequestHash
    || review.data.binding.reviewerExecutionSnapshotHash !== reviewer.data.snapshotHash) return false;
  const durableAttempt = review.data.attempts?.at(-1);
  if (durableAttempt?.reservationStatus === "dispatched" && durableAttempt.outcome === null
    && review.data.outcome?.kind === "technical_failure") return true;
  if (durableAttempt && (durableAttempt.reservationStatus !== "completed" || durableAttempt.requestHash !== review.data.reviewRequestHash
    || durableAttempt.outcome?.kind !== review.data.outcome?.kind)) return false;
  // Task 3 checkpoints have no durable attempt list; retain their frozen
  // primary attestation semantics. Task 4 checkpoints bind the active route.
  const routeName = durableAttempt?.route ?? "primary";
  const route = routeName === "fallback" ? reviewer.data.fallback : reviewer.data.primary;
  if (!route) return false;
  const contract = route.responseContracts.contracts["continuity_review:nonstream"];
  if (!contract || contract.operation !== "continuity_review" || contract.streaming) return false;
  const result = await client.query<{
    planHash: string; requestedModel: string; requestedPresetSlug: string | null; requestedPresetVersionId: string | null;
    requestedPresetConfigHash: string | null; requestPayloadHash: string; requestBody: string; status: string;
    outcome: string | null; failureReason: string | null; emittedOutput: boolean;
  }>(`SELECT plan_hash AS "planHash",requested_model AS "requestedModel",
              requested_preset_slug AS "requestedPresetSlug",requested_preset_version_id AS "requestedPresetVersionId",
              requested_preset_config_hash AS "requestedPresetConfigHash",request_payload_hash AS "requestPayloadHash",
              request_body AS "requestBody",status,outcome,failure_reason AS "failureReason",emitted_output AS "emittedOutput"
       FROM prepared_text_physical_attempts
      WHERE owner_user_id=$1 AND logical_kind='story' AND logical_reservation->>'generationJobId'=$2
        AND logical_reservation->>'invocationId'=$3`, [
    scope.ownerUserId, scope.jobId, continuityReviewReservationId(routeName, review.data.bindingHash, review.data.cycleId)
  ]);
  const attempt = result.rows[0];
  const semanticOutcome = review.data.verdict !== "unavailable";
  const technicalFailure = review.data.outcome?.kind === "technical_failure" ? review.data.outcome : null;
  const physicalOutcomeMatches = semanticOutcome
    ? attempt?.outcome === "succeeded" && attempt.emittedOutput
    : technicalFailure !== null && (
      ((technicalFailure.failure === "output_limit" || technicalFailure.failure === "invalid_output")
        && attempt?.outcome === "succeeded")
      || (technicalFailure.failure === "evidence_unavailable"
        && attempt?.outcome === "succeeded" && attempt.emittedOutput)
      || (technicalFailure.failure === "provider_timeout"
        && attempt?.outcome === "failed" && attempt.failureReason === "deadline")
      || (technicalFailure.failure === "provider_failed"
        && attempt?.outcome === "failed" && attempt.failureReason !== "deadline")
    );
  if (!attempt || result.rows.length !== 1 || attempt.status !== "completed" || !physicalOutcomeMatches
    || attempt.requestPayloadHash !== review.data.reviewRequestHash
    || attempt.requestPayloadHash !== sha256Hex(attempt.requestBody)
    || attempt.requestedModel !== route.routeBasis.candidates[0]?.modelId
    || (durableAttempt !== undefined && attempt.planHash !== durableAttempt.routePlanHash)) return false;
  const preset = route.routeBasis.preset;
  if (preset
    ? attempt.requestedPresetSlug !== preset.slug || attempt.requestedPresetVersionId !== preset.versionId || attempt.requestedPresetConfigHash !== preset.configHash
    : attempt.requestedPresetSlug !== null || attempt.requestedPresetVersionId !== null || attempt.requestedPresetConfigHash !== null) return false;
  try {
    const wire = JSON.parse(attempt.requestBody) as {
      system?: string | { type: string; text: string }[];
      output_config?: { format?: { type?: string; schema?: unknown } };
      messages?: Array<{ role?: unknown; content?: unknown }>;
      response_format?: { type?: unknown; json_schema?: { name?: unknown; strict?: unknown; schema?: unknown } };
    };
    if (route.providerType === "anthropic") {
      const system = wire.system;
      const prompt = typeof system === "string" ? system
        : Array.isArray(system) && system.length === 1 && system[0]?.type === "text" ? system[0].text : undefined;
      const format = wire.output_config?.format;
      return typeof prompt === "string" && attempt.planHash === deriveTextExecutionPlan(route.routeBasis, prompt).planHash
        && contract.mode === "json_schema" && format?.type === "json_schema" && stableJsonHash(format.schema) === contract.schemaHash;
    }
    const systemPrompt = wire.messages?.find((message) => message?.role === "system")?.content;
    if (typeof systemPrompt !== "string") return false;
    const prefix = route.routeBasis.presetSystemPrompt ? `${route.routeBasis.presetSystemPrompt}\n\n` : "";
    const operationPrompt = prefix && systemPrompt.startsWith(prefix) ? systemPrompt.slice(prefix.length) : systemPrompt;
    if (attempt.planHash !== deriveTextExecutionPlan(route.routeBasis, operationPrompt).planHash) return false;
    if (contract.mode === "json_schema") {
      const format = wire.response_format;
      if (format?.type !== "json_schema" || format.json_schema?.name !== contract.schemaName || format.json_schema?.strict !== true
        || stableJsonHash(format.json_schema?.schema) !== contract.schemaHash) return false;
    } else if (wire.response_format?.type !== "json_object") return false;
  } catch { return false; }
  return true;
}

async function responseContractState(
  client: DatabaseClient,
  scope: Readonly<{ jobId: string; ownerUserId: string }>,
  value: GenerationOrchestrationState
): Promise<void> {
  const { jobId } = scope;
  try {
  if (value.textExecutionRouteBasis !== undefined && !readTextExecutionRouteBasis(value.textExecutionRouteBasis)) {
    throw new Error(`Generation ${jobId} has an invalid frozen text execution route basis.`);
  }
  if (value.continuityReviewExecution !== undefined) continuityReviewExecutionSnapshotSchema.parse(value.continuityReviewExecution);
  if (value.textExecutionPlan !== undefined && !readTextExecutionPlan(value.textExecutionPlan)) {
    throw new Error(`Generation ${jobId} has an invalid frozen text execution plan.`);
  }
  const queued = readQueuedResponsePolicyVersioned(value.queuedResponsePolicy);
  const frozen = readFrozenResponseContractsVersioned(value.frozenResponseContracts);
  const ledger = responseContractInvocations(value.responseContractInvocations);
  const v1Ledger = ledger?.every((entry) => entry.version === 1)
    ? ledger.filter((entry): entry is ResponseContractInvocationAudit => entry.version === 1)
    : undefined;
  const failures = preparedResponseFailures(value.preparedResponseFailures, ledger);
  if (frozen && (!queued || frozen.version !== queued.version
    || queuedResponsePolicyVersionedHash(queued) !== queuedResponsePolicyVersionedHash(frozen.queuedPolicy))) {
    throw new Error("Frozen response contract does not match the queued policy.");
  }
  if (queued?.version === 2 && queued.authority.kind === "preset_trusted") {
    assertPresetResponseContractRouteBasisAuthority(queued, value.textExecutionRouteBasis);
    if (frozen?.version === 2) assertFrozenPresetResponseContractRouteBasisAuthority(frozen, value.textExecutionRouteBasis);
  }
  if (queued?.version === 2 && queued.authority.kind === "model_verified") {
    if (value.textExecutionRouteBasis !== undefined) {
      assertDirectResponseContractRouteBasisAuthority(queued, value.textExecutionRouteBasis);
    } else if (queued.authority.routeBasisHash !== undefined) {
      throw new Error("Direct response-contract route basis is missing.");
    }
  }
  if (ledger && !frozen) throw new Error("Response-contract invocation ledger requires a frozen contract.");
  if (failures && !frozen) throw new Error("Prepared response failure evidence requires a frozen contract.");
  if (frozen?.version === 2) {
    if (ledger?.some((entry) => entry.version !== 2)) throw new Error("V2 response-contract invocation ledger mixes versions.");
    for (const entry of ledger ?? []) {
      if (entry.version !== 2 || !auditMatchesFrozenInvocationV2(frozen, entry.invocationKey, entry.request)
        || !responseContractOperationV2MatchesInvocation(entry.operation, entry.invocationKey)
        || entry.id !== responseContractInvocationAuditIdV2(jobId, entry.logicalAttemptId, entry.invocationKey, entry.operation, entry.requestPayloadHash)
        || entry.request.returnedModel !== null || entry.request.returnedProviderRoute !== null || entry.request.diagnosticCode !== null) {
        throw new Error("V2 response-contract invocation ledger is inconsistent with its frozen contract.");
      }
    }
    const entries = (ledger ?? []).filter((entry): entry is ResponseContractInvocationAuditV2 => entry.version === 2);
    const completedFor = (requestPayloadHash: unknown, operations: readonly ResponseContractOperationV2[]) =>
      typeof requestPayloadHash === "string" && entries.some((entry) => entry.status === "completed"
        && (entry.response?.physicalRequestPayloadHash ?? entry.requestPayloadHash) === requestPayloadHash
        && operations.includes(entry.operation));
    if (value.primaryResult && !completedFor(value.primaryResult.requestPayloadHash, ["story_generation"])) throw new Error("Primary response checkpoint has no completed v2 invocation.");
    if (value.validatedMainDraft && !completedFor(value.validatedMainDraft.requestPayloadHash, ["story_generation", "story_recovery", "scene_coverage_rewrite", "story_continuity_repair"])) throw new Error("Validated draft checkpoint has no completed v2 invocation.");
    if (value.choiceRepair && !completedFor(value.choiceRepair.originalRequestPayloadHash, ["story_generation", "story_recovery"])) throw new Error("Choice repair original checkpoint has no completed v2 invocation.");
    if (value.choiceRepair?.status === "validated" && !completedFor(value.choiceRepair.repairRequestPayloadHash, ["story_choice_repair"])) throw new Error("Choice repair checkpoint has no completed v2 invocation.");
    if (value.extension && !completedFor(value.extension.producingRequestPayloadHash, [value.extension.producingOperation])) throw new Error("Extension checkpoint has no completed v2 invocation.");
    if (value.semanticRepair?.status === "validated" && !completedFor(value.semanticRepair.repairRequestPayloadHash, ["story_continuity_repair"])) throw new Error("Semantic repair checkpoint has no completed v2 invocation.");
    if (value.sceneCoverageRepair?.status === "validated" && !completedFor(value.sceneCoverageRepair.repairRequestPayloadHash, ["scene_coverage_rewrite"])) throw new Error("Scene rewrite checkpoint has no completed v2 invocation.");
    const replayedCoverage = value.sceneCoverageRepair?.validatedCoverage;
    if (replayedCoverage) {
      const coverageInvocation = entries.find((entry) => entry.status === "completed"
        && entry.operation === "scene_coverage_validation"
        && (entry.response?.physicalRequestPayloadHash ?? entry.requestPayloadHash) === replayedCoverage.requestPayloadHash);
      if (!coverageInvocation
        || coverageInvocation.response?.diagnosticCode !== null
        || coverageInvocation.response?.returnedModel !== replayedCoverage.result.returnedModel
        || coverageInvocation.response?.returnedProviderRoute !== replayedCoverage.result.returnedProviderRoute
        || coverageInvocation.response?.resultHash !== replayedCoverage.resultHash) {
        throw new Error("Scene coverage replay checkpoint does not match its completed v2 invocation.");
      }
    }
    if (value.continuityReview?.reviewRequestHash && value.continuityReview.status === "completed") {
      const reviewerBound = value.continuityReview.binding.reviewerExecutionSnapshotHash !== undefined;
      if (reviewerBound
        ? !await completedReviewerPhysicalAttempt(client, scope, value)
        : !completedFor(value.continuityReview.reviewRequestHash, ["story_continuity_review"])) {
        throw new Error("Continuity review checkpoint has no completed replay evidence.");
      }
    }
    return;
  }
  const frozenV1 = frozen?.version === 1 ? frozen : undefined;
  if (ledger && !v1Ledger) throw new Error("V1 response-contract invocation ledger mixes versions.");
  if (frozenV1) {
    // A frozen selection turns every producing checkpoint into replay evidence.
    // An absent ledger is only valid before any producing checkpoint exists.
    const entries = v1Ledger ?? [];
    // Checkpoints are saved before their call's ledger reservation.  Those
    // pre-dispatch reservations are legitimate, but no returned-result or
    // validated checkpoint may survive without its durable invocation.
    const needsCompletedEvidence = Boolean(value.primaryResult || value.validatedMainDraft || value.choiceRepair
      || value.extension || value.semanticRepair?.status === "validated" || value.sceneCoverageRepair?.status === "validated"
      || (value.continuityReview?.status === "completed" && value.continuityReview.reviewRequestHash));
    if (!ledger && needsCompletedEvidence) throw new Error("Frozen response-contract checkpoint has no invocation ledger.");
    // The request-only reservation is intentionally persisted immediately
    // before its central invocation reservation. It has no ledger entry yet.
    if (!ledger) return;
    for (const entry of entries) {
      if (!auditMatchesFrozenInvocation(frozenV1, entry.invocationKey, entry.request)
        || !operationMatchesInvocation(entry.operation, entry.invocationKey)
        || entry.id !== responseContractInvocationAuditId(jobId, entry.logicalAttemptId, entry.invocationKey, entry.operation, entry.requestPayloadHash)
        || entry.request.returnedModel !== null || entry.request.returnedProviderRoute !== null || entry.request.diagnosticCode !== null) {
        throw new Error("Response-contract invocation ledger is inconsistent with its frozen contract.");
      }
    }
    const completedFor = (requestPayloadHash: unknown, operations: readonly ResponseContractOperation[]) =>
      typeof requestPayloadHash === "string" && entries.some((entry) => entry.status === "completed"
        && entry.requestPayloadHash === requestPayloadHash && operations.includes(entry.operation));
    // New-mode checkpoint bodies are replay evidence, never independently
    // trusted snapshots. The ledger also proves the frozen selection/key.
    const primary = value.primaryResult;
    if (primary && !completedFor(primary.requestPayloadHash, ["story_generation"])) {
      throw new Error("Primary response checkpoint has no completed response-contract invocation.");
    }
    // Reservation checkpoints are written before their own central ledger
    // reservation. A prior completed logical attempt must not reject that
    // new request-only state; completed results below remain fail-closed.
    const draft = value.validatedMainDraft;
    if (draft && !completedFor(draft.requestPayloadHash, ["story_generation", "story_recovery", "scene_coverage_rewrite", "story_continuity_repair"])) {
      throw new Error("Validated draft checkpoint has no completed response-contract invocation.");
    }
    const choice = value.choiceRepair;
    if (choice && !completedFor(choice.originalRequestPayloadHash, ["story_generation", "story_recovery"])) {
      throw new Error("Choice repair original checkpoint has no completed response-contract invocation.");
    }
    if (choice?.status === "validated" && !completedFor(choice.repairRequestPayloadHash, ["story_choice_repair"])) {
      throw new Error("Choice repair checkpoint has no completed response-contract invocation.");
    }
    const extension = value.extension;
    if (extension && !completedFor(extension.producingRequestPayloadHash, [extension.producingOperation])) {
      throw new Error("Extension checkpoint has no completed response-contract invocation.");
    }
    const semantic = value.semanticRepair;
    if (semantic?.status === "validated" && !completedFor(semantic.repairRequestPayloadHash, ["story_continuity_repair"])) {
      throw new Error("Semantic repair checkpoint does not match its response-contract invocation.");
    }
    const rewrite = value.sceneCoverageRepair;
    if (rewrite?.status === "validated" && !completedFor(rewrite.repairRequestPayloadHash, ["scene_coverage_rewrite"])) {
      throw new Error("Scene rewrite checkpoint does not match its response-contract invocation.");
    }
    const review = value.continuityReview;
    if (review?.reviewRequestHash && review.status === "completed") {
      const reviewerBound = review.binding.reviewerExecutionSnapshotHash !== undefined;
      if (reviewerBound
        ? !await completedReviewerPhysicalAttempt(client, scope, value)
        : !completedFor(review.reviewRequestHash, ["story_continuity_review"])) {
        throw new Error("Continuity review checkpoint does not match its response-contract invocation.");
      }
    }
  }
  } catch {
    throw Object.assign(new Error("Saved response-contract replay evidence is incompatible."), {
      code: "generation_checkpoint_incompatible"
    });
  }
}

function readTextExecutionPlan(value: unknown): TextExecutionPlan | undefined {
  const parsed = textExecutionPlanSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { planHash, ...unhashed } = parsed.data;
  return sha256(stableStringify(unhashed)) === planHash ? parsed.data : undefined;
}

function readTextExecutionRouteBasis(value: unknown): TextExecutionRouteBasis | undefined {
  const parsed = textExecutionRouteBasisSchema.safeParse(value);
  if (!parsed.success) return undefined;
  const { routeBasisHash, ...unhashed } = parsed.data;
  return sha256(stableStringify(unhashed)) === routeBasisHash ? parsed.data : undefined;
}

function operationMatchesInvocation(operation: ResponseContractOperation, invocationKey: ResponseInvocationKey): boolean {
  if (operation === "story_choice_repair") return invocationKey === "choices:nonstream";
  if (operation === "story_continuity_review") return invocationKey === "continuity_review:nonstream";
  return invocationKey === "story:nonstream" || (operation === "story_generation" && invocationKey === "story:stream");
}

function auditMatchesFrozenInvocation(
  frozen: FrozenResponseContracts,
  invocationKey: ResponseInvocationKey,
  audit: AttemptResponseContractAudit
): boolean {
  const contract = frozen.contracts[invocationKey];
  if (!contract || audit.selectionHash !== frozen.selectionHash || audit.invocationKey !== invocationKey
    || audit.requestedModel !== frozen.queuedPolicy.model || audit.mode !== contract.mode) return false;
  if (contract.mode === "json_object") return audit.schemaVersion === null && audit.schemaHash === null && audit.providerRoutingSlugs.length === 0;
  return audit.schemaVersion === contract.schemaVersion && audit.schemaHash === contract.schemaHash
    && stableStringify(audit.providerRoutingSlugs) === stableStringify(contract.providerRoutingSlugs);
}

function auditMatchesFrozenInvocationV2(
  frozen: FrozenResponseContractsV2,
  invocationKey: ResponseInvocationKeyV2,
  audit: AttemptResponseContractAuditV2
): boolean {
  const contract = frozen.contracts[invocationKey];
  if (!contract || audit.selectionHash !== frozen.selectionHash || audit.invocationKey !== invocationKey
    || audit.schemaVersion !== contract.schemaVersion || audit.schemaHash !== contract.schemaHash) return false;
  if (contract.authority.kind === "model_verified") {
    return audit.requestedModel === contract.authority.model && audit.routeBasisHash === null && audit.planHash === null;
  }
  return audit.routeBasisHash === contract.authority.routeBasisHash && audit.planHash !== null;
}

async function updateResponseContractInvocation(
  pool: DatabasePool,
  scope: GenerationLeaseScope,
  invocationId: string,
  nextStatus: "dispatched" | "completed",
  expectedRequestPayloadHash?: string,
  response?: Pick<AttemptResponseContractAudit, "returnedModel" | "returnedProviderRoute" | "diagnosticCode"> & {
    resultHash?: string | null;
    physicalAttemptId?: string | null;
    physicalRequestPayloadHash?: string | null;
  }
): Promise<ResponseContractInvocationAuditVersioned | null> {
  return withTransaction(pool, async (client) => {
    const result = await client.query<{ orchestrationPrivate: GenerationOrchestrationState }>(
      `SELECT orchestration_private AS "orchestrationPrivate" FROM generation_jobs
        WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status IN ('assessing','generating','validating') AND lease_expires_at > now() FOR UPDATE`,
      [scope.jobId, scope.ownerUserId, scope.workerId]
    );
    const row = result.rows[0]; if (!row) return null;
    await responseContractState(client, scope, row.orchestrationPrivate);
    const ledger = [...(responseContractInvocations(row.orchestrationPrivate.responseContractInvocations) ?? [])];
    const index = ledger.findIndex((item) => item.id === invocationId);
    if (index < 0) return null;
    const existing = ledger[index]!;
    if (nextStatus === "dispatched" && existing.requestPayloadHash !== expectedRequestPayloadHash) return null;
    if (existing.status === "completed") {
      if (nextStatus === "completed" && stableStringify(existing.response) === stableStringify({
        returnedModel: response?.returnedModel ?? null, returnedProviderRoute: response?.returnedProviderRoute ?? null,
        diagnosticCode: response?.diagnosticCode ?? null, physicalAttemptId: response?.physicalAttemptId ?? null,
        physicalRequestPayloadHash: response?.physicalRequestPayloadHash ?? null, resultHash: response?.resultHash ?? null
      })) return existing;
      return null;
    }
    if (nextStatus === "dispatched" && existing.status !== "reserved") return null;
    if (nextStatus === "completed" && existing.status !== "dispatched") return null;
    const at = new Date().toISOString();
    const updated = nextStatus === "dispatched"
      ? { ...existing, status: "dispatched", dispatchedAt: existing.dispatchedAt ?? at }
      : { ...existing, status: "completed", completedAt: at, response: {
        returnedModel: response?.returnedModel ?? null, returnedProviderRoute: response?.returnedProviderRoute ?? null,
        diagnosticCode: response?.diagnosticCode ?? null, physicalAttemptId: response?.physicalAttemptId ?? null,
        physicalRequestPayloadHash: response?.physicalRequestPayloadHash ?? null, resultHash: response?.resultHash ?? null
      } };
    let parsed: ResponseContractInvocationAuditVersioned;
    try { parsed = readResponseContractInvocationAuditVersioned(updated); } catch { return null; }
    ledger[index] = parsed;
    const write = await client.query<{ id: string }>(`UPDATE generation_jobs SET orchestration_private=orchestration_private || jsonb_build_object('responseContractInvocations',$4::jsonb), updated_at=now() WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status IN ('assessing','generating','validating') AND lease_expires_at > now() RETURNING id`, [scope.jobId, scope.ownerUserId, scope.workerId, json(ledger)]);
    if (!write.rows[0]) return null;
    return parsed;
  });
}

export type GenerationLeaseScope = Readonly<{
  jobId: string;
  ownerUserId: string;
  workerId: string;
}>;

/** Durable boundary between validated narration and downstream orchestration. */
export type GenerationValidatedMainDraftCheckpoint = Readonly<{
  version: 2;
  ownerUserId: string;
  campaignId: string;
  worldVersionId: string | null;
  baseIdentity: GenerationBaseIdentity;
  promptProtocolVersion: string;
  generationPolicyIdentity?: string;
  providerId: string;
  providerModel: string;
  /** Hash of the effective non-secret provider configuration used on the wire. */
  providerConfigurationHash: string;
  action: string;
  /** Normalized original action sent to the generation workflow. */
  originalInputHash: string;
  /** Exact serialized request body that produced the accepted draft. Private only. */
  requestBody: string;
  requestPayloadHash: string;
  draftHash: string;
  producingAttempt: number;
  story: StoryTurnOutput;
  response: ProviderResult;
  sentFactIds: readonly string[];
  /** Explicit user-authorized representation repair provenance; never provider output. */
  factFormatRepair?: {
    version: 1;
    reviewId: string;
    revision: number;
    planHash: string;
    rawOutputHash: string;
    resultHash: string;
  } | undefined;
}>;

/** Immutable record of each user-authorized fact-format repair application. */
export type FactFormatRepairApplication = Readonly<{
  version: 1;
  jobId: string;
  reviewId: string;
  revision: number;
  planHash: string;
  sourceResponseId: string | null;
  rawOutputReference: string;
  producingRequestHash: string;
  rawOutputHash: string;
  resultHash: string;
  providerConfigurationHash: string;
}>;

export type GenerationOrchestrationState = {
  /** `storyFallback` stands beside the execution, so an older worker that finishes the job still reads the part it knows. */
  castDiscoveryAdmission?: { status: "ready"; execution: CastDiscoveryExecution; storyFallback?: CastStoryFallback } | { status: "unavailable" };
  /** Prompt-independent v2 route evidence captured before queueing. */
  textExecutionRouteBasis?: TextExecutionRouteBasis;
  /** Reviewer route and limits resolved at enqueue; absence means a historical job. */
  continuityReviewExecution?: ContinuityReviewExecutionSnapshot;
  /** The Auxiliary model of a Storyteller turn, chosen at enqueue. Absent: the story model does all of it. */
  auxiliaryTextExecution?: AuxiliaryTextExecutionSnapshot;
  /** What came of asking it for new choices. */
  auxiliaryChoiceRepair?: AuxiliaryChoiceRepair;
  /**
   * The second request of a split Storyteller turn. Its text is in `primaryResult`, together with the story. `auxiliary` is what
   * came of asking the Auxiliary model; null: its saved data could not be read. The story model is asked at most once, so
   * `asking_story_model` is saved before the request, with the parts of the first answer that can be used.
   * `storyOutput` is the text of the story model alone, for the attempt that a restarted worker records.
   */
  turnFollowUps?: { auxiliary: AuxiliaryChoiceRepair | null } & ({ status: "written" | "failed"; storyOutput: string }
    | { status: "asking_story_model"; kept: { choices: Pick<StoryTurnOutput, "choices" | "custom_action_suggestion"> | null; imagePrompt: string | null } }) | undefined;
  /** Version 2 plans are immutable private snapshots; absence is historical v1 behavior. */
  textExecutionPlan?: TextExecutionPlan;
  /** Absent is the exact historical job shape; present values are server-owned and versioned. */
  queuedResponsePolicy?: QueuedResponsePolicyVersioned;
  frozenResponseContracts?: FrozenResponseContractsVersioned;
  responseContractInvocations?: readonly ResponseContractInvocationAuditVersioned[];
  /** Bounded private transport evidence for an unusable prepared response. */
  preparedResponseFailures?: readonly ({
    version: 1;
    invocationId: string;
    requestBody: string;
    requestPayloadHash: string;
    responseId: string | null;
    partialContent: string;
    partialContentTruncated: boolean;
    returnedModel: string | null;
    returnedProviderRoute: string | null;
    diagnosticCode: string | null;
  } | {
    version: 2;
    invocationId: string;
    requestBody: string;
    requestPayloadHash: string;
    responseId: string | null;
    partialContent: string;
    partialContentTruncated: boolean;
    returnedModel: string | null;
    returnedProviderRoute: string | null;
    diagnosticCode: string | null;
  })[];
  /** Safe, last-known failure classification; attempts remain the historical ledger. */
  lastFailureDiagnostic?: GenerationFailureDiagnostic;
  /** A primary request was durably reserved; a lease reclaim cannot treat it as an unseen request. */
  primaryReservation?: {
    version: 1;
    requestBody: string;
    requestPayloadHash: string;
    providerConfigurationHash: string;
    attempt: number;
    status: "reserved" | "dispatched";
    authorizedReviewId?: string;
    authorizedRevision?: number;
  } | undefined;
  /** Complete primary response captured before parsing or any destructive validator/repair stage. */
  primaryResult?: {
    version: 1;
    interruptedOutput?: { rawOutput: string; diagnostic: GenerationFailureDiagnostic; recovered: boolean };
    requestBody: string;
    requestPayloadHash: string;
    response: ProviderResult;
    manifestUsageReported?: boolean;
    sentFactIds: readonly string[];
    providerConfigurationHash: string;
    contextFingerprint: string;
    contextDiagnostics: Record<string, unknown>;
    chronicleRetrieval: ChronicleRetrievalAudit;
    rawOutputReference?: string;
  } | undefined;
  /** Versioned counters belong to the logical user attempt, never the worker lease. */
  logicalAttempt?: {
    version: 1;
    id: string;
    semanticRepairsConsumed: number;
    reviewsConsumed: number;
    automaticRepairsConsumed: number;
    choiceRepairsConsumed: number;
    eventCoverageRepairsConsumed: number;
  };
  /** One self-contained continuity repair.  Its reservation is written before transport. */
  semanticRepair?: {
    version: 1;
    scope: "main" | "extension_only";
    rejectedFinalStoryHash: string;
    rejectedMainDraftHash: string;
    repairRequestBody: string;
    repairRequestPayloadHash: string;
    requiredEvidenceIds: readonly string[];
    status: "reserved" | "dispatched" | "validated";
    repairedStory?: StoryTurnOutput;
    repairedStoryHash?: string;
    response?: ProviderResult;
  };
  /** One scene rewrite reservation, persisted before provider transport. */
  sceneCoverageRepair?: {
    version: 1;
    rejectedMainStoryHash: string;
    repairRequestBody: string;
    repairRequestPayloadHash: string;
    status: "reserved" | "dispatched" | "validated";
    authorizedReviewId: string;
    authorizedRevision: number;
    /** A completed v2 coverage response is reusable only for these exact bytes. */
    validatedCoverage?: SceneCoverageReplayCheckpoint;
  } | undefined;
  continuityReview?: ContinuityReviewCheckpoint | undefined;
  /** Private, immutable candidate and decision evidence for a user review gate. */
  generationReview?: GenerationReviewCheckpoint | undefined;
  /** Append-only application history; a Retry may replace the current draft but never this evidence. */
  factFormatRepairApplications?: readonly FactFormatRepairApplication[];
  contextDiagnostic?: SafeGenerationDiagnostic;
  sourceEvidenceManifest?: GenerationEvidenceManifest;
  roll?: PrivateRollResolution | null;
  rpgAssessmentError?: string;
  beforeEvents?: ActivatedEvent[];
  beforeTriggerError?: string;
  afterEvents?: ActivatedEvent[] | undefined;
  afterTriggerError?: string;
  extension?: {
    story: StoryTurnOutput;
    /** Fences the exact validated extension object across lease reclaim. */
    finalStoryHash: string;
    producingAttempt: number;
    producingOperation: "event_extension" | "scene_coverage_rewrite";
    /** The exact validated main draft that this complete replacement extends. */
    validatedMainDraftHash: string;
    /** The serialized extension request, including its protected authority. */
    producingRequestPayloadHash: string;
    /** Private exact serialized extension request that produced the final story. */
    producingRequestBody?: string;
    providerConfigurationHash?: string;
    /** Complete final candidates retain the response that produced the extension. */
    response?: ProviderResult;
    /** Exact fact records rendered into that extension request. */
    sentFactIds: readonly string[];
  } | undefined;
  extensionError?: string | undefined;
  /** A durable fence for one automatic repair of a particular rejected draft. */
  automaticRepair?: {
    stage: "schema_repair" | "mechanics_cleanup";
    rejectedDraftHash: string;
    consumedAttempt: number;
  } | undefined;
  choiceRepair?: {
    version: 1;
    ownerUserId: string;
    campaignId: string;
    baseIdentity: GenerationBaseIdentity;
    providerId: string;
    providerModel: string;
    providerConfigurationHash: string;
    policyIdentity: string;
    baseHash: string;
    base: Omit<StoryTurnOutput, "choices" | "custom_action_suggestion">;
    originalRequestBody: string;
    originalRequestPayloadHash: string;
    originalSentFactIds: readonly string[];
    originalResponse: ProviderResult;
    consumedAttempt: number;
    repairRequestBody: string;
    repairRequestPayloadHash?: string;
    /** Legacy checkpoints use none/json_object. New frozen calls record the
     * exact selected response contract below. */
    repairResponseFormat: "json_object" | "json_schema" | "none";
    repairResponseContract?: {
      version: 1;
      selectionHash: string;
      invocationKey: "choices:nonstream";
      mode: "json_object" | "json_schema";
      schemaVersion: string | null;
      schemaHash: string | null;
    };
    fields?: Pick<StoryTurnOutput, "choices" | "custom_action_suggestion">;
    resultHash?: string;
    /** Prepared after an exhausted generic recovery; only an explicit retry may dispatch it. */
    status: "pending" | "dispatched" | "validated";
    /** The sole review decision that may consume this choice-only repair. */
    authorizedReviewId?: string;
    authorizedRevision?: number;
  } | undefined;
  /** One durable, provenance-fenced rewrite allowance for rejected event fiction. */
  eventCoverageRepair?: {
    rejectedFinalStoryHash: string;
    validatedMainDraftHash: string;
    extensionFinalStoryHash: string | null;
    extensionProducingAttempt: number | null;
    consumedAttempt: number;
    /** Retains the consumed before/pending-stage allowance after an immediate repair. */
    mainRepairConsumed?: boolean;
    repairedFinalStoryHash?: string;
    repairedMainRequestPayloadHash?: string;
    /** The sole review decision that may consume this event-fiction rewrite. */
    authorizedReviewId?: string;
    authorizedRevision?: number;
  } | undefined;
  validatedMainDraft?: GenerationValidatedMainDraftCheckpoint;
};

const PRIMARY_REQUEST_REFERENCE = "primaryReservation.v1";

/**
 * The route of a job whose story requests run as prepared requests. Each of those leaves a physical attempt record.
 * Direct-model legacy jobs can retain a basis for budgeting and identity.
 */
export function preparedStoryRouteBasis(
  state: Pick<GenerationOrchestrationState, "textExecutionRouteBasis" | "queuedResponsePolicy"> | null | undefined
) {
  const routeBasis = state?.textExecutionRouteBasis;
  return routeBasis?.selection.kind === "openrouter_preset" || state?.queuedResponsePolicy?.version === 2
    ? routeBasis : undefined;
}

/** Only the private JSON representation uses references. A checkpoint can
 * address its own locked job row's reservation, never another job or attempt. */
function storeGenerationRequestBodies(state: GenerationOrchestrationState) {
  const reservation = state.primaryReservation;
  if (!reservation) return state;
  const store = (checkpoint: NonNullable<GenerationOrchestrationState["primaryResult"]> | GenerationValidatedMainDraftCheckpoint) => {
    if (checkpoint.requestPayloadHash !== reservation.requestPayloadHash
      || checkpoint.providerConfigurationHash !== reservation.providerConfigurationHash
      || checkpoint.requestBody !== reservation.requestBody) return checkpoint;
    const { requestBody: _body, ...metadata } = checkpoint;
    return { ...metadata, requestBodyRef: PRIMARY_REQUEST_REFERENCE };
  };
  return { ...state,
    ...(state.primaryResult && { primaryResult: store(state.primaryResult) }),
    ...(state.validatedMainDraft && { validatedMainDraft: store(state.validatedMainDraft) })
  };
}

/** Expand references before replay, evidence binding or private audit. Old
 * inline bodies and independently produced repair requests remain verbatim. */
export function restoreGenerationRequestBodies(state: GenerationOrchestrationState): GenerationOrchestrationState {
  const { primaryReservation: reservation } = state;
  const restored = { ...state };
  for (const key of ["primaryResult", "validatedMainDraft"] as const) {
    const checkpoint = state[key];
    if (!checkpoint || typeof checkpoint !== "object" || !("requestBodyRef" in checkpoint)) continue;
    if (checkpoint.requestBodyRef !== PRIMARY_REQUEST_REFERENCE || Object.hasOwn(checkpoint, "requestBody")
      || !reservation || !hasValidPrimaryReservation(reservation)
      || checkpoint.requestPayloadHash !== reservation.requestPayloadHash
      || checkpoint.providerConfigurationHash !== reservation.providerConfigurationHash) {
      throw Object.assign(new Error("The stored generation request reference is invalid."), { code: "generation_checkpoint_incompatible" });
    }
    const { requestBodyRef: _ref, ...metadata } = checkpoint;
    Object.assign(restored, { [key]: { ...metadata, requestBody: reservation.requestBody } });
  }
  return restored;
}

export type { ResponseContractInvocationAudit } from "../../contracts/src/generation-response-contract.js";

function hasValidFactFormatRepairApplications(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > 16) return false;
  const keys = new Set<string>();
  return value.every((entry) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
    const application = entry as Record<string, unknown>;
    const key = `${application.jobId}:${application.reviewId}:${application.revision}`;
    if (keys.has(key)) return false;
    keys.add(key);
    return application.version === 1
      && typeof application.jobId === "string" && application.jobId.length > 0
      && typeof application.reviewId === "string" && application.reviewId.length > 0
      && typeof application.revision === "number" && Number.isSafeInteger(application.revision) && application.revision > 0
      && typeof application.planHash === "string" && /^[a-f0-9]{64}$/u.test(application.planHash)
      && (application.sourceResponseId === null || typeof application.sourceResponseId === "string")
      && typeof application.rawOutputReference === "string" && application.rawOutputReference.length > 0
      && ["producingRequestHash", "rawOutputHash", "resultHash", "providerConfigurationHash"]
        .every((key) => typeof application[key] === "string" && /^[a-f0-9]{64}$/u.test(application[key] as string));
  });
}

function hasValidAutomaticRepair(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const repair = value as Record<string, unknown>;
  return (repair.stage === "schema_repair" || repair.stage === "mechanics_cleanup")
    && typeof repair.rejectedDraftHash === "string" && repair.rejectedDraftHash.length > 0
    && typeof repair.consumedAttempt === "number" && Number.isSafeInteger(repair.consumedAttempt)
    && repair.consumedAttempt > 0;
}

function hasValidPrimaryResult(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  return result.version === 1
    && typeof result.requestBody === "string" && result.requestBody.length > 0
    && typeof result.requestPayloadHash === "string" && result.requestPayloadHash === sha256Hex(result.requestBody)
    && typeof result.response === "object" && result.response !== null
    && typeof (result.response as Record<string, unknown>).content === "string"
    && typeof (result.response as Record<string, unknown>).outputLimited === "boolean"
    && Array.isArray(result.sentFactIds) && result.sentFactIds.every((id) => typeof id === "string")
    && typeof result.providerConfigurationHash === "string" && result.providerConfigurationHash.length > 0
    && typeof result.contextFingerprint === "string" && result.contextFingerprint.length > 0
    && hasValidPersistedContextDiagnostics(result.contextDiagnostics)
    && typeof result.chronicleRetrieval === "object" && result.chronicleRetrieval !== null
    && (result.rawOutputReference === undefined || (typeof result.rawOutputReference === "string" && result.rawOutputReference.length > 0));
}

/** Existing attempt diagnostics remain opaque; only the new v5 private layer is closed. */
function hasValidPersistedContextDiagnostics(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const diagnostics = value as Record<string, unknown>;
  const layers = diagnostics.layers;
  if (!layers || typeof layers !== "object" || Array.isArray(layers) || !Object.hasOwn(layers, "history")) return true;
  return historyCoverageDiagnosticsSchema.safeParse((layers as Record<string, unknown>).history).success;
}

function hasValidPrimaryReservation(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const reservation = value as Record<string, unknown>;
  return reservation.version === 1
    && typeof reservation.requestBody === "string" && reservation.requestBody.length > 0
    && typeof reservation.requestPayloadHash === "string" && reservation.requestPayloadHash === sha256Hex(reservation.requestBody)
    && typeof reservation.providerConfigurationHash === "string" && reservation.providerConfigurationHash.length > 0
    && typeof reservation.attempt === "number" && Number.isSafeInteger(reservation.attempt) && reservation.attempt > 0
    && (reservation.status === "reserved" || reservation.status === "dispatched")
    && (reservation.authorizedReviewId === undefined || typeof reservation.authorizedReviewId === "string")
    && (reservation.authorizedRevision === undefined || (typeof reservation.authorizedRevision === "number" && Number.isSafeInteger(reservation.authorizedRevision) && reservation.authorizedRevision > 0));
}

function hasValidLogicalAttempt(value: unknown): boolean {
  if (value === undefined) return true; // Historical checkpoints are conservatively upgraded by the executor.
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const ledger = value as Record<string, unknown>;
  return ledger.version === 1 && typeof ledger.id === "string" && ledger.id.length > 0
    && ["semanticRepairsConsumed", "reviewsConsumed", "automaticRepairsConsumed", "choiceRepairsConsumed", "eventCoverageRepairsConsumed"]
      .every((key) => typeof ledger[key] === "number" && Number.isSafeInteger(ledger[key]) && (ledger[key] as number) >= 0);
}

function hasValidSemanticRepair(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const repair = value as Record<string, unknown>;
  return repair.version === 1 && (repair.scope === "main" || repair.scope === "extension_only")
    && typeof repair.rejectedFinalStoryHash === "string" && repair.rejectedFinalStoryHash.length > 0
    && typeof repair.rejectedMainDraftHash === "string" && repair.rejectedMainDraftHash.length > 0
    && typeof repair.repairRequestBody === "string" && repair.repairRequestBody.length > 0
    && typeof repair.repairRequestPayloadHash === "string" && repair.repairRequestPayloadHash === sha256Hex(repair.repairRequestBody)
    && Array.isArray(repair.requiredEvidenceIds) && repair.requiredEvidenceIds.every((id) => typeof id === "string")
    && (repair.status === "reserved" || repair.status === "dispatched" || repair.status === "validated")
    && (repair.status !== "validated" || (typeof repair.repairedStoryHash === "string" && Boolean(repair.repairedStory) && typeof repair.repairedStory === "object"));
}

function hasValidSceneCoverageRepair(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const repair = value as Record<string, unknown>;
  const coverage = repair.validatedCoverage;
  const validCoverage = coverage === undefined || sceneCoverageReplayCheckpointSchema.safeParse(coverage).success;
  return validCoverage && repair.version === 1
    && typeof repair.rejectedMainStoryHash === "string" && repair.rejectedMainStoryHash.length > 0
    && typeof repair.repairRequestBody === "string" && repair.repairRequestBody.length > 0
    && typeof repair.repairRequestPayloadHash === "string"
    && repair.repairRequestPayloadHash === sha256Hex(repair.repairRequestBody)
    && (repair.status === "reserved" || repair.status === "dispatched" || repair.status === "validated")
    && typeof repair.authorizedReviewId === "string" && repair.authorizedReviewId.length > 0
    && typeof repair.authorizedRevision === "number" && Number.isSafeInteger(repair.authorizedRevision)
    && repair.authorizedRevision > 0;
}

function hasValidChoiceRepair(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const repair = value as Record<string, unknown>;
  return repair.version === 1 && typeof repair.policyIdentity === "string" && repair.policyIdentity.length > 0
    && typeof repair.ownerUserId === "string" && repair.ownerUserId.length > 0
    && typeof repair.campaignId === "string" && repair.campaignId.length > 0
    && typeof repair.baseIdentity === "object" && repair.baseIdentity !== null
    && typeof repair.providerId === "string" && repair.providerId.length > 0
    && typeof repair.providerModel === "string" && repair.providerModel.length > 0
    && typeof repair.providerConfigurationHash === "string" && repair.providerConfigurationHash.length > 0
    && typeof repair.baseHash === "string" && repair.baseHash.length > 0
    && typeof repair.base === "object" && repair.base !== null && !Array.isArray(repair.base)
    && typeof repair.originalRequestBody === "string" && repair.originalRequestBody.length > 0
    && typeof repair.originalRequestPayloadHash === "string" && repair.originalRequestPayloadHash.length > 0
    && Array.isArray(repair.originalSentFactIds) && repair.originalSentFactIds.every((id) => typeof id === "string")
    && typeof repair.originalResponse === "object" && repair.originalResponse !== null
    && typeof repair.consumedAttempt === "number" && Number.isSafeInteger(repair.consumedAttempt) && repair.consumedAttempt > 0
    && typeof repair.repairRequestBody === "string" && repair.repairRequestBody.length > 0
    && (repair.repairResponseFormat === "json_object" || repair.repairResponseFormat === "json_schema" || repair.repairResponseFormat === "none")
    && (repair.repairResponseContract === undefined || hasValidChoiceRepairResponseContract(repair.repairResponseContract))
    && typeof repair.repairRequestPayloadHash === "string" && repair.repairRequestPayloadHash.length > 0
    && (repair.status === "pending" || repair.status === "dispatched" || repair.status === "validated")
    && (repair.authorizedReviewId === undefined || typeof repair.authorizedReviewId === "string")
    && (repair.authorizedRevision === undefined || (typeof repair.authorizedRevision === "number" && Number.isSafeInteger(repair.authorizedRevision) && repair.authorizedRevision > 0))
    && (repair.status !== "validated" || (typeof repair.repairRequestPayloadHash === "string" && typeof repair.resultHash === "string" && typeof repair.fields === "object" && repair.fields !== null));
}

function hasValidChoiceRepairResponseContract(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const contract = value as Record<string, unknown>;
  const schemaFieldsValid = contract.mode === "json_schema"
    ? typeof contract.schemaVersion === "string" && contract.schemaVersion.length > 0
      && typeof contract.schemaHash === "string" && /^[a-f0-9]{64}$/u.test(contract.schemaHash)
    : contract.schemaVersion === null && contract.schemaHash === null;
  return contract.version === 1
    && typeof contract.selectionHash === "string" && /^[a-f0-9]{64}$/u.test(contract.selectionHash)
    && contract.invocationKey === "choices:nonstream"
    && (contract.mode === "json_object" || contract.mode === "json_schema")
    && schemaFieldsValid;
}

function hasValidEventCoverageRepair(value: unknown): boolean {
  if (value === undefined) return true;
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const repair = value as Record<string, unknown>;
  return typeof repair.rejectedFinalStoryHash === "string" && repair.rejectedFinalStoryHash.length > 0
    && typeof repair.validatedMainDraftHash === "string" && repair.validatedMainDraftHash.length > 0
    && (repair.extensionFinalStoryHash === null
      || (typeof repair.extensionFinalStoryHash === "string" && repair.extensionFinalStoryHash.length > 0))
    && (repair.extensionProducingAttempt === null
      || (typeof repair.extensionProducingAttempt === "number"
        && Number.isSafeInteger(repair.extensionProducingAttempt)
        && repair.extensionProducingAttempt > 0))
    && typeof repair.consumedAttempt === "number" && Number.isSafeInteger(repair.consumedAttempt)
    && repair.consumedAttempt > 0
    && (repair.mainRepairConsumed === undefined || typeof repair.mainRepairConsumed === "boolean")
    && (repair.repairedFinalStoryHash === undefined
      || (typeof repair.repairedFinalStoryHash === "string" && repair.repairedFinalStoryHash.length > 0))
    && (repair.repairedMainRequestPayloadHash === undefined
      || (typeof repair.repairedMainRequestPayloadHash === "string" && repair.repairedMainRequestPayloadHash.length > 0))
    && (repair.authorizedReviewId === undefined || typeof repair.authorizedReviewId === "string")
    && (repair.authorizedRevision === undefined || (typeof repair.authorizedRevision === "number"
      && Number.isSafeInteger(repair.authorizedRevision) && repair.authorizedRevision > 0));
}

type GenerationReviewExecutionBinding = Pick<GenerationExecutionPayload,
  "id" | "owner_user_id" | "campaign_id" | "world_id" | "expected_turn_number" | "operation_kind" | "replacement_turn_id" | "generation_base_identity" | "provider_profile_id" | "prompt_protocol_version"
> & Readonly<{ world_version_id?: string | null }>;

/** A parsed private review still must be bound to the locked job that resumes it. */
function generationReviewMatchesExecutionJob(review: GenerationReviewCheckpoint, job: GenerationReviewExecutionBinding): boolean {
  const candidate = review.gateCandidate;
  const matchesJob = candidate.ownerUserId === job.owner_user_id
    && candidate.campaignId === job.campaign_id
    && candidate.worldId === job.world_id
    && candidate.worldVersionId === (job.world_version_id ?? null)
    && candidate.expectedTurnNumber === job.expected_turn_number
    && candidate.provider.profileId === job.provider_profile_id
    && candidate.protocol.version === job.prompt_protocol_version
    && canonicalEvidenceJson(candidate.baseIdentity) === canonicalEvidenceJson(job.generation_base_identity)
    && review.operationKind === job.operation_kind
    && review.replacementTurnId === job.replacement_turn_id;
  if (!matchesJob || review.version !== 2) return matchesJob;
  const repair = review.factFormatRepair!;
  const receipts = repair.status === "authorized"
    ? review.decisionJournal.filter((entry) => entry.decision === "repair_format"
      && entry.reviewId === review.reviewId && entry.revision === review.revision - 1)
    : [];
  const receipt = receipts.length === 1 ? receipts[0] : undefined;
  return repair.ownerUserId === job.owner_user_id
    && repair.campaignId === job.campaign_id
    && repair.worldVersionId === (job.world_version_id ?? null)
    && repair.promptProtocolVersion === job.prompt_protocol_version
    && canonicalEvidenceJson(repair.baseIdentity) === canonicalEvidenceJson(job.generation_base_identity)
    && (repair.status !== "authorized" || (receipt !== undefined
      && receipt.actorUserId === job.owner_user_id
      && receipt.actionReceipt.jobId === job.id
      && receipt.actionReceipt.operationKind === job.operation_kind
      && receipt.actionReceipt.replacementTurnId === job.replacement_turn_id));
}

/** An applied repair may survive later review revisions, so its receipt identity lives on the saved draft. */
function appliedFactFormatRepairMatchesExecutionJob(
  review: GenerationReviewCheckpoint,
  orchestration: GenerationOrchestrationState,
  job: GenerationReviewExecutionBinding
): boolean {
  if (review.version !== 2 || review.factFormatRepair?.status !== "applied") return true;
  const repair = orchestration.validatedMainDraft?.factFormatRepair;
  if (!repair) return false;
  const receipts = review.decisionJournal.filter((entry) => entry.decision === "repair_format"
    && entry.reviewId === repair.reviewId && entry.revision === repair.revision);
  const receipt = receipts.length === 1 ? receipts[0] : undefined;
  return receipt !== undefined
    && receipt.actorUserId === job.owner_user_id
    && receipt.actionReceipt.jobId === job.id
    && receipt.actionReceipt.operationKind === job.operation_kind
    && receipt.actionReceipt.replacementTurnId === job.replacement_turn_id;
}

function factFormatRepairApplicationsMatchExecutionJob(
  review: GenerationReviewCheckpoint,
  orchestration: GenerationOrchestrationState,
  job: GenerationReviewExecutionBinding
): boolean {
  const applications = orchestration.factFormatRepairApplications;
  if (!hasValidFactFormatRepairApplications(applications)) return false;
  const applicationMatchesReceipt = (application: FactFormatRepairApplication): boolean => {
    const receipts = review.decisionJournal.filter((entry): entry is Extract<GenerationReviewCheckpoint["decisionJournal"][number], { decision: "repair_format" }> => entry.decision === "repair_format"
      && entry.reviewId === application.reviewId && entry.revision === application.revision
      && entry.planHash === application.planHash);
    const receipt = receipts.length === 1 ? receipts[0] : undefined;
    return receipt !== undefined
      && application.jobId === job.id
      && receipt.actorUserId === job.owner_user_id
      && receipt.actionReceipt.jobId === job.id
      && receipt.actionReceipt.operationKind === job.operation_kind
      && receipt.actionReceipt.replacementTurnId === job.replacement_turn_id
      && application.sourceResponseId === receipt.repair.sourceResponseId
      && application.rawOutputReference === receipt.repair.rawOutputReference
      && application.producingRequestHash === receipt.repair.producingRequestHash
      && application.rawOutputHash === receipt.repair.plan.rawOutputHash
      && application.resultHash === receipt.repair.plan.resultHash
      && application.providerConfigurationHash === receipt.repair.providerConfigurationHash;
  };
  if (!(applications ?? []).every(applicationMatchesReceipt)) return false;
  const applied = orchestration.validatedMainDraft?.factFormatRepair;
  if (!applied) return true;
  const matches = (applications ?? []).filter((application) => application.jobId === job.id
    && application.reviewId === applied.reviewId && application.revision === applied.revision
    && application.planHash === applied.planHash && application.rawOutputHash === applied.rawOutputHash
    && application.resultHash === applied.resultHash);
  return matches.length === 1;
}

export type GenerationStreamingState = Record<string, unknown> & {
  provisionalSetId?: string | null;
  /** The route of the story model for the picture prompts of this turn. Its prompt jobs have to copy it. */
  illustrationTextExecutionSnapshot?: unknown;
  /** In place of that route: the profile and the model that write the picture prompts of this turn as plain JSON. */
  illustrationPlainText?: unknown;
  /** The Auxiliary model for the picture prompts of this turn, frozen with the story model. Null: it has none. Absent: not chosen yet. */
  illustrationAuxiliaryText?: unknown;
};

export type GenerationOrchestrationInputs = {
  useRpgStats: boolean;
  rpgStats: PlayerRpgStat[];
  eventTriggers: PlayerEventTrigger[];
  pendingEventTriggers: ActivatedEvent[];
  storyMemoryDefaults: {
    continuitySummary?: string;
    canonicalFacts: string[];
    supersededFacts: string[];
    openThreads?: string[];
  };
  suppressEventTriggers: boolean;
  characterProfile: Record<string, unknown> | null;
  characterSnapshot: Record<string, unknown> | null;
};

export type GenerationExecutionPayload = {
  id: string;
  owner_user_id: string;
  campaign_id: string;
  /** Immutable world authority used to bind a paused review candidate. */
  world_id?: string;
  world_version_id?: string;
  provider_profile_id: string;
  expected_turn_number: number;
  operation_kind: "append" | "replace_latest";
  replacement_turn_id: string | null;
  base_turn_number: number | null;
  base_state_private: Record<string, unknown>;
  base_scratchpad_safe_for_prompt: boolean;
  action: string;
  requested_input_mode: "auto" | "action" | "scene";
  resolved_input_mode: "action" | "scene";
  input_mode_source: "explicit" | "auto" | "generated_choice" | "opening_action" | "fallback";
  requested_model: string;
  context_options: MemoryContextQuery & {
    modelContextWindowTokens?: number;
    storyLengthProfile?: StoryLengthProfile;
    narrationMinWords?: number;
    narrationMaxWords?: number;
  };
  prompt_protocol_version: string;
  prompt_snapshot: PromptSnapshot;
  /** Null is a historical row whose policy must never be inferred from current settings. */
  generation_policy: GenerationPolicySnapshot | null;
  generation_base_identity: GenerationBaseIdentity;
  attempts: number;
  orchestration_private: GenerationOrchestrationState;
  streaming_segments_state: GenerationStreamingState;
  orchestration_inputs: GenerationOrchestrationInputs;
};

export type GenerationAttemptRecord = GenerationLeaseScope & Readonly<{
  attemptNumber: number;
  recoveryKind: string;
  requestMetadata: Record<string, unknown>;
  responseMetadata: Record<string, unknown>;
  providerResponseId: string | null;
  finishReason: string | null;
  rawOutput: string | null;
  validationErrors: readonly string[];
  overwrite: boolean;
}>;

export type GenerationRecoverableUpdate = GenerationLeaseScope & Readonly<{
  providerResponseId: string | null;
  providerFinishReason: string | null;
  errorCode: string;
  errorMessage: string;
  recoveryMetadata: Record<string, unknown>;
}>;

export type GenerationFailedUpdate = GenerationLeaseScope & Readonly<{
  errorCode: string;
  errorMessage: string;
  recoveryMetadata: Record<string, unknown>;
  lastFailureDiagnostic?: GenerationFailureDiagnostic;
}>;

type GenerationTextProvider = Readonly<{
  id: string;
  name?: string;
  providerType: string;
  model: string;
}>;

export type AcceptedGenerationCommitCollaborators = Readonly<{
  memory: MemoryGenerationTransactionPort;
  illustration: IllustrationGenerationTransactionPort;
  attributeGenerationCostsToTurn(
    client: DatabaseClient,
    ownerUserId: string,
    campaignId: string,
    generationJobId: string,
    turnId: string
  ): Promise<void>;
}>;

export type AcceptedGenerationCommit = Readonly<{
  /** Prepared before the transaction; absent while discovery is disabled. */
  castDiscoveryExecution?: CastTrackingExecution;
  castDiscoveryUnavailable?: boolean;
  /** Optional provider-free mention tracking; set while cast editing is enabled. */
  castLexicalMentions?: boolean;
  /** Installation flags the campaign's Character tracking level resolves against at commit (R1d Ruling 4). */
  characterTracking?: CharacterTrackingInstallation;
  scope: GenerationLeaseScope;
  job: GenerationExecutionPayload;
  story: StoryTurnOutput;
  provider: GenerationTextProvider;
  response: ProviderResult;
  contextFingerprint: string;
  contextDiagnostics: Record<string, unknown>;
  /** Exact canonical-fact IDs rendered into the producing story request. */
  sentFactIds?: readonly string[];
  chronicleRetrieval: ChronicleRetrievalAudit;
  inputs: GenerationOrchestrationInputs;
  orchestration: GenerationOrchestrationState;
  fictionAction: string;
  /** Prepared outside the accepted-turn transaction; private illustration job state only. */
  illustrationTextExecutionSnapshot?: unknown;
  illustrationAuxiliaryText?: unknown;
  collaborators: AcceptedGenerationCommitCollaborators;
  onIllustrationEnqueueError(error: unknown, turnId: string): void;
}>;

export type GenerationExecutionRepository = Readonly<{
  loadExecutionPayload(request: GenerationExecutionRequest): Promise<GenerationExecutionPayload | null>;
  renewLease(scope: GenerationLeaseScope, leaseSeconds: number): Promise<boolean>;
  markGenerating(scope: GenerationLeaseScope): Promise<boolean>;
  /** Returns a repaired validating job to the normal assessment entrypoint. */
  restartAfterSemanticRepair?(scope: GenerationLeaseScope): Promise<boolean>;
  saveOrchestration(scope: GenerationLeaseScope, value: GenerationOrchestrationState): Promise<boolean>;
  /** Writes the first complete preflight selection once; lease reclaimers observe the winner. */
  saveFrozenResponseContracts?(scope: GenerationLeaseScope, expectedQueuedPolicyHash: string, value: FrozenResponseContractsVersioned): Promise<FrozenResponseContractsVersioned | null>;
  /** Private bounded operation ledger. This is distinct from generation_attempts and worker claim counts. */
  reserveResponseContractInvocation?(scope: GenerationLeaseScope, input:
    | Readonly<{ version?: 1; logicalAttemptId: string; invocationKey: ResponseInvocationKey; operation: ResponseContractOperation; requestPayloadHash: string; request: AttemptResponseContractAudit; }>
    | Readonly<{ version: 2; logicalAttemptId: string; invocationKey: ResponseInvocationKeyV2; operation: ResponseContractOperationV2; requestPayloadHash: string; request: AttemptResponseContractAuditV2; routeBasis: unknown; plan: unknown; trustedOperationPrompt: string; }>
  ): Promise<ResponseContractInvocationAuditVersioned | null>;
  /** Consumes a reservation once only when its prepared request hash still matches. */
  markResponseContractInvocationDispatched?(scope: GenerationLeaseScope, invocationId: string, expectedRequestPayloadHash: string): Promise<ResponseContractInvocationAuditVersioned | null>;
  completeResponseContractInvocation?(scope: GenerationLeaseScope, invocationId: string, response: Pick<AttemptResponseContractAudit, "returnedModel" | "returnedProviderRoute" | "diagnosticCode"> & {
    resultHash?: string | null;
    physicalAttemptId?: string | null;
    physicalRequestPayloadHash?: string | null;
  }): Promise<ResponseContractInvocationAuditVersioned | null>;
  /** Atomically publishes a pending review and releases the worker lease. */
  pauseForReview(scope: GenerationLeaseScope, checkpoint: GenerationReviewCheckpoint): Promise<boolean>;
  savePartialNarration(scope: GenerationLeaseScope, narration: string): Promise<boolean>;
  saveStreamingSegments(scope: GenerationLeaseScope, value: GenerationStreamingState): Promise<boolean>;
  recordAttempt(input: GenerationAttemptRecord): Promise<void>;
  markRecoverable(input: GenerationRecoverableUpdate): Promise<boolean>;
  markValidating(scope: GenerationLeaseScope): Promise<boolean>;
  markCommitting(scope: GenerationLeaseScope): Promise<boolean>;
  commitAcceptedTurn(input: AcceptedGenerationCommit): Promise<{ turnId: string }>;
  markFailed(input: GenerationFailedUpdate): Promise<boolean>;
}>;

/** How long an accepted turn is left out after the handover of its pictures was refused. */
const REFUSED_HANDOVER_PAUSE_MS = 5 * 60_000;
/** The generations that this worker leaves out, with the time of the next try. */
const refusedHandovers = new Map<string, number>();

/** A lost connection, a deadlock, a timeout or a full server. It passes by itself and says nothing about the turn. */
function isPassingDatabaseFailure(error: unknown): boolean {
  return /^(?:08|40|53|55|57)[0-9A-Z]{3}$/u.test(String((error as { code?: unknown } | null)?.code ?? ""));
}

/**
 * Reconciles one accepted turn whose provisional illustration promotion rolled back. The worker calls this before all other
 * picture work, so a turn that is refused again steps aside for a while and must not stop the pictures of the others.
 */
export async function reconcileNextAcceptedStreamingIllustration(
  pool: DatabasePool,
  illustration: IllustrationGenerationTransactionPort,
): Promise<boolean> {
  for (const [id, until] of refusedHandovers) if (until <= Date.now()) refusedHandovers.delete(id);
  for (;;) {
    let candidate: Readonly<{ id: string; campaign_id: string }> | undefined;
    try {
      return await withTransaction(pool, async (client) => {
        const pending = await client.query<{
          id: string; owner_user_id: string; campaign_id: string; result_turn_id: string; narration: string;
          streaming_segments_state: GenerationStreamingState;
        }>(
          `SELECT j.id,j.owner_user_id,j.campaign_id,j.result_turn_id,j.streaming_segments_state,t.narration
             FROM generation_jobs j JOIN turns t ON t.id=j.result_turn_id AND t.owner_user_id=j.owner_user_id
            WHERE j.status='completed' AND j.result_turn_id IS NOT NULL
              AND j.streaming_segments_state->>'provisionalIllustrationReconciliation'='pending'
              AND j.id <> ALL($1::uuid[])
            ORDER BY j.completed_at,j.id FOR UPDATE OF j SKIP LOCKED LIMIT 1`,
          [[...refusedHandovers.keys()]]
        );
        const job = candidate = pending.rows[0];
        if (!job) return false;
        await handOverStreamedIllustrations(client, illustration, job);
        await client.query(
          `UPDATE generation_jobs
              SET streaming_segments_state = streaming_segments_state - 'provisionalIllustrationReconciliation', updated_at=now()
            WHERE id=$1 AND owner_user_id=$2`,
          [job.id, job.owner_user_id]
        );
        return true;
      });
    } catch (error) {
      if (!candidate || isPassingDatabaseFailure(error)) throw error;
      refusedHandovers.set(candidate.id, Date.now() + REFUSED_HANDOVER_PAUSE_MS);
      const { code } = error as { code?: unknown };
      logger.warn({ event: "accepted_turn_illustration_handover_refused", campaignId: candidate.campaign_id, generationJobId: candidate.id,
        errorCode: typeof code === "string" ? code : null, errorMessage: error instanceof Error ? error.message : "unknown" });
    }
  }
}

/** Gives an accepted turn the pictures that were begun while it was written, unless nobody needs them now. */
async function handOverStreamedIllustrations(
  client: DatabaseClient,
  illustration: IllustrationGenerationTransactionPort,
  job: Readonly<{ id: string; owner_user_id: string; campaign_id: string; result_turn_id: string; narration: string; streaming_segments_state: GenerationStreamingState }>,
): Promise<void> {
  const giveUp = (code: string, message: string) => closeIllustrationsOfGeneration(client, job.owner_user_id, job.id, { code, message });
  const existing = await client.query(
    "SELECT 1 FROM turn_illustration_sets WHERE turn_id=$1 AND owner_user_id=$2 AND is_active", [job.result_turn_id, job.owner_user_id]
  );
  if (existing.rows[0]) return giveUp("pictures_replaced", "The turn got other pictures in the meantime.");
  const enabled = await client.query(
    "SELECT 1 FROM campaign_illustration_configs WHERE campaign_id=$1 AND owner_user_id=$2 AND enabled AND source_policy<>'off'", [job.campaign_id, job.owner_user_id]
  );
  if (!enabled.rows[0]) return giveUp("illustrations_off", "The campaign has no illustrations any more.");
  const config = await illustration.loadStreamingIllustrationConfig(client, {
    ownerUserId: job.owner_user_id, campaignId: job.campaign_id
  });
  const textExecutionSnapshot = job.streaming_segments_state.illustrationTextExecutionSnapshot ?? job.streaming_segments_state.illustrationPlainText;
  await illustration.promoteProvisionalSet(client, {
    ownerUserId: job.owner_user_id, campaignId: job.campaign_id, generationJobId: job.id, turnId: job.result_turn_id
  }, { finalNarration: job.narration, config,
    ...(textExecutionSnapshot ? { textExecutionSnapshot } : {}),
    ...(job.streaming_segments_state.illustrationAuxiliaryText ? { auxiliaryText: job.streaming_segments_state.illustrationAuxiliaryText } : {}) });
}

type ExecutionPayloadRow = Omit<GenerationExecutionPayload, "orchestration_inputs"> & {
  legacy_settings: Record<string, unknown>;
  rpg_stats: unknown;
  event_triggers: unknown;
  pending_event_triggers: unknown;
  state_snapshot_private: Record<string, unknown> | null;
  character_profile: Record<string, unknown> | null;
  character_snapshot: Record<string, unknown> | null;
};

function claimedGeneration(row: {
  id: string;
  owner_user_id: string;
  campaign_id: string;
  provider_profile_id: string;
  expected_turn_number: number;
  attempts: number;
  operation_kind: "append" | "replace_latest";
  replacement_turn_id: string | null;
}): ClaimedGeneration {
  const base = {
    jobId: row.id,
    ownerUserId: row.owner_user_id,
    campaignId: row.campaign_id,
    providerProfileId: row.provider_profile_id,
    expectedTurnNumber: row.expected_turn_number,
    attempts: row.attempts
  };
  return row.operation_kind === "append"
    ? { ...base, operationKind: "append", replacementTurnId: null }
    : { ...base, operationKind: "replace_latest", replacementTurnId: row.replacement_turn_id! };
}

function orchestrationInputs(row: ExecutionPayloadRow): GenerationOrchestrationInputs {
  const stagedState = row.operation_kind === "replace_latest" ? row.base_state_private || {} : null;
  const rpgSource = stagedState && Array.isArray(stagedState.rpgStats) ? stagedState.rpgStats : row.rpg_stats;
  const eventSource = stagedState && Array.isArray(stagedState.eventTriggers)
    ? stagedState.eventTriggers
    : row.event_triggers;
  const pendingSource = stagedState && Array.isArray(stagedState.pendingEventTriggers)
    ? stagedState.pendingEventTriggers
    : row.pending_event_triggers;
  const rpgStats = (Array.isArray(rpgSource) ? rpgSource : []).flatMap((entry) => {
    const parsed = playerRpgStatSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const eventTriggers = normalizeCampaignEventTriggers(Array.isArray(eventSource) ? eventSource : []).flatMap((entry) => {
    const parsed = playerEventTriggerSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
  const pendingEventTriggers = (Array.isArray(pendingSource) ? pendingSource : []).flatMap((entry) => {
    const parsed = pendingEventTriggerSchema.safeParse(entry);
    return parsed.success ? [{ ...parsed.data, addTextAfter: false }] : [];
  });
  const latestSnapshot = stagedState || row.state_snapshot_private || {};
  const continuitySummary = typeof latestSnapshot.continuitySummary === "string"
    ? latestSnapshot.continuitySummary.trim()
    : "";
  const openThreads = Array.isArray(latestSnapshot.openThreads)
    ? latestSnapshot.openThreads.filter(
      (value): value is string => typeof value === "string" && Boolean(value.trim())
    )
    : undefined;
  return {
    useRpgStats: row.legacy_settings?.useRpgStats === true,
    rpgStats,
    eventTriggers,
    pendingEventTriggers,
    storyMemoryDefaults: {
      ...(continuitySummary ? { continuitySummary } : {}),
      canonicalFacts: [],
      supersededFacts: [],
      ...(openThreads ? { openThreads } : {})
    },
    suppressEventTriggers: Boolean(row.legacy_settings?.suppressEventTriggers),
    characterProfile: row.character_profile,
    characterSnapshot: row.character_snapshot
  };
}

/** A main Keep remains active only until a later retry authorizes a rewrite. */
function assertActiveMainKeepPreservation(
  checkpoint: GenerationReviewCheckpoint,
  orchestration: GenerationOrchestrationState,
  finalStory: StoryTurnOutput
): void {
  const mainKeepIndex = checkpoint.decisionJournal.map((entry) => entry.candidateScope === "main" && entry.decision === "keep")
    .lastIndexOf(true);
  if (mainKeepIndex < 0) return;
  const laterRewriteAuthorized = checkpoint.decisionJournal.slice(mainKeepIndex + 1).some((entry) => entry.decision === "retry"
    && (entry.candidateScope === "final" || entry.nextStage === "scene_coverage"));
  if (laterRewriteAuthorized) return;
  const activeMainDecision = checkpoint.decisionJournal[mainKeepIndex]!;
  const unavailable = (): never => {
    throw Object.assign(new Error("The kept main candidate cannot authorize this final commit."), {
      code: "generation_review_acceptance_unavailable"
    });
  };
  const main = activeMainDecision.offeredCandidate;
  const draft = orchestration.validatedMainDraft;
  if (!main.story || !draft) unavailable();
  const mainStory = main.story as StoryTurnOutput;
  const validatedMainDraft = draft as GenerationValidatedMainDraftCheckpoint;
  if (main.storyHash !== sha256Hex(canonicalEvidenceJson(mainStory))
    || canonicalEvidenceJson(mainStory) !== canonicalEvidenceJson(validatedMainDraft.story)
    || main.producingRequestHash !== validatedMainDraft.requestPayloadHash
    || main.producingResponseId !== validatedMainDraft.response.responseId) unavailable();
  if (!orchestration.extension) {
    if (canonicalEvidenceJson(finalStory) !== canonicalEvidenceJson(mainStory)) unavailable();
    return;
  }
  const extension = orchestration.extension;
  if (extension.validatedMainDraftHash !== validatedMainDraft.draftHash
    || extension.finalStoryHash !== stableStringify(finalStory)
    || extension.producingRequestPayloadHash.length !== 64
    || !finalStory.narration.startsWith(mainStory.narration)) unavailable();
}

/** Commit-time fence for a user-authorized format repair of the original primary response. */
function assertAppliedFactFormatRepair(
  checkpoint: GenerationReviewCheckpoint,
  orchestration: GenerationOrchestrationState,
  finalStory: StoryTurnOutput,
  job: GenerationReviewExecutionBinding
): void {
  const draft = orchestration.validatedMainDraft;
  if (!draft?.factFormatRepair) return;
  const receipts = checkpoint.decisionJournal.filter((entry) => entry.decision === "repair_format"
    && entry.reviewId === draft.factFormatRepair!.reviewId && entry.revision === draft.factFormatRepair!.revision);
  const receipt = receipts.length === 1 ? receipts[0] : undefined;
  const unavailable = (): never => { throw Object.assign(new Error("The applied fact-format repair cannot authorize this commit."), { code: "generation_review_acceptance_unavailable" }); };
  if (!receipt || receipt.decision !== "repair_format"
    || draft.factFormatRepair.revision !== receipt.revision
    || draft.factFormatRepair.planHash !== receipt.repair.planHash
    || draft.factFormatRepair.rawOutputHash !== receipt.repair.plan.rawOutputHash
    || draft.factFormatRepair.resultHash !== receipt.repair.plan.resultHash
    || draft.requestPayloadHash !== receipt.repair.producingRequestHash
    || draft.response.responseId !== receipt.repair.sourceResponseId
    || sha256Hex(draft.response.content) !== receipt.repair.plan.rawOutputHash
    || canonicalEvidenceJson(draft.story) !== canonicalEvidenceJson(receipt.repair.plan.story)
    || draft.providerConfigurationHash !== receipt.repair.providerConfigurationHash
    || !generationReviewMatchesExecutionJob(checkpoint, job)
    || draft.ownerUserId !== job.owner_user_id
    || draft.campaignId !== job.campaign_id
    || draft.worldVersionId !== (job.world_version_id ?? null)
    || draft.promptProtocolVersion !== job.prompt_protocol_version
    || canonicalEvidenceJson(draft.baseIdentity) !== canonicalEvidenceJson(job.generation_base_identity)
    || receipt.repair.ownerUserId !== job.owner_user_id
    || receipt.repair.campaignId !== job.campaign_id
    || receipt.repair.worldVersionId !== (job.world_version_id ?? null)
    || receipt.repair.promptProtocolVersion !== job.prompt_protocol_version
    || canonicalEvidenceJson(receipt.repair.baseIdentity) !== canonicalEvidenceJson(job.generation_base_identity)
    || receipt.offeredCandidate.ownerUserId !== job.owner_user_id
    || receipt.offeredCandidate.campaignId !== job.campaign_id
    || receipt.offeredCandidate.worldId !== job.world_id
    || receipt.offeredCandidate.worldVersionId !== (job.world_version_id ?? null)
    || receipt.offeredCandidate.expectedTurnNumber !== job.expected_turn_number
    || receipt.offeredCandidate.provider.profileId !== job.provider_profile_id
    || receipt.offeredCandidate.protocol.version !== job.prompt_protocol_version
    || canonicalEvidenceJson(receipt.offeredCandidate.baseIdentity) !== canonicalEvidenceJson(job.generation_base_identity)
    || receipt.actorUserId !== job.owner_user_id
    || receipt.actionReceipt.jobId !== job.id
    || receipt.actionReceipt.operationKind !== job.operation_kind
    || receipt.actionReceipt.replacementTurnId !== job.replacement_turn_id
    || (orchestration.extension === undefined && canonicalEvidenceJson(finalStory) !== canonicalEvidenceJson(draft.story))) unavailable();
}

/** The frozen id of a switched job. The marker check has already refused a V5 base without one. */
function frozenPointOfViewCharacterId(identity: GenerationBaseIdentity): string | null {
  return isGenerationBaseIdentityV5(identity) ? identity.pointOfViewCharacterId : null;
}

/**
 * Names the reason when the chosen character can no longer lead the turn. The authority re-resolve would only report a
 * changed campaign. Caller holds the job lock; the campaign lock comes second, as everywhere else.
 */
async function assertFrozenPointOfView(client: DatabaseClient, job: {
  owner_user_id: string; campaign_id: string; operation_kind: "append" | "replace_latest"; generation_policy: unknown;
}, characterId: string | null): Promise<void> {
  if (characterId === null) return;
  const scope = { ownerUserId: job.owner_user_id, campaignId: job.campaign_id };
  await client.query("SELECT id FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId]);
  try {
    await assertPointOfViewCharacter(client, scope, { characterId, check: "commit", contextAvailable: true,
      playMode: generationPolicySnapshotSchema.parse(job.generation_policy).playMode === "story_only" ? "story_only" : "game",
      skipEligibility: job.operation_kind === "replace_latest" });
  } catch (error) {
    if (!(error instanceof PointOfViewError)) throw error;
    throw Object.assign(new Error(POINT_OF_VIEW_UNAVAILABLE_MESSAGE), { code: "pov_character_unavailable", pointOfViewCode: error.code });
  }
}

async function commitAcceptedTurn(
  client: DatabaseClient,
  input: AcceptedGenerationCommit
): Promise<{ turnId: string }> {
  const chronicleRetrieval = chronicleRetrievalAuditSchema.parse(input.chronicleRetrieval);
  if (!hasValidPersistedContextDiagnostics(input.contextDiagnostics)) {
    throw Object.assign(new Error("The persisted history-coverage diagnostic is invalid."), {
      code: "generation_checkpoint_incompatible"
    });
  }
  const { job, scope, provider, response, inputs, orchestration, collaborators } = input;
  // The commit boundary accepts only the current protocol. Historical/import
  // replay goes through the explicitly named Chronicle compatibility path.
  const story = storyTurnOutputSchema.parse(input.story);
  const lease = await client.query<{ id: string; owner_user_id: string; campaign_id: string; world_id: string; world_version_id: string | null; provider_profile_id: string; expected_turn_number: number; operation_kind: "append" | "replace_latest"; replacement_turn_id: string | null; generation_base_identity: GenerationBaseIdentity; context_options: Record<string, unknown>; prompt_protocol_version: string; prompt_snapshot: unknown; orchestration_private: GenerationOrchestrationState; streaming_segments_state: { provisionalSetId?: string } }>(
    `SELECT j.id, j.owner_user_id, j.campaign_id, j.provider_profile_id, wv.world_id, c.world_version_id, j.expected_turn_number,
            j.operation_kind, j.replacement_turn_id, j.generation_base_identity, j.context_options, j.prompt_protocol_version, j.prompt_snapshot,
            j.orchestration_private, j.streaming_segments_state
       FROM generation_jobs j JOIN campaigns c ON c.id=j.campaign_id AND c.owner_user_id=j.owner_user_id
       JOIN world_versions wv ON wv.id=c.world_version_id AND wv.owner_user_id=j.owner_user_id
      WHERE j.id = $1 AND j.owner_user_id = $2 AND j.lease_owner = $3 AND j.status = 'committing'
        AND j.lease_expires_at > now()
      FOR UPDATE OF j`,
    [scope.jobId, scope.ownerUserId, scope.workerId]
  );
  if (!lease.rows[0]) {
    throw Object.assign(new Error("Generation lease was lost or cancelled before commit."), {
      code: "lease_lost"
    });
  }
  const storedJob = lease.rows[0]!;
  try {
    storedJob.orchestration_private = restoreGenerationRequestBodies(storedJob.orchestration_private);
    await responseContractState(client, scope, storedJob.orchestration_private);
  } catch {
    throw Object.assign(new Error("The persisted response-contract replay evidence is invalid."), {
      code: "generation_checkpoint_incompatible"
    });
  }
  let reviewAcceptanceAudit: Record<string, unknown> | undefined;
  const storedReview = generationReviewCheckpointSchema.safeParse(storedJob.orchestration_private.generationReview);
  if (Object.hasOwn(storedJob.orchestration_private, "generationReview") && !storedReview.success) {
    throw Object.assign(new Error("The persisted generation review checkpoint cannot authorize this commit."), {
      code: "generation_review_acceptance_unavailable"
    });
  }
  if (storedReview.success) {
    assertActiveMainKeepPreservation(storedReview.data, storedJob.orchestration_private, story);
    assertAppliedFactFormatRepair(storedReview.data, storedJob.orchestration_private, story, storedJob);
  }
  if (storedJob.context_options?.storyMemoryPolicy) {
    const policy = storyMemoryPolicySnapshotSchema.parse(storedJob.context_options.storyMemoryPolicy);
    if (policy.policy.continuityReview !== "off") {
      const saved = storedJob.orchestration_private;
      const requestBody = saved.extension?.producingRequestBody ?? saved.validatedMainDraft?.requestBody;
      if (storedJob.streaming_segments_state?.provisionalSetId) throw Object.assign(new Error("Reviewed commit source or illustration gate is invalid."), { code: "continuity_review_unavailable" });
      let manifest: GenerationEvidenceManifest | undefined;
      try { if (requestBody && saved.sourceEvidenceManifest) manifest = bindManifestToProducingRequest(saved.sourceEvidenceManifest, requestBody); } catch { /* Only an observed unavailable result can commit without verified review inputs. */ }
      const auxiliaryRequestHashes = validatedChoiceRequestHashes(saved.choiceRepair, saved.validatedMainDraft?.story, policy.providerConfigurationFingerprint);
      const prompts = assertContinuityReviewPromptSnapshot(storedJob.prompt_snapshot, policy.policy.continuityReview);
      const normalBinding = {
        draftHash: sha256Hex(stableStringify(story)), producingRequestHash: requestBody ? sha256Hex(requestBody) : null, manifestHash: manifest?.manifestHash ?? null, auxiliaryRequestHashes,
        providerConfigurationHash: policy.providerConfigurationFingerprint, promptHash: prompts.continuityReview!.review.hash,
        promptProtocol: "story-continuity-review-v1", policyHash: policy.policyHash,
        ...(storedJob.orchestration_private.continuityReviewExecution?.enabled
          ? { reviewerExecutionSnapshotHash: storedJob.orchestration_private.continuityReviewExecution.snapshotHash }
          : {})
      } as const;
      const review = generationReviewCheckpointSchema.safeParse(saved.generationReview);
      const isFinalContinuityCheckpoint = review.success && review.data.state === "decided"
        && review.data.candidateScope === "final" && review.data.stage === "continuity";
      const hasFinalContinuityReview = isFinalContinuityCheckpoint
        && review.data.decisionJournal.some((entry) => entry.reviewId === review.data.reviewId
          && entry.revision === review.data.revision - 1 && entry.decision === "keep");
      if (hasFinalContinuityReview) {
        if (mechanicsLeakFields(story, { trackersInactive: storedJobTrackersInactive(job.generation_policy) }).length) {
          throw Object.assign(new Error("A kept generation candidate contains mechanics language."), { code: "mechanics_leak" });
        }
        assertGenerationReviewAcceptance(review.data, {
          jobId: storedJob.id, actorUserId: storedJob.owner_user_id, candidateScope: "final",
          candidateHash: sha256Hex(canonicalEvidenceJson(story)), stage: "continuity",
          findingsHash: generationReviewFindingsHash(review.data.reasons), ownerUserId: storedJob.owner_user_id,
          campaignId: storedJob.campaign_id, worldId: storedJob.world_id, worldVersionId: storedJob.world_version_id,
          baseIdentity: readGenerationBaseIdentity(storedJob.generation_base_identity),
          protocol: { version: storedJob.prompt_protocol_version, promptHash: prompts.continuityReview!.review.hash },
          policyHash: policy.policyHash, operationKind: storedJob.operation_kind, replacementTurnId: storedJob.replacement_turn_id
        });
        if (review.data.gateCandidate.producingResponseId !== response.responseId) {
          throw Object.assign(new Error("The saved generation review candidate was not produced by this response."), {
            code: "generation_review_acceptance_unavailable"
          });
        }
        const producingRequestHash = saved.extension?.producingRequestPayloadHash
          ?? saved.validatedMainDraft?.requestPayloadHash;
        if (!producingRequestHash || review.data.gateCandidate.producingRequestHash !== producingRequestHash) {
          throw Object.assign(new Error("The saved generation review candidate was not produced by the persisted request."), {
            code: "generation_review_acceptance_unavailable"
          });
        }
        const originalReview = continuityReviewCheckpointSchema.safeParse(saved.continuityReview);
        reviewAcceptanceAudit = {
          disposition: "accepted_by_user", reviewId: review.data.reviewId, revision: review.data.revision,
          candidateHash: review.data.gateCandidate.storyHash,
          originalVerdict: originalReview.success ? originalReview.data.verdict : "unavailable",
          originalReasonCodes: review.data.originalFindings,
          currentReasonCodes: review.data.reasons
        };
      } else {
        if (isFinalContinuityCheckpoint && !continuityReviewCheckpointSchema.safeParse(saved.continuityReview).success) {
          throw Object.assign(new Error("The final generation review has no valid Keep receipt."), {
            code: "generation_review_acceptance_unavailable"
          });
        }
        assertContinuityReviewCommit(policy.policy.continuityReview, saved.continuityReview, normalBinding);
      }
    }
  }
  const requestedSupersessionIds = [...new Set(story.canonical_fact_updates.flatMap((update) => update.supersedes_fact_ids))];
  if (requestedSupersessionIds.length) {
    const sentFactIds = new Set(input.sentFactIds ?? []);
    if (!input.sentFactIds || requestedSupersessionIds.some((id) => !sentFactIds.has(id))) {
      throw Object.assign(new Error("A canonical fact update referenced an ID that was not sent to the provider."), {
        code: "invalid_fact_supersession"
      });
    }
    const activeFacts = await client.query<{ id: string }>(
      `SELECT id FROM campaign_canonical_facts
        WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3 AND id=ANY($4::uuid[])
          AND valid_from_turn <= $5 AND (valid_until_turn IS NULL OR valid_until_turn > $5)
        FOR UPDATE`,
      [job.owner_user_id, job.campaign_id, job.world_version_id, requestedSupersessionIds, job.expected_turn_number - 1]
    );
    const activeIds = new Set(activeFacts.rows.map((fact) => fact.id));
    if (requestedSupersessionIds.some((id) => !activeIds.has(id))) {
      throw Object.assign(new Error("A canonical fact update referenced an inactive or out-of-scope fact."), {
        code: "invalid_fact_supersession"
      });
    }
  }
  const storedBaseIdentity = readGenerationBaseIdentity(job.generation_base_identity);
  const frozenStoryMemoryPolicy = storedJob.context_options?.storyMemoryPolicy
    ? storyMemoryPolicySnapshotSchema.parse(storedJob.context_options.storyMemoryPolicy) : null;
  try {
    assertGenerationBaseIdentityRecentWindowCompatibility(storedBaseIdentity, frozenStoryMemoryPolicy);
    assertGenerationPointOfViewMarkers({ storyMemoryPolicy: frozenStoryMemoryPolicy, baseIdentity: storedBaseIdentity,
      pointOfView: readFrozenGenerationPointOfView(storedJob.context_options) });
  } catch {
    throw Object.assign(new Error("The frozen generation identity is incompatible with its policy."), {
      code: "generation_checkpoint_incompatible"
    });
  }
  const frozenPointOfViewId = frozenPointOfViewCharacterId(storedBaseIdentity);
  await assertFrozenPointOfView(client, job, frozenPointOfViewId);
  const authority = await resolveGenerationAuthoritySnapshot(client, {
    ...(frozenPointOfViewId === null ? {} : { pointOfViewCharacterId: frozenPointOfViewId }),
    ownerUserId: job.owner_user_id,
    campaignId: job.campaign_id,
    operationKind: job.operation_kind,
    expectedTurnNumber: job.expected_turn_number,
    ...(hasGenerationCharacterAuthority(storedBaseIdentity) ? { baseIdentityVersion: storedBaseIdentity.version, castContextVersion: castContextVersionForProtocol(frozenStoryMemoryPolicy?.contextProtocol), ...(frozenStoryMemoryPolicy?.contextProtocol ? { contextProtocol: frozenStoryMemoryPolicy.contextProtocol } : {}), ...(frozenStoryMemoryPolicy?.castDiscoveryEnabled === undefined ? {} : { castDiscoveryEnabled: frozenStoryMemoryPolicy.castDiscoveryEnabled }), captureRecentWindow: storedBaseIdentity.recentWindowFingerprint !== undefined,
      ...(storedBaseIdentity.recentWindowTurns === undefined ? {} : { recentWindowTurns: storedBaseIdentity.recentWindowTurns }) } : {})
  });
  if (!matchesGenerationBaseIdentity(storedBaseIdentity, authority.baseIdentity)) {
    throw Object.assign(new Error("Campaign authority changed before this generation could commit."), {
      code: "stale_campaign"
    });
  }
  const campaignResult = await client.query<{
    active_turn_number: number;
    world_version_id: string;
    character_snapshot: Record<string, unknown> | null;
    character_tracking: CharacterTrackingSetting | null;
    world_content: Record<string, unknown>;
  }>(
    `SELECT c.active_turn_number, c.world_version_id, c.character_snapshot, c.character_tracking,
            wv.content AS world_content
       FROM campaigns c
       JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
      WHERE c.id = $1 AND c.owner_user_id = $2
      FOR UPDATE OF c`,
    [job.campaign_id, job.owner_user_id]
  );
  const campaign = campaignResult.rows[0];
  if (!campaign) throw new Error("Campaign disappeared before story commit.");
  const starting = await readStartingProfile(client, { ownerUserId: job.owner_user_id, campaignId: job.campaign_id });
  const entityCatalog = buildScopedEntityCatalog({
    worldContent: campaign.world_content,
    characterSnapshot: campaign.character_snapshot,
    characterProfile: starting.stored
  });
  const isReplacement = job.operation_kind === "replace_latest";
  const expectedCampaignTurn = isReplacement ? job.expected_turn_number : job.expected_turn_number - 1;
  if (campaign.active_turn_number !== expectedCampaignTurn) {
    throw Object.assign(new Error("Campaign advanced before this generation could commit."), {
      code: "stale_campaign"
    });
  }
  if (isReplacement) {
    const replacement = await client.query<{ id: string }>(
      `SELECT id FROM turns
        WHERE id = $1 AND campaign_id = $2 AND owner_user_id = $3 AND turn_number = $4 FOR UPDATE`,
      [job.replacement_turn_id, job.campaign_id, job.owner_user_id, job.expected_turn_number]
    );
    if (!replacement.rows[0]) {
      throw Object.assign(new Error("The turn selected for replacement changed before commit."), {
        code: "stale_campaign"
      });
    }
    const conflictingWork = await client.query(
      `SELECT 'image' AS kind FROM image_jobs
        WHERE campaign_id = $1 AND owner_user_id = $2 AND turn_id = $3 AND status IN ('queued','generating')
       UNION ALL
       SELECT 'chronicle' AS kind FROM chronicle_jobs
        WHERE campaign_id = $1 AND owner_user_id = $2 AND status = 'running'
       LIMIT 1`,
      [job.campaign_id, job.owner_user_id, job.replacement_turn_id]
    );
    if (conflictingWork.rows[0]) {
      throw Object.assign(new Error("Active derived work prevented the replacement from committing safely."), {
        code: "replacement_work_active"
      });
    }
  }
  const stateResult = await client.query<{
    trackers: unknown;
    rpg_stats: unknown;
    event_triggers: unknown;
    pending_event_triggers: unknown;
  }>(
    `SELECT trackers,rpg_stats,event_triggers,pending_event_triggers
       FROM campaign_state WHERE campaign_id = $1 AND owner_user_id = $2 FOR UPDATE`,
    [job.campaign_id, job.owner_user_id]
  );
  const trackerBase = isReplacement && Array.isArray(job.base_state_private?.trackers)
    ? job.base_state_private.trackers
    : stateResult.rows[0]?.trackers;
  const parsedPolicy = job.generation_policy === null ? null : generationPolicySnapshotSchema.safeParse(job.generation_policy);
  // Storyteller (story-only-v2) never sees or changes Game trackers, so whatever the provider returned is dropped.
  const trackersInactive = storytellerTrackersInactive(parsedPolicy?.success === true ? parsedPolicy.data : null);
  const trackers = trackersInactive ? trackerBase : applyCampaignTrackerUpdates(trackerBase, story.tracker_updates);
  if (trackersInactive && Array.isArray(story.tracker_updates) && story.tracker_updates.length > 0) {
    logger.warn({
      event: "story_only_tracker_updates_ignored", jobId: job.id, campaignId: job.campaign_id, updateCount: story.tracker_updates.length
    });
  }
  const storyOnly = job.generation_policy?.playMode === "story_only";
  const lockedMechanics = stateResult.rows[0];
  if (orchestration.extension && (
      orchestration.extension.finalStoryHash !== stableStringify(orchestration.extension.story)
      || stableStringify(story) !== orchestration.extension.finalStoryHash
      || !orchestration.validatedMainDraft
      || orchestration.extension.validatedMainDraftHash !== orchestration.validatedMainDraft.draftHash
      || !orchestration.extension.producingRequestPayloadHash
      || !Array.isArray(orchestration.extension.sentFactIds)
      || stableStringify([...(input.sentFactIds ?? [])].sort())
        !== stableStringify([...orchestration.extension.sentFactIds].sort()))) {
    throw Object.assign(new Error("The persisted final event story no longer matches its validated producing request."), {
      code: "generation_checkpoint_incompatible"
    });
  }
  const fulfilledEvents = storyOnly ? [] : [
    ...(orchestration.beforeEvents || []),
    // An after-event is fulfilled only when its immediate fiction was accepted.
    ...((orchestration.extension ? orchestration.afterEvents || [] : []).filter((event) => event.addTextAfter))
  ];
  const eventTriggers = storyOnly
    ? lockedMechanics?.event_triggers
    : applyTriggerHits(inputs.eventTriggers, fulfilledEvents, new Date().toISOString());
  const pendingEventTriggers = storyOnly ? lockedMechanics?.pending_event_triggers : (orchestration.afterEvents || [])
    .filter((event) => !event.addTextAfter || Boolean(orchestration.extensionError))
    .map(({ addTextAfter: _addTextAfter, ...event }) => event);
  const mechanicsPrivate = {
    roll: orchestration.roll || null,
    beforeEvents: orchestration.beforeEvents || [],
    afterEvents: orchestration.afterEvents || [],
    extensionApplied: Boolean(
      (orchestration.afterEvents || []).some((event) => event.addTextAfter)
      && !orchestration.extensionError
    )
  };
  if (isReplacement) {
    await client.query(
      `DELETE FROM campaign_state_edits
        WHERE campaign_id = $1 AND owner_user_id = $2 AND effective_turn_number > $3`,
      [job.campaign_id, job.owner_user_id, job.base_turn_number ?? 0]
    );
    await client.query(
      `DELETE FROM summary_checkpoints
        WHERE campaign_id = $1 AND owner_user_id = $2 AND through_turn > $3`,
      [job.campaign_id, job.owner_user_id, job.base_turn_number ?? 0]
    );
    await client.query(
      `DELETE FROM chronicle_jobs
        WHERE campaign_id = $1 AND owner_user_id = $2 AND status <> 'running'`,
      [job.campaign_id, job.owner_user_id]
    );
    await client.query(
      "DELETE FROM model_chains WHERE campaign_id = $1 AND owner_user_id = $2",
      [job.campaign_id, job.owner_user_id]
    );
    await client.query(
      "DELETE FROM turns WHERE id = $1 AND campaign_id = $2 AND owner_user_id = $3",
      [job.replacement_turn_id, job.campaign_id, job.owner_user_id]
    );
  }
  // A null point of view is the Starting Character. Creating its cast row here covers campaigns imported without one
  // and keeps the commit self-sufficient.
  const startingCharacterId = await ensureStartingCharacterCastRow(client, { ownerUserId: job.owner_user_id, campaignId: job.campaign_id });
  const turnResult = await client.query<{ id: string }>(
    `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, input_mode, input_mode_source, narration, choices,
       custom_action_suggestion, image_prompt, mechanics_private, state_snapshot_private, model_metadata, generation_policy,
       pov_character_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id`,
    [job.owner_user_id, job.campaign_id, job.expected_turn_number, job.action,
      job.resolved_input_mode, job.input_mode_source, story.narration, json(story.choices),
      story.custom_action_suggestion, story.image_prompt, json(mechanicsPrivate),
      json({
        scratchpad: story.scratchpad,
        trackers,
        ...(!trackersInactive && storedJob.orchestration_private.queuedResponsePolicy
          ? { acceptedTrackerUpdateEvidence: { version: 1, updates: story.tracker_updates } }
          : {}),
        eventTriggers,
        pendingEventTriggers,
        rpgStats: storyOnly ? lockedMechanics?.rpg_stats : inputs.rpgStats,
        continuitySummary: story.continuity_summary,
        canonicalFacts: story.canonical_facts,
        supersededFacts: story.superseded_facts,
        canonicalFactUpdates: story.canonical_fact_updates.map((update) => ({
          content: update.content,
          supersedesFactIds: update.supersedes_fact_ids
        })),
        openThreads: story.open_threads
      }),
      json({
        providerProfileId: provider.id,
        providerType: provider.providerType,
        model: provider.model,
        modelInstanceId: response.modelInstanceId,
        ...(provider.providerType === "manifest" && response.manifestRouting
          ? { manifestRouting: manifestRoutingSchema.parse(response.manifestRouting) } : {}),
        responseId: response.responseId,
        usage: response.usage,
        ...(provider.providerType === "manifest" && typeof response.usageReported === "boolean"
          ? { usageReported: response.usageReported } : {}),
        promptProtocolVersion: job.prompt_protocol_version,
        generationPolicy: job.generation_policy,
        contextFingerprint: input.contextFingerprint,
        contextDiagnostics: input.contextDiagnostics,
        chronicleRetrieval,
        ...(reviewAcceptanceAudit ? { reviewAcceptance: reviewAcceptanceAudit } : {})
      }), job.generation_policy === null ? null : json(job.generation_policy), frozenPointOfViewId ?? startingCharacterId]
  );
  const turnId = turnResult.rows[0]?.id;
  if (!turnId) throw new Error("Story turn insert did not return an ID.");
  // ADR 0046: an R0 node may have accepted turns after a binary rollback, so fill every earlier null.
  await client.query(
    "UPDATE turns SET pov_character_id=$1 WHERE campaign_id=$2 AND owner_user_id=$3 AND pov_character_id IS NULL",
    [startingCharacterId, job.campaign_id, job.owner_user_id]
  );
  await collaborators.attributeGenerationCostsToTurn(
    client,
    job.owner_user_id,
    job.campaign_id,
    job.id,
    turnId
  );
  if (storyOnly) {
    await client.query(
      `UPDATE campaign_state SET scratchpad_private = $3, scratchpad_safe_for_prompt = true, trackers = $4,
         revision = revision + 1, updated_at = now()
        WHERE campaign_id = $1 AND owner_user_id = $2`,
      [job.campaign_id, job.owner_user_id, story.scratchpad, json(trackers)]
    );
  } else {
    await client.query(
      `UPDATE campaign_state SET scratchpad_private = $3, scratchpad_safe_for_prompt = true, trackers = $4, event_triggers = $5,
         pending_event_triggers = $6, rpg_stats = $7, revision = revision + 1, updated_at = now()
        WHERE campaign_id = $1 AND owner_user_id = $2`,
      [job.campaign_id, job.owner_user_id, story.scratchpad, json(trackers), json(eventTriggers),
        json(pendingEventTriggers), json(inputs.rpgStats)]
    );
  }
  await client.query(
    "UPDATE campaigns SET active_turn_number = $3, updated_at = now() WHERE id = $1 AND owner_user_id = $2",
    [job.campaign_id, job.owner_user_id, job.expected_turn_number]
  );
  if (isReplacement) {
    await collaborators.memory.rebuildCampaignMemories(client, {
      chunkIndex: "caller",
      ownerUserId: job.owner_user_id,
      campaignId: job.campaign_id,
      worldVersionId: campaign.world_version_id
    });
    await applyCastBoundaryChange(client, { ownerUserId: job.owner_user_id, campaignId: job.campaign_id },
      { turnNumber: job.expected_turn_number, changeKey: `replacement:${job.id}:${turnId}` });
    await client.query(
      `INSERT INTO activity_events (owner_user_id, campaign_id, event_type, correlation_id, details)
       VALUES ($1,$2,'campaign_turn_replaced',$3,$4)`,
      [job.owner_user_id, job.campaign_id, job.id,
        json({ turnNumber: job.expected_turn_number, replacementTurnId: turnId })]
    );
  } else {
    await collaborators.memory.storeDerivedTurnMemories(client, {
      ownerUserId: job.owner_user_id,
      campaignId: job.campaign_id,
      worldVersionId: campaign.world_version_id,
      turnId,
      ordinal: job.expected_turn_number,
      derived: {
        continuitySummary: story.continuity_summary,
        canonicalFacts: story.canonical_facts,
        supersededFacts: story.superseded_facts,
        canonicalFactUpdates: story.canonical_fact_updates.map((update) => ({
          content: update.content,
          supersedesFactIds: update.supersedes_fact_ids
        })),
        openThreads: story.open_threads,
        entityCatalog
      }
    });
    const memory = buildTurnFictionMemory(
      { action: input.fictionAction, narration: story.narration },
      job.expected_turn_number
    );
    const entityMetadata = resolveEntityMetadata(memory.content, entityCatalog);
    await collaborators.memory.writeAcceptedTurnFiction(client, {
      chunkIndex: "caller",
      ownerUserId: job.owner_user_id,
      campaignId: job.campaign_id,
      worldVersionId: campaign.world_version_id,
      turnId,
      ordinal: job.expected_turn_number,
      action: input.fictionAction,
      inputMode: job.resolved_input_mode,
      narration: story.narration
    });
  }
  await enqueueChunkIndexBestEffort(client, collaborators.memory, {
    ownerUserId: job.owner_user_id,
    campaignId: job.campaign_id,
    worldVersionId: campaign.world_version_id
  });
  await client.query("SAVEPOINT accepted_turn_illustration_enqueue");
  const frozenAuxiliaryText = job.streaming_segments_state?.illustrationAuxiliaryText;
  const auxiliaryText = frozenAuxiliaryText === undefined ? input.illustrationAuxiliaryText : frozenAuxiliaryText;
  try {
    if (job.streaming_segments_state?.provisionalSetId) {
      const illustrationConfig = await collaborators.illustration.loadStreamingIllustrationConfig(
        client,
        { ownerUserId: job.owner_user_id, campaignId: job.campaign_id }
      ).catch(() => null);
      if (illustrationConfig) {
        await collaborators.illustration.promoteProvisionalSet(
          client,
          { ownerUserId: job.owner_user_id, campaignId: job.campaign_id, generationJobId: job.id, turnId },
          { finalNarration: story.narration, config: illustrationConfig,
            ...((job.streaming_segments_state?.illustrationTextExecutionSnapshot ?? input.illustrationTextExecutionSnapshot)
              ? { textExecutionSnapshot: job.streaming_segments_state?.illustrationTextExecutionSnapshot ?? input.illustrationTextExecutionSnapshot } : {}),
            ...(auxiliaryText ? { auxiliaryText } : {}) }
        );
      } else {
        await collaborators.illustration.enqueueAcceptedTurnIllustrationSegments(
          client,
          { ownerUserId: job.owner_user_id, campaignId: job.campaign_id, turnId },
          { generationJobId: job.id,
            ...(input.illustrationTextExecutionSnapshot ? { textExecutionSnapshot: input.illustrationTextExecutionSnapshot } : {}),
            ...(auxiliaryText ? { auxiliaryText } : {}) }
        );
      }
    } else {
      await collaborators.illustration.enqueueAcceptedTurnIllustrationSegments(
        client,
        { ownerUserId: job.owner_user_id, campaignId: job.campaign_id, turnId },
        { generationJobId: job.id,
          ...(input.illustrationTextExecutionSnapshot ? { textExecutionSnapshot: input.illustrationTextExecutionSnapshot } : {}),
          ...(auxiliaryText ? { auxiliaryText } : {}) }
      );
    }
    await client.query("RELEASE SAVEPOINT accepted_turn_illustration_enqueue");
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT accepted_turn_illustration_enqueue");
    await client.query("RELEASE SAVEPOINT accepted_turn_illustration_enqueue");
    if (job.streaming_segments_state?.provisionalSetId) {
      await client.query(
        `UPDATE generation_jobs
            SET streaming_segments_state = streaming_segments_state
              || '{"provisionalIllustrationReconciliation":"pending"}'::jsonb
          WHERE id=$1 AND owner_user_id=$2`,
        [job.id, job.owner_user_id]
      );
    }
    input.onIllustrationEnqueueError(error, turnId);
  }
  await collaborators.memory.enqueueEmbeddingReindex(client, {
    ownerUserId: job.owner_user_id,
    campaignId: job.campaign_id,
    worldVersionId: campaign.world_version_id
  });
  // Discovery and mentions follow the campaign's level as it stands on the locked row; the admission was prepared anyway.
  const tracking = campaignCharacterTracking(input.characterTracking, campaign.character_tracking);
  if (input.castLexicalMentions === true && tracking.mentions) await recordAcceptedTurnCastMentions(client, { ownerUserId: job.owner_user_id, campaignId: job.campaign_id }, turnId,
    () => logger.warn({ event: "cast_lexical_mentions_failed", campaignId: job.campaign_id, turnId, code: "enrichment_failed" }));
  if ((input.castDiscoveryExecution || input.castDiscoveryUnavailable) && tracking.discovery) {
    await enqueueCastDiscoveryWithClient(client, { scope: { ownerUserId: job.owner_user_id, campaignId: job.campaign_id },
      turnId, ...(input.castDiscoveryExecution ? { execution: input.castDiscoveryExecution } : { admissionUnavailable: true }), enabled: true });
  }
  const completed = await client.query<{ id: string }>(
    `UPDATE generation_jobs SET status = 'completed', result_turn_id = $3, provider_response_id = $4,
       provider_finish_reason = $5, completed_at = now(), updated_at = now(), lease_owner = NULL, lease_expires_at = NULL,
       partial_output = NULL, error_code = NULL, error_message = NULL
     WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $6 AND status = 'committing'
       AND lease_expires_at > now()
     RETURNING id`,
    [job.id, job.owner_user_id, turnId, response.responseId || null,
      response.finishReason || null, scope.workerId]
  );
  if (!completed.rows[0]) {
    throw Object.assign(new Error("Generation was cancelled or its lease was lost while marking the committed turn complete."), {
      code: "generation_cancelled"
    });
  }
  await captureGenerationActivity(client, job.id, job.owner_user_id, ["generation.completed"]);
  return { turnId };
}

function changed(result: { rows: readonly unknown[] }): boolean {
  return result.rows.length === 1;
}

function matchesGenerationBaseIdentity(
  stored: GenerationBaseIdentity,
  resolved: GenerationBaseIdentity
): boolean {
  return stableStringify(stored) === stableStringify(resolved);
}

export function createPostgresGenerationExecutionRepository(
  pool: DatabasePool
): GenerationClaimRepository & GenerationExecutionRepository {
  return {
    async claimNext(request) {
      return withTransaction(pool, async (client) => {
        await client.query("SELECT set_config('app.text_plan_protocol', '2', true)");
        const result = await client.query<{
          id: string;
          owner_user_id: string;
          campaign_id: string;
          provider_profile_id: string;
          expected_turn_number: number;
          operation_kind: "append" | "replace_latest";
          replacement_turn_id: string | null;
          attempts: number;
          prior_status: string;
        }>(
          `WITH candidate AS (
             SELECT id, status FROM generation_jobs
              WHERE status IN ('queued','replacement_queued')
                 OR (status IN ('assessing','generating','validating','committing') AND lease_expires_at < now())
              ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1
           )
           UPDATE generation_jobs j SET status = 'assessing', attempts = attempts + 1, lease_owner = $1,
                  lease_expires_at = now() + ($2::text || ' seconds')::interval, updated_at = now()
             FROM candidate WHERE j.id = candidate.id
           RETURNING j.id, j.owner_user_id, j.campaign_id, j.provider_profile_id,
                     j.expected_turn_number, j.operation_kind, j.replacement_turn_id, j.attempts, candidate.status AS prior_status`,
          [request.workerId, request.leaseSeconds]
        );
        if (result.rows[0] && result.rows[0].prior_status !== "assessing") await captureGenerationActivity(client, result.rows[0].id, result.rows[0].owner_user_id, ["generation.claimed"]);
        return result.rows[0] ? claimedGeneration(result.rows[0]) : null;
      });
    },

    async loadExecutionPayload(request) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<ExecutionPayloadRow>(
        `SELECT j.id, j.owner_user_id, j.campaign_id, j.provider_profile_id,
                j.expected_turn_number, j.operation_kind, j.replacement_turn_id,
                j.base_turn_number, j.base_state_private, j.base_scratchpad_safe_for_prompt,
                j.action, j.requested_input_mode, j.resolved_input_mode, j.input_mode_source,
                j.requested_model, j.context_options, j.prompt_protocol_version, j.prompt_snapshot,
                j.generation_base_identity, j.generation_policy,
                j.attempts, j.orchestration_private, j.streaming_segments_state,
                wv.world_id, c.world_version_id, c.legacy_settings, starting.character_profile, c.character_snapshot,
                cs.rpg_stats, cs.event_triggers, cs.pending_event_triggers,
                latest.state_snapshot_private
           FROM generation_jobs j
           JOIN campaigns c ON c.id = j.campaign_id AND c.owner_user_id = j.owner_user_id
           JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
           JOIN campaign_state cs ON cs.campaign_id = c.id AND cs.owner_user_id = c.owner_user_id
           JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id AND starting.owner_user_id = c.owner_user_id
           LEFT JOIN LATERAL (
             SELECT state_snapshot_private FROM turns
              WHERE campaign_id = c.id AND owner_user_id = c.owner_user_id
              ORDER BY turn_number DESC LIMIT 1
           ) latest ON true
          WHERE j.id = $1 AND j.owner_user_id = $2
            AND j.lease_owner = $3 AND j.status = 'assessing' AND j.lease_expires_at > now()
          FOR UPDATE OF j`,
        [request.claim.jobId, request.claim.ownerUserId, request.workerId]
      );
      const row = result.rows[0];
      if (!row) return null;
      let responseContractValid = true;
      try {
        row.orchestration_private = restoreGenerationRequestBodies(row.orchestration_private);
        await responseContractState(client, request.claim, row.orchestration_private);
      } catch { responseContractValid = false; }
      const storedReview = row.orchestration_private?.generationReview === undefined
        ? undefined : generationReviewCheckpointSchema.safeParse(row.orchestration_private.generationReview);
      if (!responseContractValid || (row.orchestration_private?.continuityReview !== undefined && !continuityReviewCheckpointSchema.safeParse(row.orchestration_private.continuityReview).success)
          || (storedReview !== undefined && (!storedReview.success
            || !generationReviewMatchesExecutionJob(storedReview.data, row)
            || !appliedFactFormatRepairMatchesExecutionJob(storedReview.data, row.orchestration_private, row)
            || !factFormatRepairApplicationsMatchExecutionJob(storedReview.data, row.orchestration_private, row)))
          || !hasValidFactFormatRepairApplications(row.orchestration_private?.factFormatRepairApplications)
          || !hasValidLogicalAttempt(row.orchestration_private?.logicalAttempt)
          || !hasValidPrimaryReservation(row.orchestration_private?.primaryReservation)
          || !hasValidPrimaryResult(row.orchestration_private?.primaryResult)
          || !hasValidSemanticRepair(row.orchestration_private?.semanticRepair)
          || !hasValidSceneCoverageRepair(row.orchestration_private?.sceneCoverageRepair)
          || !hasValidAutomaticRepair(row.orchestration_private?.automaticRepair)
          || !hasValidChoiceRepair(row.orchestration_private?.choiceRepair)
          || !hasValidEventCoverageRepair(row.orchestration_private?.eventCoverageRepair)) {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_checkpoint_incompatible',
                  error_message = 'Saved generation recovery state is invalid.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({ reason: "orchestration_repair_invalid" })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      const parsedPolicy = row.generation_policy === null ? null : generationPolicySnapshotSchema.safeParse(row.generation_policy);
      // A Story Direction protocol this build reads but cannot execute (the hook for a later version) is parked, not run.
      const policyNeedsUpgrade = parsedPolicy?.success === true && generationPolicyRequiresProtocolUpgrade(parsedPolicy.data);
      if (parsedPolicy !== null && (!parsedPolicy.success || policyNeedsUpgrade)) {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_checkpoint_incompatible',
                  error_message = $5,
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json(policyNeedsUpgrade
            ? { reason: "generation_policy_invalid", diagnostic: { code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue" } }
            : { reason: "generation_policy_invalid" }),
          policyNeedsUpgrade ? "Saved generation policy requires a newer protocol." : "Saved generation policy is invalid."]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      let storedBaseIdentity: GenerationBaseIdentity;
      try {
        storedBaseIdentity = readGenerationBaseIdentity(row.generation_base_identity) as GenerationBaseIdentity;
      } catch {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_checkpoint_incompatible',
                  error_message = 'Saved generation authority is invalid.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({ reason: "generation_base_identity_invalid" })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      let frozenStoryMemoryPolicy: StoryMemoryPolicySnapshot | null;
      let needsNewerBinary = false;
      try {
        const frozenContextOptions = row.context_options as Record<string, unknown>;
        frozenStoryMemoryPolicy = frozenContextOptions.storyMemoryPolicy
          ? storyMemoryPolicySnapshotSchema.parse(frozenContextOptions.storyMemoryPolicy) : null;
        // A newer binary's job is held before any re-resolve; its input stays exactly as frozen.
        const markers = { storyMemoryPolicy: frozenStoryMemoryPolicy, baseIdentity: storedBaseIdentity,
          pointOfView: readFrozenGenerationPointOfView(frozenContextOptions) };
        needsNewerBinary = generationJobNeedsNewerBinary(markers);
        if (!needsNewerBinary) {
          readFrozenContextLayout(frozenContextOptions);
          readFrozenHistoryRevision(frozenContextOptions, frozenStoryMemoryPolicy);
          readFrozenDialectRevision(frozenContextOptions);
          readFrozenCacheMarkerModel(frozenContextOptions);
          readFrozenPromptCacheLifetime(frozenContextOptions);
          readFrozenChatCompletions(frozenContextOptions);
          readFrozenReasoningEffort(frozenContextOptions);
          assertGenerationPointOfViewMarkers(markers);
          assertGenerationBaseIdentityRecentWindowCompatibility(storedBaseIdentity, frozenStoryMemoryPolicy);
        }
      } catch {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_checkpoint_incompatible',
                  error_message = 'Saved generation authority is incompatible with its frozen policy.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({ reason: "generation_base_identity_policy_invalid" })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      if (needsNewerBinary) {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'story_memory_policy_worker_incompatible',
                  error_message = 'Saved generation requires a newer worker.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({ reason: "story_memory_policy_worker_incompatible",
            diagnostic: { code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue" } })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      const frozenPointOfViewId = frozenPointOfViewCharacterId(storedBaseIdentity);
      let authority: Awaited<ReturnType<typeof resolveGenerationAuthoritySnapshot>>;
      try {
        await assertFrozenPointOfView(client, row, frozenPointOfViewId);
        authority = await resolveGenerationAuthoritySnapshot(client, {
          ...(frozenPointOfViewId === null ? {} : { pointOfViewCharacterId: frozenPointOfViewId }),
          ownerUserId: row.owner_user_id,
          campaignId: row.campaign_id,
          operationKind: row.operation_kind,
          expectedTurnNumber: row.expected_turn_number,
          ...(hasGenerationCharacterAuthority(storedBaseIdentity) ? { baseIdentityVersion: storedBaseIdentity.version, castContextVersion: castContextVersionForProtocol(frozenStoryMemoryPolicy?.contextProtocol), ...(frozenStoryMemoryPolicy?.contextProtocol ? { contextProtocol: frozenStoryMemoryPolicy.contextProtocol } : {}), ...(frozenStoryMemoryPolicy?.castDiscoveryEnabled === undefined ? {} : { castDiscoveryEnabled: frozenStoryMemoryPolicy.castDiscoveryEnabled }), captureRecentWindow: storedBaseIdentity.recentWindowFingerprint !== undefined,
            ...(storedBaseIdentity.recentWindowTurns === undefined ? {} : { recentWindowTurns: storedBaseIdentity.recentWindowTurns }) } : {})
        });
      } catch (error) {
        const detail = error as { code?: unknown; field?: unknown; pointOfViewCode?: unknown };
        if (detail.code === "pov_character_unavailable") {
          const transition = await client.query<{ id: string }>(
            `UPDATE generation_jobs
                SET status = 'recoverable', error_code = 'pov_character_unavailable', error_message = $5,
                    recovery_metadata = recovery_metadata || $4::jsonb,
                    lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
              WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
                AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
            [row.id, row.owner_user_id, request.workerId, json(pointOfViewRecoveryMetadata(detail.pointOfViewCode)), POINT_OF_VIEW_UNAVAILABLE_MESSAGE]
          );
          if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
          return null;
        }
        if (detail.code !== "authoritative_context_invalid") throw error;
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_checkpoint_incompatible',
                  error_message = 'Persisted campaign authority is invalid.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({
            reason: "authoritative_context_invalid",
            ...(typeof detail.field === "string" ? { field: detail.field } : {})
          })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      if (!matchesGenerationBaseIdentity(storedBaseIdentity, authority.baseIdentity)) {
        const transition = await client.query<{ id: string }>(
          `UPDATE generation_jobs
              SET status = 'recoverable', error_code = 'generation_authority_stale',
                  error_message = 'Campaign changed before generation could start.',
                  recovery_metadata = recovery_metadata || $4::jsonb,
                  lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
              AND status = 'assessing' AND lease_expires_at > now() RETURNING id`,
          [row.id, row.owner_user_id, request.workerId, json({ reason: "generation_authority_stale" })]
        );
        if (transition.rows[0]) await captureGenerationActivity(client, row.id, row.owner_user_id, ["generation.recoverable"]);
        return null;
      }
      const {
        legacy_settings: _legacySettings,
        rpg_stats: _rpgStats,
        event_triggers: _eventTriggers,
        pending_event_triggers: _pendingEventTriggers,
        state_snapshot_private: _stateSnapshot,
        character_profile: _characterProfile,
        character_snapshot: _characterSnapshot,
        ...payload
      } = row;
      return { ...payload, generation_base_identity: storedBaseIdentity, orchestration_inputs: orchestrationInputs(row) };
      });
    },

    async renewLease(scope, leaseSeconds) {
      return changed(await pool.query<{ id: string }>(
        `UPDATE generation_jobs
            SET lease_expires_at = now() + ($4::text || ' seconds')::interval, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
            AND status IN ('assessing','generating','validating','committing')
            AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId, leaseSeconds]
      ));
    },

    async markGenerating(scope) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET status = 'generating', updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'assessing'
              AND lease_expires_at > now()
            RETURNING id`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        if (changed(result)) await captureGenerationActivity(client, scope.jobId, scope.ownerUserId, ["generation.generating"]);
        return changed(result);
      });
    },

    async restartAfterSemanticRepair(scope) {
      return changed(await pool.query<{ id: string }>(
        `UPDATE generation_jobs SET status = 'assessing', updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'validating'
            AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId]
      ));
    },

    async saveOrchestration(scope, value) {
      const safeContextDiagnostic = projectSafeGenerationDiagnostic(value.contextDiagnostic);
      return withTransaction(pool, async (client) => {
        const locked = await client.query<{ orchestrationPrivate: GenerationOrchestrationState }>(
          `SELECT orchestration_private AS "orchestrationPrivate" FROM generation_jobs
            WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3
              AND status IN ('assessing','generating','validating','committing') AND lease_expires_at > now() FOR UPDATE`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        const prior = locked.rows[0]?.orchestrationPrivate;
        if (!prior) return false;
        // A dispatch can advance the status, but cannot exchange the bytes
        // behind existing references within the same reserved attempt.
        const previous = prior.primaryReservation;
        const next = value.primaryReservation;
        if (previous && next && previous.attempt === next.attempt &&
          (previous.requestPayloadHash !== next.requestPayloadHash || previous.requestBody !== next.requestBody
            || previous.providerConfigurationHash !== next.providerConfigurationHash)) return false;
        if ((value.primaryResult && Object.hasOwn(value.primaryResult, "requestBodyRef"))
          || (value.validatedMainDraft && Object.hasOwn(value.validatedMainDraft, "requestBodyRef"))) return false;
        const { queuedResponsePolicy: _queued, frozenResponseContracts: _frozen, textExecutionRouteBasis: _basis, textExecutionPlan: _plan,
          continuityReviewExecution: _reviewExecution, auxiliaryTextExecution: _auxiliaryExecution,
          responseContractInvocations: _ledger, preparedResponseFailures: suppliedFailures, ...mutable } = value;
        const priorFailures = prior.preparedResponseFailures;
        const appendOnly = priorFailures === undefined || (suppliedFailures !== undefined
          && priorFailures.every((entry) => suppliedFailures.some((candidate) => stableStringify(candidate) === stableStringify(entry))));
        const merged: GenerationOrchestrationState = {
          ...mutable,
          ...(prior.continuityReviewExecution === undefined ? {} : { continuityReviewExecution: prior.continuityReviewExecution }),
          ...(prior.auxiliaryTextExecution === undefined ? {} : { auxiliaryTextExecution: prior.auxiliaryTextExecution }),
          ...(prior.textExecutionRouteBasis === undefined ? {} : { textExecutionRouteBasis: prior.textExecutionRouteBasis }),
          ...(prior.textExecutionPlan === undefined ? {} : { textExecutionPlan: prior.textExecutionPlan }),
          ...(prior.queuedResponsePolicy === undefined ? {} : { queuedResponsePolicy: prior.queuedResponsePolicy }),
          ...(prior.frozenResponseContracts === undefined ? {} : { frozenResponseContracts: prior.frozenResponseContracts }),
          ...(prior.responseContractInvocations === undefined ? {} : { responseContractInvocations: prior.responseContractInvocations }),
          ...(priorFailures === undefined ? (suppliedFailures === undefined ? {} : { preparedResponseFailures: suppliedFailures })
            : appendOnly ? { preparedResponseFailures: suppliedFailures } : { preparedResponseFailures: priorFailures })
        };
        if (!hasValidPrimaryReservation(merged.primaryReservation) || !hasValidPrimaryResult(merged.primaryResult)) return false;
        await responseContractState(client, scope, merged);
        return changed(await client.query<{ id: string }>(
        `UPDATE generation_jobs SET orchestration_private =
              CASE WHEN $4::jsonb ? 'generationReview' THEN ($4::jsonb - 'queuedResponsePolicy' - 'frozenResponseContracts' - 'responseContractInvocations' - 'textExecutionPlan' - 'textExecutionRouteBasis' - 'continuityReviewExecution' - 'auxiliaryTextExecution')
                   WHEN orchestration_private ? 'generationReview' THEN (($4::jsonb - 'queuedResponsePolicy' - 'frozenResponseContracts' - 'responseContractInvocations' - 'textExecutionPlan' - 'textExecutionRouteBasis' - 'continuityReviewExecution' - 'auxiliaryTextExecution') || jsonb_build_object('generationReview', orchestration_private->'generationReview'))
                   ELSE ($4::jsonb - 'queuedResponsePolicy' - 'frozenResponseContracts' - 'responseContractInvocations' - 'textExecutionPlan' - 'textExecutionRouteBasis' - 'continuityReviewExecution' - 'auxiliaryTextExecution')
               END
               || CASE WHEN orchestration_private ? 'continuityReviewExecution' THEN jsonb_build_object('continuityReviewExecution', orchestration_private->'continuityReviewExecution') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'auxiliaryTextExecution' THEN jsonb_build_object('auxiliaryTextExecution', orchestration_private->'auxiliaryTextExecution') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'textExecutionRouteBasis' THEN jsonb_build_object('textExecutionRouteBasis', orchestration_private->'textExecutionRouteBasis') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'textExecutionPlan' THEN jsonb_build_object('textExecutionPlan', orchestration_private->'textExecutionPlan') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'queuedResponsePolicy' THEN jsonb_build_object('queuedResponsePolicy', orchestration_private->'queuedResponsePolicy') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'frozenResponseContracts' THEN jsonb_build_object('frozenResponseContracts', orchestration_private->'frozenResponseContracts') ELSE '{}'::jsonb END
               || CASE WHEN orchestration_private ? 'responseContractInvocations' THEN jsonb_build_object('responseContractInvocations', orchestration_private->'responseContractInvocations') ELSE '{}'::jsonb END
               || CASE
                    WHEN orchestration_private ? 'preparedResponseFailures'
                      AND ($4::jsonb ? 'preparedResponseFailures')
                      AND ($4::jsonb->'preparedResponseFailures') @> (orchestration_private->'preparedResponseFailures')
                      THEN jsonb_build_object('preparedResponseFailures', $4::jsonb->'preparedResponseFailures')
                    WHEN orchestration_private ? 'preparedResponseFailures'
                      THEN jsonb_build_object('preparedResponseFailures', orchestration_private->'preparedResponseFailures')
                    WHEN $4::jsonb ? 'preparedResponseFailures'
                      THEN jsonb_build_object('preparedResponseFailures', $4::jsonb->'preparedResponseFailures')
                    ELSE '{}'::jsonb END,
            recovery_metadata = CASE WHEN $5::jsonb IS NULL THEN recovery_metadata ELSE recovery_metadata || jsonb_build_object('diagnostic',$5::jsonb) END,
            updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
            AND status IN ('assessing','generating','validating','committing')
            AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId, json(storeGenerationRequestBodies(merged)), safeContextDiagnostic ? json(safeContextDiagnostic) : null]
        ));
      });
    },

    async saveFrozenResponseContracts(scope, expectedQueuedPolicyHash, value) {
      const parsed = readFrozenResponseContractsVersioned(value);
      if (!parsed) throw new Error("Frozen response contracts are required.");
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ orchestrationPrivate: GenerationOrchestrationState }>(
          `SELECT orchestration_private AS "orchestrationPrivate" FROM generation_jobs
            WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status='assessing' AND lease_expires_at > now() FOR UPDATE`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        const row = result.rows[0];
        if (!row) return null;
        const stored = row.orchestrationPrivate;
        const queued = readQueuedResponsePolicyVersioned(stored.queuedResponsePolicy);
        if (!queued || queued.version !== parsed.version || queuedResponsePolicyVersionedHash(queued) !== expectedQueuedPolicyHash
          || queuedResponsePolicyVersionedHash(parsed.queuedPolicy) !== expectedQueuedPolicyHash) return null;
        const existing = readFrozenResponseContractsVersioned(stored.frozenResponseContracts);
        if (existing) return existing;
        const write = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET orchestration_private=orchestration_private || jsonb_build_object('frozenResponseContracts',$4::jsonb), updated_at=now()
            WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status='assessing' AND lease_expires_at > now()
              AND NOT orchestration_private ? 'frozenResponseContracts' RETURNING id`,
          [scope.jobId, scope.ownerUserId, scope.workerId, json(parsed)]
        );
        if (!write.rows[0]) return null;
        return parsed;
      });
    },

    async reserveResponseContractInvocation(scope, input) {
      if (input.version === 2) readAttemptResponseContractAuditV2(input.request);
      else readAttemptResponseContractAudit(input.request);
      if (input.request.returnedModel !== null || input.request.returnedProviderRoute !== null || input.request.diagnosticCode !== null) return null;
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ orchestrationPrivate: GenerationOrchestrationState }>(
          `SELECT orchestration_private AS "orchestrationPrivate" FROM generation_jobs
            WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status IN ('assessing','generating','validating') AND lease_expires_at > now() FOR UPDATE`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        const row = result.rows[0]; if (!row) return null;
        await responseContractState(client, scope, row.orchestrationPrivate);
        const frozen = readFrozenResponseContractsVersioned(row.orchestrationPrivate.frozenResponseContracts);
        const logicalAttempt = row.orchestrationPrivate.logicalAttempt;
        if (!logicalAttempt || !hasValidLogicalAttempt(logicalAttempt) || input.logicalAttemptId !== logicalAttempt.id
          || !frozen || frozen.version !== (input.version === 2 ? 2 : 1)
          || frozen.selectionHash !== input.request.selectionHash) return null;
        const ledger = [...(responseContractInvocations(row.orchestrationPrivate.responseContractInvocations) ?? [])];
        if (input.version === 2) {
          if (frozen.version !== 2 || !frozen.queuedPolicy.invocationKeys.includes(input.invocationKey)
            || !responseContractOperationV2MatchesInvocation(input.operation, input.invocationKey)
            || !auditMatchesFrozenInvocationV2(frozen, input.invocationKey, input.request)
            || input.request.operationPromptHash !== sha256Hex(input.trustedOperationPrompt)) return null;
          let bound;
          try { bound = bindFrozenResponseContractInvocationV2({ frozen, invocationKey: input.invocationKey, operation: input.operation, routeBasis: input.routeBasis, plan: input.plan, trustedOperationPrompt: input.trustedOperationPrompt }); } catch { return null; }
          if (bound.authority.kind === "preset_trusted") {
            if (input.request.planHash !== bound.authority.planHash || input.request.routeBasisHash !== bound.authority.routeBasisHash) return null;
            const plan = readTextExecutionPlan(input.plan);
            if (!plan || !plan.candidates.some((candidate) => candidate.modelId === input.request.requestedModel)) return null;
            const savedBasis = readTextExecutionRouteBasis(row.orchestrationPrivate.textExecutionRouteBasis);
            if (!savedBasis || savedBasis.routeBasisHash !== bound.authority.routeBasisHash) return null;
          } else if (input.request.planHash !== null || input.request.routeBasisHash !== null) return null;
          const id = responseContractInvocationAuditIdV2(scope.jobId, input.logicalAttemptId, input.invocationKey, input.operation, input.requestPayloadHash);
          const existing = ledger.find((item) => item.id === id);
          if (existing) return existing.version === 2 && stableStringify(existing) === stableStringify({ ...existing, request: input.request }) ? existing : null;
          if (ledger.length >= responseContractInvocationLedgerLimit) return null;
          const entry = readResponseContractInvocationAuditVersioned({ version: 2, id, logicalAttemptId: input.logicalAttemptId, invocationKey: input.invocationKey, operation: input.operation, requestPayloadHash: input.requestPayloadHash, request: input.request, status: "reserved", reservedAt: new Date().toISOString(), dispatchedAt: null, completedAt: null, response: null });
          ledger.push(entry);
          const write = await client.query<{ id: string }>(`UPDATE generation_jobs SET orchestration_private=orchestration_private || jsonb_build_object('responseContractInvocations',$4::jsonb), updated_at=now() WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status IN ('assessing','generating','validating') AND lease_expires_at > now() RETURNING id`, [scope.jobId, scope.ownerUserId, scope.workerId, json(ledger)]);
          return write.rows[0] ? entry : null;
        }
        const v1InvocationKey = responseInvocationKeySchema.parse(input.invocationKey);
        const v1Operation = responseContractOperationSchema.parse(input.operation);
        if (frozen.version !== 1 || !frozen.queuedPolicy.invocationKeys.includes(v1InvocationKey)
          || !operationMatchesInvocation(v1Operation, v1InvocationKey)
          || !auditMatchesFrozenInvocation(frozen, v1InvocationKey, input.request)) return null;
        // Claim attempts are leases, not provider-authorized work. Only the persisted logical-attempt identity changes an operation id.
        const id = responseContractInvocationAuditId(scope.jobId, input.logicalAttemptId, input.invocationKey, input.operation, input.requestPayloadHash);
        const existing = ledger.find((item) => item.id === id);
        if (existing) {
          if (existing.logicalAttemptId !== input.logicalAttemptId || existing.invocationKey !== input.invocationKey
            || existing.operation !== input.operation || existing.requestPayloadHash !== input.requestPayloadHash
            || stableStringify(existing.request) !== stableStringify(input.request)) return null;
          return existing;
        }
        if (ledger.length >= responseContractInvocationLedgerLimit) return null;
        const entry = readResponseContractInvocationAudit({ version: 1, id, logicalAttemptId: input.logicalAttemptId, invocationKey: input.invocationKey,
          operation: input.operation, requestPayloadHash: input.requestPayloadHash, request: input.request,
          status: "reserved", reservedAt: new Date().toISOString(), dispatchedAt: null, completedAt: null, response: null });
        ledger.push(entry);
        const write = await client.query<{ id: string }>(`UPDATE generation_jobs SET orchestration_private=orchestration_private || jsonb_build_object('responseContractInvocations',$4::jsonb), updated_at=now() WHERE id=$1 AND owner_user_id=$2 AND lease_owner=$3 AND status IN ('assessing','generating','validating') AND lease_expires_at > now() RETURNING id`, [scope.jobId, scope.ownerUserId, scope.workerId, json(ledger)]);
        if (!write.rows[0]) return null;
        return entry;
      });
    },

    async markResponseContractInvocationDispatched(scope, invocationId, expectedRequestPayloadHash) {
      return updateResponseContractInvocation(pool, scope, invocationId, "dispatched", expectedRequestPayloadHash);
    },

    async completeResponseContractInvocation(scope, invocationId, response) {
      return updateResponseContractInvocation(pool, scope, invocationId, "completed", undefined, response);
    },

    async pauseForReview(scope, checkpoint) {
      const parsed = generationReviewCheckpointSchema.parse(checkpoint);
      return withTransaction(pool, async (client) => {
      const actual = await client.query<{ campaignId: string; worldId: string; worldVersionId: string | null; baseIdentity: GenerationBaseIdentity; providerProfileId: string; promptProtocolVersion: string; expectedTurnNumber: number; operationKind: "append" | "replace_latest"; replacementTurnId: string | null; prior: Record<string, unknown> }>(
        `SELECT j.campaign_id AS "campaignId", w.id AS "worldId", c.world_version_id AS "worldVersionId",
                j.generation_base_identity AS "baseIdentity", j.provider_profile_id AS "providerProfileId", j.prompt_protocol_version AS "promptProtocolVersion", j.expected_turn_number AS "expectedTurnNumber",
                j.operation_kind AS "operationKind", j.replacement_turn_id AS "replacementTurnId", j.orchestration_private AS prior
           FROM generation_jobs j JOIN campaigns c ON c.id=j.campaign_id AND c.owner_user_id=j.owner_user_id
           JOIN world_versions v ON v.id=c.world_version_id JOIN worlds w ON w.id=v.world_id
          WHERE j.id=$1 AND j.owner_user_id=$2 AND j.lease_owner=$3
            AND j.status IN ('assessing','generating','validating','committing') AND j.lease_expires_at > now() FOR UPDATE OF j`,
        [scope.jobId, scope.ownerUserId, scope.workerId]
      );
      const job = actual.rows[0];
      if (!job) return false;
      const candidate = parsed.gateCandidate;
      if (candidate.ownerUserId !== scope.ownerUserId || candidate.campaignId !== job.campaignId || candidate.worldId !== job.worldId
          || candidate.worldVersionId !== job.worldVersionId || candidate.expectedTurnNumber !== job.expectedTurnNumber
          || stableStringify(candidate.baseIdentity) !== stableStringify(readGenerationBaseIdentity(job.baseIdentity))
          || candidate.provider.profileId !== job.providerProfileId || parsed.operationKind !== job.operationKind
          || candidate.protocol.version !== job.promptProtocolVersion || parsed.replacementTurnId !== job.replacementTurnId) return false;
      const rawPrior = job.prior?.generationReview;
      const prior = rawPrior === undefined ? undefined : generationReviewCheckpointSchema.safeParse(rawPrior);
      if (prior && !prior.success) return false;
      if (prior?.success) {
        if (parsed.revision <= prior.data.revision || parsed.decisionJournal.length < prior.data.decisionJournal.length
            || stableStringify(parsed.originalCandidate) !== stableStringify(prior.data.originalCandidate)
            || stableStringify(parsed.originalFindings) !== stableStringify(prior.data.originalFindings)
            || stableStringify(parsed.decisionJournal.slice(0, prior.data.decisionJournal.length)) !== stableStringify(prior.data.decisionJournal)) return false;
      }
      const transition = await client.query<{ id: string }>(
        `UPDATE generation_jobs
            SET status = 'recoverable', orchestration_private = orchestration_private || jsonb_build_object('generationReview', $4::jsonb),
                error_code = 'generation_review_required', error_message = 'Generation requires review before it can continue.',
                lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
            AND status IN ('assessing','generating','validating','committing') AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId, json(parsed)]
      );
      if (changed(transition)) await captureGenerationActivity(client, scope.jobId, scope.ownerUserId, ["generation.review_required"]);
      return changed(transition);
      });
    },

    async savePartialNarration(scope, narration) {
      return changed(await pool.query<{ id: string }>(
        `UPDATE generation_jobs SET partial_output = $4, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'generating'
            AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId, narration]
      ));
    },

    async saveStreamingSegments(scope, value) {
      return changed(await pool.query<{ id: string }>(
        `UPDATE generation_jobs SET streaming_segments_state = $4, updated_at = now()
          WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'generating'
            AND lease_expires_at > now()
          RETURNING id`,
        [scope.jobId, scope.ownerUserId, scope.workerId, json(value)]
      ));
    },

    async recordAttempt(input) {
      const result = await pool.query(
        `WITH authorized_job AS MATERIALIZED (
           SELECT id FROM generation_jobs
            WHERE id = $2 AND owner_user_id = $1 AND lease_owner = $11
              AND status IN ('assessing','generating','validating','committing')
              AND lease_expires_at > now()
            FOR UPDATE
         )
         INSERT INTO generation_attempts (
           owner_user_id, generation_job_id, attempt_number, recovery_kind, request_metadata,
           response_metadata, provider_response_id, finish_reason, raw_output, validation_errors, completed_at
         ) SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now()
             FROM authorized_job
         ON CONFLICT (generation_job_id, attempt_number) DO UPDATE SET
           response_metadata = CASE WHEN $12 THEN EXCLUDED.response_metadata ELSE generation_attempts.response_metadata END,
           provider_response_id = CASE WHEN $12 THEN EXCLUDED.provider_response_id ELSE generation_attempts.provider_response_id END,
           finish_reason = CASE WHEN $12 THEN EXCLUDED.finish_reason ELSE generation_attempts.finish_reason END,
           raw_output = CASE WHEN $12 THEN EXCLUDED.raw_output ELSE generation_attempts.raw_output END,
           validation_errors = CASE WHEN $12 THEN EXCLUDED.validation_errors ELSE generation_attempts.validation_errors END,
           completed_at = CASE WHEN $12 THEN now() ELSE generation_attempts.completed_at END
         RETURNING generation_job_id`,
        [input.ownerUserId, input.jobId, input.attemptNumber, input.recoveryKind,
          json(input.requestMetadata), json(input.responseMetadata), input.providerResponseId,
          input.finishReason, input.rawOutput, json(input.validationErrors), input.workerId,
          input.overwrite]
      );
      if (!changed(result)) {
        throw Object.assign(new Error("Generation attempt owner, lease, or source state no longer matched."), {
          code: "generation_cancelled"
        });
      }
    },

    async markRecoverable(input) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET status = 'recoverable', provider_response_id = $4,
             provider_finish_reason = $5, error_code = $6, error_message = $7,
             recovery_metadata = recovery_metadata || $8::jsonb,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
           WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
             AND status IN ('assessing','generating','validating','committing')
             AND lease_expires_at > now()
           RETURNING id`,
          [input.jobId, input.ownerUserId, input.workerId, input.providerResponseId,
            input.providerFinishReason, input.errorCode, input.errorMessage,
            json(input.recoveryMetadata)]
        );
        if (changed(result)) await captureGenerationActivity(client, input.jobId, input.ownerUserId, ["generation.recoverable"]);
        return changed(result);
      });
    },

    async markValidating(scope) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET status = 'validating', updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'generating'
              AND lease_expires_at > now()
            RETURNING id`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        if (changed(result)) await captureGenerationActivity(client, scope.jobId, scope.ownerUserId, ["generation.validating"]);
        return changed(result);
      });
    },

    async markCommitting(scope) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET status = 'committing', updated_at = now()
            WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3 AND status = 'validating'
              AND lease_expires_at > now()
            RETURNING id`,
          [scope.jobId, scope.ownerUserId, scope.workerId]
        );
        if (changed(result)) await captureGenerationActivity(client, scope.jobId, scope.ownerUserId, ["generation.committing"]);
        return changed(result);
      });
    },

    async commitAcceptedTurn(input) {
      return withTransaction(pool, (client) => commitAcceptedTurn(client, input));
    },

    async markFailed(input) {
      return withTransaction(pool, async (client) => {
        const result = await client.query<{ id: string }>(
          `UPDATE generation_jobs SET status = 'failed', error_code = $4, error_message = $5,
             partial_output = CASE WHEN $7::jsonb->>'code' = 'provider_refusal' THEN NULL ELSE partial_output END,
             recovery_metadata = recovery_metadata || $6::jsonb,
             orchestration_private = CASE WHEN $7::jsonb IS NULL THEN orchestration_private
               ELSE orchestration_private || jsonb_build_object('lastFailureDiagnostic', $7::jsonb) END,
             lease_owner = NULL, lease_expires_at = NULL, updated_at = now()
           WHERE id = $1 AND owner_user_id = $2 AND lease_owner = $3
             AND status IN ('assessing','generating','validating','committing')
             AND lease_expires_at > now()
           RETURNING id`,
          [input.jobId, input.ownerUserId, input.workerId, input.errorCode,
            input.errorMessage, json(input.recoveryMetadata), input.lastFailureDiagnostic ? json(input.lastFailureDiagnostic) : null]
        );
        if (changed(result)) await captureGenerationActivity(client, input.jobId, input.ownerUserId, ["generation.failed"], input.lastFailureDiagnostic);
        return changed(result);
      });
    }
  };
}
