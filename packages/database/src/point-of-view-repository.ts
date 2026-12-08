import { readCastPhotos } from "./campaign-cast-photo-repository.js";
import { castPointOfViewEligible, type CastCharacter, type CastScope } from "../../contracts/src/campaign-cast.js";
import { POINT_OF_VIEW_HISTORY_MAX_EARLIER_NAMES, POINT_OF_VIEW_HISTORY_MAX_RUNS, POINT_OF_VIEW_HISTORY_VERSION, POINT_OF_VIEW_MAX_CANDIDATES, pointOfViewHistorySchema,
  pointOfViewSelectionSchema, type PointOfViewErrorCode, type PointOfViewHistory, type PointOfViewSelection } from "../../contracts/src/point-of-view.js";
import type { CharacterTrackingSetting } from "../../contracts/src/campaign-character-settings.js";
import { projectCastFictionText } from "../../domain/src/character-fiction-authority.js";
import { castCharacterAuthority, isThinAuthority } from "../../domain/src/point-of-view-authority.js";
import { ensureStartingCharacterCastRow, readCastSnapshotWithClient, readPointOfViewCastWithClient } from "./campaign-cast-repository.js";
import type { DatabaseClient, DatabasePool } from "./pool.js";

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
  return castOf(characters, starting(characters)!);
}

function castOf(characters: readonly CastCharacter[], startingCharacterId: string): Cast {
  const people = new Map(characters.map((person) => [person.id, person]));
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
  return defaultFrom(client, scope, await readCast(client, scope), input);
}

async function defaultFrom(client: DatabaseClient, scope: CastScope, cast: Cast, input: { throughTurn: number; contextAvailable: boolean }): Promise<PointOfViewDefault> {
  const startingCharacterId = cast.startingCharacterId;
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

/** Somebody other than the Starting Character leads the turn after `baseTurnNumber`, or led one through it. */
export async function involvesPointOfViewSwitch(client: DatabaseClient, scope: CastScope, input: { characterId: string; baseTurnNumber: number }): Promise<boolean> {
  return input.characterId !== await ensureStartingCharacterCastRow(client, scope) || hasSwitchedPointOfView(client, scope, input.baseTurnNumber);
}

/**
 * The id a new job freezes: the Starting Character's when nobody switched. Null when the job has no cast context, so it names nobody.
 * Caller holds the campaign lock. `baseTurnNumber` is the turn the job continues from. A replacement passes the replaced
 * turn's number, and its recorded character wins over the requested one.
 */
export async function resolveJobPointOfView(client: DatabaseClient, scope: CastScope, input: {
  requestedCharacterId?: string | undefined; replacedTurnNumber?: number; baseTurnNumber: number; playMode: "game" | "story_only"; /** The job's protocol is written for a Point-of-View Character. */ contextAvailable: boolean;
}): Promise<string | null> {
  const { baseTurnNumber, playMode } = input, contextAvailable = input.contextAvailable && playMode === "story_only";
  const recorded = (await client.query<{ turn_number: number; pov_character_id: string }>(
    `SELECT turn_number,pov_character_id FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number<=$3 AND pov_character_id IS NOT NULL
      ORDER BY turn_number DESC LIMIT 1`, [scope.campaignId, scope.ownerUserId, input.replacedTurnNumber ?? baseTurnNumber])).rows[0];
  const replacement = input.replacedTurnNumber !== undefined;
  const wanted = !replacement ? input.requestedCharacterId
    : recorded?.turn_number === input.replacedTurnNumber ? recorded?.pov_character_id : undefined;
  if (wanted === undefined && !recorded) return input.contextAvailable ? ensureStartingCharacterCastRow(client, scope) : null;
  const startingCharacterId = await ensureStartingCharacterCastRow(client, scope);
  const switched = await hasSwitchedPointOfView(client, scope, baseTurnNumber);
  // The common case, answered without projecting the cast.
  if (!switched && (wanted ?? startingCharacterId) === startingCharacterId) return input.contextAvailable ? startingCharacterId : null;
  const characterId = wanted !== undefined ? (await assertPointOfViewCharacter(client, scope, replacement
      ? { characterId: wanted, check: "replacement", playMode, contextAvailable, baseTurnNumber }
      : { characterId: wanted, check: "submission", playMode, contextAvailable })).characterId
    : replacement ? startingCharacterId
      : (await resolvePointOfViewDefault(client, scope, { throughTurn: baseTurnNumber, contextAvailable })).characterId;
  return input.contextAvailable ? characterId : null;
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

type Installation = Readonly<{ castEditingEnabled: boolean; castContextEnabled: boolean; storyMemoryCapability: unknown }>;

/** Who can lead the next turn, for the selector. The same rules as submission. Writes nothing. Throws `cast_not_found` for another owner. */
export async function readPointOfViewSelection(client: DatabaseClient, scope: CastScope, installation: Installation): Promise<PointOfViewSelection> {
  const cast = await readPointOfViewCastWithClient(client, scope);
  const campaign = (await client.query<{ story_only: boolean; character_tracking: CharacterTrackingSetting | null; enrolled: boolean }>(
    `SELECT COALESCE(turn_control_style='flexible_scene',false) AS story_only, character_tracking,
            EXISTS(SELECT 1 FROM campaign_story_memory_enrollments memory WHERE memory.campaign_id=campaigns.id AND memory.owner_user_id=campaigns.owner_user_id) AS enrolled
       FROM campaigns WHERE id=$1 AND owner_user_id=$2`, [scope.campaignId, scope.ownerUserId])).rows[0]!;
  const unavailableReason = !campaign.story_only ? null
    : !installation.castEditingEnabled || !installation.castContextEnabled || !installation.storyMemoryCapability ? "installation_context_off" as const
      : !campaign.enrolled ? "story_memory_off" as const
        : campaign.character_tracking !== null && campaign.character_tracking !== "track_and_use" ? "tracking_off" as const : null;
  const available = campaign.story_only && unavailableReason === null;
  const starting = cast.characters.find((person) => person.origin.kind === "protagonist");
  const chosen = starting ? await defaultFrom(client, scope, castOf(cast.characters, starting.id), { throughTurn: cast.activeTurnNumber, contextAvailable: available }) : null;
  const photos = new Map((await readCastPhotos(client, scope)).map((photo) => [photo.characterId, photo.assetId]));
  const candidate = (person: CastCharacter) => {
    const situation = cast.situation(person), location = situation.fields.find((item) => item.field === "state.location");
    return { characterId: person.id, name: situation.name, startingCharacter: person.origin.kind === "protagonist", photoAssetId: photos.get(person.id) ?? null,
      status: projectCastFictionText(person.profile["state.status"]) || null,
      thin: isThinAuthority(person.origin.kind === "protagonist" ? cast.startingAuthority : castCharacterAuthority(person)),
      lastKnownLocation: location ? { value: location.value, turnNumber: location.turnNumber } : null };
  };
  const others = available ? cast.characters.filter((person) => person.origin.kind !== "protagonist" && !person.removed && !person.mergedIntoCharacterId && castPointOfViewEligible(person))
    .map(candidate).sort((left, right) => left.name.localeCompare(right.name) || left.characterId.localeCompare(right.characterId)) : [];
  const listed = others.slice(0, POINT_OF_VIEW_MAX_CANDIDATES - 1), selected = others.find((item) => item.characterId === chosen?.characterId);
  if (selected && !listed.includes(selected)) listed[listed.length - 1] = selected;
  return pointOfViewSelectionSchema.parse({
    playMode: campaign.story_only ? "story_only" : "game", available, unavailableReason,
    startingCharacterId: starting?.id ?? null, selectedCharacterId: chosen?.characterId ?? null, fallback: chosen?.fallback ?? null,
    candidates: [starting ? candidate(starting) : { characterId: null, name: projectCastFictionText(cast.startingAuthority.name, 200) || "Unnamed character", startingCharacter: true,
      status: null, thin: isThinAuthority(cast.startingAuthority), lastKnownLocation: null }, ...listed]
  });
}

/** Follows merges for the ids recorded on these turns. Reads the merge events only, not the whole cast. */
export async function readPointOfViewMerges(database: DatabaseClient | DatabasePool, scope: CastScope, recordedIds: readonly (string | null)[]): Promise<(id: string | null) => string | null> {
  const ids = [...new Set(recordedIds.filter((id) => typeof id === "string"))];
  // The Starting Character is never merged away, so an unswitched campaign reads no events.
  const rows = ids.length === 0 ? [] : (await database.query<{ id: string; command: { kind: string; characterId: string; sourceCharacterId?: string; mergeEventId?: string } }>(
    `SELECT event.id, item->'command' AS command
       FROM campaign_cast_events event CROSS JOIN LATERAL jsonb_array_elements(event.payload) item
      WHERE event.campaign_id=$1 AND event.owner_user_id=$2
        AND event.effective_turn_number <= (SELECT active_turn_number FROM campaigns WHERE id=$1 AND owner_user_id=$2)
        AND (event.payload @> '[{"command":{"kind":"merge"}}]' OR event.payload @> '[{"command":{"kind":"unmerge"}}]')
        AND item->'command'->>'kind' IN ('merge','unmerge')
        AND EXISTS(SELECT 1 FROM campaign_cast_characters person WHERE person.campaign_id=$1 AND person.owner_user_id=$2 AND person.id=ANY($3::uuid[]) AND person.origin->>'kind'<>'protagonist')
      ORDER BY event.sequence`, [scope.campaignId, scope.ownerUserId, ids])).rows;
  const merges = new Map<string, { source: string; target: string }>();
  for (const { id, command } of rows) {
    if (command.kind === "merge") merges.set(id, { source: command.sourceCharacterId!, target: command.characterId });
    else merges.delete(command.mergeEventId!);
  }
  const targets = new Map([...merges.values()].map(({ source, target }) => [source, target]));
  return (recorded) => {
    let id = recorded;
    for (const seen = new Set<string>(); id !== null && targets.has(id) && !seen.has(id); id = targets.get(id)!) seen.add(id);
    return id;
  };
}
