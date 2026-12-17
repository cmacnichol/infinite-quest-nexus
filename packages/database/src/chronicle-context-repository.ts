import { normalizeStoryEvidenceSource, selectVerifiedNarrativeExcerpt, verifyStoryEvidenceSpan, type StorySourceSpan } from "../../domain/src/story-evidence-spans.js";
import { createHash } from "node:crypto";
import { EmbeddingBatchError } from "../../domain/src/chronicle-embedding-capabilities.js";
import type { ChronicleContextPreview, MemoryGenerationTransactionPort } from "../../application/src/memory/index.js";
import type { GenerationHistoryReservation, GenerationOptionalFactFrontier } from "../../application/src/memory/types.js";
import { STORY_RETRIEVAL_OPTIONS, HISTORY_COVERAGE_POLICY, isHistoryCoverageContextProtocol, type StoryMemoryPolicySnapshot } from "../../contracts/src/story-memory-policy.js";
import { isPointOfViewContextProtocol } from "../../contracts/src/story-prompt.js";
import { castGenerationSnapshotSchema, type CastGenerationSnapshot } from "../../contracts/src/campaign-cast-context.js";
type ChronicleRetrievalScope = Parameters<MemoryGenerationTransactionPort["buildContextPreview"]>[1]
  & Readonly<{ storyMemoryPolicy?: StoryMemoryPolicySnapshot; castSnapshot?: CastGenerationSnapshot; pointOfViewCharacterId?: string; generationExclusions?: GenerationHistoryReservation; optionalFactFrontier?: GenerationOptionalFactFrontier; capturedSceneNarration?: string }>;
import { requireCampaignWorldVersionScope } from "../../application/src/memory/helpers.js";
import { verifyCapturedOptionalGenerationFacts } from "./campaign-continuity-repository.js";
import { toSafeProviderConfiguration } from "../../application/src/providers/index.js";
import {
  CHRONICLE_RETRIEVAL_VERSION,
  type CurrentContinuity,
  type ChronicleRetrievalCandidate,
  type ChronicleRetrievalComparison,
  type ChronicleRetrievalAudit,
  type CompressionLevel
} from "../../contracts/src/memory.js";
type RetrievalDiagnosticMode = "production" | "shadow";
const CHRONICLE_TELEMETRY_CANDIDATE_LIMIT = 1_000;
const GENERATION_RETRIEVAL_BUDGET_STEP_TOKENS = 32_000;
const MAX_GENERATION_RETRIEVAL_BUDGET_TOKENS = 4_000_000;
// Keeps MMR work bounded at the highest provider budget without widening SQL pools.
const MAX_HISTORY_COVERAGE_PARENTS = 2_000;
const MAX_HISTORY_COVERAGE_PARENTS_PER_TURN = 250;
// The rank-fusion union may be much larger than the SQL per-signal limit.
// Bound v5's in-process MMR input independently of those query pools.
const MAX_HISTORY_COVERAGE_SELECTION_CANDIDATES = 2_000;

function boundedHistoryCoverageParents<T extends Readonly<{ parentMemoryId: string }>>(
  candidates: readonly T[]
): Readonly<{ candidates: readonly T[]; distinctParentCount: number }> {
  const parents: T[] = [];
  const seenParents = new Set<string>();
  for (const candidate of candidates) {
    if (seenParents.has(candidate.parentMemoryId)) continue;
    seenParents.add(candidate.parentMemoryId);
    if (parents.length < MAX_HISTORY_COVERAGE_SELECTION_CANDIDATES) parents.push(candidate);
  }
  return { candidates: parents, distinctParentCount: seenParents.size };
}

function historyCoverageSelectionDiagnostics(
  selection: ReturnType<typeof selectDiverseChronicleParents>,
  distinctParentCount: number,
  selectedInputParents: number
): ChronicleParentSelectionDiagnostics {
  return {
    ...selection.diagnostics,
    candidatePoolLimit: MAX_HISTORY_COVERAGE_SELECTION_CANDIDATES,
    candidatePoolCandidatesRemoved: Math.max(0, distinctParentCount - selectedInputParents),
    // The input guard hid distinct parents from selection, so its stop reason
    // must win over a downstream parent/token limit that cannot inspect them.
    ...(distinctParentCount > selectedInputParents
      ? { stopReason: "candidate_pool_limit" as const } : {})
  };
}
import {
  buildChronicleEntityCatalog,
  CHRONICLE_EMBEDDING_PROTOCOL_VERSION,
  chronicleContentHash,
  modelAwareEmbeddingPrefixes,
  sanitizeChronicleFictionString,
  sanitizeChronicleFictionValue
} from "../../domain/src/chronicle-memory-helpers.js";
import {
  selectDiverseChronicleParents,
  type ChronicleParentSelectionDiagnostics,
  type ChronicleParentCandidate
} from "../../domain/src/chronicle-diversity.js";
import {
  expandEntityQuery,
  matchEntityReferences,
  normalizeEntityTerm,
  resolveEntityMetadata,
  type EntityReference
} from "../../domain/src/entity-references.js";
import {
  CHRONICLE_CHUNK_PROTOCOL_VERSION,
  CHRONICLE_CHUNK_SKIP_REASONS,
  type ChronicleChunkKind
} from "../../domain/src/chronicle-chunking.js";
import {
  planChronicleQueries,
  planBalancedChronicleQueries,
  sceneHintTail,
  type ChronicleQueryVariant
} from "../../domain/src/chronicle-query-plan.js";
import {
  fuseChronicleRanks,
  type ChronicleRankCandidate,
  type ChronicleRankInput,
  type ChronicleRankSignal,
  type ChronicleProductionRankFusionProfile
} from "../../domain/src/chronicle-rank-fusion.js";
import { CHRONICLE_RETRIEVAL_PROFILE_V2 } from "../../domain/src/generated/chronicle-retrieval-profile-v2.js";
import { estimateTokens, stableStringify, truncateAtBoundary } from "../../domain/src/text.js";
import { characterNarrativeContext } from "../../domain/src/world-characters.js";
import { compressTurnMemory } from "../../story-engine/src/chronicle.js";
import type {
  ChronicleGenerationTransactionDependencies,
  ChronicleTransactionEmbeddingExecution,
  ChronicleTransactionEmbeddingResolution
} from "./chronicle-repository.js";
import {
  buildChronicleRetrievalAudit,
  emptyChronicleRetrievalAuditTrace,
  mergeChronicleRetrievalAuditTraces,
  type ChronicleRetrievalAuditProvider,
  type ChronicleRetrievalAuditTrace
} from "./chronicle-retrieval-audit.js";
import {
  CHRONICLE_RANK_COMPATIBLE_EMBEDDING_SQL,
  CHRONICLE_READINESS_COMPATIBLE_EMBEDDING_SQL,
  CHRONICLE_READINESS_EMBEDDING_IDENTITY_SQL
} from "./chronicle-embedding-compatibility.js";
import {
  createPostgresChronicleQueryCacheRepository,
  type ChronicleQueryEmbeddingCacheKey
} from "./chronicle-query-cache-repository.js";
import { recordRetrievalComparison } from "./chronicle-retrieval-observability-repository.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";
import { weightedLexicalScoreCtes } from "./chronicle-lexical-score.js";
import { readTurnLeaders } from "./point-of-view-repository.js";
import { HISTORICAL_FACT_POOL_SQL, historicalFactAliasPatterns } from "./chronicle-historical-fact-pool.js";

type EmbeddingConfigRow = Readonly<{
  embedding_enabled: boolean;
  embedding_provider_profile_id: string | null;
  embedding_model: string;
  embedding_batch_size: number;
  embedding_document_prefix: string | null;
  embedding_query_prefix: string | null;
  retrieval_implementation: "legacy_hybrid" | "chunked_hybrid";
  retrieval_shadow_enabled: boolean;
}>;

type CampaignProjectionRow = Readonly<{
  id: string;
  world_version_id: string;
  world_content: Record<string, unknown>;
  character_snapshot: Record<string, unknown> | null;
  character_profile: Record<string, unknown> | null;
}>;

type ContextCampaignRow = CampaignProjectionRow & Readonly<{
  title: string;
  active_turn_number: number;
  selected_character_id: string | null;
  character_profile_revision: number;
  scratchpad_private: string;
  scratchpad_safe_for_prompt: boolean;
  trackers: unknown;
  turn_control_style: string;
}>;

type ContextMemoryRow = Readonly<{
  id: string;
  turn_id: string | null;
  memory_kind: "turn_fiction" | "legacy_summary" | "campaign_summary" | "canonical_fact" | "open_thread";
  ordinal: number;
  content: string;
  token_estimate: number;
  importance: number;
  entities: string[];
  entity_ids: string[];
  metadata: Record<string, unknown>;
  relevance: number;
  embedding_content_hash?: string;
  semantic_relevance?: number;
}> & {
  lexicalRelevance?: number;
  semanticRelevance?: number;
  relevance: number;
};

/** Private bounded full-record retrieval for provider generation. */
export type ChronicleGenerationCandidate = Readonly<{
  id: string;
  turnId: string | null;
  ordinal: number;
  kind: ContextMemoryRow["memory_kind"];
  content: string;
  tokenEstimate: number;
  rank: number;
  sourceValidationFailed?: true;
  narrativeSource?: Readonly<{ normalizationVersion: "story-fiction-source-v1"; sourceHash: string; spans: readonly Readonly<{ start: number; end: number }>[] }>;
}>;

export type ChronicleGenerationCandidateResult = Readonly<{
  candidates: readonly ChronicleGenerationCandidate[];
  chronicleRetrieval: ChronicleRetrievalAudit;
  /** Private, content-free v5 selection accounting for generation diagnostics. */
  selectionDiagnostics?: ChronicleParentSelectionDiagnostics;
}>;

type ChunkCandidateRow = Readonly<{
  candidate_id: string;
  parent_memory_id: string;
  parent_turn_id: string | null;
  parent_memory_kind: ContextMemoryRow["memory_kind"];
  parent_ordinal: number;
  parent_content: string;
  parent_token_estimate: number;
  parent_importance: number;
  parent_entities: string[];
  parent_entity_ids: string[];
  parent_metadata: Record<string, unknown>;
  chunk_ordinal: number;
  chunk_kind: ChronicleChunkKind;
  chunk_content: string;
  chunk_metadata: Record<string, unknown>;
  active_fact: boolean;
}>;

type BatchedChunkCandidateRow = ChunkCandidateRow & Readonly<{
  request_ordinal: number;
  signal_rank: number | string;
}>;

type ChunkedRankFusionResult = Readonly<{
  retrieval: Record<string, unknown>;
  selectedParentContent: ReadonlyMap<string, string>;
  selectionDiagnostics?: ChronicleParentSelectionDiagnostics;
  selectedNarrativeSpans?: ReadonlyMap<string, readonly StorySourceSpan[]> | undefined;
  providerFingerprint: string | null;
  costIds: readonly string[];
  telemetryCandidates: readonly ChronicleRetrievalCandidate[];
  auditTrace: ChronicleRetrievalAuditTrace;
  legacyFallbackReason?: string;
}>;

type ChunkEmbeddingIdentity = Readonly<{
  providerProfileId: string;
  model: string;
  fingerprint: string;
  dimensions: number | null;
  provider: ChronicleTransactionEmbeddingExecution;
  prefixes: ReturnType<typeof modelAwareEmbeddingPrefixes>;
  auditTrace: ChronicleRetrievalAuditTrace;
}>;

type LegacyRetrievalResult = Readonly<{
  retrieval: Record<string, unknown>;
  providerFingerprint: string | null;
  costIds: readonly string[];
  auditTrace: ChronicleRetrievalAuditTrace;
}>;

type RetrievalExecution = Readonly<{
  implementation: ChronicleRetrievalComparison["implementation"];
  effectiveImplementation: "legacy_hybrid" | "chunked_hybrid";
  memories: ContextMemoryRow[];
  retrieval: Record<string, unknown>;
  selectedParentContent: ReadonlyMap<string, string> | null;
  selectionDiagnostics?: ChronicleParentSelectionDiagnostics;
  selectedNarrativeSpans?: ReadonlyMap<string, readonly StorySourceSpan[]> | undefined;
  latencyMs: number;
  providerFingerprint: string | null;
  costIds: readonly string[];
  auditTrace: ChronicleRetrievalAuditTrace;
  telemetryCandidates?: readonly ChronicleRetrievalCandidate[];
}>;

type ChronicleRetrievalStage = Readonly<{
  campaign: ContextCampaignRow;
  currentContinuity: CurrentContinuity | null;
  expandedQuery: string;
  memories: ContextMemoryRow[];
  selectedParentContent: ReadonlyMap<string, string> | null;
  selectionDiagnostics?: ChronicleParentSelectionDiagnostics;
  selectedNarrativeSpans?: ReadonlyMap<string, readonly StorySourceSpan[]> | undefined;
  retrieval: Record<string, unknown>;
  chronicleRetrieval: ChronicleRetrievalAudit;
  config: EmbeddingConfigRow | undefined;
  productionImplementation: RetrievalExecution["implementation"];
  productionExecution: RetrievalExecution;
  retrievalExecutions: RetrievalExecution[];
}>;

type ContextMetricRow = Readonly<{
  turns: string;
  characters: string;
  estimated_tokens: string;
  memory_count: string;
  memory_tokens: string;
  embedded_memories: string;
  turn_memory_tokens: string;
  recent_turn_tokens: string;
  summary_tokens: string;
}>;

function auditProviderFromResolution(
  resolution: ChronicleTransactionEmbeddingResolution,
): ChronicleRetrievalAuditProvider {
  if (resolution.status === "unconfigured") {
    return { resolutionSource: "none", resolvedRole: null, providerType: null, model: null };
  }
  return {
    resolutionSource: resolution.resolutionSource,
    resolvedRole: resolution.resolvedRole,
    providerType: resolution.providerType,
    model: resolution.model
  };
}

function auditTraceFromResolution(
  resolution: ChronicleTransactionEmbeddingResolution,
): ChronicleRetrievalAuditTrace {
  return { ...emptyChronicleRetrievalAuditTrace(), provider: auditProviderFromResolution(resolution) };
}

export type ContextMetrics = Readonly<{
  turns: number;
  completeHistoryCharacters: number;
  estimatedCompleteHistoryTokens: number;
  memoryCount: number;
  memoryTokens: number;
  embeddedMemories: number;
  compressionEstimates: Readonly<Record<Exclude<CompressionLevel, "auto">, number>>;
}>;

function budgetTokenEstimate(text: string): number {
  return Math.max(estimateTokens(text), Math.ceil(text.length / 3));
}

function compareDeterministically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function relevanceTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_'-]{3,}/gu) ?? [])].slice(0, 64);
}

function selectWorldItems(items: unknown, query: string, limit: number): unknown[] {
  if (!Array.isArray(items)) return [];
  const terms = relevanceTerms(query);
  return items.map((item, index) => {
    const serialized = stableStringify(item).toLowerCase();
    const score = terms.reduce((total, term) => total + (serialized.includes(term) ? 1 : 0), 0);
    return { item, index, score };
  }).sort((left, right) => (right.score - left.score) || (left.index - right.index))
    .slice(0, limit)
    .map(({ item }) => sanitizeChronicleFictionValue(item))
    .filter((item) => item !== undefined);
}

export function worldFictionCanon(
  content: Record<string, unknown>,
  characterProfile: unknown,
  characterSnapshot: unknown,
  query: string,
  maximumTokens: number,
  seededRosterIds: ReadonlySet<string> = new Set(),
): Record<string, unknown> {
  const sourceWorld = typeof content.world === "object" && content.world !== null
    ? content.world as Record<string, unknown>
    : content;
  const { character: _storedCharacter, ...world } = sourceWorld;
  const allowed = ["title", "genre", "tone", "backgroundStory", "premise", "firstAction"];
  const perOverviewLimit = Math.max(24, Math.floor(maximumTokens * 2.4 / allowed.length));
  const result: Record<string, unknown> = {};
  for (const key of allowed) {
    const sanitized = sanitizeChronicleFictionString(world[key], perOverviewLimit);
    if (!sanitized) continue;
    const next = { ...result, [key]: sanitized };
    if (budgetTokenEstimate(stableStringify(next)) <= maximumTokens) result[key] = sanitized;
  }
  const playerCharacter = sanitizeChronicleFictionValue(characterNarrativeContext(
    characterProfile,
    characterSnapshot,
    Math.max(80, Math.floor(maximumTokens * 2.4)),
    Math.max(24, Math.floor(maximumTokens * 0.32))
  ));
  if (playerCharacter && typeof playerCharacter === "object"
    && budgetTokenEstimate(stableStringify({ ...result, playerCharacter })) <= maximumTokens) {
    result.playerCharacter = playerCharacter;
  }
  // A seeded NPC's portrayal comes from cast context; its entity stays only as a relationship endpoint.
  const entities = Array.isArray(content.entities) ? content.entities.map((entity) => {
    const row = entity as Record<string, unknown> | null;
    return row && typeof row.linkedCharacterId === "string" && seededRosterIds.has(row.linkedCharacterId)
      ? { id: row.id, name: row.name, kind: row.kind } : entity;
  }) : content.entities;
  for (const [key, items] of [["entities", entities], ["relationships", content.relationships]] as const) {
    const accepted: unknown[] = [];
    for (const item of selectWorldItems(items, query, 16)) {
      if (budgetTokenEstimate(stableStringify({ ...result, [key]: [...accepted, item] })) > maximumTokens) break;
      accepted.push(item);
    }
    if (accepted.length) result[key] = accepted;
  }
  return result;
}

function campaignFictionCanon(campaign: ContextCampaignRow, maximumTokens: number): Record<string, unknown> {
  const result: Record<string, unknown> = {
    campaignTitle: sanitizeChronicleFictionString(
      campaign.title,
      Math.max(24, Math.floor(maximumTokens * 1.5))
    ),
    acceptedTurns: campaign.active_turn_number
  };
  const scratchpad = campaign.scratchpad_safe_for_prompt
    ? sanitizeChronicleFictionString(campaign.scratchpad_private, Math.max(24, Math.floor(maximumTokens * 1.4)))
    : "";
  if (scratchpad
    && budgetTokenEstimate(stableStringify({ ...result, continuityScratchpad: scratchpad })) <= maximumTokens) {
    result.continuityScratchpad = scratchpad;
  }
  // Storyteller hides Game trackers in the preview; the stored trackers are untouched.
  const trackers = Array.isArray(campaign.trackers) && campaign.turn_control_style !== "flexible_scene" ? campaign.trackers : [];
  const accepted: unknown[] = [];
  for (const tracker of trackers.slice(0, 200)) {
    const sanitized = sanitizeChronicleFictionValue(tracker);
    if (sanitized === undefined) continue;
    if (budgetTokenEstimate(stableStringify({ ...result, trackers: [...accepted, sanitized] })) > maximumTokens) break;
    accepted.push(sanitized);
  }
  if (accepted.length) result.trackers = accepted;
  return result;
}

async function loadContextCampaign(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
): Promise<ContextCampaignRow> {
  const result = await client.query<ContextCampaignRow>(
    `SELECT c.id, c.title, c.active_turn_number, c.turn_control_style, c.world_version_id, c.selected_character_id,
            c.character_snapshot, starting.character_profile, starting.character_profile_revision,
            wv.content AS world_content,
            cs.scratchpad_private, cs.scratchpad_safe_for_prompt, cs.trackers
       FROM campaigns c
       JOIN world_versions wv ON wv.id = c.world_version_id AND wv.owner_user_id = c.owner_user_id
       JOIN campaign_state cs ON cs.campaign_id = c.id AND cs.owner_user_id = c.owner_user_id
       JOIN campaign_starting_profiles starting ON starting.campaign_id = c.id AND starting.owner_user_id = c.owner_user_id
      WHERE c.id = $1 AND c.owner_user_id = $2`,
    [scope.campaignId, scope.ownerUserId]
  );
  const campaign = requireCampaignWorldVersionScope(scope, result.rows[0]);
  return {
    ...campaign,
    ...(scope.request.throughTurnNumber === undefined
      ? {}
      : { active_turn_number: scope.request.throughTurnNumber }),
    ...(scope.stateOverride ? {
      scratchpad_private: typeof scope.stateOverride.scratchpad === "string" ? scope.stateOverride.scratchpad : "",
      scratchpad_safe_for_prompt: scope.scratchpadSafeForPrompt === true,
      trackers: Array.isArray(scope.stateOverride.trackers) ? scope.stateOverride.trackers : []
    } : {})
  };
}

export function generationChronicleRetrievalLimits(retrievalBudgetTokens: number | undefined, options: Readonly<{ historyCoverage?: boolean }> = {}): Readonly<{
  perSignal: number;
  maximumParents: number;
  maximumParentsPerTurn: number;
  candidatePool: number;
  historicalCanonicalFacts: number;
  canonicalCandidates: number;
  turnSequenceCoverage: number;
  turnLexicalCandidates: number;
  entityCandidates: number;
  maximumParentTokens?: number;
}> {
  const safeBudget = Number.isFinite(retrievalBudgetTokens) && Number(retrievalBudgetTokens) > 0
    ? Math.min(MAX_GENERATION_RETRIEVAL_BUDGET_TOKENS, Math.floor(Number(retrievalBudgetTokens)))
    : GENERATION_RETRIEVAL_BUDGET_STEP_TOKENS;
  const scale = Math.max(1, Math.ceil(safeBudget / GENERATION_RETRIEVAL_BUDGET_STEP_TOKENS));
  const base = {
    perSignal: 16 * scale,
    maximumParents: 16 * scale,
    maximumParentsPerTurn: 2 * scale,
    candidatePool: 512 * scale,
    historicalCanonicalFacts: 256 * scale,
    canonicalCandidates: 64 * scale,
    turnSequenceCoverage: 8 * scale,
    turnLexicalCandidates: 96 * scale,
    entityCandidates: 64 * scale
  };
  if (!options.historyCoverage) return base;
  return {
    ...base,
    maximumParents: Math.min(MAX_HISTORY_COVERAGE_PARENTS, base.maximumParents * HISTORY_COVERAGE_POLICY.parentCountMultiplier),
    maximumParentsPerTurn: Math.min(MAX_HISTORY_COVERAGE_PARENTS_PER_TURN, base.maximumParentsPerTurn * HISTORY_COVERAGE_POLICY.parentCountMultiplier),
    maximumParentTokens: Math.floor(safeBudget * HISTORY_COVERAGE_POLICY.parentTokenMultiplier)
  };
}

function generationRetrievalLimits(
  scope: ChronicleRetrievalScope,
  generationCandidates = false
): ReturnType<typeof generationChronicleRetrievalLimits> {
  return generationChronicleRetrievalLimits(scope.request.retrievalBudgetTokens, {
    historyCoverage: generationCandidates && isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol)
  });
}

function generationRankFusionProfile(
  profile: ChronicleProductionRankFusionProfile,
  limits: ReturnType<typeof generationChronicleRetrievalLimits>,
): ChronicleProductionRankFusionProfile {
  return {
    ...profile,
    candidateLimits: { ...profile.candidateLimits, perSignal: limits.perSignal },
    diversityPolicy: {
      ...profile.diversityPolicy,
      maximumParents: limits.maximumParents,
      maximumParentsPerTurn: limits.maximumParentsPerTurn,
      ...(limits.maximumParentTokens === undefined ? {} : { maximumParentTokens: limits.maximumParentTokens })
    }
  };
}

function selectHistoryCoverageLegacyParents(
  memories: readonly ContextMemoryRow[],
  profile: ChronicleProductionRankFusionProfile,
  limits: ReturnType<typeof generationChronicleRetrievalLimits>,
): ReturnType<typeof selectDiverseChronicleParents> {
  const latestSceneParentMemoryId = memories.filter((memory) => memory.memory_kind === "turn_fiction")
    .sort((left, right) => left.ordinal - right.ordinal || compareDeterministically(left.id, right.id))
    .at(-1)?.id ?? null;
  const candidates: ChronicleParentCandidate[] = [...memories]
    .sort((left, right) => right.relevance - left.relevance || right.importance - left.importance
      || right.ordinal - left.ordinal || compareDeterministically(left.id, right.id))
    .map((memory, index) => ({
      candidateId: memory.id,
      parentMemoryId: memory.id,
      parentTurnId: memory.turn_id,
      ordinal: memory.ordinal,
      memoryKind: memory.memory_kind,
      parentContent: memory.content,
      parentMetadata: memory.metadata,
      entities: memory.entities,
      entityIds: memory.entity_ids,
      chunkOrdinal: 0,
      chunkKind: memory.memory_kind === "canonical_fact" ? "canonical_fact"
        : memory.memory_kind === "open_thread" ? "open_thread"
          : memory.memory_kind === "campaign_summary" ? "campaign_summary"
            : memory.memory_kind === "legacy_summary" ? "legacy_summary" : "turn_narration",
      chunkContent: memory.content,
      embedding: null,
      fusedRank: index + 1
    }));
  const boundedCandidates = boundedHistoryCoverageParents(candidates);
  const selection = selectDiverseChronicleParents(boundedCandidates.candidates, {
    ...generationRankFusionProfile(profile, limits).diversityPolicy,
    latestSceneParentMemoryId
  });
  return {
    ...selection,
    diagnostics: historyCoverageSelectionDiagnostics(
      selection,
      boundedCandidates.distinctParentCount,
      boundedCandidates.candidates.length
    )
  };
}

async function loadContextMemories(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  limits: ReturnType<typeof generationChronicleRetrievalLimits>,
  query: string,
  queryEntityIds: string[],
  entityCatalog: readonly EntityReference[] = [],
  ledTurnIds: readonly string[] = [],
): Promise<ContextMemoryRow[]> {
  const actionQueries = scope.storyMemoryPolicy
    ? planBalancedChronicleQueries({ action: scope.request.query }).variants.map((variant) => variant.query) : null;
  // A memory keeps its best query's score. An alias sent alone would give every memory with that name a perfect
  // score, so each alias extends the part of the direction that names the character.
  const castAliasQueries = scope.castSnapshot && actionQueries?.length ? matchEntityReferences(scope.request.query, entityCatalog)
    .filter(({ entity }) => entity.source === "campaign")
    .flatMap(({ entity, matchedAlias }) => {
      const named = normalizeEntityTerm(matchedAlias);
      const action = actionQueries.find((part) => normalizeEntityTerm(part).includes(named)) ?? actionQueries[0]!;
      return [entity.displayName, ...entity.aliases].map((alias) => `${action} ${alias}`);
    }).slice(0, 24) : [];
  const boundedQueries = actionQueries ? [...actionQueries, ...castAliasQueries] : null;
  const lookupQuery = boundedQueries ? boundedQueries[0] ?? "" : query.trim();
  const queryFragments = (parameter: number) => boundedQueries
    ? `SELECT ordinality AS fragment_ordinal,value AS fragment FROM unnest($${parameter}::text[]) WITH ORDINALITY bounded(value,ordinality)`
    : "SELECT 1::bigint AS fragment_ordinal,$4::text AS fragment";
  // A led turn has its own limit and comes first, so turns that only name the character cannot push it out.
  const ledParameter = boundedQueries ? 18 : 17;
  const led = ledTurnIds.length ? {
    column: `,
              CASE WHEN memory_kind = 'turn_fiction' AND relevance > 0 AND turn_id = ANY($${ledParameter}::uuid[]) THEN row_number() OVER (
                PARTITION BY memory_kind = 'turn_fiction' AND relevance > 0 AND COALESCE(turn_id = ANY($${ledParameter}::uuid[]), false)
                ORDER BY relevance DESC, ordinal DESC) END AS led_rank`,
    filter: `
         OR led_rank <= $${ledParameter + 1}::integer`,
    order: `
        CASE WHEN led_rank <= $${ledParameter + 1}::integer THEN 0 ELSE 1 END,`,
    limit: ` + $${ledParameter + 1}::integer`,
    values: [[...ledTurnIds], limits.perSignal]
  } : { column: "", filter: "", order: "", limit: "", values: [] };
  const result = await client.query<ContextMemoryRow>(
    `WITH base AS (
       SELECT id, turn_id, memory_kind, ordinal, content, token_estimate, importance, entities, entity_ids, metadata,
              created_at, search_document AS document
         FROM chronicle_memories
        WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
          AND ($6::integer IS NULL OR ordinal <= $6::integer)
          AND (turn_id IS NULL OR NOT (turn_id::text = ANY($15::text[])))
          AND NOT (memory_kind='canonical_fact' AND id::text = ANY($16::text[]))
          AND ($6::integer IS NULL OR memory_kind NOT IN ('legacy_summary','canonical_fact'))
          AND (memory_kind <> 'canonical_fact' OR CASE WHEN jsonb_typeof(metadata->'structuredFactIds')='array' THEN
              jsonb_array_length(metadata->'structuredFactIds')>0
              AND NOT EXISTS (
                SELECT 1
                  FROM jsonb_array_elements_text(metadata->'structuredFactIds') fact_id(value)
                  LEFT JOIN campaign_canonical_facts fact
                    ON fact.id::text=fact_id.value
                   AND fact.owner_user_id = $1 AND fact.campaign_id = $2 AND fact.world_version_id = $3
                 WHERE fact.id IS NULL OR fact.valid_until_turn IS NOT NULL
              )
            ELSE false
          END)
     ), ${weightedLexicalScoreCtes({ source: "base", fragments: queryFragments(17) })},
     scored AS (
       SELECT base.*, COALESCE(lexical_best.score, 0::real) AS relevance
         FROM base LEFT JOIN lexical_best ON lexical_best.id = base.id
     ), ranked AS (
       SELECT *,
              row_number() OVER (PARTITION BY memory_kind ORDER BY ordinal DESC, created_at DESC) AS recent_rank,
              row_number() OVER (PARTITION BY memory_kind ORDER BY ordinal ASC, created_at ASC) AS sequence_rank,
              count(*) OVER (PARTITION BY memory_kind) AS kind_count,
              row_number() OVER (PARTITION BY memory_kind ORDER BY relevance DESC, ordinal DESC) AS lexical_rank,
              row_number() OVER (PARTITION BY memory_kind ORDER BY CASE WHEN entity_ids && $7::text[] THEN 1 ELSE 0 END DESC, ordinal DESC) AS entity_rank${led.column}
         FROM scored
     )
     SELECT id, turn_id, memory_kind, ordinal, content, token_estimate, importance, entities, entity_ids, metadata,
            relevance
       FROM ranked
      WHERE memory_kind IN ('campaign_summary','legacy_summary','open_thread')
         OR (memory_kind = 'canonical_fact' AND (recent_rank <= $8::integer OR ($4 <> '' AND lexical_rank <= $8::integer)
              OR (entity_ids && $7::text[] AND entity_rank <= $8::integer)))
         OR (memory_kind = 'turn_fiction' AND (
              recent_rank <= GREATEST($9::integer, $5::integer * 2) OR sequence_rank <= $10::integer
              OR mod(sequence_rank - 1, GREATEST(1, CEIL(kind_count / $11::real)::integer)) = 0
              OR ($4 <> '' AND lexical_rank <= $12::integer) OR (entity_ids && $7::text[] AND entity_rank <= $13::integer)))${led.filter}
      ORDER BY${led.order}
        CASE WHEN memory_kind = 'turn_fiction' AND recent_rank <= GREATEST($9::integer, $5::integer * 2) THEN 0 ELSE 1 END,
        CASE WHEN memory_kind = 'turn_fiction' THEN recent_rank ELSE 2147483647 END,
        CASE WHEN $4 <> '' THEN lexical_rank ELSE 2147483647 END,
        ordinal DESC, memory_kind, id
      LIMIT $14::integer${led.limit}`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, lookupQuery, scope.request.recentTurns,
      scope.request.throughTurnNumber ?? null, queryEntityIds, limits.canonicalCandidates,
      limits.canonicalCandidates / 2, limits.turnSequenceCoverage, limits.canonicalCandidates / 2,
      limits.turnLexicalCandidates, limits.entityCandidates, limits.candidatePool,
      [...(scope.generationExclusions?.recentTurnIds ?? [])], [...(scope.generationExclusions?.protectedFactIds ?? [])],
      ...(boundedQueries ? [boundedQueries] : []), ...led.values]
  );
  if (scope.request.throughTurnNumber === undefined) return [...result.rows];
  if (scope.storyMemoryPolicy && boundedQueries) {
    const mention = /\baccepted turn\s+(\d+)\b/iu.exec(scope.request.query);
    const temporal = mention ? Number(mention[1]) : null;
    const historical = await client.query<ContextMemoryRow>(HISTORICAL_FACT_POOL_SQL, [
      scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber,
      limits.historicalCanonicalFacts, boundedQueries, queryEntityIds,
      historicalFactAliasPatterns(entityCatalog, queryEntityIds),
      temporal !== null && Number.isSafeInteger(temporal) && temporal <= scope.request.throughTurnNumber ? temporal : null,
      [...(scope.generationExclusions?.protectedFactIds ?? [])]
    ]);
    return [...result.rows, ...historical.rows].sort((left, right) => left.ordinal - right.ordinal
      || left.memory_kind.localeCompare(right.memory_kind) || compareDeterministically(left.id, right.id));
  }
  const historical = await client.query<ContextMemoryRow>(
    `WITH eligible AS MATERIALIZED (
       SELECT *, to_tsvector('english', content) AS document
         FROM campaign_canonical_facts
        WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
          AND valid_from_turn <= $5 AND (valid_until_turn IS NULL OR valid_until_turn > $5)
          AND NOT (id::text = ANY($7::text[]))
     ), ${weightedLexicalScoreCtes({ source: "eligible", fragments: queryFragments(8) })}
     SELECT eligible.id, source_turn_id AS turn_id, 'canonical_fact'::text AS memory_kind,
            source_turn_number AS ordinal, '- [fact_id: ' || eligible.id || '] ' || content AS content,
            GREATEST(1, CEIL(length(content) / 4.0))::integer AS token_estimate,
            0.85::real AS importance, entities, entity_ids,
            jsonb_build_object('structuredFactIds', jsonb_build_array(eligible.id::text)) AS metadata,
            COALESCE(lexical_best.score, 0::real) AS relevance
       FROM eligible LEFT JOIN lexical_best ON lexical_best.id = eligible.id
      ORDER BY source_turn_number DESC, source_fact_index
      LIMIT $6::integer`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, lookupQuery, scope.request.throughTurnNumber,
      limits.historicalCanonicalFacts, [...(scope.generationExclusions?.protectedFactIds ?? [])], ...(boundedQueries ? [boundedQueries] : [])]
  );
  return [...result.rows, ...historical.rows]
    .sort((left, right) => left.ordinal - right.ordinal
      || left.memory_kind.localeCompare(right.memory_kind)
      || compareDeterministically(left.id, right.id));
}

/**
 * Provider generation needs whole candidate records. Keep this private seam
 * separate from the sanitized, compressed public preview projection.
 */
export async function loadPostgresChronicleGenerationCandidates(
  client: DatabaseClient,
  scope: Readonly<{
    ownerUserId: string;
    campaignId: string;
    worldVersionId: string;
    query: string;
    throughTurnNumber: number;
    retrievalBudgetTokens?: number;
    storyMemoryPolicy?: StoryMemoryPolicySnapshot;
    castSnapshot?: CastGenerationSnapshot;
    generationExclusions?: GenerationHistoryReservation;
    optionalFactFrontier?: GenerationOptionalFactFrontier;
    capturedSceneNarration?: string;
    /** The character chosen for a job under a point-of-view context protocol. */
    pointOfViewCharacterId?: string;
  }>,
  dependencies: ChronicleGenerationTransactionDependencies,
  options: Readonly<{
    useSavepoints?: boolean;
    /** Internal evaluation only, after all production eligibility filters. */
    observeScores?: (id: string, lexical: number, semantic: number) => void;
  }> = {},
): Promise<ChronicleGenerationCandidateResult> {
  const stage = await loadChronicleRetrievalStage(client, {
    ownerUserId: scope.ownerUserId,
    campaignId: scope.campaignId,
    worldVersionId: scope.worldVersionId,
    ...(scope.storyMemoryPolicy === undefined ? {} : { storyMemoryPolicy: scope.storyMemoryPolicy }),
    ...(scope.generationExclusions === undefined ? {} : { generationExclusions: scope.generationExclusions }),
    ...(scope.optionalFactFrontier === undefined ? {} : { optionalFactFrontier: scope.optionalFactFrontier }),
    ...(scope.capturedSceneNarration === undefined ? {} : { capturedSceneNarration: scope.capturedSceneNarration }),
    ...(scope.castSnapshot ? { castSnapshot: scope.castSnapshot } : {}),
    ...(scope.pointOfViewCharacterId === undefined ? {} : { pointOfViewCharacterId: scope.pointOfViewCharacterId }),
    request: {
      // This request initializes retrieval only. It is never rendered or used
      // as a generation budget; selected parents retain their full content.
      budgetTokens: 32_000,
      query: scope.query,
      ...(scope.retrievalBudgetTokens === undefined ? {} : { retrievalBudgetTokens: scope.retrievalBudgetTokens }),
      // This controls only the bounded retrieval pool. It must stay small so
      // the oldest-first candidate query cannot crowd out current records;
      // generation still receives every selected parent as a full record.
      ...STORY_RETRIEVAL_OPTIONS,
      throughTurnNumber: scope.throughTurnNumber
    }
  }, dependencies, { ...options, generationCandidates: true });
  const selectedParentContent = stage.selectedParentContent;
  const selected = (selectedParentContent === null
    ? stage.memories
    : stage.memories.filter((memory) => selectedParentContent.has(memory.id)))
    // The base turn is protected authority and is rendered separately by the
    // provider prompt builder. Do not reintroduce it as optional Chronicle.
    .filter((memory) => !(memory.memory_kind === "turn_fiction" && memory.ordinal === scope.throughTurnNumber));
  let candidates = [...selected]
    .sort((left, right) => (right.relevance - left.relevance)
      || (right.importance - left.importance)
      || (right.ordinal - left.ordinal)
      || compareDeterministically(left.id, right.id))
    .map((memory, index) => ({
    id: memory.id,
    turnId: memory.turn_id,
    ordinal: memory.ordinal,
    kind: memory.memory_kind,
    content: memory.content,
    tokenEstimate: Math.max(0, memory.token_estimate),
    rank: index + 1,
    ...(stage.selectedNarrativeSpans?.has(memory.id) && !stage.selectedNarrativeSpans.get(memory.id)!.length ? { sourceValidationFailed: true as const } : {}),
    ...(stage.selectedNarrativeSpans?.get(memory.id)?.length ? { narrativeSource: {
      normalizationVersion: "story-fiction-source-v1" as const,
      sourceHash: stage.selectedNarrativeSpans.get(memory.id)![0]!.sourceHash,
      spans: stage.selectedNarrativeSpans.get(memory.id)!.map(({ start, end }) => ({ start, end }))
    } } : {})
  }));
  if (isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol)) {
    const verifiedFactIds = new Set(await verifyCapturedOptionalGenerationFacts(client, scope, scope.throughTurnNumber,
      candidates.filter((candidate) => candidate.kind === "canonical_fact").map((candidate) => candidate.id),
      scope.optionalFactFrontier));
    candidates = candidates.filter((candidate) => candidate.kind !== "canonical_fact" || verifiedFactIds.has(candidate.id));
  }
  if (options.observeScores) {
    const sources = new Map(selected.map((memory) => [memory.id, memory]));
    for (const candidate of candidates) {
      const memory = sources.get(candidate.id)!;
      options.observeScores(candidate.id, memory.lexicalRelevance ?? 0, memory.semanticRelevance ?? 0);
    }
  }
  return {
    candidates,
    chronicleRetrieval: stage.chronicleRetrieval,
    ...(stage.selectionDiagnostics ? { selectionDiagnostics: stage.selectionDiagnostics } : {})
  };
}

function contextMetrics(row: ContextMetricRow): ContextMetrics {
  const turnTokens = Number(row.turn_memory_tokens);
  const recent = Number(row.recent_turn_tokens);
  const summaryTokens = Number(row.summary_tokens);
  return {
    turns: Number(row.turns),
    completeHistoryCharacters: Number(row.characters),
    estimatedCompleteHistoryTokens: Number(row.estimated_tokens),
    memoryCount: Number(row.memory_count),
    memoryTokens: Number(row.memory_tokens),
    embeddedMemories: Number(row.embedded_memories),
    compressionEstimates: {
      full: turnTokens,
      balanced: Math.ceil(turnTokens * 0.62),
      compact: Math.ceil(turnTokens * 0.3),
      summary: summaryTokens + recent
    }
  };
}

export async function loadPostgresChronicleContextMetrics(
  client: DatabasePool | DatabaseClient,
  scope: ChronicleRetrievalScope,
): Promise<ContextMetrics> {
  const result = await client.query<ContextMetricRow>(
    `SELECT
       (SELECT count(*) FROM turns WHERE owner_user_id = $1 AND campaign_id = $2
          AND ($4::integer IS NULL OR turn_number <= $4::integer))::text AS turns,
       (SELECT COALESCE(sum(length(turn_row.action) + length(effective.effective_narration)), 0)
          FROM turns turn_row JOIN effective_turn_narrations effective
            ON effective.turn_id=turn_row.id AND effective.campaign_id=turn_row.campaign_id
           AND effective.owner_user_id=turn_row.owner_user_id
         WHERE turn_row.owner_user_id = $1 AND turn_row.campaign_id = $2
           AND ($4::integer IS NULL OR turn_row.turn_number <= $4::integer))::text AS characters,
       (SELECT COALESCE(sum(CEIL((length(turn_row.action) + length(effective.effective_narration))::numeric / 4)), 0)
          FROM turns turn_row JOIN effective_turn_narrations effective
            ON effective.turn_id=turn_row.id AND effective.campaign_id=turn_row.campaign_id
           AND effective.owner_user_id=turn_row.owner_user_id
         WHERE turn_row.owner_user_id = $1 AND turn_row.campaign_id = $2
           AND ($4::integer IS NULL OR turn_row.turn_number <= $4::integer))::text AS estimated_tokens,
       count(*)::text AS memory_count,
       COALESCE(sum(token_estimate), 0)::text AS memory_tokens,
       count(embedding)::text AS embedded_memories,
       COALESCE(sum(token_estimate) FILTER (WHERE memory_kind = 'turn_fiction'), 0)::text AS turn_memory_tokens,
       (SELECT COALESCE(sum(token_estimate), 0) FROM (
          SELECT token_estimate FROM chronicle_memories
           WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
             AND memory_kind = 'turn_fiction' AND ($4::integer IS NULL OR ordinal <= $4::integer)
           ORDER BY ordinal DESC LIMIT 4
        ) recent)::text AS recent_turn_tokens,
       COALESCE(
         (SELECT token_estimate FROM chronicle_memories
           WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
             AND memory_kind = 'campaign_summary' AND ($4::integer IS NULL OR ordinal <= $4::integer)
           ORDER BY ordinal DESC, updated_at DESC LIMIT 1),
         (SELECT token_estimate FROM chronicle_memories
           WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
             AND memory_kind = 'legacy_summary' ORDER BY created_at DESC LIMIT 1), 0
       )::text AS summary_tokens
     FROM chronicle_memories
     WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
       AND ($4::integer IS NULL OR ordinal <= $4::integer)`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber ?? null]
  );
  const row = result.rows[0];
  if (!row) throw new Error("Could not calculate Chronicle metrics.");
  return contextMetrics(row);
}

function automaticCompression(metrics: ContextMetrics, availableTokens: number): Exclude<CompressionLevel, "auto"> {
  if (metrics.compressionEstimates.full <= availableTokens) return "full";
  if (metrics.compressionEstimates.balanced <= availableTokens) return "balanced";
  if (metrics.compressionEstimates.compact <= availableTokens) return "compact";
  return "summary";
}

function vectorLiteral(vector: readonly number[]): string {
  return `[${vector.join(",")}]`;
}

function parseVector(value: unknown): readonly number[] | null {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(parsed) || parsed.length === 0
    || !parsed.every((entry) => typeof entry === "number" && Number.isFinite(entry))) {
    return null;
  }
  return parsed;
}

async function embedQueryBatch(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  embeddings: ChronicleGenerationTransactionDependencies["embeddings"],
  provider: ChronicleTransactionEmbeddingExecution,
  documents: readonly string[],
  expectedDimensions: number | null,
  costIds: string[]
): Promise<readonly (readonly number[])[]> {
  // Account for the call independently of whether its result can enter the index.
  const result = await embeddings.embed(provider, documents).catch((error: unknown) => {
    if (!(error instanceof EmbeddingBatchError)) throw error;
    return error;
  });
  const { responseId, usage, reportedCost } = result instanceof EmbeddingBatchError ? result.billing : result;
  const costId = await embeddings.recordCost(client, provider, {
    ownerUserId: scope.ownerUserId,
    campaignId: scope.campaignId,
    ...(scope.costAttribution?.generationJobId ? { generationJobId: scope.costAttribution.generationJobId } : {}),
    operation: scope.costAttribution?.operation ?? "context_preview_embedding"
  }, { responseId, usage, reportedCost });
  if (costId) costIds.push(costId);
  if (result instanceof EmbeddingBatchError) throw result;
  return validateQueryBatch(result.embeddings, documents.length, expectedDimensions);
}

function validateQueryBatch(
  vectors: readonly (readonly number[])[],
  count: number,
  expectedDimensions: number | null
): readonly (readonly number[])[] {
  if (vectors.length !== count) throw new Error("Embedding provider returned an incomplete Chronicle query batch.");
  const dimensions = expectedDimensions ?? vectors[0]?.length ?? null;
  return Array.from(vectors, (vector) => requireUsableQueryVector(vector, dimensions));
}

function requireUsableQueryVector(
  vector: readonly number[] | null | undefined,
  expectedDimensions: number | null
): readonly number[] {
  if (!Array.isArray(vector) || !vector.length || vector.length > 16_000 || !vector.every(Number.isFinite)) {
    throw new Error("Embedding provider returned an invalid Chronicle query vector.");
  }
  if (expectedDimensions !== null && vector.length !== expectedDimensions) {
    throw new Error("Embedding provider returned an incompatible Chronicle query vector.");
  }
  const maximumMagnitude = vector.reduce((maximum, value) => Math.max(maximum, Math.abs(value)), 0);
  const scaledNorm = maximumMagnitude === 0
    ? 0
    : maximumMagnitude * Math.sqrt(vector.reduce(
      (sum, value) => sum + (value / maximumMagnitude) ** 2,
      0
    ));
  if (!Number.isFinite(scaledNorm) || scaledNorm === 0) {
    throw new Error("Embedding provider returned an invalid Chronicle query vector.");
  }
  return vector;
}

function usableCachedQueryVector(
  vector: readonly number[] | null,
  expectedDimensions: number | null
): readonly number[] | null {
  if (!vector) return null;
  try {
    return requireUsableQueryVector(vector, expectedDimensions);
  } catch {
    return null;
  }
}

function queryHash(value: string): string {
  // `value` is the normalized expanded-query fragment sent to the provider.
  // Hash its exact bytes so cache hits can never substitute a different input.
  return createHash("sha256").update(value).digest("hex");
}

function exactHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function queryCache(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  dependencies: ChronicleGenerationTransactionDependencies,
  useSavepoints = true,
) {
  return createPostgresChronicleQueryCacheRepository(client, {
    logDiagnostic(error, context) {
      dependencies.embeddings.logDiagnostic(error, {
        campaignId: scope.campaignId,
        generationJobId: scope.costAttribution?.generationJobId ?? null,
        memoryOperation: "chronicle_query_embedding_cache",
        cacheOperation: context.cacheOperation
      });
    }
  }, useSavepoints);
}

function queryCacheKey(
  query: string,
  providerProfileId: string,
  model: string,
  providerFingerprint: string,
  queryPrefix: string,
  variant?: ChronicleQueryVariant,
): ChronicleQueryEmbeddingCacheKey {
  return {
    normalizedQueryHash: variant && "version" in variant
      ? exactHash(stableStringify({ planner: "balanced-v1", kind: variant.kind, query: queryHash(query) }))
      : queryHash(query),
    providerProfileId,
    model,
    providerFingerprint,
    queryPrefixHash: exactHash(queryPrefix),
    embeddingProtocolVersion: CHRONICLE_EMBEDDING_PROTOCOL_VERSION
  };
}

async function loadContextConfig(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
): Promise<EmbeddingConfigRow | undefined> {
  const result = await client.query<EmbeddingConfigRow>(
    `SELECT embedding_enabled, embedding_provider_profile_id, embedding_model, embedding_batch_size,
            embedding_document_prefix, embedding_query_prefix, retrieval_implementation,
            retrieval_shadow_enabled
       FROM campaign_memory_configs WHERE campaign_id = $1 AND owner_user_id = $2`,
    [scope.campaignId, scope.ownerUserId]
  );
  return result.rows[0];
}

async function applyContextSemanticRelevance(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  limits: ReturnType<typeof generationChronicleRetrievalLimits>,
  query: string,
  memories: ContextMemoryRow[],
  queryEntityIds: string[],
  dependencies: ChronicleGenerationTransactionDependencies,
  config: EmbeddingConfigRow | undefined,
  diagnosticMode: RetrievalDiagnosticMode = "production",
  diagnosticImplementation: RetrievalExecution["implementation"] = "legacy_hybrid",
  expectedDimensionsOverride: number | null = null,
  useSavepoints = true,
  balancedVariants?: readonly ChronicleQueryVariant[],
  ledTurnIds: readonly string[] = [],
): Promise<LegacyRetrievalResult> {
  const normalizedQuery = (balancedVariants ? balancedVariants.map((variant) => variant.query).join("\n") : query).toLowerCase();
  const queryEntityIdSet = new Set(queryEntityIds);
  const ledTurnIdSet = new Set(ledTurnIds);
  const ledMatch = (memory: ContextMemoryRow) => memory.memory_kind === "turn_fiction" && memory.turn_id !== null
    && ledTurnIdSet.has(memory.turn_id) && Number(memory.lexicalRelevance) > 0;
  const newestOrdinal = memories.reduce((maximum, memory) => Math.max(maximum, memory.ordinal), 0);
  for (const memory of memories) {
    memory.lexicalRelevance = Number(memory.relevance);
    const lexical = Math.min(1, Math.max(0, Number(memory.lexicalRelevance || 0)));
    const entityScore = memory.entity_ids.some((id) => queryEntityIdSet.has(id))
      || memory.entities.some((entity) => normalizedQuery.includes(entity.toLowerCase())) || ledMatch(memory) ? 1 : 0;
    const recencyScore = newestOrdinal > 0
      ? Math.max(0, 1 - (newestOrdinal - memory.ordinal) / Math.max(20, newestOrdinal))
      : 0;
    memory.relevance = lexical > 0 || entityScore > 0
      ? lexical * 0.65 + entityScore * 0.15 + recencyScore * 0.1 + memory.importance * 0.1
      : 0;
  }
  if (!query.trim()) return {
    retrieval: { mode: "lexical", semanticAvailable: false, fallbackReason: "empty_query" },
    providerFingerprint: null,
    costIds: [],
    auditTrace: emptyChronicleRetrievalAuditTrace()
  };
  if (!config?.embedding_enabled || !config.embedding_provider_profile_id || !config.embedding_model) {
    return {
    retrieval: { mode: "lexical", semanticAvailable: false, fallbackReason: "semantic_not_configured" },
    providerFingerprint: null,
    costIds: [],
    auditTrace: emptyChronicleRetrievalAuditTrace()
    };
  }
  let embeddingRequests = 0;
  let queryCacheHits = 0;
  let queryCacheMisses = 0;
  let auditTrace = emptyChronicleRetrievalAuditTrace();
  const resolution = await dependencies.embeddings.resolve(client, {
    ownerUserId: scope.ownerUserId,
    campaignId: scope.campaignId,
    selectedProviderProfileId: config.embedding_provider_profile_id,
    model: config.embedding_model
  });
  auditTrace = auditTraceFromResolution(resolution);
  if (resolution.status === "unconfigured") return {
    retrieval: { mode: "lexical_fallback", semanticAvailable: false, fallbackReason: "provider_unavailable" },
    providerFingerprint: null,
    costIds: [],
    auditTrace
  };
  const providerProfileId = resolution.providerProfileId;
  const providerScope = { ownerUserId: scope.ownerUserId, providerProfileId, model: config.embedding_model };
  const costIds: string[] = [];
  try {
    const provider = await dependencies.embeddings.load(client, providerScope);
    const prefixes = modelAwareEmbeddingPrefixes(
      config.embedding_model,
      config.embedding_document_prefix,
      config.embedding_query_prefix
    );
    const fingerprint = await dependencies.embeddings.fingerprint(provider, prefixes);
    const configuredDimensions = toSafeProviderConfiguration(provider.configuration).embeddingDimensions ?? null;
    const inferredDimensions = configuredDimensions === null && expectedDimensionsOverride === null
      ? await client.query<{ expected_dimensions: number | null }>(
        `SELECT CASE
           WHEN count(DISTINCT embedding_dimensions) = 1 THEN min(embedding_dimensions)
           ELSE NULL
         END AS expected_dimensions
           FROM chronicle_memories
          WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3
            AND embedding_provider_profile_id=$4 AND embedding_model=$5
            AND embedding_provider_fingerprint=$6 AND embedding IS NOT NULL
            AND embedding_dimensions IS NOT NULL AND embedding_content_hash=content_hash
            AND ($7::integer IS NULL OR ordinal <= $7::integer)
            AND ($7::integer IS NULL OR memory_kind NOT IN ('legacy_summary','canonical_fact'))`,
        [scope.ownerUserId, scope.campaignId, scope.worldVersionId, providerProfileId,
          config.embedding_model, fingerprint, scope.request.throughTurnNumber ?? null]
      )
      : null;
    const expectedDimensions = configuredDimensions
      ?? expectedDimensionsOverride
      ?? inferredDimensions?.rows[0]?.expected_dimensions
      ?? null;
    const cache = queryCache(client, scope, dependencies, useSavepoints);
    const queries = balancedVariants ?? [{ kind: "action" as const, query: query.trim(), entityIds: [] }];
    const cacheKeys = queries.map((variant) => queryCacheKey(variant.query, providerProfileId, config.embedding_model, fingerprint, prefixes.queryPrefix, variant));
    const queryVectors: Array<readonly number[] | null> = [];
    const missed: number[] = [];
    for (let index = 0; index < queries.length; index += 1) {
      const vector = usableCachedQueryVector(await cache.getQueryEmbedding(scope, cacheKeys[index]!), expectedDimensions);
      queryVectors.push(vector);
      if (vector) queryCacheHits += 1;
      else { queryCacheMisses += 1; missed.push(index); }
    }
    if (missed.length) {
      embeddingRequests = 1;
      const validVectors = await embedQueryBatch(client, scope, dependencies.embeddings, provider,
        missed.map((index) => `${prefixes.queryPrefix}${queries[index]!.query}`), expectedDimensions, costIds);
      auditTrace = { ...auditTrace, providerCallOutcome: "succeeded", queryEmbeddingRequests: embeddingRequests };
      for (let index = 0; index < missed.length; index += 1) {
        const position = missed[index]!;
        const vector = validVectors[index]!;
        queryVectors[position] = vector;
        await cache.putQueryEmbedding(scope, cacheKeys[position]!, vector);
      }
    }
    const scoredLists: ContextMemoryRow[][] = [];
    for (const queryVector of queryVectors) {
      if (!queryVector) throw new Error("Missing Chronicle query vector.");
      const scored = await client.query<ContextMemoryRow>(
      `SELECT id, turn_id, memory_kind, ordinal, content, token_estimate, importance, entities, entity_ids,
              0::real AS relevance, embedding_content_hash,
              (1 - (embedding <=> $6::vector))::real AS semantic_relevance
         FROM chronicle_memories
        WHERE owner_user_id = $1 AND campaign_id = $2 AND world_version_id = $3
          AND ($9::integer IS NULL OR ordinal <= $9::integer)
          AND ($9::integer IS NULL OR memory_kind NOT IN ('legacy_summary','canonical_fact'))
          AND embedding_provider_profile_id = $4 AND embedding_model = $5
          AND embedding_dimensions = $7 AND embedding_provider_fingerprint = $8
          AND embedding IS NOT NULL
         ORDER BY embedding <=> $6::vector
         LIMIT $10::integer`,
      [scope.ownerUserId, scope.campaignId, scope.worldVersionId, providerProfileId, config.embedding_model,
        vectorLiteral(queryVector), queryVector.length, fingerprint, scope.request.throughTurnNumber ?? null,
        limits.turnLexicalCandidates]
    );
      scoredLists.push(scored.rows.filter((row) => row.embedding_content_hash
        && row.embedding_content_hash === chronicleContentHash(row.content)));
    }
    const freshScores = [...new Map(scoredLists.flat().map((row) => [row.id, row])).values()];
    if (freshScores.length === 0) {
      if (diagnosticMode === "production") {
        await dependencies.embeddings.recordHealth(client, providerScope, true);
      }
      return {
        retrieval: {
          mode: "lexical_fallback",
          semanticAvailable: false,
          fallbackReason: "semantic_retrieval_unavailable",
          embeddedCandidates: 0,
          model: config.embedding_model,
          queryExpanded: true,
          effectiveQueryPrefix: prefixes.queryPrefix,
          embeddingRequests,
          queryCacheHits,
          queryCacheMisses
        },
        providerFingerprint: fingerprint,
        costIds,
        auditTrace: {
          ...auditTrace,
          queryEmbeddingRequests: embeddingRequests,
          queryCacheHits,
          queryCacheMisses
        }
      };
    }
    const existingIds = new Set(memories.map((memory) => memory.id));
    for (const row of freshScores) {
      if (!existingIds.has(row.id)) {
        memories.push({ ...row, relevance: 0, lexicalRelevance: 0 });
        existingIds.add(row.id);
      }
    }
    const semantic = balancedVariants ? new Map(fuseChronicleRanks(scoredLists.map((rows, index) => ({
      signal: "semantic" as const, variant: queries[index]!.kind,
      ...("variantId" in queries[index]! ? { variantId: (queries[index] as Extract<ChronicleQueryVariant, { variantId: string }>).variantId } : {}),
      candidates: rows.filter((row) => Number(row.semantic_relevance) >= 0.2).map((row) => ({
        candidateId: row.id, parentMemoryId: row.id, parentTurnId: row.turn_id, parentOrdinal: row.ordinal,
        memoryKind: row.memory_kind, activeFact: true
      }))
    })), { rrfK: 60, weights: {}, rankAggregation: "query_family_max_v1" })
      .map((candidate) => [candidate.candidateId, candidate.score * 61]))
      : new Map(freshScores.map((row) => [row.id, Number(row.semantic_relevance)]));
    for (const memory of memories) {
      const lexical = Math.min(1, Math.max(0, Number(memory.lexicalRelevance || 0)));
      const semanticScore = Math.max(0, semantic.get(memory.id) ?? 0);
      const entityScore = memory.entity_ids.some((id) => queryEntityIdSet.has(id))
        || memory.entities.some((entity) => normalizedQuery.includes(entity.toLowerCase())) || ledMatch(memory) ? 1 : 0;
      const recencyScore = newestOrdinal > 0
        ? Math.max(0, 1 - (newestOrdinal - memory.ordinal) / Math.max(20, newestOrdinal))
        : 0;
      memory.semanticRelevance = semanticScore;
      memory.relevance = semanticScore >= 0.2 || lexical > 0 || entityScore > 0
        ? semanticScore * 0.55 + lexical * 0.25 + entityScore * 0.1 + recencyScore * 0.05 + memory.importance * 0.05
        : 0;
    }
    if (diagnosticMode === "production") {
      await dependencies.embeddings.recordHealth(client, providerScope, true);
    }
    return {
      retrieval: {
        mode: "hybrid",
        semanticAvailable: true,
        embeddedCandidates: freshScores.length,
        model: config.embedding_model,
        queryExpanded: true,
        effectiveQueryPrefix: prefixes.queryPrefix,
        embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      },
      providerFingerprint: fingerprint,
      costIds,
      auditTrace: {
        ...auditTrace,
        queryEmbeddingRequests: embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      }
    };
  } catch (error) {
    if (diagnosticMode === "shadow") {
      try {
        dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_shadow_failed"), {
          campaignId: scope.campaignId,
          generationJobId: scope.costAttribution?.generationJobId ?? null,
          memoryOperation: "chronicle_retrieval_shadow",
          retrievalImplementation: diagnosticImplementation
        });
      } catch {
        // Shadow diagnostics are best-effort and cannot affect production retrieval.
      }
    } else {
      try {
        dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_failed"), {
          campaignId: scope.campaignId,
          providerProfileId,
          generationJobId: scope.costAttribution?.generationJobId ?? null,
          memoryOperation: scope.costAttribution?.operation ?? "context_preview_embedding"
        });
      } catch {
        // Diagnostics are best-effort; semantic failures must retain lexical fallback.
      }
      await dependencies.embeddings.recordHealth(client, providerScope, false, "chronicle_retrieval_failed").catch(() => undefined);
    }
    if (embeddingRequests > 0 && auditTrace.providerCallOutcome !== "succeeded") {
      auditTrace = { ...auditTrace, providerCallOutcome: "failed" };
    }
    return {
      retrieval: {
        mode: "lexical_fallback",
        semanticAvailable: false,
        fallbackReason: "semantic_retrieval_unavailable",
        embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      },
      providerFingerprint: null,
      costIds,
      auditTrace: {
        ...auditTrace,
        queryEmbeddingRequests: embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      }
    };
  }
}

/**
 * Renders a compile-time Chronicle protocol constant as a SQL literal. Values are
 * whitelisted rather than interpolated blindly so no unchecked text can reach a query.
 */
/**
 * Legacy retrieval used to add every turn memory for chronological coverage, so a 100-turn
 * campaign put 100 Chronicle entries in the prompt and only the token budget trimmed them.
 * That crowds out the relevance-selected entries and makes the prompt grow with campaign
 * length. Coverage is kept, but as a deterministic evenly-spaced sample anchored on the most
 * recent turns, so early, middle, and late history all survive within a bounded size.
 */
const LEGACY_CHRONOLOGICAL_COVERAGE_LIMIT = 32;

function chronologicalCoverage<T>(turnMemories: readonly T[]): readonly T[] {
  if (turnMemories.length <= LEGACY_CHRONOLOGICAL_COVERAGE_LIMIT) return turnMemories;
  const selectedIndexes = new Set<number>();
  const last = turnMemories.length - 1;
  for (let step = 0; step < LEGACY_CHRONOLOGICAL_COVERAGE_LIMIT; step += 1) {
    selectedIndexes.add(Math.round(step * last / (LEGACY_CHRONOLOGICAL_COVERAGE_LIMIT - 1)));
  }
  return turnMemories.filter((_, index) => selectedIndexes.has(index));
}

function protocolLiteral(value: string): string {
  if (!/^[a-z0-9][a-z0-9_.:-]*$/u.test(value)) {
    throw new Error("Chronicle protocol constants must be safe lowercase identifiers.");
  }
  return `'${value}'`;
}

const CHUNK_PROTOCOL_LITERAL = protocolLiteral(CHRONICLE_CHUNK_PROTOCOL_VERSION);

const SANITIZED_SKIPPED_CHUNK_PREDICATE = `(chunk.embedding_status='skipped'
                   AND chunk.embedding_skip_reason IN (${
  CHRONICLE_CHUNK_SKIP_REASONS.map(protocolLiteral).join(",")
}))`;

/** A chunk is terminal when it carries a vector or any sanitized skip reason from the closed set. */
const TERMINAL_CHUNK_PREDICATE = `(chunk.embedding_status='embedded'
               OR ${SANITIZED_SKIPPED_CHUNK_PREDICATE})`;

async function resolveChunkEmbeddingIdentity(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  config: EmbeddingConfigRow | undefined,
  dependencies: ChronicleGenerationTransactionDependencies,
  resolution: ChronicleTransactionEmbeddingResolution,
): Promise<ChunkEmbeddingIdentity | null> {
  if (!config?.embedding_enabled || !config.embedding_provider_profile_id || !config.embedding_model) return null;
  if (resolution.status === "unconfigured") return null;
  const providerProfileId = resolution.providerProfileId;
  const provider = await dependencies.embeddings.load(client, {
    ownerUserId: scope.ownerUserId,
    providerProfileId,
    model: config.embedding_model
  });
  const prefixes = modelAwareEmbeddingPrefixes(
    config.embedding_model,
    config.embedding_document_prefix,
    config.embedding_query_prefix
  );
  const fingerprint = await dependencies.embeddings.fingerprint(provider, prefixes);
  const configuredDimensions = toSafeProviderConfiguration(provider.configuration).embeddingDimensions ?? null;
  const inferredDimensions = configuredDimensions === null
    ? await client.query<{ expected_dimensions: number | null }>(
      `SELECT CASE
         WHEN count(DISTINCT chunk.embedding_dimensions) = 1 THEN min(chunk.embedding_dimensions)
         ELSE NULL
       END AS expected_dimensions
         FROM chronicle_memory_chunks chunk
         JOIN chronicle_memories parent
           ON parent.id=chunk.parent_memory_id
          AND parent.owner_user_id=$1 AND parent.campaign_id=$2 AND parent.world_version_id=$3
          AND parent.content_hash=chunk.parent_content_hash
        WHERE chunk.owner_user_id=$1 AND chunk.campaign_id=$2 AND chunk.world_version_id=$3
          AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
          AND $6::integer IS NULL
          AND ${CHRONICLE_READINESS_EMBEDDING_IDENTITY_SQL}
          AND chunk.embedding_dimensions IS NOT NULL`,
      [scope.ownerUserId, scope.campaignId, scope.worldVersionId, providerProfileId,
        config.embedding_model, null, fingerprint]
    )
    : null;
  const dimensions = configuredDimensions
    ?? inferredDimensions?.rows[0]?.expected_dimensions
    ?? null;
  return {
    providerProfileId,
    model: config.embedding_model,
    fingerprint,
    dimensions,
    provider,
    prefixes,
    auditTrace: auditTraceFromResolution(resolution)
  };
}

async function chunkIndexReady(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  identity: ChunkEmbeddingIdentity,
): Promise<boolean> {
  const result = await client.query<{ chunk_index_ready: boolean }>(
    `WITH current_parents AS MATERIALIZED (
       SELECT parent.id,parent.content_hash
         FROM chronicle_memories parent
        WHERE parent.owner_user_id = $1 AND parent.campaign_id = $2 AND parent.world_version_id = $3
     ), latest_job AS (
       SELECT status FROM chronicle_chunk_jobs
        WHERE owner_user_id = $1 AND campaign_id = $2
        ORDER BY updated_at DESC,id DESC LIMIT 1
     ), compatible_dimension AS (
       SELECT CASE
         WHEN $6::integer IS NOT NULL THEN $6::integer
         WHEN count(DISTINCT chunk.embedding_dimensions) = 1 THEN min(chunk.embedding_dimensions)
         ELSE NULL
       END AS expected_dimensions
         FROM chronicle_memory_chunks chunk
         JOIN current_parents parent ON parent.id=chunk.parent_memory_id
          AND parent.content_hash=chunk.parent_content_hash
        WHERE chunk.owner_user_id = $1 AND chunk.campaign_id = $2 AND chunk.world_version_id = $3
          AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
          AND ${CHRONICLE_READINESS_EMBEDDING_IDENTITY_SQL}
     )
     SELECT (
       (SELECT expected_dimensions IS NOT NULL FROM compatible_dimension)
       AND
       EXISTS (
         SELECT 1 FROM chronicle_memory_chunks chunk
         JOIN current_parents parent ON parent.id=chunk.parent_memory_id
          AND parent.content_hash=chunk.parent_content_hash
        WHERE chunk.owner_user_id = $1 AND chunk.campaign_id = $2 AND chunk.world_version_id = $3
          AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
          AND ${CHRONICLE_READINESS_COMPATIBLE_EMBEDDING_SQL}
       )
       AND NOT EXISTS (
         SELECT 1 FROM current_parents parent
          WHERE NOT EXISTS (
            SELECT 1 FROM chronicle_memory_chunks chunk
             WHERE chunk.parent_memory_id=parent.id AND chunk.parent_content_hash=parent.content_hash
               AND chunk.owner_user_id = $1 AND chunk.campaign_id = $2 AND chunk.world_version_id = $3
               AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
               AND (${CHRONICLE_READINESS_COMPATIBLE_EMBEDDING_SQL}
                    OR ${SANITIZED_SKIPPED_CHUNK_PREDICATE})
          )
       )
       AND NOT EXISTS (
         SELECT 1 FROM chronicle_memory_chunks chunk
         JOIN current_parents parent ON parent.id=chunk.parent_memory_id
          AND parent.content_hash=chunk.parent_content_hash
        WHERE chunk.owner_user_id = $1 AND chunk.campaign_id = $2 AND chunk.world_version_id = $3
          AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
          AND NOT (${CHRONICLE_READINESS_COMPATIBLE_EMBEDDING_SQL}
                   OR ${SANITIZED_SKIPPED_CHUNK_PREDICATE})
       )
       AND COALESCE((SELECT status='completed' FROM latest_job),true)
     ) AS chunk_index_ready`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, identity.providerProfileId,
      identity.model, identity.dimensions, identity.fingerprint]
  );
  return result.rows[0]?.chunk_index_ready === true;
}

function authorizedChunkCte(exclusions?: Readonly<{ turnParameter: number; factParameter: number }>): string {
  const excludedSources = exclusions ? `
          AND (parent.turn_id IS NULL OR NOT (parent.turn_id::text = ANY($${exclusions.turnParameter}::text[])))
          AND NOT (parent.memory_kind='canonical_fact' AND parent.id::text = ANY($${exclusions.factParameter}::text[]))` : "";
  return `authorized AS MATERIALIZED (
       SELECT chunk.id AS candidate_id,chunk.parent_memory_id,
              parent.turn_id AS parent_turn_id,parent.memory_kind AS parent_memory_kind,
              parent.ordinal AS parent_ordinal,parent.content AS parent_content,
              parent.token_estimate AS parent_token_estimate,parent.importance AS parent_importance,
              parent.entities AS parent_entities,parent.entity_ids AS parent_entity_ids,
              parent.metadata AS parent_metadata,chunk.chunk_ordinal,chunk.chunk_kind,
              chunk.content AS chunk_content,chunk.metadata AS chunk_metadata,
              chunk.entities,chunk.entity_ids,chunk.search_document,chunk.embedding,
              chunk.embedding_status,chunk.embedding_provider_profile_id,chunk.embedding_model,
              chunk.embedding_dimensions,chunk.embedding_protocol_version,
              chunk.embedding_provider_fingerprint,chunk.embedding_content_hash,chunk.content_hash,
              true AS active_fact
         FROM chronicle_memory_chunks chunk
         JOIN chronicle_memories parent
           ON parent.id=chunk.parent_memory_id
          AND parent.owner_user_id = $1 AND parent.campaign_id = $2 AND parent.world_version_id = $3
          AND parent.content_hash=chunk.parent_content_hash
        WHERE chunk.owner_user_id = $1 AND chunk.campaign_id = $2 AND chunk.world_version_id = $3
          AND chunk.chunking_protocol_version=${CHUNK_PROTOCOL_LITERAL}
          AND ${TERMINAL_CHUNK_PREDICATE}
          AND ($4::integer IS NULL OR parent.ordinal <= $4::integer)
          ${excludedSources}
          AND ($4::integer IS NULL OR parent.memory_kind NOT IN ('legacy_summary','canonical_fact'))
          AND (parent.memory_kind <> 'canonical_fact' OR CASE WHEN jsonb_typeof(parent.metadata->'structuredFactIds')='array'
             AND $4::integer IS NULL THEN
              jsonb_array_length(parent.metadata->'structuredFactIds')>0
              AND NOT EXISTS (
                SELECT 1
                  FROM jsonb_array_elements_text(parent.metadata->'structuredFactIds') fact_id(value)
                  LEFT JOIN campaign_canonical_facts fact
                    ON fact.id::text=fact_id.value
                   AND fact.owner_user_id = $1 AND fact.campaign_id = $2 AND fact.world_version_id = $3
                 WHERE fact.id IS NULL OR fact.valid_until_turn IS NOT NULL
              )
            ELSE false
          END)
     )`;
}

function rankCandidate(row: ChunkCandidateRow): ChronicleRankCandidate {
  return {
    candidateId: row.candidate_id,
    parentMemoryId: row.parent_memory_id,
    parentTurnId: row.parent_turn_id,
    parentOrdinal: row.parent_ordinal,
    memoryKind: row.parent_memory_kind,
    activeFact: row.active_fact
  };
}

type ChunkRankRequest = Readonly<{
  signal: ChronicleRankSignal;
  variant: ChronicleQueryVariant;
  query?: string;
  entityIds?: readonly string[];
  /** The direction's parts, for `ledTurnIds`. */
  queries?: readonly string[];
  ledTurnIds?: readonly string[];
  vector?: readonly number[];
  providerProfileId?: string;
  model?: string;
  fingerprint?: string;
  temporalAnchor?: number;
}>;

type ChunkRankResult = Readonly<{
  request: ChunkRankRequest;
  rows: readonly ChunkCandidateRow[];
}>;

const CHUNK_RANK_RESULT_COLUMNS = `candidate_id,parent_memory_id,parent_turn_id,parent_memory_kind,parent_ordinal,
            parent_content,parent_token_estimate,parent_importance,parent_entities,parent_entity_ids,parent_metadata,
            chunk_ordinal,chunk_kind,chunk_content,chunk_metadata,active_fact`;

function storeChunkRankRows(
  requests: readonly ChunkRankRequest[],
  rows: readonly BatchedChunkCandidateRow[],
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): void {
  requests.forEach((request, requestOrdinal) => {
    const requestRows = rows.filter((row) => Number(row.request_ordinal) === requestOrdinal)
      .sort((left, right) => Number(left.signal_rank) - Number(right.signal_rank)
        || compareDeterministically(left.parent_memory_id, right.parent_memory_id)
        || compareDeterministically(left.candidate_id, right.candidate_id));
    results.set(request, requestRows);
  });
}

function semanticRankCompatibilitySql(
  providerProfileParameter: number,
  modelParameter: number,
  dimensionsParameter: number,
  fingerprintParameter: number,
): string {
  return CHRONICLE_RANK_COMPATIBLE_EMBEDDING_SQL
    .replaceAll("$9", `$${fingerprintParameter}`)
    .replaceAll("$8", `$${dimensionsParameter}`)
    .replaceAll("$7", `$${modelParameter}`)
    .replaceAll("$6", `$${providerProfileParameter}`);
}

async function loadSemanticRankFamily(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  requests: readonly ChunkRankRequest[],
  candidateLimit: number,
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): Promise<void> {
  if (!requests.length) return;
  const requestValuesSql = requests.map((_request, index) => {
    const variantParameter = 5 + index * 2;
    return `(${index}::integer,$${variantParameter}::text,$${variantParameter + 1}::vector)`;
  }).join(",");
  const providerProfileParameter = 5 + requests.length * 2;
  const modelParameter = providerProfileParameter + 1;
  const dimensionsParameter = modelParameter + 1;
  const fingerprintParameter = dimensionsParameter + 1;
  const limitParameter = fingerprintParameter + 1;
  const exclusions = scope.generationExclusions
    ? { turnParameter: limitParameter + 1, factParameter: limitParameter + 2 }
    : undefined;
  const identity = requests[0]!;
  const values: unknown[] = [
    scope.ownerUserId,
    scope.campaignId,
    scope.worldVersionId,
    scope.request.throughTurnNumber ?? null,
    ...requests.flatMap((request) => [request.variant.kind, vectorLiteral(request.vector ?? [])]),
    identity.providerProfileId,
    identity.model,
    identity.vector?.length ?? 0,
    identity.fingerprint,
    candidateLimit,
    ...(exclusions ? [[...scope.generationExclusions!.recentTurnIds], [...scope.generationExclusions!.protectedFactIds]] : [])
  ];
  const result = await client.query<BatchedChunkCandidateRow>(
    `/* chronicle_rank_batch:semantic */
     WITH ${authorizedChunkCte(exclusions)},
     request_variants(request_ordinal,variant_kind,query_vector) AS (VALUES ${requestValuesSql})
     SELECT request.request_ordinal,candidate.signal_rank,${CHUNK_RANK_RESULT_COLUMNS}
       FROM request_variants request
       CROSS JOIN LATERAL (
         SELECT authorized.*,
                row_number() OVER (
                  ORDER BY embedding <=> request.query_vector,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized
          WHERE ${semanticRankCompatibilitySql(
            providerProfileParameter, modelParameter, dimensionsParameter, fingerprintParameter
          )}
          ORDER BY embedding <=> request.query_vector,parent_memory_id,candidate_id
          LIMIT $${limitParameter}
       ) candidate
      ORDER BY request.request_ordinal,candidate.signal_rank,candidate.parent_memory_id,candidate.candidate_id`,
    values
  );
  storeChunkRankRows(requests, result.rows, results);
}

async function loadFullTextRankFamily(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  requests: readonly ChunkRankRequest[],
  candidateLimit: number,
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): Promise<void> {
  if (!requests.length) return;
  const requestValuesSql = requests.map((_request, index) => {
    const variantParameter = 5 + index * 2;
    return `(${index}::integer,$${variantParameter}::text,$${variantParameter + 1}::text)`;
  }).join(",");
  const limitParameter = 5 + requests.length * 2;
  const exclusions = scope.generationExclusions
    ? { turnParameter: limitParameter + 1, factParameter: limitParameter + 2 }
    : undefined;
  const result = await client.query<BatchedChunkCandidateRow>(
    `/* chronicle_rank_batch:full_text */
     WITH ${authorizedChunkCte(exclusions)},
     request_variants(request_ordinal,variant_kind,query_text) AS (VALUES ${requestValuesSql}),
     lexical_documents AS MATERIALIZED (
       SELECT candidate_id AS id,search_document AS document FROM authorized
     ), ${weightedLexicalScoreCtes({ source: "lexical_documents",
       fragments: "SELECT request_ordinal AS fragment_ordinal,query_text AS fragment FROM request_variants" })},
     -- Choose the best rows before joining back. A plain join lets the planner repeat this ranking for every chunk.
     best AS MATERIALIZED (
       SELECT request.request_ordinal,candidate.id,candidate.signal_rank
         FROM request_variants request
         CROSS JOIN LATERAL (
           SELECT id,row_number() OVER (ORDER BY score DESC,id) AS signal_rank
             FROM lexical_scores WHERE fragment_ordinal=request.request_ordinal
            ORDER BY score DESC,id LIMIT $${limitParameter}
         ) candidate
     )
     SELECT best.request_ordinal,best.signal_rank,${CHUNK_RANK_RESULT_COLUMNS}
       FROM best JOIN authorized ON authorized.candidate_id=best.id
      ORDER BY best.request_ordinal,best.signal_rank`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber ?? null,
      ...requests.flatMap((request) => [request.variant.kind, request.query?.trim() ?? ""]), candidateLimit,
      ...(exclusions ? [[...scope.generationExclusions!.recentTurnIds], [...scope.generationExclusions!.protectedFactIds]] : [])]
  );
  storeChunkRankRows(requests, result.rows, results);
}

async function loadEntityRankFamily(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  requests: readonly ChunkRankRequest[],
  candidateLimit: number,
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): Promise<void> {
  if (!requests.length) return;
  const requestValuesSql = requests.map((_request, index) => {
    const variantParameter = 5 + index * 2;
    return `(${index}::integer,$${variantParameter}::text,$${variantParameter + 1}::text[])`;
  }).join(",");
  const limitParameter = 5 + requests.length * 2;
  const exclusions = scope.generationExclusions
    ? { turnParameter: limitParameter + 1, factParameter: limitParameter + 2 }
    : undefined;
  const result = await client.query<BatchedChunkCandidateRow>(
    `/* chronicle_rank_batch:entity */
     WITH ${authorizedChunkCte(exclusions)},
     request_variants(request_ordinal,variant_kind,entity_ids) AS (VALUES ${requestValuesSql})
     SELECT request.request_ordinal,candidate.signal_rank,${CHUNK_RANK_RESULT_COLUMNS}
       FROM request_variants request
       CROSS JOIN LATERAL (
         SELECT authorized.*,
                row_number() OVER (
                  ORDER BY cardinality(ARRAY(
                    SELECT unnest(authorized.entity_ids) INTERSECT SELECT unnest(request.entity_ids)
                  )) DESC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized
          WHERE authorized.entity_ids && request.entity_ids
          ORDER BY cardinality(ARRAY(
            SELECT unnest(authorized.entity_ids) INTERSECT SELECT unnest(request.entity_ids)
          )) DESC,parent_memory_id,candidate_id
          LIMIT $${limitParameter}
       ) candidate
      ORDER BY request.request_ordinal,candidate.signal_rank,candidate.parent_memory_id,candidate.candidate_id`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber ?? null,
      ...requests.flatMap((request) => [request.variant.kind, [...(request.entityIds ?? [])]]), candidateLimit,
      ...(exclusions ? [[...scope.generationExclusions!.recentTurnIds], [...scope.generationExclusions!.protectedFactIds]] : [])]
  );
  storeChunkRankRows(requests, result.rows, results);
}

/**
 * Passages of the turns a named character led, best keyword match for the direction first. Such a turn calls them "you", so it
 * does not carry their entity id. The list has its own limit: passages that only name the character cannot push these out.
 */
async function loadLedRankFamily(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  request: ChunkRankRequest | undefined,
  candidateLimit: number,
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): Promise<void> {
  if (!request) return;
  const exclusions = scope.generationExclusions ? { turnParameter: 8, factParameter: 9 } : undefined;
  const result = await client.query<BatchedChunkCandidateRow>(
    `/* chronicle_rank_batch:led */
     WITH ${authorizedChunkCte(exclusions)},
     lexical_documents AS MATERIALIZED (
       SELECT candidate_id AS id,search_document AS document FROM authorized
     ), ${weightedLexicalScoreCtes({ source: "lexical_documents",
       fragments: "SELECT ordinality AS fragment_ordinal,value AS fragment FROM unnest($5::text[]) WITH ORDINALITY bounded(value,ordinality)" })},
     led AS MATERIALIZED (
       SELECT candidate_id AS id FROM authorized WHERE parent_memory_kind='turn_fiction' AND parent_turn_id=ANY($6::uuid[])
     ), best AS MATERIALIZED (
       SELECT id,row_number() OVER (ORDER BY score DESC,id) AS signal_rank
         FROM lexical_best JOIN led USING (id) WHERE score>0
        ORDER BY score DESC,id LIMIT $7
     )
     SELECT 0 AS request_ordinal,best.signal_rank,${CHUNK_RANK_RESULT_COLUMNS}
       FROM best JOIN authorized ON authorized.candidate_id=best.id
      ORDER BY best.signal_rank`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber ?? null,
      [...(request.queries ?? [])], [...request.ledTurnIds!], candidateLimit,
      ...(exclusions ? [[...scope.generationExclusions!.recentTurnIds], [...scope.generationExclusions!.protectedFactIds]] : [])]
  );
  storeChunkRankRows([request], result.rows, results);
}

async function loadStaticRankFamily(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  requests: readonly ChunkRankRequest[],
  candidateLimit: number,
  results: Map<ChunkRankRequest, readonly ChunkCandidateRow[]>,
): Promise<void> {
  if (!requests.length) return;
  const temporalAnchor = requests.find((request) => request.signal === "temporal")?.temporalAnchor;
  const nextParameter = temporalAnchor === undefined ? 6 : 7;
  const exclusions = scope.generationExclusions ? { turnParameter: nextParameter, factParameter: nextParameter + 1 } : undefined;
  const result = await client.query<BatchedChunkCandidateRow>(
    `/* chronicle_rank_batch:static */
     WITH ${authorizedChunkCte(exclusions)}, ranked AS (
       SELECT 0::integer AS request_ordinal,candidate.* FROM LATERAL (
         SELECT authorized.*,row_number() OVER (
                  ORDER BY parent_ordinal DESC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized
          ORDER BY parent_ordinal DESC,parent_memory_id,candidate_id LIMIT $5
       ) candidate
       UNION ALL
       SELECT 1::integer AS request_ordinal,candidate.* FROM LATERAL (
         SELECT authorized.*,row_number() OVER (
                  ORDER BY parent_ordinal ASC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized
          ORDER BY parent_ordinal ASC,parent_memory_id,candidate_id LIMIT $5
       ) candidate
       UNION ALL
       SELECT 2::integer AS request_ordinal,candidate.* FROM LATERAL (
         SELECT authorized.*,row_number() OVER (
                  ORDER BY parent_importance DESC,parent_ordinal DESC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized WHERE parent_memory_kind<>'turn_fiction'
          ORDER BY parent_importance DESC,parent_ordinal DESC,parent_memory_id,candidate_id LIMIT $5
       ) candidate
       UNION ALL
       SELECT 3::integer AS request_ordinal,candidate.* FROM LATERAL (
         SELECT authorized.*,row_number() OVER (
                  ORDER BY CASE parent_memory_kind
                    WHEN 'canonical_fact' THEN 0 WHEN 'open_thread' THEN 1 WHEN 'campaign_summary' THEN 2
                    WHEN 'turn_fiction' THEN 3 ELSE 4 END,parent_ordinal DESC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized WHERE parent_memory_kind<>'turn_fiction'
          ORDER BY CASE parent_memory_kind
            WHEN 'canonical_fact' THEN 0 WHEN 'open_thread' THEN 1 WHEN 'campaign_summary' THEN 2
            WHEN 'turn_fiction' THEN 3 ELSE 4 END,parent_ordinal DESC,parent_memory_id,candidate_id LIMIT $5
       ) candidate
       ${temporalAnchor === undefined ? "" : `UNION ALL
       SELECT 4::integer AS request_ordinal,candidate.* FROM LATERAL (
         SELECT authorized.*,row_number() OVER (
                  ORDER BY abs(parent_ordinal-$6::integer),parent_ordinal DESC,parent_memory_id,candidate_id
                ) AS signal_rank
           FROM authorized
          ORDER BY abs(parent_ordinal-$6::integer),parent_ordinal DESC,parent_memory_id,candidate_id LIMIT $5
       ) candidate`}
     )
     SELECT request_ordinal,signal_rank,${CHUNK_RANK_RESULT_COLUMNS}
       FROM ranked
      ORDER BY request_ordinal,signal_rank,parent_memory_id,candidate_id`,
    [scope.ownerUserId, scope.campaignId, scope.worldVersionId, scope.request.throughTurnNumber ?? null,
      candidateLimit, ...(temporalAnchor === undefined ? [] : [temporalAnchor]),
      ...(exclusions ? [[...scope.generationExclusions!.recentTurnIds], [...scope.generationExclusions!.protectedFactIds]] : [])]
  );
  storeChunkRankRows(requests, result.rows, results);
}

async function loadAuthorizedChunkRanks(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  requests: readonly ChunkRankRequest[],
  candidateLimit: number,
): Promise<readonly ChunkRankResult[]> {
  const results = new Map<ChunkRankRequest, readonly ChunkCandidateRow[]>();
  await loadSemanticRankFamily(
    client, scope, requests.filter((value) => value.signal === "semantic"), candidateLimit, results
  );
  await loadFullTextRankFamily(
    client, scope, requests.filter((value) => value.signal === "full_text"), candidateLimit, results
  );
  await loadEntityRankFamily(
    client, scope, requests.filter((value) => value.signal === "entity" && !value.ledTurnIds), candidateLimit, results
  );
  await loadLedRankFamily(client, scope, requests.find((value) => value.ledTurnIds), candidateLimit, results);
  await loadStaticRankFamily(
    client,
    scope,
    requests.filter((value) => !["semantic", "full_text", "entity"].includes(value.signal)),
    candidateLimit,
    results
  );
  return requests.map((request) => ({ request, rows: results.get(request) ?? [] }));
}

function aliasAttestedByMemories(
  entity: EntityReference,
  alias: string,
  memories: readonly ContextMemoryRow[],
): boolean {
  const aliasKey = normalizeEntityTerm(alias);
  const aliasOnlyReference: EntityReference = { ...entity, displayName: alias, aliases: [alias] };
  return memories.some((memory) => (
    memory.entities.some((term) => normalizeEntityTerm(term) === aliasKey)
    || matchEntityReferences(memory.content, [aliasOnlyReference]).length > 0
  ));
}

function cutoffSafeEntityCatalog(
  catalog: readonly EntityReference[],
  memories: readonly ContextMemoryRow[],
  throughTurnNumber: number | undefined,
): readonly EntityReference[] {
  if (throughTurnNumber === undefined) return catalog;
  return catalog.flatMap((entity) => {
    if (entity.source === "world" || entity.source === "campaign") return [entity];
    const aliases = entity.aliases.filter((alias) => aliasAttestedByMemories(entity, alias, memories));
    if (!aliases.length) return [];
    const displayName = aliases.some((alias) => normalizeEntityTerm(alias) === normalizeEntityTerm(entity.displayName))
      ? entity.displayName
      : aliases[0]!;
    return [{ ...entity, displayName, aliases }];
  });
}

function chunkQueryPlanInput(
  scope: ChronicleRetrievalScope,
  memories: readonly ContextMemoryRow[],
  entityCatalog: readonly EntityReference[],
  matchEquivalentIds: boolean,
) {
  const entityHints = matchEntityReferences(scope.request.query, entityCatalog).flatMap(({ entity, matchedAlias }) => {
    const authorizedMemories = memories.filter((memory) => memory.entity_ids.includes(entity.id)
      || (matchEquivalentIds && entity.equivalentIds?.some((id) => memory.entity_ids.includes(id))));
    if (!authorizedMemories.length) return [];
    const historicallyAttested = scope.request.throughTurnNumber === undefined
      || entity.source === "world" || entity.source === "campaign"
      || aliasAttestedByMemories(entity, matchedAlias, authorizedMemories);
    if (!historicallyAttested) return [];
    const catalogTerms = new Set([entity.displayName, ...entity.aliases]
      .map(normalizeEntityTerm));
    const terms = [...new Set(authorizedMemories.flatMap((memory) => memory.entities)
      .filter((term) => catalogTerms.has(normalizeEntityTerm(term))))]
      .sort(compareDeterministically);
    return terms.length === 0 ? [] : [{
      ordinal: Math.min(...authorizedMemories.map((memory) => memory.ordinal)),
      entityId: entity.id,
      terms
    }];
  });
  const historyCoverageProtocol = isHistoryCoverageContextProtocol(scope.storyMemoryPolicy?.contextProtocol);
  const input = {
    action: scope.request.query,
    ...(scope.request.throughTurnNumber === undefined ? {} : { throughTurnNumber: scope.request.throughTurnNumber }),
    entityHints,
    sceneHints: historyCoverageProtocol
      ? scope.capturedSceneNarration
        ? [{ ordinal: scope.request.throughTurnNumber ?? 0, content: sceneHintTail(scope.capturedSceneNarration, 1_000) }]
        : []
      : memories.filter((memory) => memory.memory_kind === "turn_fiction")
        .map((memory) => ({ ordinal: memory.ordinal, content: memory.content })),
    openThreadHints: memories.filter((memory) => memory.memory_kind === "open_thread")
      .map((memory) => ({ ordinal: memory.ordinal, content: memory.content }))
  };
  // Only an explicit ledger reference supplies a turn anchor. Fictional dates
  // and phrases such as "last winter" never become database ordinals.
  const turnMention = /\baccepted turn\s+(\d+)\b/iu.exec(scope.request.query);
  const turnNumber = turnMention ? Number(turnMention[1]) : null;
  return { ...input, ...(turnNumber !== null && Number.isSafeInteger(turnNumber)
    && scope.request.throughTurnNumber !== undefined && turnNumber <= scope.request.throughTurnNumber
    ? { temporalHint: { throughTurnNumber: turnNumber, label: turnMention![0] } } : {}) };
}

function plannedChunkQueries(scope: ChronicleRetrievalScope, memories: readonly ContextMemoryRow[], entityCatalog: readonly EntityReference[],
  matchEquivalentIds: boolean): readonly ChronicleQueryVariant[] {
  const input = chunkQueryPlanInput(scope, memories, entityCatalog, matchEquivalentIds);
  return scope.storyMemoryPolicy ? planBalancedChronicleQueries(input).variants : planChronicleQueries(input);
}

function contextMemoryFromChunk(row: ChunkCandidateRow): ContextMemoryRow {
  return {
    id: row.parent_memory_id,
    turn_id: row.parent_turn_id,
    memory_kind: row.parent_memory_kind,
    ordinal: row.parent_ordinal,
    content: row.parent_content,
    token_estimate: row.parent_token_estimate,
    importance: Number(row.parent_importance),
    entities: row.parent_entities,
    entity_ids: row.parent_entity_ids,
    metadata: row.parent_metadata,
    relevance: 0,
    lexicalRelevance: 0
  };
}

async function applyChunkedRankFusion(
  client: DatabaseClient,
  campaign: ContextCampaignRow,
  scope: ChronicleRetrievalScope,
  limits: ReturnType<typeof generationChronicleRetrievalLimits>,
  historyCoverage: boolean,
  memories: ContextMemoryRow[],
  entityCatalog: readonly EntityReference[],
  config: EmbeddingConfigRow,
  dependencies: ChronicleGenerationTransactionDependencies,
  diagnosticMode: RetrievalDiagnosticMode = "production",
  embeddingIdentity?: ChunkEmbeddingIdentity,
  useSavepoints = true,
  /** Present when several characters led the campaign's turns. The list holds the turns of the leaders that the direction names. */
  ledTurnIds?: readonly string[],
): Promise<ChunkedRankFusionResult> {
  const rankFusionProfile = scope.request.retrievalBudgetTokens === undefined
    ? dependencies.rankFusionProfile ?? CHRONICLE_RETRIEVAL_PROFILE_V2
    : generationRankFusionProfile(
      dependencies.rankFusionProfile ?? CHRONICLE_RETRIEVAL_PROFILE_V2,
      limits
    );
  const candidateLimit = Math.max(1, Math.floor(rankFusionProfile.candidateLimits.perSignal));
  const variants = plannedChunkQueries(scope, memories, entityCatalog, ledTurnIds !== undefined);
  const actionVariant: ChronicleQueryVariant = variants[0] ?? { kind: "action", query: "", entityIds: [] };
  const inputs: ChronicleRankInput[] = [];
  const candidateRows = new Map<string, ChunkCandidateRow>();
  const addRank = (
    signal: ChronicleRankSignal,
    variant: ChronicleQueryVariant,
    rows: readonly ChunkCandidateRow[],
  ): void => {
    rows.forEach((row) => candidateRows.set(row.candidate_id, row));
    inputs.push({ signal, variant: variant.kind, candidates: rows.map(rankCandidate),
      ...("variantId" in variant ? { variantId: variant.variantId } : {}) });
  };

  let semanticAvailable = false;
  let semanticFallbackReason: string | undefined;
  let effectiveQueryPrefix = "";
  let embeddedCandidates = 0;
  let providerFingerprint: string | null = null;
  let embeddingRequests = 0;
  let queryCacheHits = 0;
  let queryCacheMisses = 0;
  let auditTrace = embeddingIdentity?.auditTrace ?? emptyChronicleRetrievalAuditTrace();
  const costIds: string[] = [];
  if (!variants.length) {
    semanticFallbackReason = "empty_query";
  } else if (!config.embedding_enabled || !config.embedding_provider_profile_id || !config.embedding_model) {
    semanticFallbackReason = "semantic_not_configured";
  } else {
    const selectedProviderProfileId = config.embedding_provider_profile_id;
    try {
      const resolution = embeddingIdentity ? null : await dependencies.embeddings.resolve(client, {
        ownerUserId: scope.ownerUserId,
        campaignId: scope.campaignId,
        selectedProviderProfileId,
        model: config.embedding_model
      });
      if (resolution) auditTrace = auditTraceFromResolution(resolution);
      const providerProfileId = embeddingIdentity?.providerProfileId
        ?? (resolution?.status === "resolved" ? resolution.providerProfileId : null);
      if (!providerProfileId) {
        semanticFallbackReason = "provider_unavailable";
      } else {
        const providerScope = { ownerUserId: scope.ownerUserId, providerProfileId, model: config.embedding_model };
        const provider = embeddingIdentity?.provider ?? await dependencies.embeddings.load(client, providerScope);
        const prefixes = embeddingIdentity?.prefixes ?? modelAwareEmbeddingPrefixes(
          config.embedding_model, config.embedding_document_prefix, config.embedding_query_prefix
        );
        effectiveQueryPrefix = prefixes.queryPrefix;
        const fingerprint = embeddingIdentity?.fingerprint
          ?? await dependencies.embeddings.fingerprint(provider, prefixes);
        const expectedDimensions = embeddingIdentity?.dimensions
          ?? toSafeProviderConfiguration(provider.configuration).embeddingDimensions
          ?? null;
        providerFingerprint = fingerprint;
        const cache = queryCache(client, scope, dependencies, useSavepoints);
        const cacheKeys = variants.map((variant) => queryCacheKey(
          variant.query,
          providerProfileId,
          config.embedding_model,
          fingerprint,
          prefixes.queryPrefix,
          variant
        ));
        const queryVectors: Array<readonly number[] | null> = [];
        const missedIndexes: number[] = [];
        for (let index = 0; index < variants.length; index += 1) {
          const cachedVector = await cache.getQueryEmbedding(scope, cacheKeys[index]!);
          const vector = usableCachedQueryVector(cachedVector, expectedDimensions);
          queryVectors.push(vector);
          if (vector) {
            queryCacheHits += 1;
          } else {
            queryCacheMisses += 1;
            missedIndexes.push(index);
          }
        }
        if (missedIndexes.length > 0) {
          embeddingRequests = 1;
          const validVectors = await embedQueryBatch(client, scope, dependencies.embeddings, provider,
            missedIndexes.map((index) => `${prefixes.queryPrefix}${variants[index]!.query}`), expectedDimensions, costIds);
          for (let resultIndex = 0; resultIndex < missedIndexes.length; resultIndex += 1) {
            const variantIndex = missedIndexes[resultIndex]!;
            const vector = validVectors[resultIndex]!;
            queryVectors[variantIndex] = vector;
            await cache.putQueryEmbedding(scope, cacheKeys[variantIndex]!, vector);
          }
          auditTrace = { ...auditTrace, providerCallOutcome: "succeeded", queryEmbeddingRequests: embeddingRequests };
        }
        const semanticRequests: ChunkRankRequest[] = [];
        for (let index = 0; index < variants.length; index += 1) {
          const variant = variants[index]!;
          const vector = requireUsableQueryVector(queryVectors[index], expectedDimensions);
          semanticRequests.push({
            signal: "semantic",
            variant,
            vector,
            providerProfileId,
            model: config.embedding_model,
            fingerprint
          });
        }
        const semanticRanks = await loadAuthorizedChunkRanks(client, scope, semanticRequests, candidateLimit);
        if (diagnosticMode === "production") {
          await dependencies.embeddings.recordHealth(client, providerScope, true);
        }
        semanticRanks.forEach(({ request, rows }) => {
          embeddedCandidates += rows.length;
          addRank(request.signal, request.variant, rows);
        });
        if (embeddedCandidates > 0) {
          semanticAvailable = true;
        } else {
          semanticFallbackReason = "incompatible_chunk_embeddings";
        }
      }
    } catch (error) {
      semanticFallbackReason = "semantic_retrieval_unavailable";
      if (embeddingRequests > 0 && auditTrace.providerCallOutcome !== "succeeded") {
        auditTrace = { ...auditTrace, providerCallOutcome: "failed" };
      }
      if (diagnosticMode === "shadow") {
        try {
          dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_shadow_failed"), {
            campaignId: scope.campaignId,
            generationJobId: scope.costAttribution?.generationJobId ?? null,
            memoryOperation: "chronicle_retrieval_shadow",
            retrievalImplementation: "chunked_hybrid"
          });
        } catch {
          // Shadow diagnostics are best-effort and cannot affect production retrieval.
        }
      } else {
        try {
          dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_failed"), {
            campaignId: scope.campaignId,
            providerProfileId: selectedProviderProfileId,
            generationJobId: scope.costAttribution?.generationJobId ?? null,
            memoryOperation: scope.costAttribution?.operation ?? "context_preview_embedding"
          });
        } catch {
          // Diagnostics are best-effort; semantic failures must retain lexical fallback.
        }
        await dependencies.embeddings.recordHealth(client, {
          ownerUserId: scope.ownerUserId,
          providerProfileId: selectedProviderProfileId,
          model: config.embedding_model
        }, false, "chronicle_retrieval_failed").catch(() => undefined);
      }
    }
  }

  const legacyFallbackReason = diagnosticMode === "production" && [
    "provider_unavailable",
    "semantic_retrieval_unavailable",
    "incompatible_chunk_embeddings"
  ].includes(semanticFallbackReason ?? "")
    ? semanticFallbackReason
    : undefined;
  if (legacyFallbackReason) {
    return {
      retrieval: {
        implementation: "chunked_hybrid",
        mode: "lexical_fallback",
        semanticAvailable: false,
        fallbackReason: legacyFallbackReason,
        embeddedCandidates,
        rankedCandidates: 0,
        queryExpanded: variants.length > 1,
        effectiveQueryPrefix,
        embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      },
      selectedParentContent: new Map(),
      providerFingerprint,
      costIds,
      auditTrace: {
        ...auditTrace,
        queryEmbeddingRequests: embeddingRequests,
        queryCacheHits,
        queryCacheMisses
      },
      telemetryCandidates: [],
      legacyFallbackReason
    };
  }

  const temporalVariant = variants.find((variant) => variant.kind === "temporal_hint");
  const temporalAnchor = temporalVariant && "temporalHint" in temporalVariant
    ? temporalVariant.temporalHint?.throughTurnNumber : undefined;
  // Stored passages carry the id an entity had when they were written. Only this request needs the others.
  const equivalentIds = new Map(entityCatalog.map((entity) => [entity.id, entity.equivalentIds ?? []]));
  const storedEntityIds = (ids: readonly string[]) => ledTurnIds === undefined ? ids
    : [...new Set(ids.flatMap((id) => [id, ...equivalentIds.get(id) ?? []]))];
  const nonsemanticRequests: ChunkRankRequest[] = [
    ...variants.map((variant) => ({ signal: "full_text" as const, variant, query: variant.query })),
    ...variants.filter((variant) => variant.entityIds.length > 0)
      .map((variant) => ({ signal: "entity" as const, variant, entityIds: storedEntityIds(variant.entityIds) })),
    ...(ledTurnIds?.length && actionVariant.query ? [{ signal: "entity" as const, variant: actionVariant, ledTurnIds,
      queries: variants.filter((variant) => variant.kind === "action").map((variant) => variant.query) }] : []),
    { signal: "recency", variant: actionVariant },
    { signal: "chronology", variant: actionVariant },
    { signal: "importance", variant: actionVariant },
    { signal: "kind", variant: actionVariant },
    // Without a turn the player named, distance from the present only repeats the recency order.
    ...(temporalVariant && temporalAnchor !== undefined
      ? [{ signal: "temporal" as const, variant: temporalVariant, temporalAnchor }] : [])
  ];
  const nonsemanticRanks = await loadAuthorizedChunkRanks(client, scope, nonsemanticRequests, candidateLimit);
  nonsemanticRanks.forEach(({ request, rows }) => addRank(request.signal, request.variant, rows));

  const historicalCanonicalByCandidateId = new Map<string, ContextMemoryRow>(
    (scope.request.throughTurnNumber === undefined
      ? []
      : memories.filter((memory) => memory.memory_kind === "canonical_fact")
    ).map((memory) => [scope.storyMemoryPolicy ? memory.id : `historical-canonical:${memory.id}`, memory] as const)
  );
  const historicalCanonicalCandidates = [...historicalCanonicalByCandidateId.entries()].map(([candidateId, memory]) => ({
    candidateId,
    parentMemoryId: memory.id,
    parentTurnId: memory.turn_id,
    parentOrdinal: memory.ordinal,
    memoryKind: memory.memory_kind,
    activeFact: true
  }));
  const historicalRank = (
    signal: ChronicleRankSignal,
    candidates: readonly (typeof historicalCanonicalCandidates)[number][],
  ): void => {
    const variant = scope.storyMemoryPolicy && signal === "temporal" && temporalVariant ? temporalVariant : actionVariant;
    if (candidates.length) inputs.push({ signal, variant: variant.kind, candidates,
      ...("variantId" in variant ? { variantId: variant.variantId } : {}) });
  };
  historicalRank("full_text", [...historicalCanonicalCandidates]
    .filter((candidate) => Number(historicalCanonicalByCandidateId.get(candidate.candidateId)?.relevance) > 0)
    .sort((left, right) => Number(historicalCanonicalByCandidateId.get(right.candidateId)?.relevance)
      - Number(historicalCanonicalByCandidateId.get(left.candidateId)?.relevance)
      || right.parentOrdinal - left.parentOrdinal
      || compareDeterministically(left.candidateId, right.candidateId)));
  historicalRank("entity", historicalCanonicalCandidates
    .filter((candidate) => {
      const memory = historicalCanonicalByCandidateId.get(candidate.candidateId)!;
      return candidate.parentMemoryId !== "" && (scope.storyMemoryPolicy
        ? memory.metadata.historicalEntityMatch === true
        : memory.entity_ids.some((entityId) => actionVariant.entityIds.includes(entityId)));
    })
    .sort((left, right) => right.parentOrdinal - left.parentOrdinal
      || compareDeterministically(left.candidateId, right.candidateId)));
  historicalRank("recency", [...historicalCanonicalCandidates]
    .sort((left, right) => right.parentOrdinal - left.parentOrdinal
      || compareDeterministically(left.candidateId, right.candidateId)));
  if (temporalAnchor !== undefined) historicalRank("temporal", [...historicalCanonicalCandidates]
    .sort((left, right) => Math.abs(left.parentOrdinal - temporalAnchor)
      - Math.abs(right.parentOrdinal - temporalAnchor)
      || right.parentOrdinal - left.parentOrdinal
      || compareDeterministically(left.candidateId, right.candidateId)));

  const fused = fuseChronicleRanks(inputs, { ...rankFusionProfile,
    ...(scope.storyMemoryPolicy ? { rankAggregation: scope.storyMemoryPolicy.policy.rankAggregation } : {}) });
  const fusedRankByCandidateId = new Map<string, number>();
  let previousFusedScore: number | null = null;
  let currentFusedRank = 0;
  fused.forEach((candidate, index) => {
    if (previousFusedScore === null || candidate.score !== previousFusedScore) {
      currentFusedRank = index + 1;
    }
    fusedRankByCandidateId.set(candidate.candidateId, currentFusedRank);
    previousFusedScore = candidate.score;
  });
  const latestSceneParentMemoryId = memories.filter((memory) => memory.memory_kind === "turn_fiction")
    .sort((left, right) => left.ordinal - right.ordinal || compareDeterministically(left.id, right.id))
    .at(-1)?.id ?? null;
  const boundedParents = historyCoverage ? boundedHistoryCoverageParents(fused) : null;
  const selectionFused = boundedParents?.candidates ?? fused;
  // Vectors are only needed for the maximal-marginal-relevance penalty over fused candidates.
  // Selecting them inside every rank query rendered the whole campaign's vectors as text once
  // per signal per variant, which is what made retrieval latency grow with campaign length.
  const fusedCandidateIds = selectionFused
    .map((candidate) => candidate.candidateId)
    .filter((candidateId) => candidateRows.has(candidateId));
  const embeddingByCandidateId = new Map<string, readonly number[] | null>();
  if (fusedCandidateIds.length) {
    const vectors = await client.query<{ id: string; embedding: string | null }>(
      `SELECT id,embedding::text AS embedding
         FROM chronicle_memory_chunks
        WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3
          AND id=ANY($4::uuid[]) AND embedding IS NOT NULL`,
      [scope.ownerUserId, scope.campaignId, scope.worldVersionId, fusedCandidateIds]
    );
    for (const row of vectors.rows) embeddingByCandidateId.set(row.id, parseVector(row.embedding));
  }
  const verifiedNarrationSpansByParent = new Map<string, StorySourceSpan[]>();
  const parentContentById = new Map<string, string>();
  const verifiedNarrationProjectionByParent = new Map<string, string>();
  if (scope.storyMemoryPolicy?.policy.excerptPolicy === "verified_spans_v1") {
    for (const candidate of fused) {
      const row = candidateRows.get(candidate.candidateId);
      const certificate = row?.chunk_metadata?.sourceEvidence as StorySourceSpan | undefined;
      if (row?.chunk_kind !== "turn_narration" || !certificate
        || !verifyStoryEvidenceSpan(normalizeStoryEvidenceSource(row.parent_content), certificate, row.chunk_content)) continue;
      parentContentById.set(row.parent_memory_id, row.parent_content);
      const spans = verifiedNarrationSpansByParent.get(row.parent_memory_id) ?? [];
      spans.push(certificate);
      verifiedNarrationSpansByParent.set(row.parent_memory_id, spans);
    }
    for (const [parentMemoryId, spans] of verifiedNarrationSpansByParent) {
      const excerpt = selectVerifiedNarrativeExcerpt(
        normalizeStoryEvidenceSource(parentContentById.get(parentMemoryId) ?? ""),
        spans
      );
      if (excerpt) verifiedNarrationProjectionByParent.set(parentMemoryId, excerpt.content);
    }
  }
  const rankedChunkParents = selectionFused.flatMap((candidate, index) => {
    const row = candidateRows.get(candidate.candidateId);
    const verifiedNarrationProjection = row ? verifiedNarrationProjectionByParent.get(row.parent_memory_id) : undefined;
    return row ? [{
      candidateId: candidate.candidateId,
      parentMemoryId: candidate.parentMemoryId,
      parentTurnId: candidate.parentTurnId,
      ordinal: candidate.parentOrdinal,
      memoryKind: candidate.memoryKind,
      parentContent: row.parent_content,
      parentMetadata: row.parent_metadata,
      entities: row.parent_entities,
      entityIds: row.parent_entity_ids,
      chunkOrdinal: row.chunk_ordinal,
      chunkKind: row.chunk_kind,
      chunkContent: row.chunk_content,
      ...(verifiedNarrationProjection ? { tokenContent: verifiedNarrationProjection } : {}),
      embedding: embeddingByCandidateId.get(candidate.candidateId) ?? null,
      fusedRank: fusedRankByCandidateId.get(candidate.candidateId) ?? index + 1
    }] : [];
  });
  const historicalCanonicalParents = selectionFused.flatMap((candidate) => {
    const memory = historicalCanonicalByCandidateId.get(candidate.candidateId);
    return memory ? [{
      candidateId: candidate.candidateId,
      parentMemoryId: memory.id,
      parentTurnId: memory.turn_id,
      ordinal: memory.ordinal,
      memoryKind: memory.memory_kind,
      parentContent: memory.content,
      parentMetadata: memory.metadata,
      entities: memory.entities,
      entityIds: memory.entity_ids,
      chunkOrdinal: 0,
      chunkKind: "canonical_fact" as const,
      chunkContent: memory.content,
      embedding: null,
      fusedRank: fusedRankByCandidateId.get(candidate.candidateId) ?? 1
    }] : [];
  });
  const parentSelection = selectDiverseChronicleParents([
    ...rankedChunkParents,
    ...historicalCanonicalParents
  ], {
    ...rankFusionProfile.diversityPolicy,
    latestSceneParentMemoryId
  });
  const parentSelectionDiagnostics: ChronicleParentSelectionDiagnostics = boundedParents
    ? historyCoverageSelectionDiagnostics(parentSelection, boundedParents.distinctParentCount, selectionFused.length)
    : parentSelection.diagnostics;
  const selectedParentContent = new Map(parentSelection.parents.map((parent) => (
    [parent.parentMemoryId, parent.content] as const
  )));
  const selectedParentIds = new Set(selectedParentContent.keys());
  const selectedNarrativeSpans = new Map<string, StorySourceSpan[]>();
  if (scope.storyMemoryPolicy?.policy.excerptPolicy === "verified_spans_v1") {
    for (const candidate of fused) {
      const row = candidateRows.get(candidate.candidateId);
      if (!row || !selectedParentIds.has(row.parent_memory_id) || row.chunk_kind !== "turn_narration") continue;
      const certificate = row.chunk_metadata?.sourceEvidence as StorySourceSpan | undefined;
      const normalized = normalizeStoryEvidenceSource(row.parent_content);
      if (!certificate || !verifyStoryEvidenceSpan(normalized, certificate, row.chunk_content)) {
        if (!selectedNarrativeSpans.has(row.parent_memory_id)) selectedNarrativeSpans.set(row.parent_memory_id, []);
        continue;
      }
      const spans = selectedNarrativeSpans.get(row.parent_memory_id) ?? [];
      spans.push(certificate); selectedNarrativeSpans.set(row.parent_memory_id, spans);
    }
  }
  const maximumScore = fused[0]?.score ?? 0;
  const memoriesById = new Map(memories.map((memory) => [memory.id, memory]));
  for (const candidate of selectionFused) {
    if (!selectedParentIds.has(candidate.parentMemoryId)) continue;
    const row = candidateRows.get(candidate.candidateId);
    const historicalMemory = historicalCanonicalByCandidateId.get(candidate.candidateId);
    if (!row && !historicalMemory) continue;
    const memory = historicalMemory ?? memoriesById.get(candidate.parentMemoryId) ?? contextMemoryFromChunk(row!);
    const normalizedScore = maximumScore > 0 ? candidate.score / maximumScore : 0;
    const normalizedSignalScore = (signal: ChronicleRankSignal): number => maximumScore > 0
      ? candidate.contributions
        .filter((contribution) => contribution.signal === signal && contribution.counted !== false)
        .reduce((total, contribution) => total + contribution.score, 0) / maximumScore
      : 0;
    memory.relevance = Math.max(memory.relevance, normalizedScore);
    memory.lexicalRelevance = Math.max(memory.lexicalRelevance ?? 0, normalizedSignalScore("full_text"));
    if (semanticAvailable) {
      memory.semanticRelevance = Math.max(memory.semanticRelevance ?? 0, normalizedSignalScore("semantic"));
    }
    if (!memoriesById.has(memory.id)) {
      memories.push(memory);
      memoriesById.set(memory.id, memory);
    }
  }

  return {
    retrieval: {
      implementation: "chunked_hybrid",
      mode: semanticAvailable ? "hybrid" : [
        "semantic_retrieval_unavailable",
        "incompatible_chunk_embeddings"
      ].includes(semanticFallbackReason ?? "")
        ? "lexical_fallback"
        : "lexical",
      semanticAvailable,
      ...(semanticFallbackReason ? { fallbackReason: semanticFallbackReason } : {}),
      embeddedCandidates,
      rankedCandidates: fused.length,
      queryExpanded: variants.length > 1,
      effectiveQueryPrefix,
      embeddingRequests,
      queryCacheHits,
      queryCacheMisses,
      diversity: parentSelectionDiagnostics
    },
    selectedParentContent,
    selectionDiagnostics: parentSelectionDiagnostics,
    selectedNarrativeSpans,
    providerFingerprint,
    costIds,
    auditTrace: {
      ...auditTrace,
      queryEmbeddingRequests: embeddingRequests,
      queryCacheHits,
      queryCacheMisses
    },
    telemetryCandidates: rankedChunkParents.slice(0, CHRONICLE_TELEMETRY_CANDIDATE_LIMIT).map((candidate) => ({
      candidateId: candidate.candidateId,
      parentMemoryId: candidate.parentMemoryId,
      rank: candidate.fusedRank,
      reason: "fused_rank",
      tokenEstimate: Math.max(0, estimateTokens(candidate.parentContent)),
      selected: selectedParentIds.has(candidate.parentMemoryId)
    }))
  };
}

function cloneContextMemories(memories: readonly ContextMemoryRow[]): ContextMemoryRow[] {
  return memories.map((memory) => ({
    ...memory,
    entities: [...memory.entities],
    entity_ids: [...memory.entity_ids],
    metadata: { ...memory.metadata }
  }));
}

function retrievalFallbackCode(retrieval: Readonly<Record<string, unknown>>): string | null {
  return typeof retrieval.fallbackReason === "string" ? retrieval.fallbackReason : null;
}

function auditRetrievalFallbackCode(
  retrieval: Readonly<Record<string, unknown>>,
): ChronicleRetrievalAudit["fallbackCode"] {
  const value = retrievalFallbackCode(retrieval);
  return [
    "empty_query",
    "semantic_not_configured",
    "provider_unavailable",
    "semantic_retrieval_unavailable",
    "chunk_index_not_ready",
    "incompatible_chunk_embeddings"
  ].includes(value ?? "") ? value as ChronicleRetrievalAudit["fallbackCode"] : null;
}

function rankedMemoryTelemetryCandidates(
  memories: readonly ContextMemoryRow[],
  selectedParentIds?: ReadonlySet<string>,
): readonly ChronicleRetrievalCandidate[] {
  return [...memories]
    .sort((left, right) => (right.relevance - left.relevance)
      || (right.importance - left.importance)
      || (right.ordinal - left.ordinal)
      || compareDeterministically(left.id, right.id))
    .slice(0, 1_000)
    .map((memory, index) => ({
      candidateId: memory.id,
      parentMemoryId: memory.id,
      rank: index + 1,
      reason: "memory_rank",
      tokenEstimate: Math.max(0, memory.token_estimate),
      selected: selectedParentIds?.has(memory.id) ?? (memory.relevance > 0 && index < 16)
    }));
}

/**
 * Runs the common, scope-isolated retrieval and rank-fusion stage. Consumers
 * choose their own rendering policy after this point: the public preview
 * budgets and compresses, while provider generation keeps selected parents as
 * complete records.
 */
export async function loadChronicleRetrievalStage(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  dependencies: ChronicleGenerationTransactionDependencies,
  options: Readonly<{ useSavepoints?: boolean; generationCandidates?: boolean }> = {},
): Promise<ChronicleRetrievalStage> {
  const useSavepoints = options.useSavepoints ?? true;
  const limits = generationRetrievalLimits(scope, options.generationCandidates === true);
  const historyCoverage = limits.maximumParentTokens !== undefined;
  const campaign = await loadContextCampaign(client, scope);
  // Preview is always a sanitized retrieval projection. Complete corrected
  // authority belongs exclusively to loadPostgresChronicleGenerationContext.
  const currentContinuity: CurrentContinuity | null = null;
  const cast = scope.castSnapshot ? castGenerationSnapshotSchema.parse(scope.castSnapshot) : undefined;
  if (cast && (!scope.storyMemoryPolicy?.castContext || cast.scope.ownerUserId !== scope.ownerUserId
    || cast.scope.campaignId !== scope.campaignId || cast.worldVersionId !== scope.worldVersionId
    || cast.boundary.turnNumber !== scope.request.throughTurnNumber)) throw new Error("Captured cast does not match retrieval scope.");
  // Narration calls the leader of a turn "you". When several characters have led, a named character is also found in the turns they
  // led. With one leader this stays off, and every query is the same as without a chosen character.
  const readLeaders = async () => {
    if (!cast || !scope.pointOfViewCharacterId || !isPointOfViewContextProtocol(scope.storyMemoryPolicy?.contextProtocol)) return undefined;
    const turns = await readTurnLeaders(client, { ownerUserId: scope.ownerUserId, campaignId: scope.campaignId }, cast.boundary.turnNumber);
    return turns.othersLed(scope.pointOfViewCharacterId) ? turns : undefined;
  };
  const leaders = await readLeaders();
  const completeEntityCatalog = buildChronicleEntityCatalog({
    worldContent: campaign.world_content,
    characterSnapshot: campaign.character_snapshot,
    characterProfile: campaign.character_profile,
    // Ignored cards still participate in ambiguity; ignoring is not identity deletion.
    ...(cast ? { campaignCharacters: cast.characters, worldVersionId: cast.worldVersionId } : {}),
    ...(leaders ? { includeStartingCharacter: true, snapshotIsStartingCharacter: true } : {})
  });
  const ledTurnIds = leaders ? leaders.ledTurnIds(matchEntityReferences(scope.request.query, completeEntityCatalog)
    .flatMap(({ entity }) => [entity.id, ...entity.equivalentIds ?? []])
    .flatMap((id) => id.startsWith("campaign:") ? [id.slice("campaign:".length)] : [])) : [];
  let entityCatalog: readonly EntityReference[] = completeEntityCatalog;
  let entityExpandedQuery: string;
  let queryEntityIds: string[];
  let memories: ContextMemoryRow[];
  if (scope.request.throughTurnNumber !== undefined
    && completeEntityCatalog.some((entity) => entity.source === "character")) {
    const immutableWorldCatalog = completeEntityCatalog.filter((entity) => entity.source === "world");
    const preliminaryQuery = expandEntityQuery(scope.request.query, immutableWorldCatalog);
    const preliminaryEntityIds = matchEntityReferences(scope.request.query, immutableWorldCatalog)
      .map((match) => match.entity.id);
    const cutoffMemories = await loadContextMemories(client, scope, limits, preliminaryQuery, preliminaryEntityIds, immutableWorldCatalog);
    entityCatalog = cutoffSafeEntityCatalog(
      completeEntityCatalog,
      cutoffMemories,
      scope.request.throughTurnNumber
    );
    entityExpandedQuery = expandEntityQuery(scope.request.query, entityCatalog);
    queryEntityIds = matchEntityReferences(scope.request.query, entityCatalog).flatMap(({ entity }) => [entity.id, ...(entity.equivalentIds ?? [])]);
    memories = await loadContextMemories(client, scope, limits, entityExpandedQuery, queryEntityIds, entityCatalog, ledTurnIds);
  } else {
    entityExpandedQuery = expandEntityQuery(scope.request.query, entityCatalog);
    queryEntityIds = matchEntityReferences(scope.request.query, entityCatalog).flatMap(({ entity }) => [entity.id, ...(entity.equivalentIds ?? [])]);
    memories = await loadContextMemories(client, scope, limits, entityExpandedQuery, queryEntityIds, entityCatalog, ledTurnIds);
  }
  if (cast) {
    // Rebuild only this private retrieval projection when persisted metadata is behind.
    // The captured catalog cannot grant authority or change accepted source text.
    memories = memories.map((memory) => {
      const metadata = resolveEntityMetadata(memory.content, entityCatalog);
      return { ...memory, entity_ids: [...new Set([...memory.entity_ids.filter((id) => !id.startsWith("campaign:")), ...metadata.entityIds])],
        entities: [...new Set([...memory.entities, ...metadata.entities])] };
    });
  }
  // These IDs come from the exact v5 reservation against captured authority.
  // Remove only matching turn parents and verified fact parents before rank
  // fusion/diversity applies its finite guards; omitted recents and unrelated
  // fact siblings remain eligible to replenish the candidate pool.
  if (options.generationCandidates && scope.generationExclusions) {
    const excludedTurnIds = new Set(scope.generationExclusions.recentTurnIds);
    const excludedFactIds = new Set(scope.generationExclusions.protectedFactIds);
    memories = memories.filter((memory) => !(memory.turn_id && excludedTurnIds.has(memory.turn_id))
      && !(memory.memory_kind === "canonical_fact" && excludedFactIds.has(memory.id)));
  }
  // Count only the already owner/campaign/world-version/cutoff-filtered rows.
  // This safe aggregate lets callers verify scope eligibility without exposing
  // candidate IDs, content, entity names, or provider diagnostics.
  const scopeEligibleCandidates = memories.length;
  const queryPlan = scope.storyMemoryPolicy ? planBalancedChronicleQueries(chunkQueryPlanInput(scope, memories, entityCatalog, leaders !== undefined)) : null;
  const latestHint = memories.filter((memory) => memory.memory_kind === "turn_fiction").at(-1)?.content ?? "";
  const expandedQuery = queryPlan ? queryPlan.variants.map((variant) => variant.query).join("\n")
    : [entityExpandedQuery, truncateAtBoundary(latestHint, 1200)].filter(Boolean).join("\n");
  const config = await loadContextConfig(client, scope);
  const productionImplementation = config?.retrieval_implementation ?? "legacy_hybrid";
  const runShadowComparisons = Boolean(config?.retrieval_shadow_enabled && !options.generationCandidates);
  const executeLegacy = async (
    implementation: "lexical" | "legacy_hybrid",
    executionConfig: EmbeddingConfigRow | undefined,
    diagnosticMode: RetrievalDiagnosticMode = "production",
    expectedDimensionsOverride: number | null = null,
  ): Promise<RetrievalExecution> => {
    const executionMemories = cloneContextMemories(memories);
    const startedAt = performance.now();
    const result = await applyContextSemanticRelevance(
      client,
      scope, limits,
      expandedQuery,
      executionMemories,
      queryEntityIds,
      dependencies,
      executionConfig,
      diagnosticMode,
      implementation,
      expectedDimensionsOverride,
      useSavepoints,
      queryPlan?.variants,
      ledTurnIds
    );
    const selection = historyCoverage ? selectHistoryCoverageLegacyParents(
      executionMemories,
      dependencies.rankFusionProfile ?? CHRONICLE_RETRIEVAL_PROFILE_V2,
      limits
    ) : null;
    return {
      implementation,
      effectiveImplementation: "legacy_hybrid",
      memories: executionMemories,
      retrieval: {
        ...result.retrieval,
        implementation,
        ...(selection ? { diversity: selection.diagnostics satisfies ChronicleParentSelectionDiagnostics } : {})
      },
      selectedParentContent: selection ? new Map(selection.parents.map((parent) => [parent.parentMemoryId, parent.content] as const)) : null,
      ...(selection ? { selectionDiagnostics: selection.diagnostics } : {}),
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      providerFingerprint: result.providerFingerprint,
      costIds: result.costIds,
      auditTrace: result.auditTrace
    };
  };
  let chunkEmbeddingResolution: Promise<ChronicleTransactionEmbeddingResolution> | undefined;
  let chunkEmbeddingIdentity: Promise<ChunkEmbeddingIdentity | null> | undefined;
  let readyForChunked: boolean | undefined;
  const executeChunked = async (
    diagnosticMode: RetrievalDiagnosticMode = "production",
  ): Promise<RetrievalExecution> => {
    const startedAt = performance.now();
    const executeLegacyFallback = async (
      fallbackReason: string,
      executionConfig: EmbeddingConfigRow | undefined,
      priorCostIds: readonly string[] = [],
      priorFingerprint: string | null = null,
      priorAuditTrace: ChronicleRetrievalAuditTrace = emptyChronicleRetrievalAuditTrace(),
      expectedDimensionsOverride: number | null = null,
    ): Promise<RetrievalExecution> => {
      const legacy = await executeLegacy(
        "legacy_hybrid",
        executionConfig,
        diagnosticMode,
        expectedDimensionsOverride
      );
      return {
        ...legacy,
        implementation: "chunked_hybrid",
        effectiveImplementation: "legacy_hybrid",
        retrieval: {
          ...legacy.retrieval,
          implementation: "chunked_hybrid",
          ...(["provider_unavailable", "semantic_retrieval_unavailable"].includes(fallbackReason)
            ? { mode: "lexical_fallback" }
            : {}),
          fallbackReason
        },
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        providerFingerprint: legacy.providerFingerprint ?? priorFingerprint,
        costIds: [...new Set([...priorCostIds, ...legacy.costIds])],
        auditTrace: mergeChronicleRetrievalAuditTraces(priorAuditTrace, legacy.auditTrace)
      };
    };
    if (!config?.embedding_enabled || !config.embedding_provider_profile_id || !config.embedding_model) {
      return executeLegacyFallback("semantic_not_configured", config);
    }
    const attemptSavepoint = `chronicle_retrieval_chunk_attempt_${diagnosticMode}`;
    type ChunkAttempt = Readonly<{
      kind: "fallback";
      reason: string;
      executionConfig: EmbeddingConfigRow | undefined;
      costIds?: readonly string[];
      fingerprint?: string | null;
      auditTrace?: ChronicleRetrievalAuditTrace;
      expectedDimensions?: number | null;
    }> | Readonly<{
      kind: "chunked";
      executionMemories: ContextMemoryRow[];
      result: ChunkedRankFusionResult;
    }>;
    let attempt: ChunkAttempt;
    let chunkAttemptTrace = emptyChronicleRetrievalAuditTrace();
    if (useSavepoints) await client.query(`SAVEPOINT ${attemptSavepoint}`);
    try {
      chunkEmbeddingResolution ??= dependencies.embeddings.resolve(client, {
        ownerUserId: scope.ownerUserId,
        campaignId: scope.campaignId,
        selectedProviderProfileId: config.embedding_provider_profile_id,
        model: config.embedding_model
      });
      const resolution = await chunkEmbeddingResolution;
      chunkAttemptTrace = auditTraceFromResolution(resolution);
      chunkEmbeddingIdentity ??= resolveChunkEmbeddingIdentity(client, scope, config, dependencies, resolution);
      const identity = await chunkEmbeddingIdentity;
      if (!identity) {
        attempt = {
          kind: "fallback",
          reason: "provider_unavailable",
          executionConfig: { ...config, embedding_enabled: false },
          auditTrace: chunkAttemptTrace
        };
      } else {
        readyForChunked ??= await chunkIndexReady(client, scope, identity);
        if (!readyForChunked) {
          attempt = {
            kind: "fallback",
            reason: "chunk_index_not_ready",
            executionConfig: config,
            auditTrace: identity.auditTrace,
            expectedDimensions: identity.dimensions
          };
        } else {
          const executionMemories = cloneContextMemories(memories);
          const result = await applyChunkedRankFusion(
            client,
            campaign,
            scope, limits, historyCoverage,
            executionMemories,
            entityCatalog,
            config,
            dependencies,
            diagnosticMode,
            identity,
            useSavepoints,
            leaders && ledTurnIds
          );
          if (result.legacyFallbackReason) {
            attempt = {
              kind: "fallback",
              reason: result.legacyFallbackReason,
              executionConfig: result.legacyFallbackReason === "semantic_retrieval_unavailable"
                ? { ...config, embedding_enabled: false }
                : config,
              costIds: result.costIds,
              fingerprint: result.providerFingerprint,
              auditTrace: result.auditTrace,
              expectedDimensions: identity.dimensions
            };
          } else {
            attempt = { kind: "chunked", executionMemories, result };
          }
        }
      }
      if (useSavepoints) await client.query(`RELEASE SAVEPOINT ${attemptSavepoint}`);
    } catch {
      if (useSavepoints) {
        await client.query(`ROLLBACK TO SAVEPOINT ${attemptSavepoint}`);
        await client.query(`RELEASE SAVEPOINT ${attemptSavepoint}`);
      }
      try {
        dependencies.embeddings.logDiagnostic(new Error(
          diagnosticMode === "shadow" ? "chronicle_retrieval_shadow_failed" : "chronicle_retrieval_failed"
        ), {
          campaignId: scope.campaignId,
          generationJobId: scope.costAttribution?.generationJobId ?? null,
          memoryOperation: diagnosticMode === "shadow" ? "chronicle_retrieval_shadow" : "chronicle_retrieval",
          retrievalImplementation: "chunked_hybrid"
        });
      } catch {
        // Diagnostics cannot prevent the complete legacy fallback.
      }
      attempt = {
        kind: "fallback",
        reason: "semantic_retrieval_unavailable",
        executionConfig: { ...config, embedding_enabled: false },
        auditTrace: chunkAttemptTrace
      };
    }
    if (attempt.kind === "fallback") {
      return executeLegacyFallback(
        attempt.reason,
        attempt.executionConfig,
        attempt.costIds,
        attempt.fingerprint,
        attempt.auditTrace,
        attempt.expectedDimensions
      );
    }
    return {
      implementation: "chunked_hybrid",
      effectiveImplementation: "chunked_hybrid",
      memories: attempt.executionMemories,
      retrieval: attempt.result.retrieval,
      selectedParentContent: attempt.result.selectedParentContent,
      ...(attempt.result.selectionDiagnostics ? { selectionDiagnostics: attempt.result.selectionDiagnostics } : {}),
      selectedNarrativeSpans: attempt.result.selectedNarrativeSpans,
      latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
      providerFingerprint: attempt.result.providerFingerprint,
      costIds: attempt.result.costIds,
      auditTrace: attempt.result.auditTrace,
      telemetryCandidates: attempt.result.telemetryCandidates
    };
  };
  const executeShadow = async (
    implementation: RetrievalExecution["implementation"],
    execute: () => Promise<RetrievalExecution>,
  ): Promise<RetrievalExecution> => {
    const startedAt = performance.now();
    const savepoint = `chronicle_retrieval_shadow_${implementation}`;
    if (useSavepoints) await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const execution = await execute();
      if (useSavepoints) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return execution;
    } catch {
      if (useSavepoints) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
      try {
        dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_shadow_failed"), {
          campaignId: scope.campaignId,
          generationJobId: scope.costAttribution?.generationJobId ?? null,
          memoryOperation: "chronicle_retrieval_shadow",
          retrievalImplementation: implementation
        });
      } catch {
        // Shadow diagnostics are best-effort and must not affect production retrieval.
      }
      return {
        implementation,
        effectiveImplementation: "legacy_hybrid",
        memories: cloneContextMemories(memories),
        retrieval: {
          mode: "shadow_unavailable",
          semanticAvailable: false,
          fallbackReason: "shadow_execution_failed",
          implementation
        },
        selectedParentContent: null,
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        providerFingerprint: null,
        costIds: [],
        auditTrace: emptyChronicleRetrievalAuditTrace()
      };
    }
  };
  const executeProduction = async (
    implementation: RetrievalExecution["implementation"],
    execute: () => Promise<RetrievalExecution>,
  ): Promise<RetrievalExecution> => {
    const startedAt = performance.now();
    const savepoint = `chronicle_retrieval_production_${implementation}`;
    let completedExecution: RetrievalExecution | undefined;
    if (useSavepoints) await client.query(`SAVEPOINT ${savepoint}`);
    try {
      const execution = await execute();
      completedExecution = execution;
      if (useSavepoints) await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return execution;
    } catch {
      if (useSavepoints) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      }
      try {
        dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_failed"), {
          campaignId: scope.campaignId,
          generationJobId: scope.costAttribution?.generationJobId ?? null,
          memoryOperation: "chronicle_retrieval",
          retrievalImplementation: implementation
        });
      } catch {
        // Diagnostics are best-effort; semantic failures must retain lexical fallback.
      }
      return {
        implementation,
        effectiveImplementation: "legacy_hybrid",
        memories: cloneContextMemories(memories),
        retrieval: {
          mode: "lexical_fallback",
          semanticAvailable: false,
          fallbackReason: "semantic_retrieval_unavailable",
          implementation
        },
        selectedParentContent: null,
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        providerFingerprint: null,
        costIds: [],
        auditTrace: completedExecution?.auditTrace ?? emptyChronicleRetrievalAuditTrace()
      };
    }
  };

  let retrievalExecutions: RetrievalExecution[];
  if (runShadowComparisons) {
    const lexicalConfig = config ? { ...config, embedding_enabled: false } : undefined;
    const productionExecution = await executeProduction(
      productionImplementation,
      productionImplementation === "chunked_hybrid"
        ? () => executeChunked()
        : () => executeLegacy("legacy_hybrid", config)
    );
    const executions = new Map<RetrievalExecution["implementation"], RetrievalExecution>([
      [productionExecution.implementation, productionExecution]
    ]);
    if (!executions.has("lexical")) {
      executions.set("lexical", await executeShadow(
        "lexical",
        () => executeLegacy("lexical", lexicalConfig, "shadow")
      ));
    }
    if (!executions.has("legacy_hybrid")) {
      executions.set("legacy_hybrid", await executeShadow(
        "legacy_hybrid",
        () => executeLegacy("legacy_hybrid", config, "shadow")
      ));
    }
    if (!executions.has("chunked_hybrid")) {
      executions.set("chunked_hybrid", await executeShadow(
        "chunked_hybrid",
        () => executeChunked("shadow")
      ));
    }
    retrievalExecutions = (["lexical", "legacy_hybrid", "chunked_hybrid"] as const)
      .map((implementation) => executions.get(implementation)!);
  } else {
    retrievalExecutions = [await executeProduction(
      productionImplementation,
      productionImplementation === "chunked_hybrid"
        ? () => executeChunked()
        : () => executeLegacy("legacy_hybrid", config)
    )];
  }
  const productionExecution = retrievalExecutions.find((execution) => (
    execution.implementation === productionImplementation
  ))!;
  memories = productionExecution.memories;
  const retrievalResult = productionExecution.retrieval;
  const selectedParentContent = productionExecution.selectedParentContent;
  const retrieval = {
    ...retrievalResult,
    scopeEligibleCandidates
  };
  const chronicleRetrieval: ChronicleRetrievalAudit = { ...buildChronicleRetrievalAudit({
    configuredImplementation: productionImplementation,
    effectiveImplementation: productionExecution.effectiveImplementation,
    semanticUsed: retrievalResult.semanticAvailable === true,
    fallbackCode: auditRetrievalFallbackCode(retrievalResult),
    trace: productionExecution.auditTrace
  }), ...(queryPlan ? { queryPlanning: {
    planner: queryPlan.version, rankAggregation: "query_family_max_v1" as const,
    variantCount: queryPlan.variants.length, segmentCount: queryPlan.segmentCount,
    uncoveredSegmentCount: queryPlan.uncoveredSegmentCount, totalCharacters: queryPlan.totalCharacters,
    fingerprint: exactHash(stableStringify({ planner: queryPlan.version, rankAggregation: "query_family_max_v1", variants: queryPlan.variants }))
  } } : {}) };
  return {
    campaign,
    currentContinuity,
    expandedQuery,
    memories,
    selectedParentContent,
    ...(productionExecution.selectionDiagnostics ? { selectionDiagnostics: productionExecution.selectionDiagnostics } : {}),
    retrieval,
    chronicleRetrieval,
    config,
    productionImplementation,
    productionExecution,
    selectedNarrativeSpans: productionExecution.selectedNarrativeSpans,
    retrievalExecutions
  };
}

export async function buildPostgresChronicleContextPreview(
  client: DatabaseClient,
  scope: ChronicleRetrievalScope,
  dependencies: ChronicleGenerationTransactionDependencies,
): Promise<ChronicleContextPreview> {
  const {
    campaign,
    currentContinuity,
    expandedQuery,
    memories,
    selectedParentContent,
    retrieval,
    chronicleRetrieval,
    config,
    productionImplementation,
    productionExecution,
    retrievalExecutions
  } = await loadChronicleRetrievalStage(client, scope, dependencies);
  const metrics = await loadPostgresChronicleContextMetrics(client, scope);
  const sourceWorld = typeof campaign.world_content.world === "object" && campaign.world_content.world !== null
    ? campaign.world_content.world as Record<string, unknown>
    : campaign.world_content;
  const allTurnMemories = memories.filter((memory) => memory.memory_kind === "turn_fiction")
    .sort((left, right) => left.ordinal - right.ordinal || compareDeterministically(left.id, right.id));
  const latest = allTurnMemories.at(-1) ?? null;
  const currentContinuityTokens = currentContinuity
    ? budgetTokenEstimate(stableStringify({ currentContinuity }))
    : 0;
  const contextBudgetWithoutContinuity = Math.max(0, scope.request.budgetTokens - currentContinuityTokens);
  const seededRosterIds = new Set((scope.castSnapshot?.characters ?? []).flatMap((person) => person.origin.kind === "world"
    && scope.castSnapshot?.fiction?.find((item) => item.characterId === person.id)?.fields.some((field) => field.source === "authored" || field.source === "campaign_edit") ? [person.origin.entityId] : []));
  const buildFixedScopes = (scale: number) => {
    const authoritativeRules = sanitizeChronicleFictionString(
      sourceWorld.rules,
      Math.max(32, Math.floor(scope.request.budgetTokens * 0.18 * 3.2 * (currentContinuity ? 1 : scale)))
    );
    const worldCanon = worldFictionCanon(
      campaign.world_content,
      campaign.character_profile,
      campaign.character_snapshot,
      expandedQuery,
      Math.max(64, Math.floor(scope.request.budgetTokens * 0.30 * scale)),
      seededRosterIds
    );
    const campaignCanon = campaignFictionCanon(
      currentContinuity ? { ...campaign, scratchpad_safe_for_prompt: false } : campaign,
      Math.max(48, Math.floor(scope.request.budgetTokens * 0.18 * scale))
    );
    const currentScene = latest ? {
      memoryId: latest.id,
      ordinal: latest.ordinal,
      content: truncateAtBoundary(
        latest.content,
        Math.max(64, Math.floor(scope.request.budgetTokens * 0.18 * 3.2 * scale))
      )
    } : null;
    return { authoritativeRules, worldCanon, campaignCanon, chronicle: [], currentScene };
  };
  let fixedScale = 1;
  let fixedScopes = buildFixedScopes(fixedScale);
  let fixedScopeTokens = budgetTokenEstimate(stableStringify(fixedScopes));
  while (fixedScopeTokens > contextBudgetWithoutContinuity && fixedScale > 0.08) {
    fixedScale *= 0.78;
    fixedScopes = buildFixedScopes(fixedScale);
    fixedScopeTokens = budgetTokenEstimate(stableStringify(fixedScopes));
  }
  const { authoritativeRules, worldCanon, campaignCanon, currentScene } = fixedScopes;
  const availableTokens = Math.max(0, contextBudgetWithoutContinuity - fixedScopeTokens);
  const selectedLevel = scope.request.compression === "auto"
    ? automaticCompression(metrics, availableTokens)
    : scope.request.compression;
  const optionalMemories = selectedParentContent === null
    ? memories
    : memories.filter((memory) => selectedParentContent.has(memory.id));
  const turnMemories = optionalMemories.filter((memory) => memory.memory_kind === "turn_fiction")
    .sort((left, right) => left.ordinal - right.ordinal || compareDeterministically(left.id, right.id));
  const parentContent = (memory: ContextMemoryRow): string => (
    selectedParentContent?.get(memory.id) ?? memory.content
  );
  const selected = new Map<string, { memory: ContextMemoryRow; rendered: string; reason: string }>();
  let consumedTokens = 0;
  const addMemory = (memory: ContextMemoryRow, rendered: string, reason: string): void => {
    if (selected.has(memory.id) || memory.id === latest?.id) return;
    const tokens = budgetTokenEstimate(stableStringify({
      id: memory.id,
      turnId: memory.turn_id,
      ordinal: memory.ordinal,
      kind: memory.memory_kind,
      reason,
      relevance: memory.relevance,
      entities: memory.entities,
      content: rendered,
      estimatedTokens: estimateTokens(rendered)
    }));
    if (consumedTokens + tokens > availableTokens) return;
    selected.set(memory.id, { memory, rendered, reason });
    consumedTokens += tokens;
  };
  const renderLevel = selectedLevel === "summary" ? "compact" : selectedLevel;
  const summary = currentContinuity ? undefined : optionalMemories.filter((memory) => memory.memory_kind === "campaign_summary")
    .sort((left, right) => right.ordinal - left.ordinal || compareDeterministically(left.id, right.id))[0]
    ?? (selectedLevel === "summary"
      ? optionalMemories.find((memory) => memory.memory_kind === "legacy_summary")
      : undefined);
  if (summary) addMemory(summary, parentContent(summary), "summary_checkpoint");
  const openThreads = currentContinuity ? undefined : optionalMemories.filter((memory) => memory.memory_kind === "open_thread")
    .sort((left, right) => right.ordinal - left.ordinal || compareDeterministically(left.id, right.id))[0];
  if (openThreads) addMemory(openThreads, parentContent(openThreads), "open_threads");
  optionalMemories.filter((memory) => !currentContinuity && memory.memory_kind === "canonical_fact")
    .forEach((memory) => addMemory(memory, parentContent(memory), "canonical_fact"));
  for (const memory of turnMemories.slice(-Math.max(1, scope.request.recentTurns))) {
    const content = parentContent(memory);
    const rendered = memory.ordinal > campaign.active_turn_number - 3
      ? content
      : compressTurnMemory(content, renderLevel);
    addMemory(memory, rendered, "recent");
  }
  const selectedIds = new Set(selected.keys());
  optionalMemories.filter((memory) => ["turn_fiction", ...(currentContinuity ? [] : ["canonical_fact", "open_thread"])].includes(memory.memory_kind)
    && !selectedIds.has(memory.id) && memory.relevance > 0)
    .sort((left, right) => (right.relevance - left.relevance)
      || (right.importance - left.importance) || (right.ordinal - left.ordinal))
    .slice(0, 16)
    .forEach((memory) => addMemory(memory, compressTurnMemory(parentContent(memory), renderLevel), "relevant"));
  if (selectedLevel !== "summary") {
    for (const memory of chronologicalCoverage(turnMemories)) {
      addMemory(memory, compressTurnMemory(parentContent(memory), renderLevel), "chronological");
    }
  }
  const renderChronicle = () => [...selected.values()]
    .sort((left, right) => left.memory.ordinal - right.memory.ordinal
      || compareDeterministically(left.memory.id, right.memory.id))
    .map(({ memory, rendered, reason }) => ({
      id: memory.id,
      turnId: memory.turn_id,
      ordinal: memory.ordinal,
      kind: memory.memory_kind,
      reason,
      relevance: Number(memory.relevance),
      lexicalRelevance: Number(memory.lexicalRelevance ?? memory.relevance),
      semanticRelevance: memory.semanticRelevance ?? null,
      entities: memory.entities,
      content: rendered,
      estimatedTokens: estimateTokens(rendered)
    }));
  let chronicle = renderChronicle();
  let scopes: Record<string, unknown> & { currentContinuity?: CurrentContinuity } = {
    authoritativeRules, worldCanon, campaignCanon, chronicle, currentScene,
    ...(currentContinuity ? { currentContinuity } : {})
  };
  let actualTokens = budgetTokenEstimate(stableStringify(scopes));
  while (actualTokens > scope.request.budgetTokens && selected.size > 0) {
    const lowestPriorityMemoryId = [...selected.keys()].at(-1);
    if (!lowestPriorityMemoryId) break;
    selected.delete(lowestPriorityMemoryId);
    chronicle = renderChronicle();
    scopes = {
      authoritativeRules, worldCanon, campaignCanon, chronicle, currentScene,
      ...(currentContinuity ? { currentContinuity } : {})
    };
    actualTokens = budgetTokenEstimate(stableStringify(scopes));
  }
  const expectedForLevel = metrics.compressionEstimates[selectedLevel];
  if (currentContinuity && actualTokens > scope.request.budgetTokens) {
    throw Object.assign(new Error("The corrected current state cannot fit within the configured story context budget."), {
      code: "context_budget_exceeded"
    });
  }
  if (config?.retrieval_shadow_enabled) {
    const productionSelectedParentIds = new Set(selected.keys());
    const comparisons: ChronicleRetrievalComparison[] = retrievalExecutions.map((execution) => ({
      implementation: execution.implementation,
      latencyMs: execution.latencyMs,
      fallbackCode: retrievalFallbackCode(execution.retrieval),
      selectedForProduction: execution.implementation === productionImplementation,
      candidates: (execution.telemetryCandidates
        ?? rankedMemoryTelemetryCandidates(execution.memories)).map((candidate) => ({
        ...candidate,
        selected: execution.implementation === productionImplementation
          ? productionSelectedParentIds.has(candidate.parentMemoryId)
          : candidate.selected
      }))
    }));
    try {
      await recordRetrievalComparison(client, {
        ownerUserId: scope.ownerUserId,
        campaignId: scope.campaignId,
        worldVersionId: scope.worldVersionId,
        queryHash: chronicleContentHash(scope.request.query),
        productionImplementation,
        shadowEnabled: true,
        retrievalVersion: CHRONICLE_RETRIEVAL_VERSION,
        embeddingProtocolVersion: CHRONICLE_EMBEDDING_PROTOCOL_VERSION,
        chunkProtocolVersion: CHRONICLE_CHUNK_PROTOCOL_VERSION,
        providerFingerprint: productionExecution.providerFingerprint
          ?? retrievalExecutions.find((execution) => execution.providerFingerprint)?.providerFingerprint
          ?? null,
        queryTokenEstimate: Math.max(0, estimateTokens(scope.request.query)),
        costIds: [...new Set(retrievalExecutions.flatMap((execution) => execution.costIds))],
        comparisons
      });
    } catch {
      try {
        dependencies.embeddings.logDiagnostic(new Error("chronicle_retrieval_telemetry_failed"), {
          campaignId: scope.campaignId,
          memoryOperation: "chronicle_retrieval_telemetry"
        });
      } catch {
        // Telemetry and its diagnostics are best-effort and cannot affect retrieval.
      }
    }
  }
  return {
    campaign: {
      id: campaign.id,
      title: campaign.title,
      activeTurnNumber: campaign.active_turn_number,
      worldVersionId: campaign.world_version_id,
      selectedCharacterId: campaign.selected_character_id,
      characterProfileRevision: campaign.character_profile_revision
    },
    selectedCompression: selectedLevel,
    requestedCompression: scope.request.compression,
    budget: {
      configuredTokens: scope.request.budgetTokens,
      reservedCanonTokens: fixedScopeTokens,
      fixedScopeTokens,
      availableChronicleTokens: availableTokens,
      estimatedSelectedTokens: actualTokens,
      completeHistoryTokens: metrics.estimatedCompleteHistoryTokens,
      expectedTokensForCompression: expectedForLevel,
      truncated: actualTokens > scope.request.budgetTokens || expectedForLevel > availableTokens
    },
    metrics,
    retrieval,
    chronicleRetrieval,
    scopes,
    exclusions: [
      "mechanics and roll records",
      "private scratchpad",
      "parser diagnostics and rejected output",
      "provider credentials"
    ]
  };
}
