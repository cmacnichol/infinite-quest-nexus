import { z } from "zod";
import { STORY_RETRIEVAL_OPTIONS } from "./story-memory-policy.js";
import { generationResponseFormatProjectionSchema } from "./generation-response-format-projection.js";
import {
  campaignBranchSchema,
  campaignRewindSchema,
  campaignRuntimeStateSchema,
  campaignRuntimeStateUpdateSchema,
  campaignTrackerSchema,
  generationJobSnapshotSchema,
  generationJobStatusSchema,
  generationStreamSnapshotSchema,
  PUBLIC_GENERATION_FAILURE_CODE,
  PUBLIC_GENERATION_FAILURE_MESSAGE,
  playerEventTriggerSchema,
  playerRpgStatSchema,
  turnInputModeSchema,
  turnInputModeSourceSchema
} from "./generation.js";
import { generationFailureDiagnosticProjectionSchema, generationReviewSummarySchema, generationReviewTransportSchema } from "./generation-review.js";
export { generationReviewDecisionRequestSchema, generationReviewDetailSchema } from "./generation-review.js";
import { safeGenerationDiagnosticSchema } from "./story-prompt.js";
import { apiTimestampSchema } from "./http.js";
import { chronicleRetrievalAuditSchema } from "./memory.js";
import { storyContextBudgetTokensSchema, storyLengthProfileSchema } from "./story-settings.js";
import { userProfileSchema, userProfileUpdateSchema } from "./users.js";
import { campaignCreateSchema, playableCharacterSchema, worldCreateSchema } from "./world-library.js";
import { campaignTurnControlStyleSchema } from "./campaign-generation-policy.js";
import { campaignCharacterSettingsSchema, characterTrackingProviderChoiceSchema } from "./campaign-character-settings.js";
import { safeProviderProfileViewSchema } from "./provider-profile-view.js";
import { auxiliaryModelChoiceSchema } from "./provider-roles.js";

const generationStatusSchema = generationJobStatusSchema.shape.status;
const nullableObjectSchema = z.record(z.string(), z.unknown()).nullable();

const reportedCostSchema = z.object({
  amount: z.string(),
  currency: z.string().trim().min(1),
  byCategory: z.object({
    story: z.string(),
    image: z.string(),
    memory: z.string()
  })
});

const campaignCostInformationSchema = z.object({
  amount: z.string(),
  currency: z.string().trim().min(1),
  textGenerationAmount: z.string(),
  imageGenerationAmount: z.string(),
  memoryAmount: z.string()
});

export const campaignSummarySchema = campaignCharacterSettingsSchema.extend({
  id: z.uuid(),
  title: z.string().trim().min(1),
  status: z.enum(["active", "archived"]),
  activeTurnNumber: z.number().int().min(0),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  storyLengthProfile: storyLengthProfileSchema,
  storyContextBudgetTokens: storyContextBudgetTokensSchema,
  turnControlStyle: campaignTurnControlStyleSchema,
  selectedCharacterId: z.string().nullable(),
  selectedCharacterName: z.string().nullable(),
  worldId: z.uuid(),
  worldTitle: z.string(),
  worldVersionId: z.uuid(),
  textProviderProfileId: z.uuid().nullable(),
  imageProviderProfileId: z.uuid().nullable(),
  /** The profile that the campaign names for character tracking. An older client reads null as the story text provider. */
  characterTrackingProviderProfileId: z.uuid().nullable().default(null),
  /** Absent from an older server, where the profile above is all there is. */
  characterTrackingProviderChoice: characterTrackingProviderChoiceSchema.optional(),
  /** Absent from an older server, which has only the default. */
  auxiliaryModelChoice: auxiliaryModelChoiceSchema.default("default"),
  worldVersionNumber: z.number().int().positive(),
  latestWorldVersionNumber: z.number().int().positive(),
  worldUpdateAvailable: z.boolean(),
  costInformation: z.array(campaignCostInformationSchema)
});

export const campaignListResponseSchema = z.object({
  campaigns: z.array(campaignSummarySchema)
});

export const metaResponseSchema = z.object({
  application: z.object({
    name: z.literal("Infinite Quest Nexus"),
    version: z.string().trim().min(1),
    commit: z.string().nullable(),
    builtAt: z.string().nullable()
  }),
  capabilities: z.object({
    systemArchive: z.boolean(),
    castEditing: z.boolean().optional().default(false),
    castContext: z.boolean().optional().default(false),
    castPresets: z.boolean().optional().default(false),
    nativeTextExecutionPlans: z.boolean().optional().default(false)
  }).strict()
}).strict();

export const sessionResponseSchema = z.object({
  user: userProfileSchema,
  authentication: z.literal("deferred")
});

export const userProfileResponseSchema = z.object({ user: userProfileSchema });

export const providerSummarySchema = safeProviderProfileViewSchema;

export const providerListResponseSchema = z.object({ providers: z.array(providerSummarySchema) }).strict();

export const campaignRuntimeStateResponseSchema = campaignRuntimeStateSchema;
export const campaignRuntimeStateUpdateRequestSchema = campaignRuntimeStateUpdateSchema;

export const campaignRewindResponseSchema = z.object({
  campaignId: z.uuid(),
  activeTurnNumber: z.number().int().min(0),
  discardedTurnCount: z.number().int().min(0),
  stateSnapshot: z.record(z.string(), z.unknown())
});

export const campaignBranchResponseSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  activeTurnNumber: z.number().int().min(0),
  worldVersionId: z.uuid()
}).passthrough();

export const campaignCreateResponseSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  status: z.literal("active"),
  activeTurnNumber: z.literal(0),
  storyLengthProfile: storyLengthProfileSchema,
  storyContextBudgetTokens: storyContextBudgetTokensSchema,
  worldId: z.uuid(),
  worldVersionId: z.uuid(),
  worldVersionNumber: z.number().int().positive(),
  selectedCharacterId: z.string().trim().min(1),
  selectedCharacterName: z.string().trim().min(1),
  skippedStartingCast: z.array(z.object({ characterId: z.string(), name: z.string(), aliases: z.array(z.string()).default([]), reason: z.enum(["invalid_name", "invalid_alias"]) })).max(2000).default([]),
  textProviderProfileId: z.uuid().nullable(),
  imageProviderProfileId: z.uuid().nullable()
}).passthrough();

export const worldCreateResponseSchema = z.object({
  id: z.uuid(),
  title: z.string().trim().min(1),
  status: z.literal("draft"),
  imageUrl: z.string(),
  draftRevision: z.number().int().positive(),
  draftContent: z.record(z.string(), z.unknown()),
  draftBasedOnWorldVersionId: z.uuid().nullable(),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema
});

export const playableCharacterListResponseSchema = z.object({
  characters: z.array(z.object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    rpgStatCount: z.number().int().min(0),
    defaultTriggerCount: z.number().int().min(0)
  })),
  startingCastCandidates: z.array(z.object({
    id: z.string().trim().min(1), name: z.string().trim().min(1),
    campaignUse: z.enum(["playable", "supporting", "both"]),
    startingCastDefault: z.boolean(), alwaysInContext: z.boolean(),
    role: z.string(), summary: z.string()
  })),
  readiness: z.object({
    ready: z.boolean(),
    issues: z.array(z.object({ message: z.string() }).passthrough())
  }).passthrough()
});

export { campaignBranchSchema, campaignRewindSchema } from "./generation.js";
export { userProfileUpdateSchema } from "./users.js";
export { campaignCreateSchema, worldCreateSchema } from "./world-library.js";

const campaignSyncCampaignSchema = campaignCharacterSettingsSchema.extend({
  id: z.uuid(),
  title: z.string().trim().min(1),
  activeTurnNumber: z.number().int().min(0),
  worldVersionId: z.uuid(),
  storyLengthProfile: storyLengthProfileSchema,
  storyContextBudgetTokens: storyContextBudgetTokensSchema,
  turnControlStyle: campaignTurnControlStyleSchema,
  updatedAt: apiTimestampSchema,
  selectedCharacterId: z.string().nullable(),
  selectedCharacterName: z.string(),
  characterSnapshot: nullableObjectSchema,
  characterProfile: nullableObjectSchema,
  characterProfileRevision: z.number().int().min(0),
  status: z.enum(["active", "archived"])
});

const activeGenerationStatusSchema = generationStatusSchema.extract([
  "queued",
  "replacement_queued",
  "assessing",
  "generating",
  "validating",
  "committing"
]);

const pendingGenerationBaseSchema = z.object({
  id: z.uuid(),
  status: activeGenerationStatusSchema,
  action: z.string(),
  expectedTurnNumber: z.number().int().min(1),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  review: generationReviewTransportSchema.optional(),
  responseFormat: generationResponseFormatProjectionSchema.optional()
});

const pendingGenerationSchema = z.discriminatedUnion("operationKind", [
  pendingGenerationBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  pendingGenerationBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

const generationRecoveryBaseSchema = z.object({
  id: z.uuid(),
  status: z.enum(["recoverable", "failed", "completed"]),
  expectedTurnNumber: z.number().int().min(1),
  attempts: z.number().int().min(0),
  errorCode: z.literal(PUBLIC_GENERATION_FAILURE_CODE).nullable(),
  errorMessage: z.literal(PUBLIC_GENERATION_FAILURE_MESSAGE).nullable(),
  diagnostic: safeGenerationDiagnosticSchema.nullable().optional().catch(null),
  failureDiagnostic: generationFailureDiagnosticProjectionSchema.nullable().optional().catch(null),
  resultTurnId: z.uuid().nullable(),
  review: generationReviewTransportSchema.optional(),
  responseFormat: generationResponseFormatProjectionSchema.optional()
});

export const generationRecoverySchema = z.discriminatedUnion("operationKind", [
  generationRecoveryBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  generationRecoveryBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

export const campaignSyncSourceProjectionSchema = campaignSyncCampaignSchema.extend({
  campaign: campaignSyncCampaignSchema,
  world: z.object({
    id: z.uuid(),
    title: z.string(),
    versionNumber: z.number().int().positive(),
    genre: z.string(),
    tone: z.string(),
    premise: z.string(),
    backgroundStory: z.string(),
    character: z.string(),
    firstAction: z.string(),
    rules: z.string(),
    playableCharacters: z.array(playableCharacterSchema)
  }),
  playerConfig: z.object({
    selectedCharacterId: z.string().nullable(),
    selectedCharacterName: z.string(),
    characterSnapshot: nullableObjectSchema,
    characterProfile: nullableObjectSchema,
    characterProfileRevision: z.number().int().min(0),
    rpgStats: z.array(playerRpgStatSchema),
    trackers: z.array(campaignTrackerSchema),
    eventTriggers: z.array(playerEventTriggerSchema),
    useRpgStats: z.boolean(),
    suppressEventTriggers: z.boolean()
  }),
  pendingGeneration: pendingGenerationSchema.nullable(),
  generationRecovery: generationRecoverySchema.nullable()
});

const campaignSyncStatusBaseSchema = campaignSyncSourceProjectionSchema.extend({
  syncToken: z.string().min(1)
});

export const turnSummarySchema = z.object({
  id: z.uuid(),
  turnNumber: z.number().int().positive(),
  action: z.string(),
  inputMode: turnInputModeSchema,
  inputModeSource: turnInputModeSourceSchema,
  narration: z.string(),
  choices: z.array(z.string()),
  customActionSuggestion: z.string(),
  imagePrompt: z.string(),
  imageUrl: z.string().nullable(),
  acceptedAt: apiTimestampSchema,
  chronicleRetrieval: chronicleRetrievalAuditSchema.nullable(),
  reportedCost: reportedCostSchema.nullable(),
  /** Who led the turn, after merges. Null is the Starting Character. Absent from an older server. */
  pointOfViewCharacterId: z.uuid().nullable().optional()
});

export const turnListResponseSchema = z.object({
  campaignId: z.uuid(),
  turns: z.array(turnSummarySchema),
  nextCursor: z.string().min(1).nullable()
});

export const turnPageRequestSchema = z.object({
  before: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional()
});

export const syncStatusRequestSchema = z.object({
  since: z.string().min(1).optional()
});

export const campaignSyncStatusSchema = z.discriminatedUnion("turnWindowMode", [
  campaignSyncStatusBaseSchema.extend({
    turnWindowMode: z.literal("unchanged"),
    turns: z.null()
  }),
  campaignSyncStatusBaseSchema.extend({
    turnWindowMode: z.literal("replace"),
    turns: z.lazy(() => turnListResponseSchema)
  })
]);

const generationEnqueueResponseBaseSchema = z.object({
  effectiveContext: z.object({
    budgetTokens: z.number().int().positive(),
    recentTurnTarget: z.union([z.literal(1), z.literal(3)]),
    earlierTurnWindow: z.number().int().nonnegative(),
    protectsLatestScene: z.literal(true),
    retrievalRecentTurns: z.literal(STORY_RETRIEVAL_OPTIONS.recentTurns),
    compression: z.literal(STORY_RETRIEVAL_OPTIONS.compression),
    excerptPolicy: z.enum(["whole_only", "verified_spans_v1"]),
    deprecatedRequestFields: z.tuple([z.literal("budgetTokens"), z.literal("compression"), z.literal("recentTurns")])
  }).strict().optional(),
  id: z.uuid(),
  status: generationStatusSchema,
  duplicate: z.boolean(),
  resultTurnId: z.uuid().nullable().optional(),
  action: z.string().optional(),
  expectedTurnNumber: z.number().int().min(1).optional(),
  createdAt: apiTimestampSchema.optional(),
  recoveryMetadata: z.record(z.string(), z.unknown()).optional()
});

export const generationEnqueueResponseSchema = z.discriminatedUnion("operationKind", [
  generationEnqueueResponseBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  generationEnqueueResponseBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

export { generationJobSnapshotSchema, generationStreamSnapshotSchema };

export const generationResultSchema = z.object({
  id: z.uuid(),
  status: z.literal("completed"),
  campaignId: z.uuid(),
  expectedTurnNumber: z.number().int().min(1),
  resultTurnId: z.uuid(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  turnNumber: z.number().int().positive(),
  action: z.string(),
  inputMode: turnInputModeSchema,
  inputModeSource: turnInputModeSourceSchema,
  narration: z.string(),
  choices: z.array(z.string()),
  customActionSuggestion: z.string(),
  imagePrompt: z.string(),
  chronicleRetrieval: chronicleRetrievalAuditSchema.nullable(),
  modelMetadata: nullableObjectSchema,
  mechanics: nullableObjectSchema,
  acceptedAt: apiTimestampSchema,
  stateSnapshot: z.record(z.string(), z.unknown()),
  reportedCost: reportedCostSchema.nullable(),
  pointOfViewCharacterId: z.uuid().nullable().optional()
});

const generationActionStatusSchema = generationStatusSchema.extract([
  "queued",
  "replacement_queued",
  "cancelled",
  "discarded"
]);

const generationActionResponseBaseSchema = generationJobStatusSchema.pick({
  id: true
}).extend({
  status: generationActionStatusSchema
});

export const generationActionResponseSchema = z.discriminatedUnion("operationKind", [
  generationActionResponseBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  generationActionResponseBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

export type CampaignSummary = z.infer<typeof campaignSummarySchema>;
export type CampaignListResponse = z.infer<typeof campaignListResponseSchema>;
export type MetaResponse = z.infer<typeof metaResponseSchema>;
export type SessionResponse = z.infer<typeof sessionResponseSchema>;
export type UserProfileResponse = z.infer<typeof userProfileResponseSchema>;
export type ProviderListResponse = z.infer<typeof providerListResponseSchema>;
export type CampaignRuntimeStateResponse = z.infer<typeof campaignRuntimeStateResponseSchema>;
export type CampaignRewindResponse = z.infer<typeof campaignRewindResponseSchema>;
export type CampaignBranchResponse = z.infer<typeof campaignBranchResponseSchema>;
export type CampaignCreateResponse = z.infer<typeof campaignCreateResponseSchema>;
export type WorldCreateResponse = z.infer<typeof worldCreateResponseSchema>;
export type PlayableCharacterListResponse = z.infer<typeof playableCharacterListResponseSchema>;
export type CampaignSyncStatus = z.infer<typeof campaignSyncStatusSchema>;
export type GenerationRecovery = z.infer<typeof generationRecoverySchema>;
export type TurnSummary = z.infer<typeof turnSummarySchema>;
export type TurnListResponse = z.infer<typeof turnListResponseSchema>;
export type TurnPageRequest = z.input<typeof turnPageRequestSchema>;
export type SyncStatusRequest = z.input<typeof syncStatusRequestSchema>;
export type GenerationEnqueueResponse = z.infer<typeof generationEnqueueResponseSchema>;
export type GenerationResult = z.infer<typeof generationResultSchema>;
export type GenerationActionResponse = z.infer<typeof generationActionResponseSchema>;

export const worldGenerationProgressResponseSchema = z.object({
  status: z.enum(["processing", "completed", "failed", "unknown"]),
  phase: z.string(),
  progressPercent: z.number().min(0).max(100),
  message: z.string(),
  errorMessage: z.string().optional()
}).strict();
export type WorldGenerationProgressResponse = z.infer<typeof worldGenerationProgressResponseSchema>;
