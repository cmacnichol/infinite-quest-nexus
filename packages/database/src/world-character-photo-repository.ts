import { CampaignCastError } from "../../application/src/campaign-cast/index.js";
import type { CastPhotoHistory } from "../../contracts/src/campaign-cast-photos.js";
import { worldContentSchema, type PlayableCharacter, type WorldContent } from "../../contracts/src/world-library.js";
import { withWorldCharacterPhotos, worldCharacterPhoto } from "../../domain/src/world-character-photos.js";
import type { DatabaseClient } from "./pool.js";

export type WorldPhotoScope = Readonly<{ ownerUserId: string; worldId: string }>;
export type WorldPhotoDraft = Readonly<{ revision: number; content: WorldContent; character: PlayableCharacter; photoAssetId: string | null }>;

/** The library rules for a world: the owner's own library, or a picture made for or used in this world. */
export async function readableWorldPhotos(client: DatabaseClient, scope: WorldPhotoScope, assetIds: readonly string[]): Promise<ReadonlySet<string>> {
  if (!assetIds.length) return new Set();
  const found = await client.query<{ id: string }>(`SELECT a.id FROM assets a JOIN asset_library_entries entry ON entry.asset_id=a.id AND entry.owner_user_id=a.owner_user_id
    WHERE a.id=ANY($1::uuid[]) AND a.owner_user_id=$2 AND a.mime_type LIKE 'image/%' AND (entry.reuse_scope IN ('owner_library','shared')
      OR EXISTS (SELECT 1 FROM asset_generation_contexts g WHERE g.asset_id=a.id AND g.owner_user_id=a.owner_user_id AND g.world_id=$3)
      OR EXISTS (SELECT 1 FROM worlds w WHERE w.id=$3 AND w.owner_user_id=a.owner_user_id AND w.cover_asset_id=a.id)
      OR EXISTS (SELECT 1 FROM world_versions v WHERE v.world_id=$3 AND v.owner_user_id=a.owner_user_id
        AND v.content->'assets' @> jsonb_build_array(jsonb_build_object('assetId',a.id::text,'role','world_version_asset')))
      OR EXISTS (SELECT 1 FROM world_character_photo_history h WHERE h.world_id=$3 AND h.owner_user_id=a.owner_user_id AND h.asset_id=a.id))
    FOR SHARE OF a`, [assetIds, scope.ownerUserId, scope.worldId]);
  return new Set(found.rows.map(row => row.id));
}

/** Reads and locks the stored draft. An editor that has not saved a new character cannot give it a photo yet. */
export async function lockWorldPhotoDraft(client: DatabaseClient, scope: WorldPhotoScope, characterId: string, expectedRevision?: number): Promise<WorldPhotoDraft> {
  const row = (await client.query<{ status: string; revision: number; content: unknown }>(`SELECT w.status,d.revision,d.content FROM worlds w
    JOIN world_drafts d ON d.world_id=w.id AND d.owner_user_id=w.owner_user_id WHERE w.id=$1 AND w.owner_user_id=$2 FOR UPDATE OF w,d`, [scope.worldId, scope.ownerUserId])).rows[0];
  if (!row || row.status === "archived") throw new CampaignCastError("cast_world_character_unavailable");
  if (expectedRevision !== undefined && row.revision !== expectedRevision) throw new CampaignCastError("cast_photo_draft_conflict");
  const content = worldContentSchema.parse(row.content), character = content.playableCharacters.find(entry => entry.id === characterId);
  if (!character) throw new CampaignCastError("cast_photo_character_unsaved");
  return { revision: row.revision, content, character, photoAssetId: worldCharacterPhoto(content, character) };
}

/** Remembers each photo that a draft write replaces or removes. Runs in the transaction of that write. */
export async function keepReplacedWorldPhotos(client: DatabaseClient, scope: WorldPhotoScope, before: WorldContent, after: WorldContent): Promise<void> {
  const next = new Map(after.playableCharacters.map(entry => [entry.id, worldCharacterPhoto(after, entry)]));
  const replaced = before.playableCharacters.flatMap(entry => { const photo = worldCharacterPhoto(before, entry); return photo && photo !== next.get(entry.id) ? [{ key: entry.id, photo }] : []; });
  // A draft can name a picture that this server does not have.
  if (replaced.length) await client.query(`INSERT INTO world_character_photo_history(owner_user_id,world_id,character_key,asset_id)
    SELECT $1,$2,gone.key,a.id FROM unnest($3::text[],$4::text[]) AS gone(key,photo) JOIN assets a ON a.id::text=gone.photo AND a.owner_user_id=$1
    ON CONFLICT (world_id,character_key,asset_id) DO UPDATE SET replaced_at=clock_timestamp()`, [scope.ownerUserId, scope.worldId, replaced.map(item => item.key), replaced.map(item => item.photo)]);
}

/** Changes the photo in the draft. A published version never changes. */
export async function setWorldCharacterPhoto(client: DatabaseClient, scope: WorldPhotoScope, input: { characterId: string; assetId: string | null; expectedRevision: number }): Promise<{ photoAssetId: string | null; draftRevision: number }> {
  const draft = await lockWorldPhotoDraft(client, scope, input.characterId, input.expectedRevision);
  if (draft.photoAssetId === input.assetId) return { photoAssetId: input.assetId, draftRevision: draft.revision };
  if (input.assetId && !(await readableWorldPhotos(client, scope, [input.assetId])).has(input.assetId)) throw new CampaignCastError("cast_photo_not_found");
  const photos = new Map(draft.content.playableCharacters.map(entry => [entry.id, entry.id === input.characterId ? input.assetId : worldCharacterPhoto(draft.content, entry)]));
  const content = withWorldCharacterPhotos(draft.content, photos);
  await keepReplacedWorldPhotos(client, scope, draft.content, content);
  const updated = (await client.query<{ revision: number }>("UPDATE world_drafts SET content=$3,revision=revision+1,updated_at=now() WHERE world_id=$1 AND owner_user_id=$2 RETURNING revision",
    [scope.worldId, scope.ownerUserId, JSON.stringify(content)])).rows[0]!;
  await client.query("UPDATE worlds SET updated_at=now() WHERE id=$1 AND owner_user_id=$2", [scope.worldId, scope.ownerUserId]);
  return { photoAssetId: input.assetId, draftRevision: updated.revision };
}

/** The draft's photo, the ones it replaced, the photos in published versions, and finished portraits. Each picture once. */
export async function readWorldCharacterPhotoHistory(client: DatabaseClient, scope: WorldPhotoScope, characterId: string, current: string | null): Promise<CastPhotoHistory["photos"]> {
  const rows = (await client.query<{ id: string; origin: string; at: string }>(`SELECT a.id,entry.origin,to_char(a.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS at
    FROM assets a JOIN asset_library_entries entry ON entry.asset_id=a.id AND entry.owner_user_id=a.owner_user_id WHERE a.owner_user_id=$1 AND (a.id=$4
      OR a.id IN (SELECT asset_id FROM world_character_photo_history WHERE world_id=$2 AND owner_user_id=$1 AND character_key=$3)
      OR a.id IN (SELECT asset_id FROM image_jobs WHERE world_id=$2 AND owner_user_id=$1 AND character_key=$3 AND status='completed' AND asset_id IS NOT NULL)
      OR a.id::text IN (SELECT person->>'photoAssetId' FROM world_versions v CROSS JOIN LATERAL jsonb_array_elements(v.content->'playableCharacters') person
        WHERE v.world_id=$2 AND v.owner_user_id=$1 AND person->>'id'=$3))
    ORDER BY (a.id=$4) DESC NULLS LAST,a.created_at DESC,a.id LIMIT 50`, [scope.ownerUserId, scope.worldId, characterId, current])).rows;
  return rows.map(row => ({ assetId: row.id, source: row.origin === "uploaded" || row.origin === "generated" ? row.origin : "library", setAt: row.at, current: row.id === current }));
}
