import { z } from "zod";
import { illustrationCastMemberSchema } from "./illustration-cast.js";

/** With more people than this, image models start to mix up the faces. */
export const MAX_ILLUSTRATION_REFERENCE_PHOTOS = 4;

/**
 * Why a picture was made without the portraits that were planned for it: the provider refused them, the model does not take
 * any, or they could not be read or sent safely.
 */
export const illustrationReferencePhotoProblemSchema = z.enum(["refused", "unsupported", "unavailable"]);

export const illustrationReferencePersonSchema = illustrationCastMemberSchema
  .pick({ name: true, aliases: true, leads: true, look: true })
  .extend({ characterId: z.uuid(), assetId: z.uuid() }).strict();

/**
 * The portraits of an image job, frozen when it is queued so that every retry sends the same ones. The words are those of the
 * passage's cast list, because the prompt says with them which picture shows whom.
 */
export const illustrationReferencePhotosSchema = z.object({
  version: z.literal(1),
  outcome: z.enum(["planned", "sent", ...illustrationReferencePhotoProblemSchema.options]),
  people: z.array(illustrationReferencePersonSchema).min(1).max(MAX_ILLUSTRATION_REFERENCE_PHOTOS)
}).strict();

export type IllustrationReferencePhotoProblem = z.infer<typeof illustrationReferencePhotoProblemSchema>;
export type IllustrationReferencePerson = z.infer<typeof illustrationReferencePersonSchema>;
export type IllustrationReferencePhotos = z.infer<typeof illustrationReferencePhotosSchema>;

/** Null for a job without portraits, and for a stored value this version cannot read. */
export function readIllustrationReferencePhotos(value: unknown): IllustrationReferencePhotos | null {
  const parsed = illustrationReferencePhotosSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
