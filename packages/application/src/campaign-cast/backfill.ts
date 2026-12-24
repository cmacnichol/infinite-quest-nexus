import { castBackfillRequestSchema, type CastBackfillRequest, type CastBoundary } from "@infinite-quest/contracts";
import type { CastAutomaticScan, CastScope, CastBackfillPreview, CastBackfillProgress, CastBackfillResume, CastBackfillRetry, CastBackfillRetryAll } from "@infinite-quest/contracts";

export interface CastBackfillApplication {
  enabled: boolean;
  preview(scope: CastScope, request: CastBackfillRequest): Promise<CastBackfillPreview>;
  start(scope: CastScope, request: CastBackfillRequest): Promise<CastBackfillProgress>;
  latest(scope: CastScope): Promise<CastBackfillProgress | null>;
  /** How the scan that starts by itself stands. */
  automatic(scope: CastScope): Promise<CastAutomaticScan>;
  /** Asks for the scan of every earlier turn that was not read. The worker starts it. */
  requestAutomatic(scope: CastScope): Promise<CastAutomaticScan>;
  get(scope: CastScope, id: string): Promise<CastBackfillProgress>;
  /** `options` is for resume only. */
  control(scope: CastScope, id: string, action: "pause" | "resume" | "cancel", options?: CastBackfillResume): Promise<CastBackfillProgress>;
  retry(scope: CastScope, id: string, request: CastBackfillRetry): Promise<CastBackfillProgress>;
  /** Retries every failed turn that can be sent again. */
  retryFailed(scope: CastScope, id: string, request: CastBackfillRetryAll): Promise<CastBackfillProgress>;
}

/** A refused scan range. `message` stays the code; `explanation` is the player-facing reason. */
export class CastBackfillRangeError extends Error {
  constructor(code: "cast_history_gap" | "cast_disjoint_coverage", readonly explanation: string) { super(code); }
}

export function validateCastBackfillRange(input: {
  request: CastBackfillRequest;
  boundary: CastBoundary;
  coverageStartTurn: number | null;
  trackedThroughTurn: number | null;
  acceptedTurnNumbers: readonly number[];
}): { turnCount: number } {
  const request = castBackfillRequestSchema.parse(input.request);
  if (request.expectedBoundary.turnNumber !== input.boundary.turnNumber
    || request.expectedBoundary.timelineRevision !== input.boundary.timelineRevision) {
    throw new Error("cast_stale_boundary");
  }
  const turnCount = request.throughTurn - request.fromTurn + 1;
  const turns = [...input.acceptedTurnNumbers].sort((left, right) => left - right);
  if (turns.length !== turnCount || turns.some((value, index) => value !== request.fromTurn + index)) {
    throw new CastBackfillRangeError("cast_history_gap", "The range includes turns that are missing from the accepted story.");
  }
  if (input.coverageStartTurn !== null) {
    const through = input.trackedThroughTurn ?? input.coverageStartTurn - 1;
    if (request.throughTurn < input.coverageStartTurn - 1 || request.fromTurn > through + 1) {
      throw new CastBackfillRangeError("cast_disjoint_coverage", request.fromTurn > through + 1
        ? `Start the range at turn ${through + 1} or earlier, so it connects to the turns already tracked.`
        : `End the range at turn ${input.coverageStartTurn - 1} or later, so it connects to the turns already tracked.`);
    }
  }
  return { turnCount };
}
