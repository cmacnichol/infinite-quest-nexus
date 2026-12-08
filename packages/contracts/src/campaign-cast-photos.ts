import { z } from "zod";

export const castPhotoSourceSchema = z.enum(["uploaded", "generated", "library"]);
// PostgreSQL stores microseconds; additional zeroes represent the same instant and are safe.
const photoTimestampSchema = z.iso.datetime().refine(value => !/\.\d{6}\d*[1-9]\d*Z$/u.test(value),
  "Cast photo timestamps must be representable to microsecond precision.");
/** One photo link. `supersededAt` absent or null marks the character's current photo; earlier links are its history. */
export const castCharacterPhotoSchema = z.object({
  characterId: z.uuid(), assetId: z.uuid(), source: castPhotoSourceSchema, setAt: photoTimestampSchema,
  supersededAt: photoTimestampSchema.nullable().optional()
}).strict();
export const SUPPORTED_CAST_PHOTOS_ARCHIVE_VERSIONS: readonly number[] = [1];

/** Sortable key for a representable `Z` ISO timestamp, including redundant trailing zeroes. */
function instantKey(value: string): string {
  const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?(?:\.(\d+))?Z$/u.exec(value);
  return match ? `${match[1]}${match[2] ?? ":00"}.${(match[3] ?? "").slice(0, 6).padEnd(6, "0")}` : value;
}

/**
 * Per character: at most one current link; set times strictly increasing; every earlier link superseded no earlier
 * than it was set and no later than the next link was set. The current link, if any, is therefore the latest.
 */
export function castPhotoHistoryIssue(photos: readonly { characterId: string; setAt: string; supersededAt?: string | null | undefined }[]): string | null {
  const byCharacter = new Map<string, typeof photos[number][]>();
  for (const photo of photos) byCharacter.set(photo.characterId, [...byCharacter.get(photo.characterId) ?? [], photo]);
  for (const history of byCharacter.values()) {
    const ordered = [...history].sort((a, b) => instantKey(a.setAt).localeCompare(instantKey(b.setAt)));
    if (ordered.filter(photo => !photo.supersededAt).length > 1) return "More than one current cast photo for a character.";
    for (const [index, photo] of ordered.entries()) {
      if (photo.supersededAt && instantKey(photo.supersededAt) < instantKey(photo.setAt)) return "Cast photo superseded before it was set.";
      const next = ordered[index + 1];
      if (!next) continue;
      if (instantKey(next.setAt) === instantKey(photo.setAt)) return "Cast photo history has two links set at the same time.";
      if (!photo.supersededAt || instantKey(photo.supersededAt) > instantKey(next.setAt)) return "Cast photo history overlaps.";
    }
  }
  return null;
}

export const portableCastPhotosSchema = z.object({
  formatVersion: z.literal(1),
  photos: z.array(castCharacterPhotoSchema).max(10000)
}).strict().superRefine((value, context) => {
  const issue = castPhotoHistoryIssue(value.photos);
  if (issue) context.addIssue({ code: "custom", message: issue });
});

export const CAST_PHOTO_MAXIMUM_BYTES = 10 * 1024 * 1024;
export const CAST_PHOTO_MAXIMUM_EDGE = 8000;
export const CAST_PHOTO_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
/** What the player reads when a photo is refused. */
export const castPhotoErrorMessages = {
  cast_photo_conflict: "The photo changed in another tab. Check it and try again.",
  cast_photo_not_found: "This picture is not available for this character.",
  cast_photo_file_required: "Choose one picture to upload.",
  cast_photo_too_large: "The picture is larger than 10 MB.",
  cast_photo_type: "Choose a PNG, JPEG or WebP picture that is not animated.",
  cast_photo_unreadable: "The picture could not be read. Choose a PNG, JPEG or WebP picture.",
  cast_photo_dimensions: "The picture is larger than 8,000 pixels on one side.",
  cast_photo_provider_missing: "Set up an image provider in Settings to generate photos. You can still upload one or choose one from the library.",
  cast_photo_prompt_refused: "The character's appearance could not be used for a picture.",
  cast_photo_draft_conflict: "The world draft changed in another tab. Reload the world, and then change the photo.",
  cast_photo_character_unsaved: "Save the world before you give this character a photo.",
  cast_photo_storage_failed: "The picture could not be stored. The photo did not change."
} as const;
/** `expectedAssetId` is the photo the client showed, so two tabs cannot replace each other's photo unseen. */
export const clearCastPhotoSchema = z.object({ expectedAssetId: z.uuid().nullable() }).strict();
export const setCastPhotoSchema = clearCastPhotoSchema.extend({ assetId: z.uuid() }).strict();
/** The latest portrait of a character. A finished one is only the picture in the list. */
export const castPhotoJobSchema = z.object({ id: z.uuid(), status: z.enum(["running", "failed", "completed"]), assetId: z.uuid().nullable() }).strict();
export const castPhotoGenerationSchema = z.object({ available: z.boolean(), hasAppearance: z.boolean(), job: castPhotoJobSchema.nullable() }).strict();
export const generateCastPhotoSchema = clearCastPhotoSchema.extend({ idempotencyKey: z.uuid() }).strict();
/** World photos are part of the draft, so a change names the revision the editor holds. Roster ids are not always UUIDs. */
export const clearWorldCharacterPhotoSchema = z.object({ expectedRevision: z.number().int().positive() }).strict();
export const setWorldCharacterPhotoSchema = clearWorldCharacterPhotoSchema.extend({ assetId: z.uuid() }).strict();
export const generateWorldCharacterPhotoSchema = clearWorldCharacterPhotoSchema.extend({ idempotencyKey: z.uuid() }).strict();
export const worldCharacterPhotoResultSchema = z.object({ photoAssetId: z.uuid().nullable(), draftRevision: z.number().int().positive() }).strict();
export const castPhotoJobResultSchema = z.object({ job: castPhotoJobSchema }).strict();
export const castPhotoHistorySchema = z.object({
  photos: z.array(z.object({ assetId: z.uuid(), source: castPhotoSourceSchema, setAt: photoTimestampSchema, current: z.boolean() }).strict()),
  generation: castPhotoGenerationSchema
}).strict();
export const castPhotoResultSchema = z.object({ photo: castCharacterPhotoSchema.nullable() }).strict();

export type CastPhotoHistory = z.infer<typeof castPhotoHistorySchema>;
export type CastPhotoGeneration = z.infer<typeof castPhotoGenerationSchema>;
export type CastPhotoJob = z.infer<typeof castPhotoJobSchema>;
export type WorldCharacterPhotoResult = z.infer<typeof worldCharacterPhotoResultSchema>;
export type CastPhotoResult = z.infer<typeof castPhotoResultSchema>;
export type SetCastPhoto = z.infer<typeof setCastPhotoSchema>;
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
