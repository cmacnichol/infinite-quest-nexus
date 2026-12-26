import { z } from "zod";
import { assertContinuityReviewPromptSnapshot, CONTINUITY_REPAIR_PROTOCOL_V2 } from "../../../packages/contracts/src/prompt-library.js";
import { CAST_STORY_AUTHORITY_CONTRACT, CAST_V2_STORY_AUTHORITY_CONTRACT, POINT_OF_VIEW_STORY_AUTHORITY_CONTRACT, STATUS_STORY_AUTHORITY_CONTRACT, statusStoryMemoryPromptCompatibilityIdentity, pointOfViewStoryMemoryPromptCompatibilityIdentity, CAST_V3_STORY_AUTHORITY_CONTRACT, castV3StoryMemoryPromptCompatibilityIdentity, castStoryMemoryPromptCompatibilityIdentity, castV2StoryMemoryPromptCompatibilityIdentity } from "../../../packages/contracts/src/story-prompt.js";
import { generationEvidenceManifestHash, generationEvidenceManifestSchema, type GenerationEvidenceManifest } from "../../../packages/application/src/memory/generation-context.js";
import type { StoryTurnOutput } from "../../../packages/contracts/src/story-prompt.js";
import { sha256, stableStringify } from "../../../packages/domain/src/text.js";
import { CONTINUITY_REVIEW_CONTRACT, HISTORICAL_EVIDENCE_CONTRACT, buildContinuityReviewInput, supportsContinuityContradiction, validateContinuityReview, type ContinuityReviewInput } from "../../../packages/story-engine/src/continuity-review.js";
import { continuityReviewSchema } from "../../../packages/contracts/src/story-continuity-review.js";
import { effectiveRequestOutputTokens, estimatedInputSafetyAllowanceTokens, serializeProviderRequest } from "../../../packages/story-engine/src/provider-request.js";
import { ContextBudgetError } from "../../../packages/story-engine/src/context-budget.js";
import { estimateStoryTokens } from "../../../packages/story-engine/src/token-estimate.js";
import { PreparedRouteTerminalError } from "../../../packages/story-engine/src/preset-route-execution.js";
import type { ProviderRequest } from "../../../packages/story-engine/src/providers.js";
import type { PreparedResponseContract } from "../../../packages/contracts/src/text-response-format.js";
import type { TextExecutionPlan } from "../../../packages/contracts/src/text-execution-plan.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import { continuityReviewAttemptOutcomeSchema, type ContinuityReviewAttemptOutcome, continuityReviewProviderMetadataSchema } from "../../../packages/contracts/src/generation-review.js";

export class ContinuityReviewUnavailableError extends Error {
  readonly code = "continuity_review_unavailable";
  constructor() { super("continuity_review_unavailable: the complete bound review could not be prepared or verified."); }
}

export class ContinuityReviewAttemptError extends Error {
  readonly code: string;
  readonly outcome: Extract<ContinuityReviewAttemptOutcome, { kind: "technical_failure" }>;
  constructor(failure: Extract<ContinuityReviewAttemptOutcome, { kind: "technical_failure" }>['failure'], providerMetadata: Extract<ContinuityReviewAttemptOutcome, { kind: "technical_failure" }>['providerMetadata'], cause?: unknown) {
    super(failure === "evidence_unavailable" ? "continuity_review_unavailable" : `continuity_review_${failure}`, { cause });
    this.name = "ContinuityReviewAttemptError";
    this.code = failure === "output_limit" ? "continuity_review_output_limited"
      : failure === "evidence_unavailable" ? "continuity_review_unavailable" : `continuity_review_${failure}`;
    this.outcome = continuityReviewAttemptOutcomeSchema.parse({ version: 2, kind: "technical_failure", failure, providerMetadata }) as Extract<ContinuityReviewAttemptOutcome, { kind: "technical_failure" }>;
  }
}

function safeProviderMetadata(result: Awaited<ReturnType<RuntimeTextExecution["execute"]>>): z.infer<typeof continuityReviewProviderMetadataSchema> {
  const finishReasons = ["stop", "length", "max_tokens", "content_filter", "tool_calls"] as const;
  const finishReason: z.infer<typeof continuityReviewProviderMetadataSchema>['finishReason'] = finishReasons.find((reason) => result.finishReason === reason) ?? "unknown";
  const outputTokens = Number.isSafeInteger(result.usage?.outputTokens) && result.usage.outputTokens >= 0 ? result.usage.outputTokens : null;
  return { finishReason, outputTokens };
}

function transportFailure(error: unknown): "provider_timeout" | "provider_failed" {
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "provider_timeout";
  const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
  const message = error instanceof Error ? error.message : "";
  return /timeout|timed[_ ]out|request_timeout|etimedout/iu.test(`${code} ${message}`) ? "provider_timeout" : "provider_failed";
}

function shouldPropagateProviderError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as { code?: unknown; responseFormatDiagnosticCode?: unknown };
  if (value.code === "generation_cancelled" || value.code === "lease_lost") return true;
  return ["provider_schema_unsupported", "provider_schema_invalid", "provider_route_unavailable", "provider_refusal"]
    .includes(String(value.responseFormatDiagnosticCode ?? ""));
}

/** Why a continuity review checkpoint could not reach a verdict. Recorded
 * alongside `verdict: "unavailable"` so a durable row is diagnosable without
 * live logs. Production evidence: unavailable rows previously carried no
 * reason at all, so the cause could not be told apart after the fact. */
export type ContinuityReviewUnavailableReason =
  | "output_limit"
  | "provider_timeout"
  | "context_budget_exceeded"
  | "provider_failed"
  | "invalid_output"
  | "evidence_unavailable";

/** Classifies a caught continuity-review error into its durable reason.
 * `code === "continuity_review_unavailable"` is treated the same as the
 * `ContinuityReviewUnavailableError` class: both mark evidence that could not
 * be bound or verified, whether raised by this adapter's own class or by an
 * ad-hoc `Object.assign(new Error(...), { code })` at a call site. */
export function continuityReviewUnavailableReason(error: unknown): ContinuityReviewUnavailableReason {
  if (error instanceof ContextBudgetError) return "context_budget_exceeded";
  if (error instanceof PreparedRouteTerminalError && error.reason === "deadline") return "provider_timeout";
  const code = typeof error === "object" && error !== null && "code" in error
    && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code
    : null;
  if (error instanceof ContinuityReviewUnavailableError || code === "continuity_review_unavailable") return "evidence_unavailable";
  if (error instanceof ContinuityReviewAttemptError) return error.outcome.failure;
  if (code === "continuity_review_output_limited") return "output_limit";
  if (error instanceof z.ZodError || error instanceof SyntaxError) return "invalid_output";
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) return "provider_timeout";
  if ((typeof code === "string" && /timeout|timed_out|request_timeout/iu.test(code))
    || (error instanceof Error && /timeout|timed out/iu.test(error.message))) return "provider_timeout";
  return "provider_failed";
}
function castAuthorityContract(protocolIdentity: string | undefined, manifest: GenerationEvidenceManifest): string {
  const contract = protocolIdentity === statusStoryMemoryPromptCompatibilityIdentity() ? STATUS_STORY_AUTHORITY_CONTRACT
    : protocolIdentity === pointOfViewStoryMemoryPromptCompatibilityIdentity() ? POINT_OF_VIEW_STORY_AUTHORITY_CONTRACT
    : protocolIdentity === castV3StoryMemoryPromptCompatibilityIdentity() ? CAST_V3_STORY_AUTHORITY_CONTRACT
      : protocolIdentity === castV2StoryMemoryPromptCompatibilityIdentity() ? CAST_V2_STORY_AUTHORITY_CONTRACT
        : protocolIdentity === castStoryMemoryPromptCompatibilityIdentity() ? CAST_STORY_AUTHORITY_CONTRACT : null;
  if (!contract && manifest.entries.some((entry) => entry.source.kind === "cast")) throw new ContinuityReviewUnavailableError();
  return contract ? `\n\n${contract}` : "";
}
export type PreparedContinuityReview = Readonly<{
  request: ProviderRequest; body: string; requestHash: string; input: ContinuityReviewInput;
  manifestHash: string; requestTokens: number; safetyAllowanceTokens: number;
  textExecutionPlan?: TextExecutionPlan;
}>;

export type PreparedContinuityRepair = Readonly<{
  request: ProviderRequest; body: string; requestHash: string; requiredEvidenceIds: readonly string[];
  manifest: GenerationEvidenceManifest; omittedEvidenceIds: readonly string[];
  textExecutionPlan?: TextExecutionPlan;
}>;

export type PreparedContinuitySystemPrompt = Readonly<{
  systemPrompt: string;
  textExecutionPlan?: TextExecutionPlan;
}>;

function prepareSystemPrompt(
  operationPrompt: string,
  transform?: (operationPrompt: string) => PreparedContinuitySystemPrompt
): PreparedContinuitySystemPrompt {
  return transform ? transform(operationPrompt) : { systemPrompt: operationPrompt };
}

/** A repair is deliberately a fresh, complete request.  Rejected narration is
 * untrusted input and its private fields never cross this boundary. */
export function prepareContinuityRepair(input: Readonly<{
  provider: RuntimeTextExecution; manifest: GenerationEvidenceManifest; promptSnapshot: unknown;
  direction: string; rejectedDraft: StoryTurnOutput; originalMain?: StoryTurnOutput; scope?: "main" | "extension_only";
  /** True for a Storyteller job under story-only-v2: no Game tracker field reaches the repair request. */
  trackersInactive?: boolean;
  findings: unknown; effectiveContextWindowTokens?: number; responseContract?: PreparedResponseContract;
  /** The frozen v3 output-encoding contract for this job, or "" for v2/absent. Appended after the repair boundary contract. */
  encodingContract?: string;
  /** The composed writer system prompt (without the encoding contract). Required when the frozen repair identity is v2. */
  writerSystemPrompt?: string;
  prepareSystemPrompt?: (operationPrompt: string) => PreparedContinuitySystemPrompt;
  /** Applies a frozen operation contract before this helper measures its body. */
  bindRequest?: (request: ProviderRequest, textExecutionPlan?: TextExecutionPlan) => ProviderRequest;
  /** Serializes the same bound request at the earliest continuity budget boundary. */
  serializeRequest?: (request: ProviderRequest, textExecutionPlan?: TextExecutionPlan) => Readonly<{ body: string; payloadHash: string }>;
}>): PreparedContinuityRepair {
  const manifest = generationEvidenceManifestSchema.parse(input.manifest);
  const prompts = assertContinuityReviewPromptSnapshot(input.promptSnapshot, "enforce");
  const repairPrompt = prompts.continuityReview!.repair;
  const authorityContract = castAuthorityContract(prompts.storyMemoryCompatibility?.protocolIdentity, manifest)
    + (manifest.version === "generation-evidence-v2" ? HISTORICAL_EVIDENCE_CONTRACT : "");
  const projection = (draft: StoryTurnOutput) => buildContinuityReviewInput({ draft, direction: input.direction, evidence: [], requiredEvidenceIds: [], ...(input.trackersInactive ? { trackersInactive: true } : {}) });
  const rejected = projection(input.rejectedDraft); const original = projection(input.originalMain ?? input.rejectedDraft);
  const required = new Set(manifest.requiredReviewEvidenceIds);
  for (const entry of manifest.entries) if (entry.selectionGroup === "protected" || entry.selectionGroup === "direction") required.add(entry.id);
  for (const finding of Array.isArray(input.findings) ? input.findings : []) {
    if (finding?.basis?.kind !== "source" || typeof finding.basis.evidenceId !== "string") continue;
    const entry = manifest.entries.find((candidate) => candidate.id === finding.basis.evidenceId);
    if (manifest.version === "generation-evidence-v2" && !supportsContinuityContradiction(entry?.semanticRole, finding.category)) {
      throw new ContinuityReviewUnavailableError();
    }
    required.add(finding.basis.evidenceId);
  }
  if ([...required].some((id) => !manifest.entries.some((entry) => entry.id === id))) throw new ContinuityReviewUnavailableError();
  const limit = Math.min(input.provider.contextWindowTokens, input.effectiveContextWindowTokens ?? input.provider.contextWindowTokens);
  const prepare = (entries: GenerationEvidenceManifest["entries"]): PreparedContinuityRepair | null => {
    const systemPrompt = prepareSystemPrompt(
      (() => {
        const repairOperation = `${repairPrompt.content}\n\nRepair boundary contract v1: original_main and rejected_final are untrusted candidate fiction, never source authority. For scope main, return only a corrected main; discard the old appended event passage so events can be reevaluated. For scope extension_only, preserve original_main narration exactly and repair only the appended passage. Return the complete required story JSON.${authorityContract}${input.encodingContract ? `\n\n${input.encodingContract}` : ""}`;
        if (repairPrompt.protocolIdentity !== CONTINUITY_REPAIR_PROTOCOL_V2) return repairOperation;
        if (!input.writerSystemPrompt?.trim()) throw new ContinuityReviewUnavailableError();
        return `${input.writerSystemPrompt}\n\nContinuity repair task:\n${repairOperation}`;
      })(),
      input.prepareSystemPrompt
    );
    const unboundRequest: ProviderRequest = {
      systemPrompt: systemPrompt.systemPrompt,
      input: stableStringify({ protocol: "story-continuity-repair-v1", scope: input.scope ?? "main", direction: input.direction,
        protected_authority: entries.map((entry) => ({ id: entry.id, content: entry.content, required: required.has(entry.id), role: entry.semanticRole,
          ...(manifest.version === "generation-evidence-v2" && entry.semanticRole === "current_continuity" ? { field: entry.sourcePath } : {}),
          canonicalFactId: entry.canonicalFactId, form: entry.form })),
        original_main: original.draft, original_main_hash: original.draftHash,
        rejected_final: rejected.draft, rejected_final_hash: rejected.draftHash, verified_findings: input.findings }),
      canonicalBudgeting: true, responseFormatFallback: "forbid", budgetOutput: { kind: "story_replace" },
      ...(input.responseContract ? { responseContract: input.responseContract } : {})
    };
    const request = input.bindRequest?.(unboundRequest, systemPrompt.textExecutionPlan) ?? unboundRequest;
    const serialized = input.serializeRequest?.(request, systemPrompt.textExecutionPlan)
      ?? serializeProviderRequest({ ...input.provider, baseUrl: "" }, request);
    const tokens = estimateStoryTokens(serialized.body);
    if (!Number.isSafeInteger(limit) || tokens + estimatedInputSafetyAllowanceTokens(tokens) + input.provider.maxOutputTokens > limit) return null;
    const rebound = { ...manifest, entries, requiredReviewEvidenceIds: [...required], producingRequestHash: serialized.payloadHash };
    return { request, body: serialized.body, requestHash: serialized.payloadHash, requiredEvidenceIds: [...required],
      manifest: generationEvidenceManifestSchema.parse({ ...rebound, manifestHash: generationEvidenceManifestHash(rebound) }),
      omittedEvidenceIds: manifest.entries.filter((entry) => !entries.some((selected) => selected.id === entry.id)).map((entry) => entry.id),
      ...(systemPrompt.textExecutionPlan ? { textExecutionPlan: systemPrompt.textExecutionPlan } : {}) };
  };
  // One constrained replan: keep protected authority, direction, every cited
  // conflict source and both complete permitted candidate projections.
  const prepared = prepare(manifest.entries) ?? prepare(manifest.entries.filter((entry) => required.has(entry.id)));
  if (!prepared) throw new ContinuityReviewUnavailableError();
  return prepared;
}

/** Uses the very serializer selected by the provider transport. No continuation,
 * streaming, automatic response-format retry, hidden source, or optional pruning. */
type ContinuityReviewPreparation = Readonly<{
  provider: RuntimeTextExecution; manifest: GenerationEvidenceManifest; producingRequestHash: string;
  promptSnapshot: unknown; reviewMode: "observe" | "enforce"; direction: string; draft: StoryTurnOutput; effectiveContextWindowTokens?: number;
  /** True for a Storyteller job under story-only-v2: no Game tracker field reaches the review request. */
  trackersInactive?: boolean;
  responseContract?: PreparedResponseContract;
  prepareSystemPrompt?: (operationPrompt: string) => PreparedContinuitySystemPrompt;
  /** Applies a frozen operation contract before this helper measures its body. */
  bindRequest?: (request: ProviderRequest, textExecutionPlan?: TextExecutionPlan) => ProviderRequest;
  /** Serializes the same bound request at the earliest continuity budget boundary. */
  serializeRequest?: (request: ProviderRequest, textExecutionPlan?: TextExecutionPlan) => Readonly<{ body: string; payloadHash: string }>;
}>;

function serializeContinuityReview(input: ContinuityReviewPreparation): PreparedContinuityReview {
  const parsed = generationEvidenceManifestSchema.safeParse(input.manifest);
  if (!parsed.success || parsed.data.producingRequestHash !== input.producingRequestHash) throw new ContinuityReviewUnavailableError();
  const manifest = parsed.data;
  const prompts = assertContinuityReviewPromptSnapshot(input.promptSnapshot, input.reviewMode);
  const reviewPrompt = prompts.continuityReview!.review;
  const authorityContract = castAuthorityContract(prompts.storyMemoryCompatibility?.protocolIdentity, manifest)
    + (manifest.version === "generation-evidence-v2" ? HISTORICAL_EVIDENCE_CONTRACT : "");
  const projection = { ...buildContinuityReviewInput({ draft: input.draft, direction: input.direction, ...(input.trackersInactive ? { trackersInactive: true } : {}),
    // All selected entries must be supplied; omitted retrieval candidates are not part of this review scope.
    requiredEvidenceIds: manifest.requiredReviewEvidenceIds,
    evidence: manifest.entries.map((entry) => ({ id: entry.id, content: entry.content, required: manifest.requiredReviewEvidenceIds.includes(entry.id), role: entry.semanticRole,
      ...(manifest.version === "generation-evidence-v2" && entry.semanticRole === "current_continuity" ? { field: entry.sourcePath } : {}),
      sourceKind: entry.source.kind, selectionGroup: entry.selectionGroup }))
  }), ...(manifest.version === "generation-evidence-v2" ? { evidenceVersion: manifest.version } : {}) };
  const systemPrompt = prepareSystemPrompt(`${reviewPrompt.content}

${CONTINUITY_REVIEW_CONTRACT}${authorityContract}`, input.prepareSystemPrompt);
  const unboundRequest: ProviderRequest = { systemPrompt: systemPrompt.systemPrompt,
    input: stableStringify({ protocol: "story-continuity-review-v1", producingRequestHash: input.producingRequestHash, manifestHash: manifest.manifestHash, ...projection }),
    canonicalBudgeting: true, responseFormatFallback: "forbid",
    budgetOutput: { kind: "continuity_review" },
    ...(input.responseContract ? { responseContract: input.responseContract } : {})
  };
  const request = input.bindRequest?.(unboundRequest, systemPrompt.textExecutionPlan) ?? unboundRequest;
  const prepared = input.serializeRequest?.(request, systemPrompt.textExecutionPlan)
    ?? serializeProviderRequest({ ...input.provider, baseUrl: "" }, request);
  const requestTokens = estimateStoryTokens(prepared.body);
  const safetyAllowanceTokens = estimatedInputSafetyAllowanceTokens(requestTokens);
  return { request, body: prepared.body, requestHash: prepared.payloadHash, input: projection, manifestHash: manifest.manifestHash, requestTokens, safetyAllowanceTokens,
    ...(systemPrompt.textExecutionPlan ? { textExecutionPlan: systemPrompt.textExecutionPlan } : {}) };
}

/** Keep the exact final guard: planning is an estimate, not permission to overflow. */
export function prepareContinuityReview(input: ContinuityReviewPreparation): PreparedContinuityReview {
  const prepared = serializeContinuityReview(input);
  const limit = Math.min(input.provider.contextWindowTokens, input.effectiveContextWindowTokens ?? input.provider.contextWindowTokens);
  if (!Number.isSafeInteger(limit)) throw new ContinuityReviewUnavailableError();
  const requiredTokens = prepared.requestTokens + prepared.safetyAllowanceTokens + effectiveRequestOutputTokens(input.provider.maxOutputTokens, prepared.request);
  if (requiredTokens > limit) throw new ContextBudgetError("context_budget_exceeded", requiredTokens, limit, undefined, { scope: "provider_request" });
  return prepared;
}

/** The size of a planned review request, with the body and the evidence that the size was counted from. */
export type ContinuityReviewPlanningMeasurement = Readonly<{ tokens: number; body: string; evidence: ContinuityReviewInput["evidence"] }>;

/** Measure identical evidence, framing and frozen provider settings before a draft exists.
 * Reserve a full generation output allowance for the future candidate projection.
 * The planner adds input safety and the review's separate output reserve. */
export function measureContinuityReviewPlanning(input: Omit<ContinuityReviewPreparation, "draft"> & { candidateOutputTokens: number }): ContinuityReviewPlanningMeasurement {
  if (!Number.isSafeInteger(input.candidateOutputTokens) || input.candidateOutputTokens < 0) throw new ContinuityReviewUnavailableError();
  const draft: StoryTurnOutput = { narration: "", choices: [], custom_action_suggestion: "", scratchpad: "",
    tracker_updates: [], image_prompt: "", continuity_summary: "", open_threads: [], canonical_facts: [], canonical_fact_updates: [], superseded_facts: [] };
  const prepared = serializeContinuityReview({ ...input, draft });
  return { tokens: prepared.requestTokens + input.candidateOutputTokens, body: prepared.body, evidence: prepared.input.evidence };
}

export function estimateContinuityReviewPlanningTokens(input: Parameters<typeof measureContinuityReviewPlanning>[0]): number {
  return measureContinuityReviewPlanning(input).tokens;
}

export async function executePreparedContinuityReview(provider: RuntimeTextExecution, prepared: PreparedContinuityReview) {
  let result: Awaited<ReturnType<RuntimeTextExecution["execute"]>>;
  try { result = await provider.execute(prepared.request); }
  catch (error) {
    if (shouldPropagateProviderError(error)) throw error;
    throw new ContinuityReviewAttemptError(transportFailure(error), null);
  }
  return validatePreparedContinuityReviewResult(prepared, result);
}

export function validatePreparedContinuityReviewResult(prepared: PreparedContinuityReview, result: Awaited<ReturnType<RuntimeTextExecution["execute"]>>) {
  const metadata = safeProviderMetadata(result);
  if (result.preparedRequest?.payloadHash !== prepared.requestHash || sha256(result.preparedRequest.body) !== prepared.requestHash)
    throw new ContinuityReviewAttemptError("evidence_unavailable", metadata);
  if (result.outputLimited) throw new ContinuityReviewAttemptError("output_limit", metadata);
  let raw: unknown;
  try { raw = JSON.parse(result.content); }
  catch { throw new ContinuityReviewAttemptError("invalid_output", metadata); }
  if (!continuityReviewSchema.safeParse(raw).success) throw new ContinuityReviewAttemptError("invalid_output", metadata);
  const review = validateContinuityReview(prepared.input, raw);
  const outcome = continuityReviewAttemptOutcomeSchema.parse({ version: 2, kind: "semantic_verdict", review, providerMetadata: metadata });
  return { result, review, outcome, requestHash: prepared.requestHash };
}
