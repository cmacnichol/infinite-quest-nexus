import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { castVisualReference } from "../../domain/src/point-of-view-authority.js";
import { characterVisualReference } from "../../domain/src/world-characters.js";
import { logger } from "../../logger/src/index.js";
import { readCastSnapshotWithClient } from "./campaign-cast-repository.js";
import type { DatabaseClient } from "./pool.js";

export type TurnVisualReferenceInput = { turnId: string } | { characterId: string | null; throughTurn: number };

/**
 * The appearance an illustration of a turn may use: that of the character who led it. Empty when nothing is known, never
 * another character's. A failed read is also empty, because an illustration must not stop the story. Needs a transaction.
 */
export async function readTurnVisualReference(client: DatabaseClient, scope: CastScope, input: TurnVisualReferenceInput, limit = 900): Promise<string> {
  await client.query("SAVEPOINT turn_visual_reference");
  try {
    const reference = await readReference(client, scope, input, limit);
    await client.query("RELEASE SAVEPOINT turn_visual_reference");
    return reference;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT turn_visual_reference");
    await client.query("RELEASE SAVEPOINT turn_visual_reference");
    logger.warn({ event: "turn_visual_reference_failed", campaignId: scope.campaignId, errorType: error instanceof Error ? error.name : "unknown" });
    return "";
  }
}

async function readReference(client: DatabaseClient, scope: CastScope, input: TurnVisualReferenceInput, limit: number): Promise<string> {
  const row = (await client.query<{ character_profile: unknown; character_snapshot: unknown; leader: string | null; through_turn: number; starting: boolean }>(
    `SELECT starting.character_profile, campaign.character_snapshot, led.leader, led.through_turn,
            (led.leader IS NULL OR EXISTS(SELECT 1 FROM campaign_cast_characters person WHERE person.id=led.leader AND person.campaign_id=campaign.id
              AND person.owner_user_id=campaign.owner_user_id AND person.origin->>'kind'='protagonist')) AS starting
       FROM campaigns campaign
       JOIN campaign_starting_profiles starting ON starting.campaign_id=campaign.id AND starting.owner_user_id=campaign.owner_user_id
       JOIN LATERAL (${"turnId" in input
      ? "SELECT pov_character_id AS leader, turn_number AS through_turn FROM turns WHERE id=$3 AND campaign_id=campaign.id AND owner_user_id=campaign.owner_user_id"
      : "SELECT $3::uuid AS leader, $4::integer AS through_turn"}) led ON true
      WHERE campaign.id=$1 AND campaign.owner_user_id=$2`,
    [scope.campaignId, scope.ownerUserId, ...("turnId" in input ? [input.turnId] : [input.characterId, input.throughTurn])])).rows[0];
  if (!row) return "";
  const startingReference = () => characterVisualReference(row.character_profile, row.character_snapshot, limit);
  // The common case, answered without projecting the cast.
  if (row.starting) return startingReference();
  const now = (await readCastSnapshotWithClient(client, scope)).characters;
  const characterId = now.find((person) => person.id === row.leader)?.mergedIntoCharacterId ?? row.leader;
  const current = now.find((person) => person.id === characterId);
  if (current?.origin.kind === "protagonist") return startingReference();
  // As the character looked in that turn. An appearance first written later is better than none.
  const then = (await readCastSnapshotWithClient(client, scope, row.through_turn)).characters.find((person) => person.id === characterId);
  return (then && castVisualReference(then, limit)) || (current ? castVisualReference(current, limit) : "");
}
