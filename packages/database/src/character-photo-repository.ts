import { CampaignCastError } from "../../application/src/campaign-cast/index.js";
import { castScopeSchema, type CastCharacter, type CastScope } from "../../contracts/src/campaign-cast.js";
import type { CastCharacterPhoto, CastPhotoHistory, CastPhotoSource } from "../../contracts/src/campaign-cast-photos.js";
import { readCastSnapshotWithClient } from "./campaign-cast-repository.js";
import { clearCastPhoto, readCastPhotoHistory, readCurrentPhotoAssetId, setCastPhoto } from "./campaign-cast-photo-repository.js";
import type { DatabaseClient } from "./pool.js";

/** Locks the campaign, so photo writes run one after the other. They never raise the cast revision. */
export async function lockPhotoCampaign(client: DatabaseClient, scope: CastScope): Promise<void> {
  castScopeSchema.parse(scope);
  if (!(await client.query("SELECT 1 FROM campaigns WHERE id=$1 AND owner_user_id=$2 FOR UPDATE", [scope.campaignId, scope.ownerUserId])).rows.length) throw new CampaignCastError("cast_not_found");
}

export async function readPhotoCharacter(client: DatabaseClient, scope: CastScope, characterId: string): Promise<CastCharacter> {
  const person = (await readCastSnapshotWithClient(client, scope)).characters.find(item => item.id === characterId);
  if (!person) throw new CampaignCastError("cast_not_found");
  return person;
}

/** A removed or merged character keeps its links, for restore and Undo merge, but takes no new one. */
export async function readPhotoTarget(client: DatabaseClient, scope: CastScope, characterId: string): Promise<CastCharacter> {
  const person = await readPhotoCharacter(client, scope, characterId);
  if (person.removed) throw new CampaignCastError("cast_character_removed");
  if (person.mergedIntoCharacterId) throw new CampaignCastError("cast_character_merged");
  return person;
}

/** Refuses an upload that could not be linked, before anything is stored. Without `expectedAssetId` it checks only the character. */
export async function checkPhotoUpload(client: DatabaseClient, scope: CastScope, input: { characterId: string; expectedAssetId?: string | null }): Promise<CastCharacter> {
  await lockPhotoCampaign(client, scope);
  const person = await readPhotoTarget(client, scope, input.characterId);
  if (input.expectedAssetId !== undefined && input.expectedAssetId !== await readCurrentPhotoAssetId(client, scope, input.characterId)) throw new CampaignCastError("cast_photo_conflict");
  return person;
}

/** The library rules: the owner's own library, this campaign, or this campaign's world. Nothing is shared between owners today. */
async function assertReachableImage(client: DatabaseClient, scope: CastScope, assetId: string): Promise<void> {
  const found = await client.query(`SELECT 1 FROM assets a
    JOIN asset_library_entries entry ON entry.asset_id=a.id AND entry.owner_user_id=a.owner_user_id
    JOIN campaigns c ON c.id=$3 AND c.owner_user_id=a.owner_user_id
    JOIN world_versions version ON version.id=c.world_version_id AND version.owner_user_id=a.owner_user_id
    WHERE a.id=$1 AND a.owner_user_id=$2 AND a.mime_type LIKE 'image/%' AND (
      entry.reuse_scope IN ('owner_library','shared') OR a.campaign_id=c.id
      OR EXISTS (SELECT 1 FROM campaign_cast_character_photos p WHERE p.asset_id=a.id AND p.owner_user_id=a.owner_user_id AND p.campaign_id=c.id)
      OR EXISTS (SELECT 1 FROM asset_references r WHERE r.asset_id=a.id AND r.owner_user_id=a.owner_user_id AND r.campaign_id=c.id)
      OR EXISTS (SELECT 1 FROM asset_generation_contexts g WHERE g.asset_id=a.id AND g.owner_user_id=a.owner_user_id AND (g.campaign_id=c.id OR g.world_id=version.world_id))
      OR EXISTS (SELECT 1 FROM worlds w WHERE w.id=version.world_id AND w.owner_user_id=a.owner_user_id AND w.cover_asset_id=a.id))
    FOR SHARE OF a`, [assetId, scope.ownerUserId, scope.campaignId]);
  if (!found.rows.length) throw new CampaignCastError("cast_photo_not_found");
}

async function isPortraitOf(client: DatabaseClient, scope: CastScope, input: { characterId: string; assetId: string }): Promise<boolean> {
  return (await client.query("SELECT 1 FROM image_jobs WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND asset_id=$4 LIMIT 1", [scope.campaignId, scope.ownerUserId, input.characterId, input.assetId])).rows.length > 0;
}

/** Links a picture the player chose. A picture the character had before keeps its source. */
export async function chooseCharacterPhoto(client: DatabaseClient, scope: CastScope,
  input: { characterId: string; assetId: string; expectedAssetId: string | null; source?: CastPhotoSource }): Promise<CastCharacterPhoto> {
  await lockPhotoCampaign(client, scope);
  await readPhotoTarget(client, scope, input.characterId);
  await assertReachableImage(client, scope, input.assetId);
  const earlier = input.source ? undefined : (await readCastPhotoHistory(client, scope, input.characterId)).findLast(photo => photo.assetId === input.assetId);
  return setCastPhoto(client, scope, { characterId: input.characterId, assetId: input.assetId, source: input.source ?? earlier?.source ?? (await isPortraitOf(client, scope, input) ? "generated" : "library"), expectedAssetId: input.expectedAssetId });
}

export async function removeCharacterPhoto(client: DatabaseClient, scope: CastScope, input: { characterId: string; expectedAssetId: string | null }): Promise<void> {
  await lockPhotoCampaign(client, scope);
  await readPhotoTarget(client, scope, input.characterId);
  await clearCastPhoto(client, scope, input);
}

/**
 * Links a finished portrait, unless the player chose another photo or the character went away in the meantime.
 * Then the picture stays in the list of earlier photos. The caller's transaction holds the campaign row.
 */
export async function linkGeneratedPortrait(client: DatabaseClient, scope: CastScope, input: { characterId: string; assetId: string; expectedAssetId: string | null }): Promise<boolean> {
  const person = (await readCastSnapshotWithClient(client, scope)).characters.find(item => item.id === input.characterId);
  if (!person || person.removed || person.mergedIntoCharacterId || await readCurrentPhotoAssetId(client, scope, input.characterId) !== input.expectedAssetId) return false;
  await setCastPhoto(client, scope, { ...input, source: "generated" });
  return true;
}

/** Each picture once, the most recent first. A finished portrait that was not linked is in the list too. */
export async function readCharacterPhotoHistory(client: DatabaseClient, scope: CastScope, characterId: string): Promise<CastPhotoHistory["photos"]> {
  await readPhotoCharacter(client, scope, characterId);
  const seen = new Set<string>(), photos: CastPhotoHistory["photos"] = [];
  for (const photo of (await readCastPhotoHistory(client, scope, characterId)).reverse()) {
    if (seen.has(photo.assetId)) continue;
    seen.add(photo.assetId);
    photos.push({ assetId: photo.assetId, source: photo.source, setAt: photo.setAt, current: !photo.supersededAt });
  }
  const unused = await client.query<{ asset_id: string; at: string }>(`SELECT asset_id,to_char(completed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at FROM image_jobs
    WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND status='completed' AND asset_id IS NOT NULL ORDER BY completed_at DESC LIMIT 50`, [scope.campaignId, scope.ownerUserId, characterId]);
  for (const { asset_id: assetId, at } of unused.rows) if (!seen.has(assetId)) { seen.add(assetId); photos.push({ assetId, source: "generated", setAt: at, current: false }); }
  return photos.sort((a, b) => Number(b.current) - Number(a.current) || b.setAt.localeCompare(a.setAt));
}
