import { z } from "zod";
import { castAuthoredPathSchema, castBoundarySchema, castDraftEvidenceSchema, castTrackedFieldSchema } from "./campaign-cast.js";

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
export type FleshOutPreviewRequest = z.infer<typeof fleshOutPreviewRequestSchema>;
export type FleshOutProposal = z.infer<typeof fleshOutProposalSchema>;
export type FleshOutPreviewResponse = z.infer<typeof fleshOutPreviewResponseSchema>;
