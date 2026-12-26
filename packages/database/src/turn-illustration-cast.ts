import type { CastCharacter, CastScope } from "../../contracts/src/campaign-cast.js";
import { illustrationCastPerson, illustrationStartingPerson, type IllustrationCastPerson, type IllustrationClothes } from "../../domain/src/illustration-cast.js";
import { logger } from "../../logger/src/index.js";
import { castFactPolicySql } from "./campaign-cast-job-repository.js";
import { readCastClothingRecordsWithClient, readCastSnapshotWithClient } from "./campaign-cast-repository.js";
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
  const row = (await client.query<{ character_profile: unknown; character_snapshot: unknown; leader: string | null; through_turn: number; turn_number: number; previous_narration: string }>(
    `SELECT starting.character_profile, campaign.character_snapshot, led.leader, led.through_turn, led.turn_number, COALESCE(previous.narration, '') AS previous_narration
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
  const clothes = await readClothesBefore(client, scope, row.turn_number);
  const clothesOf = (person: CastCharacter | null): IllustrationClothes | null => person && (clothes.get(person.id) ?? null);
  return {
    previousNarration: row.previous_narration,
    people: [
      illustrationStartingPerson(row.character_profile, row.character_snapshot, starting, starting && (earlier.get(starting.id) ?? null), startingLeads, clothesOf(starting)),
      ...now.characters.filter((person) => person.origin.kind !== "protagonist" && !person.mergedIntoCharacterId && (person.id === leaderId || !person.removed && !person.ignored))
        .map((person) => illustrationCastPerson(person, earlier.get(person.id) ?? null, person.id === leaderId, clothesOf(person)))
    ]
  };
}

/**
 * What everyone wore when a turn began. A record is current only when tracking has read every turn since, under the rules that
 * follow an outfit, and none of them left this person's clothes unclear. The text of the turn itself says what changes in it.
 */
async function readClothesBefore(client: DatabaseClient, scope: CastScope, turnNumber: number): Promise<Map<string, IllustrationClothes>> {
  const recordsAt = await readCastClothingRecordsWithClient(client, scope), records = recordsAt(turnNumber - 1);
  // What the player wrote while this turn was the latest is a correction of it. What tracking read in it is how it ended.
  const during = [...recordsAt(turnNumber)].filter(([, record]) => record.turnNumber === turnNumber);
  const own = new Map(during.flatMap(([id, { text, edited }]): [string, IllustrationClothes][] =>
    edited ? [[id, { text, current: true }]] : records.has(id) ? [] : [[id, { text, current: false, late: true }]]));
  if (!records.size) return own;
  const turns = (await client.query<{ turn_number: number; read: boolean; unclear: string[] }>(
    `SELECT n.turn_number, j.id IS NOT NULL AS read, ARRAY(SELECT jsonb_array_elements_text(r.validation_summary->'unclearOutfits')
         FROM campaign_cast_discovery_receipts r WHERE r.job_id=j.id AND jsonb_typeof(r.validation_summary->'unclearOutfits')='array') AS unclear
       FROM effective_turn_narrations n
       LEFT JOIN campaign_cast_state s ON s.campaign_id=n.campaign_id AND s.owner_user_id=n.owner_user_id
       LEFT JOIN campaign_cast_discovery_jobs j ON j.campaign_id=n.campaign_id AND j.owner_user_id=n.owner_user_id AND j.turn_id=n.turn_id
         AND j.narration_revision=n.correction_revision AND j.timeline_revision=s.timeline_revision AND j.status='complete'
         AND j.source_hash=encode(digest(n.effective_narration,'sha256'),'hex') AND ${castFactPolicySql("j")}='outfit_v3'
      WHERE n.campaign_id=$1 AND n.owner_user_id=$2 AND n.turn_number>=$3 AND n.turn_number<$4`,
    [scope.campaignId, scope.ownerUserId, Math.min(...[...records.values()].map((record) => record.turnNumber)), turnNumber])).rows;
  return new Map([...[...records].map(([characterId, record]): [string, IllustrationClothes] => [characterId, { text: record.text,
    current: turns.every((turn) => turn.turn_number > record.turnNumber ? turn.read && !turn.unclear.includes(characterId)
      : turn.turn_number < record.turnNumber || record.edited || !turn.unclear.includes(characterId)) }]), ...own]);
}
