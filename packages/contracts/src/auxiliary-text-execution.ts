import { z } from "zod";
import { frozenContinuityReviewerRouteSchema } from "./continuity-review-execution.js";
import { stableJsonHash } from "./provider-output-schema.js";
import type { ResponseInvocationKeyV2 } from "./text-response-format.js";

/**
 * The checks inside a turn that ask the Auxiliary model first, with the answer format they need on a native route. To give one
 * back to the story model, remove its line and the call that then no longer compiles. The two coverage checks are not here: a
 * wrong pass is not checked again (ADR 0060).
 */
export const AUXILIARY_TURN_INVOCATION_KEYS = {
  rpg_assessment: "rpg_assessment:nonstream",
  event_trigger_before: "event_trigger_before:nonstream",
  event_trigger_after: "event_trigger_after:nonstream",
  story_choice_repair: "choices:nonstream"
} as const satisfies Readonly<Record<string, ResponseInvocationKeyV2>>;
export type AuxiliaryTurnOperation = keyof typeof AUXILIARY_TURN_INVOCATION_KEYS;
export const AUXILIARY_TURN_OPERATIONS = Object.keys(AUXILIARY_TURN_INVOCATION_KEYS) as [AuxiliaryTurnOperation, ...AuxiliaryTurnOperation[]];

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/u);

/**
 * The Auxiliary model of one turn, chosen when the turn is queued and kept through restarts, retries and reviews. It holds no
 * endpoint address and no credential. Absent: the story model does every check.
 */
export const auxiliaryTextExecutionSnapshotSchema = z.object({
  version: z.literal(1),
  source: z.enum(["campaign_auxiliary", "default_auxiliary"]),
  providerProfileId: z.uuid(),
  model: z.string().trim().min(1).max(512),
  authorityRevision: hashSchema,
  endpointIdentity: z.string().min(1).max(2_000),
  /** Null: the profile's limits are read when the check runs, as for a story model without a native route. */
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

/** What came of asking the Auxiliary model. Every result except `accepted` means that the story model did the check. */
export const auxiliaryCheckResultSchema = z.enum(["accepted", "too_large", "provider_failed", "invalid_output", "unavailable"]);
export type AuxiliaryCheckResult = z.infer<typeof auxiliaryCheckResultSchema>;

/** Which model did a check of a turn: names and codes only, no text of the story. */
export const auxiliaryTurnCheckSchema = z.object({
  operation: z.enum(AUXILIARY_TURN_OPERATIONS),
  model: z.string().max(512),
  storyModel: z.string().max(512),
  result: auxiliaryCheckResultSchema
}).strict();
export type AuxiliaryTurnCheck = Readonly<z.infer<typeof auxiliaryTurnCheckSchema>>;
