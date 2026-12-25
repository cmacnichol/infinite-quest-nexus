import { characterProfileSchema, playableCharacterSchema } from "../../contracts/src/world-library.js";
import type { CastPromotionRefusal } from "../../contracts/src/campaign-cast-promotion.js";
import { validateCastFiction } from "./campaign-cast.js";
import { castMergeAuthoredValue } from "./campaign-cast-merge.js";

export type WorldCharacterValue = { value: string | string[]; unselectableReason?: CastPromotionRefusal };

/** Whether a world character can hold this value in this field. The save parses with the same schemas. */
function fitsWorldCharacter(path: string, value: string | string[]): boolean {
  if (path === "name") return playableCharacterSchema.shape.name.safeParse(value).success;
  const [section, key] = path.split(".");
  return characterProfileSchema.safeParse(key ? { [section!]: { [key]: value } } : { [section!]: value }).success;
}

/**
 * A campaign value in the form that a world character stores it in, or null when there is nothing to copy.
 * "Add to world draft" offers this value and saves the same one, so whatever has no `unselectableReason` can be saved.
 */
export function worldCharacterValue(path: string, value: unknown): WorldCharacterValue | null {
  if (typeof value !== "string" && !(Array.isArray(value) && value.every((item) => typeof item === "string"))) return null;
  // The cast stores distinguishing features as one text, a world character as a list.
  const stored = castMergeAuthoredValue(path, value as string | string[]);
  if (!(typeof stored === "string" ? stored.trim() : stored.length)) return null;
  try { (typeof stored === "string" ? [stored] : stored).forEach(validateCastFiction); } catch { return { value: stored, unselectableReason: "mechanics_language" }; }
  return fitsWorldCharacter(path, stored) ? { value: stored } : { value: stored, unselectableReason: "world_limit" };
}
