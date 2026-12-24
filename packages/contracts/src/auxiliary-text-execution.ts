import { z } from "zod";
import { frozenContinuityReviewerRouteSchema } from "./continuity-review-execution.js";
import { stableJsonHash } from "./provider-output-schema.js";

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * The Auxiliary model of a Storyteller turn, which writes or repairs its choices (ADR 0060). It is chosen when the turn is queued and kept
 * through restarts, retries and reviews. It holds no endpoint address and no credential. Absent: the story model does it.
 */
export const auxiliaryTextExecutionSnapshotSchema = z.object({
  version: z.literal(1),
  source: z.enum(["campaign_auxiliary", "default_auxiliary"]),
  providerProfileId: z.uuid(),
  model: z.string().trim().min(1).max(512),
  authorityRevision: hashSchema,
  endpointIdentity: z.string().min(1).max(2_000),
  /** Null: the profile's limits are read when it is asked, as for a story model without a native route. */
  route: frozenContinuityReviewerRouteSchema.nullable(),
  snapshotHash: hashSchema
}).strict().superRefine((value, context) => {
  if (value.route && value.route.routeBasis.credentialReference !== value.providerProfileId) {
    context.addIssue({ code: "custom", path: ["route"], message: "The Auxiliary route must belong to its profile." });
  }
  if (value.snapshotHash !== auxiliaryTextExecutionSnapshotHash(value)) {
    context.addIssue({ code: "custom", path: ["snapshotHash"], message: "The Auxiliary execution snapshot hash differs." });
  }
});
export type AuxiliaryTextExecutionSnapshot = Readonly<z.infer<typeof auxiliaryTextExecutionSnapshotSchema>>;

export function auxiliaryTextExecutionSnapshotHash(value: Omit<AuxiliaryTextExecutionSnapshot, "snapshotHash"> & { snapshotHash?: string }): string {
  const { snapshotHash: _hash, ...unhashed } = value;
  return stableJsonHash(unhashed);
}

/** What came of asking the Auxiliary model for choices. Every result except `accepted` means that the story model was asked for them. */
export const auxiliaryChoiceRepairSchema = z.object({
  model: z.string().max(512),
  result: z.enum(["accepted", "too_large", "provider_failed", "invalid_output", "unavailable"])
}).strict();
export type AuxiliaryChoiceRepair = Readonly<z.infer<typeof auxiliaryChoiceRepairSchema>>;
