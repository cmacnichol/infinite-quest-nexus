import { z } from "zod";

/** Why a character cannot lead a turn. Every code is HTTP 422 at submission. */
export const pointOfViewErrorCodeSchema = z.enum([
  "pov_not_in_cast",
  "pov_not_eligible",
  "pov_character_unavailable",
  "pov_game_mode",
  "pov_context_unavailable"
]);
export type PointOfViewErrorCode = z.infer<typeof pointOfViewErrorCodeSchema>;

export const POINT_OF_VIEW_HISTORY_VERSION = "point-of-view-history-v1";
export const POINT_OF_VIEW_HISTORY_MAX_RUNS = 24;
export const POINT_OF_VIEW_HISTORY_MAX_EARLIER_NAMES = 20;

const pointOfViewNameSchema = z.string().min(1).max(200);
const turnNumberSchema = z.number().int().min(1);

/** Who was "you" in which turns. Sent with every job that uses the point-of-view protocol. */
export const pointOfViewHistorySchema = z.object({
  version: z.literal(POINT_OF_VIEW_HISTORY_VERSION),
  /** Leader of the base turn. The latest scene and continuity carry no turn number, so they are read through this name. */
  latestTurnCharacter: pointOfViewNameSchema,
  runs: z.array(z.object({ name: pointOfViewNameSchema, fromTurn: turnNumberSchema, toTurn: turnNumberSchema }).strict()).max(POINT_OF_VIEW_HISTORY_MAX_RUNS),
  /** Runs older than the listed ones, reduced to their distinct names. */
  earlier: z.object({ toTurn: turnNumberSchema, names: z.array(pointOfViewNameSchema).max(POINT_OF_VIEW_HISTORY_MAX_EARLIER_NAMES) }).strict().nullable()
}).strict();
export type PointOfViewHistory = z.infer<typeof pointOfViewHistorySchema>;
