import { z } from "zod";
import { physicalTextAccountingSchema } from "./physical-text-accounting.js";
import { frozenResponseContractsV2Schema, frozenResponseProviderType } from "./generation-response-contract.js";
import { authoringTextOperationV2Schema } from "./provider-output-schema.js";
import { textExecutionPlanSchema, textExecutionRouteBasisSchema } from "./text-execution-plan.js";
import { apiTimestampSchema } from "./http.js";
import {
  playableCharacterSchema,
  worldContentSchema,
  type PlayableCharacter,
  type WorldContent
} from "./world-library.js";
import {
  sourceAuthoringInputSchema,
  sourceAuthoringViewSchema,
  sourceFactReviewSchema,
  sourceFactSchema
} from "./source-authoring.js";
import { responseContractProviderTypeSchema } from "./text-response-format.js";

export const authoringStageSchema = z.enum(["world", "character", "organizer", "source"]);
export const authoringIssueSchema = z.object({
  path: z.string().max(500),
  code: z.string().max(100),
  message: z.string().max(500)
}).strict();
export const authoringFailureCodeSchema = z.enum([
  "invalid_authoring_output",
  "authoring_output_limit",
  "authoring_provider_unavailable",
  "authoring_provider_timeout",
  "authoring_provider_rejected",
  "authoring_context_exceeded",
  "authoring_conflict",
  "authoring_expired",
  "authoring_cancelled",
  "authoring_retry_exhausted",
  "authoring_apply_unavailable",
  "source_requires_larger_context",
  "source_coverage_incomplete",
  "source_evidence_invalid",
  "choose_source_facts",
  "source_review_conflict"
]);
export const authoringFailureSchema = z.object({
  code: authoringFailureCodeSchema,
  stage: authoringStageSchema,
  retryable: z.boolean(),
  issues: z.array(authoringIssueSchema).max(20),
  correlationId: z.string().trim().min(1).max(200).optional()
}).strict();

export type AuthoringStage = z.infer<typeof authoringStageSchema>;
export type AuthoringIssue = z.infer<typeof authoringIssueSchema>;
export type AuthoringFailure = z.infer<typeof authoringFailureSchema>;

export const authoringKindSchema = z.enum(["world_concept", "character", "story_source"]);
export const authoringJobStatusSchema = z.enum([
  "queued", "running", "awaiting_review", "recoverable", "failed",
  "cancel_requested", "cancelled", "applied", "expired"
]);
export const authoringStageStatusSchema = z.enum([
  "queued", "running", "validated", "recoverable", "failed", "cancelled"
]);

const authoringIdSchema = z.string().trim().min(1).max(200);
const authoringRevisionSchema = z.number().int().nonnegative();
const authoringDraftRevisionSchema = z.number().int().positive();
const authoringPromptSchema = z.string().trim().min(1).max(200_000);
const authoringIdempotencyKeySchema = z.string().trim().min(1).max(512);

export const authoringTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("new_world") }).strict(),
  z.object({
    kind: z.literal("world_draft"),
    worldId: authoringIdSchema,
    expectedRevision: authoringDraftRevisionSchema,
    characterId: authoringIdSchema.optional()
  }).strict()
]);

const worldConceptSubmitSchema = z.object({
  kind: z.literal("world_concept"),
  idempotencyKey: authoringIdempotencyKeySchema,
  target: authoringTargetSchema,
  prompt: authoringPromptSchema
}).strict();

const characterSubmitSchema = z.object({
  kind: z.literal("character"),
  idempotencyKey: authoringIdempotencyKeySchema,
  target: authoringTargetSchema,
  prompt: authoringPromptSchema,
  content: worldContentSchema,
  characterId: authoringIdSchema.optional(),
  /** Builds the complete character from what an import stored for the selected one. */
  completeImport: z.literal(true).optional()
}).strict().superRefine((value, context) => {
  if (value.completeImport && value.characterId === undefined && (value.target.kind === "new_world" || value.target.characterId === undefined)) {
    context.addIssue({ code: "custom", path: ["completeImport"], message: "Completing an import needs a selected character." });
  }
  if (value.target.kind === "new_world" && value.characterId !== undefined && !value.content.playableCharacters.some((character) => character.id === value.characterId)) {
    context.addIssue({ code: "custom", path: ["characterId"], message: "The selected character must belong to the submitted local world." });
  }
  if (value.target.kind === "world_draft" && value.target.characterId !== undefined && value.characterId !== undefined && value.target.characterId !== value.characterId) {
    context.addIssue({ code: "custom", path: ["characterId"], message: "The selected character must match the draft target." });
  }
});

/** The sole public authoring submission union, including source intake. */
export const authoringSubmitSchema = z.discriminatedUnion("kind", [
  worldConceptSubmitSchema,
  characterSubmitSchema,
  sourceAuthoringInputSchema
]);

/**
 * Existing drafts have one durable character identity. Canonicalize the two
 * compatible request spellings before idempotency hashing and persistence.
 * New-world requests retain their root characterId because it identifies an
 * unsaved local-parent edit rather than a persisted draft target.
 */
export function normalizeAuthoringSubmitForAdmission(input: AuthoringSubmit): AuthoringSubmit {
  if (input.kind !== "character" || input.target.kind !== "world_draft") return input;
  const characterId = input.target.characterId ?? input.characterId;
  if (characterId === undefined) return input;
  const { characterId: _rootCharacterId, ...request } = input;
  return { ...request, target: { ...input.target, characterId } };
}

/** Internal durable-stage contract. It is not part of any HTTP response projection. */
export const authoringWorldOutlineSchema = z.object({
  title: z.string().trim().min(1).max(500),
  genre: z.string().trim().min(1).max(500),
  tone: z.string().trim().min(1).max(500),
  backgroundStory: z.string().trim().min(1).max(100_000),
  premise: z.string().trim().min(1).max(100_000),
  firstAction: z.string().trim().min(1).max(100_000),
  rules: z.string().trim().max(100_000),
  seeds: z.array(z.object({
    id: z.string().trim().min(1).max(200),
    name: z.string().trim().min(1).max(500),
    role: z.string().trim().min(1).max(1_000),
    concept: z.string().trim().min(1).max(10_000),
    narrativeHook: z.string().trim().min(1).max(10_000)
  }).strict()).max(100),
  rpgStats: z.array(z.unknown()).max(10_000),
  defaultTriggers: z.array(z.unknown()).max(10_000),
  eventTriggers: z.array(z.unknown()).max(10_000)
}).strict();

export const authoringStageOutputSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("outline"), outline: authoringWorldOutlineSchema }).strict(),
  z.object({ kind: z.literal("character"), character: playableCharacterSchema }).strict(),
  z.object({ kind: z.literal("source_plan"), chunks: z.array(z.object({
    id: authoringIdSchema,
    sourceId: authoringIdSchema,
    sourceRange: z.object({ start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict(),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/u),
    spans: z.array(z.object({ paragraphId: authoringIdSchema, start: z.number().int().nonnegative(), end: z.number().int().nonnegative() }).strict()).max(200_000)
  }).strict()).min(1).max(200) }).strict(),
  z.object({ kind: z.literal("source_extraction"), facts: z.array(sourceFactSchema).max(200) }).strict(),
  z.object({
    kind: z.literal("source_world"), proposal: worldContentSchema,
    mappings: z.array(z.object({
      target: z.union([z.literal("world"), z.object({ characterRepresentativeFactId: authoringIdSchema }).strict()]),
      path: z.string().min(1), value: z.string(), supportingFactIds: z.array(authoringIdSchema).min(1)
    }).strict()).default([]),
    expansionCandidates: z.array(z.object({
      target: z.union([z.literal("world"), z.object({ characterRepresentativeFactId: authoringIdSchema }).strict()]),
      path: z.string().min(1), value: z.string(), supportingFactIds: z.array(authoringIdSchema).min(1), provenance: z.literal("invented")
    }).strict()).default([])
  }).strict()
]);

/** Safe pinned execution fields only; endpoint URLs and credentials are deliberately absent. */
const authoringExecutionSnapshotV1Schema = z.object({
  providerProfileId: z.string().trim().min(1).max(200),
  model: z.string().trim().min(1).max(500),
  configurationHash: z.string().regex(/^[0-9a-f]{64}$/u),
  contextWindowTokens: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  requestTimeoutMs: z.number().int().positive(),
  prompts: z.record(z.string().min(1).max(200), z.string().max(200_000)),
  protocols: z.record(z.string().min(1).max(200), z.string().min(1).max(1_000))
}).strict();

/** Each durable stage has a separately composed, frozen v2 plan. */
export const authoringTextOperationSchema = z.enum([
  "worldOutline",
  "worldOutlineRepair",
  "seedCharacter",
  "seedCharacterRepair",
  "standaloneCharacter",
  "standaloneCharacterRepair",
  "sourceExtraction",
  "sourceExtractionRepair",
  "sourceWorld",
  "sourceWorldRepair",
  "sourceSynthesis",
  "sourceSynthesisRepair",
  "sourceCharacter",
  "sourceCharacterRepair"
]);

const authoringExecutionSnapshotV2LegacySchema = authoringExecutionSnapshotV1Schema.extend({
  version: z.literal(2),
  textExecutionPlans: z.partialRecord(authoringTextOperationSchema, textExecutionPlanSchema)
    .refine((plans) => Object.keys(plans).length > 0)
}).strict();

const authoringExecutionSnapshotV3FieldsSchema = authoringExecutionSnapshotV1Schema.extend({
  version: z.literal(3),
  providerType: responseContractProviderTypeSchema,
  requestConfiguration: z.object({ httpReferer: z.string().trim().min(1).max(2_000).optional() }).strict(),
  routeBasis: textExecutionRouteBasisSchema,
  frozenResponseContracts: frozenResponseContractsV2Schema,
  textExecutionPlans: z.partialRecord(authoringTextOperationV2Schema, textExecutionPlanSchema)
    .refine((plans) => Object.keys(plans).length > 0),
  trustedOperationPrompts: z.partialRecord(authoringTextOperationV2Schema, z.string().trim().min(1).max(200_000))
    .refine((prompts) => Object.keys(prompts).length > 0)
}).strict();
const matchesFrozenProvider = (snapshot: Pick<z.infer<typeof authoringExecutionSnapshotV3FieldsSchema>, "providerType" | "frozenResponseContracts">) =>
  snapshot.providerType === frozenResponseProviderType(snapshot.frozenResponseContracts);
const frozenProviderMismatch = { path: ["providerType"], message: "Authoring provider type must match the frozen response authority." };

/** The Auxiliary model of a job that has one. The job asks it first; the snapshot around it belongs to the story model. */
const auxiliaryExecution = {
  auxiliary: z.object({
    source: z.enum(["campaign_auxiliary", "default_auxiliary"]),
    snapshot: z.union([
      authoringExecutionSnapshotV1Schema,
      authoringExecutionSnapshotV2LegacySchema,
      authoringExecutionSnapshotV3FieldsSchema.refine(matchesFrozenProvider, frozenProviderMismatch)
    ])
  }).strict().optional()
};

/**
 * V1 is retained byte-for-byte and plan-only V2 stays explicit for historical
 * jobs. Bound V3 cannot downgrade to either format when contract fields vanish.
 */
export const authoringExecutionSnapshotSchema = z.union([
  authoringExecutionSnapshotV1Schema.extend(auxiliaryExecution).strict(),
  authoringExecutionSnapshotV2LegacySchema.extend(auxiliaryExecution).strict(),
  authoringExecutionSnapshotV3FieldsSchema.extend(auxiliaryExecution).strict().refine(matchesFrozenProvider, frozenProviderMismatch)
]);

export const authoringStageViewSchema = z.object({
  id: authoringIdSchema,
  key: z.string().trim().min(1).max(300),
  generation: z.number().int().nonnegative(),
  status: authoringStageStatusSchema,
  attemptCount: z.number().int().nonnegative(),
  failure: authoringFailureSchema.optional()
}).strict();

const authoringJobViewFields = {
  id: authoringIdSchema,
  revision: authoringRevisionSchema,
  status: authoringJobStatusSchema,
  target: authoringTargetSchema,
  stages: z.array(authoringStageViewSchema).max(10_000),
  expiresAt: apiTimestampSchema,
  canApply: z.boolean(),
  incomplete: z.boolean()
};

const authoringJobDetailFields = {
  ...authoringJobViewFields,
  physicalAccounting: physicalTextAccountingSchema.optional()
};

const worldConceptJobViewSchema = z.object({
  ...authoringJobDetailFields,
  kind: z.literal("world_concept"),
  result: worldContentSchema.optional(),
  request: worldConceptSubmitSchema.optional(),
  reviewedContent: worldContentSchema.optional(),
  /** Exact selection saved with the current owner review; list projections omit it. */
  reviewedStageIds: z.array(authoringIdSchema).max(10_000).optional()
}).strict();

const characterJobViewSchema = z.object({
  ...authoringJobDetailFields,
  kind: z.literal("character"),
  result: playableCharacterSchema.optional(),
  request: characterSubmitSchema.optional(),
  reviewedContent: playableCharacterSchema.optional(),
  /** Exact selection saved with the current owner review; list projections omit it. */
  reviewedStageIds: z.array(authoringIdSchema).max(10_000).optional()
}).strict();

const storySourceJobViewSchema = z.object({
  ...authoringJobDetailFields,
  kind: z.literal("story_source"),
  target: z.object({ kind: z.literal("new_world") }).strict(),
  request: sourceAuthoringInputSchema.optional(),
  /** Source synthesis produces a world proposal under the same review boundary as concept authoring. */
  result: worldContentSchema.optional(),
  reviewedContent: worldContentSchema.optional(),
  reviewedStageIds: z.array(authoringIdSchema).max(10_000).optional(),
  /** Source extraction/review is owner-only detail and is deliberately absent from list items. */
  source: sourceAuthoringViewSchema.optional()
}).strict();

/** Owner-only detail projection. It intentionally retains resumable proposal content. */
export const authoringJobViewSchema = z.discriminatedUnion("kind", [
  worldConceptJobViewSchema,
  characterJobViewSchema,
  storySourceJobViewSchema
]);

/** Safe list projection. Proposal inputs and outputs are detail-only. */
export const authoringJobListItemSchema = z.object({
  ...authoringJobViewFields,
  kind: authoringKindSchema
}).strict();

/** Compatibility discovery has no provider or proposal details. */
export const authoringCapabilitiesSchema = z.object({
  enabled: z.boolean(),
  supportedKinds: z.array(authoringKindSchema),
  limits: z.object({
    activeJobsPerOwner: z.literal(5),
    maximumInputBytes: z.literal(2 * 1024 * 1024),
    listPageSize: z.literal(20)
  }).strict()
}).strict();

export const authoringJobPageSchema = z.object({
  jobs: z.array(authoringJobListItemSchema).max(20),
  nextCursor: z.string().min(1).optional()
}).strict();

export const authoringReviewSchema = z.object({
  expectedRevision: authoringRevisionSchema,
  content: z.union([worldContentSchema, playableCharacterSchema]),
  selectedStageIds: z.array(authoringIdSchema).max(10_000)
}).strict();

export const authoringSourceSynthesisSchema = z.object({
  expectedRevision: authoringRevisionSchema
}).strict();

/** Strict command envelopes shared by the HTTP API and replacement client. */
export const authoringRetrySchema = z.object({
  stageId: authoringIdSchema,
  expectedRevision: authoringRevisionSchema
}).strict();

export const authoringRevisionCommandSchema = z.object({
  expectedRevision: authoringRevisionSchema
}).strict();

export const authoringJobListQuerySchema = z.object({
  cursor: z.string().min(1).max(2_000).optional()
}).strict();

export const authoringApplySchema = z.object({
  expectedRevision: authoringRevisionSchema,
  idempotencyKey: authoringIdempotencyKeySchema,
  selectedStageIds: z.array(authoringIdSchema).max(10_000),
  content: z.union([worldContentSchema, playableCharacterSchema])
}).strict();

export const authoringApplyReceiptSchema = z.object({
  jobId: authoringIdSchema,
  worldId: authoringIdSchema,
  draftRevision: authoringRevisionSchema,
  characterId: authoringIdSchema.optional()
}).strict();

export const authoringJobCommandContextSchema = z.object({
  kind: authoringKindSchema,
  target: authoringTargetSchema
}).strict();

export function parseAuthoringCommandForJob(
  context: AuthoringJobCommandContext,
  command: "review" | "apply",
  input: unknown
): AuthoringReview | AuthoringApply {
  const parsed = command === "review" ? authoringReviewSchema.parse(input) : authoringApplySchema.parse(input);
  const content = context.kind === "world_concept"
    ? worldContentSchema.parse(parsed.content)
    : context.kind === "story_source"
      ? worldContentSchema.parse(parsed.content)
      : playableCharacterSchema.parse(parsed.content);
  return { ...parsed, content } as AuthoringReview | AuthoringApply;
}

export type AuthoringKind = z.infer<typeof authoringKindSchema>;
export type AuthoringJobStatus = z.infer<typeof authoringJobStatusSchema>;
export type AuthoringStageStatus = z.infer<typeof authoringStageStatusSchema>;
export type AuthoringTarget = z.infer<typeof authoringTargetSchema>;
export type AuthoringSubmit = z.infer<typeof authoringSubmitSchema>;
export type AuthoringStageView = z.infer<typeof authoringStageViewSchema>;
export type AuthoringJobView = z.infer<typeof authoringJobViewSchema>;
export type AuthoringJobListItem = z.infer<typeof authoringJobListItemSchema>;
export type AuthoringCapabilities = z.infer<typeof authoringCapabilitiesSchema>;
export type AuthoringJobPage = z.infer<typeof authoringJobPageSchema>;
export type AuthoringReview = z.infer<typeof authoringReviewSchema>;
export type AuthoringSourceSynthesis = z.infer<typeof authoringSourceSynthesisSchema>;
export type AuthoringRetry = z.infer<typeof authoringRetrySchema>;
export type AuthoringRevisionCommand = z.infer<typeof authoringRevisionCommandSchema>;
export type AuthoringApply = z.infer<typeof authoringApplySchema>;
export type AuthoringApplyReceipt = z.infer<typeof authoringApplyReceiptSchema>;
export type AuthoringJobCommandContext = z.infer<typeof authoringJobCommandContextSchema>;
export type AuthoringResult = WorldContent | PlayableCharacter;
export type AuthoringWorldOutline = z.infer<typeof authoringWorldOutlineSchema>;
export type AuthoringStageOutput = z.infer<typeof authoringStageOutputSchema>;
export type AuthoringExecutionSnapshot = z.infer<typeof authoringExecutionSnapshotSchema>;
export type AuthoringTextOperation = z.infer<typeof authoringTextOperationSchema>;
