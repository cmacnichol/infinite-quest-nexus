import { manifestSchemaPolicyIssue } from "./text-response-format.js";
import { OPENAI_DEFAULT_CONTEXT_TOKENS, openAiOutputDefault } from "./openai-reasoning.js";
import { isTextExecutionRole, isTextProviderRole } from "./provider-roles.js";
import { z } from "zod";
import { providerBaseUrlSchema } from "./provider-endpoint.js";
import { illustrationDescribedPeopleSchema } from "./illustration-cast.js";
import { DEFAULT_IMAGE_SIZE, imageSizeSchema } from "./image-settings.js";
import { MAX_PROVIDER_MODEL_ID_LENGTH, selectionCompatibilityId, textModelSelectionSchema } from "./provider-selection.js";
import { generationResponseFormatProjectionSchema } from "./generation-response-format-projection.js";
export {
  canonicalFactUpdateSchema,
  storyTurnOutputHistoricalSchema,
  storyTurnOutputSchema,
  type StoryTurnOutput
} from "./story-prompt.js";
import {
  MAX_CONTINUITY_OPEN_THREADS,
  safeGenerationDiagnosticSchema,
  storyTurnOutputSchema
} from "./story-prompt.js";
export {
  ILLUSTRATION_NEGATIVE_PROMPT_DEFAULT as DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT,
  ILLUSTRATION_REFINEMENT_DEFAULT as DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT
} from "./illustration-refinement-default.js";
import {
  ILLUSTRATION_NEGATIVE_PROMPT_DEFAULT as DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT,
  ILLUSTRATION_REFINEMENT_DEFAULT as DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT
} from "./illustration-refinement-default.js";
import { apiTimestampSchema } from "./http.js";
import { storyLengthProfileSchema } from "./story-settings.js";
import { generationPolicySnapshotSchema } from "./campaign-generation-policy.js";
import { generationFailureDiagnosticProjectionSchema, generationReviewTechnicalDiagnosticSchema, generationReviewTransportSchema } from "./generation-review.js";
import { textExecutionOverridesSchema } from "./text-execution-plan.js";

export const providerTypeSchema = z.enum(["lmstudio", "openrouter", "manifest", "openai_compatible", "sogni", "sogni_sdk", "anthropic", "openai"]);
export const providerRoleSchema = z.enum(["text", "image", "embedding", "intent", "auxiliary"]);

/** Only suggest budgets on creation. Explicit limits and saved profiles take precedence. */
export function providerTokenDefaults(providerType: string, providerRole: string, context?: number) {
  const useStoryBudget = isTextExecutionRole(providerRole) || providerType === "openai";
  const contextWindowTokens = context ?? (useStoryBudget ? OPENAI_DEFAULT_CONTEXT_TOKENS : 32_768);
  return { contextWindowTokens, maxOutputTokens: useStoryBudget ? openAiOutputDefault(contextWindowTokens) : 4096 };
}

export const turnInputModeSchema = z.enum(["action", "scene"]);
export const turnInputSelectionSchema = z.enum(["auto", "action", "scene"]);
export const turnInputModeSourceSchema = z.enum(["explicit", "auto", "generated_choice", "opening_action", "fallback"]);
export const turnIntentClassificationSchema = z.enum(["action", "scene", "mixed", "uncertain"]);
export const turnIntentConfidenceBandSchema = z.enum(["clear", "probable", "ambiguous"]);

export const providerProfileInputSchema = z.object({
  name: z.string().trim().min(1).max(120),
  providerType: providerTypeSchema,
  providerRole: providerRoleSchema.default("text"),
  baseUrl: providerBaseUrlSchema,
  defaultModel: z.string().trim().max(MAX_PROVIDER_MODEL_ID_LENGTH).default(""),
  textSelection: textModelSelectionSchema.optional(),
  contextWindowTokens: z.coerce.number().int().min(1024).max(4_000_000).optional(),
  maxOutputTokens: z.coerce.number().int().min(128).max(262144).optional(),
  temperature: z.coerce.number().min(0).max(2).default(0.8),
  requestTimeoutMs: z.coerce.number().int().min(5_000).max(3_600_000).default(300_000),
  apiKey: z.string().trim().max(16_384).optional(),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  configuration: z.record(z.string(), z.unknown()).default({})
}).transform(value => {
  const defaults = providerTokenDefaults(value.providerType, value.providerRole, value.contextWindowTokens);
  const { contextWindowTokens } = defaults;
  const maxOutputTokens = value.maxOutputTokens ?? defaults.maxOutputTokens;
  const configuration: Record<string, unknown> = value.providerType === "manifest" && isTextExecutionRole(value.providerRole)
    ? { textResponseFormatPolicy: "legacy", ...value.configuration } : value.configuration;
  return { ...value, configuration, contextWindowTokens, maxOutputTokens };
}).superRefine((value, context) => {
  if (isTextExecutionRole(value.providerRole) && value.maxOutputTokens + 512 >= value.contextWindowTokens) {
    context.addIssue({ code: "custom", path: ["maxOutputTokens"], message: "Text output reserve must leave at least 512 tokens for input context." });
  }
  if (value.providerType === "anthropic" && !isTextProviderRole(value.providerRole)) {
    context.addIssue({ code: "custom", path: ["providerRole"], message: "An Anthropic profile generates text. It has no image or embedding models." });
  }
  if (value.providerType === "openai" && !isTextProviderRole(value.providerRole)) {
    context.addIssue({ code: "custom", path: ["providerRole"], message: "An OpenAI profile generates text. It has no image or embedding models." });
  }
  if (value.providerType === "manifest" && isTextExecutionRole(value.providerRole)) {
    const issue = manifestSchemaPolicyIssue(value.textSelection?.kind === "model" ? value.textSelection.modelId : value.defaultModel,
      value.configuration.textResponseFormatPolicy);
    if (issue) context.addIssue({ code: "custom", path: ["configuration", "textResponseFormatPolicy"], message: issue });
  }
  if (value.providerType === "anthropic" && value.configuration.textResponseFormatPolicy === "auto") {
    context.addIssue({ code: "custom", path: ["configuration", "textResponseFormatPolicy"], message: "Anthropic has no JSON-object mode. Choose a required schema or Legacy JSON." });
  }
  if (value.providerType === "openai" && value.configuration.textResponseFormatPolicy === "auto") {
    context.addIssue({ code: "custom", path: ["configuration", "textResponseFormatPolicy"], message: "An OpenAI profile uses a verified schema only. Choose a required schema or Legacy JSON." });
  }
  if (value.providerType === "sogni") {
    const result = sogniIllustrationProviderConfigSchema.safeParse(value.configuration);
    if (!result.success) {
      for (const issue of result.error.issues) context.addIssue({ ...issue, path: ["configuration", ...issue.path] });
    }
  }
  if (value.providerType === "sogni_sdk") {
    const result = sogniSdkIllustrationProviderConfigSchema.safeParse(value.configuration);
    if (!result.success) {
      for (const issue of result.error.issues) context.addIssue({ ...issue, path: ["configuration", ...issue.path] });
    }
  }
});

export const providerProfileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  baseUrl: providerBaseUrlSchema.optional(),
  defaultModel: z.string().trim().max(MAX_PROVIDER_MODEL_ID_LENGTH).optional(),
  textSelection: textModelSelectionSchema.optional(),
  contextWindowTokens: z.coerce.number().int().min(1024).max(4_000_000).optional(),
  maxOutputTokens: z.coerce.number().int().min(128).max(262144).optional(),
  temperature: z.coerce.number().min(0).max(2).optional(),
  requestTimeoutMs: z.coerce.number().int().min(5_000).max(3_600_000).optional(),
  apiKey: z.string().trim().max(16_384).optional(),
  enabled: z.boolean().optional(),
  isDefault: z.boolean().optional(),
  configuration: z.record(z.string(), z.unknown()).optional()
}).refine((value) => Object.values(value).some((item) => item !== undefined), "At least one provider field is required.");

export const providerTextRequestSchema = z.object({
  providerProfileId: z.uuid().optional(),
  model: z.string().trim().max(500).optional(),
  messages: z.array(z.object({
    role: z.enum(["system", "user", "assistant"]),
    content: z.string().min(1).max(200_000)
  })).min(1).max(30)
});

export const generationRequestSchema = z.object({
  action: z.string().trim().min(1).max(12_000),
  storyLengthProfileOverride: storyLengthProfileSchema.optional(),
  requestedInputMode: turnInputSelectionSchema.default("action"),
  resolvedInputMode: turnInputModeSchema.default("action"),
  inputModeSource: turnInputModeSourceSchema.default("explicit"),
  classificationId: z.uuid().optional(),
  providerProfileId: z.uuid().optional(),
  model: z.string().trim().max(500).optional(),
  /** Typed native selection. The legacy model field remains its exact compatibility alias. */
  textSelection: textModelSelectionSchema.optional(),
  /** Omitted inherits same-selection saved intent; null restores profile/Preset inheritance. */
  textExecutionOverrides: textExecutionOverridesSchema.nullable().optional(),
  idempotencyKey: z.string().trim().min(8).max(200),
  /** Who leads this turn. Omitted uses the server's default. A replacement ignores it and keeps the replaced turn's character. */
  pointOfViewCharacterId: z.uuid().optional(),
  context: z.object({
    /** @deprecated Only retained for old clients and replay fingerprints. The campaign owns the budget. */
    budgetTokens: z.coerce.number().int().min(512).max(4_000_000).optional(),
    /** @deprecated Generation requests whole records, then applies the frozen excerpt policy. */
    compression: z.enum(["auto", "full", "balanced", "compact", "summary"]).optional(),
    /** @deprecated The frozen Story Memory policy controls recent narration. */
    recentTurns: z.coerce.number().int().min(1).max(100).optional(),
    modelContextWindowTokens: z.coerce.number().int().min(1024).max(4_000_000).optional()
  }).default({})
}).superRefine((value, context) => {
  if (value.model && value.textSelection && value.model !== selectionCompatibilityId(value.textSelection)) {
    context.addIssue({ code: "custom", path: ["textSelection"], message: "model and textSelection contradict each other." });
  }
});

/** Frozen job input `context_options.pointOfView`. The public request sends `pointOfViewCharacterId` instead. */
export const generationPointOfViewInputSchema = z.object({ characterId: z.string().uuid().nullable() }).strict();
export type GenerationPointOfViewInput = z.infer<typeof generationPointOfViewInputSchema>;

/** Frozen job input `context_options.contextLayout`, written by the server only. Absent means the original key order. */
export const generationContextLayoutSchema = z.literal("stable-prefix-v1");
export type GenerationContextLayout = z.infer<typeof generationContextLayoutSchema>;

/**
 * Frozen job input `context_options.castWireRevision`, written by the server only. Revision 2 leaves the internal evidence
 * ID of each character field out of the story prompt (ADR 0018). Absent means revision 1, which sends it.
 */
export const castWireRevisionSchema = z.literal(2);
export type CastWireRevision = 1 | z.infer<typeof castWireRevisionSchema>;

/**
 * Frozen job input `context_options.turnFollowUps`, written by the server only: a second request writes the choices and the
 * picture prompt of this Storyteller turn (ADR 0060). Absent means that the story model writes the whole turn.
 */
export const turnFollowUpsVersionSchema = z.literal("turn-follow-ups-v1");
export type TurnFollowUpsVersion = z.infer<typeof turnFollowUpsVersionSchema>;

export const generationRetryLatestRequestSchema = generationRequestSchema.extend({
  expectedCurrentTurnNumber: z.coerce.number().int().min(1)
});

export const campaignRewindSchema = z.object({
  targetTurnNumber: z.coerce.number().int().min(0),
  expectedCurrentTurnNumber: z.coerce.number().int().min(1).optional()
});

export const campaignBranchSchema = z.object({
  targetTurnNumber: z.coerce.number().int().min(0),
  title: z.string().trim().min(1).max(200).optional(),
  expectedCurrentTurnNumber: z.coerce.number().int().min(1).optional()
});

export const illustrationSourcePolicySchema = z.enum(["off", "library_only", "library_then_generate", "generate_only"]);
export const illustrationMatchingScopeSchema = z.enum(["campaign", "world", "owner_library", "shared"]);
export const illustrationConfidenceProfileSchema = z.enum(["strict", "balanced", "broad"]);
export const illustrationSegmentPromptModeSchema = z.enum(["direct", "ai_refined"]);

export const illustrationConfigSchema = z.object({
  enabled: z.boolean().default(false),
  sourcePolicy: illustrationSourcePolicySchema.optional(),
  matchingScope: illustrationMatchingScopeSchema.default("world"),
  confidenceProfile: illustrationConfidenceProfileSchema.default("balanced"),
  repetitionWindow: z.coerce.number().int().min(0).max(100).default(5),
  providerProfileId: z.uuid().nullable().default(null),
  model: z.string().trim().max(500).default(""),
  size: imageSizeSchema.default(DEFAULT_IMAGE_SIZE),
  aspectRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).default("1:1"),
  quality: z.enum(["auto", "low", "medium", "high"]).default("auto"),
  outputFormat: z.enum(["png", "jpeg", "webp"]).default("png"),
  maxAttempts: z.coerce.number().int().min(1).max(10).default(3),
  segmentWordCount: z.coerce.number().int().min(100).max(5_000).default(500),
  imagesPerSegment: z.coerce.number().int().min(1).max(2).default(1),
  segmentPromptMode: illustrationSegmentPromptModeSchema.default("ai_refined"),
  refinementPrompt: z.string().trim().min(1).max(4_000).default(DEFAULT_ILLUSTRATION_REFINEMENT_PROMPT),
  artStyle: z.string().trim().max(500).default(""),
  negativePrompt: z.string().trim().max(500).default(DEFAULT_ILLUSTRATION_NEGATIVE_PROMPT),
  /** Sends portraits with a picture request. A client that does not know the setting leaves it out, and the saved choice stays. */
  referencePhotos: z.boolean().optional()
}).superRefine((value, context) => {
  const sourcePolicy = value.sourcePolicy ?? (value.enabled ? "generate_only" : "off");
  if (["library_then_generate", "generate_only"].includes(sourcePolicy) && !value.providerProfileId) {
    context.addIssue({ code: "custom", path: ["providerProfileId"], message: "Select an image provider when generation is enabled." });
  }
  if (["library_then_generate", "generate_only"].includes(sourcePolicy) && !value.model) {
    context.addIssue({ code: "custom", path: ["model"], message: "Select an image model when generation is enabled." });
  }
});

export const illustrationRequestSchema = z.object({
  providerProfileId: z.uuid().optional(),
  model: z.string().trim().max(500).optional(),
  prompt: z.string().trim().min(1).max(20_000).optional(),
  replace: z.boolean().default(false)
});

export const illustrationSegmentRequestSchema = z.object({
  mode: z.enum(["missing", "rebuild"]).default("missing")
});

export const illustrationSegmentImageRequestSchema = z.object({
  prompt: z.string().trim().min(1).max(20_000),
  variantIndex: z.coerce.number().int().min(0).max(1),
  /** The prompt was written again and says how the people look, so no saved character reference is added to it. */
  describesPeople: z.boolean().optional(),
  /** Whom it shows, so that their portraits can go along. Without it, the people of the passage's first description count. */
  describedPeople: illustrationDescribedPeopleSchema.optional()
}).strict();

export const illustrationBackfillPreviewSchema = z.object({
  mode: z.enum(["missing", "rebuild"]).default("missing")
});

export const illustrationBackfillRequestSchema = illustrationBackfillPreviewSchema.extend({
  idempotencyKey: z.string().trim().min(8).max(192),
  expectedConfigUpdatedAt: z.iso.datetime(),
  expectedTurnCount: z.coerce.number().int().min(0)
});

export const worldCoverRequestSchema = z.object({
  prompt: z.string().trim().max(20_000).default(""),
  size: z.string().trim().regex(/^\d{2,5}x\d{2,5}$/).default("1024x1536"),
  aspectRatio: z.string().trim().min(1).max(20).default("2:3"),
  quality: z.enum(["auto", "low", "medium", "high"]).default("auto"),
  outputFormat: z.enum(["png", "jpeg", "webp"]).default("png"),
  replace: z.boolean().default(false)
}).strict();

export const assetSelectionSchema = z.object({
  assetId: z.uuid().nullable()
}).strict();

export const sogniSdkContentFilterSchema = z.enum(["enabled", "disabled"]);

export const sogniIllustrationProviderConfigSchema = z.object({
  modelDiscoveryEnabled: z.boolean().default(true),
  network: z.enum(["fast", "relaxed"]).default("fast"),
  tokenType: z.enum(["auto", "sogni", "spark"]).default("auto"),
  defaultWidth: z.coerce.number().int().min(256).max(8_192).default(1_280),
  defaultHeight: z.coerce.number().int().min(256).max(8_192).default(720),
  defaultAspectRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).default("16:9"),
  defaultOutputFormat: z.enum(["png", "jpeg"]).default("png"),
  defaultQuality: z.enum(["auto", "low", "medium", "high"]).default("auto"),
  pollIntervalMs: z.coerce.number().int().min(1_000).max(30_000).default(2_000),
  maximumPollIntervalMs: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
  generationTimeoutMs: z.coerce.number().int().min(30_000).max(600_000).default(180_000),
  maximumAttempts: z.coerce.number().int().min(1).max(5).default(3),
  defaultImageCount: z.coerce.number().int().min(1).max(2).default(1),
  allowPrivateArtifactHosts: z.boolean().default(false)
}).superRefine((value, context) => {
  if (value.maximumPollIntervalMs < value.pollIntervalMs) {
    context.addIssue({
      code: "custom",
      path: ["maximumPollIntervalMs"],
      message: "Maximum poll interval must be greater than or equal to the initial poll interval."
    });
  }
  if (value.defaultWidth * value.defaultHeight > 40_000_000) {
    context.addIssue({ code: "custom", path: ["defaultWidth"], message: "Default image dimensions exceed the 40 megapixel limit." });
  }
});

export const sogniSdkIllustrationProviderConfigSchema = z.object({
  modelDiscoveryEnabled: z.boolean().default(true),
  network: z.enum(["fast", "relaxed"]).default("fast"),
  tokenType: z.enum(["auto", "sogni", "spark"]).default("auto"),
  contentFilter: sogniSdkContentFilterSchema.default("enabled"),
  defaultWidth: z.coerce.number().int().min(256).max(8_192).default(1_280),
  defaultHeight: z.coerce.number().int().min(256).max(8_192).default(720),
  defaultAspectRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).default("16:9"),
  defaultSizePreset: z.string().trim().max(200).default("custom"),
  defaultOutputFormat: z.enum(["png", "jpeg", "webp"]).default("png"),
  defaultQuality: z.enum(["auto", "low", "medium", "high"]).default("auto"),
  defaultImageCount: z.coerce.number().int().min(1).max(2).default(1),
  defaultSteps: z.coerce.number().int().min(1).max(500).optional(),
  defaultGuidance: z.coerce.number().min(0).max(100).optional(),
  defaultSeed: z.coerce.number().int().min(0).max(4_294_967_295).optional(),
  defaultSampler: z.string().trim().max(100).default(""),
  defaultScheduler: z.string().trim().max(100).default(""),
  defaultPreviewCount: z.coerce.number().int().min(0).max(10).default(0),
  pollIntervalMs: z.coerce.number().int().min(1_000).max(30_000).default(2_000),
  maximumPollIntervalMs: z.coerce.number().int().min(1_000).max(30_000).default(10_000),
  generationTimeoutMs: z.coerce.number().int().min(30_000).max(3_600_000).default(600_000),
  maximumAttempts: z.coerce.number().int().min(1).max(5).default(3),
  allowPrivateArtifactHosts: z.boolean().default(false)
}).superRefine((value, context) => {
  if (value.maximumPollIntervalMs < value.pollIntervalMs) {
    context.addIssue({ code: "custom", path: ["maximumPollIntervalMs"], message: "Maximum poll interval must be greater than or equal to the initial poll interval." });
  }
  if (value.defaultWidth * value.defaultHeight > 40_000_000) {
    context.addIssue({ code: "custom", path: ["defaultWidth"], message: "Default image dimensions exceed the 40 megapixel limit." });
  }
});

export const illustrationGenerationRequestSchema = z.object({
  jobId: z.string().trim().min(1).max(200),
  campaignId: z.uuid().optional(),
  acceptedTurnId: z.uuid().optional(),
  idempotencyKey: z.string().trim().min(8).max(192),
  prompt: z.string().trim().min(1).max(20_000),
  negativePrompt: z.string().trim().max(20_000).optional(),
  modelId: z.string().trim().min(1).max(500),
  imageCount: z.coerce.number().int().min(1).max(2).default(1),
  width: z.coerce.number().int().min(256).max(8_192).optional(),
  height: z.coerce.number().int().min(256).max(8_192).optional(),
  aspectRatio: z.string().trim().regex(/^\d{1,3}:\d{1,3}$/).optional(),
  outputFormat: z.enum(["png", "jpeg", "webp"]).default("png"),
  seed: z.coerce.number().int().min(0).max(4_294_967_295).optional(),
  steps: z.coerce.number().int().min(1).max(500).optional(),
  guidance: z.coerce.number().min(0).max(100).optional(),
  scheduler: z.string().trim().min(1).max(100).optional()
}).superRefine((value, context) => {
  if ((value.width === undefined) !== (value.height === undefined)) {
    context.addIssue({ code: "custom", path: ["width"], message: "Width and height must be configured together." });
  }
  if (value.width && value.height && value.width * value.height > 40_000_000) {
    context.addIssue({ code: "custom", path: ["width"], message: "Requested image dimensions exceed the 40 megapixel limit." });
  }
});

export const playerRpgStatSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(200),
  value: z.coerce.number().int().min(1).max(99),
  note: z.string().trim().max(2000).default("")
});

export const playerEventTriggerSchema = z.object({
  id: z.string().trim().min(1).max(200),
  label: z.string().trim().min(1).max(300),
  timing: z.enum(["before", "after"]),
  condition: z.string().trim().min(1).max(4000),
  effect: z.string().trim().min(1).max(4000),
  addTextAfter: z.boolean().default(false),
  triggeredCount: z.coerce.number().int().min(0).max(999999).default(0),
  lastTriggeredTurn: z.coerce.number().int().min(1).nullable().default(null),
  lastTriggeredAt: z.string().trim().max(100).nullable().default(null)
});

export const pendingEventTriggerSchema = z.object({
  id: z.string().trim().min(1).max(200),
  sourceTriggerId: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(300),
  timing: z.enum(["before", "after"]),
  condition: z.string().trim().max(4000).default(""),
  effect: z.string().trim().max(4000).default(""),
  instructions: z.string().trim().min(1).max(4000),
  reason: z.string().trim().max(2000).default(""),
  sourceTurn: z.coerce.number().int().min(1).nullable().default(null)
});

export const playerCampaignConfigSchema = z.object({
  expectedTurnNumber: z.coerce.number().int().min(0),
  useRpgStats: z.boolean().default(false),
  suppressEventTriggers: z.boolean().default(false),
  rpgStats: z.array(playerRpgStatSchema).max(100).default([]),
  eventTriggers: z.array(playerEventTriggerSchema).max(200).default([]),
  pendingEventTriggers: z.array(pendingEventTriggerSchema).max(200).default([])
});

export const campaignTrackerSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().min(1).max(300),
  value: z.string().max(10_000).default(""),
  rules: z.string().max(4000).default("")
});

export const campaignCanonicalFactEditorSchema = z.object({
  id: z.uuid().nullable().default(null),
  content: z.string().trim().min(1).max(20_000)
});

export const campaignRuntimeStateContentSchema = z.object({
  continuitySummary: z.string().max(20_000),
  openThreads: z.array(z.string().trim().min(1).max(4000)).max(MAX_CONTINUITY_OPEN_THREADS),
  canonicalFacts: z.array(campaignCanonicalFactEditorSchema),
  scratchpad: z.string().max(100_000),
  trackers: z.array(campaignTrackerSchema).max(200),
  rpgStats: z.array(playerRpgStatSchema).max(100),
  eventTriggers: z.array(playerEventTriggerSchema).max(200),
  pendingEventTriggers: z.array(pendingEventTriggerSchema).max(200)
});

export const campaignRuntimeStateUpdateSchema = campaignRuntimeStateContentSchema.extend({
  expectedTurnNumber: z.coerce.number().int().min(0),
  expectedRevision: z.coerce.number().int().min(0),
  expectedNarrationRevisionFingerprint: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  effectiveTurnNumber: z.coerce.number().int().min(0).optional()
});

/**
 * The deliberately narrow, player-readable portion of a persisted private
 * resolution. Rationale and model-selected outcomes remain private mechanics.
 */
export const recordedResolutionSchema = z.object({
  statName: z.string().trim().min(1).max(200),
  base: z.coerce.number().int().min(1).max(99),
  modifier: z.coerce.number().int().min(-50).max(40),
  target: z.coerce.number().int().min(1).max(99),
  roll: z.coerce.number().int().min(1).max(100),
  success: z.boolean(),
  margin: z.coerce.number().int().min(0).max(100),
  difficultyLabel: z.string().trim().min(1).max(100)
});

export const campaignRuntimeStateSchema = campaignRuntimeStateContentSchema.extend({
  campaignId: z.uuid(),
  activeTurnNumber: z.coerce.number().int().min(0),
  viewedTurnNumber: z.coerce.number().int().min(0),
  isCurrent: z.boolean(),
  revision: z.coerce.number().int().min(0),
  updatedAt: z.union([z.string(), z.date()]),
  recordedResolution: recordedResolutionSchema.nullable().default(null)
});

export const rpgAssessmentOutputSchema = z.object({
  stat_id: z.string().trim().min(1).max(200),
  difficulty_modifier: z.coerce.number().int().min(-50).max(40),
  rationale: z.string().trim().min(1).max(2000),
  favorable_outcome: z.string().trim().min(1).max(3000),
  setback_outcome: z.string().trim().min(1).max(3000)
});

export const eventTriggerDecisionOutputSchema = z.object({
  activated_trigger_ids: z.array(z.string().trim().min(1).max(200)).max(200).default([]),
  reasons: z.record(z.string(), z.string().trim().max(2000)).default({})
});

export const eventExtensionOutputSchema = z.object({
  narration: storyTurnOutputSchema.shape.narration,
  choices: storyTurnOutputSchema.shape.choices,
  custom_action_suggestion: storyTurnOutputSchema.shape.custom_action_suggestion,
  scratchpad: storyTurnOutputSchema.shape.scratchpad,
  tracker_updates: storyTurnOutputSchema.shape.tracker_updates,
  image_prompt: storyTurnOutputSchema.shape.image_prompt,
  continuity_summary: storyTurnOutputSchema.shape.continuity_summary,
  canonical_facts: storyTurnOutputSchema.shape.canonical_facts,
  superseded_facts: storyTurnOutputSchema.shape.superseded_facts,
  canonical_fact_updates: storyTurnOutputSchema.shape.canonical_fact_updates,
  open_threads: storyTurnOutputSchema.shape.open_threads
}).superRefine((value, context) => {
  if (value.superseded_facts.length) context.addIssue({
    code: "custom",
    path: ["superseded_facts"],
    message: "New event extension output must use canonical_fact_updates for supersession."
  });
});

export const generationJobStatusSchema = z.object({
  id: z.string().uuid(),
  campaignId: z.string().uuid(),
  providerProfileId: z.string().uuid().nullable().optional(),
  expectedTurnNumber: z.number().int().min(1),
  action: z.string(),
  requestedInputMode: turnInputSelectionSchema,
  resolvedInputMode: turnInputModeSchema,
  inputModeSource: turnInputModeSourceSchema,
  operationKind: z.enum(["append", "replace_latest"]),
  replacementTurnId: z.string().uuid().nullable().optional(),
  baseTurnNumber: z.number().int().min(0).nullable().optional(),
  status: z.enum(["queued", "replacement_queued", "assessing", "generating", "validating", "committing", "completed", "recoverable", "failed", "discarded", "cancelled"]),
  attempts: z.number().int().min(0),
  requestedModel: z.string().optional(),
  providerResponseId: z.string().nullable().optional(),
  providerFinishReason: z.string().nullable().optional(),
  resultTurnId: z.string().uuid().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  recoveryMetadata: z.record(z.string(), z.unknown()).optional(),
  /** Private at rest; repository supplies only the fixed public projection. */
  failureDiagnostic: generationFailureDiagnosticProjectionSchema.nullable().optional(),
  continuityReviewDiagnostic: generationReviewTechnicalDiagnosticSchema.nullable().optional(),
  responseFormat: generationResponseFormatProjectionSchema.optional(),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  completedAt: apiTimestampSchema.nullable().optional(),
  partialOutput: z.string().nullable().optional(),
  partialNarration: z.string().nullable().optional(),
  generationPolicy: generationPolicySnapshotSchema.nullable().optional()
});

export const PUBLIC_GENERATION_FAILURE_CODE = "generation_failed" as const;
export const PUBLIC_GENERATION_FAILURE_MESSAGE = "Generation could not be completed." as const;

const publicGenerationFailureFields = {
  errorCode: z.literal(PUBLIC_GENERATION_FAILURE_CODE).nullable(),
  errorMessage: z.literal(PUBLIC_GENERATION_FAILURE_MESSAGE).nullable(),
  diagnostic: safeGenerationDiagnosticSchema.nullable().optional().catch(null),
  failureDiagnostic: generationFailureDiagnosticProjectionSchema.nullable().optional().catch(null)
};

const generationJobSnapshotBaseSchema = generationJobStatusSchema.omit({
  operationKind: true,
  replacementTurnId: true,
  partialOutput: true,
  errorCode: true,
  errorMessage: true
}).extend({ ...publicGenerationFailureFields, review: generationReviewTransportSchema.optional() });

export const generationJobSnapshotSchema = z.discriminatedUnion("operationKind", [
  generationJobSnapshotBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  generationJobSnapshotBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

const generationStreamSnapshotBaseSchema = generationJobStatusSchema.pick({
  id: true,
  campaignId: true,
  expectedTurnNumber: true,
  status: true,
  action: true,
  // Attempts is the monotonic retry-cycle marker used for stream reconciliation.
  attempts: true,
  partialNarration: true,
  resultTurnId: true
}).extend({ ...publicGenerationFailureFields, review: generationReviewTransportSchema.optional(), continuityReviewDiagnostic: generationReviewTechnicalDiagnosticSchema.nullable().optional(), responseFormat: generationResponseFormatProjectionSchema.optional() });

export const generationStreamSnapshotSchema = z.discriminatedUnion("operationKind", [
  generationStreamSnapshotBaseSchema.extend({
    operationKind: z.literal("append"),
    replacementTurnId: z.null()
  }),
  generationStreamSnapshotBaseSchema.extend({
    operationKind: z.literal("replace_latest"),
    replacementTurnId: z.uuid()
  })
]);

export type ProviderProfileInput = z.infer<typeof providerProfileInputSchema>;
export type ProviderProfileUpdate = z.infer<typeof providerProfileUpdateSchema>;
export type ProviderTextRequest = z.infer<typeof providerTextRequestSchema>;
export type ProviderType = z.infer<typeof providerTypeSchema>;
export type TurnInputMode = z.infer<typeof turnInputModeSchema>;
export type TurnInputSelection = z.infer<typeof turnInputSelectionSchema>;
export type TurnInputModeSource = z.infer<typeof turnInputModeSourceSchema>;
export type TurnIntentClassification = z.infer<typeof turnIntentClassificationSchema>;
export type TurnIntentConfidenceBand = z.infer<typeof turnIntentConfidenceBandSchema>;
export type GenerationRequest = z.infer<typeof generationRequestSchema>;
export type GenerationRetryLatestRequest = z.infer<typeof generationRetryLatestRequestSchema>;
export type CampaignRewindRequest = z.infer<typeof campaignRewindSchema>;
export type CampaignBranchRequest = z.infer<typeof campaignBranchSchema>;
export type IllustrationConfig = z.infer<typeof illustrationConfigSchema>;
export type IllustrationRequest = z.infer<typeof illustrationRequestSchema>;
export type IllustrationSegmentRequest = z.infer<typeof illustrationSegmentRequestSchema>;
export type IllustrationSegmentImageRequest = z.infer<typeof illustrationSegmentImageRequestSchema>;
export type IllustrationBackfillPreview = z.infer<typeof illustrationBackfillPreviewSchema>;
export type IllustrationBackfillRequest = z.infer<typeof illustrationBackfillRequestSchema>;
export type WorldCoverRequest = z.infer<typeof worldCoverRequestSchema>;
export type SogniIllustrationProviderConfig = z.infer<typeof sogniIllustrationProviderConfigSchema>;
export type SogniSdkIllustrationProviderConfig = z.infer<typeof sogniSdkIllustrationProviderConfigSchema>;
export type IllustrationGenerationRequest = z.infer<typeof illustrationGenerationRequestSchema>;
export type PlayerCampaignConfig = z.infer<typeof playerCampaignConfigSchema>;
export type CampaignRuntimeStateContent = z.infer<typeof campaignRuntimeStateContentSchema>;
export type CampaignRuntimeStateUpdate = z.infer<typeof campaignRuntimeStateUpdateSchema>;
export type CampaignRuntimeState = z.infer<typeof campaignRuntimeStateSchema>;
export type CampaignTracker = z.infer<typeof campaignTrackerSchema>;
export type PlayerRpgStat = z.infer<typeof playerRpgStatSchema>;
export type PlayerEventTrigger = z.infer<typeof playerEventTriggerSchema>;
export type PendingEventTrigger = z.infer<typeof pendingEventTriggerSchema>;
export type RpgAssessmentOutput = z.infer<typeof rpgAssessmentOutputSchema>;
export type GenerationJobStatus = z.infer<typeof generationJobStatusSchema>;
export type GenerationJobSnapshot = z.infer<typeof generationJobSnapshotSchema>;
export type GenerationStreamSnapshot = z.infer<typeof generationStreamSnapshotSchema>;
