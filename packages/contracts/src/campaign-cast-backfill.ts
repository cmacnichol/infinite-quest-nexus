import { z } from "zod";
import { castFactPolicySchema } from "./campaign-cast-discovery.js";
import { castBoundarySchema, castWriteBase } from "./campaign-cast.js";
import { apiTimestampSchema } from "./http.js";
import { textModelSelectionSchema } from "./provider-selection.js";

const turn = z.number().int().positive();
const count = z.number().int().nonnegative();
export const castBackfillRetrySchema = z.object({ ...castWriteBase, turnNumber: turn }).strict();
export type CastBackfillRetry = z.infer<typeof castBackfillRetrySchema>;
/** The body of a scan's resume. `requestBudget` replaces the scan's budget; null removes it. A scan stopped by its budget needs it. */
export const castBackfillResumeSchema = z.object({ requestBudget: z.number().int().min(1).max(1_000_000).nullable().optional() }).strict();
export type CastBackfillResume = z.infer<typeof castBackfillResumeSchema>;
/** Retries every failed turn of a scan. */
export const castBackfillRetryAllSchema = z.object({ ...castWriteBase }).strict();
export type CastBackfillRetryAll = z.infer<typeof castBackfillRetryAllSchema>;
export const castBackfillPreviewSchema = z.object({
  fromTurn: turn, throughTurn: turn, boundary: castBoundarySchema, turnCount: turn,
  estimatedChunkRequests: count, completedChunkReceipts: count, completedTurns: count,
  factPolicy: castFactPolicySchema.optional(),
  manualScanTurns: z.array(turn), providerProfileId: z.uuid(), selection: textModelSelectionSchema,
  /** How long one request may run, as frozen for this scan. Absent from an older server. */
  requestTimeoutMs: z.number().int().positive().optional()
}).strict().refine(value => value.throughTurn <= value.boundary.turnNumber
  && value.turnCount === value.throughTurn - value.fromTurn + 1
  && value.completedTurns + value.manualScanTurns.length <= value.turnCount
  && new Set(value.manualScanTurns).size === value.manualScanTurns.length
  && value.manualScanTurns.every(number => number >= value.fromTurn && number <= value.throughTurn),
"Preview counts must describe the selected accepted range.");
export type CastBackfillPreview = z.infer<typeof castBackfillPreviewSchema>;
export const castBackfillRequestSchema = z.object({
  fromTurn: turn, throughTurn: turn, expectedBoundary: castBoundarySchema,
  idempotencyKey: z.string().trim().min(1).max(200),
  /** The provider profile that reads the story for this scan. Absent: the campaign's tracking provider, else its Auxiliary model, else its story text provider. */
  providerProfileId: z.uuid().optional(),
  /** Keep scanning turns written while the scan runs. Absent: on when the range ends at the current turn. */
  follow: z.boolean().optional(),
  /** The scan pauses once it has sent this many requests. Absent: no limit. */
  requestBudget: z.number().int().min(1).max(1_000_000).optional()
}).strict().refine((value) => value.fromTurn <= value.throughTurn, "The scan range must be ordered.")
  .refine((value) => value.throughTurn <= value.expectedBoundary.turnNumber, "The scan range cannot exceed the expected campaign boundary.");

export const castScanPauseReasonSchema = z.enum(["user", "provider_wait", "budget", "tracking_off"]);
export type CastScanPauseReason = z.infer<typeof castScanPauseReasonSchema>;
export const castBackfillProgressSchema = z.object({
  id: z.uuid(), fromTurn: turn, throughTurn: turn,
  completeTurns: count, failedTurns: count, pendingReviewCount: count,
  firstFailedTurn: turn.nullable().optional(),
  // The fields from here to `status` are absent from an older server.
  follow: z.boolean().optional(),
  /** Why a paused scan is paused. `provider_wait` ends by itself at `resumeAt`. */
  pauseReason: castScanPauseReasonSchema.nullable().optional(),
  resumeAt: apiTimestampSchema.nullable().optional(),
  requestBudget: count.nullable().optional(),
  /** Requests the scan's own jobs have sent, retries and divided parts included. */
  requestsUsed: count.optional(),
  /** Null when no reply reported any. The cost is in US dollars. */
  tokensUsed: count.nullable().optional(), reportedCost: z.number().nonnegative().nullable().optional(),
  /** New turns that wait for a following scan before they are tracked. */
  waitingNewTurns: count.optional(),
  /** The first failed turns, lowest first. */
  failedTurnList: z.array(z.object({ turnNumber: turn, diagnosticCode: z.string().max(100).nullable() }).strict()).max(50).optional(),
  status: z.enum(["queued", "running", "paused", "complete", "failed", "cancelled"])
}).strict().superRefine((value, context) => {
  const total = value.throughTurn - value.fromTurn + 1;
  if (value.firstFailedTurn !== undefined && (value.firstFailedTurn === null ? value.failedTurns !== 0
    : value.failedTurns === 0 || value.firstFailedTurn < value.fromTurn || value.firstFailedTurn > value.throughTurn)) {
    context.addIssue({ code: "custom", path: ["firstFailedTurn"], message: "The failed turn must belong to the selected range and match failure progress." });
  }
  if (total < 1) context.addIssue({ code: "custom", path: ["throughTurn"], message: "The scan range must be ordered." });
  if (value.completeTurns + value.failedTurns > total) {
    context.addIssue({ code: "custom", path: ["completeTurns"], message: "Processed turns cannot exceed the scan range." });
  }
  if (value.status === "complete" && (value.completeTurns !== total || value.failedTurns !== 0)) {
    context.addIssue({ code: "custom", path: ["status"], message: "A complete scan must account for every turn without failures." });
  }
});

export type CastBackfillRequest = z.infer<typeof castBackfillRequestSchema>;
export type CastBackfillProgress = z.infer<typeof castBackfillProgressSchema>;
