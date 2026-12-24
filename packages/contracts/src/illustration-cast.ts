import { z } from "zod";

/** More people than this do not stay apart in one picture. */
export const MAX_ILLUSTRATION_CAST_MEMBERS = 8;

const memberId = z.string().regex(/^C[1-8]$/u);
const look = z.string().max(1_000);

export const illustrationCastMemberSchema = z.object({
  /** The short id a text model uses in place of the name. */
  id: memberId,
  /** Null for a Starting Character that has no cast row yet. */
  characterId: z.uuid().nullable(),
  name: z.string().max(200),
  aliases: z.array(z.string().min(1).max(200)).max(41),
  pronouns: z.string().max(200),
  leads: z.boolean(),
  named: z.boolean(),
  look
}).strict();

/**
 * The people an illustration may show, frozen with its passage so that a retry describes the same people in the same way.
 * `visible` is null until it is known who is in the picture.
 */
export const illustrationCastSchema = z.object({
  version: z.literal(1),
  members: z.array(illustrationCastMemberSchema).max(MAX_ILLUSTRATION_CAST_MEMBERS),
  visible: z.array(z.object({ id: memberId, look }).strict()).max(MAX_ILLUSTRATION_CAST_MEMBERS).nullable()
}).strict();

/**
 * Whom a description that was written again shows, with its words for each of them. This goes along with the request for the
 * picture, because the passage keeps the people and words of its first description. A Starting Character without a cast row has
 * no id.
 */
export const illustrationDescribedPeopleSchema = z.array(z.object({ characterId: z.uuid().nullable(), look }).strict()).max(MAX_ILLUSTRATION_CAST_MEMBERS);

export type IllustrationDescribedPerson = Readonly<z.infer<typeof illustrationDescribedPeopleSchema>[number]>;
export type IllustrationCastMember = z.infer<typeof illustrationCastMemberSchema>;
export type IllustrationCast = z.infer<typeof illustrationCastSchema>;

/** Null for a passage from before cast lists, and for a stored value this version cannot read. */
export function readIllustrationCast(value: unknown): IllustrationCast | null {
  const parsed = illustrationCastSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
