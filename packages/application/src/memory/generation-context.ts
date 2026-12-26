import { chatCompletionsSchema, openAiReasoningEffortSchema } from "@infinite-quest/contracts";
import { FIRST_TEXT_DIALECT_REVISION, isTextDialectRevision, type TextDialectRevision } from "@infinite-quest/contracts";
import { campaignRuntimeStateContentSchema, characterProfileSchema, chronicleRetrievalAuditSchema, castGenerationSnapshotSchema, castGenerationSnapshotFingerprint, castWireRevisionSchema, generationContextLayoutSchema, generationPointOfViewInputSchema, pointOfViewHistorySchema, pointOfViewSituationSchema, HISTORY_COVERAGE_POLICY, isCastV2ContextProtocol, isHistoryCoverageContextProtocol, isPointOfViewStoryProtocol, sha256Hex, turnFollowUpsVersionSchema, z, type CastWireRevision, type GenerationContextLayout, type TurnFollowUpsVersion, type StoryMemoryPolicySnapshot } from "@infinite-quest/contracts";
import { storyLedgerSchema } from "./story-history-ledger.js";
import { protectedFactSchema, protectedFactSourceCoverageSchema } from "./story-history-facts.js";
export type { ReviewEvidenceReference } from "@infinite-quest/contracts";

/** Private only: these values are not public preview projections. */
type DeepReadonly<T> = T extends readonly (infer U)[] ? readonly DeepReadonly<U>[]
  : T extends object ? { readonly [K in keyof T]: DeepReadonly<T[K]> } : T;
const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const jsonPointerSchema = z.string().regex(/^(?:\/(?:[^~/]|~[01])*)*$/);
const ordinalSchema = z.number().int().min(0);

/** Frozen current reader. Never fill new dependencies from mutable state. */
export const legacyGenerationBaseIdentitySchema = z.object({
  operationKind: z.enum(["append", "replace_latest"]), expectedTurnNumber: z.number().int().min(1),
  baseTurnNumber: ordinalSchema, campaignActiveTurnNumber: ordinalSchema, campaignStateRevision: ordinalSchema,
  stateEditRevision: ordinalSchema.nullable(), narrationCorrectionRevision: ordinalSchema.nullable(),
  baseTurnId: z.string().uuid().nullable(), stateFingerprint: hashSchema, narrationFingerprint: hashSchema.nullable()
}).strict();
export type LegacyGenerationBaseIdentity = DeepReadonly<z.infer<typeof legacyGenerationBaseIdentitySchema>>;
export function readLegacyGenerationBaseIdentity(value: unknown): LegacyGenerationBaseIdentity {
  return legacyGenerationBaseIdentitySchema.parse(value);
}
const generationBaseIdentityV3ShapeSchema = legacyGenerationBaseIdentitySchema.extend({
  version: z.literal("generation-base-v3"), characterProfileRevision: ordinalSchema, characterProfileFingerprint: hashSchema,
  recentWindowFingerprint: hashSchema.optional(), recentWindowTurns: z.literal(HISTORY_COVERAGE_POLICY.recentWindowTurns).optional()
}).strict();
function requireRecentWindowFingerprint(
  value: { recentWindowTurns?: number | undefined; recentWindowFingerprint?: string | undefined },
  context: z.RefinementCtx
): void {
  if (value.recentWindowTurns !== undefined && value.recentWindowFingerprint === undefined) {
    context.addIssue({ code: "custom", path: ["recentWindowFingerprint"], message: "An explicit recent window requires its frozen fingerprint." });
  }
}
export const generationBaseIdentityV3Schema = generationBaseIdentityV3ShapeSchema.superRefine(requireRecentWindowFingerprint);
export type GenerationBaseIdentityV3 = DeepReadonly<z.infer<typeof generationBaseIdentityV3Schema>>;
export const generationBaseIdentityV4Schema = generationBaseIdentityV3ShapeSchema.extend({
  version: z.literal("generation-base-v4"), castRevision: ordinalSchema, castTimelineRevision: ordinalSchema,
  castFingerprint: hashSchema, castCoverageStartTurn: ordinalSchema.min(1).nullable(), castTrackedThroughTurn: ordinalSchema.nullable()
}).strict().superRefine(requireRecentWindowFingerprint);
export type GenerationBaseIdentityV4 = DeepReadonly<z.infer<typeof generationBaseIdentityV4Schema>>;
/** V4 plus the chosen Point-of-View Character. Written only with the point-of-view protocol. */
export const generationBaseIdentityV5Schema = generationBaseIdentityV3ShapeSchema.extend({
  version: z.literal("generation-base-v5"), castRevision: ordinalSchema, castTimelineRevision: ordinalSchema,
  castFingerprint: hashSchema, castCoverageStartTurn: ordinalSchema.min(1).nullable(), castTrackedThroughTurn: ordinalSchema.nullable(),
  pointOfViewCharacterId: z.string().uuid().nullable(), pointOfViewProfileFingerprint: z.string()
}).strict().superRefine(requireRecentWindowFingerprint);
export type GenerationBaseIdentityV5 = DeepReadonly<z.infer<typeof generationBaseIdentityV5Schema>>;
export const generationBaseIdentitySchema = z.union([legacyGenerationBaseIdentitySchema, generationBaseIdentityV3Schema, generationBaseIdentityV4Schema, generationBaseIdentityV5Schema]);
export type GenerationBaseIdentity = DeepReadonly<z.infer<typeof generationBaseIdentitySchema>>;
/** Historical rows remain legacy-shaped; only a stored v3 marker authorizes the new reader. */
export function readGenerationBaseIdentity(value: unknown): GenerationBaseIdentity {
  return generationBaseIdentitySchema.parse(value);
}
export function isGenerationBaseIdentityV3(value: GenerationBaseIdentity): value is GenerationBaseIdentityV3 {
  return "version" in value && value.version === "generation-base-v3";
}
export function isGenerationBaseIdentityV4(value: GenerationBaseIdentity): value is GenerationBaseIdentityV4 {
  return "version" in value && value.version === "generation-base-v4";
}
export function isGenerationBaseIdentityV5(value: GenerationBaseIdentity): value is GenerationBaseIdentityV5 {
  return "version" in value && value.version === "generation-base-v5";
}
/** The job froze the campaign cast (V4 or V5). */
export function hasCapturedCast(value: GenerationBaseIdentity): value is GenerationBaseIdentityV4 | GenerationBaseIdentityV5 {
  return isGenerationBaseIdentityV4(value) || isGenerationBaseIdentityV5(value);
}
export function hasGenerationCharacterAuthority(value: GenerationBaseIdentity): value is GenerationBaseIdentityV3 | GenerationBaseIdentityV4 | GenerationBaseIdentityV5 {
  return isGenerationBaseIdentityV3(value) || isGenerationBaseIdentityV4(value) || isGenerationBaseIdentityV5(value);
}
/** Reads the frozen `context_options.pointOfView` job input; absent means none was frozen. */
export function readFrozenGenerationPointOfView(contextOptions: unknown): { characterId: string | null } | null {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "pointOfView")) return null;
  return generationPointOfViewInputSchema.parse((contextOptions as Record<string, unknown>).pointOfView);
}
/** Reads the frozen `context_options.contextLayout` job input; absent means the original key order. Throws on an unknown layout. */
export function readFrozenContextLayout(contextOptions: unknown): GenerationContextLayout | null {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "contextLayout")) return null;
  return generationContextLayoutSchema.parse((contextOptions as Record<string, unknown>).contextLayout);
}
/** Reads the frozen `context_options.turnFollowUps` job input; absent means one request for the whole turn. Throws on an unknown version. */
export function readFrozenTurnFollowUps(contextOptions: unknown): TurnFollowUpsVersion | null {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "turnFollowUps")) return null;
  return turnFollowUpsVersionSchema.parse((contextOptions as Record<string, unknown>).turnFollowUps);
}

/** A missing marker preserves the exact history packing and evidence rules of queued jobs. */
export function readFrozenHistoryRevision(options: unknown, policy: StoryMemoryPolicySnapshot | null): 1 | 2 {
  if (!options || typeof options !== "object" || !Object.hasOwn(options, "historyRevision")) return 1;
  const expectedLayout = isHistoryCoverageContextProtocol(policy?.contextProtocol) ? "stable-prefix-v1" : null;
  if (!policy || (options as Record<string, unknown>).historyRevision !== 2 || readFrozenContextLayout(options) !== expectedLayout) {
    throw new Error("Incompatible Story history revision");
  }
  return 2;
}
/**
 * Reads the frozen `context_options.castWireRevision` job input; absent means revision 1, so a job from an earlier build
 * sends the bytes it was queued with. Throws on an unknown revision, and on one without a cast block that can use it.
 */
export function readFrozenCastWireRevision(options: unknown, policy: StoryMemoryPolicySnapshot | null): CastWireRevision {
  if (!options || typeof options !== "object" || !Object.hasOwn(options, "castWireRevision")) return 1;
  const revision = castWireRevisionSchema.parse((options as Record<string, unknown>).castWireRevision);
  if (!isCastV2ContextProtocol(policy?.contextProtocol)) throw new Error("Incompatible cast wire revision");
  return revision;
}
/**
 * Reads the frozen `context_options.dialectRevision` job input; absent means the first revision, which is what a job
 * from an earlier build was prepared with. Throws on a revision this build does not know.
 */
export function readFrozenDialectRevision(contextOptions: unknown): TextDialectRevision {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "dialectRevision")) return FIRST_TEXT_DIALECT_REVISION;
  const revision = (contextOptions as Record<string, unknown>).dialectRevision;
  if (!isTextDialectRevision(revision)) throw new Error("The frozen dialect revision is not known to this build.");
  return revision;
}
/**
 * Reads the frozen `context_options.cacheMarkerModel` job input: the model whose OpenRouter listing had a cache-write
 * price when the job was queued. Absent means no marker; a job from an earlier build has none. Throws on a value that
 * is not a model ID.
 */
export function readFrozenCacheMarkerModel(contextOptions: unknown): string | null {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "cacheMarkerModel")) return null;
  const model = (contextOptions as Record<string, unknown>).cacheMarkerModel;
  if (typeof model !== "string" || !model.trim() || model.length > 500) throw new Error("The frozen cache marker model is malformed.");
  return model;
}
/**
 * Reads the frozen `context_options.promptCacheLifetime` job input: the five-minute cache lifetime the job's Anthropic
 * profile had chosen when the job was queued. Absent means one hour, the default. Throws on any other value.
 */
export function readFrozenPromptCacheLifetime(contextOptions: unknown): "5m" | null {
  if (!contextOptions || typeof contextOptions !== "object" || !Object.hasOwn(contextOptions, "promptCacheLifetime")) return null;
  if ((contextOptions as Record<string, unknown>).promptCacheLifetime !== "5m") throw new Error("The frozen prompt cache lifetime is not known to this build.");
  return "5m";
}
export function readFrozenReasoningEffort(contextOptions: unknown) {
  if (!contextOptions || typeof contextOptions !== "object" || !("reasoningEffort" in contextOptions)) return undefined;
  return openAiReasoningEffortSchema.parse(contextOptions.reasoningEffort);
}

/** Only the server may freeze a fully resolved set of compatible Chat options. */
export function readFrozenChatCompletions(contextOptions: unknown) {
  if (!contextOptions || typeof contextOptions !== "object" || !("chatCompletions" in contextOptions)) return undefined;
  return chatCompletionsSchema.required().parse(contextOptions.chatCompletions);
}
type FrozenPointOfViewMarkers = Readonly<{
  storyMemoryPolicy: StoryMemoryPolicySnapshot | null;
  baseIdentity: GenerationBaseIdentity;
  pointOfView: { characterId: string | null } | null;
}>;
/**
 * A job frozen by a newer binary is held, never run. This binary runs every protocol it can read, so nothing is
 * held today. The next protocol adds its marker here one release before it is written.
 */
export function generationJobNeedsNewerBinary(_input: FrozenPointOfViewMarkers): boolean {
  return false;
}
/** A job for a chosen character froze a point-of-view protocol, a V5 base and the same id in both places. Any other mix is corrupt. */
export function assertGenerationPointOfViewMarkers(input: FrozenPointOfViewMarkers): void {
  const chosenId = input.pointOfView?.characterId ?? null;
  const baseId = isGenerationBaseIdentityV5(input.baseIdentity) ? input.baseIdentity.pointOfViewCharacterId : null;
  const switched = isPointOfViewStoryProtocol(input.storyMemoryPolicy?.promptProtocol);
  if (switched !== isGenerationBaseIdentityV5(input.baseIdentity) || switched !== (chosenId !== null) || chosenId !== baseId) {
    throw new Error("The frozen point of view is incomplete.");
  }
}

/** A stored history window may only be interpreted with its frozen policy. */
export function assertGenerationBaseIdentityRecentWindowCompatibility(
  identity: GenerationBaseIdentity,
  storyMemoryPolicy: StoryMemoryPolicySnapshot | null | undefined
): void {
  const recentWindowTurns = hasGenerationCharacterAuthority(identity) ? identity.recentWindowTurns : undefined;
  const recentWindowFingerprint = hasGenerationCharacterAuthority(identity) ? identity.recentWindowFingerprint : undefined;
  if (recentWindowTurns !== undefined && recentWindowFingerprint === undefined) {
    throw new Error("An explicit recent window requires its frozen fingerprint.");
  }
  if (!storyMemoryPolicy || !isHistoryCoverageContextProtocol(storyMemoryPolicy.contextProtocol)) {
    if (recentWindowTurns !== undefined) throw new Error("Historical context protocols cannot acquire an explicit recent window.");
    return;
  }
  if (!hasCapturedCast(identity)) throw new Error("History coverage requires captured cast authority.");
  if (storyMemoryPolicy.policy.capability === "r1") {
    if (recentWindowTurns !== undefined || recentWindowFingerprint !== undefined) {
      throw new Error("R1 history coverage cannot acquire a recent-turn window.");
    }
    return;
  }
  if (recentWindowTurns !== HISTORY_COVERAGE_POLICY.recentWindowTurns || recentWindowFingerprint === undefined) {
    throw new Error("History coverage requires the frozen eleven-turn recent window.");
  }
}

/** T04 resolves the complete profile at capture; absent authority is explicit, never synthesized. */
export const generationCharacterAuthoritySchema = z.object({
  source: z.enum(["campaign_profile", "origin_snapshot", "legacy_guidance", "none", "cast_profile"]),
  name: z.string(), characterText: z.string(), profile: characterProfileSchema.nullable(),
  omittedExtensionFieldCount: z.number().int().nonnegative().optional()
}).strict();
export type GenerationCharacterAuthority = DeepReadonly<z.infer<typeof generationCharacterAuthoritySchema>>;

/** Open world contents remain legacy-compatible; the private seam itself is closed. */
export const generationContextAuthoritySchema = z.object({
  rules: z.array(z.string()), worldCanon: z.record(z.string(), z.unknown()), selectedCharacterId: z.string().nullable(),
  currentContinuity: campaignRuntimeStateContentSchema,
  characterAuthority: generationCharacterAuthoritySchema.optional(),
  castSnapshot: castGenerationSnapshotSchema.optional(),
  /** Read at execution only for a job frozen with `context_options.pointOfView`; never part of the base identity. */
  pointOfViewSituation: pointOfViewSituationSchema.optional(),
  /** Only for a V5 base. `pointOfViewSwitch` is present when the chosen character did not lead the base turn. */
  pointOfViewHistory: pointOfViewHistorySchema.optional(),
  pointOfViewSwitch: z.object({ name: z.string().min(1).max(200) }).strict().optional(),
  /** Who led the base turn and the two before it, newest first. Used for ranking and never sent. */
  recentLeaderIds: z.array(z.uuid()).max(3).optional(),
  /** Pinned world-version JSON only; adapter selection happens in the private v3 planner. */
  worldReferenceSource: z.object({ worldVersionId: z.string().uuid(), worldContent: z.unknown() }).strict().optional(),
  scratchpad: z.string(), openThreads: campaignRuntimeStateContentSchema.shape.openThreads,
  canonicalFacts: campaignRuntimeStateContentSchema.shape.canonicalFacts,
  trackers: campaignRuntimeStateContentSchema.shape.trackers, rpgStats: campaignRuntimeStateContentSchema.shape.rpgStats,
  eventTriggers: campaignRuntimeStateContentSchema.shape.eventTriggers,
  pendingEventTriggers: campaignRuntimeStateContentSchema.shape.pendingEventTriggers,
  storyLedger: storyLedgerSchema.optional(),
  protectedFacts: z.array(protectedFactSchema).optional(),
  protectedFactsOmitted: z.number().int().min(0).optional(),
  protectedFactsCoverage: protectedFactSourceCoverageSchema.optional(),
  /** Captured Task 6 correction frontier for deferred optional fact checks. */
  optionalFactFrontier: z.object({
    stateEditId: z.string().uuid(), effectiveTurnNumber: ordinalSchema,
    // Capture the complete frontier; prompt selection applies the context budget.
    facts: z.array(z.object({ id: z.string().uuid(), content: z.string() }).strict())
  }).strict().optional(),
  latestTurn: z.object({ action: z.string(), narration: z.string(), inputMode: z.enum(["action", "scene"]).optional() }).strict().nullable()
}).strict();
export type GenerationContextAuthority = DeepReadonly<z.infer<typeof generationContextAuthoritySchema>>;
export const generationContextCandidateSchema = z.object({
  id: z.string().min(1), turnId: z.string().nullable(), ordinal: ordinalSchema,
  kind: z.enum(["turn_fiction", "legacy_summary", "campaign_summary", "canonical_fact", "open_thread"]),
  acceptedTurn: z.object({
    inputMode: z.enum(["action", "scene"]), intent: z.string(), acceptedNarration: z.string().min(1)
  }).strict().optional(),
  sourceValidationFailed: z.literal(true).optional(),
  narrativeSource: z.object({ normalizationVersion: z.literal("story-fiction-source-v1"), sourceHash: hashSchema,
    spans: z.array(z.object({ start: ordinalSchema, end: ordinalSchema }).strict()).min(1) }).strict().optional(),
  content: z.string(), tokenEstimate: z.number().finite().min(0), rank: z.number().finite()
}).strict();
export type GenerationContextCandidate = DeepReadonly<z.infer<typeof generationContextCandidateSchema>>;
export const generationRecentTurnSchema = z.object({
  turnId: z.uuid(), turnNumber: ordinalSchema, inputMode: z.enum(["action", "scene"]),
  action: z.string(), narration: z.string(), narrationCorrectionRevision: ordinalSchema, sourceHash: hashSchema
}).strict();
export type GenerationRecentTurn = DeepReadonly<z.infer<typeof generationRecentTurnSchema>>;
/**
 * Private retrieval-selection counts for provider generation. This deliberately
 * contains no candidate identifiers, source text, or public-preview fields.
 */
export const generationChronicleSelectionDiagnosticsSchema = z.object({
  maximumParents: ordinalSchema.optional(), maximumParentsPerTurn: ordinalSchema.optional(),
  maximumParentTokens: ordinalSchema.optional(), selectedParentTokens: ordinalSchema.optional(),
  tokenLimitParentsRemoved: ordinalSchema.optional(), candidatePoolLimit: ordinalSchema.optional(),
  candidatePoolCandidatesRemoved: ordinalSchema.optional(),
  stopReason: z.enum(["parent_limit", "token_limit", "diversity_limit", "candidate_pool_limit", "exhausted"]).optional()
}).strict();
export type GenerationChronicleSelectionDiagnostics = DeepReadonly<z.infer<typeof generationChronicleSelectionDiagnosticsSchema>>;

/**
 * Private v5 operator evidence. Every field is a bounded count, fixed enum,
 * or token estimate; identifiers, source text, provider responses, and error
 * strings are deliberately excluded.
 */
const historyDiagnosticCountSchema = z.number().int().min(0).max(4_000_000);
const historyDiagnosticTokenSchema = z.number().int().min(0).max(4_000_000);
const historyCandidateStopReasonSchema = z.enum([
  "parent_limit", "token_limit", "diversity_limit", "candidate_pool_limit", "exhausted"
]);
const historyFallbackReasonSchema = z.enum([
  "none", "empty_query", "semantic_not_configured", "provider_unavailable",
  "semantic_retrieval_unavailable", "chunk_index_not_ready", "incompatible_chunk_embeddings"
]);
const historyRecentGapReasonSchema = z.enum(["recent_gap", "context_limit", "request_limit"]);
export const historyCoverageDiagnosticsSchema = z.object({
  version: z.literal("history-coverage-diagnostics-v1"),
  limits: z.object({
    contextTokens: historyDiagnosticTokenSchema,
    writerInputTokens: historyDiagnosticTokenSchema,
    reviewerInputTokens: historyDiagnosticTokenSchema.nullable(),
    recentWindowTurns: z.literal(HISTORY_COVERAGE_POLICY.recentWindowTurns),
    candidatePoolLimit: historyDiagnosticCountSchema.nullable(),
    protectedFactMeasurements: z.literal(64).nullable()
  }).strict(),
  candidates: z.object({
    sourceCount: historyDiagnosticCountSchema,
    selectedCount: historyDiagnosticCountSchema,
    omittedCount: historyDiagnosticCountSchema,
    selectedEstimateTokens: historyDiagnosticTokenSchema,
    serializerGuardExcludedCount: historyDiagnosticCountSchema,
    batchedTrialCount: historyDiagnosticCountSchema,
    excerptTrialCount: historyDiagnosticCountSchema.optional(),
    measuredOverflowCount: historyDiagnosticCountSchema.optional(),
    candidatePoolCandidatesRemoved: historyDiagnosticCountSchema.nullable(),
    stopReason: historyCandidateStopReasonSchema.nullable(),
    fallbackReason: historyFallbackReasonSchema.nullable(),
    duplicateExcluded: historyDiagnosticCountSchema,
    sourceValidationFailureCount: historyDiagnosticCountSchema,
    sourceValidationExcluded: historyDiagnosticCountSchema
  }).strict(),
  ledger: z.object({
    capturedCount: historyDiagnosticCountSchema,
    sentCount: historyDiagnosticCountSchema,
    omittedCount: historyDiagnosticCountSchema,
    coveredByRecentCount: historyDiagnosticCountSchema,
    missingTurnCount: historyDiagnosticCountSchema.optional(),
    filteredDirectionCount: historyDiagnosticCountSchema.optional(),
    oversizedDirectionCount: historyDiagnosticCountSchema.optional(),
    sourceExcludedCount: historyDiagnosticCountSchema,
    unreadThroughTurn: ordinalSchema.nullable(),
    budgetTokens: historyDiagnosticTokenSchema,
    /** Planning measurements are count-only; elapsed time remains unpersisted. */
    measurementTrialCount: historyDiagnosticCountSchema.nullable()
  }).strict().nullable(),
  facts: z.object({
    sourceCount: historyDiagnosticCountSchema,
    sentCount: historyDiagnosticCountSchema,
    omittedCount: historyDiagnosticCountSchema,
    sourceOmittedCount: historyDiagnosticCountSchema,
    budgetTokens: historyDiagnosticTokenSchema,
    measurementLimit: z.literal(64).nullable(),
    measurementLimitHit: z.boolean(),
    unexaminedCount: historyDiagnosticCountSchema,
    sourceCoverage: protectedFactSourceCoverageSchema.nullable()
  }).strict().nullable(),
  recents: z.object({
    capturedCount: historyDiagnosticCountSchema,
    sentCount: historyDiagnosticCountSchema,
    targetCount: historyDiagnosticCountSchema,
    firstGapReason: historyRecentGapReasonSchema.nullable()
  }).strict().nullable(),
  finalTokens: z.object({
    context: historyDiagnosticTokenSchema,
    writerRequest: historyDiagnosticTokenSchema,
    reviewerRequest: historyDiagnosticTokenSchema.nullable()
  }).strict()
}).strict();
export type HistoryCoverageDiagnostics = DeepReadonly<z.infer<typeof historyCoverageDiagnosticsSchema>>;
export const memoryGenerationAuthorityContextSchema = z.object({
  authority: generationContextAuthoritySchema, candidates: z.array(generationContextCandidateSchema),
  recentTurns: z.array(generationRecentTurnSchema).max(HISTORY_COVERAGE_POLICY.recentWindowTurns).optional(),
  baseIdentity: generationBaseIdentitySchema, chronicleRetrieval: chronicleRetrievalAuditSchema.optional(),
  chronicleSelectionDiagnostics: generationChronicleSelectionDiagnosticsSchema.optional()
}).strict().superRefine((value, context) => {
  const recentLimit = hasGenerationCharacterAuthority(value.baseIdentity)
    && value.baseIdentity.recentWindowTurns === HISTORY_COVERAGE_POLICY.recentWindowTurns
    ? HISTORY_COVERAGE_POLICY.recentWindowTurns : 2;
  if ((value.recentTurns?.length ?? 0) > recentLimit) {
    context.addIssue({ code: "custom", path: ["recentTurns"], message: "Recent turns exceed the frozen recent-window identity." });
  }
  const cast = value.authority.castSnapshot;
  if (!hasCapturedCast(value.baseIdentity)) {
    if (cast) context.addIssue({ code: "custom", message: "Historical generation bases cannot acquire cast authority." });
    return;
  }
  const base = value.baseIdentity;
  if (!cast || !value.authority.characterAuthority || cast.revision !== base.castRevision
    || cast.boundary.timelineRevision !== base.castTimelineRevision || cast.boundary.turnNumber !== base.baseTurnNumber
    || cast.coverageStartTurn !== base.castCoverageStartTurn || cast.trackedThroughTurn !== base.castTrackedThroughTurn
    || castGenerationSnapshotFingerprint(cast) !== base.castFingerprint) {
    context.addIssue({ code: "custom", message: "Captured cast does not match the generation base." });
  }
});
export type MemoryGenerationAuthorityContext = DeepReadonly<z.infer<typeof memoryGenerationAuthorityContextSchema>>;

export const sourceRefSchema = z.object({
  kind: z.enum(["world", "character", "cast", "state_edit", "turn", "canonical_fact", "direction"]),
  id: z.string().min(1), revision: z.string().min(1), turnNumber: ordinalSchema.nullable(), contentHash: hashSchema
}).strict();
const spanSchema = z.object({ start: ordinalSchema, end: ordinalSchema }).strict()
  .refine(({ start, end }) => end > start, "Span end must exceed start.");
const evidenceShapeSchema = z.object({
  id: hashSchema, source: sourceRefSchema,
  semanticRole: z.enum(["accepted_narration", "player_intent", "unresolved_thread", "world_reference", "world_rule", "character_authority", "corrected_state", "current_continuity", "canonical_fact", "derived_summary"]),
  form: z.enum(["complete", "excerpt"]), content: z.string(), spans: z.array(spanSchema),
  sourceLength: ordinalSchema, canonicalFactId: z.string().uuid().nullable(), rank: z.number().finite(),
  selectionGroup: z.enum(["protected", "direction", "recent", "ledger", "world", "cast", "historical_fact", "retrieved"]),
  sourcePath: jsonPointerSchema, normalizationVersion: z.enum(["fiction-safe-json-v1", "story-fiction-source-v1"])
}).strict();
export type SourceRef = DeepReadonly<z.infer<typeof sourceRefSchema>>;
export type StoryEvidence = DeepReadonly<z.infer<typeof evidenceShapeSchema>>;

/** JSON key order is canonical; array order (including selection order) is significant. */
export function canonicalEvidenceJson(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalEvidenceJson).join(",")}]`;
  if (typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return `{${Object.entries(value).sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([key, child]) => `${JSON.stringify(key)}:${canonicalEvidenceJson(child)}`).join(",")}}`;
  }
  throw new Error("Evidence sources must contain only JSON values.");
}
export function storyEvidenceId(value: Pick<StoryEvidence, "source" | "sourcePath" | "semanticRole" | "normalizationVersion" | "spans" | "form">): string {
  return sha256Hex(canonicalEvidenceJson({ source: value.source, sourcePath: value.sourcePath,
    semanticRole: value.semanticRole, normalizationVersion: value.normalizationVersion, spans: value.spans, form: value.form }));
}
export const storyEvidenceSchema = evidenceShapeSchema.superRefine((value, context) => {
  const issue = (path: string, message: string) => context.addIssue({ code: "custom", path: [path], message });
  if (value.form === "complete" && (value.spans.length || value.content.length !== value.sourceLength)) issue("spans", "Complete evidence must represent the entire field without excerpt spans.");
  if (value.form === "excerpt" && !value.spans.length) issue("spans", "Excerpt evidence requires verified spans.");
  if (value.form === "excerpt" && value.selectionGroup === "protected") issue("form", "Protected evidence must remain complete.");
  let previousEnd = 0;
  for (const span of value.spans) {
    if (span.start < previousEnd || span.end > value.sourceLength) issue("spans", "Spans must be ordered, disjoint and within the normalized source field.");
    previousEnd = span.end;
  }
  if (value.canonicalFactId && (value.form !== "complete" || value.semanticRole !== "canonical_fact")) issue("canonicalFactId", "Only a complete canonical fact may name a fact UUID.");
  if (value.semanticRole === "canonical_fact" && value.form !== "complete") issue("form", "Canonical facts must remain complete.");
  if (value.id !== storyEvidenceId(value)) issue("id", "Evidence identity does not match its source.");
});
function resolvePointer(source: unknown, pointer: string): unknown {
  jsonPointerSchema.parse(pointer);
  let value = source;
  for (const part of pointer === "" ? [] : pointer.slice(1).split("/")) {
    const key = part.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!value || typeof value !== "object" || !Object.hasOwn(value, key)
      || (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))) throw new Error("Evidence source pointer does not resolve within the source.");
    value = Reflect.get(value, key);
  }
  return value;
}
export type StoryEvidenceInput = Omit<StoryEvidence, "id" | "content" | "sourceLength" | "source"> & Readonly<{ source: Omit<SourceRef, "contentHash"> }>;
export type StoryEvidenceSourceOptions = Readonly<{
  /** The immutable source can be hashed separately from a fiction-safe projection used for review text. */
  contentHash?: string;
}>;
/** Input is an already fiction-safe scoped source; this helper grants no authorization. */
export function createStoryEvidence(input: StoryEvidenceInput, sourceDocument: unknown, options: StoryEvidenceSourceOptions = {}): StoryEvidence {
  const sourceHash = options.contentHash ?? sha256Hex(canonicalEvidenceJson(sourceDocument));
  const field = resolvePointer(sourceDocument, input.sourcePath);
  const text = typeof field === "string" ? field : canonicalEvidenceJson(field);
  const identity = { ...input, source: { ...input.source, contentHash: sourceHash } };
  return storyEvidenceSchema.parse({ ...identity, id: storyEvidenceId(identity), sourceLength: text.length,
    content: input.form === "complete" ? text : input.spans.map(({ start, end }) => text.slice(start, end)).join("\n[…]\n") });
}
/** Persisted metadata alone cannot prove source text. Rebind it to the captured scoped source. */
export function readStoryEvidenceFromSource(value: unknown, sourceDocument: unknown, options: StoryEvidenceSourceOptions = {}): StoryEvidence {
  const evidence = storyEvidenceSchema.parse(value);
  const { id, content, sourceLength, source, ...input } = evidence;
  const { contentHash, ...sourceIdentity } = source;
  const rebound = createStoryEvidence({ ...input, source: sourceIdentity }, sourceDocument, options);
  if (canonicalEvidenceJson(rebound) !== canonicalEvidenceJson(evidence)) throw new Error("Evidence does not match its captured source.");
  return evidence;
}
const manifestShapeSchema = z.object({
  version: z.enum(["generation-evidence-v1", "generation-evidence-v2"]), attemptId: z.string().uuid(), producingRequestHash: hashSchema,
  entries: z.array(storyEvidenceSchema), requiredReviewEvidenceIds: z.array(hashSchema), manifestHash: hashSchema
}).strict();
export type GenerationEvidenceManifest = DeepReadonly<z.infer<typeof manifestShapeSchema>>;
export function generationEvidenceManifestHash(value: Omit<GenerationEvidenceManifest, "manifestHash"> & { readonly manifestHash?: string }): string {
  const { manifestHash: ignored, ...body } = value;
  return sha256Hex(canonicalEvidenceJson(body));
}
export const generationEvidenceManifestSchema = manifestShapeSchema.superRefine((value, context) => {
  const ids = new Set(value.entries.map((entry) => entry.id));
  if (ids.size !== value.entries.length) context.addIssue({ code: "custom", path: ["entries"], message: "Evidence IDs must be unique." });
  if (new Set(value.requiredReviewEvidenceIds).size !== value.requiredReviewEvidenceIds.length || value.requiredReviewEvidenceIds.some((id) => !ids.has(id))) {
    context.addIssue({ code: "custom", path: ["requiredReviewEvidenceIds"], message: "Required review evidence must be a unique subset of supplied entries." });
  }
  if (generationEvidenceManifestHash(value) !== value.manifestHash) context.addIssue({ code: "custom", path: ["manifestHash"], message: "Manifest hash does not match canonical content." });
});
export const generationContextSnapshotSchema = z.object({
  version: z.literal("current-continuity-v3"), ownerUserId: z.string().uuid(), campaignId: z.string().uuid(), worldVersionId: z.string().uuid(),
  baseIdentity: generationBaseIdentityV3Schema, protectedAuthority: generationContextAuthoritySchema.required({ characterAuthority: true }),
  candidates: z.array(storyEvidenceSchema), manifest: generationEvidenceManifestSchema
}).strict();
export type GenerationContextSnapshot = DeepReadonly<z.infer<typeof generationContextSnapshotSchema>>;
