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

export const POINT_OF_VIEW_MAX_CANDIDATES = 200;
const pointOfViewCandidateSchema = z.object({
  characterId: z.uuid().nullable(),
  name: pointOfViewNameSchema,
  startingCharacter: z.boolean(),
  photoAssetId: z.uuid().nullable().optional(),
  status: z.string().nullable(),
  /** The name is all the story would get: no guidance, no recorded profile value and no appearance. */
  thin: z.boolean(),
  lastKnownLocation: z.object({ value: z.string(), turnNumber: z.number().int().min(0) }).nullable()
});
/**
 * Who can lead the next turn. A null id is the Starting Character of a campaign without cast rows: the read creates none,
 * and a submission without an id uses the Starting Character.
 */
export const pointOfViewSelectionSchema = z.object({
  playMode: z.enum(["game", "story_only"]),
  available: z.boolean(),
  /** Null in Game mode, where no setting makes a switch possible. */
  unavailableReason: z.enum(["story_memory_off", "tracking_off", "installation_context_off"]).nullable(),
  startingCharacterId: z.uuid().nullable(),
  selectedCharacterId: z.uuid().nullable(),
  fallback: z.object({ reason: z.enum(["merged", "unavailable", "not_eligible", "context_off"]), previousName: pointOfViewNameSchema }).nullable(),
  /** The Starting Character first, then by name. */
  candidates: z.array(pointOfViewCandidateSchema).min(1).max(POINT_OF_VIEW_MAX_CANDIDATES)
});
export type PointOfViewSelection = z.infer<typeof pointOfViewSelectionSchema>;
