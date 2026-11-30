import type { CastScope } from "../../contracts/src/campaign-cast.js";
import { castPhotoSourceSchema, parsePortableCastPhotos, type CastCharacterPhoto, type PortableCastPhotos } from "../../contracts/src/campaign-cast-photos.js";
import type { DatabaseClient } from "./pool.js";

type PhotoRow = { characterId: string; assetId: string; source: string; setAt: string };

const photoColumns = `p.character_id AS "characterId",p.asset_id AS "assetId",p.source,to_char(p.set_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "setAt"`;

function toPhoto(row: PhotoRow): CastCharacterPhoto {
  return { characterId: row.characterId, assetId: row.assetId, source: castPhotoSourceSchema.parse(row.source),
    // Text keeps PostgreSQL's microseconds, which a Date cannot.
    setAt: row.setAt };
}

/** Every stored photo link for the campaign. Callers decide which characters are visible; absent characters are ignored there. */
export async function readCastPhotos(client: DatabaseClient, scope: CastScope): Promise<CastCharacterPhoto[]> {
  const rows = (await client.query<PhotoRow>(`SELECT ${photoColumns} FROM campaign_cast_character_photos p
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 ORDER BY p.character_id`, [scope.campaignId, scope.ownerUserId])).rows;
  return rows.map(toPhoto);
}

/** Copy links for characters that were copied; links for other characters, or to assets the destination owner lacks, stay behind. */
export async function copyCastPhotos(client: DatabaseClient, source: CastScope, destination: CastScope,
  characterIds: ReadonlyMap<string, string>): Promise<void> {
  if (!characterIds.size) return;
  const photos = await readCastPhotos(client, source);
  for (const photo of photos) {
    const mapped = characterIds.get(photo.characterId);
    if (!mapped) continue;
    await client.query(`INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at)
      SELECT $1,$2,$3,a.id,$5,$6 FROM assets a WHERE a.id=$4 AND a.owner_user_id=$1`,
    [destination.ownerUserId, destination.campaignId, mapped, photo.assetId, photo.source, photo.setAt]);
  }
}

/** The portable block, or undefined when the campaign has no photo for a character that is still in its cast. */
export async function exportCastPhotos(client: DatabaseClient, scope: CastScope): Promise<PortableCastPhotos | undefined> {
  const rows = (await client.query<PhotoRow>(`SELECT ${photoColumns} FROM campaign_cast_character_photos p
    JOIN campaign_cast_characters c ON c.id=p.character_id AND c.campaign_id=p.campaign_id AND c.owner_user_id=p.owner_user_id
    WHERE p.campaign_id=$1 AND p.owner_user_id=$2 ORDER BY p.character_id`, [scope.campaignId, scope.ownerUserId])).rows;
  if (!rows.length) return undefined;
  return parsePortableCastPhotos({ formatVersion: 1, photos: rows.map(toPhoto) });
}

/** Restore archived links through the id maps built by the cast and asset imports. An unmapped reference rejects the archive. */
export async function importCastPhotos(client: DatabaseClient, scope: CastScope, raw: unknown,
  maps: { characters: ReadonlyMap<string, string>; assets: ReadonlyMap<string, string> }): Promise<void> {
  if (raw === undefined || raw === null) return;
  const payload = parsePortableCastPhotos(raw);
  const assets = new Map([...maps.assets].map(([id, mapped]) => [id.toLowerCase(), mapped] as const));
  for (const photo of payload.photos) {
    const character = maps.characters.get(photo.characterId), asset = assets.get(photo.assetId.toLowerCase());
    if (!character || !asset) throw new Error("cast_photos_reference_invalid");
    await client.query(`INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at)
      VALUES($1,$2,$3,$4,$5,$6)`, [scope.ownerUserId, scope.campaignId, character, asset, photo.source, photo.setAt]);
  }
}
