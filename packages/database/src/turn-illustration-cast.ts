import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { illustrationCastPerson, illustrationStartingPerson, type IllustrationCastPerson } from "../../domain/src/illustration-cast.js";
import { logger } from "../../logger/src/index.js";
import { readCastSnapshotWithClient } from "./campaign-cast-repository.js";
import type { DatabaseClient } from "./pool.js";

/** An accepted turn, or the generation that is still writing one. */
export type IllustrationCastPosition = { turnId: string } | { generationJobId: string };
export type IllustrationCastSource = Readonly<{ people: readonly IllustrationCastPerson[]; previousNarration: string }>;

/**
 * Everyone an illustration of a turn could show, as they look at that point. Null when the read fails, because an
 * illustration must not stop the story; the passage then uses the leader's reference as before. Needs a transaction.
 */
export async function readIllustrationCastSource(client: DatabaseClient, scope: CastScope, position: IllustrationCastPosition): Promise<IllustrationCastSource | null> {
  await client.query("SAVEPOINT turn_illustration_cast");
  try {
    const source = await readSource(client, scope, position);
    await client.query("RELEASE SAVEPOINT turn_illustration_cast");
    return source;
  } catch (error) {
    await client.query("ROLLBACK TO SAVEPOINT turn_illustration_cast");
    await client.query("RELEASE SAVEPOINT turn_illustration_cast");
    logger.warn({ event: "turn_illustration_cast_failed", campaignId: scope.campaignId, errorType: error instanceof Error ? error.name : "unknown" });
    return null;
  }
}

async function readSource(client: DatabaseClient, scope: CastScope, position: IllustrationCastPosition): Promise<IllustrationCastSource | null> {
  const row = (await client.query<{ character_profile: unknown; character_snapshot: unknown; leader: string | null; through_turn: number; previous_narration: string }>(
    `SELECT starting.character_profile, campaign.character_snapshot, led.leader, led.through_turn, COALESCE(previous.narration, '') AS previous_narration
       FROM campaigns campaign
       JOIN campaign_starting_profiles starting ON starting.campaign_id=campaign.id AND starting.owner_user_id=campaign.owner_user_id
       JOIN LATERAL (${"turnId" in position
      ? "SELECT pov_character_id AS leader, turn_number AS through_turn, turn_number FROM turns WHERE id=$3 AND campaign_id=campaign.id AND owner_user_id=campaign.owner_user_id"
      : `SELECT (context_options #>> '{pointOfView,characterId}')::uuid AS leader, expected_turn_number - 1 AS through_turn, expected_turn_number AS turn_number
           FROM generation_jobs WHERE id=$3 AND campaign_id=campaign.id AND owner_user_id=campaign.owner_user_id`}) led ON true
       LEFT JOIN LATERAL (SELECT narration FROM turns WHERE campaign_id=campaign.id AND owner_user_id=campaign.owner_user_id AND turn_number < led.turn_number
                           ORDER BY turn_number DESC LIMIT 1) previous ON true
      WHERE campaign.id=$1 AND campaign.owner_user_id=$2`,
    [scope.campaignId, scope.ownerUserId, "turnId" in position ? position.turnId : position.generationJobId])).rows[0];
  if (!row) return null;
  const now = await readCastSnapshotWithClient(client, scope);
  const then = now.boundary.turnNumber === row.through_turn ? now : await readCastSnapshotWithClient(client, scope, row.through_turn);
  const earlier = new Map(then.characters.map((person) => [person.id, person]));
  const starting = now.characters.find((person) => person.origin.kind === "protagonist") ?? null;
  const leaderId = row.leader ? now.characters.find((person) => person.id === row.leader)?.mergedIntoCharacterId ?? row.leader : starting?.id ?? null;
  const startingLeads = leaderId === (starting?.id ?? null);
  return {
    previousNarration: row.previous_narration,
    people: [
      illustrationStartingPerson(row.character_profile, row.character_snapshot, starting, starting && (earlier.get(starting.id) ?? null), startingLeads),
      ...now.characters.filter((person) => person.origin.kind !== "protagonist" && !person.mergedIntoCharacterId && (person.id === leaderId || !person.removed && !person.ignored))
        .map((person) => illustrationCastPerson(person, earlier.get(person.id) ?? null, person.id === leaderId))
    ]
  };
}
