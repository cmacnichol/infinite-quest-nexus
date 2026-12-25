import type { CastPromotionRefusal } from "@infinite-quest/contracts";
import { castComparisonFieldLabel } from "./profile-fields.js";

/** Why a value cannot be copied to a world draft: `source` for the list of sources, `field` below the field. */
export const PROMOTION_REFUSALS: Readonly<Record<CastPromotionRefusal, Readonly<{ source: string; field: string }>>> = {
  mechanics_language: { source: "contains game mechanics, cannot be copied", field: "This text contains game mechanics, so it cannot be copied to the world." },
  world_limit: { source: "too long or too many entries, cannot be copied", field: "This is longer, or has more entries, than a world character can hold, so it cannot be copied to the world. Shorten it on the character's page first." }
};

const REASONS: Readonly<Record<string, string>> = {
  mechanics_language: "contains game mechanics",
  world_limit: "is too long or has too many entries",
  too_big: "is too long or has too many entries",
  too_small: "is empty",
  invalid_type: "is not in the form that a world character needs",
  unavailable: "is no longer available from the source you chose"
};

/** The fields that the server's answer names, as this dialog names them. */
function refusedFields(error: unknown): { path: string; code: string }[] {
  const details = (error as { details?: unknown } | null)?.details, fields = (details as { fields?: unknown } | null | undefined)?.fields;
  return Array.isArray(fields) ? fields.flatMap((field: { path?: unknown; code?: unknown } | null) => typeof field?.path !== "string" ? [] : [{
    path: field.path.replace(/^playableCharacters\.\d+\.(?:profile\.)?/u, "").replace(/(?:\.\d+)+$/u, ""), code: String(field.code) }]) : [];
}

/** What the "Add to world draft" dialog says when the server refuses to save, or null when the server's own message has to do. */
export function promotionRefusalText(error: unknown): string | null {
  if ((error as { domainCode?: string | null } | null)?.domainCode === "cast_world_character_unavailable") return "This world draft, or the character to replace in it, is no longer available. Nothing was saved.";
  const reasons = new Set(refusedFields(error).map(({ path, code }) => {
    if (path === "playableCharacters" && code === "too_big") return "This world draft already has as many characters as a world can hold.";
    return `“${castComparisonFieldLabel(path)}” ${REASONS[code] ?? "was not accepted"}.`;
  }));
  return reasons.size ? `Nothing was saved to the world draft. ${[...reasons].join(" ")}` : null;
}
