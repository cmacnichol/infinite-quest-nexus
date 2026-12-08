import { z } from "zod";
import { sha256Hex } from "./hash.js";
import { CAST_POV_SITUATION_FIELDS, castSnapshotSchema, castScopeSchema, castObservationSchema, castOverrideSchema } from "./campaign-cast.js";

export const castContextFictionFieldSchema = z.enum(["story.role", "identity.pronouns", "story.personality", "story.voiceAndMannerisms", "story.motivations", "story.goals", "appearance.summary", "appearance.description", "state.location", "state.condition", "state.clothing", "story.background", "story.keyRelationships", "story.fearsAndConflicts", "story.narrativeHooks", "story.otherGuidance", "legacyGuidance", "unclassifiedNotes"]);
/** `cast-context-v3` adds status. The enum above stays as it is, so a v2 snapshot still refuses status and older builds can read it. */
export const castContextStatusFictionFieldSchema = z.enum(["state.status", ...castContextFictionFieldSchema.options]);

/** Captured private authority, separate from the historical public cast-list contract. */
export const castGenerationSnapshotSchema = castSnapshotSchema.extend({
  version: z.enum(["cast-context-v1", "cast-context-v2", "cast-context-v3"]), scope: castScopeSchema, worldVersionId: z.uuid(),
  coverageStartTurn: z.number().int().positive().nullable(),
  trackedThroughTurn: z.number().int().nonnegative().nullable(),
  discoveryStatus: z.enum(["off", "current", "pending", "failed"]),
  details: z.array(z.object({ characterId: z.uuid(), observations: z.array(castObservationSchema),
    overrides: z.array(castOverrideSchema) }).strict()),
  retractedObservationIds: z.array(z.uuid()).optional(),
  fiction: z.array(z.object({ characterId: z.uuid(), fields: z.array(z.object({ field: castContextStatusFictionFieldSchema, value: z.string().min(1).max(600), source: z.enum(["authored", "campaign_edit", "observation", "override"]), evidenceKind: z.enum(["turn", "user", "world", "historical_world"]).optional(), evidenceId: z.string().max(200).optional(), effectiveTurn: z.number().int().nonnegative().optional(), truncated: z.literal(true).optional() }).strict()) }).strict()).optional()
}).strict().superRefine((snapshot, context) => {
  const invalid = (message: string) => context.addIssue({ code: "custom", message });
  const characters = new Set(snapshot.characters.map((character) => character.id));
  const details = new Set(snapshot.details.map((detail) => detail.characterId));
  if (characters.size !== snapshot.characters.length || details.size !== snapshot.details.length
    || characters.size !== details.size || [...details].some((id) => !characters.has(id))) invalid("Invalid cast detail scope");
  if (snapshot.version === "cast-context-v1" && snapshot.fiction !== undefined || snapshot.version !== "cast-context-v1" && (!snapshot.fiction || snapshot.fiction.length !== characters.size || new Set(snapshot.fiction.map(item => item.characterId)).size !== characters.size || snapshot.fiction.some(item => !characters.has(item.characterId)))) invalid("Invalid cast fiction projection");
  if (snapshot.version !== "cast-context-v3" && snapshot.fiction?.some(item => item.fields.some(field => field.field === "state.status"))) invalid("Cast status requires cast-context-v3");
  if (snapshot.fiction?.some(item => new Set(item.fields.map(field => field.field)).size !== item.fields.length)) invalid("Duplicate cast fiction field");
  const observationIds = new Set<string>();
  if (snapshot.characters.some((character) => character.lastObservedTurn > snapshot.boundary.turnNumber || (character.lastMentionedTurn ?? 0) > snapshot.boundary.turnNumber)) invalid("Character exceeds captured turn");
  for (const detail of snapshot.details) {
    if (new Set(detail.overrides.map((override) => override.field)).size !== detail.overrides.length) invalid("Duplicate current override");
    for (const observation of detail.observations) {
      if (observation.characterId !== detail.characterId || observationIds.has(observation.id)) invalid("Invalid cast observation scope");
      if (observation.evidence.kind === "world" && observation.evidence.worldVersionId !== snapshot.worldVersionId) invalid("Foreign world evidence");
      observationIds.add(observation.id);
    }
  }
  if (snapshot.trackedThroughTurn !== null && snapshot.trackedThroughTurn > snapshot.boundary.turnNumber) invalid("Coverage exceeds captured turn");
  if (snapshot.coverageStartTurn === null && snapshot.trackedThroughTurn !== null
    || snapshot.coverageStartTurn !== null && snapshot.coverageStartTurn > snapshot.boundary.turnNumber) invalid("Invalid coverage enrollment");
  if (snapshot.discoveryStatus === "current" && (snapshot.coverageStartTurn === null
    || snapshot.trackedThroughTurn !== snapshot.boundary.turnNumber)) invalid("Current coverage must reach the captured turn");
});
export type CastGenerationSnapshot = z.infer<typeof castGenerationSnapshotSchema>;

export const POINT_OF_VIEW_SITUATION_VERSION = "point-of-view-situation-v1";
/** Each sent situation value is at most this many characters after the cast fiction projection (D10). */
export const POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH = 600;
/** The Point-of-View Character's recorded situation: only `CAST_POV_SITUATION_FIELDS`, each dated by the turn of its evidence. */
export const pointOfViewSituationSchema = z.object({
  version: z.literal(POINT_OF_VIEW_SITUATION_VERSION),
  characterId: z.uuid(), name: z.string().min(1).max(200),
  asOfTurn: z.number().int().nonnegative(),
  fields: z.array(z.object({
    field: z.enum(CAST_POV_SITUATION_FIELDS), value: z.string().min(1).max(POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH),
    source: z.enum(["observation", "user_edit"]), turnNumber: z.number().int().nonnegative()
  }).strict()).max(5)
}).strict();
export type PointOfViewSituation = z.infer<typeof pointOfViewSituationSchema>;

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, child]) => child !== undefined).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
  return JSON.stringify(value);
}
export function castGenerationSnapshotFingerprint(value: unknown): string {
  const snapshot = castGenerationSnapshotSchema.parse(value);
  // Preserve fingerprints of historical snapshots written before lexical recency existed.
  const characters = snapshot.characters.map(({ lastMentionedTurn, ...character }) =>
    lastMentionedTurn === null ? character : { ...character, lastMentionedTurn });
  return sha256Hex(canonicalJson({ ...snapshot, characters }));
}
