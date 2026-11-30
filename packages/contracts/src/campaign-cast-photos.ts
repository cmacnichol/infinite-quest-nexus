import { z } from "zod";

export const castPhotoSourceSchema = z.enum(["uploaded", "generated", "library"]);
export const castCharacterPhotoSchema = z.object({
  characterId: z.uuid(), assetId: z.uuid(), source: castPhotoSourceSchema, setAt: z.iso.datetime()
}).strict();
export const SUPPORTED_CAST_PHOTOS_ARCHIVE_VERSIONS: readonly number[] = [1];
export const portableCastPhotosSchema = z.object({
  formatVersion: z.literal(1),
  photos: z.array(castCharacterPhotoSchema).max(10000)
}).strict().refine((value) => new Set(value.photos.map((photo) => photo.characterId)).size === value.photos.length,
  "Duplicate cast photo character.");

export type CastPhotoSource = z.infer<typeof castPhotoSourceSchema>;
export type CastCharacterPhoto = z.infer<typeof castCharacterPhotoSchema>;
export type PortableCastPhotos = z.infer<typeof portableCastPhotosSchema>;

/** Parse an archived photo block; an unknown newer version fails explicitly. */
export function parsePortableCastPhotos(raw: unknown): PortableCastPhotos {
  if (raw && typeof raw === "object" && "formatVersion" in raw && !SUPPORTED_CAST_PHOTOS_ARCHIVE_VERSIONS.includes(raw.formatVersion as number)) {
    throw new Error("cast_photos_version_unsupported");
  }
  return portableCastPhotosSchema.parse(raw);
}

/**
 * Preview/commit boundary: photos need a cast to attach to and every referenced asset must be in the archive manifest.
 * `characterIds` are the archived cast's ids; `assetIds` are the manifest's source asset ids.
 */
export function validateCampaignArchiveCastPhotos(raw: unknown, characterIds: ReadonlySet<string>, assetIds: ReadonlySet<string>): void {
  if (raw === undefined || raw === null) return;
  const payload = parsePortableCastPhotos(raw);
  const lowered = new Set([...assetIds].map((id) => id.toLowerCase()));
  for (const photo of payload.photos) {
    if (!characterIds.has(photo.characterId) || !lowered.has(photo.assetId.toLowerCase())) throw new Error("cast_photos_reference_invalid");
  }
}
