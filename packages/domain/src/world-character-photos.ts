import type { WorldContent } from "../../contracts/src/world-library.js";

const binds = (entry: unknown, assetId?: string) => typeof entry === "object" && entry !== null && "role" in entry && entry.role === "world_version_asset"
  && "assetId" in entry && typeof entry.assetId === "string" && (assetId === undefined || entry.assetId === assetId);

/** A character's photo. Only a picture that the same content lists as its own counts. */
export function worldCharacterPhoto(content: Pick<WorldContent, "assets">, character: { photoAssetId?: string | null | undefined } | undefined): string | null {
  const photo = character?.photoAssetId;
  return photo && content.assets.some((entry) => binds(entry, photo)) ? photo : null;
}

/** Sets the photo of each character in `photos`, and lists every picture in use once. Pictures that were photos before and are not any more leave the list. */
export function withWorldCharacterPhotos(content: WorldContent, photos: ReadonlyMap<string, string | null>, before: Pick<WorldContent, "playableCharacters"> = content): WorldContent {
  const playableCharacters = content.playableCharacters.map(({ photoAssetId: _photo, ...character }) => {
    const photo = photos.get(character.id);
    return photo ? { ...character, photoAssetId: photo } : character;
  });
  const used = [...new Set(playableCharacters.flatMap((character) => "photoAssetId" in character && character.photoAssetId ? [character.photoAssetId as string] : []))];
  const touched = new Set([...used, ...before.playableCharacters.flatMap((character) => character.photoAssetId ? [character.photoAssetId] : [])]);
  // An archive allows a picture only once for each version, so this entry replaces any other one for the same picture.
  const others = content.assets.filter((entry) => {
    const assetId = typeof entry === "object" && entry !== null && "assetId" in entry ? entry.assetId : undefined;
    return typeof assetId !== "string" || !used.includes(assetId) && !(touched.has(assetId) && binds(entry));
  });
  const kept = used.filter((assetId) => content.assets.some((entry) => binds(entry, assetId))), added = used.filter((assetId) => !kept.includes(assetId));
  return { ...content, playableCharacters, assets: [...others, ...[...kept, ...added].map((assetId) => ({ assetId, role: "world_version_asset" as const }))] };
}
