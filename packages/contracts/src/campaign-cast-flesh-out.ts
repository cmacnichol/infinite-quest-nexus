import { z } from "zod";
import { castAuthoredPathSchema, castBoundarySchema, castDraftEvidenceSchema, castTrackedFieldSchema, castWriteBase } from "./campaign-cast.js";

const ordinal = z.number().int().nonnegative();
/** Every path Flesh out could name. `fleshOutEligiblePaths` decides which of them one character offers. */
export const fleshOutPathSchema = z.enum([...new Set([...castAuthoredPathSchema.options, ...castTrackedFieldSchema.options])]);
export type FleshOutPath = z.infer<typeof fleshOutPathSchema>;
export const fleshOutValueSchema = z.union([z.string().min(1).max(20_000), z.array(z.string().min(1).max(2_000)).min(1).max(50)]);

export const fleshOutPreviewRequestSchema = z.object({ expectedCastRevision: ordinal, expectedBoundary: castBoundarySchema,
  direction: z.string().max(2000).optional() }).strict();
/** `story` values rest on quotes the server checked. `suggested` values are invented, and become the user's own edit when accepted. */
export const fleshOutProposalSchema = z.object({ path: fleshOutPathSchema, value: fleshOutValueSchema,
  tag: z.enum(["story", "suggested"]), evidence: z.array(castDraftEvidenceSchema).max(40) }).strict()
  .refine((proposal) => (proposal.tag === "story") === proposal.evidence.length > 0, "Only a story value has evidence, and it always does.");
export const fleshOutProposalsSchema = z.array(fleshOutProposalSchema).max(30)
  .refine((proposals) => new Set(proposals.map((item) => item.path)).size === proposals.length, "One proposal for each field.");
export const fleshOutPreviewResponseSchema = z.object({ boundary: castBoundarySchema, castRevision: ordinal, characterRevision: ordinal,
  /** Only the Starting Character has one. */
  profileRevision: ordinal.nullable(), proposals: fleshOutProposalsSchema,
  omitted: z.array(z.object({ path: z.string().max(200), reason: z.string().max(100) }).strict()).max(30) }).strict();
/** A finished automatic run that waits for the player. */
export const fleshOutReviewItemSchema = z.object({ jobId: z.uuid(), characterId: z.uuid(), name: z.string(), proposals: fleshOutProposalsSchema }).strict();
/** Answers an automatic run. An empty list dismisses it. */
export const resolveFleshOutSchema = z.object({ ...castWriteBase,
  accept: z.array(z.object({ path: fleshOutPathSchema, value: fleshOutValueSchema }).strict()).max(30)
    .refine((accept) => new Set(accept.map((item) => item.path)).size === accept.length, "One value for each field.") }).strict();
export const castAutomationRequestSchema = z.object({ ...castWriteBase, expectedCharacterRevision: ordinal,
  autoFleshOut: z.boolean().optional(), autoPhoto: z.boolean().optional() }).strict()
  .refine((value) => value.autoFleshOut !== undefined || value.autoPhoto !== undefined, "Automation needs at least one flag.");
/** Someone who could join the current scene. `personality` is one to three sentences about how they act and speak. */
export const sceneSuggestionSchema = z.object({ name: z.string().trim().min(1).max(200), role: z.string().trim().min(1).max(2000), personality: z.string().trim().min(1).max(1000) }).strict();
export const sceneSuggestionsRequestSchema = fleshOutPreviewRequestSchema;
export const sceneSuggestionsResponseSchema = z.object({ boundary: castBoundarySchema, castRevision: ordinal, suggestions: z.array(sceneSuggestionSchema).max(4) }).strict();
/** Creates one of them. The character is pinned until a turn mentions them. */
export const createSceneCharacterSchema = z.object({ ...castWriteBase, suggestion: sceneSuggestionSchema }).strict();
export type SceneSuggestion = z.infer<typeof sceneSuggestionSchema>;
export type SceneSuggestionsRequest = z.infer<typeof sceneSuggestionsRequestSchema>;
export type SceneSuggestionsResponse = z.infer<typeof sceneSuggestionsResponseSchema>;
export type CreateSceneCharacter = z.infer<typeof createSceneCharacterSchema>;
export type FleshOutReviewItem = z.infer<typeof fleshOutReviewItemSchema>;
export type ResolveFleshOut = z.infer<typeof resolveFleshOutSchema>;
export type CastAutomationRequest = z.infer<typeof castAutomationRequestSchema>;
export type FleshOutPreviewRequest = z.infer<typeof fleshOutPreviewRequestSchema>;
export type FleshOutProposal = z.infer<typeof fleshOutProposalSchema>;
export type FleshOutPreviewResponse = z.infer<typeof fleshOutPreviewResponseSchema>;
