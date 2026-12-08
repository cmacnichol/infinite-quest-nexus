import { castPointOfViewEligible, type CastCharacter, type CastScope } from "../../contracts/src/campaign-cast.js";
import { POINT_OF_VIEW_HISTORY_MAX_EARLIER_NAMES, POINT_OF_VIEW_HISTORY_MAX_RUNS, POINT_OF_VIEW_HISTORY_VERSION, pointOfViewHistorySchema,
  type PointOfViewErrorCode, type PointOfViewHistory } from "../../contracts/src/point-of-view.js";
import { projectCastFictionText } from "../../domain/src/character-fiction-authority.js";
import { ensureStartingCharacterCastRow, readCastSnapshotWithClient } from "./campaign-cast-repository.js";
import type { DatabaseClient } from "./pool.js";

/**
 * Decides who a turn belongs to. The selector read, submission, claim and commit all use these rules.
 * `turns.pov_character_id` is never rewritten: a null id is the Starting Character, and readers follow merges.
 */
export class PointOfViewError extends Error {
  constructor(readonly code: PointOfViewErrorCode) {
    super(code);
    this.name = "PointOfViewError";
  }
}

/** A job whose character can no longer lead the turn. Only a new submission can continue, so it is discarded, not retried. */
export const POINT_OF_VIEW_UNAVAILABLE_MESSAGE = "The chosen point-of-view character is no longer available for this turn.";
export const pointOfViewRecoveryMetadata = (pointOfViewCode: unknown) => ({
  reason: "pov_character_unavailable", pointOfViewCode,
  diagnostic: { code: "pov_character_unavailable", operation: "story_generation", action: "discard_and_reenqueue" }
});

export type PointOfViewCheck = "submission" | "replacement" | "commit";
export type PointOfViewFallbackReason = "merged" | "unavailable" | "not_eligible" | "context_off";
export type PointOfViewDefault = Readonly<{
  characterId: string;
  startingCharacterId: string;
  recordedCharacterId: string | null;
  fallback: null | Readonly<{ reason: PointOfViewFallbackReason; previousName: string }>;
}>;

type Cast = Readonly<{ startingCharacterId: string; find(id: string): CastCharacter | undefined; resolve(id: string): string; name(id: string): string }>;

/** The cast as it is now. The projection has already followed merge chains, so one step reaches the target. */
async function readCast(client: DatabaseClient, scope: CastScope): Promise<Cast> {
  const starting = (people: readonly CastCharacter[]) => people.find((person) => person.origin.kind === "protagonist")?.id;
  let { characters } = await readCastSnapshotWithClient(client, scope);
  if (!starting(characters)) {
    await ensureStartingCharacterCastRow(client, scope);
    ({ characters } = await readCastSnapshotWithClient(client, scope));
  }
  const startingCharacterId = starting(characters)!, people = new Map(characters.map((person) => [person.id, person]));
  const find = (id: string) => people.get(id);
  return {
    startingCharacterId, find,
    resolve: (id) => find(id)?.mergedIntoCharacterId ?? id,
    name: (id) => projectCastFictionText(find(id)?.name, 200) || "Unnamed character"
  };
}

async function readLeaders(client: DatabaseClient, scope: CastScope, throughTurn: number) {
  return (await client.query<{ id: string; turn_number: number; pov_character_id: string | null }>(
    `SELECT id,turn_number,pov_character_id FROM turns
      WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number<=$3 ORDER BY turn_number`,
    [scope.campaignId, scope.ownerUserId, throughTurn])).rows;
}

/** Caller holds the campaign lock. `throughTurn` is the base turn. Game mode passes `contextAvailable: false`. */
export async function resolvePointOfViewDefault(client: DatabaseClient, scope: CastScope,
  input: { throughTurn: number; contextAvailable: boolean }): Promise<PointOfViewDefault> {
  const cast = await readCast(client, scope), startingCharacterId = cast.startingCharacterId;
  const recordedCharacterId = (await client.query<{ pov_character_id: string | null }>(
    "SELECT pov_character_id FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number=$3",
    [scope.campaignId, scope.ownerUserId, input.throughTurn])).rows[0]?.pov_character_id ?? null;
  const use = (characterId: string, reason: PointOfViewFallbackReason | null): PointOfViewDefault => ({ characterId, startingCharacterId, recordedCharacterId,
    fallback: reason === null ? null : { reason, previousName: cast.name(recordedCharacterId!) } });
  if (recordedCharacterId === null || recordedCharacterId === startingCharacterId) return use(startingCharacterId, null);
  const characterId = cast.resolve(recordedCharacterId), person = cast.find(characterId);
  const merged = characterId !== recordedCharacterId;
  if (!person || person.removed) return use(startingCharacterId, "unavailable");
  if (characterId === startingCharacterId) return use(startingCharacterId, "merged");
  if (!castPointOfViewEligible(person)) return use(startingCharacterId, "not_eligible");
  if (!input.contextAvailable) return use(startingCharacterId, "context_off");
  return use(characterId, merged ? "merged" : null);
}

/**
 * Returns the usable id, or throws PointOfViewError. Order: in cast, available, eligible, Play Mode, context.
 * - `submission` follows no merge, because the selector would not have offered a merged character.
 * - `replacement` repeats a past choice: it follows a merge and skips the tick. With `baseTurnNumber`, the character must also exist there.
 * - `commit` skips the context, which the job froze. A replacement job passes `skipEligibility`.
 */
export async function assertPointOfViewCharacter(client: DatabaseClient, scope: CastScope, input: {
  characterId: string; check: PointOfViewCheck; playMode: "game" | "story_only"; contextAvailable: boolean; baseTurnNumber?: number; skipEligibility?: boolean;
}): Promise<{ characterId: string; isStartingCharacter: boolean }> {
  const cast = await readCast(client, scope);
  if (!cast.find(input.characterId)) throw new PointOfViewError("pov_not_in_cast");
  const characterId = input.check === "replacement" ? cast.resolve(input.characterId) : input.characterId;
  if (characterId === cast.startingCharacterId) return { characterId, isStartingCharacter: true };
  const person = cast.find(characterId);
  if (!person || person.removed || person.mergedIntoCharacterId) throw new PointOfViewError("pov_character_unavailable");
  if (input.baseTurnNumber !== undefined) {
    const base = (await readCastSnapshotWithClient(client, scope, input.baseTurnNumber)).characters.find((item) => item.id === characterId);
    if (!base || base.removed || base.mergedIntoCharacterId) throw new PointOfViewError("pov_character_unavailable");
  }
  if (input.check !== "replacement" && !input.skipEligibility && !castPointOfViewEligible(person)) throw new PointOfViewError("pov_not_eligible");
  if (input.playMode === "game") throw new PointOfViewError("pov_game_mode");
  if (input.check !== "commit" && !input.contextAvailable) throw new PointOfViewError("pov_context_unavailable");
  return { characterId, isStartingCharacter: false };
}

export type PointOfViewContext = Readonly<{ history: PointOfViewHistory; switch: { name: string } | null; recentLeaderIds: string[] }>;

/** Who led the turns through the base turn, and whether the chosen character is somebody else than the latest leader. */
export async function readPointOfViewContext(client: DatabaseClient, scope: CastScope,
  input: { characterId: string; baseTurnNumber: number }): Promise<PointOfViewContext> {
  const cast = await readCast(client, scope);
  const leaders = (await readLeaders(client, scope, input.baseTurnNumber))
    .map((turn) => ({ turnNumber: turn.turn_number, characterId: cast.resolve(turn.pov_character_id ?? cast.startingCharacterId) }));
  const recentLeaderIds = leaders.slice(-3).reverse().map((turn) => turn.characterId);
  return {
    history: pointOfViewHistory(cast, leaders), recentLeaderIds,
    switch: cast.resolve(input.characterId) === (recentLeaderIds[0] ?? cast.startingCharacterId) ? null : { name: cast.name(input.characterId) }
  };
}

/** Contiguous runs of the recorded id through a turn, named as the cast names them now. */
function pointOfViewHistory(cast: Cast, leaders: readonly { turnNumber: number; characterId: string }[]): PointOfViewHistory {
  const runs: { characterId: string; fromTurn: number; toTurn: number }[] = [];
  for (const { turnNumber, characterId } of leaders) {
    const last = runs.at(-1);
    if (last?.characterId === characterId) last.toTurn = turnNumber;
    else runs.push({ characterId, fromTurn: turnNumber, toTurn: turnNumber });
  }
  const older = runs.slice(0, -POINT_OF_VIEW_HISTORY_MAX_RUNS);
  return pointOfViewHistorySchema.parse({
    version: POINT_OF_VIEW_HISTORY_VERSION,
    latestTurnCharacter: cast.name(runs.at(-1)?.characterId ?? cast.startingCharacterId),
    runs: runs.slice(-POINT_OF_VIEW_HISTORY_MAX_RUNS).map(({ characterId, fromTurn, toTurn }) => ({ name: cast.name(characterId), fromTurn, toTurn })),
    earlier: older.length ? { toTurn: older.at(-1)!.toTurn,
      names: [...new Set(older.map((run) => cast.name(run.characterId)))].slice(0, POINT_OF_VIEW_HISTORY_MAX_EARLIER_NAMES) } : null
  });
}

/** An accepted turn through `throughTurn` records a character other than the Starting Character. */
export async function hasSwitchedPointOfView(client: DatabaseClient, scope: CastScope, throughTurn: number): Promise<boolean> {
  const startingCharacterId = await ensureStartingCharacterCastRow(client, scope);
  return (await client.query<{ switched: boolean }>(
    `SELECT EXISTS(SELECT 1 FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number<=$3 AND pov_character_id<>$4) AS switched`,
    [scope.campaignId, scope.ownerUserId, throughTurn, startingCharacterId])).rows[0]!.switched;
}

/**
 * The id a new job freezes, or null when no switch is involved and the job stays as it was before this feature.
 * Caller holds the campaign lock. `baseTurnNumber` is the turn the job continues from. A replacement passes the replaced
 * turn's number, and its recorded character wins over the requested one. An unswitched campaign causes no cast writes.
 */
export async function resolveJobPointOfView(client: DatabaseClient, scope: CastScope, input: {
  requestedCharacterId?: string | undefined; replacedTurnNumber?: number; baseTurnNumber: number; playMode: "game" | "story_only"; contextAvailable: boolean;
}): Promise<string | null> {
  const { baseTurnNumber, playMode } = input, contextAvailable = input.contextAvailable && playMode === "story_only";
  const recorded = (await client.query<{ turn_number: number; pov_character_id: string }>(
    `SELECT turn_number,pov_character_id FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number<=$3 AND pov_character_id IS NOT NULL
      ORDER BY turn_number DESC LIMIT 1`, [scope.campaignId, scope.ownerUserId, input.replacedTurnNumber ?? baseTurnNumber])).rows[0];
  const replacement = input.replacedTurnNumber !== undefined;
  const wanted = !replacement ? input.requestedCharacterId
    : recorded?.turn_number === input.replacedTurnNumber ? recorded?.pov_character_id : undefined;
  if (wanted === undefined && !recorded) return null;
  const startingCharacterId = await ensureStartingCharacterCastRow(client, scope);
  const switched = await hasSwitchedPointOfView(client, scope, baseTurnNumber);
  // The common case, answered without projecting the cast.
  if (!switched && (wanted ?? startingCharacterId) === startingCharacterId) return null;
  const characterId = wanted !== undefined ? (await assertPointOfViewCharacter(client, scope, replacement
      ? { characterId: wanted, check: "replacement", playMode, contextAvailable, baseTurnNumber }
      : { characterId: wanted, check: "submission", playMode, contextAvailable })).characterId
    : replacement ? startingCharacterId
      : (await resolvePointOfViewDefault(client, scope, { throughTurn: baseTurnNumber, contextAvailable })).characterId;
  return contextAvailable && (switched || characterId !== startingCharacterId) ? characterId : null;
}

/** Who led the accepted turns through `throughTurn`, with merged ids followed and null read as the Starting Character. */
export async function readTurnLeaders(client: DatabaseClient, scope: CastScope, throughTurn: number): Promise<Readonly<{
  /** Somebody other than this character led one of the turns. */
  othersLed(characterId: string): boolean;
  ledTurnIds(characterIds: readonly string[]): string[];
}>> {
  const cast = await readCast(client, scope);
  const turns = (await readLeaders(client, scope, throughTurn)).map((turn) => ({ id: turn.id, leader: cast.resolve(turn.pov_character_id ?? cast.startingCharacterId) }));
  return {
    othersLed: (characterId) => turns.some((turn) => turn.leader !== cast.resolve(characterId)),
    ledTurnIds: (characterIds) => {
      const wanted = new Set(characterIds.map(cast.resolve));
      return turns.filter((turn) => wanted.has(turn.leader)).map((turn) => turn.id);
    }
  };
}
