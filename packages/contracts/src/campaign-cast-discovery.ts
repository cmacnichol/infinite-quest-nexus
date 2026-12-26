import { z } from "zod";
import { castCharacterSchema, castFieldSchema, castTrackedFieldSchema, castScopeSchema, castBoundarySchema, castWriteBase, castWriteResultSchema, type CastAuthoredPath, type CastTrackedField } from "./campaign-cast.js";
import { fleshOutReviewItemSchema } from "./campaign-cast-flesh-out.js";

export const CAST_DISCOVERY_PROTOCOL = "cast-discovery-v1";
export const castIdentityPolicySchema = z.enum(["strict", "unique_name", "confident_v3"]);
export type CastIdentityPolicy = z.infer<typeof castIdentityPolicySchema>;
export const castIdentityBasisSchema = z.enum(["new_identity", "corroborated", "unique_name", "unique_world_name", "user_confirmed"]);
export type CastIdentityBasis = z.infer<typeof castIdentityBasisSchema>;
export const castDiscoveryPromptIdentifierSchema = z.enum(["cast-discovery-prompt-v1", "cast-discovery-prompt-v2", "cast-discovery-prompt-v3"]);
export type CastDiscoveryPromptIdentifier = z.infer<typeof castDiscoveryPromptIdentifierSchema>;
/** The prompt each identity policy freezes at admission. */
export const castDiscoveryPolicyPrompt = {
  strict: "cast-discovery-prompt-v1", unique_name: "cast-discovery-prompt-v2", confident_v3: "cast-discovery-prompt-v3"
} as const satisfies Record<CastIdentityPolicy, CastDiscoveryPromptIdentifier>;
/** How stated facts are judged. Separate from the identity policy; a frozen job without one is `strict`. */
export const castFactPolicySchema = z.enum(["strict", "sentence_v2", "outfit_v3"]);
export type CastFactPolicy = z.infer<typeof castFactPolicySchema>;
/** The fact policies this build runs. Discovery work frozen under any other one is held for a newer build. */
export const CAST_RUNNABLE_FACT_POLICIES: readonly CastFactPolicy[] = ["strict", "sentence_v2", "outfit_v3"];
/** `outfit_v3` keeps the sentence rules for every fact and adds changes of clothes. */
export const usesSentenceFacts = (policy: CastFactPolicy | undefined): boolean => policy === "sentence_v2" || policy === "outfit_v3";
/** Use the same policy order for capability displays and persisted scan admission. */
export function preferredCastVerification<T>(verified: (policy: CastFactPolicy) => T | undefined): T | undefined {
  return verified("outfit_v3") ?? verified("sentence_v2") ?? verified("strict");
}

/** The response schema each fact policy freezes at admission. */
export const castFactPolicyOutputSchemaVersion = {
  strict: "cast-discovery-v1", sentence_v2: "cast-discovery-v2", outfit_v3: "cast-discovery-v3"
} as const satisfies Record<CastFactPolicy, string>;
/** The `version` that an answer under each fact policy carries. */
export const castFactPolicyOutputVersion = { strict: 1, sentence_v2: 2, outfit_v3: 3 } as const satisfies Record<CastFactPolicy, number>;
/** For an answer without a frozen policy, such as a model's test answer. */
export const castFactPolicyOfAnswer = (answer: unknown): CastFactPolicy => castFactPolicySchema.options.find((policy) =>
  castFactPolicyOutputVersion[policy] === (answer as { version?: unknown } | null)?.version) ?? "strict";
export const castDiscoveryFrozenIdentitySchema = z.object({
  // Never defaulted: a `strict` admission is stored without the key, so an older build can still read it.
  factPolicy: castFactPolicySchema.optional(),
  identityPolicy: castIdentityPolicySchema.default("strict"),
  promptIdentifier: castDiscoveryPromptIdentifierSchema.default("cast-discovery-prompt-v1")
}).strict().refine((value) => castDiscoveryPolicyPrompt[value.identityPolicy] === value.promptIdentifier, "Invalid discovery policy and prompt combination.");
export const CAST_DISCOVERY_TIMEOUT_MS = 300000;
export const CAST_DISCOVERY_MAX_TIMEOUT_MS = 3600000;
/**
 * The most that a compatible server's model may write for one tracking request. The longest answer seen for a real turn has 1,971
 * tokens, and a longer one is asked for in halves. Without it a model that does not stop writes until the limit of its profile.
 */
export const CAST_DISCOVERY_MAX_OUTPUT_TOKENS = 4096;
/** OpenAI and OpenRouter count a model's thinking as output, so their requests keep the limit of the profile. */
export const castDiscoveryOutputLimit = (providerType: string): { maxOutputTokens?: number } =>
  providerType === "openai_compatible" ? { maxOutputTokens: CAST_DISCOVERY_MAX_OUTPUT_TOKENS } : {};
// Existing durable jobs retain their original frozen execution policy. A newer one freezes the provider profile's deadline.
export function isCastDiscoveryTimeout(value: unknown): value is number {
  return value === 30000 || value === 120000
    || (Number.isSafeInteger(value) && (value as number) >= CAST_DISCOVERY_TIMEOUT_MS && (value as number) <= CAST_DISCOVERY_MAX_TIMEOUT_MS);
}
const factCount = z.number().int().nonnegative();
/**
 * What became of the facts that a tracking answer proposed, for each field. Every proposed fact is recorded, held for a person or dropped.
 * Field names and reason codes only: the story's text never enters a receipt or a log.
 */
export const castFactCountsSchema = z.partialRecord(castTrackedFieldSchema, z.object({ proposed: factCount, recorded: factCount,
  held: z.record(z.string(), factCount), dropped: z.record(z.string(), factCount) }).strict());
export type CastFactCounts = z.infer<typeof castFactCountsSchema>;
const factTotals = z.object({ proposed: factCount, recorded: factCount, held: factCount, dropped: factCount }).strict();
/** The turns that `recentFacts` adds up. */
export const CAST_RECENT_FACT_TURNS = 20;
export const castDiscoveryStatusSchema = z.object({
  enabled: z.boolean(), activeTurnNumber: z.number().int().nonnegative(),
  coverageStartTurn: z.number().int().positive().nullable(), trackedThroughTurn: z.number().int().nonnegative().nullable(),
  state: z.enum(["disabled", "not_enrolled", "catching_up", "failed", "complete"]),
  automaticJobs: z.object({
    queued: z.number().int().nonnegative(), runningTurn: z.number().int().positive().nullable(),
    retryWait: z.number().int().nonnegative(), failed: z.number().int().nonnegative(), complete: z.number().int().nonnegative()
  }).strict().optional(),
  unresolvedCount: z.number().int().nonnegative(),
  /** Facts from the latest turns. Absent while no counted turn proposed one. */
  recentFacts: z.object({ fromTurn: z.number().int().positive(), throughTurn: z.number().int().positive(), all: factTotals, clothing: factTotals }).strict().optional(),
  /** A model that tracks this campaign now and that lately kept writing until its limit without a usable answer. Absent: there is none. */
  runawayModel: z.object({ model: z.string().min(1), answers: z.number().int().positive() }).strict().optional(),
  firstGap: z.object({ turnNumber: z.number().int().positive(), jobId: z.uuid().nullable(),
    status: z.enum(["missing", "queued", "running", "retry_wait", "failed", "cancelled"]),
    diagnosticCode: z.enum(["admission_unavailable", "provider_timeout", "provider_failed", "invalid_output", "output_limit", "runaway_output",
      "source_requires_manual_scan", "publication_failed"]).nullable() }).strict().nullable()
}).strict();
export type CastDiscoveryStatus = z.infer<typeof castDiscoveryStatusSchema>;
const evidence = z.object({ paragraphId: z.string().min(1).max(200), quote: z.string().min(1).max(1000) }).strict();
const castDiscoveryCandidateBaseSchema = z.object({
  localKey: z.string().min(1).max(100), name: z.string().trim().min(1).max(200),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20), existingCharacterId: z.uuid().nullable(),
  identityEvidence: z.array(evidence).min(1).max(8),
  observations: z.array(evidence.extend({ field: castFieldSchema, value: z.string().min(1).max(2000),
    mode: z.enum(["fact", "claim"]), speakerCharacterId: z.uuid().nullable() }).strict()).max(20)
}).strict();
// Persisted proposals can contain fields introduced by a newer writer.
export const castDiscoveryCandidateSchema = castDiscoveryCandidateBaseSchema;
export const castPersistedCandidateSchema = castDiscoveryCandidateBaseSchema.extend({
  observations: z.array(castDiscoveryCandidateBaseSchema.shape.observations.element.extend({ field: castTrackedFieldSchema })).max(20)
}).strict();
export const castDiscoveryOutputSchema = z.object({ version: z.literal(1), characters: z.array(castDiscoveryCandidateSchema).max(20) }).strict()
  .refine((value) => new Set(value.characters.map((person) => person.localKey)).size === value.characters.length, "Duplicate local character keys.");
/** The `sentence_v2` output: the same shape, and an observation may name any tracked field. */
export const castDiscoveryOutputV2Schema = z.object({ version: z.literal(2), characters: z.array(castPersistedCandidateSchema).max(20) }).strict()
  .refine((value) => new Set(value.characters.map((person) => person.localKey)).size === value.characters.length, "Duplicate local character keys.");
/** The garments of one change, each with the words of the story that show it. */
export const CAST_CLOTHING_MAX_ITEMS = 12;
const garments = z.array(evidence.extend({ item: z.string().trim().min(1).max(200) }).strict()).max(CAST_CLOTHING_MAX_ITEMS);
/**
 * What a person put on and took off. The application builds the new outfit from it, so a model never has to write a whole one.
 * `whole`: these are other clothes, and nothing of the old outfit stays.
 */
export const castClothingChangeSchema = z.object({ wears: garments, tookOff: garments, whole: z.boolean() }).strict();
export type CastClothingChange = z.infer<typeof castClothingChangeSchema>;
/**
 * The facts about one person in an `outfit_v3` answer. A model that repeats itself fills a list up to its limit, so the limit is
 * close to what an answer needs: a first description can fill the eleven appearance fields. Older formats allow 20.
 */
export const CAST_OUTFIT_MAX_FACTS = 12;
/** The `outfit_v3` output: `sentence_v2`, and clothes stand in a field of their own. */
export const castDiscoveryOutputV3Schema = z.object({ version: z.literal(3),
  characters: z.array(castPersistedCandidateSchema.extend({ outfit: castClothingChangeSchema.nullable(),
    observations: z.array(castPersistedCandidateSchema.shape.observations.element).max(CAST_OUTFIT_MAX_FACTS) }).strict()).max(20) }).strict()
  .refine((value) => new Set(value.characters.map((person) => person.localKey)).size === value.characters.length, "Duplicate local character keys.");
/** The frozen fact policy chooses the parser. The output never chooses its own. */
export function castDiscoveryOutputSchemaFor(factPolicy: CastFactPolicy = "strict") {
  return factPolicy === "outfit_v3" ? castDiscoveryOutputV3Schema : factPolicy === "sentence_v2" ? castDiscoveryOutputV2Schema : castDiscoveryOutputSchema;
}
export const castDiscoverySourceSchema = z.object({
  scope: castScopeSchema, turnId: z.uuid(), turnNumber: z.number().int().positive(), narrationRevision: z.number().int().nonnegative(),
  sourceHash: z.string().regex(/^[a-f0-9]{64}$/u), timelineRevision: z.number().int().nonnegative(),
  paragraphs: z.array(z.object({ id: z.string().min(1).max(200), text: z.string().min(1) }).strict()).min(1)
}).strict().refine((value) => new Set(value.paragraphs.map((paragraph) => paragraph.id)).size === value.paragraphs.length,
  "Duplicate source paragraph IDs.");
export type CastDiscoveryCandidate = z.infer<typeof castDiscoveryCandidateSchema>;
export type CastPersistedCandidate = z.infer<typeof castPersistedCandidateSchema>;
export type CastDiscoveryOutput = z.infer<typeof castDiscoveryOutputSchema> | z.infer<typeof castDiscoveryOutputV2Schema> | z.infer<typeof castDiscoveryOutputV3Schema>;
export type CastDiscoverySource = z.infer<typeof castDiscoverySourceSchema>;

export const castDiscoveryIdentitySnapshotSchema = z.object({
  revision: z.number().int().nonnegative(), characters: z.array(castCharacterSchema), worldVersionId: z.uuid(),
  historicalNames: z.array(z.object({ characterId: z.uuid(), name: z.string().min(1).max(200) }).strict()).optional(),
  identityHints: z.array(z.object({ characterId: z.uuid(), hints: z.array(z.string().min(1).max(2000)).max(20) }).strict()).optional(),
  seedActivations: z.array(z.object({ characterId: z.uuid(), seedEventId: z.uuid(), worldVersionId: z.uuid(), entityId: z.string().min(1).max(200) }).strict()).optional(),
  representedWorldCharacters: z.array(z.object({ characterId: z.uuid(), entityId: z.string().min(1).max(200), equivalentEntityIds: z.array(z.string().min(1).max(200)).max(20).optional(), name: z.string().min(1).max(200),
    aliases: z.array(z.string().min(1).max(200)).max(20), identityHints: z.array(z.string().min(1).max(2000)).max(20).optional() }).strict()).optional(),
  worldCharacters: z.array(z.object({ entityId: z.string().min(1).max(200), equivalentEntityIds: z.array(z.string().min(1).max(200)).max(20).optional(), name: z.string().min(1).max(200),
    aliases: z.array(z.string().min(1).max(200)).max(20), identityHints: z.array(z.string().min(1).max(2000)).max(20).optional() }).strict()),
  // Only `outfit_v3` work has these two, because an older build refuses a snapshot with a key that it does not know.
  /** Whom the narration calls "you". */
  pointOfViewCharacterId: z.uuid().optional(),
  /** What each person wore before this source. */
  outfits: z.array(z.object({ characterId: z.uuid(), clothing: z.string().min(1).max(2000) }).strict()).optional()
}).strict();
export type CastDiscoveryIdentitySnapshot = z.infer<typeof castDiscoveryIdentitySnapshotSchema>;

export const retryCastDiscoverySchema = z.object(castWriteBase).strict();
export const castDiscoveryRetryResultSchema = z.object({ jobId: z.uuid(), retryGeneration: z.number().int().positive() }).strict();
export const castDiscoveryDismissResultSchema = z.object({ dismissed: z.number().int().nonnegative() }).strict();
export type CastDiscoveryDismissResult = z.infer<typeof castDiscoveryDismissResultSchema>;
export type RetryCastDiscovery = z.infer<typeof retryCastDiscoverySchema>;
export type CastDiscoveryRetryResult = z.infer<typeof castDiscoveryRetryResultSchema>;

export const castCandidateQuerySchema = z.object({ cursor: z.uuid().optional(), limit: z.coerce.number().int().min(1).max(50).default(20),
  view: z.enum(["all", "matches", "details", "review"]).default("all") }).strict();
/** Candidate and pending-detail `reason` for a lasting story change to a character with an authored profile; clients render it as a Profile Edit Proposal. */
export const PROFILE_EDIT_PROPOSAL_REASON = "profile_edit_proposal";
/** Pending-detail reasons for a status the story does not settle. Confirm saves a State Edit; nothing else can. */
export const STATUS_CLAIM_REASON = "status_claim";
export const STATUS_AFTER_DEATH_REASON = "status_after_death";
export const isStatusReviewReason = (reason: string) => reason === STATUS_CLAIM_REASON || reason === STATUS_AFTER_DEATH_REASON;
/** The authored profile path a Profile Edit Proposal on this cast field replaces (D51: appearance maps to its other visual details). */
export function authoredPathForCastField(field: CastTrackedField): CastAuthoredPath {
  return (field === "appearance.description" ? "appearance.otherVisualDetails" : field) as CastAuthoredPath;
}
/** Who an unresolved identity probably is, best target first. `answer` is null when only the user can tell, so accepting every suggestion never settles an ambiguity. */
export const castIdentitySuggestionSchema = z.object({
  answer: z.enum(["same_as", "new_character", "not_a_character"]).nullable(),
  targets: z.array(z.object({ characterId: z.uuid(), reason: z.enum(["exact_name", "learned_alias", "proposed", "name_part"]) }).strict()).max(3)
}).strict();
export type CastIdentitySuggestion = z.infer<typeof castIdentitySuggestionSchema>;
export const castPendingCandidateSchema = z.object({ id: z.uuid(), reason: z.string().min(1).max(100), proposal: castPersistedCandidateSchema,
  resolvedCharacterId: z.uuid().optional(), suggestedCharacterId: z.uuid().optional(),
  /** Unresolved identities in the `review` view only. */
  suggestion: castIdentitySuggestionSchema.optional(),
  reviewRevision: z.number().int().nonnegative().optional(),
  reviewDetails: z.array(z.object({ observationIndex: z.number().int().min(0).max(19), observation: castPersistedCandidateSchema.shape.observations.element }).strict()).max(20).optional(),
  details: z.array(z.object({ observationIndex: z.number().int().min(0).max(19), field: castTrackedFieldSchema,
    value: z.string().max(2000), quote: z.string().max(1000), reason: z.string(), canAcceptObservation: z.boolean().optional(), acceptDisabledReason: z.enum(["retracted_source", "source_not_eligible"]).optional(), allowedActions: z.array(z.enum(["accept", "confirm", "dismiss"])).optional(), sourceHash: z.string().regex(/^[a-f0-9]{64}$/u),
    /** Profile Edit Proposals only: the authored value at the path Apply replaces. A response field, never stored. */
    currentValue: z.string().max(20_000).optional(),
    /** Starting Character Profile Edit Proposals only: the campaign profile revision `currentValue` was read at. A response field, never stored. */
    profileRevision: z.number().int().nonnegative().optional() }).strict()).optional(),
  source: z.object({ turnId: z.uuid(), turnNumber: z.number().int().positive(), narrationRevision: z.number().int().nonnegative(), sourceHash: z.string().regex(/^[a-f0-9]{64}$/u).optional() }).strict() }).strict();
export const castCandidateListSchema = z.object({ revision: z.number().int().nonnegative(), boundary: castBoundarySchema,
  candidates: z.array(castPendingCandidateSchema).max(50), nextCursor: z.uuid().nullable(),
  /** Every actionable item in the campaign, whatever the view or page. `details` counts observations. */
  counts: z.object({ identities: z.number().int().nonnegative(), details: z.number().int().nonnegative() }).strict().optional(),
  /** Finished automatic Flesh out runs, on the first page of the `review` view only. */
  fleshOut: z.array(fleshOutReviewItemSchema).max(200).optional() }).strict();
export const resolveCastCandidateSchema = z.discriminatedUnion("action", [
  z.object({ ...castWriteBase, expectedReviewRevision: z.number().int().nonnegative().optional(), action: z.literal("attach"), characterId: z.uuid() }).strict(),
  z.object({ ...castWriteBase, expectedReviewRevision: z.number().int().nonnegative().optional(), action: z.literal("create") }).strict()
]);
export const castCandidateResolutionSchema = castWriteResultSchema.extend({ candidateId: z.uuid(), observationIds: z.array(z.uuid()).max(20),
  pendingObservations: z.array(z.object({ index: z.number().int().min(0).max(19), reason: z.string().min(1).max(100) }).strict()).max(20).optional() });
export type CastCandidateQuery = z.infer<typeof castCandidateQuerySchema>;
export type CastCandidateList = z.infer<typeof castCandidateListSchema>;
export type ResolveCastCandidate = z.infer<typeof resolveCastCandidateSchema>;
export type CastCandidateResolution = z.infer<typeof castCandidateResolutionSchema>;

const reviewDetailBase = { ...castWriteBase, expectedReviewRevision: z.number().int().nonnegative().optional(), expectedCharacterRevision: z.number().int().nonnegative(),
  observationIndex: z.number().int().min(0).max(19), sourceHash: z.string().regex(/^[a-f0-9]{64}$/u) };
export const reviewCastDetailSchema = z.discriminatedUnion("action", [
  // Applying a Starting Character Profile Edit Proposal also fences on the campaign profile revision it was shown at.
  z.object({ ...reviewDetailBase, action: z.literal("confirm"), confirmedValue: z.string().max(2000).optional(),
    expectedProfileRevision: z.number().int().nonnegative().optional() }).strict(),
  z.object({ ...reviewDetailBase, action: z.literal("accept") }).strict(),
  z.object({ ...reviewDetailBase, action: z.literal("dismiss") }).strict()
]);
export const reviewCastDetailResultSchema = castWriteResultSchema.extend({ candidateId: z.uuid(), observationIndex: z.number().int().min(0).max(19), disposition: z.enum(["confirm", "accept", "dismiss"]), observationId: z.uuid().optional() });
export type ReviewCastDetail = z.infer<typeof reviewCastDetailSchema>;
export type ReviewCastDetailResult = z.infer<typeof reviewCastDetailResultSchema>;
