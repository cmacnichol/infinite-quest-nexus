import { playerRpgStatSchema } from "../../contracts/src/generation.js";
import { worldContentSchema } from "../../contracts/src/world-library.js";
import { campaignProfileFromCharacter, characterSnapshot, resolvePlayableCharacters } from "../../domain/src/world-characters.js";
import { startStartingCharacterPortrait } from "./campaign-cast-auto-photo-repository.js";
import { ensureStartingCharacterCastRow, readCastSnapshotWithClient, rebuildCastWithClient } from "./campaign-cast-repository.js";
import { withTransaction, type DatabaseClient, type DatabasePool } from "./pool.js";
import { readStartingProfile, writeStartingCharacterProfile } from "./starting-profile-repository.js";

type CampaignScope = Readonly<{ ownerUserId: string; campaignId: string }>;

type RepairedCharacter = Readonly<{
  characterId: string;
  characterName: string;
  /** The player wrote a profile since the import. It stays as it is. */
  keptEditedProfile: boolean;
  /** The campaign makes portraits automatically, so the repair starts one. */
  startsPortrait: boolean;
  /** Other cast characters with this name. The story can have added one while the campaign had no character. */
  sameNameCastCharacterIds: readonly string[];
  /** Whether turns use the campaign's stats after the repair. `none`: it has no stats that a turn can read. */
  stats: "none" | "off" | "on";
}>;

type SkipReason = "generation_unfinished" | "import_record_missing" | "character_unavailable";

export type StoryTextCharacterRepair = Readonly<{ campaignId: string; title: string }>
  & (Readonly<{ outcome: "skipped"; reason: SkipReason }> | Readonly<{ outcome: "failed"; error: string }>
    | Readonly<{ outcome: "would_turn_stats_on" | "stats_turned_on" }> | Readonly<{ outcome: "would_repair" | "repaired" }> & RepairedCharacter);

/** Rolls the repair back and carries its report out of the transaction. */
class RepairPreview extends Error {
  constructor(readonly result: StoryTextCharacterRepair | null) { super("Story TXT character repair preview."); }
}

/**
 * Operator-only repair for campaigns that an Infinite Worlds story TXT import left without their character, before the import
 * stored it. The import record still names the character. Without `apply`, each repair runs and is rolled back, so the report is
 * exactly what `apply` does. Each campaign has its own transaction, so a failed one does not stop the others. Turns and campaign
 * state do not change.
 *
 * Those imports also stored the character's stats, but not the setting that makes turns use them. `turnStatsOn` stores it, also for
 * a campaign that has its character back. A new import always stores the setting, so a stored one is a choice and stays.
 */
export async function repairStoryTextCharacters(pool: DatabasePool,
  request: Readonly<{ ownerUserId: string; campaignId?: string; apply?: boolean; turnStatsOn?: boolean }>): Promise<StoryTextCharacterRepair[]> {
  const affected = await pool.query<{ id: string; title: string }>(
    `SELECT campaign.id,campaign.title FROM campaigns campaign
       JOIN campaign_state state ON state.campaign_id=campaign.id AND state.owner_user_id=campaign.owner_user_id
      WHERE campaign.owner_user_id=$1 AND ($2::uuid IS NULL OR campaign.id=$2)
        AND state.import_provenance->>'sourceType'='portable_story_text'
        AND (campaign.selected_character_id IS NULL OR ($3::boolean AND NOT campaign.legacy_settings ? 'useRpgStats'))
      ORDER BY campaign.created_at,campaign.id`, [request.ownerUserId, request.campaignId ?? null, request.turnStatsOn === true]);
  const results: StoryTextCharacterRepair[] = [];
  for (const { id, title } of affected.rows) {
    const result = await withTransaction(pool, async (client) => {
      const repaired = await repairCampaign(client, { ownerUserId: request.ownerUserId, campaignId: id }, request.apply === true, request.turnStatsOn === true);
      if (!request.apply) throw new RepairPreview(repaired);
      return repaired;
    }).catch((error: unknown): StoryTextCharacterRepair | null => error instanceof RepairPreview ? error.result
      : { campaignId: id, title, outcome: "failed", error: error instanceof Error ? error.message : String(error) });
    if (result) results.push(result);
  }
  return results;
}

async function repairCampaign(client: DatabaseClient, scope: CampaignScope, apply: boolean, turnStatsOn: boolean): Promise<StoryTextCharacterRepair | null> {
  const ids = [scope.campaignId, scope.ownerUserId];
  const campaign = (await client.query<{ title: string; has_character: boolean; use_stats: unknown; rpg_stats: unknown }>(
    `SELECT campaign.title,campaign.selected_character_id IS NOT NULL AS has_character,campaign.legacy_settings->'useRpgStats' AS use_stats,state.rpg_stats
       FROM campaigns campaign JOIN campaign_state state ON state.campaign_id=campaign.id AND state.owner_user_id=campaign.owner_user_id
      WHERE campaign.id=$1 AND campaign.owner_user_id=$2 FOR UPDATE OF campaign`, ids)).rows[0];
  if (!campaign) return null;
  const hasStats = Array.isArray(campaign.rpg_stats) && campaign.rpg_stats.some((stat) => playerRpgStatSchema.safeParse(stat).success);
  const startStats = turnStatsOn && hasStats && campaign.use_stats === null;
  if (campaign.has_character && !startStats) return null;
  const skip = (reason: SkipReason) => ({ campaignId: scope.campaignId, title: campaign.title, outcome: "skipped" as const, reason });

  // An unfinished generation holds the character and the cast that it was queued with, and reads the stats setting when it runs.
  if ((await client.query(`SELECT 1 FROM generation_jobs WHERE campaign_id=$1 AND owner_user_id=$2
    AND status IN ('queued','replacement_queued','assessing','generating','validating','committing','recoverable') LIMIT 1`, ids)).rowCount) return skip("generation_unfinished");

  if (campaign.has_character) {
    await storeStatsOn(client, ids);
    return { campaignId: scope.campaignId, title: campaign.title, outcome: apply ? "stats_turned_on" : "would_turn_stats_on" };
  }

  // The version of the import, not the campaign's present one: a world update keeps the character that the campaign started with.
  const imported = (await client.query<{ selected_character_id: string | null; content: unknown }>(
    `SELECT operation.selected_character_id,version.content
       FROM campaign_state state
       JOIN portable_import_operations operation ON operation.import_id::text=state.import_provenance->>'importId'
        AND operation.owner_user_id=state.owner_user_id AND operation.import_kind='story_text'
       JOIN world_versions version ON version.id=operation.destination_world_version_id AND version.owner_user_id=operation.owner_user_id
      WHERE state.campaign_id=$1 AND state.owner_user_id=$2
      ORDER BY operation.completed_at,operation.id LIMIT 1`, ids)).rows[0];
  if (!imported) return skip("import_record_missing");
  const character = resolvePlayableCharacters(worldContentSchema.parse(imported.content)).find((item) => item.id === imported.selected_character_id);
  if (!character) return skip("character_unavailable");

  // As in a story TXT import: the snapshot has no photo reference, and the profile is the first one, from the import.
  const { photoAssetId: _photoAssetId, ...snapshot } = characterSnapshot(character);
  await client.query("UPDATE campaigns SET selected_character_id=$3,character_snapshot=$4::jsonb,updated_at=now() WHERE id=$1 AND owner_user_id=$2",
    [...ids, character.id, JSON.stringify(snapshot)]);
  const castId = await ensureStartingCharacterCastRow(client, scope);
  await client.query(`UPDATE campaign_cast_characters SET origin=jsonb_set(origin,'{selectedCharacterId}',to_jsonb($4::text))
    WHERE id=$3 AND campaign_id=$1 AND owner_user_id=$2`, [...ids, castId, character.id]);
  const keptEditedProfile = (await readStartingProfile(client, scope)).stored !== null, profile = campaignProfileFromCharacter(character);
  if (profile && !keptEditedProfile) await writeStartingCharacterProfile(client, scope, profile, "imported");
  else {
    await rebuildCastWithClient(client, scope);
    await client.query("UPDATE model_chains SET active=false,updated_at=now() WHERE campaign_id=$1 AND owner_user_id=$2", ids);
  }
  await startStartingCharacterPortrait(client, scope);
  if (startStats) await storeStatsOn(client, ids);
  await client.query(`INSERT INTO activity_events(owner_user_id,campaign_id,event_type,details)
    VALUES($2,$1,'story_text_character_repaired',$3::jsonb)`, [...ids, JSON.stringify({ characterId: character.id, keptEditedProfile })]);

  const name = character.name.trim().toLocaleLowerCase();
  const cast = (await readCastSnapshotWithClient(client, scope)).characters.filter((person) => person.origin.kind !== "protagonist"
    && !person.removed && !person.mergedIntoCharacterId && [person.name, ...person.aliases].some((item) => item.trim().toLocaleLowerCase() === name));
  // Both times are the start of this transaction.
  const portrait = await client.query(`SELECT 1 FROM campaign_cast_auto_photos photo JOIN image_jobs job ON job.id=photo.image_job_id
    WHERE photo.campaign_id=$1 AND photo.owner_user_id=$2 AND photo.character_id=$3 AND job.created_at>=now()`, [...ids, castId]);
  return { campaignId: scope.campaignId, title: campaign.title, outcome: apply ? "repaired" : "would_repair", characterId: character.id, characterName: character.name,
    keptEditedProfile, startsPortrait: portrait.rowCount !== 0, sameNameCastCharacterIds: cast.map((person) => person.id),
    stats: !hasStats ? "none" : startStats || campaign.use_stats === true ? "on" : "off" };
}

async function storeStatsOn(client: DatabaseClient, ids: readonly string[]): Promise<void> {
  await client.query(`UPDATE campaigns SET legacy_settings=legacy_settings || '{"useRpgStats":true}',updated_at=now() WHERE id=$1 AND owner_user_id=$2`, [...ids]);
  await client.query("INSERT INTO activity_events(owner_user_id,campaign_id,event_type) VALUES($2,$1,'story_text_stats_turned_on')", [...ids]);
}
