import { z } from "zod";
import { illustrationMatchingScopeSchema } from "./generation.js";
import { apiTimestampSchema } from "./http.js";
import { illustrationDescribedPeopleSchema } from "./illustration-cast.js";
import { illustrationReferencePhotoProblemSchema } from "./illustration-reference-photos.js";

const nullableTimestampSchema = apiTimestampSchema.nullable();
const nullableUuidSchema = z.uuid().nullable();

function normalizedLifecycleSchema<const TValues extends readonly [string, ...string[]]>(values: TValues) {
  const known = new Set<string>(values);
  return z.string().trim().min(1).transform((value): TValues[number] | "unknown" => (
    known.has(value) ? value as TValues[number] : "unknown"
  ));
}

const illustrationSetStatusSchema = normalizedLifecycleSchema([
  "provisional", "queued", "refining", "generating", "completed", "partial", "failed", "superseded", "orphaned"
] as const);
const illustrationSegmentStatusSchema = normalizedLifecycleSchema([
  "queued", "refining", "generating", "completed", "recoverable", "failed"
] as const);
const imageJobStatusSchema = normalizedLifecycleSchema([
  "queued", "generating", "provider_pending", "downloading", "completed", "recoverable", "failed", "cancelled", "expired"
] as const);
const promptJobStatusSchema = normalizedLifecycleSchema([
  "queued", "refining", "completed", "fallback", "recoverable", "failed"
] as const);
const illustrationResolutionSourcePolicySchema = normalizedLifecycleSchema([
  "library_only", "library_then_generate"
] as const);
const illustrationResolutionStatusSchema = normalizedLifecycleSchema([
  "queued", "matching", "matched", "no_match", "generation_queued", "completed", "recoverable", "failed", "cancelled"
] as const);

export const illustrationConfigResponseSchema = z.object({
  enabled: z.boolean(),
  sourcePolicy: z.enum(["off", "library_only", "library_then_generate", "generate_only"]),
  matchingScope: illustrationMatchingScopeSchema,
  confidenceProfile: z.enum(["strict", "balanced", "broad"]),
  repetitionWindow: z.number().int().min(0),
  providerProfileId: nullableUuidSchema,
  model: z.string(),
  size: z.string().trim().min(1),
  aspectRatio: z.string().trim().min(1),
  quality: z.string().trim().min(1),
  outputFormat: z.string().trim().min(1),
  maxAttempts: z.number().int().positive(),
  segmentWordCount: z.number().int().positive(),
  imagesPerSegment: z.union([z.literal(1), z.literal(2)]),
  segmentPromptMode: z.enum(["direct", "ai_refined"]),
  refinementPrompt: z.string().trim().min(1),
  defaultRefinementPrompt: z.string().trim().min(1),
  artStyle: z.string().default(""),
  negativePrompt: z.string().default(""),
  defaultNegativePrompt: z.string().default(""),
  referencePhotos: z.boolean().default(false),
  /** From the newest picture made with these settings. */
  referencePhotoProblem: illustrationReferencePhotoProblemSchema.nullable().default(null),
  updatedAt: nullableTimestampSchema
});

export const illustrationVariantSchema = z.object({
  assetId: z.uuid(),
  url: z.string().trim().min(1),
  variantIndex: z.number().int().min(0),
  prompt: z.string(),
  /** Both are sent back with a changed prompt. An older server does not say them. */
  describesPeople: z.boolean().optional(),
  describedPeople: illustrationDescribedPeopleSchema.nullish(),
  providerType: z.string().nullable(),
  model: z.string().nullable(),
  createdAt: apiTimestampSchema,
  selectionReason: z.string().nullable(),
  matchScore: z.number().nullable(),
  matchThreshold: z.number().nullable(),
  matchingAlgorithm: z.string().nullable()
});

export const illustrationSegmentSchema = z.object({
  setId: z.uuid(),
  turnId: z.uuid(),
  setStatus: illustrationSetStatusSchema,
  segmentWordCount: z.number().int().positive(),
  imagesPerSegment: z.union([z.literal(1), z.literal(2)]),
  promptMode: z.enum(["direct", "ai_refined"]),
  id: z.uuid(),
  ordinal: z.number().int().min(0),
  startOffset: z.number().int().min(0),
  endOffset: z.number().int().min(0),
  startWord: z.number().int().min(0),
  endWord: z.number().int().min(0),
  text: z.string(),
  status: illustrationSegmentStatusSchema,
  promptSource: z.string().nullable(),
  directPrompt: z.string(),
  resolvedPrompt: z.string(),
  variants: z.array(illustrationVariantSchema),
  imageJobId: nullableUuidSchema,
  imageJobStatus: imageJobStatusSchema.nullable(),
  providerStatus: z.string().nullable(),
  providerProgress: z.coerce.number().nullable(),
  errorMessage: z.string().nullable(),
  referencePhotoProblem: illustrationReferencePhotoProblemSchema.nullable().default(null),
  promptJobStatus: promptJobStatusSchema.nullable()
});

export const illustrationSegmentsResponseSchema = z.object({
  segments: z.array(illustrationSegmentSchema)
});

/** A passage of a turn that can still be in the making. `turnId` is null until the turn is accepted. */
export const generationIllustrationSegmentSchema = illustrationSegmentSchema.extend({ turnId: nullableUuidSchema });

export const generationIllustrationSegmentsResponseSchema = z.object({
  segments: z.array(generationIllustrationSegmentSchema)
});

export const imageJobResponseSchema = z.object({
  id: z.uuid(),
  campaignId: nullableUuidSchema,
  turnId: nullableUuidSchema,
  worldId: nullableUuidSchema,
  targetType: z.string().trim().min(1),
  segmentId: nullableUuidSchema,
  generationJobId: nullableUuidSchema,
  imageCount: z.number().int().positive(),
  providerProfileId: nullableUuidSchema,
  model: z.string(),
  status: imageJobStatusSchema,
  attempts: z.number().int().min(0),
  maxAttempts: z.number().int().positive(),
  size: z.string().trim().min(1),
  aspectRatio: z.string().trim().min(1),
  quality: z.string().trim().min(1),
  outputFormat: z.string().trim().min(1),
  assetId: nullableUuidSchema,
  assetUrl: z.string(),
  providerType: z.string().nullable(),
  generationRevision: z.number().int().min(0),
  remoteJobId: z.string().nullable(),
  providerStatus: z.string().nullable(),
  providerProgress: z.coerce.number().nullable(),
  providerQueuePosition: z.number().int().nullable(),
  providerEtaAt: nullableTimestampSchema,
  submittedAt: nullableTimestampSchema,
  lastPolledAt: nullableTimestampSchema,
  nextPollAt: nullableTimestampSchema,
  generationDeadline: nullableTimestampSchema,
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  completedAt: nullableTimestampSchema
});

export const imageJobsResponseSchema = z.object({ jobs: z.array(imageJobResponseSchema) });

export const segmentImageResponseSchema = z.object({
  id: z.uuid(),
  duplicate: z.boolean(),
  segmentId: z.uuid(),
  variantIndex: z.number().int().min(0),
  status: normalizedLifecycleSchema(["queued"] as const).optional()
});

export const segmentDescriptionResponseSchema = z.object({
  segmentId: z.uuid(),
  prompt: z.string().trim().min(1),
  describesPeople: z.boolean(),
  describedPeople: illustrationDescribedPeopleSchema.optional()
});

export const segmentGenerationResponseSchema = z.object({
  setId: z.uuid(),
  duplicate: z.boolean(),
  segmentCount: z.number().int().min(0)
});

export const illustrationCandidateSchema = z.object({
  assetId: z.uuid(),
  rank: z.number().int().positive(),
  score: z.number(),
  scoreComponents: z.record(z.string(), z.unknown()),
  rejectionReasons: z.array(z.string())
});

export const illustrationResolutionResponseSchema = z.object({
  id: z.uuid(),
  campaignId: z.uuid(),
  turnId: z.uuid(),
  sourcePolicy: illustrationResolutionSourcePolicySchema,
  matchingScope: illustrationMatchingScopeSchema,
  confidenceProfile: z.enum(["strict", "balanced", "broad"]),
  status: illustrationResolutionStatusSchema,
  selectedAssetId: nullableUuidSchema,
  selectedScore: z.number().nullable(),
  resolvedThreshold: z.number().nullable(),
  algorithmVersion: z.string().trim().min(1),
  imageJobId: nullableUuidSchema,
  reasonCode: z.string().nullable(),
  createdAt: apiTimestampSchema,
  updatedAt: apiTimestampSchema,
  completedAt: nullableTimestampSchema,
  candidates: z.array(illustrationCandidateSchema)
});

export const illustrationRematchResponseSchema = z.object({
  id: z.uuid(),
  status: z.literal("queued")
});

export type IllustrationConfigResponse = z.infer<typeof illustrationConfigResponseSchema>;
export type IllustrationSegment = z.infer<typeof illustrationSegmentSchema>;
export type IllustrationSegmentsResponse = z.infer<typeof illustrationSegmentsResponseSchema>;
export type GenerationIllustrationSegment = z.infer<typeof generationIllustrationSegmentSchema>;
export type GenerationIllustrationSegmentsResponse = z.infer<typeof generationIllustrationSegmentsResponseSchema>;
export type ImageJobResponse = z.infer<typeof imageJobResponseSchema>;
export type ImageJobsResponse = z.infer<typeof imageJobsResponseSchema>;
export type SegmentDescriptionResponse = z.infer<typeof segmentDescriptionResponseSchema>;
export type SegmentImageResponse = z.infer<typeof segmentImageResponseSchema>;
export type SegmentGenerationResponse = z.infer<typeof segmentGenerationResponseSchema>;
export type IllustrationResolutionResponse = z.infer<typeof illustrationResolutionResponseSchema>;
export type IllustrationRematchResponse = z.infer<typeof illustrationRematchResponseSchema>;
