import { createHash } from "node:crypto";
import { PreparedRouteTerminalError } from "../../packages/story-engine/src/preset-route-execution.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CampaignTrackerUpdateError } from "../../packages/domain/src/campaign-trackers.js";
import { deriveTextExecutionPlan, presetPromptInjectedRemotely, STORY_PRESET_ROUTE_PROTOCOL_V2, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import type {
  ClaimedGeneration,
  IllustrationGenerationTransactionPort
} from "../../packages/application/src/index.js";
import type { FactFormatRepairApplication, GenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import type { GenerationExecutionPayload } from "../../packages/database/src/generation-execution-repository.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { auxiliaryTextExecutionSnapshotHash } from "../../packages/contracts/src/auxiliary-text-execution.js";
import { PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { storyTurnOutputSchema } from "../../packages/contracts/src/generation.js";
import { defaultStoryMemoryPolicy, effectiveProviderConfigurationFingerprint, storyMemoryPolicyHash, storyMemoryPolicySchema } from "../../packages/contracts/src/story-memory-policy.js";
import { HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, castStoryMemoryPromptCompatibilityIdentity } from "../../packages/contracts/src/story-prompt.js";
import { queuedResponsePolicyV2Schema } from "../../packages/contracts/src/generation-response-contract.js";
import { characterFictionAuthority, sha256, stableStringify } from "../../packages/domain/src/index.js";
import { canonicalEvidenceJson, readStoryEvidenceFromSource } from "../../packages/application/src/memory/generation-context.js";
import { ContextBudgetError } from "../../packages/story-engine/src/context-budget.js";
import { ProviderTransportError } from "../../packages/story-engine/src/provider-http.js";
import { estimatedInputSafetyAllowanceTokens } from "../../packages/story-engine/src/provider-request.js";
import { continuityReviewCheckpointSchema, reviewBindingHash } from "../../packages/application/src/memory/continuity-review-checkpoint.js";
import { projectGenerationFailureDiagnostic } from "../../packages/contracts/src/generation-review.js";
import { currentStoryOnlyGenerationPolicy, generationExecutionProtocolIdentity, PreparedResponseContractError, SCHEMA_NOT_ENFORCED_CODE, serializeProviderRequest, storyOnlyPromptSnapshot, STORY_WITHOUT_FOLLOW_UPS, TURN_FOLLOW_UPS_SYSTEM, type ProviderRequest } from "../../packages/story-engine/src/index.js";
import {
  createGenerationExecutor,
  castAdmissionFailureReason,
  castDiscoveryAdmissionExecution,
  completeContinuityReviewTechnicalFailure,
  callCampaignTextProvider,
  appendFactFormatRepairApplication,
  bindCampaignTextExecutionPlan,
  deriveCampaignTextExecutionPlan,
  bindCampaignResponseContract,
  responseContractInvocationDetails,
  generationContextFingerprint,
  planGenerationPromptContext,
  preparePrimaryReservation,
  semanticRepairScope,
  sentCanonicalFactIds,
  type GenerationExecutionCollaborators, serializeFrozenCampaignRequest } from "../../services/runtime/src/generation-executor-adapter.js";
import { castPreviewDelivery } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { resolveContinuityReviewExecution } from "../../services/runtime/src/continuity-review-execution.js";
import { resolveGenerationResponseContractsV2 } from "../../services/runtime/src/generation-response-contract.js";
import { validatePreparedContinuityReviewResult } from "../../services/runtime/src/story-continuity-review-adapter.js";
import { providerPromptProtocolVersion } from "../../services/runtime/src/provider-application-composition.js";
import { getProviderOutputSchemaV2, type ProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { appendStoryOutputEncodingContract, STORY_OUTPUT_ENCODING_CONTRACT_V3 } from "../../packages/contracts/src/story-prompt.js";
import { composeEffectiveStorySystemPrompt } from "../../packages/story-engine/src/effective-story-system-prompt.js";
import type { ResponseFormatEligibilityV2 } from "../../packages/contracts/src/text-response-format.js";
import { prepareGenerationReview } from "../../services/runtime/src/generation-review-adapter.js";
import { generationReviewCheckpointSchema, type GenerationReviewCheckpoint } from "../../packages/application/src/generation/review-checkpoint.js";
import { DEDICATED_CHUNKED_AUDIT } from "../fixtures/chronicle-retrieval-audits.js";
import { logger } from "../../packages/logger/src/index.js";

const claim: ClaimedGeneration = {
  jobId: "00000000-0000-4000-8000-000000000001",
  ownerUserId: "00000000-0000-4000-8000-000000000002",
  campaignId: "00000000-0000-4000-8000-000000000003",
  providerProfileId: "00000000-0000-4000-8000-000000000004",
  expectedTurnNumber: 3,
  attempts: 1,
  operationKind: "append",
  replacementTurnId: null
};

describe("cast discovery admission execution", () => {
  it("loads the owner-scoped live execution for route-basis jobs with the queued model selection", async () => {
    const routeBasis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
      preset: { slug: "night-shift", versionId: "v1", configHash: "a".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "Use spare prose.", parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile-r7", authorityRevision: "authority-r3", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2", routeBasisHash: "b".repeat(64)
    };
    const job = { ...completeGenerationExecutionPayload(), requested_model: "@preset/night-shift",
      orchestration_private: { textExecutionRouteBasis: routeBasis } };
    const frozenStoryProvider = { id: claim.providerProfileId, model: "story-model", executionRevision: undefined };
    const liveExecution = { id: claim.providerProfileId, model: "@preset/night-shift", executionRevision: "profile-r7",
      authorityRevision: "authority-r3", textSelection: { kind: "openrouter_preset" as const, slug: "night-shift" } } as Awaited<ReturnType<GenerationExecutionCollaborators["loadTextExecution"]>>;
    const loadTextExecution = vi.fn(async (..._args: [string, string, string?]) => liveExecution);

    const result = await castDiscoveryAdmissionExecution(job, frozenStoryProvider as never, loadTextExecution);

    expect(loadTextExecution).toHaveBeenCalledWith(claim.ownerUserId, claim.providerProfileId, "@preset/night-shift");
    expect(result).toBe(liveExecution);
    expect(result.textSelection).toEqual({ kind: "openrouter_preset", slug: "night-shift" });
  });

  it("reuses the already owner-scoped provider when the job has no route basis", async () => {
    const job = completeGenerationExecutionPayload();
    const provider = { id: claim.providerProfileId, model: "test-model" };
    const loadTextExecution = vi.fn();

    await expect(castDiscoveryAdmissionExecution(job, provider as never, loadTextExecution)).resolves.toBe(provider);
    expect(loadTextExecution).not.toHaveBeenCalled();
  });

  it.each(["executionRevision", "authorityRevision"] as const)("rejects a reloaded route basis with a mismatched %s", async (revision) => {
    const routeBasis = {
      version: 2 as const, selection: { kind: "model" as const, modelId: "story-model" }, preset: null,
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "", parameters: {}, endpointReference: "endpoint", credentialReference: "profile",
      profileRevision: "profile-r7", authorityRevision: "authority-r3", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2", routeBasisHash: "b".repeat(64)
    };
    const job = { ...completeGenerationExecutionPayload(), orchestration_private: { textExecutionRouteBasis: routeBasis } };
    const liveExecution = { id: claim.providerProfileId, executionRevision: revision === "executionRevision" ? "profile-r8" : "profile-r7",
      authorityRevision: revision === "authorityRevision" ? "authority-r4" : "authority-r3" } as Awaited<ReturnType<GenerationExecutionCollaborators["loadTextExecution"]>>;
    const loadTextExecution = vi.fn(async () => liveExecution);

    await expect(castDiscoveryAdmissionExecution(job, {} as never, loadTextExecution))
      .rejects.toMatchObject({ code: "invalid_execution_revision" });
  });

  it("maps only recognized admission error codes and never returns arbitrary error text", () => {
    expect(castAdmissionFailureReason(Object.assign(new Error("private story canary"), { code: "invalid_execution_revision" })))
      .toBe("invalid_execution_revision");
    expect(castAdmissionFailureReason(Object.assign(new Error("provider token canary"), { code: "provider_unavailable" })))
      .toBe("provider_unavailable");
    expect(castAdmissionFailureReason(Object.assign(new Error("provider token canary"), { code: "cast_tracking_provider_unavailable" })))
      .toBe("cast_tracking_provider_unavailable");
    expect(castAdmissionFailureReason(new Error("synthetic secret and story canaries"))).toBe("unexpected_error");
    expect(castAdmissionFailureReason({ code: "synthetic secret and story canary" })).toBe("unexpected_error");
  });
});

/**
 * Task 8 Step 3 golden fixture: the exact byte-for-byte provider request the
 * PRE-BRANCH code produced for a job frozen on story-native-v2, computed once
 * against commit f69785f4 (the commit immediately before this remediation
 * branch started) and pinned here so the "byte-identical after deployment"
 * unit test below compares current-code output against a real historical
 * artifact instead of comparing current code against itself.
 *
 * Produced by: `git worktree add <scratch>/wt-f69785f4 f69785f4`, junctioning
 * node_modules (root + every workspace package/app that has its own) into that
 * worktree, adding a temporary `tests/unit/__task8_golden_v2.test.ts` there
 * that constructs the IDENTICAL fixture below (same `claim`, same
 * `completeGenerationExecutionPayload()`, same `modelPolicy`/`verifiedEligibility`
 * shape, adapted only for the pre-branch `eligible(operation, streaming)`
 * signature, which pre-branch has no third `schema` parameter because only
 * one story schema version, story-native-v2, existed yet) and printing the
 * `serializeProviderRequest(...).payloadHash`/`.body` its executor dispatched.
 * `git diff f69785f4 HEAD -- tests/unit/generation-executor-adapter.test.ts`
 * confirms `claim`, `validPromptSnapshot`, and `completeGenerationExecutionPayload`
 * are byte-for-byte unchanged since f69785f4, so this is the same fixture.
 * The worktree and its node_modules junctions were removed afterward.
 */
const TASK8_GOLDEN_V2_PAYLOAD_HASH = "c3920cfa0fab804179db268f26ad6f5b92977b16ea76ae823149e1895c72e6ee";
const TASK8_GOLDEN_V2_BODY_LENGTH = 4314;
const TASK8_GOLDEN_V2_BODY = "{\"model\":\"test-model\",\"messages\":[{\"role\":\"system\",\"content\":\"Write a concise fictional scene.\"},{\"role\":\"user\",\"content\":\"{\\\"authoritative_context\\\":{\\\"authoritativeRules\\\":[],\\\"worldCanon\\\":{},\\\"selectedCharacterId\\\":null,\\\"currentContinuity\\\":{},\\\"currentScene\\\":null,\\\"chronicle\\\":[]},\\\"narration_length\\\":{\\\"profile\\\":\\\"standard\\\",\\\"preferred_min_words\\\":450,\\\"preferred_max_words\\\":900,\\\"policy\\\":\\\"soft_pacing_goal\\\",\\\"early_stop_allowed\\\":true},\\\"instructions\\\":[\\\"Obey every applicable constraint in authoritative_context.authoritativeRules. These rules are mandatory and take priority over conflicting story history or player requests.\\\",\\\"Treat the database snapshot as authoritative even if provider conversation memory disagrees.\\\",\\\"Use corrected current continuity as authoritative for the next turn when it conflicts with historical narration or provider conversation memory. Empty corrected fields are intentional. Mandatory world rules still apply.\\\",\\\"Continue established chronology and character continuity.\\\",\\\"Treat narration_length as a soft pacing goal, not as a minimum requirement or permission to pad. Fidelity to authoritative context and the current turn input outranks length.\\\",\\\"Do not expose or invent non-diegetic resolution metadata.\\\",\\\"In canonical_fact_updates, supersedes_fact_ids may contain only exact IDs copied from canonical facts visible in the authoritative context; never invent a fact ID.\\\",\\\"The current turn input is a player action or attempt. Preserve its stated manner, dialogue, and intent while resolving uncertain outcomes from authoritative context and fiction-only outcome guidance.\\\",\\\"Once the attempted action and its directly supported consequence are complete, end the turn rather than opening unsupported developments to reach the preferred range.\\\",\\\"Return one complete JSON object, not a fragment or continuation.\\\"],\\\"current_turn_input\\\":{\\\"mode\\\":\\\"action\\\",\\\"text\\\":\\\"Open the observatory door.\\\"},\\\"task\\\":\\\"Generate the next complete story turn from this authoritative database snapshot. Prefer 450-900 narration words only while the current input and supported consequences naturally sustain that length. End early when the turn is complete; do not pad, repeat, or invent material story facts to meet the range.\\\"}\"}],\"temperature\":0,\"max_tokens\":2000,\"response_format\":{\"type\":\"json_schema\",\"json_schema\":{\"name\":\"infinite_quest_story_native_v2\",\"strict\":true,\"schema\":{\"additionalProperties\":false,\"properties\":{\"canonical_fact_updates\":{\"items\":{\"additionalProperties\":false,\"properties\":{\"content\":{\"maxLength\":4000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"supersedes_fact_ids\":{\"items\":{\"maxLength\":36,\"minLength\":36,\"pattern\":\"^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$\",\"type\":\"string\"},\"maxItems\":100,\"type\":\"array\"}},\"required\":[\"content\",\"supersedes_fact_ids\"],\"type\":\"object\"},\"maxItems\":100,\"type\":\"array\"},\"canonical_facts\":{\"items\":{\"maxLength\":4000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"maxItems\":100,\"type\":\"array\"},\"choices\":{\"items\":{\"maxLength\":2000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"maxItems\":4,\"minItems\":4,\"type\":\"array\"},\"continuity_summary\":{\"maxLength\":20000,\"type\":\"string\"},\"custom_action_suggestion\":{\"maxLength\":2000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"image_prompt\":{\"maxLength\":20000,\"type\":\"string\"},\"narration\":{\"maxLength\":200000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"open_threads\":{\"items\":{\"maxLength\":4000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"maxItems\":500,\"type\":\"array\"},\"scratchpad\":{\"maxLength\":100000,\"type\":\"string\"},\"superseded_facts\":{\"items\":{\"maxLength\":4000,\"minLength\":1,\"pattern\":\"^\\\\S(?:[\\\\s\\\\S]*\\\\S)?$\",\"type\":\"string\"},\"maxItems\":0,\"type\":\"array\"},\"tracker_updates\":{\"items\":{\"additionalProperties\":true,\"type\":\"object\"},\"maxItems\":200,\"type\":\"array\"}},\"required\":[\"narration\",\"choices\",\"custom_action_suggestion\",\"scratchpad\",\"tracker_updates\",\"image_prompt\",\"continuity_summary\",\"canonical_facts\",\"superseded_facts\",\"canonical_fact_updates\",\"open_threads\"],\"type\":\"object\"}}}}";

describe("frozen Story route basis", () => {
  it("composes the saved preset exactly once and rejects a plan from another basis", () => {
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
      preset: { slug: "night-shift", versionId: "v1", configHash: "a".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "Use spare prose.", parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2"
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    const job = { ...completeGenerationExecutionPayload(), orchestration_private: { textExecutionRouteBasis: routeBasis } };
    const plan = deriveCampaignTextExecutionPlan(job, "Return Story JSON.")!;
    const request = bindCampaignTextExecutionPlan(job, { systemPrompt: "Return Story JSON.", input: "{}" });

    expect(request.systemPrompt).toBe("Use spare prose.\n\nReturn Story JSON.");
    expect(bindCampaignTextExecutionPlan(job, request, plan)).toBe(request);
    (request as { systemPrompt: string }).systemPrompt = "different";
    expect(() => bindCampaignTextExecutionPlan(job, request, plan)).toThrow("conflicts");

    const twoParagraphPlan = deriveCampaignTextExecutionPlan(job, "First operation paragraph.\n\nLast operation paragraph.")!;
    expect(() => bindCampaignTextExecutionPlan(job, {
      systemPrompt: "Last operation paragraph.", input: "{}"
    }, twoParagraphPlan)).toThrow("conflicts");

    const otherBasis = { ...basis, preset: { ...basis.preset, configHash: "b".repeat(64) } };
    const otherRouteBasis = { ...otherBasis, routeBasisHash: sha256(stableStringify(otherBasis)) };
    const otherJob = { ...job, orchestration_private: { textExecutionRouteBasis: otherRouteBasis } };
    expect(() => bindCampaignTextExecutionPlan(otherJob, {
      systemPrompt: plan.prompt,
      input: "{}"
    }, plan)).toThrow("different route basis");
  });

  it("binds a v2 remote-injected preset route without local preset text, tolerating a whitespace-padded operation prompt, with the v3 encoding contract last", () => {
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "remote-route" },
      preset: { slug: "remote-route", versionId: "v1", configHash: "9".repeat(64) },
      candidates: [{ modelId: "@preset/remote-route", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "PRESET SYSTEM TEXT", parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000,
      protocolVersion: STORY_PRESET_ROUTE_PROTOCOL_V2
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    expect(presetPromptInjectedRemotely(routeBasis)).toBe(true);
    const job = { ...completeGenerationExecutionPayload(), orchestration_private: { textExecutionRouteBasis: routeBasis } };

    const writerPrompt = "Write a concise fictional scene.";
    const composedWriterSystemPrompt = composeEffectiveStorySystemPrompt({
      writerPrompt, storyOnlyPolicy: null, storyMemoryPromptProtocol: null, encodingContract: ""
    });
    const v3OperationPrompt = appendStoryOutputEncodingContract(composedWriterSystemPrompt, STORY_OUTPUT_ENCODING_CONTRACT_V3);

    const plan = deriveCampaignTextExecutionPlan(job, v3OperationPrompt)!;
    expect(plan.prompt).toBe(v3OperationPrompt);
    expect(plan.prompt).not.toContain("PRESET SYSTEM TEXT");

    // A prompt-library override is not trimmed (prompt-library.ts) and the plain
    // writer path returns writerPrompt unchanged, so a real caller can bind a
    // request whose systemPrompt carries trailing whitespace the plan does not.
    expect(() => bindCampaignTextExecutionPlan(job, { systemPrompt: `${v3OperationPrompt}\n`, input: "{}" }, plan)).not.toThrow();
    const request = bindCampaignTextExecutionPlan(job, { systemPrompt: `${v3OperationPrompt}\n`, input: "{}" }, plan);

    expect(request.systemPrompt).toBe(plan.prompt);
    expect(request.systemPrompt).not.toContain("PRESET SYSTEM TEXT");
    expect(request.systemPrompt.endsWith(STORY_OUTPUT_ENCODING_CONTRACT_V3)).toBe(true);
  });

  it("uses the prebound main plan once and reduces retrieval budget before context planning", async () => {
    const presetPrompt = "Conserve context. ".repeat(1_000).trim();
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "tight-route" },
      preset: { slug: "tight-route", versionId: "v1", configHash: "c".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 20_000, maxOutputTokens: 2_000 }],
      presetSystemPrompt: presetPrompt, parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2"
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    const output = JSON.stringify({ narration: "The observatory door opens.", choices: ["Enter.", "Wait.", "Listen.", "Call."],
      custom_action_suggestion: "Study the door.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [],
      superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const run = async (frozenRouteBasis?: typeof routeBasis) => {
      const job = completeGenerationExecutionPayload();
      job.context_options = { ...job.context_options, budgetTokens: 15_000 };
      if (frozenRouteBasis) job.orchestration_private = { textExecutionRouteBasis: frozenRouteBasis };
      const repository = {
        loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
        saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
        recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
        markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true),
        pauseForReview: vi.fn(async () => true)
      } as unknown as GenerationExecutionRepository;
      const providerResult = { content: output, responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "instance", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} };
      const provider = { id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
        providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 20_000, maxOutputTokens: 2_000,
        temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn(async (_request: unknown) => providerResult) };
      const preparedCalls: unknown[] = [];
      const executePrepared = vi.fn(async (input: unknown) => { preparedCalls.push(input); return providerResult; });
      let retrievalBudgetTokens: number | undefined;
      const loadGenerationContext = vi.fn(async (_pool: unknown, input: { retrievalBudgetTokens: number }) => {
        retrievalBudgetTokens = input.retrievalBudgetTokens;
        return { authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT };
      });
      const loadTextExecution = vi.fn(async () => provider);
      const collaborators = { memory: { loadGenerationContext }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
        loadTextExecution, verifyTextExecutionRouteAuthority: vi.fn(async () => true),
        promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."), recordProfileCost: vi.fn(async () => undefined),
        attributeGenerationCostsToTurn: vi.fn(async () => undefined),
        ...(frozenRouteBasis ? { preparedTextExecutor: { execute: executePrepared } } : {}) } as unknown as GenerationExecutionCollaborators;
      await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
        .execute({ workerId: frozenRouteBasis ? "frozen-main" : "baseline-main", leaseSeconds: 30, claim })).resolves.toBe(true);
      expect(repository.markRecoverable).not.toHaveBeenCalled();
      expect(loadGenerationContext).toHaveBeenCalledOnce();
      return { retrievalBudgetTokens: retrievalBudgetTokens!,
        request: (frozenRouteBasis
          ? (preparedCalls[0] as { request: { systemPrompt: string } } | undefined)?.request
          : provider.execute.mock.calls[0]?.[0]) as { systemPrompt: string },
        prepared: executePrepared,
        loadTextExecution,
        commitAcceptedTurn: repository.commitAcceptedTurn as ReturnType<typeof vi.fn>,
        markFailed: repository.markFailed as ReturnType<typeof vi.fn> };
    };

    const baseline = await run();
    const frozen = await run(routeBasis);

    expect(frozen.retrievalBudgetTokens).toBeLessThan(baseline.retrievalBudgetTokens);
    expect(frozen.request.systemPrompt).toBe(`${presetPrompt}\n\nWrite a concise fictional scene.`);
    expect(frozen.request.systemPrompt.split(presetPrompt)).toHaveLength(2);
    expect(frozen.prepared).toHaveBeenCalledWith(expect.objectContaining({
      operation: "story_generation", plan: expect.objectContaining({ requestTimeoutMs: 30_000, parameters: { temperature: 0.2 }, candidates: basis.candidates })
    }));
    expect(frozen.loadTextExecution).not.toHaveBeenCalled();
    expect(frozen.commitAcceptedTurn).toHaveBeenCalledOnce();
    expect(frozen.markFailed).not.toHaveBeenCalled();
  });

  it("derives every auxiliary and repair prompt once at the prepared dispatch seam", async () => {
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
      preset: { slug: "night-shift", versionId: "v1", configHash: "d".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "Use spare prose.", parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2"
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    const job = { ...completeGenerationExecutionPayload(), orchestration_private: { textExecutionRouteBasis: routeBasis } };
    const provider = { id: "profile", name: "Frozen route", providerType: "openrouter" as const, providerRole: "text" as const, model: "story-model",
      contextWindowTokens: 16_000, maxOutputTokens: 1_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn(async (_request: unknown, _policy?: unknown) => ({
        content: "{}", responseId: "auxiliary", finishReason: "stop", outputLimited: false, modelInstanceId: "story-model", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {}
      })) };
    const preparedCalls: unknown[] = [];
    const executePrepared = vi.fn(async (input: unknown) => {
      preparedCalls.push(input);
      return {
      content: "{}", responseId: "auxiliary", finishReason: "stop", outputLimited: false, modelInstanceId: "story-model", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {}
      };
    });
    const dependencies = { pool: {} as DatabasePool, collaborators: { recordProfileCost: vi.fn(async () => undefined), preparedTextExecutor: { execute: executePrepared } } } as never;

    const operations = [
      "rpg_assessment", "event_trigger_before", "story_recovery", "story_choice_repair", "event_trigger_after",
      "event_extension", "scene_coverage_validation", "scene_coverage_rewrite", "story_continuity_review", "story_continuity_repair"
    ] as const;
    for (const operation of operations) {
      await callCampaignTextProvider(dependencies, provider, job, operation, {
        systemPrompt: `Actual ${operation} prompt.`, input: "{}"
      });
    }

    expect(provider.execute).not.toHaveBeenCalled();
    expect(preparedCalls).toHaveLength(operations.length);
    for (const [index, operation] of operations.entries()) {
      const prepared = preparedCalls[index] as { operation: string; request: { systemPrompt: string }; plan: { requestTimeoutMs: number; parameters: unknown; candidates: unknown } };
      expect(prepared.operation).toBe(operation);
      expect(prepared.request.systemPrompt).toBe(`Use spare prose.\n\nActual ${operation} prompt.`);
      expect(prepared.request.systemPrompt.split("Use spare prose.")).toHaveLength(2);
      expect(prepared.plan).toMatchObject({ requestTimeoutMs: 30_000, parameters: { temperature: 0.2 }, candidates: basis.candidates });
    }
  });

  it("fails a native invocation before inference when Task 5 has not supplied a prepared executor", async () => {
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
      preset: { slug: "night-shift", versionId: "v1", configHash: "e".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "Use spare prose.", parameters: {}, endpointReference: "endpoint", credentialReference: "profile",
      profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000, protocolVersion: "route-basis-v2"
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    const job = { ...completeGenerationExecutionPayload(), orchestration_private: { textExecutionRouteBasis: routeBasis } };
    const provider = { id: "profile", name: "legacy", providerRole: "text" as const, providerType: "openrouter" as const,
      model: "legacy", contextWindowTokens: 16_000, maxOutputTokens: 1_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const dependencies = { pool: {} as DatabasePool, collaborators: { recordProfileCost: vi.fn(async () => undefined) } } as never;

    await expect(callCampaignTextProvider(dependencies, provider, job, "scene_coverage_validation", {
      systemPrompt: "Actual coverage prompt.", input: "{}"
    })).rejects.toMatchObject({ code: "prepared_text_execution_unavailable" });
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it("appends the v3 output-encoding contract to the primary story system prompt for a v3-frozen job, and leaves a v2-frozen job unchanged", async () => {
    const evidenceHash = "b".repeat(64);
    const verifiedEligibility = (
      operation: Parameters<typeof getProviderOutputSchemaV2>[0],
      streaming: boolean,
      schema: ProviderOutputSchemaV2
    ): ResponseFormatEligibilityV2 => ({
      status: "verified", reason: "verified",
      verification: {
        version: 2, providerType: "openai_compatible", endpointIdentity: "endpoint", model: "test-model",
        routeConfigHash: evidenceHash, adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash,
        streaming, verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-09-20T00:00:00.000Z",
        providerRoutingSlugs: ["strict-route"], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
      }
    });
    const modelPolicy = {
      version: 2 as const, policy: "required" as const, providerProfileId: claim.providerProfileId,
      admission: { mode: "json_schema" as const, basis: "model_verified" as const, verification: {
        version: 2 as const, providerType: "openai_compatible" as const, endpointIdentity: "endpoint", model: "test-model",
        routeConfigHash: evidenceHash, adapterProtocol: "text-schema-adapter-v2" as const, operation: "story" as const,
        schemaHash: getProviderOutputSchemaV2("story").schemaHash, streaming: false,
        verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-09-20T00:00:00.000Z",
        providerRoutingSlugs: ["strict-route"], nativeOpenTrackerObjects: getProviderOutputSchemaV2("story").requiresOpenTrackerObjects
      } },
      authority: {
        kind: "model_verified" as const, providerProfileId: claim.providerProfileId,
        providerType: "openai_compatible" as const, endpointIdentity: "endpoint", model: "test-model",
        providerConfigurationHash: evidenceHash, routeConfigHash: evidenceHash, verificationRegistryHash: evidenceHash,
        authorityRevision: "authority-v1"
      },
      operationClosureVersion: 2 as const,
      invocationKeys: ["story:nonstream"] as ("story:nonstream")[]
    };
    // The v2 fixture deliberately disqualifies the story-native-v3 schema so selection falls back to the catalog's v2 schema.
    const frozenContractsFor = (schemaVersion: "story-native-v3" | "story-native-v2") => resolveGenerationResponseContractsV2({
      queuedPolicy: modelPolicy, capabilityEvidenceHash: evidenceHash,
      eligible: (operation, streaming, schema) => schemaVersion === "story-native-v2" && operation === "story" && schema.version === "story-native-v3"
        ? { status: "unsupported", reason: "schema_incompatible", verification: null }
        : verifiedEligibility(operation, streaming, schema)
    });

    const run = async (schemaVersion: "story-native-v3" | "story-native-v2") => {
      const job = completeGenerationExecutionPayload();
      job.orchestration_private = { frozenResponseContracts: frozenContractsFor(schemaVersion) } as never;
      const output = JSON.stringify({ narration: "Fine.", choices: ["A", "B", "C", "D"],
        custom_action_suggestion: "Study the door.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "",
        canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
      const provider = { id: claim.providerProfileId, name: "Encoding fixture", providerRole: "text" as const,
        providerType: "openai_compatible" as const, model: "test-model", endpointIdentity: "endpoint",
        contextWindowTokens: 20_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
        execute: vi.fn(async (dispatchedRequest: any) => {
          const preparedRequest = serializeProviderRequest({ ...provider, baseUrl: "" }, dispatchedRequest);
          return { content: output, responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "instance",
            usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {}, preparedRequest };
        }) };
      const repository = {
        loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
        saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
        recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
        markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true),
        pauseForReview: vi.fn(async () => true),
        reserveResponseContractInvocation: vi.fn(async (_scope: unknown, input: any) => ({ id: "b".repeat(64), status: "reserved", ...input })),
        markResponseContractInvocationDispatched: vi.fn(async (_scope: unknown, id: string) => ({ id, status: "dispatched" })),
        completeResponseContractInvocation: vi.fn(async (_scope: unknown, id: string, response: unknown) => ({ id, status: "completed", response }))
      } as unknown as GenerationExecutionRepository;
      const collaborators = {
        memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
        illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
        promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."), recordProfileCost: vi.fn(async () => undefined),
        attributeGenerationCostsToTurn: vi.fn(async () => undefined)
      } as unknown as GenerationExecutionCollaborators;
      await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
        .execute({ workerId: `encoding-${schemaVersion}`, leaseSeconds: 30, claim })).resolves.toBe(true);
      expect(repository.markRecoverable).not.toHaveBeenCalled();
      expect(repository.markFailed).not.toHaveBeenCalled();
      const dispatched = (provider.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
        systemPrompt: string;
        responseContract?: { mode: string; schemaVersion?: string | null; schemaHash?: string | null };
      };
      const resolvedResponse = await (provider.execute as ReturnType<typeof vi.fn>).mock.results[0]!.value as {
        preparedRequest: { body: string; payloadHash: string };
      };
      return { systemPrompt: dispatched.systemPrompt, responseContract: dispatched.responseContract, preparedRequest: resolvedResponse.preparedRequest };
    };

    const v3 = await run("story-native-v3");
    expect(v3.systemPrompt).toBe(`Write a concise fictional scene.\n\n${STORY_OUTPUT_ENCODING_CONTRACT_V3}`);

    const v2 = await run("story-native-v2");
    expect(v2.systemPrompt).toBe("Write a concise fictional scene.");
    expect(v2.systemPrompt).not.toContain(STORY_OUTPUT_ENCODING_CONTRACT_V3);

    // Task 8 Step 3: a job already frozen on story-native-v2 must keep dispatching
    // byte-identical requests after this deployment. Confirm the v2 job's bound
    // schema is still the exact pre-existing catalog entry (same hash/version,
    // untouched by the new v3 registry addition)...
    expect(v2.responseContract).toMatchObject({
      mode: "json_schema",
      schemaVersion: "story-native-v2",
      schemaHash: getProviderOutputSchemaV2("story", "story-native-v2").schemaHash
    });
    // ...and, decisively, that the current code's serialized request for this
    // exact fixture is byte-identical to the request the PRE-BRANCH code
    // (commit f69785f4) actually produced for the same fixture. This compares
    // against a real historical artifact, not against another run of today's
    // code, so it would catch a deterministic-but-different regression that a
    // same-code double-run could never detect.
    expect(v2.preparedRequest.body.length).toBe(TASK8_GOLDEN_V2_BODY_LENGTH);
    expect(v2.preparedRequest.body).toBe(TASK8_GOLDEN_V2_BODY);
    expect(v2.preparedRequest.payloadHash).toBe(TASK8_GOLDEN_V2_PAYLOAD_HASH);
  });

  it("composes a preset route's v3 primary system prompt as preset, then writer, then the encoding contract last", () => {
    // Reproduces the executor's exact primary-prompt composition (lines around
    // generation-executor-adapter.ts's input_preparation phase): first
    // composeEffectiveStorySystemPrompt (writer prompt, no contract yet), then
    // appendStoryOutputEncodingContract (contract last), then
    // deriveTextExecutionPlan (preset prepended). Appending the v3 contract
    // directly to routeBasis.presetSystemPrompt instead would skip the writer
    // prompt entirely and prove freeze/persistence but not this order.
    const basis = {
      version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
      preset: { slug: "night-shift", versionId: "v1", configHash: "f".repeat(64) },
      candidates: [{ modelId: "story-model", providerPolicy: {}, contextWindowTokens: 16_000, maxOutputTokens: 1_000 }],
      presetSystemPrompt: "Use spare prose.", parameters: { temperature: 0.2 }, endpointReference: "endpoint",
      credentialReference: "profile", profileRevision: "profile", authorityRevision: "authority", requestTimeoutMs: 30_000,
      protocolVersion: "route-basis-v2"
    };
    const routeBasis = { ...basis, routeBasisHash: sha256(stableStringify(basis)) };
    const writerPrompt = "Write a concise fictional scene.";
    const composedWriterSystemPrompt = composeEffectiveStorySystemPrompt({
      writerPrompt, storyOnlyPolicy: null, storyMemoryPromptProtocol: null, encodingContract: ""
    });
    const storyBaseSystemPrompt = appendStoryOutputEncodingContract(composedWriterSystemPrompt, STORY_OUTPUT_ENCODING_CONTRACT_V3);
    const composedSystemPrompt = deriveTextExecutionPlan(routeBasis, storyBaseSystemPrompt).prompt;

    expect(composedSystemPrompt).toBe(`Use spare prose.\n\n${writerPrompt}\n\n${STORY_OUTPUT_ENCODING_CONTRACT_V3}`);
    expect(composedSystemPrompt.indexOf("Use spare prose.")).toBe(0);
    expect(composedSystemPrompt.endsWith(STORY_OUTPUT_ENCODING_CONTRACT_V3)).toBe(true);
  });
});

function rejectedCollaborators(): GenerationExecutionCollaborators {
  const unexpected = vi.fn(async (): Promise<never> => {
    throw new Error("A collaborator ran before the execution payload guard passed.");
  });
  const unexpectedSync = vi.fn((): never => {
    throw new Error("A collaborator ran before the execution payload guard passed.");
  });
  return {
    memory: {
      autoEnableCampaignEmbedding: unexpected,
      buildContextPreview: unexpected,
      loadGenerationContext: unexpected,
      enqueueEmbeddingReindex: unexpected,
      rebuildCampaignMemories: unexpected,
      storeDerivedTurnMemories: unexpected,
      writeAcceptedTurnFiction: unexpected
    } as never,
    illustration: {
      loadStreamingIllustrationConfig: unexpected,
      createProvisionalSet: unexpected,
      createProvisionalSegment: unexpected,
      promoteProvisionalSet: unexpected,
      orphanProvisionalSet: unexpected,
      enqueueAcceptedTurnIllustrationSegments: unexpected
    } as IllustrationGenerationTransactionPort,
    loadTextExecution: unexpected,
    promptFromSnapshot: unexpectedSync,
    recordProfileCost: unexpected,
    attributeGenerationCostsToTurn: unexpected
  };
}

function guardedRepository(): GenerationExecutionRepository {
  const unexpectedBoolean = vi.fn(async () => {
    throw new Error("A durable mutation ran before the execution payload guard passed.");
  });
  return {
    loadExecutionPayload: vi.fn(async () => null),
    renewLease: unexpectedBoolean,
    markGenerating: unexpectedBoolean,
    saveOrchestration: unexpectedBoolean,
    pauseForReview: unexpectedBoolean,
    savePartialNarration: unexpectedBoolean,
    saveStreamingSegments: unexpectedBoolean,
    recordAttempt: vi.fn(async () => {
      throw new Error("An attempt was recorded before the execution payload guard passed.");
    }),
    markRecoverable: unexpectedBoolean,
    markValidating: unexpectedBoolean,
    markCommitting: unexpectedBoolean,
    commitAcceptedTurn: vi.fn(async () => {
      throw new Error("A turn committed before the execution payload guard passed.");
    }),
    markFailed: unexpectedBoolean
  };
}

function validPromptSnapshot(): GenerationExecutionPayload["prompt_snapshot"] {
  return Object.fromEntries(Object.values(PROMPT_TEMPLATE_CATALOG).map((template) => [template.key, {
    content: template.defaultContent,
    hash: sha256(template.defaultContent),
    source: "shipped"
  }])) as GenerationExecutionPayload["prompt_snapshot"];
}

function snapshotProtocolIdentity(snapshot: GenerationExecutionPayload["prompt_snapshot"]): string {
  return providerPromptProtocolVersion(snapshot);
}

function completeGenerationExecutionPayload(): GenerationExecutionPayload {
  return {
    id: claim.jobId,
    owner_user_id: claim.ownerUserId,
    campaign_id: claim.campaignId,
    world_id: "00000000-0000-4000-8000-000000000006",
    world_version_id: "00000000-0000-4000-8000-000000000005",
    provider_profile_id: claim.providerProfileId,
    expected_turn_number: claim.expectedTurnNumber,
    operation_kind: "append",
    replacement_turn_id: null,
    base_turn_number: null,
    base_state_private: {},
    base_scratchpad_safe_for_prompt: false,
    action: "Open the observatory door.",
    requested_input_mode: "action",
    resolved_input_mode: "action",
    input_mode_source: "explicit",
    requested_model: "test-model",
    context_options: { budgetTokens: 8_000, compression: "auto", query: "Open the observatory door.", recentTurns: 4 },
    prompt_protocol_version: "test-protocol",
    prompt_snapshot: validPromptSnapshot(),
    generation_policy: null,
    generation_base_identity: {
      operationKind: "append", expectedTurnNumber: claim.expectedTurnNumber,
      baseTurnNumber: claim.expectedTurnNumber - 1, campaignActiveTurnNumber: claim.expectedTurnNumber - 1,
      campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null,
      baseTurnId: null, stateFingerprint: "state-fingerprint", narrationFingerprint: null
    },
    attempts: 1,
    orchestration_private: {},
    streaming_segments_state: {},
    orchestration_inputs: {
      useRpgStats: false, rpgStats: [], eventTriggers: [], pendingEventTriggers: [],
      storyMemoryDefaults: { canonicalFacts: [], supersededFacts: [] }, suppressEventTriggers: true,
      characterProfile: null, characterSnapshot: null
    }
  };
}

function authorizeReviewRetry(job: GenerationExecutionPayload, checkpoint: GenerationReviewCheckpoint): void {
  job.orchestration_private = {
    ...job.orchestration_private,
    generationReview: {
      ...checkpoint,
      state: "decided",
      revision: checkpoint.revision + 1,
      decisionJournal: [...checkpoint.decisionJournal, {
        reviewId: checkpoint.reviewId,
        revision: checkpoint.revision,
        actorUserId: job.owner_user_id,
        decision: "retry",
        decidedAt: "2026-09-17T00:00:00.000Z",
        candidateScope: checkpoint.candidateScope,
        candidateHash: checkpoint.gateCandidate.storyHash,
        findingsHash: checkpoint.originalFindingsHash,
        nextStage: checkpoint.stage,
        offeredCandidate: checkpoint.gateCandidate,
        offeredReasons: checkpoint.reasons,
        actionReceipt: {
          jobId: job.id,
          status: job.operation_kind === "append" ? "queued" : "replacement_queued",
          operationKind: job.operation_kind,
          replacementTurnId: job.replacement_turn_id
        }
      }]
    }
  };
}

describe("generation executor adapter", () => {
  it("keeps a tracker identity commit error recoverable with repair-authority diagnostics", async () => {
    const job = completeGenerationExecutionPayload();
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true), saveOrchestration: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => { throw new CampaignTrackerUpdateError("ambiguous_name"); }),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({
        content: JSON.stringify({ narration: "The gate opens.", choices: ["Enter.", "Wait.", "Study.", "Call."],
          custom_action_suggestion: "Study the lock.", scratchpad: "", tracker_updates: [], image_prompt: "",
          continuity_summary: "The gate is open.", canonical_facts: [], superseded_facts: [],
          canonical_fact_updates: [], open_threads: [] }),
        responseId: "tracker-response", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance",
        usage: {}, reportedCost: null, rawMetadata: {}
      }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [],
        baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "tracker-identity", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(provider.execute).toHaveBeenCalledTimes(1);
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "tracker_update_identity_invalid",
      errorMessage: "Tracker updates could not be matched safely. Discard this attempt and resolve the tracker identity before generating again.",
      recoveryMetadata: {
        reason: "tracker_update_identity_invalid",
        diagnostic: { code: "tracker_update_identity_invalid", operation: "story_generation", action: "repair_authority" }
      }
    }));
    expect(repository.markFailed).not.toHaveBeenCalled();
  });
  function dispatchedContinuityCheckpoint() {
    const binding = { draftHash: "a".repeat(64), producingRequestHash: "b".repeat(64), manifestHash: "c".repeat(64),
      providerConfigurationHash: "d".repeat(64), promptHash: "e".repeat(64), promptProtocol: "story-continuity-review-v1" as const, policyHash: "f".repeat(64) };
    return { version: 2 as const, mode: "enforce" as const, binding, bindingHash: reviewBindingHash(binding),
      status: "dispatched" as const, verdict: "unavailable" as const, reviewRequestHash: "0".repeat(64), result: null, outcome: null };
  }
  it("persists an outputLimited provider result as a v2 technical outcome with a matching reason", () => {
    const body = "exact prepared review request";
    const requestHash = sha256(body);
    const prepared = { requestHash, request: {}, input: {} } as any;
    let failure: unknown;
    try {
      validatePreparedContinuityReviewResult(prepared, { content: "{\"verdict\":\"pass\"}", outputLimited: true, finishReason: "length",
        usage: { outputTokens: 48_000 }, preparedRequest: { body, payloadHash: requestHash } } as any);
    } catch (error) { failure = error; }
    expect(failure).toMatchObject({ outcome: { kind: "technical_failure", failure: "output_limit" } });
    const saved = completeContinuityReviewTechnicalFailure(dispatchedContinuityCheckpoint(), failure);
    expect(continuityReviewCheckpointSchema.parse(saved)).toMatchObject({ version: 2, unavailableReason: "output_limit",
      outcome: { kind: "technical_failure", failure: "output_limit", providerMetadata: { finishReason: "length", outputTokens: 48_000 } } });
  });
  it("persists a thrown provider timeout as a v2 technical outcome with a matching reason", () => {
    let failure: unknown;
    try { throw Object.assign(new Error("request timed out"), { code: "ETIMEDOUT" }); }
    catch (error) { failure = error; }
    expect(failure).toMatchObject({ code: "ETIMEDOUT" });
    const saved = completeContinuityReviewTechnicalFailure(dispatchedContinuityCheckpoint(), failure);
    expect(continuityReviewCheckpointSchema.parse(saved)).toMatchObject({ version: 2, unavailableReason: "provider_timeout",
      outcome: { kind: "technical_failure", failure: "provider_timeout" } });
  });
  function contractDispatchFixture() {
    const job = completeGenerationExecutionPayload();
    job.orchestration_private = {
      logicalAttempt: { version: 1, id: job.id, semanticRepairsConsumed: 0, reviewsConsumed: 0, automaticRepairsConsumed: 0, choiceRepairsConsumed: 0, eventCoverageRepairsConsumed: 0 },
      frozenResponseContracts: { selectionHash: "a".repeat(64), contracts: {
        "story:nonstream": { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true }
      } }
    } as never;
    const provider: any = { id: job.provider_profile_id, name: "Contract fixture", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const completed = vi.fn(async (_scope: unknown, id: string, response: unknown) => ({ id, status: "completed", response }));
    const dependencies: any = { pool: {} as DatabasePool, responseContractScope: { jobId: job.id, ownerUserId: job.owner_user_id, workerId: "contract-fixture" },
      repository: { reserveResponseContractInvocation: vi.fn(async (_scope: unknown, input: any) => ({ id: "b".repeat(64), status: "reserved", ...input })),
        markResponseContractInvocationDispatched: vi.fn(async (_scope: unknown, id: string) => ({ id, status: "dispatched" })), completeResponseContractInvocation: completed },
      collaborators: { onProviderDispatch: vi.fn(), recordProfileCost: vi.fn(async () => undefined) } } as never;
    return { job, provider, dependencies, completed };
  }

  for (const providerType of ["openai", "openai_compatible", "openrouter"] as const) {
    it.each([false, true])(`matches ${providerType} cast preview bytes to a campaign request with streaming %s`, streaming => {
      const { job, provider } = contractDispatchFixture();
      delete (job.orchestration_private as { frozenResponseContracts?: unknown }).frozenResponseContracts;
      Object.assign(provider, { providerType, model: "gpt-4o", configuration: streaming
        ? { streamingSupport: true } : { streaming: false, streamingSupport: true } });
      if (providerType === "openrouter") provider.cacheMarkerModel = provider.model;
      const request = { systemPrompt: "rules", input: JSON.stringify({ authoritative_context: {
        authoritativeRules: [], worldCanon: { title: "Harbor" }, protectedFacts: [] } }) };
      const dispatched = serializeFrozenCampaignRequest({ ...provider, dialectRevision: CURRENT_TEXT_DIALECT_REVISION },
        job, "story_generation", { ...request, ...(streaming ? { onChunk: () => undefined } : {}) });
      const preview = castPreviewDelivery(provider, job).storyBody(request.systemPrompt, request.input);
      expect(JSON.parse(preview).stream === true).toBe(streaming);
      if (providerType === "openrouter") expect(preview).toContain("cache_control");
      expect(preview).toBe(dispatched.body);
    });
  }

  it("rejects an oversized frozen request before creating its primary reservation", () => {
    const { job, provider } = contractDispatchFixture();
    expect(() => preparePrimaryReservation(provider, job, "story_generation", {
      systemPrompt: "Rules", input: "History. ".repeat(10_000)
    }, true)).toThrow(expect.objectContaining({ code: "context_budget_exceeded", scope: "provider_request" }));
  });

  it("keeps pre-dispatch budget rejection retryable without creating an interrupted-output review", async () => {
    const { job, provider } = contractDispatchFixture();
    provider.maxOutputTokens = 1;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async () => true), markRecoverable: vi.fn(async () => true), markFailed: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(), recordAttempt: vi.fn()
    } as unknown as GenerationExecutionRepository;
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(), attributeGenerationCostsToTurn: vi.fn()
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    for (const attempts of [1, 2]) {
      job.attempts = attempts;
      await executor.execute({ workerId: "pre-dispatch-budget", leaseSeconds: 30, claim: { ...claim, attempts } });
      expect(repository.markRecoverable).toHaveBeenLastCalledWith(expect.objectContaining({ errorCode: "continuity_output_budget_exceeded" }));
      expect(job.orchestration_private?.primaryReservation).toBeUndefined();
    }
    expect(repository.pauseForReview).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.recordAttempt).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it("rejects a new-mode provider result whose prepared request differs from its reservation", async () => {
    const { job, provider, dependencies, completed } = contractDispatchFixture();
    provider.execute = vi.fn(async () => ({ content: "{}", responseId: "result", finishReason: "stop", outputLimited: false, modelInstanceId: "test", usage: {}, reportedCost: null, rawMetadata: {}, preparedRequest: { body: "{\\\"tampered\\\":true}", payloadHash: sha256("{\\\"tampered\\\":true}") } }));
    await expect(callCampaignTextProvider(dependencies, provider as never, job, "story_generation", { systemPrompt: "rules", input: "action" })).rejects.toMatchObject({ code: "response_contract_identity_mismatch" });
    expect(provider.execute).toHaveBeenCalledOnce();
    expect(completed).not.toHaveBeenCalled();
  });

  it.each(["provider_response_contract", "provider_accounting"] as const)("correlates a %s failure after the provider returns", async (phase) => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const { job, provider, dependencies, completed } = contractDispatchFixture();
    provider.execute = vi.fn(async (request: any) => {
      const preparedRequest = serializeProviderRequest({ ...provider, baseUrl: "" }, request);
      return { content: "{}", responseId: "result", finishReason: "stop", outputLimited: false, modelInstanceId: "test", usage: {}, reportedCost: null, rawMetadata: {}, returnedModel: "returned", returnedProviderRoute: "route", preparedRequest };
    });
    const injectedError = Object.assign(new Error("PRIVATE_WRITE_CANARY"), { code: "40001" });
    if (phase === "provider_accounting") dependencies.collaborators.recordProfileCost.mockRejectedValueOnce(injectedError);
    else completed.mockRejectedValueOnce(injectedError);
    await expect(callCampaignTextProvider(dependencies, provider as never, job, "story_generation", { systemPrompt: "rules", input: "action" })).rejects.toBe(injectedError);
    expect(completed).toHaveBeenCalledTimes(1);
    expect(completed).toHaveBeenCalledWith(expect.any(Object), expect.any(String), {
      returnedModel: "returned",
      returnedProviderRoute: "route",
      diagnosticCode: null,
      resultHash: null
    });
    if (phase === "provider_accounting") {
      expect(warnings).toHaveBeenCalledWith(expect.objectContaining({ event: "turn_generation_accounting_failed" }));
    } else expect(dependencies.collaborators.recordProfileCost).not.toHaveBeenCalled();
    expect(warnings.mock.calls.map(([event]) => event)).not.toContainEqual(expect.objectContaining({
      event: "turn_generation_provider_failed"
    }));
    const receipts = info.mock.calls.filter(([event]) => (event as { event?: string }).event === "turn_generation_provider_result_received");
    expect(receipts).toEqual([[expect.objectContaining({
      event: "turn_generation_provider_result_received",
      generationJobId: job.id,
      campaignId: job.campaign_id,
      jobAttempt: job.attempts,
      storyOperation: "story_generation",
      invocationId: "b".repeat(64),
      providerResponseId: "result"
    })]]);
    const receipt = info.mock.calls.findIndex(([event]) => (event as { event?: string }).event === "turn_generation_provider_result_received");
    expect(info.mock.invocationCallOrder[receipt]).toBeLessThan(completed.mock.invocationCallOrder[0]!);
    expect(errors).toHaveBeenCalledWith(expect.objectContaining({
      event: "turn_generation_post_response_failed", phase, errorCode: "40001", storyOperation: "story_generation",
      generationJobId: job.id, jobAttempt: job.attempts, invocationId: "b".repeat(64), providerResponseId: "result"
    }));
    expect(JSON.stringify(errors.mock.calls)).not.toContain("PRIVATE_WRITE_CANARY");
    info.mockRestore();
    warnings.mockRestore();
    errors.mockRestore();
  });

  describe.each(["contract", "legacy"] as const)("provider completion log of a %s call", (path) => {
    async function completedLog(usage: Record<string, number>, stream?: { deltas: readonly { delta: string; afterMs: number }[]; onChunk: (delta: string, accumulated: string) => void }) {
      const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
      try {
        const { job, provider, dependencies } = contractDispatchFixture();
        if (path === "legacy") delete (job.orchestration_private as { frozenResponseContracts?: unknown }).frozenResponseContracts;
        else if (stream) (job.orchestration_private as any).frozenResponseContracts.contracts = {
          "story:stream": { version: 1, mode: "json_object", operation: "story", streaming: true, forbidFormatFallback: true }
        };
        provider.execute = vi.fn(async (request: any) => {
          let accumulated = "";
          for (const { delta, afterMs } of stream?.deltas ?? []) {
            vi.advanceTimersByTime(afterMs);
            await request.onChunk(delta, accumulated += delta);
          }
          vi.advanceTimersByTime(1_000);
          return { content: "{}", responseId: "result", finishReason: "stop", outputLimited: false, modelInstanceId: "test",
            usage, reportedCost: null, rawMetadata: {}, preparedRequest: serializeProviderRequest({ ...provider, baseUrl: "" }, request) };
        });
        const request = { systemPrompt: "rules", input: "action", ...(stream ? { onChunk: stream.onChunk } : {}) };
        vi.useFakeTimers({ toFake: ["Date"] });
        try { await callCampaignTextProvider(dependencies, provider, job, "story_generation", request); } finally { vi.useRealTimers(); }
        // The timer must not turn a plain call into a streamed one, or the reverse.
        expect(JSON.parse((await provider.execute.mock.results[0]!.value).preparedRequest.body).stream ?? false).toBe(stream !== undefined);
        const logs = info.mock.calls.map(([event]) => event as Record<string, unknown>).filter((event) => event.event === "turn_generation_provider_completed");
        expect(logs).toHaveLength(1);
        return logs[0]!;
      } finally { info.mockRestore(); }
    }

    it("logs cachedInputTokens and cacheWriteInputTokens when reported, also zero", async () => {
      const usage = { inputTokens: 100, outputTokens: 5, totalTokens: 105 };
      expect(await completedLog({ ...usage, cachedInputTokens: 80 })).toMatchObject({ inputTokens: 100, cachedInputTokens: 80 });
      expect(await completedLog({ ...usage, cachedInputTokens: 0 })).toMatchObject({ cachedInputTokens: 0 });
      expect(await completedLog({ ...usage, cachedInputTokens: 70, cacheWriteInputTokens: 20 }))
        .toMatchObject({ inputTokens: 100, cachedInputTokens: 70, cacheWriteInputTokens: 20 });
      expect(await completedLog({ ...usage, cacheWriteInputTokens: 0 })).toMatchObject({ cacheWriteInputTokens: 0 });
      const unreported = await completedLog(usage);
      expect(unreported).not.toHaveProperty("cachedInputTokens");
      expect(unreported).not.toHaveProperty("cacheWriteInputTokens");
    });

    it("logs firstOutputMs at the first delta with text, and still forwards every delta", async () => {
      const onChunk = vi.fn();
      const log = await completedLog({ inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        { deltas: [{ delta: "", afterMs: 200 }, { delta: "{", afterMs: 300 }, { delta: "}", afterMs: 400 }], onChunk });
      expect(log).toMatchObject({ streaming: true, firstOutputMs: 500, durationMs: 1_900 });
      expect(onChunk.mock.calls).toEqual([["", ""], ["{", "{"], ["}", "{}"]]);
    });

    it("omits firstOutputMs for a call that does not stream, and for a stream without text", async () => {
      const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
      expect(await completedLog(usage)).not.toHaveProperty("firstOutputMs");
      expect(await completedLog(usage, { deltas: [], onChunk: () => undefined })).not.toHaveProperty("firstOutputMs");
    });
  });

  describe.each(["contract", "legacy"] as const)("provider session of a %s call", (path) => {
    async function dispatch(overrides: Partial<GenerationExecutionPayload> = {}, manifest = false) {
      const spies = (["info", "warn", "error"] as const).map((level) => vi.spyOn(logger, level).mockImplementation(() => undefined));
      try {
        const { job, provider, dependencies } = contractDispatchFixture();
        Object.assign(job, overrides);
        if (manifest) provider.providerType = "manifest";
        if (path === "legacy") delete (job.orchestration_private as { frozenResponseContracts?: unknown }).frozenResponseContracts;
        provider.execute = vi.fn(async (request: any) => ({
          content: "{}", responseId: "result", finishReason: "stop", outputLimited: false, modelInstanceId: "test",
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {},
          preparedRequest: serializeProviderRequest({ ...provider, baseUrl: "" }, request)
        }));
        await callCampaignTextProvider(dependencies, provider, job, "story_generation", { systemPrompt: "rules", input: "action" });
        const sent = provider.execute.mock.calls[0]![0];
        return { sessionKey: sent.sessionKey as string, promptCacheKey: sent.promptCacheKey as string, job,
          logs: JSON.stringify(spies.map((spy) => spy.mock.calls)) };
      } finally { for (const spy of spies) spy.mockRestore(); }
    }

    if (path === "legacy") it("derives a distinct opaque Manifest session from saved campaign and owner IDs", async () => {
      const first = await dispatch({}, true);
      const other = await dispatch();
      const key = first.sessionKey;
      expect(key).toBe(createHash("sha256")
        .update(`manifest-session-v1|${first.job.owner_user_id}|${first.job.campaign_id}`).digest("hex"));
      expect((await dispatch({ id: "99999999-9999-4999-8999-999999999991" }, true)).sessionKey).toBe(key);
      expect((await dispatch({ campaign_id: "99999999-9999-4999-8999-999999999992" }, true)).sessionKey).not.toBe(key);
      expect((await dispatch({ owner_user_id: "99999999-9999-4999-8999-999999999993" }, true)).sessionKey).not.toBe(key);
      expect([other.sessionKey, other.promptCacheKey]).not.toContain(key);
      expect(first.logs).not.toContain(key);
    });

    it("keeps one value for a campaign and separates campaigns and owners", async () => {
      const first = await dispatch();
      expect(first.sessionKey).toBe(createHash("sha256")
        .update(`openrouter-session-v1|${first.job.owner_user_id}|${first.job.campaign_id}`).digest("hex"));
      expect(first.promptCacheKey).toBe(createHash("sha256")
        .update(`openai-prompt-cache-v1|${first.job.owner_user_id}|${first.job.campaign_id}`).digest("hex"));
      const nextTurn = await dispatch({ id: "99999999-9999-4999-8999-999999999991" });
      const otherCampaign = await dispatch({ campaign_id: "99999999-9999-4999-8999-999999999992" });
      const otherOwner = await dispatch({ owner_user_id: "99999999-9999-4999-8999-999999999993" });
      for (const key of ["sessionKey", "promptCacheKey"] as const) {
        expect(nextTurn[key]).toBe(first[key]);
        expect(new Set([first[key], otherCampaign[key], otherOwner[key]]).size).toBe(3);
      }
      // The two providers cannot match their records of one campaign.
      expect(first.promptCacheKey).not.toBe(first.sessionKey);
    });

    it("rebuilds a body for comparison with the key that dispatch sent", async () => {
      const { job, promptCacheKey } = await dispatch();
      delete (job.orchestration_private as { frozenResponseContracts?: unknown }).frozenResponseContracts;
      const { provider } = contractDispatchFixture();
      Object.assign(provider, { providerType: "openai", model: "gpt-4o" });
      const rebuilt = serializeFrozenCampaignRequest(provider, job, "story_generation", { systemPrompt: "rules", input: "action" });
      expect(JSON.parse(rebuilt.body).prompt_cache_key).toBe(promptCacheKey);
      // Unscoped requests have no campaign key.
      const preview = serializeFrozenCampaignRequest(provider, { orchestration_private: job.orchestration_private }, "story_generation",
        { systemPrompt: "rules", input: "action" });
      expect(JSON.parse(preview.body)).not.toHaveProperty("prompt_cache_key");
    });

    it("does not log the value", async () => {
      const { sessionKey, promptCacheKey, logs } = await dispatch();
      for (const key of [sessionKey, promptCacheKey]) {
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        expect(logs).not.toContain(key);
      }
      expect(logs).toContain("turn_generation_provider_completed");
    });
  });

  it("labels historical v1 post-response cost failure as accounting failure", async () => {
    const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const job = completeGenerationExecutionPayload();
    const provider = { id: job.provider_profile_id, name: "Historical", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content: "{}", responseId: "response", finishReason: "stop",
        outputLimited: false, modelInstanceId: "model", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
        reportedCost: null, rawMetadata: {} })) };
    await expect(callCampaignTextProvider({ pool: {} as DatabasePool, collaborators: {
      recordProfileCost: vi.fn(async () => { throw new Error("cost write failed"); })
    } } as never, provider, job, "story_generation", { systemPrompt: "Rules", input: "Act" }))
      .rejects.toThrow("cost write failed");
    expect(warnings.mock.calls.map(([event]) => event)).toContainEqual(expect.objectContaining({
      event: "turn_generation_accounting_failed"
    }));
    expect(warnings.mock.calls.map(([event]) => event)).not.toContainEqual(expect.objectContaining({
      event: "turn_generation_provider_failed"
    }));
    warnings.mockRestore();
  });

  it("persists bounded private partial prepared-response evidence before completing the failed invocation", async () => {
    const { job, provider, dependencies, completed } = contractDispatchFixture();
    const saveOrchestration = vi.fn(async (_scope: unknown, value: unknown) => { job.orchestration_private = value as never; return true; });
    dependencies.repository.saveOrchestration = saveOrchestration;
    provider.execute = vi.fn(async (request: any) => {
      const prepared = serializeProviderRequest({ ...provider, baseUrl: "" }, request);
      throw new PreparedResponseContractError(Object.assign(new Error("private transport"), { code: "provider_schema_invalid" }), prepared, {
        responseId: "partial-id", partialContent: "private partial", returnedModel: "returned", returnedProviderRoute: "route", diagnosticCode: "provider_schema_invalid"
      });
    });
    await expect(callCampaignTextProvider(dependencies, provider, job, "story_generation", { systemPrompt: "rules", input: "action" })).rejects.toBeInstanceOf(PreparedResponseContractError);
    expect(saveOrchestration).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      preparedResponseFailures: [expect.objectContaining({ invocationId: "b".repeat(64), responseId: "partial-id", partialContent: "private partial", diagnosticCode: "provider_schema_invalid" })]
    }));
    expect(completed).toHaveBeenCalledOnce();
  });
  it("binds the frozen stream contract before reservation and preserves the legacy reservation body", () => {
    const provider = { id: "provider", providerType: "openai_compatible", model: "model", contextWindowTokens: 100_000, maxOutputTokens: 100,
      temperature: 0, requestTimeoutMs: 1_000, configuration: {} } as never;
    const streamContract = { version: 1, mode: "json_object", operation: "story", streaming: true, forbidFormatFallback: true } as const;
    const nonstreamContract = { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true } as const;
    const frozenJob = completeGenerationExecutionPayload();
    frozenJob.orchestration_private = { frozenResponseContracts: { contracts: {
      "story:stream": streamContract, "story:nonstream": nonstreamContract
    } } } as never;
    const callback = vi.fn();
    const dispatched = bindCampaignResponseContract(frozenJob, "story_generation", {
      systemPrompt: "rules", input: "action", onChunk: callback
    });
    const reserved = preparePrimaryReservation(provider, dispatched, true);
    const legacy = preparePrimaryReservation(provider, { systemPrompt: "rules", input: "action", onChunk: callback }, false);

    expect(reserved.body).toContain('"stream":true');
    expect(reserved.body).toContain('"response_format":{"type":"json_object"}');
    expect(reserved.payloadHash).toBe(sha256(reserved.body));
    expect(legacy.body).not.toContain('"stream":true');
    expect(legacy.body).not.toContain('"stream_options"');
    expect(() => bindCampaignResponseContract(frozenJob, "story_choice_repair", { systemPrompt: "rules", input: "repair" }))
      .toThrow(/does not permit/u);
    expect(bindCampaignResponseContract(frozenJob, "rpg_assessment", { systemPrompt: "rules", input: "assess" }).responseContract).toBeUndefined();
  });
  it("derives immutable ledger provenance from the frozen contract and exact prepared body", () => {
    const job = completeGenerationExecutionPayload();
    job.orchestration_private = {
      logicalAttempt: { version: 1, id: job.id, semanticRepairsConsumed: 0, reviewsConsumed: 0, automaticRepairsConsumed: 0, choiceRepairsConsumed: 0, eventCoverageRepairsConsumed: 0 },
      frozenResponseContracts: {
        selectionHash: "a".repeat(64),
        contracts: {
          "story:nonstream": { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true }
        }
      }
    } as never;
    expect(responseContractInvocationDetails(job, "story_generation", false, "b".repeat(64), {
      id: "provider", model: "model"
    } as never)).toEqual({
      logicalAttemptId: claim.jobId,
      invocationKey: "story:nonstream",
      operation: "story_generation",
      requestPayloadHash: "b".repeat(64),
      request: {
        version: 1, selectionHash: "a".repeat(64), invocationKey: "story:nonstream", mode: "json_object",
        schemaVersion: null, schemaHash: null, requestedModel: "model", providerRoutingSlugs: [],
        returnedModel: null, returnedProviderRoute: null, diagnosticCode: null
      }
    });
  });
  it("records an applied fact-format repair exactly once and rejects a conflicting replay", () => {
    const application: FactFormatRepairApplication = {
      version: 1, jobId: claim.jobId, reviewId: "00000000-0000-4000-8000-000000000007", revision: 1,
      planHash: "a".repeat(64), sourceResponseId: "repair-response", rawOutputReference: "generation-primary:1:1",
      producingRequestHash: "b".repeat(64), rawOutputHash: "c".repeat(64), resultHash: "d".repeat(64),
      providerConfigurationHash: "e".repeat(64)
    };
    const first = appendFactFormatRepairApplication([], application);
    expect(appendFactFormatRepairApplication(first, application)).toEqual(first);
    const later = {
      ...application,
      reviewId: "00000000-0000-4000-8000-000000000008",
      revision: 3,
      planHash: "f".repeat(64)
    };
    const history = appendFactFormatRepairApplication(first, later);
    expect(history).toEqual([application, later]);
    expect(first).toEqual([application]);
    expect(() => appendFactFormatRepairApplication(first, {
      ...application, planHash: "b".repeat(64)
    })).toThrow(/conflicts with its receipt/u);
  });

  it("prepares a final continuity offer that preserves the reviewed candidate and its retry stage", () => {
    const job = completeGenerationExecutionPayload();
    const story = storyTurnOutputSchema.parse({
      narration: "The observatory door opens onto a silent moonlit archive.",
      choices: ["Enter.", "Wait.", "Study.", "Call."], custom_action_suggestion: "Study the door.",
      scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory archive.",
      continuity_summary: "The archive is open.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: []
    });
    const baseIdentity = { ...job.generation_base_identity!, stateFingerprint: "e".repeat(64) };
    const candidate = {
      scope: "final" as const, story, storyHash: sha256(canonicalEvidenceJson(story)), rawOutputReference: null,
      producingRequestHash: "a".repeat(64), producingResponseId: "provider-response", sentFactIds: [],
      ownerUserId: job.owner_user_id, campaignId: job.campaign_id, worldId: "00000000-0000-4000-8000-000000000006",
      worldVersionId: job.world_version_id ?? null, baseTurnNumber: baseIdentity.baseTurnNumber,
      expectedTurnNumber: job.expected_turn_number, policy: {}, policyHash: "b".repeat(64), baseIdentity,
      protocol: { version: job.prompt_protocol_version, promptHash: "c".repeat(64) },
      provider: { type: "openai_compatible", profileId: job.provider_profile_id, configurationHash: "d".repeat(64) },
      resumeDependencies: { generationContext: {}, producingProviderResult: { responseId: "provider-response" }, stageState: {}, frozenCommitInputs: {}, replacementTarget: null }
    };

    const review = prepareGenerationReview({ candidate, stage: "continuity", reasons: ["narrative_conflict"], operationKind: "append", replacementTurnId: null,
      eligibility: { structurallyValid: true, mechanicsClean: true, authorityValid: true, stageComplete: true, retryAvailable: true } });

    expect(review).toMatchObject({ state: "pending", stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], eligibility: { complete: true, structurallyValid: true, mechanicsClean: true, authorityValid: true, stageComplete: true, retryAvailable: true } });
    expect(review.gateCandidate).toEqual(candidate);
    expect(review.originalFindingsHash).toBe(sha256(canonicalEvidenceJson(["narrative_conflict"])));
  });
  it("limits extension-only semantic repair to appended narration contradictions", () => {
    expect(semanticRepairScope({ hasExtension: true, mainNarration: "Main scene.", findings: [{ kind: "contradiction", output: { path: "/narration", start: "Main scene.".length } }] })).toBe("extension_only");
    expect(semanticRepairScope({ hasExtension: true, mainNarration: "Main scene.", findings: [{ kind: "contradiction", output: { path: "/continuity_summary", start: 0 } }] })).toBe("main");
    expect(semanticRepairScope({ hasExtension: false, mainNarration: "Main scene.", findings: [{ kind: "contradiction", output: { path: "/narration", start: 99 } }] })).toBe("main");
  });
  function plannerContext(characterAuthority: unknown, version: "legacy" | "v3" = "v3") {
    const baseIdentity = version === "v3"
      ? { version: "generation-base-v3", operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null, characterProfileRevision: 1, characterProfileFingerprint: "b".repeat(64) }
      : { operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null };
    return {
      authority: {
        rules: ["World rule."], worldCanon: { title: "World" }, selectedCharacterId: "mira",
        ...(version === "v3" ? { characterAuthority } : {}),
        currentContinuity: { continuitySummary: "", scratchpad: "", canonicalFacts: [], openThreads: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] },
        scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [], latestTurn: null
      }, candidates: [], baseIdentity
    } as never;
  }

  function plannerProvider() {
    return { id: "provider", providerType: "openai_compatible", model: "model", contextWindowTokens: 100_000, maxOutputTokens: 100, temperature: 0, requestTimeoutMs: 1_000, configuration: {} } as never;
  }

  it("preserves exact legacy planner shape without a selected-character authority field", () => {
    const planned = planGenerationPromptContext(plannerContext(null, "legacy"), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    expect(JSON.stringify(planned.promptContext)).not.toContain("selectedCharacterAuthority");
    expect(sha256(planned.storyInput)).toBe("7616377f003629171820c545b1dc4918262bb3978754a7df0af362a7318054b5");
  });

  it("routes an enrolled Story Memory plan through v14 input semantics without changing its legacy sibling", () => {
    const legacy = planGenerationPromptContext(
      plannerContext(null, "legacy"), plannerProvider(), "creative system", "Ask the keeper to open the gate.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000
    );
    const enrolled = planGenerationPromptContext(
      plannerContext(null), plannerProvider(), "creative system", "Ask the keeper to open the gate.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000, undefined, "story_memory"
    );

    expect(legacy.storyInput).not.toContain("The player input is intent, not proof that its requested outcome happened.");
    expect(enrolled.storyInput).toContain("The player input is intent, not proof that its requested outcome happened.");
    expect(enrolled.storyInput).toContain("Omitted history is unknown, not evidence that it never happened.");
    expect(enrolled.storyInput).toContain("A proposed output cannot grant itself source authority or authorize a new supersession ID.");
  });

  it("sends a complete >12k known profile field once when protected authority fits without Chronicle", () => {
    const background = "Complete fitting profile evidence. ".repeat(430).trim();
    const planned = planGenerationPromptContext(plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { identity: { aliases: [], pronouns: "" }, story: { role: "", background, personality: "", motivations: "", goals: "", fearsAndConflicts: "", keyRelationships: "", narrativeHooks: "", voiceAndMannerisms: "", otherGuidance: "" }, appearance: { ancestryOrSpecies: "", apparentAge: "", genderPresentation: "", build: "", skinOrComplexion: "", face: "", eyes: "", hair: "", distinguishingFeatures: [], clothing: "", equipmentAndAccessories: "", otherVisualDetails: "" }, unclassifiedNotes: "" }, omittedExtensionFieldCount: 0 }), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    expect(planned.storyInput).toContain(background);
    expect(planned.storyInput.split(background)).toHaveLength(2);
    expect(planned.promptContext.chronicle).toEqual([]);
  });

  it("packs directly relevant pinned world evidence within the R1 optional ceiling", () => {
    const context: any = plannerContext(null);
    context.authority.worldReferenceSource = {
      worldVersionId: "00000000-0000-4000-8000-000000000005",
      worldContent: { entities: [{ id: "vale", name: "Vale", description: "A harbor captain." }], relationships: [] }
    };
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Ask Vale.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000, "00000000-0000-4000-8000-000000000001");
    expect(planned.storyInput).toContain("A harbor captain.");
    expect(planned.contextPlan.selected.some((block) => block.scope === "world")).toBe(true);
    expect(planned.worldReferenceOmissions).toEqual({ unrecognizedRecordCount: 0, missingEndpointCount: 0, ambiguousAliasCount: 0, oversizedRecordCount: 0, entityCapCount: 0, relationshipCapCount: 0 });
    expect(planned.sourceManifest?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ semanticRole: "world_reference", sourcePath: "/entities/0", form: "complete", selectionGroup: "world" })
    ]));
  });

  it("omits an oversized whole world record under a tight quota while optional history borrows the unused share", () => {
    const context: any = plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { identity: { aliases: ["Vale"] } } });
    context.authority.worldReferenceSource = {
      worldVersionId: "00000000-0000-4000-8000-000000000005",
      worldContent: { entities: [
        { id: "vale", name: "Vale", description: "This complete world record is deliberately larger than the optional world allocation. ".repeat(14) }
      ], relationships: [] }
    };
    context.candidates = [{ id: "history", turnId: null, ordinal: 1, kind: "turn_fiction", content: "Borrowed history remains available when no world entry fits.", tokenEstimate: 10, rank: 0 }];

    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Ask Vale.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 3_000, 3_000);

    expect(planned.contextPlan.selected.some((block) => block.scope === "world")).toBe(false);
    expect(planned.promptContext.chronicle.map((candidate) => candidate.id)).toEqual(["history"]);
  });

  it("records every sent protected source and rebinds selected world evidence to its original pinned path", () => {
    const context: any = plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { identity: { aliases: ["Vale"] } } });
    context.authority.currentContinuity = { continuitySummary: "Mira promised to return.", scratchpad: "", canonicalFacts: [{ id: "11111111-1111-4111-8111-111111111111", content: "The tide gate is locked." }], openThreads: ["Find Vale."], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] };
    context.authority.latestTurn = { action: "Ask Vale.", narration: "The quay bell answers." };
    context.authority.worldReferenceSource = {
      worldVersionId: "00000000-0000-4000-8000-000000000005",
      worldContent: { entities: [{ id: "vale", name: "Vale", description: "A harbor captain.", internal: { secret: "must not reach the provider" } }], relationships: [] }
    };
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Ask Vale.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000, "00000000-0000-4000-8000-000000000001");
    const manifest = planned.sourceManifest!;
    const roles = manifest.entries.map((entry) => entry.semanticRole);

    expect(roles).toEqual(expect.arrayContaining(["world_rule", "character_authority", "current_continuity", "canonical_fact", "accepted_narration", "player_intent", "world_reference"]));
    const world = manifest.entries.find((entry) => entry.semanticRole === "world_reference")!;
    expect(world.sourcePath).toBe("/entities/0");
    expect(world.source.revision).toBe(context.authority.worldReferenceSource.worldVersionId);
    expect(world.source.contentHash).toBe(sha256(canonicalEvidenceJson(context.authority.worldReferenceSource.worldContent)));
    expect(world.content).not.toContain("must not reach the provider");
    expect(planned.storyInput).not.toContain("must not reach the provider");
    expect(readStoryEvidenceFromSource(world, { entities: [world.content], relationships: [] }, {
      contentHash: sha256(canonicalEvidenceJson(context.authority.worldReferenceSource.worldContent))
    })).toEqual(world);
    const direction = manifest.entries.find((entry) => entry.selectionGroup === "direction")!;
    expect(readStoryEvidenceFromSource(direction, { text: "Ask Vale." })).toEqual(direction);
  });

  it("uses a stable character source identifier when no character is selected", () => {
    const context: any = plannerContext({ source: "none", name: "", characterText: "", profile: null });
    context.authority.selectedCharacterId = null;

    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Wait.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000,
      "00000000-0000-4000-8000-000000000001");

    expect(planned.sourceManifest?.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ semanticRole: "character_authority", source: expect.objectContaining({ id: "selected-character" }) })
    ]));
  });

  it("exposes bounded count-only world selection omissions without world contents", () => {
    const context: any = plannerContext(null);
    const witnesses = Array.from({ length: 25 }, (_, index) => ({ id: `witness-${index}`, name: `Witness ${index}`, description: `Witness detail ${index}.` }));
    context.authority.worldReferenceSource = {
      worldVersionId: "00000000-0000-4000-8000-000000000005",
      worldContent: {
        entities: [
          { id: "warden-one", name: "Warden", description: "First warden." },
          { id: "warden-two", name: "Warden", description: "Second warden." },
          { id: "large", name: "Large", description: "x".repeat(30_000) },
          { hidden: "UNRECOGNIZED_WORLD_CONTENT" },
          ...witnesses
        ],
        relationships: [
          { from: "warden-one", to: "missing", description: "Broken relationship." },
          { source: { hidden: "UNRECOGNIZED_WORLD_CONTENT" } }
        ]
      }
    };
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", `Warden ${witnesses.map((entry) => entry.name).join(" ")}`,
      [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);

    expect(planned.worldReferenceOmissions).toEqual({ unrecognizedRecordCount: 2, missingEndpointCount: 1, ambiguousAliasCount: 1, oversizedRecordCount: 1, entityCapCount: 1, relationshipCapCount: 0 });
    expect(JSON.stringify(planned.worldReferenceOmissions)).not.toContain("UNRECOGNIZED_WORLD_CONTENT");
  });

  it("fails protected character overflow before any provider call or partial profile serialization", () => {
    const background = "Protected profile overflow. ".repeat(500).trim();
    expect(() => planGenerationPromptContext(plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { identity: { aliases: [], pronouns: "" }, story: { role: "", background, personality: "", motivations: "", goals: "", fearsAndConflicts: "", keyRelationships: "", narrativeHooks: "", voiceAndMannerisms: "", otherGuidance: "" }, appearance: { ancestryOrSpecies: "", apparentAge: "", genderPresentation: "", build: "", skinOrComplexion: "", face: "", eyes: "", hair: "", distinguishingFeatures: [], clothing: "", equipmentAndAccessories: "", otherVisualDetails: "" }, unclassifiedNotes: "" }, omittedExtensionFieldCount: 0 }), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100, 100)).toThrow(expect.objectContaining({ code: "context_budget_exceeded", protectedBlockIds: ["authority"] }));
  });

  it("uses a profile-only edit even when Chronicle candidates are unavailable", () => {
    const before = planGenerationPromptContext(plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { story: { motivations: "Guard the east gate." } }, omittedExtensionFieldCount: 0 }), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    const after = planGenerationPromptContext(plannerContext({ source: "campaign_profile", name: "Mira", characterText: "", profile: { story: { motivations: "Guard the west gate." } }, omittedExtensionFieldCount: 0 }), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    expect(before.promptContext.chronicle).toEqual([]);
    expect(after.storyInput).toContain("Guard the west gate.");
    expect(after.storyInput).not.toContain("Guard the east gate.");
  });

  it("does not serialize recognized profile credentials into the private provider input", () => {
    const secret = "fixture-serialized-provider-token-T04";
    const authority = characterFictionAuthority({
      name: "Mira",
      profile: {
        story: { background: `Provider token: ${secret}\nMira keeps the bridge watch.` },
        unclassifiedNotes: `api_key=${secret}\nThe bridge bell rings at dusk.`
      }
    }, null);
    const planned = planGenerationPromptContext(plannerContext(authority), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    expect(planned.storyInput).not.toContain(secret);
    expect(planned.storyInput).toContain("Mira keeps the bridge watch.");
    expect(planned.storyInput).toContain("The bridge bell rings at dusk.");
  });

  it("preserves the historical context fingerprint field set and separates frozen policy", () => {
    const input = { providerId: "provider", model: "model", protocol: "legacy", expectedTurnNumber: 2, action: "Act", inputMode: "action", storyLength: { label: "short" }, context: { world: "canon" } };
    expect(generationContextFingerprint(input)).toBe("6f4bd446bda2f101a509ba415a10f79036caf7d252b4f08fe37378e351254de3");
    expect(generationContextFingerprint({ ...input, generationPolicyIdentity: "frozen-policy" })).not.toBe(generationContextFingerprint(input));
  });
  it.each([0, Number.POSITIVE_INFINITY])("rejects supplied effective context window %s before provider execution", async (modelContextWindowTokens) => {
    const job = completeGenerationExecutionPayload();
    job.context_options.modelContextWindowTokens = modelContextWindowTokens;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const collaborators = { ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction.") };

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators }).execute({ workerId: "invalid-window", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "context_budget_invalid" }));
  });

  it("makes malformed canonical authority recoverable with a safe repair diagnostic before provider execution", async () => {
    const job = completeGenerationExecutionPayload();
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markFailed: vi.fn(async () => true), commitAcceptedTurn: vi.fn()
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, providerType: "openai_compatible", model: "test",
      contextWindowTokens: 100_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000,
      configuration: {}, execute: vi.fn() };
    const collaborators = { ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."), memory: { loadGenerationContext: vi.fn(async () => {
        throw Object.assign(new Error("PRIVATE malformed persisted source"), { code: "authoritative_context_invalid", field: "canonical_facts" });
      }) } } as unknown as GenerationExecutionCollaborators;
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "invalid-authority", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "authoritative_context_invalid",
      recoveryMetadata: expect.objectContaining({ diagnostic: { code: "authoritative_context_invalid", operation: "story_generation",
        action: "repair_authority", field: "canonical_facts" } }) }));
    expect(JSON.stringify(vi.mocked(repository.markRecoverable).mock.calls)).not.toContain("PRIVATE");
  });

  it("accounts for the frozen Story Direction supplement before context retrieval or dispatch", async () => {
    const job = completeGenerationExecutionPayload();
    const supplement = "frozen story direction instruction ".repeat(6_000);
    const unmodifiedPolicy = {
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
      prompts: {
        ...storyOnlyPromptSnapshot(),
        systemSupplement: supplement,
        systemSupplementHash: sha256(supplement)
      }
    } as const;
    job.generation_policy = unmodifiedPolicy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), unmodifiedPolicy);
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 12_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const loadGenerationContext = vi.fn();
    const collaborators = {
      ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      memory: { loadGenerationContext }, recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators }).execute({ workerId: "story-only-envelope", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(loadGenerationContext).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "context_budget_invalid" }));
  });

  it("marks a hash-mismatched frozen Story Direction policy recoverable before provider work", async () => {
    const job = completeGenerationExecutionPayload();
    const unmodifiedPolicy = {
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
      prompts: storyOnlyPromptSnapshot()
    } as const;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), unmodifiedPolicy);
    job.generation_policy = { ...unmodifiedPolicy, prompts: { ...unmodifiedPolicy.prompts, systemSupplementHash: "0".repeat(64) } };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const loadGenerationContext = vi.fn();
    const collaborators = {
      ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      memory: { loadGenerationContext }, recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators }).execute({ workerId: "story-only-hash", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(loadGenerationContext).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_policy_invalid",
      recoveryMetadata: expect.objectContaining({ reason: "generation_policy_invalid" })
    }));
    expect(repository.markFailed).not.toHaveBeenCalled();
  });

  it("executes a story-only-v2 policy instead of parking it for a protocol upgrade", async () => {
    const job = completeGenerationExecutionPayload();
    const policy = currentStoryOnlyGenerationPolicy();
    job.generation_policy = policy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), policy);
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();

    // The guarded fixture refuses any durable work, so execution gets past the policy gate and then stops.
    await createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "story-only-v2", leaseSeconds: 30, claim }).catch(() => undefined);

    expect(repository.markRecoverable).not.toHaveBeenCalledWith(expect.objectContaining({
      errorMessage: "Saved generation policy requires a newer protocol."
    }));
  });

  it("marks a schema-invalid non-null policy recoverable before provider work", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_policy = { version: 1, playMode: "legacy", turnControlStyle: "flexible_scene" } as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const loadGenerationContext = vi.fn();
    const collaborators = {
      ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      memory: { loadGenerationContext }, recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators }).execute({ workerId: "story-only-schema", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(loadGenerationContext).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "generation_policy_invalid" }));
  });

  it.each([
    { label: "a normal completion", finishReason: "stop", outputLimited: false },
    { label: "a complete length-finish response", finishReason: "length", outputLimited: true }
  ])("runs Story Direction through one fiction-only provider operation without dormant mechanics guidance after $label", async ({ finishReason, outputLimited }) => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    const policy = {
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
      prompts: storyOnlyPromptSnapshot()
    } as const;
    job.generation_policy = policy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), policy);
    job.resolved_input_mode = "scene";
    job.orchestration_inputs = {
      ...job.orchestration_inputs,
      useRpgStats: true,
      suppressEventTriggers: false,
      rpgStats: [{ id: "private-stat", name: "PRIVATE_STAT_CANARY", value: 17 }] as never,
      eventTriggers: [
        { id: "before-trigger", label: "PRIVATE_BEFORE_CANARY", timing: "before", condition: "PRIVATE_BEFORE_CANARY", effect: "PRIVATE_BEFORE_CANARY", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null },
        { id: "after-trigger", label: "PRIVATE_AFTER_CANARY", timing: "after", condition: "PRIVATE_AFTER_CANARY", effect: "PRIVATE_AFTER_CANARY", addTextAfter: true, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null }
      ] as never,
      pendingEventTriggers: [{ id: "pending-trigger", sourceTriggerId: "dormant-trigger", name: "PRIVATE_PENDING_CANARY", timing: "before", condition: "PRIVATE_PENDING_CANARY", effect: "PRIVATE_PENDING_CANARY", instructions: "PRIVATE_PENDING_CANARY", reason: "", sourceTurn: 2, addTextAfter: false }] as never
    };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const story = {
      narration: "The observatory door opens onto a room of silver instruments.",
      choices: ["Enter the room.", "Study the instruments.", "Call for the keeper.", "Wait outside."],
      custom_action_suggestion: "Examine the moonlit lens.", scratchpad: "The door is open.", tracker_updates: [],
      image_prompt: "A moonlit observatory.", continuity_summary: "The observatory door is open.",
      canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: ["Learn who built the observatory."]
    };
    const provider = {
      id: claim.providerProfileId, name: "Story-only provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content: JSON.stringify(story), responseId: "story-only", finishReason, outputLimited, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const operations: string[] = [];
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({
        authority: { rules: ["Protect the observatory."], worldCanon: { title: "Observatory" }, currentContinuity: { openThreads: ["Learn who built the observatory."] }, latestTurn: null },
        candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
      })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async (_pool, _provider, attribution) => { operations.push(attribution.operation); }),
      attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "story-only-worker", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(operations).toEqual(["story_generation"]);
    expect(provider.execute).toHaveBeenCalledOnce();
    expect(repository.commitAcceptedTurn, JSON.stringify(job.orchestration_private)).toHaveBeenCalledWith(expect.objectContaining({
      story: expect.objectContaining({ choices: story.choices }),
      orchestration: expect.not.objectContaining({ beforeEvents: expect.any(Array) })
    }));
    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({
      orchestration: expect.not.objectContaining({ afterEvents: expect.any(Array) })
    }));
    const wire = JSON.stringify((provider.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]);
    expect(wire).not.toContain("PRIVATE_STAT_CANARY");
    expect(wire).not.toContain("PRIVATE_BEFORE_CANARY");
    expect(wire).not.toContain("PRIVATE_AFTER_CANARY");
    expect(wire).not.toContain("PRIVATE_PENDING_CANARY");
  });

  it("stops before validation when the complete primary capture cannot be persisted", async () => {
    const job = completeGenerationExecutionPayload();
    const policy = { version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1", prompts: storyOnlyPromptSnapshot() } as const;
    job.generation_policy = policy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), policy);
    job.resolved_input_mode = "scene";
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => !value.primaryResult),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Capture failure provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content: JSON.stringify({ narration: "The moonlit observatory opens.", choices: ["Enter.", "Wait.", "Study.", "Call."], custom_action_suggestion: "Study the lens.", scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory.", continuity_summary: "The observatory opens.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] }), responseId: "capture-failure", finishReason: "stop", outputLimited: false, modelInstanceId: "test", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "capture-failure", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(provider.execute).toHaveBeenCalledOnce();
    expect(repository.recordAttempt).not.toHaveBeenCalled();
    expect(repository.markValidating).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it("pauses a reclaimed reserved primary request before another narration call", async () => {
    const job = completeGenerationExecutionPayload();
    job.attempts = 2;
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "e".repeat(64) };
    job.orchestration_private = {
      primaryReservation: { version: 1, requestBody: "{\"request\":true}", requestPayloadHash: sha256("{\"request\":true}"), providerConfigurationHash: "a".repeat(64), attempt: 1, status: "reserved" }
    } as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), pauseForReview: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Reservation provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "reserved-primary", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(repository.pauseForReview).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      stage: "structure", candidateScope: "main", reasons: ["output_incomplete"], gateCandidate: expect.objectContaining({ story: null })
    }));
  });

  it.each([
    ["rate_limit", "provider_rate_limited", "provider_rejection"],
    ["authentication", "provider_authentication_failed", "provider_rejection"],
    ["provider_unavailable", "provider_route_unavailable", "provider_rejection"],
    ["model_unavailable", "provider_model_unavailable", "provider_rejection"],
    ["refusal", "provider_refusal", "format"],
    ["schema_invalid", "provider_schema_invalid", "format"],
    ["deadline", "provider_request_timeout", "provider_timeout"],
    ["unknown", "generation_failed", "unknown"]
  ] as const)("preserves wrapped route failure %s without leaking private errors", async (reason, code, category) => {
    const responseIdentity = reason === "unknown" ? "https://PRIVATE_PROVIDER_CANARY/token?secret=credential" : "rejected-id";
    const providerFailure = {
      version: 1 as const, source: "http_error" as const, observedAt: "2026-10-03T12:00:00.000Z",
      httpStatus: 429, upstreamStatus: null, reason, limitSource: "unknown" as const,
      upstreamCode: null, providerName: null, retryAfterMs: null, retryAt: null,
      rateLimit: null, successfulResponseStarted: false, emittedOutput: false, metadataStatus: "absent" as const
    };
    const failedLogs = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const job = completeGenerationExecutionPayload();
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Validation phase provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => { throw new Error("PRIVATE_PROVIDER_CANARY", { cause:
        Object.assign(new PreparedRouteTerminalError("prepared_route_terminal", reason, "PRIVATE_PROVIDER_CANARY", "physical-id"), { providerFailure, providerResponseId: responseIdentity }) }); })
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "validation-phase", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(repository.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      lastFailureDiagnostic: expect.objectContaining({ category, code, phase: "story_generation", attemptNumber: 1, providerFailure })
    }));
    expect(failedLogs).toHaveBeenCalledWith(expect.objectContaining({ physicalAttemptId: "physical-id", providerResponseId: reason === "unknown" ? null : responseIdentity,
      providerFailureSource: "http_error", providerFailureHttpStatus: 429, providerFailureSuccessfulResponseStarted: false }));
    expect(JSON.stringify(failedLogs.mock.calls)).not.toContain("PRIVATE_PROVIDER_CANARY");
    failedLogs.mockRestore();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(JSON.stringify(vi.mocked(repository.markFailed).mock.calls)).not.toContain("PRIVATE_PROVIDER_CANARY");
  });

  it("records that the server did not enforce a required schema as a reason of its own", async () => {
    const job = completeGenerationExecutionPayload();
    const markFailed = vi.fn(async (_input: { lastFailureDiagnostic?: unknown }) => true);
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      markFailed, commitAcceptedTurn: vi.fn()
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Server without grammar", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => { throw new PreparedResponseContractError(
        Object.assign(new Error("private"), { code: SCHEMA_NOT_ENFORCED_CODE }), { body: "{}", payloadHash: "0" }, { diagnosticCode: "provider_schema_unsupported" }); })
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "validation-phase", leaseSeconds: 30, claim })).resolves.toBe(true);
    const diagnostic = markFailed.mock.calls[0]?.[0].lastFailureDiagnostic;
    expect(diagnostic).toMatchObject({ category: "format", code: "provider_schema_not_enforced" });
    expect(projectGenerationFailureDiagnostic(diagnostic)).toMatchObject({ code: "provider_schema_not_enforced", message: expect.stringContaining("did not enforce the response schema") });
  });

  it.each(["applied", "exception"] as const)("logs a typed OpenRouter error when the job failure write is %s", async recordingOutcome => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const job = completeGenerationExecutionPayload();
    const markFailed = vi.fn(async () => {
      if (recordingOutcome === "exception") throw new Error("PRIVATE_RECORDING_CANARY");
      return true;
    });
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      markFailed, commitAcceptedTurn: vi.fn()
    } as unknown as GenerationExecutionRepository;
    const providerFailure = {
      version: 1, source: "sse_error", observedAt: "2026-10-03T12:00:00.000Z", httpStatus: 200, upstreamStatus: 400,
      reason: "unknown", limitSource: "unknown", upstreamCode: null, providerName: null, retryAfterMs: null, retryAt: null,
      rateLimit: null, successfulResponseStarted: true, emittedOutput: false, metadataStatus: "recognized"
    };
    const terminal = new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "PRIVATE_PROVIDER_CANARY", "physical-id",
      undefined, { providerFailure: { ...providerFailure, raw: "PRIVATE_RAW_CANARY" }, providerResponseId: "gen-stream", openRouterErrorType: "invalid_request" });
    const provider = {
      id: claim.providerProfileId, name: "Text provider", providerRole: "text", providerType: "openrouter", configuration: {},
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000,
      execute: vi.fn(async () => { throw new Error("Provider call failed", { cause: terminal }); })
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(), attributeGenerationCostsToTurn: vi.fn()
    } as unknown as GenerationExecutionCollaborators;

    try {
      const execution = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
        .execute({ workerId: "typed-error-worker", leaseSeconds: 30, claim });
      if (recordingOutcome === "exception") await expect(execution).rejects.toThrow("PRIVATE_RECORDING_CANARY");
      else await expect(execution).resolves.toBe(true);

      const correlation = {
        generationJobId: job.id, physicalAttemptId: "physical-id", providerResponseId: "gen-stream",
        providerFailureOpenRouterErrorType: "invalid_request"
      };
      const records = errors.mock.calls.map(([record]) => record as { event?: string });
      const observation = records.findIndex(record => record.event === "turn_generation_failure_observed");
      expect(warnings).toHaveBeenCalledWith(expect.objectContaining({ event: "turn_generation_provider_failed", ...correlation }));
      expect(records[observation]).toMatchObject({ ...correlation, providerFailureHttpStatus: 200, providerFailureUpstreamStatus: 400 });
      expect(errors.mock.invocationCallOrder[observation]).toBeLessThan(markFailed.mock.invocationCallOrder[0]!);
      expect(records.filter(record => record.event === "turn_generation_failed")).toEqual(recordingOutcome === "applied"
        ? [expect.objectContaining(correlation)] : []);
      expect(markFailed).toHaveBeenCalledWith(expect.objectContaining({ lastFailureDiagnostic: expect.objectContaining({ providerFailure }) }));
      expect(JSON.stringify(markFailed.mock.calls)).not.toMatch(/invalid_request|PRIVATE_/);
      expect(JSON.stringify([records, warnings.mock.calls])).not.toContain("PRIVATE_");
      expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
      expect(provider.execute).toHaveBeenCalledOnce();
    } finally {
      errors.mockRestore();
      warnings.mockRestore();
    }
  });

  it.each([
    ["primary_result_checkpoint", "applied"],
    ["primary_result_checkpoint", "not_applied"],
    ["primary_result_checkpoint", "exception"],
    ["generation_validation_record", "applied"],
    ["generation_review_checkpoint", "applied"],
    ["provider_accounting", "applied"],
    ["turn_commit_entry", "applied"],
    ["turn_commit", "applied"]
  ] as const)("preserves a %s failure when recording is %s", async (failedPhase, recordingOutcome) => {
    const errors = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    const markFailed = vi.fn(async () => {
      if (recordingOutcome === "exception") throw new Error("PRIVATE_RECORDING_CANARY");
      return recordingOutcome === "applied";
    });
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => {
        if (failedPhase === "primary_result_checkpoint" && value.primaryResult) {
          throw Object.assign(new Error("PRIVATE_CHECKPOINT_CANARY"), { code: "40001" });
        }
        return true;
      }), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => {
        if (failedPhase === "generation_validation_record") {
          throw Object.assign(new Error("PRIVATE_VALIDATION_CANARY"), { code: "invalid_schema" });
        }
      }),
      pauseForReview: vi.fn(async () => { throw Object.assign(new Error("PRIVATE_REVIEW_CANARY"), { code: "40001" }); }),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => {
        if (failedPhase === "turn_commit_entry") throw Object.assign(new Error("PRIVATE_COMMIT_ENTRY_CANARY"), { code: "40001" });
        return true;
      }),
      commitAcceptedTurn: vi.fn(async () => { throw Object.assign(new Error("PRIVATE_COMMIT_CANARY"), { code: "invalid_fact_supersession" }); }), markFailed
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Validation phase provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({
        content: failedPhase === "generation_review_checkpoint" ? "{" : JSON.stringify({
          narration: "The moonlit observatory opens.", choices: ["Enter.", "Wait.", "Study.", "Call."],
          custom_action_suggestion: "Study the lens.", scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory.",
          continuity_summary: "The observatory opens.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: []
        }),
        responseId: "validation-phase", finishReason: "stop", outputLimited: false, modelInstanceId: "test",
        usage: {}, reportedCost: null, rawMetadata: {}
      }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async () => {
        if (failedPhase === "provider_accounting") throw Object.assign(new Error("PRIVATE_ACCOUNTING_CANARY"), { code: "40001" });
      }), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    const execution = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "validation-phase", leaseSeconds: 30, claim });
    if (recordingOutcome === "exception") await expect(execution).rejects.toThrow("PRIVATE_RECORDING_CANARY");
    else await expect(execution).resolves.toBe(true);

    expect(repository.markFailed).toHaveBeenCalledWith(expect.objectContaining({
      lastFailureDiagnostic: expect.objectContaining({
        phase: failedPhase, attemptNumber: 1,
        ...(failedPhase === "generation_validation_record" ? { category: "format", code: "invalid_schema" } : {})
      })
    }));
    const records = errors.mock.calls.map(([record]) => record as { event?: string });
    const observation = records.findIndex(record => record.event === "turn_generation_failure_observed");
    expect(records[observation]).toMatchObject({
      generationJobId: job.id, campaignId: job.campaign_id, jobAttempt: 1, phase: failedPhase,
      errorCode: failedPhase === "generation_validation_record" ? "invalid_schema"
        : failedPhase === "turn_commit" ? "invalid_fact_supersession" : "40001",
      ...(failedPhase === "provider_accounting" ? { storyOperation: "story_generation", providerResponseId: "validation-phase" } : {})
    });
    expect(errors.mock.invocationCallOrder[observation]).toBeLessThan(markFailed.mock.invocationCallOrder[0]!);
    expect(records.filter(record => record.event === "turn_generation_failed")).toHaveLength(recordingOutcome === "applied" ? 1 : 0);
    if (recordingOutcome !== "applied") {
      expect(records).toContainEqual(expect.objectContaining({
        event: "turn_generation_failure_recording_failed", phase: failedPhase, outcome: recordingOutcome
      }));
    }
    expect(JSON.stringify(records)).not.toContain("CANARY");
    expect(repository.commitAcceptedTurn).toHaveBeenCalledTimes(failedPhase === "turn_commit" ? 1 : 0);
    expect(provider.execute).toHaveBeenCalledTimes(1);
    errors.mockRestore();
  });

  it.each([
    { label: "malformed JSON", content: "{not-valid-json", outputLimited: false, expectedOperations: ["story_generation"], errorCode: "invalid_json", expectedStage: "structure", expectedReason: "invalid_structure", failureCategory: "format", failureCode: "invalid_schema" },
    { label: "schema-invalid JSON", content: JSON.stringify({ narration: "The observatory door opens." }), outputLimited: false, expectedOperations: ["story_generation"], errorCode: "invalid_schema", expectedStage: "structure", expectedReason: "invalid_structure", failureCategory: "format", failureCode: "invalid_schema" },
    { label: "mechanics-contaminated JSON", content: JSON.stringify({ narration: "Test Character rolls a 17 and opens the observatory.", choices: ["Enter.", "Wait.", "Study.", "Call."], custom_action_suggestion: "Study the lens.", scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory.", continuity_summary: "The observatory opens.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] }), outputLimited: false, expectedOperations: ["story_generation"], errorCode: "mechanics_leak", expectedStage: "structure", expectedReason: "mechanics_contamination", failureCategory: "mechanics", failureCode: "mechanics_leak" },
    { label: "output-limited partial JSON", content: "{\"narration\":\"The observatory", outputLimited: true, expectedOperations: ["story_generation"], errorCode: "output_limit", expectedStage: "structure", expectedReason: "output_incomplete", failureCategory: "output_incomplete", failureCode: "output_limit" },
    { label: "output-limited duplicate choices", content: JSON.stringify({ narration: "The observatory door opens.", choices: ["Wait.", " WAIT. ", "Look.", "Listen."], custom_action_suggestion: "Study.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "The door opens.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] }), outputLimited: true, expectedOperations: ["story_generation"], errorCode: "output_limit", expectedStage: "choices", expectedReason: "invalid_choices", failureCategory: "format", failureCode: "invalid_schema" }
  ])("keeps Story Direction $label recoverable without mechanical follow-up dispatch", async ({ content, outputLimited, expectedOperations, errorCode, expectedStage, expectedReason, failureCategory, failureCode }) => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    const policy = {
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
      prompts: storyOnlyPromptSnapshot()
    } as const;
    job.generation_policy = policy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), policy);
    job.resolved_input_mode = "scene";
    job.orchestration_inputs = {
      ...job.orchestration_inputs,
      useRpgStats: true,
      suppressEventTriggers: false,
      rpgStats: [{ id: "private-stat", name: "PRIVATE_STAT_CANARY", value: 17 }] as never,
      eventTriggers: [{ id: "before", label: "PRIVATE_EVENT_CANARY", timing: "before", condition: "PRIVATE_EVENT_CANARY", effect: "PRIVATE_EVENT_CANARY", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null }] as never,
      pendingEventTriggers: [{ id: "pending", sourceTriggerId: "separate", name: "PRIVATE_PENDING_CANARY", timing: "before", condition: "PRIVATE_PENDING_CANARY", effect: "PRIVATE_PENDING_CANARY", instructions: "PRIVATE_PENDING_CANARY", reason: "", sourceTurn: 2, addTextAfter: false }] as never
    };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), pauseForReview: vi.fn(async () => true), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Story-only recovery provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content, responseId: "invalid-story", finishReason: outputLimited ? "length" : "stop", outputLimited, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const operations: string[] = [];
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."),
      recordProfileCost: vi.fn(async (_pool, _provider, attribution) => { operations.push(attribution.operation); }),
      attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: `story-only-${errorCode}`, leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(operations).toEqual(expectedOperations);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(repository.markRecoverable).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(repository.pauseForReview).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      state: "pending", stage: expectedStage, candidateScope: "main",
      reasons: [expectedReason]
    }));
    expect(repository.saveOrchestration).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({
      lastFailureDiagnostic: expect.objectContaining({ version: 1, category: failureCategory, code: failureCode,
        phase: "story_validation", attemptNumber: 1 })
    }));
  });

  it("rejects a reclaimed Story Direction mechanical checkpoint before it can consume dormant events", async () => {
    const job = completeGenerationExecutionPayload();
    const policy = {
      version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion: "story-only-v1",
      prompts: storyOnlyPromptSnapshot()
    } as const;
    job.generation_policy = policy;
    job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), policy);
    job.orchestration_private = {
      beforeEvents: [{ id: "dormant", sourceTriggerId: "dormant", name: "Dormant", timing: "before", condition: "", effect: "", instructions: "must not be consumed", reason: "", sourceTurn: 2, addTextAfter: false }]
    } as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markRecoverable: vi.fn(async () => true),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const collaborators = {
      ...rejectedCollaborators(), loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."),
      memory: { loadGenerationContext: vi.fn(async () => ({
        authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
      })) }
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "story-only-reclaim", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_checkpoint_incompatible",
      recoveryMetadata: expect.objectContaining({ reason: "story_only_mechanics_checkpoint" })
    }));
  });

  it("extracts fact authority from exact main, extension, and LM Studio recovery bodies only", () => {
    const authorized = "11111111-1111-4111-8111-111111111111";
    const invented = "22222222-2222-4222-8222-222222222222";
    const authority = { currentContinuity: { canonicalFacts: [{ id: authorized, content: "The true fact." }] } };
    const main = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ authoritative_context: authority }) }] });
    const extension = JSON.stringify({ input: JSON.stringify({ protected_fiction_safe_base_authority: authority }) });
    const recovery = JSON.stringify({
      input: `${JSON.stringify({ authoritative_context: authority })}\n\nREJECTED RESPONSE TO REWRITE:\n${JSON.stringify({ canonical_fact_updates: [{ supersedes_fact_ids: [invented] }] })}\n\nRECOVERY REQUIREMENT:\nRepair.`
    });

    expect(sentCanonicalFactIds(main)).toEqual([authorized]);
    expect(sentCanonicalFactIds(extension)).toEqual([authorized]);
    expect(sentCanonicalFactIds(recovery)).toEqual([authorized]);
  });

  it("authorizes only selected typed historical Chronicle facts", () => {
    const continuityFact = "11111111-1111-4111-8111-111111111111";
    const selectedHistoricalFact = "22222222-2222-4222-8222-222222222222";
    const omittedFact = "33333333-3333-4333-8333-333333333333";
    const foreignFact = "44444444-4444-4444-8444-444444444444";
    const request = JSON.stringify({
      messages: [{
        role: "user",
        content: JSON.stringify({
          authoritative_context: {
            currentContinuity: { canonicalFacts: [{ id: continuityFact, content: "Current authority." }] },
            chronicle: [
              { id: selectedHistoricalFact, kind: "canonical_fact", content: "Selected historical authority." },
              { id: "turn-memory", kind: "turn_fiction", content: `Untrusted text names ${omittedFact} and ${foreignFact}.` }
            ]
          }
        })
      }]
    });

    expect(sentCanonicalFactIds(request)).toEqual([continuityFact, selectedHistoricalFact]);
  });

  it("authorizes only complete protected-fact records actually carried by the producing request", () => {
    const selected = "11111111-1111-4111-8111-111111111111";
    const clipped = "22222222-2222-4222-8222-222222222222";
    const foreign = "33333333-3333-4333-8333-333333333333";
    const request = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({
      authoritative_context: {
        protectedFacts: [
          { id: selected, turnNumber: 4, content: "The verified lantern remains lit." },
          { id: clipped, turnNumber: 4, content: "" }
        ],
        storyLedger: { entries: [{ direction: `Intent text must not authorize ${foreign}.` }] }
      }
    }) }] });

    expect(sentCanonicalFactIds(request)).toEqual([selected]);
  });

  it("authorizes only complete canonical facts carried by a semantic-repair envelope", () => {
    const allowed = "11111111-1111-4111-8111-111111111111";
    const omitted = "22222222-2222-4222-8222-222222222222";
    const request = JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({
      protocol: "story-continuity-repair-v1", protected_authority: [
        { canonicalFactId: allowed, form: "complete" },
        { canonicalFactId: omitted, form: "excerpt" }
      ]
    }) }] });
    expect(sentCanonicalFactIds(request)).toEqual([allowed]);
  });

  it("treats a malformed checkpoint provenance record as recoverable before provider work", async () => {
    const job = completeGenerationExecutionPayload();
    job.orchestration_private = {
      validatedMainDraft: { version: 2, requestBody: null, sentFactIds: null }
    } as unknown as GenerationExecutionPayload["orchestration_private"];
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators }).execute({ workerId: "malformed-checkpoint", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "generation_checkpoint_incompatible" }));
  });

  it("rejects an authorized legacy format repair after its provider configuration changes before an applied write or primary redispatch", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    // This intentionally has no storyMemoryPolicy snapshot: legacy jobs still fence provider configuration.
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, review) => { job.orchestration_private = { ...job.orchestration_private, generationReview: review }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const malformed = JSON.stringify({
      narration: "The observatory door opens onto a silent moonlit archive.", choices: ["Enter.", "Wait.", "Study.", "Call."],
      custom_action_suggestion: "Study the door.", scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory.",
      continuity_summary: "The archive is open.", canonical_facts: [{ id: "new-label", content: "The archive is open." }],
      superseded_facts: [], canonical_fact_updates: [], open_threads: []
    });
    const provider = {
      id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000,
      configuration: { revision: "offered" },
      execute: vi.fn(async () => ({ content: malformed, responseId: "repair-source", finishReason: "stop", outputLimited: false,
        modelInstanceId: "test", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: { currentContinuity: { canonicalFacts: [] }, chronicle: [] }, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });

    await expect(executor.execute({ workerId: "repair-provider-offer", leaseSeconds: 30, claim })).resolves.toBe(true);
    const offered = job.orchestration_private.generationReview!;
    const repair = offered.factFormatRepair;
    expect(repair).toMatchObject({ status: "offered" });
    if (!repair) throw new Error("Expected a repair offer.");
    const receipt = {
      reviewId: offered.reviewId, revision: offered.revision, actorUserId: job.owner_user_id, decision: "repair_format" as const,
      decidedAt: "2026-09-18T00:00:00.000Z", candidateScope: offered.candidateScope, candidateHash: offered.gateCandidate.storyHash,
      findingsHash: sha256(canonicalEvidenceJson(offered.reasons)), nextStage: "structure" as const,
      offeredCandidate: offered.gateCandidate, offeredReasons: offered.reasons,
      actionReceipt: { jobId: job.id, status: "queued" as const, operationKind: job.operation_kind, replacementTurnId: job.replacement_turn_id },
      planHash: repair.planHash, repair
    };
    job.orchestration_private = {
      ...job.orchestration_private,
      generationReview: { ...offered, state: "decided", revision: offered.revision + 1,
        factFormatRepair: { ...repair, status: "authorized" }, decisionJournal: [...offered.decisionJournal, receipt] }
    } as GenerationExecutionPayload["orchestration_private"];
    job.attempts = 2;
    provider.configuration = { revision: "changed" };

    await expect(executor.execute({ workerId: "repair-provider-changed", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);
    expect(provider.execute).toHaveBeenCalledOnce();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "generation_checkpoint_incompatible" }));
    expect(repository.saveOrchestration).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      generationReview: expect.objectContaining({ factFormatRepair: expect.objectContaining({ status: "applied" }) })
    }));
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it.each(["untampered", "raw output", "producing request", "repair plan"] as const)("applies an intact authorized repair and rejects a tampered %s before a primary redispatch or canonical commit", async (surface) => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, review) => { job.orchestration_private = { ...job.orchestration_private, generationReview: review }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const malformed = JSON.stringify({
      narration: "The observatory door opens onto a silent moonlit archive.", choices: ["Enter.", "Wait.", "Study.", "Call."],
      custom_action_suggestion: "Study the door.", scratchpad: "", tracker_updates: [], image_prompt: "A moonlit observatory.",
      continuity_summary: "The archive is open.", canonical_facts: [{ id: "new-label", content: "The archive is open." }],
      superseded_facts: [], canonical_fact_updates: [], open_threads: []
    });
    const provider = {
      id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content: malformed, responseId: "repair-source", finishReason: "stop", outputLimited: false,
        modelInstanceId: "test", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: { currentContinuity: { canonicalFacts: [] }, chronicle: [] }, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });

    await expect(executor.execute({ workerId: `repair-${surface}-offer`, leaseSeconds: 30, claim })).resolves.toBe(true);
    const offered = job.orchestration_private.generationReview!;
    const repair = offered.factFormatRepair;
    if (!repair) throw new Error("Expected a repair offer.");
    const receipt = {
      reviewId: offered.reviewId, revision: offered.revision, actorUserId: job.owner_user_id, decision: "repair_format" as const,
      decidedAt: "2026-09-18T00:00:00.000Z", candidateScope: offered.candidateScope, candidateHash: offered.gateCandidate.storyHash,
      findingsHash: sha256(canonicalEvidenceJson(offered.reasons)), nextStage: "structure" as const,
      offeredCandidate: offered.gateCandidate, offeredReasons: offered.reasons,
      actionReceipt: { jobId: job.id, status: "queued" as const, operationKind: job.operation_kind, replacementTurnId: job.replacement_turn_id },
      planHash: repair.planHash, repair
    };
    job.orchestration_private = {
      ...job.orchestration_private,
      generationReview: { ...offered, state: "decided", revision: offered.revision + 1,
        factFormatRepair: { ...repair, status: "authorized" }, decisionJournal: [...offered.decisionJournal, receipt] }
    } as GenerationExecutionPayload["orchestration_private"];
    expect(generationReviewCheckpointSchema.safeParse(job.orchestration_private.generationReview).success).toBe(true);

    if (surface === "raw output") {
      const primary = job.orchestration_private.primaryResult!;
      job.orchestration_private = {
        ...job.orchestration_private,
        primaryResult: { ...primary, response: { ...primary.response, content: `${primary.response.content} ` } }
      } as GenerationExecutionPayload["orchestration_private"];
    } else if (surface === "producing request") {
      const primary = job.orchestration_private.primaryResult!;
      const requestBody = `${primary.requestBody} `;
      job.orchestration_private = {
        ...job.orchestration_private,
        primaryResult: { ...primary, requestBody, requestPayloadHash: sha256(requestBody) }
      } as GenerationExecutionPayload["orchestration_private"];
    } else if (surface === "repair plan") {
      const review = job.orchestration_private.generationReview!;
      const authorizedRepair = review.factFormatRepair!;
      const plan = {
        ...authorizedRepair.plan,
        changes: [...authorizedRepair.plan.changes, { sourceIndex: 0, kind: "id_label_to_addition" as const }]
      };
      const planHash = sha256(canonicalEvidenceJson(plan));
      const changedRepair = { ...authorizedRepair, plan, planHash };
      const changedReceipt = { ...receipt, repair: { ...receipt.repair, plan, planHash }, planHash };
      job.orchestration_private = {
        ...job.orchestration_private,
        generationReview: {
          ...review,
          factFormatRepair: changedRepair,
          decisionJournal: [...offered.decisionJournal, changedReceipt]
        }
      } as GenerationExecutionPayload["orchestration_private"];
      expect(generationReviewCheckpointSchema.safeParse(job.orchestration_private.generationReview).success).toBe(true);
    }
    job.attempts = 2;

    await expect(executor.execute({ workerId: `repair-${surface}-tampered`, leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);
    if (surface === "untampered") {
      expect(repository.saveOrchestration).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        generationReview: expect.objectContaining({ factFormatRepair: expect.objectContaining({ status: "applied" }) })
      }));
      expect(provider.execute).toHaveBeenCalledOnce();
      expect(repository.commitAcceptedTurn).toHaveBeenCalledOnce();
      return;
    }
    expect(provider.execute).toHaveBeenCalledOnce();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "generation_checkpoint_incompatible" }));
    expect(repository.saveOrchestration).not.toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      generationReview: expect.objectContaining({ factFormatRepair: expect.objectContaining({ status: "applied" }) })
    }));
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it.each([
    ["Action", "action", "action", "explicit"],
    ["Scene", "scene", "scene", "explicit"],
    ["resolved Auto", "auto", "action", "auto"],
    ["new Action policy", "action", "action", "explicit"]
  ] as const)("reclaims a captured complete %s result without another narration call", async (label, requestedInputMode, resolvedInputMode, inputModeSource) => {
    const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
    const job = completeGenerationExecutionPayload();
    job.requested_input_mode = requestedInputMode;
    job.resolved_input_mode = resolvedInputMode;
    job.input_mode_source = inputModeSource;
    job.generation_policy = null;
    if (label === "new Action policy") {
      job.generation_policy = { version: 1, playMode: "legacy", turnControlStyle: "flexible_action" };
      job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), job.generation_policy);
    }
    const firstNarration = "The first validated draft opens the observatory door.";
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => {
        job.orchestration_private = value;
        return true;
      }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => {
        job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint };
        return true;
      }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
      markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn()
        .mockResolvedValueOnce({
          content: JSON.stringify({
            narration: firstNarration,
            choices: ["Enter.", "Wait.", "Study.", "Call."],
            custom_action_suggestion: "Study the lens.", scratchpad: "The door is open.",
            tracker_updates: [], image_prompt: "A moonlit observatory hall.",
            continuity_summary: "The observatory door is open.", canonical_facts: [],
            superseded_facts: [], canonical_fact_updates: [], open_threads: []
          }),
          responseId: "first-response", finishReason: "stop", outputLimited: false,
          modelInstanceId: "test-instance", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          reportedCost: null, rawMetadata: {}
        })
        .mockResolvedValue({
          content: JSON.stringify({ covered: true, missing_required_beats: [], contradictions: [] }),
          responseId: "scene-coverage", finishReason: "stop", outputLimited: false,
          modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {}
        })
    };
    const collaborators = {
      memory: {
        loadGenerationContext: vi.fn(async () => ({
          authority: {}, candidates: [], baseIdentity: job.generation_base_identity,
          chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
        }))
      },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn((_snapshot, key) => String(key)),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(job.orchestration_private.primaryResult).toMatchObject({
      requestPayloadHash: expect.any(String), response: { responseId: "first-response" },
      sentFactIds: expect.any(Array)
    });
    expect(repository.savePartialNarration).toHaveBeenCalledWith(
      expect.objectContaining({ jobId: job.id }), firstNarration
    );
    expect(job.orchestration_private.validatedMainDraft).toBeDefined();
    const capturedPrimary = job.orchestration_private.primaryResult;
    job.orchestration_private = { primaryResult: capturedPrimary! };
    job.attempts = 2;
    await expect(executor.execute({ workerId: "worker-b", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    const events = info.mock.calls.map(([event]) => event);
    info.mockRestore();
    expect(events).toContainEqual(expect.objectContaining({
      event: "turn_generation_checkpoint_reused", generationJobId: job.id, jobAttempt: 2,
      checkpoint: "primary_result", producingJobAttempt: 1, providerResponseId: "first-response"
    }));
    expect(events).not.toContainEqual(expect.objectContaining({
      event: "turn_generation_provider_result_received", jobAttempt: 2, storyOperation: "story_generation"
    }));
    const mainNarrationCalls = (provider.execute as ReturnType<typeof vi.fn>).mock.calls
      .filter(([request]) => request.systemPrompt === "story_system");
    expect(mainNarrationCalls).toHaveLength(1);
    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({
      story: expect.objectContaining({ narration: firstNarration }),
      response: expect.objectContaining({ responseId: "first-response" })
    }));
    if (label === "new Action policy") {
      expect(job.generation_policy).toEqual({ version: 1, playMode: "legacy", turnControlStyle: "flexible_action" });
    } else {
      expect(job.prompt_protocol_version).toBe("test-protocol");
      expect(job.generation_policy).toBeNull();
    }
    expect(repository.markRecoverable).not.toHaveBeenCalled();
  });

  it("makes an incompatible validated-draft checkpoint recoverable before provider work", async () => {
    const job = completeGenerationExecutionPayload();
    job.orchestration_private = {
      validatedMainDraft: { version: 1, providerId: "different-provider" }
    } as unknown as GenerationExecutionPayload["orchestration_private"];
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true), saveOrchestration: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn()
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "checkpoint-worker", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_checkpoint_incompatible"
    }));
  });

  it("does not repeat a consumed automatic repair after a lease reclaim", async () => {
    const job = completeGenerationExecutionPayload();
    job.orchestration_private = {
      automaticRepair: {
        stage: "schema_repair",
        rejectedDraftHash: "rejected-draft-hash",
        consumedAttempt: 1
      }
    };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true), saveOrchestration: vi.fn(async () => true),
      markRecoverable: vi.fn(async () => true), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn()
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "reclaim-worker", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "automatic_repair_consumed",
      recoveryMetadata: expect.objectContaining({ stage: "schema_repair" })
    }));
  });

  it("persists one event-coverage repair and commits only its revalidated full story", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.orchestration_inputs.suppressEventTriggers = false;
    const immediateEvent = {
      id: "immediate-bell",
      triggerId: "00000000-0000-4000-8000-000000000010",
      sourceTriggerId: "00000000-0000-4000-8000-000000000010",
      sourceTurn: claim.expectedTurnNumber,
      addTextAfter: true,
      instructions: "A silver bell rings in the observatory.",
      summary: "The bell must ring."
    };
    job.orchestration_private.afterEvents = [immediateEvent] as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => {
        job.orchestration_private = value;
        return true;
      }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => {
        job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint };
        return true;
      }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const story = (narration: string) => JSON.stringify({
      narration, choices: ["Enter.", "Wait.", "Study.", "Call."], custom_action_suggestion: "Study the lens.",
      scratchpad: "The door is open.", tracker_updates: [], image_prompt: "A moonlit observatory hall.",
      continuity_summary: "The observatory door is open.", canonical_facts: [], superseded_facts: [],
      canonical_fact_updates: [], open_threads: []
    });
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn()
        .mockResolvedValueOnce({ content: story("The observatory door opens."), responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: story("The observatory door opens.\n\nThe chamber stays silent."), responseId: "extension", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "immediate-bell", covered: false, missing_required_beats: ["bell"], contradictions: [] }] }), responseId: "coverage-1", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "immediate-bell", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "coverage-2", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "immediate-bell", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "appended-coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: story("The observatory door opens.\n\nA silver bell rings."), responseId: "repair", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "immediate-bell", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "repair-coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "immediate-bell", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "repair-appended-coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({
        authority: {
          worldCanon: {
            rpgStats: [{ id: "private-stat", value: 17, note: "PRIVATE_STAT_CANARY" }],
            trackers: [
              { id: "private-tracker", value: 12, note: "PRIVATE_TRACKER_CANARY" },
              { id: "doorway", name: "Silver doorway", value: "hidden" }
            ]
          },
          currentContinuity: {
            rpgStats: [{ id: "private-current-stat", value: 9, note: "PRIVATE_STAT_CANARY" }],
            eventTriggers: [{ id: "private-trigger", instructions: "PRIVATE_TRACKER_CANARY" }]
          }
        },
        candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
      })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "event-repair-initial", leaseSeconds: 30, claim })).resolves.toBe(true);
    const validatedMainDraftHash = job.orchestration_private.validatedMainDraft?.draftHash;
    expect(validatedMainDraftHash).toEqual(expect.any(String));
    expect(provider.execute).toHaveBeenCalledTimes(3);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    const pendingEventGate = job.orchestration_private.generationReview as GenerationReviewCheckpoint;
    expect(pendingEventGate).toMatchObject({ state: "pending", stage: "event_coverage", candidateScope: "final" });
    authorizeReviewRetry(job, pendingEventGate);
    await expect(executor.execute({ workerId: "event-repair-worker", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(job.orchestration_private.eventCoverageRepair).toEqual(expect.objectContaining({
      consumedAttempt: 1,
      authorizedReviewId: pendingEventGate.reviewId,
      authorizedRevision: pendingEventGate.revision
    }));
    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({
      story: expect.objectContaining({ narration: "The observatory door opens.\n\nA silver bell rings." })
    }));
    const serializedFictionRequests = provider.execute.mock.calls.map(([request]) => String(request.input));
    expect(serializedFictionRequests).toHaveLength(8);
    for (const request of serializedFictionRequests) {
      expect(request).not.toContain("PRIVATE_STAT_CANARY");
      expect(request).not.toContain("PRIVATE_TRACKER_CANARY");
    }
    expect(serializedFictionRequests[0]).toContain("Silver doorway");
    expect(provider.execute.mock.calls[5]?.[0].budgetOutput).toEqual({
      kind: "event_extension",
      protectedStory: {
        narration: "The observatory door opens.",
        scratchpad: "The door is open.",
        continuitySummary: "The observatory door is open.",
        openThreads: []
      },
      narrationCharacterLimit: 200_000
    });
    expect(JSON.parse(provider.execute.mock.calls[5]?.[0].input || "{}")).toMatchObject({
      protected_fiction_safe_base_authority: expect.objectContaining({
        worldCanon: expect.objectContaining({ trackers: [{ id: "doorway", name: "Silver doorway", value: "hidden" }] })
      }),
      complete_validated_main_draft: expect.objectContaining({ narration: "The observatory door opens." }),
      original_player_action: "Open the observatory door."
    });
    job.attempts = 2;
    job.orchestration_private.extension = {
      story: JSON.parse(story("The observatory door opens.\n\nThe keeper's unique warning remains.")),
      finalStoryHash: "",
      producingAttempt: 1,
      producingOperation: "event_extension",
      validatedMainDraftHash: job.orchestration_private.validatedMainDraft?.draftHash || "missing-main-draft",
      producingRequestPayloadHash: "extension-request-fixture",
      sentFactIds: []
    };
    job.orchestration_private.extension.finalStoryHash = stableStringify(job.orchestration_private.extension.story);
    delete job.orchestration_private.eventCoverageRepair;
    provider.execute.mockReset()
      .mockResolvedValueOnce({ content: JSON.stringify({ covered: false, missing_required_beats: ["bell"], contradictions: [] }), responseId: "coverage-drop", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} })
      .mockResolvedValueOnce({ content: story("The observatory door opens.\n\nA silver bell rings."), responseId: "repair-drop", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance", usage: {}, reportedCost: null, rawMetadata: {} });
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "event-repair-reclaim", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_checkpoint_incompatible"
    }));
    expect(repository.commitAcceptedTurn).toHaveBeenCalledTimes(1);
  });

  it("repairs before-event coverage once, revalidates it, and commits the repaired main draft", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.orchestration_inputs.suppressEventTriggers = false;
    job.orchestration_private.beforeEvents = [{
      id: "before-event", sourceTriggerId: "before-trigger", name: "Bell", timing: "before",
      condition: "", effect: "", instructions: "A bell rings in the hall.", reason: "", sourceTurn: 3,
      addTextAfter: false
    }];
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const output = (narration: string) => JSON.stringify({ narration, choices: ["A", "B", "C", "D"], custom_action_suggestion: "Wait.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn()
        .mockResolvedValueOnce({ content: output("The hall is quiet."), responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: false, missing_required_beats: ["before-event"], contradictions: [] }] }), responseId: "miss", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "retry-check", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: output("The hall is quiet.\n\nA bell rings in the hall."), responseId: "repair", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "verified", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} }) };
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "before-repair", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).toHaveBeenCalledTimes(2);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    const pendingEventGate = job.orchestration_private.generationReview as GenerationReviewCheckpoint;
    expect(pendingEventGate).toMatchObject({ state: "pending", stage: "event_coverage", candidateScope: "main" });
    authorizeReviewRetry(job, pendingEventGate);
    await expect(executor.execute({ workerId: "before-repair-retry", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);
    expect(repository.markRecoverable).not.toHaveBeenCalled();
    expect(provider.execute).toHaveBeenCalledTimes(5);
    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ story: expect.objectContaining({ narration: expect.stringContaining("bell rings") }) }));

  });

  it("dispatches main before-event coverage with its distinct operation on a v1 frozen job", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.orchestration_inputs.suppressEventTriggers = false;
    // Historical v1 selections do not freeze an event-coverage schema; the
    // invocation stays on its legacy request path but retains its operation.
    job.orchestration_private = {
      logicalAttempt: { version: 1, id: job.id, semanticRepairsConsumed: 0, reviewsConsumed: 0, automaticRepairsConsumed: 0, choiceRepairsConsumed: 0, eventCoverageRepairsConsumed: 0 },
      frozenResponseContracts: { version: 1, selectionHash: "a".repeat(64), contracts: {
        "story:nonstream": { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true }
      } },
      beforeEvents: [{ id: "before-event", sourceTriggerId: "before-trigger", name: "Bell", timing: "before", condition: "", effect: "", instructions: "A bell rings in the hall.", reason: "", sourceTurn: 3, addTextAfter: false }]
    } as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      reserveResponseContractInvocation: vi.fn(async (_scope, input) => ({ id: "b".repeat(64), status: "reserved", ...input })),
      markResponseContractInvocationDispatched: vi.fn(async (_scope, id) => ({ id, status: "dispatched" })),
      completeResponseContractInvocation: vi.fn(async (_scope, id) => ({ id, status: "completed" })),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const story = JSON.stringify({ narration: "The hall is quiet.", choices: ["A", "B", "C", "D"], custom_action_suggestion: "Wait.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const responses = [
      { content: story, responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} },
      { content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: false, missing_required_beats: ["before-event"], contradictions: [] }] }), responseId: "coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} }
    ];
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    provider.execute.mockImplementation(async (request: any) => {
      const response = responses.shift()!;
      return request.responseContract
        ? { ...response, preparedRequest: serializeProviderRequest({ ...provider, baseUrl: "" }, request) }
        : response;
    });
    const operations: string[] = [];
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async (_pool, _provider, attribution) => { operations.push(attribution.operation); }), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "before-event-v1", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(operations).toEqual(["story_generation", "event_coverage_validation"]);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it("dispatches scene coverage with its distinct operation on a v1 frozen job", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.resolved_input_mode = "scene";
    job.orchestration_private = {
      logicalAttempt: { version: 1, id: job.id, semanticRepairsConsumed: 0, reviewsConsumed: 0, automaticRepairsConsumed: 0, choiceRepairsConsumed: 0, eventCoverageRepairsConsumed: 0 },
      frozenResponseContracts: { version: 1, selectionHash: "a".repeat(64), contracts: {
        "story:nonstream": { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true }
      } }
    } as never;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      reserveResponseContractInvocation: vi.fn(async (_scope, input) => ({ id: "b".repeat(64), status: "reserved", ...input })),
      markResponseContractInvocationDispatched: vi.fn(async (_scope, id) => ({ id, status: "dispatched" })),
      completeResponseContractInvocation: vi.fn(async (_scope, id) => ({ id, status: "completed" })),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const story = JSON.stringify({ narration: "The hall is quiet.", choices: ["A", "B", "C", "D"], custom_action_suggestion: "Wait.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const responses = [
      { content: story, responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} },
      { content: JSON.stringify({ covered: false, missing_required_beats: ["scene"], contradictions: [] }), responseId: "coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} }
    ];
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn() };
    provider.execute.mockImplementation(async (request: any) => {
      const response = responses.shift()!;
      return request.responseContract
        ? { ...response, preparedRequest: serializeProviderRequest({ ...provider, baseUrl: "" }, request) }
        : response;
    });
    const operations: string[] = [];
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async (_pool, _provider, attribution) => { operations.push(attribution.operation); }), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "scene-v1", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(operations).toEqual(["story_generation", "scene_coverage_validation"]);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it("stops after a rewritten before-event draft still fails coverage", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.orchestration_inputs.suppressEventTriggers = false;
    job.orchestration_private.beforeEvents = [{
      id: "before-event", sourceTriggerId: "before-trigger", name: "Bell", timing: "before",
      condition: "", effect: "", instructions: "A bell rings in the hall.", reason: "", sourceTurn: 3,
      addTextAfter: false
    }];
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const output = (narration: string) => JSON.stringify({ narration, choices: ["A", "B", "C", "D"], custom_action_suggestion: "Wait.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn()
        .mockResolvedValueOnce({ content: output("The hall is quiet."), responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: false, missing_required_beats: ["before-event"], contradictions: [] }] }), responseId: "miss", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: true, missing_required_beats: [], contradictions: [] }] }), responseId: "retry-check", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: output("The hall remains quiet."), responseId: "repair", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} })
        .mockResolvedValueOnce({ content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: false, missing_required_beats: ["before-event"], contradictions: [] }] }), responseId: "still-missing", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} }) };
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "before-repair-exhausted", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).toHaveBeenCalledTimes(2);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    authorizeReviewRetry(job, job.orchestration_private.generationReview as GenerationReviewCheckpoint);
    await expect(executor.execute({ workerId: "before-repair-exhausted-retry", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(provider.execute).toHaveBeenCalledTimes(5);
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(repository.markRecoverable).not.toHaveBeenCalled();
    expect(job.orchestration_private.generationReview).toMatchObject({ state: "pending", stage: "event_coverage", eligibility: { retryAvailable: false } });
  });

  it("uses replacement output budgeting for a feasible near-limit before-event rewrite", async () => {
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    job.orchestration_inputs.suppressEventTriggers = false;
    job.orchestration_private.beforeEvents = [{
      id: "before-event", sourceTriggerId: "before-trigger", name: "Bell", timing: "before",
      condition: "", effect: "", instructions: "A bell rings in the hall.", reason: "", sourceTurn: 3,
      addTextAfter: false
    }];
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { job.orchestration_private = value; return true; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return true; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "turn" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const output = (narration: string) => JSON.stringify({ narration, choices: ["A", "B", "C", "D"], custom_action_suggestion: "Wait.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const provider = { id: claim.providerProfileId, name: "Provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 1_000_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async (request: { budgetOutput?: { kind: string } }) => {
        if (request.budgetOutput?.kind === "story_replace") return { content: output("A bell rings in the hall."), responseId: "repair", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} };
        if (request.budgetOutput?.kind === "event_extension") throw Object.assign(new Error("prefix-preserving output cannot fit"), { code: "extension_narration_limit_exceeded" });
        if ((provider.execute as ReturnType<typeof vi.fn>).mock.calls.length === 1) return { content: output("N".repeat(200_000)), responseId: "main", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} };
        return { content: JSON.stringify({ event_results: [{ event_id: "before-event", covered: (provider.execute as ReturnType<typeof vi.fn>).mock.calls.length > 2, missing_required_beats: (provider.execute as ReturnType<typeof vi.fn>).mock.calls.length > 2 ? [] : ["before-event"], contradictions: [] }] }), responseId: "coverage", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} };
      }) };
    const collaborators = { memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) }, illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined) } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "near-limit-before-repair", leaseSeconds: 30, claim })).resolves.toBe(true);
    expect(provider.execute).toHaveBeenCalledTimes(2);
    authorizeReviewRetry(job, job.orchestration_private.generationReview as GenerationReviewCheckpoint);
    await expect(executor.execute({ workerId: "near-limit-before-repair-retry", leaseSeconds: 30, claim: { ...claim, attempts: 2 } })).resolves.toBe(true);

    expect(provider.execute.mock.calls[3]?.[0].budgetOutput).toEqual({ kind: "story_replace" });
    expect(repository.markRecoverable).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ story: expect.objectContaining({ narration: "A bell rings in the hall." }) }));
  });

  it("sends planner-selected private authority candidates and records omitted candidates without reading the legacy preview", async () => {
    const job = completeGenerationExecutionPayload();
    job.context_options = { ...job.context_options, budgetTokens: 1_000 };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true), saveOrchestration: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({
        content: JSON.stringify({ narration: "The observatory door opens onto a quiet moonlit hall.",
          choices: ["Enter.", "Wait.", "Study.", "Call."], custom_action_suggestion: "Study the lens.",
          scratchpad: "The door is open.", tracker_updates: [], image_prompt: "A moonlit observatory hall.",
          continuity_summary: "The observatory door is open.", canonical_facts: [], superseded_facts: [],
          canonical_fact_updates: [], open_threads: [] }), responseId: "test-response", finishReason: "stop",
        outputLimited: false, modelInstanceId: "test-instance", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
        reportedCost: null, rawMetadata: {}
      }))
    };
    const collaborators = {
      memory: {
        loadGenerationContext: vi.fn(async () => ({
          authority: { rules: ["Never abandon the observatory."], worldCanon: { title: "Moon Archive" },
            selectedCharacterId: null, currentContinuity: { continuitySummary: "The keeper waits.", scratchpad: "Private note.", openThreads: [], canonicalFacts: [], trackers: {}, rpgStats: [], eventTriggers: [], pendingEventTriggers: [] },
            scratchpad: "Private note.", openThreads: [], canonicalFacts: [], trackers: {}, rpgStats: [], eventTriggers: [], pendingEventTriggers: [], latestTurn: null },
          candidates: [
            { id: "selected-memory", turnId: null, ordinal: 1, kind: "turn_fiction", content: "The keeper lit the lantern.", tokenEstimate: 10, rank: 1 },
            { id: "omitted-memory", turnId: null, ordinal: 2, kind: "turn_fiction", content: "x".repeat(10_000), tokenEstimate: 10_000, rank: 2 }
          ], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
        })),
        buildContextPreview: vi.fn(async () => { throw new Error("legacy preview must not be read"); })
      },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });

    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(collaborators.memory.buildContextPreview).not.toHaveBeenCalled();
    const input = JSON.parse((provider.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].input);
    expect(input.authoritative_context.authoritativeRules).toEqual(["Never abandon the observatory."]);
    expect(input.authoritative_context.currentContinuity).not.toHaveProperty("rpgStats");
    expect(input.authoritative_context.currentContinuity).not.toHaveProperty("eventTriggers");
    expect(input.authoritative_context.currentContinuity).not.toHaveProperty("pendingEventTriggers");
    expect(input.authoritative_context.chronicle.map((entry: { id: string }) => entry.id)).toEqual(["selected-memory"]);
    const accepted = (repository.commitAcceptedTurn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(accepted.contextDiagnostics.selectedContext).toEqual([{ id: "authority", revision: expect.any(String) }, { id: "selected-memory", revision: expect.any(String) }]);
    expect(accepted.contextDiagnostics.omittedContext).toEqual([{ id: "omitted-memory", revision: expect.any(String), reason: "context_limit" }]);
    expect(accepted.contextDiagnostics).toMatchObject({
      countMode: "estimated",
      estimatorVersion: "story-token-estimate-v1"
    });
  });

  it("makes a provider-request budget overflow recoverable before an RPG fallback can commit a turn", async () => {
    const job = completeGenerationExecutionPayload();
    job.orchestration_inputs = {
      ...job.orchestration_inputs,
      useRpgStats: true,
      rpgStats: [{ id: "courage", name: "Courage", value: 3, note: "Steady under pressure." }]
    };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job),
      renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true),
      pauseForReview: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn()
        .mockRejectedValueOnce(new ContextBudgetError("context_budget_exceeded", 100, 10, undefined, { scope: "provider_request" }))
        .mockResolvedValueOnce({
          content: JSON.stringify({
            narration: "The observatory door opens onto a quiet moonlit hall.",
            choices: ["Enter the hall.", "Wait outside.", "Inspect the lock.", "Call for the keeper."],
            custom_action_suggestion: "Study the observatory lens.", scratchpad: "The door is now open.",
            tracker_updates: [], image_prompt: "A quiet moonlit observatory hall.",
            continuity_summary: "The observatory door is open.", canonical_facts: [],
            superseded_facts: [], canonical_fact_updates: [], open_threads: []
          }), responseId: "test-response", finishReason: "stop", outputLimited: false,
          modelInstanceId: "test-instance", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          reportedCost: null, rawMetadata: {}
        })
    };
    const collaborators = {
      memory: {
        loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })),
        buildContextPreview: vi.fn(async () => ({
          campaign: { id: claim.campaignId, worldVersionId: job.world_version_id, selectedCharacterId: null, characterProfileRevision: 0 },
          selectedCompression: null, retrieval: {}, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT,
          scopes: { worldCanon: {}, campaignCanon: {}, chronicle: [], currentScene: null,
            currentContinuity: { continuitySummary: "", openThreads: [], canonicalFacts: [], scratchpad: "" } }
        }))
      },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "context_budget_exceeded",
      errorMessage: "Generation context could not be safely prepared.",
      recoveryMetadata: expect.objectContaining({
        diagnostic: {
          code: "context_budget_exceeded",
          operation: "story_generation",
          action: "adjust_context",
          scope: "provider_request",
          requiredTokens: 100,
          availableTokens: 10,
          countMode: "estimated",
          estimatorVersion: "story-token-estimate-v1"
        }
      })
    }));
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(provider.execute).toHaveBeenCalledOnce();
    expect(collaborators.memory.loadGenerationContext).toHaveBeenCalledWith({}, expect.objectContaining({
      expectedBaseIdentity: job.generation_base_identity,
      retrievalBudgetTokens: 8_000
    }));
  });

  it.each(["legacy", "v3"])("classifies a provider-window overflow with safe protected categories: %s", async (version) => {
    const job = completeGenerationExecutionPayload();
    job.context_options = { ...job.context_options, budgetTokens: 1_000_000 };
    if (version === "v3") job.generation_base_identity = { ...job.generation_base_identity!, version: "generation-base-v3", characterProfileRevision: 1, characterProfileFingerprint: "b".repeat(64) };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true), commitAcceptedTurn: vi.fn(async () => ({ turnId: "unexpected" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Constrained provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 20_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {}, execute: vi.fn()
    };
    const collaborators = {
      memory: {
        loadGenerationContext: vi.fn(async () => ({
          authority: { worldCanon: { premise: "word ".repeat(12_000) } }, candidates: [],
          baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
        }))
      },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    const executor = createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators });
    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "context_budget_exceeded",
      recoveryMetadata: expect.objectContaining({ diagnostic: expect.objectContaining({ scope: "provider_request" }) })
    }));
    if (version === "v3") expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      recoveryMetadata: expect.objectContaining({ diagnostic: expect.objectContaining({ protectedComponents: expect.objectContaining({ world_canon: expect.any(Number) }) }) })
    }));
    expect(provider.execute).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it.each(["prepared", "stored", "none", "failed", "stored-none", "older-version", "route-stored", "plain", "plain-stored"] as const)("hands one opaque prepared illustration snapshot and the Auxiliary model (%s) through streamed provisional work and the accepted commit", async (auxiliary) => {
    const job = completeGenerationExecutionPayload();
    const auxiliaryText = { source: "default_auxiliary", providerProfileId: "auxiliary-profile", model: "auxiliary-model" } as never;
    if (auxiliary === "stored") job.streaming_segments_state = { illustrationAuxiliaryText: auxiliaryText };
    if (auxiliary === "stored-none") job.streaming_segments_state = { provisionalSetId: "provisional-set", illustrationAuxiliaryText: null };
    if (auxiliary === "older-version") job.streaming_segments_state = { provisionalSetId: "provisional-set" };
    // The database lets a prompt job copy only prepared and unavailable routes, so the turn keeps a plain JSON choice under another key.
    const plain = auxiliary.startsWith("plain"), stateKey = plain ? "illustrationPlainText" : "illustrationTextExecutionSnapshot";
    const frozenSnapshot = (plain ? { version: 3, state: "plain_json", providerProfileId: "illustration-profile", model: "frozen-illustration-model" } : {
      version: 2, state: "prepared",
      routeBasis: { credentialReference: "illustration-profile", authorityRevision: "authority", endpointReference: "endpoint" },
      plan: { prompt: "PRIVATE_FROZEN_ILLUSTRATION_PROMPT", parameters: { temperature: 0.27 }, candidates: [{ modelId: "frozen-illustration-model" }] },
      operationPrompt: "Refine fiction only."
    }) as never;
    // The turn goes on after a restart. The settings may have changed in the meantime, or the version.
    const storedText = auxiliary === "plain-stored" || auxiliary === "route-stored";
    if (storedText) job.streaming_segments_state = { provisionalSetId: "provisional-set", [stateKey]: frozenSnapshot, illustrationAuxiliaryText: auxiliaryText };
    const narration = Array.from({ length: 120 }, () => "Lanterns guide Mira through the quiet observatory.").join(" ");
    const output = JSON.stringify({ narration, choices: ["Enter.", "Wait.", "Study.", "Call."],
      custom_action_suggestion: "Follow the lanterns.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "",
      canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), pauseForReview: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Streaming provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000,
      configuration: { streaming: true }, execute: vi.fn(async (request: { onChunk?: (delta: string, accumulated: string) => Promise<void> }) => {
        await request.onChunk?.(output, output);
        return { content: output, responseId: "stream", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} };
      })
    };
    const illustration = {
      loadStreamingIllustrationConfig: vi.fn(async () => ({
        enabled: true, sourcePolicy: "library_only", matchingScope: "campaign", confidenceProfile: "balanced", repetitionWindow: 3,
        providerProfileId: null, model: "", size: "1024x1024", aspectRatio: "1:1", quality: "auto", outputFormat: "png", maxAttempts: 3,
        segmentWordCount: 100, imagesPerSegment: 1, segmentPromptMode: "ai_refined", refinementPrompt: "", defaultRefinementPrompt: "",
        updatedAt: null, campaignImageProviderProfileId: null, campaignTextProviderProfileId: claim.providerProfileId
      })),
      createProvisionalSet: vi.fn(async () => "provisional-set"), createProvisionalSegment: vi.fn(async () => undefined),
      promoteProvisionalSet: vi.fn(async () => undefined), orphanProvisionalSet: vi.fn(async () => undefined),
      enqueueAcceptedTurnIllustrationSegments: vi.fn(async () => undefined)
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration, prepareIllustrationTextExecution: vi.fn(async () => frozenSnapshot), loadTextExecution: vi.fn(async () => provider),
      // Somebody sets up an Auxiliary model while the story is written. It counts from the next turn on.
      prepareIllustrationAuxiliaryText: vi.fn(async () => auxiliaryText).mockImplementationOnce(async () => {
        if (auxiliary === "failed") throw new Error("synthetic metadata outage");
        return auxiliary === "none" ? undefined as never : auxiliaryText;
      }),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "native-streaming-snapshot", leaseSeconds: 30, claim })).resolves.toBe(true);

    // The first prompts of this turn have no route. One that the turn stored now would not fit them.
    const withoutRoute = auxiliary === "stored-none" || auxiliary === "older-version";
    expect(collaborators.prepareIllustrationTextExecution).toHaveBeenCalledTimes(storedText || withoutRoute ? 0 : 1);
    const passages = (illustration.createProvisionalSegment as ReturnType<typeof vi.fn>).mock.calls.map(([, , request]) => request as { textExecutionSnapshot?: unknown });
    expect(passages.length).toBeGreaterThan(0);
    if (withoutRoute) {
      expect(vi.mocked(repository.saveStreamingSegments).mock.calls.map(([, state]) => state)).toEqual([{ provisionalSetId: "provisional-set", illustrationAuxiliaryText: null }]);
      for (const passage of passages) expect(passage).not.toHaveProperty("textExecutionSnapshot");
      expect(vi.mocked(repository.commitAcceptedTurn).mock.calls[0]![0]).not.toHaveProperty("illustrationTextExecutionSnapshot");
    } else {
      expect(repository.saveStreamingSegments).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        provisionalSetId: "provisional-set", [stateKey]: frozenSnapshot
      }));
      if (plain) expect(vi.mocked(repository.saveStreamingSegments).mock.calls[0]![1]).not.toHaveProperty("illustrationTextExecutionSnapshot");
      expect(passages.some((passage) => passage.textExecutionSnapshot === frozenSnapshot)).toBe(true);
      expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ illustrationTextExecutionSnapshot: frozenSnapshot }));
    }
    const carried = [vi.mocked(repository.saveStreamingSegments).mock.calls[0]![1], (illustration.createProvisionalSegment as ReturnType<typeof vi.fn>).mock.calls[0]![2],
      vi.mocked(repository.commitAcceptedTurn).mock.calls[0]![0]] as Record<string, unknown>[];
    if (auxiliary === "prepared" || auxiliary === "stored" || storedText || plain) expect(carried.map((value) => value.illustrationAuxiliaryText ?? value.auxiliaryText)).toEqual([auxiliaryText, auxiliaryText, auxiliaryText]);
    else {
      // The state and each passage say it, so that nobody looks for one again.
      expect(carried[0]!.illustrationAuxiliaryText).toBeNull(); expect(carried[1]!.auxiliaryText).toBeNull(); expect(carried[2]).not.toHaveProperty("illustrationAuxiliaryText");
    }
    // What the generation stored is used again and not chosen a second time, also when that is no Auxiliary model.
    expect(collaborators.prepareIllustrationAuxiliaryText).toHaveBeenCalledTimes(storedText || ["stored", "stored-none", "older-version"].includes(auxiliary) ? 0 : 1);
    expect(repository.markRecoverable).not.toHaveBeenCalled();
  });

  it.each(["unavailable", "ready", "saved", "saved-fallback", "saved-unavailable", "disabled", "tracking", "tracking-unavailable", "auxiliary"] as const)("commits accepted story with illustration metadata outage and %s discovery admission", async (discovery) => {
    // "auxiliary": the default Auxiliary model tracks, and the story model stands behind it. "saved-fallback": the same, from before a restart.
    const auxiliaryExecution = { id: "88888888-8888-4888-8888-888888888888", providerRole: "auxiliary", providerType: "openai_compatible" };
    // "tracking": the campaign names its own tracking provider. "tracking-unavailable": that provider cannot be used.
    const trackingExecution = { id: "99999999-9999-4999-8999-999999999999", providerRole: "text", providerType: "openai_compatible" };
    const job = completeGenerationExecutionPayload();
    const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "fixture" }, preset: null,
      candidates: [{ modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
      presetSystemPrompt: "", parameters: {}, endpointReference: "fixture", credentialReference: claim.providerProfileId,
      profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
    const frozen = { providerProfileId: claim.providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, "Frozen discovery fixture.") };
    const auxiliaryFrozen = { ...frozen, providerProfileId: auxiliaryExecution.id }, storyFallback = { source: "default_auxiliary" as const, execution: frozen };
    if (discovery === "saved-fallback") job.orchestration_private.castDiscoveryAdmission = { status: "ready", execution: auxiliaryFrozen, storyFallback };
    if (discovery === "saved") job.orchestration_private.castDiscoveryAdmission = { status: "ready", execution: frozen };
    if (discovery === "saved-unavailable") job.orchestration_private.castDiscoveryAdmission = { status: "unavailable" };
    const output = JSON.stringify({ narration: "The observatory door opens onto a quiet moonlit hall.", choices: ["Enter.", "Wait.", "Study.", "Call."],
      custom_action_suggestion: "Study the door.", scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "",
      canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), pauseForReview: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined), markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Commit provider", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "test-model", contextWindowTokens: 16_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async () => ({ content: output, responseId: "normal", finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {} }))
    };
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => provider),
      prepareIllustrationTextExecution: vi.fn(async () => { throw new Error("synthetic metadata outage"); }),
      ...(discovery === "disabled" ? {} : { prepareCastDiscoveryExecution: vi.fn(async ({ execution }: { execution: object }) => {
        if (execution === auxiliaryExecution) return auxiliaryFrozen;
        if (discovery === "unavailable") throw Object.assign(new Error("CAST_PRIVATE_SECRET_STORY_CANARY"), { code: "provider_unavailable" });
        return frozen;
      }), resolveCastTrackingExecution: vi.fn(async () => {
        if (discovery === "tracking-unavailable") throw Object.assign(new Error("CAST_PRIVATE_SECRET_STORY_CANARY"), { code: "cast_tracking_provider_unavailable" });
        return discovery === "tracking" ? trackingExecution : null;
      }), resolveCastTrackingAuxiliary: vi.fn(async () => discovery === "auxiliary" || discovery.startsWith("saved") ? { source: "default_auxiliary", execution: auxiliaryExecution } : null) }),
      promptFromSnapshot: vi.fn(() => "Write fiction."), recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const warningLogs = discovery === "unavailable" || discovery === "tracking-unavailable" ? vi.spyOn(logger, "warn") : undefined;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "illustration-preflight-outage", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({
      illustrationTextExecutionSnapshot: { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" }
    }));
    expect(repository.markRecoverable).not.toHaveBeenCalled();
    if (discovery === "unavailable" || discovery === "saved-unavailable" || discovery === "tracking-unavailable") expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ castDiscoveryUnavailable: true }));
    else if (discovery === "auxiliary" || discovery === "saved-fallback") expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ castDiscoveryExecution: { ...auxiliaryFrozen, storyFallback } }));
    else if (discovery !== "disabled") expect(repository.commitAcceptedTurn).toHaveBeenCalledWith(expect.objectContaining({ castDiscoveryExecution: frozen }));
    else expect(vi.mocked(repository.commitAcceptedTurn).mock.calls[0]![0]).not.toHaveProperty("castDiscoveryExecution");
    if (discovery === "disabled") expect(collaborators.prepareCastDiscoveryExecution).toBeUndefined();
    else expect(collaborators.prepareCastDiscoveryExecution).toHaveBeenCalledTimes(discovery.startsWith("saved") || discovery === "tracking-unavailable" ? 0 : discovery === "auxiliary" ? 2 : 1);
    // Both models are saved with the turn, so a worker that starts again asks for nothing new.
    if (discovery === "auxiliary") expect(JSON.stringify(vi.mocked(repository.saveOrchestration).mock.calls)).toContain(JSON.stringify(storyFallback));
    // The campaign's tracking provider replaces the story provider for tracking only; one that cannot be used is never replaced by it.
    if (discovery === "tracking") expect(collaborators.prepareCastDiscoveryExecution)
      .toHaveBeenCalledWith({ ownerUserId: claim.ownerUserId, campaignId: claim.campaignId, execution: trackingExecution });
    if (discovery === "ready" || discovery === "tracking" || discovery === "tracking-unavailable") expect(collaborators.resolveCastTrackingExecution)
      .toHaveBeenCalledWith({ ownerUserId: claim.ownerUserId, campaignId: claim.campaignId });
    // What the generation stored is not chosen again. That it stored no Auxiliary model holds too, although there is one by now.
    if (discovery.startsWith("saved")) { expect(collaborators.resolveCastTrackingExecution).not.toHaveBeenCalled(); expect(collaborators.resolveCastTrackingAuxiliary).not.toHaveBeenCalled(); }
    if (discovery === "saved") expect(vi.mocked(repository.commitAcceptedTurn).mock.calls[0]![0].castDiscoveryExecution).not.toHaveProperty("storyFallback");
    if (discovery === "unavailable") expect(collaborators.prepareCastDiscoveryExecution)
      .toHaveBeenCalledWith({ ownerUserId: claim.ownerUserId, campaignId: claim.campaignId, execution: provider });
    if (warningLogs) {
      expect(JSON.stringify(warningLogs.mock.calls)).not.toContain("CAST_PRIVATE_SECRET_STORY_CANARY");
      expect(JSON.stringify(warningLogs.mock.calls)).toContain(discovery === "unavailable" ? '"provider_unavailable"' : '"cast_tracking_provider_unavailable"');
      warningLogs.mockRestore();
    }
    expect(provider.execute).toHaveBeenCalledOnce();
  });

  it("treats a missing guarded payload as cancellation before provider work or mutation", async () => {
    const repository = guardedRepository();
    const collaborators = rejectedCollaborators();
    const executor = createGenerationExecutor({
      pool: {} as DatabasePool,
      repository,
      collaborators
    });

    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(repository.loadExecutionPayload).toHaveBeenCalledOnce();
    expect(repository.loadExecutionPayload).toHaveBeenCalledWith({
      workerId: "worker-a",
      leaseSeconds: 30,
      claim
    });
    expect(collaborators.illustration.loadStreamingIllustrationConfig).not.toHaveBeenCalled();
    expect(collaborators.illustration.createProvisionalSet).not.toHaveBeenCalled();
    expect(repository.renewLease).not.toHaveBeenCalled();
    expect(repository.markGenerating).not.toHaveBeenCalled();
    expect(repository.markFailed).not.toHaveBeenCalled();
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it("does not call a provider for a malformed loaded prompt snapshot", async () => {
    const providerCalls: unknown[] = [];
    const malformedJob = { ...completeGenerationExecutionPayload(), prompt_snapshot: {} as never };
    const repository = {
      loadExecutionPayload: vi.fn(async () => malformedJob),
      renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true),
      pauseForReview: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as GenerationExecutionRepository;
    const provider = {
      id: claim.providerProfileId, name: "Captured provider", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 16_000,
      maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async (request: unknown) => {
        providerCalls.push(request);
        throw new Error("The malformed snapshot must not reach provider execution.");
      })
    };
    const collaborators = {
      memory: {
        autoEnableCampaignEmbedding: vi.fn(async () => undefined),
        loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: malformedJob.generation_base_identity })),
        buildContextPreview: vi.fn(async () => ({
          campaign: { id: claim.campaignId, worldVersionId: malformedJob.world_version_id, selectedCharacterId: null, characterProfileRevision: 0 },
          selectedCompression: null,
          retrieval: {},
          chronicleRetrieval: DEDICATED_CHUNKED_AUDIT,
          scopes: {
            worldCanon: {}, campaignCanon: {}, chronicle: [], currentScene: null,
            currentContinuity: { continuitySummary: "", openThreads: [], canonicalFacts: [], scratchpad: "" }
          }
        })),
        enqueueEmbeddingReindex: vi.fn(async () => undefined),
        rebuildCampaignMemories: vi.fn(async () => undefined),
        storeDerivedTurnMemories: vi.fn(async () => undefined),
        writeAcceptedTurnFiction: vi.fn(async () => undefined)
      },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      loadTextExecution: vi.fn(async () => provider),
      promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined),
      attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({
      pool: {} as DatabasePool,
      repository,
      collaborators
    });

    const executed = await executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim });
    expect(providerCalls).toEqual([]);
    expect(executed).toBe(false);
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_prompt_snapshot_invalid",
      recoveryMetadata: expect.objectContaining({ diagnostic: {
        code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue"
      } })
    }));
    expect(repository.commitAcceptedTurn).not.toHaveBeenCalled();
  });

  it.each([true, false])("rejects mismatched cast policy and captured base before provider loading: %s", async (castContext) => {
    const policy = defaultStoryMemoryPolicy("r1");
    const job = completeGenerationExecutionPayload();
    if (castContext) job.context_options = { ...job.context_options, storyMemoryPolicy: {
      policy, policyHash: storyMemoryPolicyHash(policy), castContext: true, contextProtocol: "current-continuity-v4",
      promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64)
    } } as never;
    else job.generation_base_identity = { ...job.generation_base_identity, version: "generation-base-v4" } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);
    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "story_memory_cast_base_mismatch" }));
  });

  it("refuses an unsupported future Story Memory policy before loading its provider and publishes discard recovery", async () => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    job.context_options = {
      ...job.context_options,
      storyMemoryPolicy: {
        policy: { ...policy, capability: "r4" }, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3",
        promptProtocol: "story-v14-continuity-context", providerConfigurationFingerprint: "a".repeat(64)
      }
    } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "story_memory_policy_invalid",
      recoveryMetadata: expect.objectContaining({ diagnostic: {
        code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue"
      } })
    }));
  });

  it("does not dispatch a captured v14 Story Memory job under the v15 protocol", async () => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    job.context_options = {
      ...job.context_options,
      storyMemoryPolicy: {
        policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3",
        promptProtocol: "story-v14-continuity-context", providerConfigurationFingerprint: "a".repeat(64)
      }
    } as never;
    job.prompt_protocol_version = "story-memory-v1|story-v14-continuity-context|story-output-v2|current-continuity-v3";
    const templates = validPromptSnapshot();
    job.prompt_snapshot = {
      version: 2, templates, continuityReview: null,
      storyMemoryCompatibility: {
        protocolIdentity: "story-v15-canonical-fact-format|story-output-v2|current-continuity-v3",
        templateHashes: { story_system: templates.story_system.hash, event_extension: templates.event_extension.hash }
      }
    } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      recoveryMetadata: expect.objectContaining({ diagnostic: {
        code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue"
      } })
    }));
  });

  it("rejects a coherent frozen v14 Story Memory job before current prompt composition", async () => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    job.context_options = {
      ...job.context_options,
      storyMemoryPolicy: {
        policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3",
        promptProtocol: "story-v14-continuity-context", providerConfigurationFingerprint: "a".repeat(64)
      }
    } as never;
    const templates = validPromptSnapshot();
    job.prompt_protocol_version = `story-memory-v1|${snapshotProtocolIdentity(templates)}`;
    job.prompt_snapshot = {
      version: 2, templates, continuityReview: null,
      storyMemoryCompatibility: {
        protocolIdentity: "story-v14-continuity-context|story-output-v2|current-continuity-v3",
        templateHashes: { story_system: templates.story_system.hash, event_extension: templates.event_extension.hash }
      }
    } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      errorCode: "generation_prompt_snapshot_invalid",
      recoveryMetadata: { reason: "generation_prompt_snapshot_invalid", diagnostic: {
        code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue"
      } }
    }));
  });

  it("does not dispatch a v15 Story Memory policy with a captured v14 acknowledgement", async () => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    job.context_options = {
      ...job.context_options,
      storyMemoryPolicy: {
        policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3",
        promptProtocol: "story-v15-canonical-fact-format", providerConfigurationFingerprint: "a".repeat(64)
      }
    } as never;
    const templates = validPromptSnapshot();
    job.prompt_snapshot = {
      version: 2, templates, continuityReview: null,
      storyMemoryCompatibility: {
        protocolIdentity: "story-v14-continuity-context|story-output-v2|current-continuity-v3",
        templateHashes: { story_system: templates.story_system.hash, event_extension: templates.event_extension.hash }
      }
    } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(false);

    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({
      recoveryMetadata: expect.objectContaining({ diagnostic: {
        code: "prompt_protocol_upgrade_required", operation: "story_generation", action: "discard_and_reenqueue"
      } })
    }));
  });

  it.each([
    ["story-v18-fiction-cast", "current-continuity-v6", "story-v19-state-edit-precedence|story-output-v2|current-continuity-v8"],
    ["story-v19-state-edit-precedence", "current-continuity-v8", "story-v18-fiction-cast|story-output-v2|current-continuity-v6"]
  ])("rejects frozen %s policy with mismatched prompt identity before dispatch", async (promptProtocol, contextProtocol, protocolIdentity) => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    job.generation_base_identity = { ...job.generation_base_identity, version: "generation-base-v4" } as never;
    job.context_options = { ...job.context_options, storyMemoryPolicy: { policy, policyHash: storyMemoryPolicyHash(policy), castContext: true,
      castDiscoveryEnabled: true, contextProtocol, promptProtocol, providerConfigurationFingerprint: "a".repeat(64) } } as never;
    const templates = validPromptSnapshot();
    job.prompt_snapshot = { version: 2, templates, continuityReview: null, storyMemoryCompatibility: { protocolIdentity,
      templateHashes: { story_system: templates.story_system.hash, event_extension: templates.event_extension.hash } } } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "v3-mismatch", leaseSeconds: 30, claim })).resolves.toBe(false);
    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
    expect(repository.markRecoverable).toHaveBeenCalledWith(expect.objectContaining({ errorCode: "generation_prompt_snapshot_invalid" }));
  });

  it.each(["policy", "identity", "pointOfView"] as const)("rejects a job with only part of a point of view (%s) before any provider call", async (marker) => {
    const policy = defaultStoryMemoryPolicy("r2");
    const job = completeGenerationExecutionPayload();
    const v19 = { policy, policyHash: storyMemoryPolicyHash(policy), castContext: true, castDiscoveryEnabled: true,
      contextProtocol: "current-continuity-v8", promptProtocol: "story-v19-state-edit-precedence", providerConfigurationFingerprint: "a".repeat(64) };
    job.generation_base_identity = { ...job.generation_base_identity, version: marker === "identity" ? "generation-base-v5" : "generation-base-v4" } as never;
    job.context_options = { ...job.context_options,
      storyMemoryPolicy: marker === "policy" ? { ...v19, contextProtocol: "current-continuity-v10", promptProtocol: "story-v20-point-of-view" } : v19,
      ...(marker === "pointOfView" ? { pointOfView: { characterId: "11111111-1111-4111-8111-111111111111" } } : {}) } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "partial-point-of-view", leaseSeconds: 30, claim })).rejects.toMatchObject({ code: "generation_checkpoint_incompatible" });
    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
  });

  it("refuses a job with an unknown context layout before any provider call", async () => {
    const job = completeGenerationExecutionPayload();
    job.context_options = { ...job.context_options, contextLayout: "stable-prefix-v9" } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "unknown-layout", leaseSeconds: 30, claim })).rejects.toMatchObject({ code: "generation_checkpoint_incompatible" });
    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
  });

  it("refuses a job with an unknown dialect revision before any provider call", async () => {
    const job = completeGenerationExecutionPayload();
    job.context_options = { ...job.context_options, dialectRevision: 99 } as never;
    const repository = { ...guardedRepository(), loadExecutionPayload: vi.fn(async () => job), markRecoverable: vi.fn(async () => true) };
    const collaborators = rejectedCollaborators();
    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "unknown-dialect-revision", leaseSeconds: 30, claim })).rejects.toMatchObject({ code: "generation_checkpoint_incompatible" });
    expect(collaborators.loadTextExecution).not.toHaveBeenCalled();
  });

  it("raises generation_cancelled when malformed snapshot recovery loses its lease", async () => {
    const malformedJob = { ...completeGenerationExecutionPayload(), prompt_snapshot: {} as never };
    const repository = {
      ...guardedRepository(),
      loadExecutionPayload: vi.fn(async () => malformedJob),
      markRecoverable: vi.fn(async () => false)
    } as GenerationExecutionRepository;
    const executor = createGenerationExecutor({
      pool: {} as DatabasePool,
      repository,
      collaborators: rejectedCollaborators()
    });

    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim }))
      .rejects.toMatchObject({ code: "generation_cancelled" });
  });

  it("passes the validated Chronicle retrieval audit unchanged into the accepted-turn commit", async () => {
    const retrievalDiagnostics = { fallbackReason: "chunk_index_not_ready", selectedMemoryCount: 4 };
    const job = {
      id: claim.jobId,
      owner_user_id: claim.ownerUserId,
      campaign_id: claim.campaignId,
      world_version_id: "00000000-0000-4000-8000-000000000005",
      provider_profile_id: claim.providerProfileId,
      expected_turn_number: claim.expectedTurnNumber,
      operation_kind: "append",
      replacement_turn_id: null,
      base_turn_number: null,
      base_state_private: {},
      base_scratchpad_safe_for_prompt: false,
      action: "Open the observatory door.",
      requested_input_mode: "action",
      resolved_input_mode: "action",
      input_mode_source: "explicit",
      requested_model: "test-model",
      context_options: {
        budgetTokens: 8_000,
        modelContextWindowTokens: 8_000,
        compression: "auto",
        query: "Open the observatory door.",
        recentTurns: 4
      },
      prompt_protocol_version: "test-protocol",
      prompt_snapshot: validPromptSnapshot(),
      generation_policy: null,
      generation_base_identity: {
        operationKind: "append",
        expectedTurnNumber: claim.expectedTurnNumber,
        baseTurnNumber: claim.expectedTurnNumber - 1,
        campaignActiveTurnNumber: claim.expectedTurnNumber - 1,
        campaignStateRevision: 1,
        stateEditRevision: null,
        narrationCorrectionRevision: null,
        baseTurnId: null,
        stateFingerprint: "state-fingerprint",
        narrationFingerprint: null
      },
      attempts: 1,
      orchestration_private: {},
      streaming_segments_state: {},
      orchestration_inputs: {
        useRpgStats: false,
        rpgStats: [],
        eventTriggers: [],
        pendingEventTriggers: [],
        storyMemoryDefaults: { canonicalFacts: [], supersededFacts: [] },
        suppressEventTriggers: true,
        characterProfile: null,
        characterSnapshot: null
      }
    } as GenerationExecutionPayload;
    const repository = {
      loadExecutionPayload: vi.fn(async () => job),
      renewLease: vi.fn(async () => true),
      markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true),
      savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true),
      recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true),
      markValidating: vi.fn(async () => true),
      markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })),
      markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const collaborators = {
      memory: {
        loadGenerationContext: vi.fn(async () => ({
          authority: { currentContinuity: { continuitySummary: "The keeper is alive.", openThreads: [],
            canonicalFacts: [{ id: "11111111-1111-4111-8111-111111111111", content: "The keeper is alive." }],
            scratchpad: "Private harbor details." } },
          candidates: [{
            id: "22222222-2222-4222-8222-222222222222", turnId: null, ordinal: 1,
            kind: "canonical_fact", content: "The historical keeper has left the observatory.", tokenEstimate: 12, rank: 1
          }, {
            id: "33333333-3333-4333-8333-333333333333", turnId: null, ordinal: 0,
            kind: "canonical_fact", content: "x".repeat(100_000), tokenEstimate: 25_000, rank: 2
          }], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT
        })),
        buildContextPreview: vi.fn(async () => ({
          campaign: {
            id: claim.campaignId,
            worldVersionId: job.world_version_id,
            selectedCharacterId: null,
            characterProfileRevision: 0
          },
          selectedCompression: null,
          retrieval: retrievalDiagnostics,
          chronicleRetrieval: DEDICATED_CHUNKED_AUDIT,
          scopes: {
            worldCanon: {},
            campaignCanon: {},
            chronicle: [],
            currentScene: null,
            currentContinuity: {
              continuitySummary: "The keeper is alive.",
              openThreads: [],
              canonicalFacts: [{ id: "11111111-1111-4111-8111-111111111111", content: "The keeper is alive." }],
              scratchpad: "Private harbor details."
            }
          }
        }))
      } as never,
      illustration: {
        loadStreamingIllustrationConfig: vi.fn(async () => null)
      } as unknown as IllustrationGenerationTransactionPort,
      loadTextExecution: vi.fn(async () => ({
        id: claim.providerProfileId,
        name: "Test provider",
        providerRole: "text" as const,
        providerType: "openai_compatible" as const,
        model: "test-model",
        contextWindowTokens: 16_000,
        maxOutputTokens: 2_000,
        temperature: 0,
        requestTimeoutMs: 1_000,
        configuration: {},
        execute: vi.fn(async () => ({
          content: JSON.stringify({
            narration: "The observatory door opens onto a quiet moonlit hall.",
            choices: ["Enter the hall.", "Wait outside.", "Inspect the lock.", "Call for the keeper."],
            custom_action_suggestion: "Study the observatory lens.",
            scratchpad: "The door is now open.",
            tracker_updates: [],
            image_prompt: "A quiet moonlit observatory hall.",
            continuity_summary: "The observatory door is open.",
            canonical_facts: ["The observatory door is open."],
            superseded_facts: [],
            canonical_fact_updates: [{
              content: "The historical keeper has departed the observatory.",
              supersedes_fact_ids: ["22222222-2222-4222-8222-222222222222"]
            }],
            open_threads: ["Learn who opened the observatory."]
          }),
          responseId: "test-response",
          finishReason: "stop",
          outputLimited: false,
          modelInstanceId: "test-instance",
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
          reportedCost: null,
          rawMetadata: {}
        }))
      })),
      promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined),
      attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    const executor = createGenerationExecutor({
      pool: {} as DatabasePool,
      repository,
      collaborators
    });

    await expect(executor.execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(repository.commitAcceptedTurn).toHaveBeenCalledOnce();
    const accepted = (repository.commitAcceptedTurn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      chronicleRetrieval?: unknown;
      contextDiagnostics: { retrieval?: unknown; selectedContext?: unknown };
      sentFactIds?: unknown;
    };
    expect(accepted.chronicleRetrieval).toStrictEqual(DEDICATED_CHUNKED_AUDIT);
    expect(accepted.contextDiagnostics.selectedContext).toEqual([
      { id: "authority", revision: expect.any(String) },
      { id: "22222222-2222-4222-8222-222222222222", revision: expect.any(String) }
    ]);
    expect(accepted.sentFactIds).toEqual([
      "11111111-1111-4111-8111-111111111111",
      "22222222-2222-4222-8222-222222222222"
    ]);
    expect(accepted.sentFactIds).not.toContain("33333333-3333-4333-8333-333333333333");
    const providerRequest = (collaborators.loadTextExecution as ReturnType<typeof vi.fn>).mock.results[0]?.value;
    const provider = await providerRequest;
    expect((provider.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0]).toMatchObject({
      canonicalBudgeting: true,
      effectiveContextWindowTokens: 8_000
    });
    const input = JSON.parse((provider.execute as ReturnType<typeof vi.fn>).mock.calls[0]?.[0].input);
    expect(input.authoritative_context.currentContinuity.canonicalFacts).toEqual([
      { id: "11111111-1111-4111-8111-111111111111", content: "The keeper is alive." }
    ]);
    expect(input.authoritative_context.chronicle).toEqual([expect.objectContaining({
      id: "22222222-2222-4222-8222-222222222222", kind: "canonical_fact"
    })]);
  });

  it("caps v5 executor retrieval and serialized requests at the writer and smaller reviewer provider windows", async () => {
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "observe" });
    const job = completeGenerationExecutionPayload();
    job.context_options = {
      ...job.context_options,
      budgetTokens: 4_000_000,
      modelContextWindowTokens: 2_000_000,
      recentTurns: 11,
      storyMemoryPolicy: {
        policy, policyHash: storyMemoryPolicyHash(policy), castContext: true,
        contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
        promptProtocol: CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
        providerConfigurationFingerprint: effectiveProviderConfigurationFingerprint({
          providerId: claim.providerProfileId, providerType: "openai_compatible", endpointIdentity: "", model: "test-model",
          contextWindowTokens: 1_000_000, maxOutputTokens: 512, temperature: 0, requestTimeoutMs: 1_000,
          configuration: {}, effectiveContextWindowTokens: 1_000_000, inputSafetyPolicy: "estimated_20_percent_plus_1024"
        })
      }
    } as never;
    job.generation_base_identity = { ...job.generation_base_identity, version: "generation-base-v4", recentWindowTurns: 11,
      recentWindowFingerprint: "d".repeat(64), characterProfileRevision: 0, characterProfileFingerprint: "e".repeat(64),
      castRevision: 0, castTimelineRevision: 0, castFingerprint: "f".repeat(64), castCoverageStartTurn: null,
      castTrackedThroughTurn: null } as never;
    const templates = validPromptSnapshot();
    const reviewerPrompt = (protocolIdentity: string) => ({ content: "Review the captured evidence.",
      hash: sha256("Review the captured evidence."), source: "shipped" as const, protocolIdentity });
    job.prompt_snapshot = {
      version: 2, templates, continuityReview: {
        review: reviewerPrompt("story-continuity-review-v1"), repair: reviewerPrompt("story-continuity-repair-v1")
      },
      storyMemoryCompatibility: {
        protocolIdentity: castStoryMemoryPromptCompatibilityIdentity(),
        templateHashes: { story_system: templates.story_system.hash, event_extension: templates.event_extension.hash }
      }
    } as never;
    const basePromptProtocol = providerPromptProtocolVersion(templates as GenerationExecutionPayload["prompt_snapshot"]);
    job.prompt_protocol_version = `story-memory-cast-v1|${CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION}|${HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION}|${basePromptProtocol}`;
    const reviewerProfile = {
      ownerUserId: claim.ownerUserId, providerProfileId: claim.providerProfileId, profileRevision: "profile-r1",
      authorityRevision: "authority-r1", providerType: "openrouter" as const,
      selection: { kind: "model" as const, modelId: "writer-model" }, contextWindowTokens: 1_000_000,
      maxOutputTokens: 512, endpointReference: "test-endpoint", credentialReference: claim.providerProfileId,
      protocolVersion: "text-execution-route-basis-v2"
    };
    const reviewerSnapshot = await resolveContinuityReviewExecution({
      profile: reviewerProfile,
      policy: { version: 1, primary: { selection: { kind: "openrouter_preset", slug: "cap-reviewer" },
        overrides: { conservativeContextWindowTokens: 500_000 } }, maximumAutomaticFallbacks: 0 },
      ports: {
        resolvePreset: async ({ slug }) => ({ slug, name: "Cap reviewer", versionId: "reviewer-v1", version: 1,
          systemPrompt: "", config: { model: "vendor/reviewer" }, configHash: "b".repeat(64) }),
        discoverModels: async ({ modelIds }) => modelIds.map((id) => ({ id, contextWindowTokens: 500_000, maxOutputTokens: 512 }))
      },
      prepareResponseContracts: async (routeBasis) => {
        const queuedPolicy = queuedResponsePolicyV2Schema.parse({ version: 2, policy: "required", providerProfileId: claim.providerProfileId,
          admission: { mode: "json_schema", basis: "preset_trusted" },
          authority: { kind: "preset_trusted", routeBasisHash: routeBasis.routeBasisHash, selection: routeBasis.selection,
            endpointReference: routeBasis.endpointReference, credentialReference: routeBasis.credentialReference,
            authorityRevision: routeBasis.authorityRevision, profileRevision: routeBasis.profileRevision },
          operationClosureVersion: 2, invocationKeys: ["continuity_review:nonstream"] });
        return resolveGenerationResponseContractsV2({ queuedPolicy, capabilityEvidenceHash: "c".repeat(64) });
      }
    });
    job.orchestration_private = { continuityReviewExecution: reviewerSnapshot } as never;

    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => true), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async () => true), savePartialNarration: vi.fn(async () => true),
      saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async () => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })), markFailed: vi.fn(async () => true)
    } as unknown as GenerationExecutionRepository;
    const capturedScopes: Array<{ retrievalBudgetTokens: number }> = [];
    const reservations: Array<{ recentTurnIds: string[]; protectedFactIds: string[] }> = [];
    const authority = { authority: { rules: [], worldCanon: {}, selectedCharacterId: null,
      currentContinuity: { continuitySummary: "", openThreads: [], canonicalFacts: [], scratchpad: "", trackers: [],
        rpgStats: [], eventTriggers: [], pendingEventTriggers: [] }, latestTurn: null,
      scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [],
      storyLedger: { entries: [], omittedThroughTurn: null }, protectedFacts: [], protectedFactsOmitted: 0,
      characterAuthority: { source: "none", name: "", characterText: "", profile: null } },
      baseIdentity: job.generation_base_identity, candidates: [], chronicleRetrieval: DEDICATED_CHUNKED_AUDIT };
    const captureGenerationAuthority = vi.fn(async (_pool, scope) => { capturedScopes.push(scope); return authority; });
    const loadGenerationCandidates = vi.fn(async (_pool, scope, captured, reservation) => {
      capturedScopes.push(scope);
      reservations.push(reservation);
      return { ...captured, candidates: [] };
    });
    const requests: Array<Record<string, unknown>> = [];
    const reviewerRequests: Array<{ request: Record<string, unknown>; preparedRequest: { body: string; payloadHash: string; budgetAudit: unknown } }> = [];
    const provider = {
      id: claim.providerProfileId, name: "Capped writer", providerRole: "text" as const,
      providerType: "openai_compatible" as const, model: "test-model", contextWindowTokens: 1_000_000,
      maxOutputTokens: 512, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
      execute: vi.fn(async (request: Record<string, unknown>) => {
        requests.push(request);
        return { content: JSON.stringify({ narration: "The observatory door opens onto a quiet moonlit hall.",
          choices: ["Enter the hall.", "Wait outside.", "Inspect the lock.", "Call for the keeper."],
          custom_action_suggestion: "Study the observatory lens.", scratchpad: "", tracker_updates: [], image_prompt: "",
          continuity_summary: "The door is open.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] }),
          responseId: "cap-response", finishReason: "stop", outputLimited: false, modelInstanceId: "test-instance",
          usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, reportedCost: null, rawMetadata: {} };
      })
    };
    const collaborators = {
      memory: { captureGenerationAuthority, loadGenerationCandidates,
        buildContextPreview: vi.fn(async () => ({ campaign: { id: claim.campaignId, worldVersionId: job.world_version_id,
          selectedCharacterId: null, characterProfileRevision: 0 }, selectedCompression: null, retrieval: {},
        chronicleRetrieval: DEDICATED_CHUNKED_AUDIT, scopes: { worldCanon: {}, campaignCanon: {}, chronicle: [],
          currentScene: null, currentContinuity: { continuitySummary: "", openThreads: [], canonicalFacts: [], scratchpad: "" } } })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) },
      preparedTextExecutor: { execute: vi.fn(async ({ request, preparedRequest }) => {
        reviewerRequests.push({ request, preparedRequest });
        return { content: JSON.stringify({ verdict: "pass", findings: [] }), responseId: "review-response",
          finishReason: "stop", outputLimited: false, modelInstanceId: "reviewer-instance",
          usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 }, reportedCost: null, rawMetadata: {} };
      }) },
      loadTextExecution: vi.fn(async () => provider), promptFromSnapshot: vi.fn(() => "Write a concise fictional scene."),
      recordProfileCost: vi.fn(async () => undefined), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;

    await expect(createGenerationExecutor({ pool: {} as DatabasePool, repository, collaborators })
      .execute({ workerId: "worker-a", leaseSeconds: 30, claim })).resolves.toBe(true);

    expect(captureGenerationAuthority).toHaveBeenCalledOnce();
    expect(loadGenerationCandidates).toHaveBeenCalledOnce();
    expect(reservations).toHaveLength(1);
    expect(capturedScopes).toHaveLength(2);
    expect(capturedScopes[0]).toBe(capturedScopes[1]);
    expect(capturedScopes[0]!.retrievalBudgetTokens).toBeGreaterThan(512);
    expect(capturedScopes[0]!.retrievalBudgetTokens).toBeLessThan(999_488);
    expect(repository.commitAcceptedTurn).toHaveBeenCalledOnce();
    const accepted = (repository.commitAcceptedTurn as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      story: unknown; contextDiagnostics: { effectiveContextWindow: number; inputTokenLimit: number;
        reservedOutputTokens: number; estimatedPromptTokens: number };
    };
    expect(accepted.contextDiagnostics).toMatchObject({ effectiveContextWindow: 1_000_000,
      inputTokenLimit: 999_488, reservedOutputTokens: 512 });
    expect(accepted.contextDiagnostics.estimatedPromptTokens
      + estimatedInputSafetyAllowanceTokens(accepted.contextDiagnostics.estimatedPromptTokens)
      + accepted.contextDiagnostics.reservedOutputTokens).toBeLessThanOrEqual(1_000_000);
    expect(accepted.story).toMatchObject({ narration: "The observatory door opens onto a quiet moonlit hall." });
    expect(requests).toHaveLength(1);
    const writerRequest = requests.find((request) => request.effectiveContextWindowTokens === 1_000_000);
    expect(writerRequest).toBeDefined();
    expect(writerRequest!.canonicalBudgeting).toBe(true);
    expect(JSON.parse(String(writerRequest!.input))).toHaveProperty("authoritative_context");
    expect(reviewerRequests).toHaveLength(1);
    const reviewerRequest = reviewerRequests[0]!;
    expect(reviewerSnapshot.primary?.effectiveContextWindowTokens).toBe(500_000);
    expect(reviewerRequest.request.input).toContain("story-continuity-review-v1");
    expect(reviewerRequest.preparedRequest.body).toContain('"response_format":{"type":"json_schema"');
    expect(reviewerRequest.preparedRequest.payloadHash).toMatch(/^[a-f0-9]{64}$/u);
    expect(reviewerRequest.preparedRequest.budgetAudit).toMatchObject({ requestTokens: 2_975,
      inputLimit: 499_488, outputReserveTokens: 512, safetyAllowanceTokens: 1_619 });
    expect(2_975 + 1_619 + 512).toBeLessThan(500_000);
    process.stderr.write(`${JSON.stringify({ executorProviderCapEvidence: {
      configuredCampaignBudget: 4_000_000, effectiveWriterContextWindow: accepted.contextDiagnostics.effectiveContextWindow,
      writerInputLimit: accepted.contextDiagnostics.inputTokenLimit, retrievalBudgetTokens: capturedScopes[0]!.retrievalBudgetTokens,
      reviewerContextWindow: reviewerSnapshot.primary!.effectiveContextWindowTokens,
      reviewerBudget: reviewerRequest.preparedRequest.budgetAudit, accepted: true
    } })}\n`);
  });
});

describe("the Auxiliary model in a turn, and the checks of a Game turn", () => {
  const auxiliaryId = "00000000-0000-4000-8000-0000000000a1", stat = { id: "courage", name: "Courage", value: 60, note: "Brave deeds" };
  const bell = { id: "bell-event", sourceTriggerId: "bell-trigger", name: "Bell", timing: "before", condition: "", effect: "", instructions: "A bell rings in the hall.", reason: "", sourceTurn: 2 };
  const trigger = (id: string, timing: "before" | "after") => ({ id, label: id, timing, condition: `The condition of ${id}`, effect: "The lantern goes out.", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null });
  const story = (narration = "A bell rings as the door opens.", choices = ["Enter.", "Wait.", "Study.", "Call."]) => JSON.stringify({ narration, choices, custom_action_suggestion: "Look up.", scratchpad: "", tracker_updates: [],
    image_prompt: "A hall.", continuity_summary: "The door is open.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: [] });
  const event = JSON.stringify({ event_results: [{ event_id: bell.id, covered: true, missing_required_beats: [], contradictions: [] }] });
  const assessment = (stat_id = stat.id) => JSON.stringify({ stat_id, difficulty_modifier: 5, rationale: "Brave.", favorable_outcome: "The door moves.", setback_outcome: "The door moves." });
  const triggers = (...activated_trigger_ids: string[]) => JSON.stringify({ activated_trigger_ids, reasons: {} });
  const choices = (...choices: string[]) => JSON.stringify({ choices, custom_action_suggestion: "Look up." });
  const cut = (content: string) => ({ content, outputLimited: true });
  const down = () => new ProviderTransportError("The PRIVATE_HOST_CANARY server refused the connection.", { providerType: "openai_compatible", operation: "text", endpoint: "PRIVATE_HOST_CANARY", timeoutMs: 1_000, timedOut: false } as never);
  type Reply = string | Error | { content: string; outputLimited: boolean };
  type Answers = Partial<Record<string, Reply | Reply[]>>;
  const frozen = (changes: object = {}) => {
    const snapshot = { version: 1 as const, source: "default_auxiliary" as const, providerProfileId: auxiliaryId, model: "auxiliary-model", authorityRevision: "a".repeat(64), endpointIdentity: "auxiliary-endpoint", route: null, ...changes };
    return { ...snapshot, snapshotHash: auxiliaryTextExecutionSnapshotHash(snapshot) };
  };
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
  afterEach(() => { warn.mockRestore(); });
  const logged = (event: string) => (warn.mock.calls as unknown as Array<[Record<string, unknown>]>).map(([entry]) => entry).filter((entry) => entry.event === event);

  /** One turn with a saved Auxiliary model. `calls` lists each request as `model operation`, in order. */
  function turn(options: { auxiliary?: Answers; story?: Answers; storyteller?: boolean; split?: boolean; events?: readonly object[]; triggers?: readonly object[]; stats?: readonly object[]; snapshot?: object | null;
    profile?: object; context?: object; load?: () => Promise<never> }) {
    const job = completeGenerationExecutionPayload(), calls: string[] = [], requests: Array<{ call: string; systemPrompt: string; input: string }> = [], costs: Array<[string, string, string]> = [];
    job.generation_base_identity = { ...job.generation_base_identity!, stateFingerprint: "a".repeat(64) };
    if (options.split) Object.assign(job.context_options, { turnFollowUps: "turn-follow-ups-v1" });
    if (options.storyteller) {
      job.resolved_input_mode = "scene";
      job.generation_policy = currentStoryOnlyGenerationPolicy();
      job.prompt_protocol_version = generationExecutionProtocolIdentity(snapshotProtocolIdentity(job.prompt_snapshot), job.generation_policy);
    }
    Object.assign(job.orchestration_inputs, { suppressEventTriggers: !(options.events || options.triggers), pendingEventTriggers: options.events ?? [], eventTriggers: options.triggers ?? [], useRpgStats: Boolean(options.stats), rpgStats: options.stats ?? [] });
    const snapshot = options.snapshot === undefined ? frozen() : options.snapshot;
    if (snapshot) job.orchestration_private = { auxiliaryTextExecution: snapshot } as never;
    let operation = "";
    const model = (name: "auxiliary" | "story", answers: Answers) => vi.fn(async (request: ProviderRequest) => {
      calls.push(`${name} ${operation}`); requests.push({ call: `${name} ${operation}`, systemPrompt: request.systemPrompt, input: String(request.input) });
      const saved = answers[operation], reply = Array.isArray(saved) ? saved.shift() : saved;
      if (reply === undefined) throw new Error(`No ${name} answer for ${operation}.`);
      if (reply instanceof Error) throw reply;
      return { responseId: `${name}-${calls.length}`, finishReason: "stop", outputLimited: false, modelInstanceId: "i", usage: {}, reportedCost: null, rawMetadata: {}, ...(typeof reply === "string" ? { content: reply } : reply) };
    });
    const base = { name: "Provider", providerType: "openai_compatible" as const, contextWindowTokens: 32_000, maxOutputTokens: 2_000, temperature: 0, requestTimeoutMs: 1_000, configuration: {} };
    const storyModel = { ...base, id: claim.providerProfileId, providerRole: "text" as const, model: "test-model", execute: model("story", { story_generation: story(), ...options.story }) };
    const auxiliaryModel = { ...base, id: auxiliaryId, providerRole: "auxiliary" as const, model: "auxiliary-model", authorityRevision: "a".repeat(64), endpointIdentity: "auxiliary-endpoint", execute: model("auxiliary", options.auxiliary ?? {}), ...options.profile };
    const active = { lease: true };
    const repository = {
      loadExecutionPayload: vi.fn(async () => job), renewLease: vi.fn(async () => active.lease), markGenerating: vi.fn(async () => true),
      saveOrchestration: vi.fn(async (_scope, value) => { if (active.lease) job.orchestration_private = JSON.parse(JSON.stringify(value)); return active.lease; }),
      pauseForReview: vi.fn(async (_scope, checkpoint) => { if (active.lease) job.orchestration_private = { ...job.orchestration_private, generationReview: checkpoint }; return active.lease; }),
      savePartialNarration: vi.fn(async () => true), saveStreamingSegments: vi.fn(async () => true), recordAttempt: vi.fn(async () => undefined),
      markRecoverable: vi.fn(async (_failure: object) => true), markValidating: vi.fn(async () => true), markCommitting: vi.fn(async () => true),
      commitAcceptedTurn: vi.fn(async () => ({ turnId: "00000000-0000-4000-8000-000000000006" })), markFailed: vi.fn(async (_failure: object) => true)
    };
    const loadAuxiliaryTextExecution = vi.fn(options.load ?? (async () => auxiliaryModel));
    const collaborators = {
      memory: { loadGenerationContext: vi.fn(async () => ({ authority: {}, candidates: [], baseIdentity: job.generation_base_identity, chronicleRetrieval: DEDICATED_CHUNKED_AUDIT, ...options.context })) },
      illustration: { loadStreamingIllustrationConfig: vi.fn(async () => null) }, loadTextExecution: vi.fn(async () => storyModel), loadAuxiliaryTextExecution,
      promptFromSnapshot: (_snapshot: unknown, key: keyof typeof PROMPT_TEMPLATE_CATALOG) => PROMPT_TEMPLATE_CATALOG[key].defaultContent,
      onProviderDispatch: (next: string) => { operation = next; },
      recordProfileCost: vi.fn(async (_pool, execution, attribution) => { costs.push([execution.id, attribution.operation, attribution.generationJobId]); }), attributeGenerationCostsToTurn: vi.fn(async () => undefined)
    } as unknown as GenerationExecutionCollaborators;
    let attempts = 0;
    const run = async (next = collaborators) => {
      attempts += 1; job.attempts = attempts;
      return createGenerationExecutor({ pool: {} as DatabasePool, repository: repository as unknown as GenerationExecutionRepository, collaborators: next })
        .execute({ workerId: `worker-${attempts}`, leaseSeconds: 30, claim: { ...claim, attempts } });
    };
    return { job, calls, requests, costs, repository, collaborators, storyModel, auxiliaryModel, loadAuxiliaryTextExecution, active, run,
      committed: () => repository.commitAcceptedTurn.mock.calls.length, outcome: () => job.orchestration_private.auxiliaryChoiceRepair, review: () => job.orchestration_private.generationReview as GenerationReviewCheckpoint | undefined };
  }
  it("asks only the story model during a Game turn", async () => {
    const story = { rpg_assessment: assessment(), event_trigger_before: triggers(), event_trigger_after: triggers(), event_coverage_validation: event };
    const t = turn({ stats: [stat], events: [bell], triggers: [trigger("before-1", "before"), trigger("after-1", "after")], story });
    await t.run();
    expect(t.calls).toEqual(["story rpg_assessment", "story event_trigger_before", "story story_generation", "story event_trigger_after", "story event_coverage_validation"]);
    expect(t.committed()).toBe(1); expect(t.loadAuxiliaryTextExecution).not.toHaveBeenCalled(); expect(t.outcome()).toBeUndefined();
  });

  describe("choice repair in Storyteller", () => {
    const four = ["Enter the tower.", "Call the keeper.", "Study the lock.", "Wait outside."], good = choices(...four);
    const broken = story("The door opens.", ["Wait.", " wait. ", "Listen.", "Look."]), first = "story story_generation", auxiliaryCall = "auxiliary story_choice_repair", storyCall = "story story_choice_repair";
    /** A turn whose choices were not valid, up to the player's Retry. */
    const offered = async (options: Parameters<typeof turn>[0]) => {
      const t = turn({ storyteller: true, triggers: [trigger("before-1", "before"), trigger("after-1", "after")], events: [bell], stats: [stat], ...options, story: { story_generation: broken, ...options.story } });
      await t.run();
      expect(t.calls).toEqual([first]); expect(t.review()).toMatchObject({ state: "pending", stage: "choices" });
      authorizeReviewRetry(t.job, t.review()!);
      return t;
    };
    const repair = async (options: Parameters<typeof turn>[0]) => { const t = await offered(options); await t.run(); return t; };
    const accepted = expect.objectContaining({ story: expect.objectContaining({ narration: "The door opens.", choices: four }) });

    it("needs no story model for four valid choices", async () => {
      const t = await repair({ auxiliary: { story_choice_repair: good } });
      expect(t.calls).toEqual([first, auxiliaryCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted);
      expect(t.job.orchestration_private.choiceRepair).toBeUndefined(); expect(t.job.orchestration_private.validatedMainDraft).toMatchObject({ story: { choices: four } });
      expect(t.outcome()).toEqual({ model: "auxiliary-model", result: "accepted" }); expect(warn).not.toHaveBeenCalled();
      // The cost belongs to the profile that did the work, and to the same turn.
      expect(t.costs).toEqual([[claim.providerProfileId, "story_generation", claim.jobId], [auxiliaryId, "story_choice_repair", claim.jobId]]);
    });
    it.each([
      ["a provider that is down", down(), "provider_failed"], ["an answer that was cut", cut(good), "invalid_output"], ["text that is no JSON", "no", "invalid_output"],
      ["three choices", choices("A.", "B.", "C."), "invalid_output"], ["two equal choices", choices("Wait.", "wait.", "Listen.", "Look."), "invalid_output"]
    ])("asks the story model once after %s", async (_name, answer, reason) => {
      const t = await repair({ auxiliary: { story_choice_repair: answer }, story: { story_choice_repair: good } });
      expect(t.calls.slice(1)).toEqual([auxiliaryCall, storyCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted);
      expect(t.job.orchestration_private.choiceRepair).toMatchObject({ status: "validated" }); expect(t.outcome()).toEqual({ model: "auxiliary-model", result: reason });
      expect(logged("auxiliary_model_fallback")).toEqual([expect.objectContaining({ task: "choice_repair", source: "default_auxiliary", providerProfileId: auxiliaryId, reason })]);
      expect(JSON.stringify(logged("auxiliary_model_fallback"))).not.toContain("CANARY");
      const [asked, again] = t.requests.slice(1); expect({ ...again, call: "" }).toEqual({ ...asked, call: "" });
    });
    it("offers the retry again when neither model gives usable choices", async () => {
      const t = await repair({ auxiliary: { story_choice_repair: "no" }, story: { story_choice_repair: "no" } });
      expect(t.calls.slice(1)).toEqual([auxiliaryCall, storyCall]); expect(t.committed()).toBe(0); expect(t.review()).toMatchObject({ state: "pending", stage: "choices" });
    });
    it("sends the story model the same requests as a turn without an Auxiliary model", async () => {
      const without = await repair({ snapshot: null, story: { story_choice_repair: good } }), large = await repair({ profile: { contextWindowTokens: 700, maxOutputTokens: 600 }, story: { story_choice_repair: good } });
      expect(large.calls.slice(1)).toEqual([storyCall]); expect(large.outcome()).toMatchObject({ result: "too_large" });
      expect(without.storyModel.execute.mock.calls).toEqual(large.storyModel.execute.mock.calls); expect(without.committed()).toBe(1);
      expect(without.loadAuxiliaryTextExecution).not.toHaveBeenCalled(); expect(without.job.orchestration_private).not.toHaveProperty("auxiliaryChoiceRepair");
    });
    it.each([
      ["got a new key", { profile: { authorityRevision: "b".repeat(64) } }, "profile_changed"], ["got a new address", { profile: { endpointIdentity: "another-endpoint" } }, "profile_changed"],
      ["got another role", { profile: { providerRole: "text" } }, "profile_changed"], ["was deleted", { load: async () => { throw new Error("gone"); } }, "profile_not_loaded"]
    ])("does not use a profile that %s after the turn was queued", async (_name, options, reason) => {
      const t = await repair({ ...options, story: { story_choice_repair: good } });
      expect(t.calls.slice(1)).toEqual([storyCall]); expect(t.committed()).toBe(1); expect(t.outcome()).toEqual({ model: "auxiliary-model", result: "unavailable" });
      expect(logged("auxiliary_model_unavailable")).toEqual([expect.objectContaining({ task: "choice_repair", providerProfileId: auxiliaryId, reason })]);
    });
    it("finishes with the story model when the saved data is from a newer version", async () => {
      const t = await repair({ snapshot: { ...frozen(), version: 2 }, story: { story_choice_repair: good } });
      expect(t.calls.slice(1)).toEqual([storyCall]); expect(t.committed()).toBe(1); expect(t.loadAuxiliaryTextExecution).not.toHaveBeenCalled();
      expect(logged("auxiliary_model_unavailable")).toEqual([expect.objectContaining({ reason: "snapshot_not_readable" })]);
    });
    it("does not pay the story model for a turn that it lost during the repair, and asks the same model after a restart", async () => {
      const t = await offered({ auxiliary: { story_choice_repair: ["no", good] } }), ask = t.auxiliaryModel.execute.getMockImplementation()!;
      t.auxiliaryModel.execute.mockImplementationOnce(async (request) => { t.active.lease = false; return ask(request); });
      await t.run().catch(() => undefined);
      expect(t.calls.slice(1)).toEqual([auxiliaryCall]); expect(t.committed()).toBe(0);
      t.active.lease = true; await t.run();
      expect(t.calls.slice(1)).toEqual([auxiliaryCall, auxiliaryCall]); expect(t.committed()).toBe(1);
      expect(t.loadAuxiliaryTextExecution.mock.calls).toEqual(Array(2).fill([claim.ownerUserId, auxiliaryId, "auxiliary-model"]));
    });
    it("asks no model when the turn is no longer ours", async () => {
      const t = await offered({ auxiliary: { story_choice_repair: good } });
      t.active.lease = false; await t.run().catch(() => undefined);
      expect(t.calls).toEqual([first]);
    });
  });

  describe("a split turn in Storyteller", () => {
    const { choices: _choices, custom_action_suggestion: _suggestion, image_prompt: _image, ...notes } = JSON.parse(story("You open the door."));
    const four = ["Enter the tower.", "Call the keeper.", "Study the lock.", "Wait outside."], picture = "A person opens a heavy door at dusk.", alone = JSON.stringify(notes);
    const answer = (changes: object = {}) => JSON.stringify({ choices: four, custom_action_suggestion: "Look up.", image_prompt: picture, ...changes });
    const first = "story story_generation", auxiliaryCall = "auxiliary story_choice_repair", storyCall = "story story_choice_repair";
    const split = (options: Parameters<typeof turn>[0]) => turn({ storyteller: true, split: true, ...options, story: { story_generation: alone, ...options.story } });
    const accepted = (image_prompt = picture) => expect.objectContaining({ story: expect.objectContaining({ narration: "You open the door.", choices: four, custom_action_suggestion: "Look up.", image_prompt, continuity_summary: "The door is open." }) });
    const followUps = (t: ReturnType<typeof turn>) => t.job.orchestration_private.turnFollowUps, saved = (t: ReturnType<typeof turn>) => JSON.parse(t.job.orchestration_private.primaryResult!.response.content);
    const authority = { rules: ["Magic is rare."], worldCanon: {}, selectedCharacterId: null, currentContinuity: {}, characterAuthority: { source: "campaign_profile", name: "Mara", characterText: "", profile: null }, latestTurn: { action: "Wait.", narration: "Rain falls on the pier." } };

    it("asks the story model for the story, and the Auxiliary model for its choices and picture prompt", async () => {
      const t = split({ context: { authority }, auxiliary: { story_choice_repair: answer() } });
      await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted()); expect(warn).not.toHaveBeenCalled();
      expect(t.requests[1]!.systemPrompt).toBe(TURN_FOLLOW_UPS_SYSTEM);
      expect(JSON.parse(t.requests[1]!.input)).toEqual({ world_rules: ["Magic is rare."], point_of_view_character: "Mara", continuity_summary: "The door is open.", open_threads: [], people: [], previous_scene: "Rain falls on the pier.", new_narration: "You open the door." });
      expect(followUps(t)).toEqual({ auxiliary: { model: "auxiliary-model", result: "accepted" }, status: "written", storyOutput: alone }); expect(t.outcome()).toBeUndefined();
      // The attempt keeps what the provider wrote. The player can read the story before the second request.
      expect(t.repository.recordAttempt).toHaveBeenCalledWith(expect.objectContaining({ rawOutput: alone, validationErrors: [] }));
      expect(t.repository.savePartialNarration.mock.invocationCallOrder.at(-1)).toBeLessThan(t.auxiliaryModel.execute.mock.invocationCallOrder[0]!);
      expect(t.costs).toEqual([[claim.providerProfileId, "story_generation", claim.jobId], [auxiliaryId, "story_choice_repair", claim.jobId]]);
    });
    it("starts the story request like that of a normal turn, byte for byte", async () => {
      const t = split({ context: { authority }, auxiliary: { story_choice_repair: answer() } }), normal = turn({ storyteller: true, context: { authority } }), without = turn({ storyteller: true, context: { authority }, snapshot: null });
      for (const each of [t, normal, without]) await each.run();
      expect(normal.calls).toEqual([first]); expect(without.requests).toEqual(normal.requests); expect(without.job.orchestration_private.primaryResult).toEqual(normal.job.orchestration_private.primaryResult);
      const [asked, usual] = [t.requests[0]!, normal.requests[0]!];
      // Recorded before the split existed.
      expect(sha256(JSON.stringify([usual.systemPrompt, usual.input]))).toBe("5a98aa1d5caa787dfcca3788747cb7388f5831cf3d8593119221c00c9a832399");
      expect(asked.systemPrompt).toBe(usual.systemPrompt); expect(asked.input.startsWith(usual.input.slice(0, -1))).toBe(true);
      expect(JSON.parse(asked.input)).toEqual({ ...JSON.parse(usual.input), output_contract: STORY_WITHOUT_FOLLOW_UPS });
    });
    it.each([
      ["a provider that is down", { auxiliary: { story_choice_repair: down() } }, "provider_failed"], ["an answer that was cut", { auxiliary: { story_choice_repair: cut(answer()) } }, "invalid_output"], ["text that is no JSON", { auxiliary: { story_choice_repair: "no" } }, "invalid_output"],
      ["three choices and no picture prompt", { auxiliary: { story_choice_repair: choices("A.", "B.", "C.") } }, "invalid_output"], ["a request that is too large", { profile: { contextWindowTokens: 700, maxOutputTokens: 600 } }, "too_large"]
    ])("asks the story model once after %s", async (_name, options, reason) => {
      const t = split({ ...options, story: { story_choice_repair: answer() } });
      await t.run();
      expect(t.calls).toEqual([first, ...reason === "too_large" ? [] : [auxiliaryCall], storyCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted());
      expect(followUps(t)).toEqual({ auxiliary: { model: "auxiliary-model", result: reason }, status: "written", storyOutput: alone }); expect(t.job.orchestration_private.choiceRepair).toBeUndefined();
      expect(logged("auxiliary_model_fallback")).toEqual([expect.objectContaining({ task: "turn_follow_ups", source: "default_auxiliary", providerProfileId: auxiliaryId, reason })]); expect(JSON.stringify(warn.mock.calls)).not.toMatch(/CANARY|You open/u);
      if (reason !== "too_large") expect({ ...t.requests[2]!, call: "" }).toEqual({ ...t.requests[1]!, call: "" });
    });
    it.each([
      ["was deleted", { load: async () => { throw new Error("gone"); } }, { model: "auxiliary-model", result: "unavailable" }], ["got a new key", { profile: { authorityRevision: "b".repeat(64) } }, { model: "auxiliary-model", result: "unavailable" }],
      ["was saved by a newer version", { snapshot: { ...frozen(), version: 2 } }, null]
    ])("asks the story model when the profile %s", async (_name, options, auxiliary) => {
      const t = split({ ...options, story: { story_choice_repair: answer() } });
      await t.run();
      expect(t.calls).toEqual([first, storyCall]); expect(t.committed()).toBe(1); expect(followUps(t)).toEqual({ auxiliary, status: "written", storyOutput: alone }); expect(logged("auxiliary_model_unavailable")).toEqual([expect.objectContaining({ task: "turn_follow_ups" })]);
    });
    it.each([
      ["the picture prompt of the first answer with the choices of the second", answer({ choices: ["Wait."] }), answer({ image_prompt: "" }), picture], ["the choices of the first answer with the picture prompt of the second", answer({ image_prompt: "Roll a d20." }), answer({ choices: [] }), picture],
      ["the first answer where both are usable", answer({ choices: [] }), answer({ image_prompt: "Another picture." }), picture], ["choices without a picture prompt when the story model fails", answer({ image_prompt: "" }), down(), ""]
    ])("uses %s", async (_name, auxiliary, own, image) => {
      const t = split({ auxiliary: { story_choice_repair: auxiliary }, story: { story_choice_repair: own } });
      await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall, storyCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted(image)); expect(followUps(t)).toMatchObject({ status: "written" });
    });
    it("keeps the story and its picture prompt when both models fail, and lets the story model repair the choices", async () => {
      const t = split({ auxiliary: { story_choice_repair: answer({ choices: ["Wait."] }) }, story: { story_choice_repair: ["no", choices(...four)] } });
      await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall, storyCall]); expect(t.committed()).toBe(0); expect(t.review()).toMatchObject({ state: "pending", stage: "choices" });
      expect(followUps(t)).toEqual({ auxiliary: { model: "auxiliary-model", result: "invalid_output" }, status: "failed", storyOutput: alone }); expect(saved(t)).toEqual({ ...notes, image_prompt: picture });
      authorizeReviewRetry(t.job, t.review()!); await t.run();
      expect(t.calls.slice(3)).toEqual([storyCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted());
      expect(JSON.parse(t.requests[3]!.input)).not.toHaveProperty("new_narration"); expect(t.outcome()).toBeUndefined();
    });
    it("needs no second request when the story model wrote the whole turn", async () => {
      const t = split({ story: { story_generation: JSON.stringify({ ...notes, ...JSON.parse(answer()) }) } });
      await t.run();
      expect(t.calls).toEqual([first]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted()); expect(followUps(t)).toBeUndefined();
    });
    it.each([["is no JSON", "no"], ["names a rule of the game", JSON.stringify({ ...notes, narration: "Roll a d20." })], ["has notes in a wrong form", JSON.stringify({ ...notes, open_threads: 7 })]])("asks for no choices when the story %s, and writes both again after Retry", async (_name, bad) => {
      const t = split({ auxiliary: { story_choice_repair: ["no", answer()] }, story: { story_generation: [bad, alone, alone], story_choice_repair: "no" } });
      await t.run();
      expect(t.calls).toEqual([first]); expect(t.review()).toMatchObject({ state: "pending", stage: "structure" });
      authorizeReviewRetry(t.job, t.review()!); await t.run();
      expect(t.calls).toEqual([first, first, auxiliaryCall, storyCall]); expect(followUps(t)).toMatchObject({ status: "failed" });
    });
    it("goes on with the choices after a worker stops, and never pays the story model twice for the same work", async () => {
      const t = split({ auxiliary: { story_choice_repair: ["no", "no"] }, story: { story_choice_repair: answer() } }), ask = t.auxiliaryModel.execute.getMockImplementation()!, own = t.storyModel.execute.getMockImplementation()!;
      const dies = (reply: typeof ask) => async (request: ProviderRequest) => { t.active.lease = false; return reply(request); };
      t.auxiliaryModel.execute.mockImplementationOnce(dies(ask));
      await t.run().catch(() => undefined);
      expect(t.calls).toEqual([first, auxiliaryCall]); expect(followUps(t)).toBeUndefined(); expect(saved(t)).toEqual(notes);
      // The next worker asks the Auxiliary model again, and stops while the story model answers.
      t.active.lease = true; t.storyModel.execute.mockImplementationOnce(dies(own));
      await t.run().catch(() => undefined);
      expect(t.calls.slice(2)).toEqual([auxiliaryCall, storyCall]); expect(followUps(t)).toMatchObject({ status: "asking_story_model" });
      t.active.lease = true; await t.run();
      expect(t.calls).toHaveLength(4); expect(t.committed()).toBe(0); expect(t.review()).toMatchObject({ state: "pending", stage: "choices" }); expect(followUps(t)).toMatchObject({ status: "failed" });
    });
    it("keeps the usable part of the first answer through a restart", async () => {
      const t = split({ auxiliary: { story_choice_repair: answer({ image_prompt: "" }) }, story: { story_choice_repair: answer() } }), own = t.storyModel.execute.getMockImplementation()!;
      t.storyModel.execute.mockImplementation(async (request) => { if (t.calls.includes(auxiliaryCall)) t.active.lease = false; return own(request); });
      await t.run().catch(() => undefined);
      t.active.lease = true; await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall, storyCall]); expect(t.committed()).toBe(1); expect(t.repository.commitAcceptedTurn).toHaveBeenCalledWith(accepted(""));
    });
    it("asks nobody again when a worker stops after the choices were saved", async () => {
      const t = split({ auxiliary: { story_choice_repair: answer() } });
      t.repository.recordAttempt.mockImplementationOnce(async () => { t.active.lease = false; throw new Error("The worker stopped."); });
      await t.run().catch(() => undefined);
      expect(t.committed()).toBe(0); expect(saved(t)).toEqual({ ...notes, ...JSON.parse(answer()) });
      t.active.lease = true; await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall]); expect(t.committed()).toBe(1);
      // The attempt is evidence of what the story model wrote, so it never holds the text of the Auxiliary model.
      expect(t.repository.recordAttempt.mock.calls).toMatchObject([[{ rawOutput: alone }], [{ rawOutput: alone }]]);
    });
    it("pays nobody after the turn was cancelled", async () => {
      const t = split({ auxiliary: { story_choice_repair: answer() } });
      t.repository.savePartialNarration.mockImplementation(async () => { t.active.lease = false; return true; });
      await t.run().catch(() => undefined);
      expect(t.calls).toEqual([first]); expect(t.committed()).toBe(0);
    });
    it("asks for the choices of a story whose connection broke after its last character, and does not accept it by itself", async () => {
      const t = split({ auxiliary: { story_choice_repair: answer() } });
      Object.assign(t.storyModel.configuration, { streaming: true });
      t.storyModel.execute.mockImplementationOnce(async (request) => { t.calls.push(first); await request.onChunk?.(alone, alone); throw down(); });
      await t.run();
      expect(t.calls).toEqual([first, auxiliaryCall]); expect(t.committed()).toBe(0); expect(saved(t)).toMatchObject({ narration: "You open the door.", choices: four, image_prompt: picture });
    });
    it("does nothing without the saved decision of the queue", async () => {
      const t = turn({ storyteller: true, story: { story_generation: alone } });
      await t.run();
      expect(t.calls).toEqual([first]); expect(t.review()).toMatchObject({ state: "pending", stage: "choices" });
    });
  });

  it("checks the events after the story against the short context and the new narration", async () => {
    const fact = (index: number) => `Record ${index}: the harbor guild stores numbered crates of glass near the old light.`;
    const context = {
      authority: { rules: ["Magic is rare."], worldCanon: { premise: "A harbor town." }, selectedCharacterId: null, currentContinuity: { summary: "The keeper is missing." }, latestTurn: { turnNumber: 2, narration: "Rain falls on the pier." } },
      candidates: Array.from({ length: 60 }, (_, index) => ({ id: `memory-${index}`, kind: "event", ordinal: index, sourceTurnNumber: 1, content: `${fact(index)} ${"The clerk writes down every name and every hour. ".repeat(8)}`, estimatedTokens: 120, pinned: false, relevance: 1 - index / 100 }))
    };
    const needs = { context, triggers: [trigger("before-1", "before"), trigger("after-1", "after")] }, none = { event_trigger_before: triggers(), event_trigger_after: triggers() };
    const t = turn({ ...needs, snapshot: null, story: none });
    await t.run(); expect(t.committed()).toBe(1);
    const find = (operation: string) => t.requests.find(({ call }) => call.endsWith(operation))!, [before, main, after] = [find("event_trigger_before"), find("story_generation"), find("event_trigger_after")];
    const input = JSON.parse(after.input);
    expect(input.generated_narration).toBe("A bell rings as the door opens.");
    expect(input.authoritative_fiction_context).toEqual(JSON.parse(before.input).authoritative_fiction_context);
    expect(input.authoritative_fiction_context).toEqual({ authoritativeRules: context.authority.rules, worldCanon: context.authority.worldCanon, selectedCharacterId: null, currentContinuity: context.authority.currentContinuity, currentScene: context.authority.latestTurn, chronicle: [] });
    expect(main.input).toContain(fact(0)); expect(after.input).not.toContain("Record 0");
    // The state of a long campaign can be larger than what planning leaves of it. A finished story does not fail for that.
    const large = turn({ ...needs, snapshot: null, story: { ...none, event_trigger_after: [new ContextBudgetError("context_budget_exceeded", 2, 1), triggers("after-1")] } });
    await large.run();
    const [short, planned] = large.requests.filter(({ call }) => call === "story event_trigger_after").map(({ input }) => input);
    expect(short).not.toContain("Record 0"); expect(planned).toContain(fact(0)); expect(large.job.orchestration_private.afterEvents).toMatchObject([{ sourceTriggerId: "after-1" }]);
  });
});
