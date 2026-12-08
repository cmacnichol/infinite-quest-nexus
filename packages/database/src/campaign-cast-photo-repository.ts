import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { CampaignCastError } from "../../application/src/campaign-cast/index.js";
import { castPhotoSourceSchema, parsePortableCastPhotos, type CastCharacterPhoto, type CastPhotoSource, type PortableCastPhotos } from "../../contracts/src/campaign-cast-photos.js";
import type { DatabaseClient } from "./pool.js";

type PhotoRow = { characterId: string; assetId: string; source: string; setAt: string; supersededAt: string | null };

// Text keeps PostgreSQL's microseconds, which a Date cannot.
const micro = (column: string) => `to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const photoColumns = `p.character_id AS "characterId",p.asset_id AS "assetId",p.source,${micro("p.set_at")} AS "setAt",${micro("p.superseded_at")} AS "supersededAt"`;

/** A current link keeps the original four-field shape; a historical link adds `supersededAt`. */
function toPhoto(row: PhotoRow): CastCharacterPhoto {
  return { characterId: row.characterId, assetId: row.assetId, source: castPhotoSourceSchema.parse(row.source), setAt: row.setAt,
    ...(row.supersededAt ? { supersededAt: row.supersededAt } : {}) };
}

/** The current photo link of every character in the campaign. Callers decide which characters are visible; absent characters are ignored there. */
export async function readCastPhotos(client: DatabaseClient, scope: CastScope): Promise<CastCharacterPhoto[]> {
  const rows = (await client.query<PhotoRow>(`SELECT ${photoColumns} FROM campaign_cast_character_photos p
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.superseded_at IS NULL ORDER BY p.character_id`, [scope.campaignId, scope.ownerUserId])).rows;
  return rows.map(toPhoto);
}

/** Every link, current and superseded, ordered by character then set time; optionally for one character. */
export async function readCastPhotoHistory(client: DatabaseClient, scope: CastScope, characterId?: string): Promise<CastCharacterPhoto[]> {
  const rows = (await client.query<PhotoRow>(`SELECT ${photoColumns} FROM campaign_cast_character_photos p
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND ($3::uuid IS NULL OR p.character_id=$3)
    ORDER BY p.character_id, p.set_at`, [scope.campaignId, scope.ownerUserId, characterId ?? null])).rows;
  return rows.map(toPhoto);
}

async function insertPhoto(client: DatabaseClient, destination: CastScope, characterId: string, photo: CastCharacterPhoto, assetId: string,
  requireOwnedAsset: boolean): Promise<void> {
  const values = [destination.ownerUserId, destination.campaignId, characterId, assetId, photo.source, photo.setAt, photo.supersededAt ?? null];
  await client.query(requireOwnedAsset
    ? `INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at,superseded_at)
      SELECT $1,$2,$3,a.id,$5,$6,$7 FROM assets a WHERE a.id=$4 AND a.owner_user_id=$1`
    : `INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at,superseded_at)
      VALUES($1,$2,$3,$4,$5,$6,$7)`, values);
}

async function readCurrentPhoto(client: DatabaseClient, scope: CastScope, characterId: string): Promise<CastCharacterPhoto | undefined> {
  return (await readCastPhotoHistory(client, scope, characterId)).find(photo => !photo.supersededAt);
}

export async function readCurrentPhotoAssetId(client: DatabaseClient, scope: CastScope, characterId: string): Promise<string | null> {
  return (await readCurrentPhoto(client, scope, characterId))?.assetId ?? null;
}

/**
 * Ends the current link and adds the new one. The caller holds the campaign lock and has checked the character and the asset.
 * A link starts at least a microsecond after the one before, because the archive contract refuses equal times.
 */
export async function setCastPhoto(client: DatabaseClient, scope: CastScope,
  input: { characterId: string; assetId: string; source: CastPhotoSource; expectedAssetId: string | null }): Promise<CastCharacterPhoto> {
  const current = await readCurrentPhoto(client, scope, input.characterId);
  if (current?.assetId === input.assetId) return current;
  if ((current?.assetId ?? null) !== input.expectedAssetId) throw new CampaignCastError("cast_photo_conflict");
  const keys = [scope.campaignId, scope.ownerUserId, input.characterId];
  const setAt = (await client.query<{ at: string }>(`SELECT ${micro("GREATEST(clock_timestamp(),max(p.set_at)+interval '1 microsecond',max(p.superseded_at))")} AS at
    FROM campaign_cast_character_photos p WHERE p.campaign_id=$1 AND p.owner_user_id=$2 AND p.character_id=$3`, keys)).rows[0]!.at;
  await client.query(`UPDATE campaign_cast_character_photos SET superseded_at=$4
    WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND superseded_at IS NULL`, [...keys, setAt]);
  const photo = { characterId: input.characterId, assetId: input.assetId, source: input.source, setAt };
  await insertPhoto(client, scope, input.characterId, photo, input.assetId, false);
  return photo;
}

/** Gives a character its world version's photo, unless it ever had one here. A later world version changes nothing. */
export async function linkWorldCharacterPhoto(client: DatabaseClient, scope: CastScope, input: { characterId: string; worldVersionId: string; entityId: string }): Promise<void> {
  const photo = (await client.query<{ id: string }>(`SELECT a.id FROM world_versions v CROSS JOIN LATERAL jsonb_array_elements(v.content->'playableCharacters') person
    JOIN assets a ON a.id::text=person->>'photoAssetId' AND a.owner_user_id=v.owner_user_id
    WHERE v.id=$1 AND v.owner_user_id=$2 AND person->>'id'=$3 AND v.content->'assets' @> jsonb_build_array(jsonb_build_object('assetId',a.id::text,'role','world_version_asset')) LIMIT 1`,
  [input.worldVersionId, scope.ownerUserId, input.entityId])).rows[0];
  if (photo && !(await readCastPhotoHistory(client, scope, input.characterId)).length) await setCastPhoto(client, scope, { characterId: input.characterId, assetId: photo.id, source: "library", expectedAssetId: null });
}

/** Ends the current link. The history stays, so the player can choose the picture again. */
export async function clearCastPhoto(client: DatabaseClient, scope: CastScope, input: { characterId: string; expectedAssetId: string | null }): Promise<void> {
  const current = await readCurrentPhoto(client, scope, input.characterId);
  if (!current) return;
  if (current.assetId !== input.expectedAssetId) throw new CampaignCastError("cast_photo_conflict");
  await client.query(`UPDATE campaign_cast_character_photos SET superseded_at=GREATEST(clock_timestamp(),set_at)
    WHERE campaign_id=$1 AND owner_user_id=$2 AND character_id=$3 AND superseded_at IS NULL`, [scope.campaignId, scope.ownerUserId, input.characterId]);
}

/** Copy every link, with history, for characters that were copied; links for other characters, or to assets the destination owner lacks, stay behind. */
export async function copyCastPhotos(client: DatabaseClient, source: CastScope, destination: CastScope,
  characterIds: ReadonlyMap<string, string>): Promise<void> {
  if (!characterIds.size) return;
  for (const photo of await readCastPhotoHistory(client, source)) {
    const mapped = characterIds.get(photo.characterId);
    if (mapped) await insertPhoto(client, destination, mapped, photo, photo.assetId, true);
  }
}

/** The portable block (current and historical links), or undefined when no character still in the cast has a link. */
export async function exportCastPhotos(client: DatabaseClient, scope: CastScope): Promise<PortableCastPhotos | undefined> {
  const rows = (await client.query<PhotoRow>(`SELECT ${photoColumns} FROM campaign_cast_character_photos p
    JOIN campaign_cast_characters c ON c.id=p.character_id AND c.campaign_id=p.campaign_id AND c.owner_user_id=p.owner_user_id
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 ORDER BY p.character_id, p.set_at`, [scope.campaignId, scope.ownerUserId])).rows;
  if (!rows.length) return undefined;
  return parsePortableCastPhotos({ formatVersion: 1, photos: rows.map(toPhoto) });
}

/** Restore archived links, with history, through the id maps built by the cast and asset imports. An unmapped reference rejects the archive. */
export async function importCastPhotos(client: DatabaseClient, scope: CastScope, raw: unknown,
  maps: { characters: ReadonlyMap<string, string>; assets: ReadonlyMap<string, string> }): Promise<void> {
  if (raw === undefined || raw === null) return;
  const payload = parsePortableCastPhotos(raw);
  const assets = new Map([...maps.assets].map(([id, mapped]) => [id.toLowerCase(), mapped] as const));
  for (const photo of payload.photos) {
    const character = maps.characters.get(photo.characterId), asset = assets.get(photo.assetId.toLowerCase());
    if (!character || !asset) throw new Error("cast_photos_reference_invalid");
    await insertPhoto(client, scope, character, photo, asset, false);
  }
}
