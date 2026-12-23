import type { PlayableCharacter } from "./world-library.js";

export type CharacterSection = "background" | "personality" | "motivation" | "appearance";
const COMPLETENESS_LEVELS = ["complete", "needs_expansion", "name_only"] as const;
export type CharacterCompleteness = Readonly<{ level: (typeof COMPLETENESS_LEVELS)[number]; missing: readonly CharacterSection[] }>;

const SECTION_FIELDS: Readonly<Record<CharacterSection, readonly (readonly ["story" | "appearance", string])[]>> = {
  background: [["story", "role"], ["story", "background"]],
  personality: [["story", "personality"], ["story", "voiceAndMannerisms"]],
  motivation: [["story", "motivations"], ["story", "goals"], ["story", "fearsAndConflicts"]],
  appearance: ["ancestryOrSpecies", "apparentAge", "genderPresentation", "build", "skinOrComplexion", "face", "eyes", "hair",
    "distinguishingFeatures", "clothing", "equipmentAndAccessories", "otherVisualDetails"].map((field) => ["appearance", field] as const)
};
export const CHARACTER_SECTIONS = Object.keys(SECTION_FIELDS) as readonly CharacterSection[];
const filled = (value: unknown) => Array.isArray(value) ? value.length > 0 : Boolean(String(value ?? "").trim());

/** Guidance text that says more than the name. Older Infinite Worlds imports wrote the name itself into the text. */
export function characterGuidanceText(entry: Partial<Pick<PlayableCharacter, "name" | "characterText">>): string {
  const text = String(entry.characterText ?? "").trim();
  return text === String(entry.name ?? "").trim() ? "" : text;
}

/** What a roster entry still lacks. Derived on every read, never stored, so an edit updates it at once. */
export function characterCompleteness(entry: Partial<Pick<PlayableCharacter, "name" | "characterText" | "profile">>): CharacterCompleteness {
  const profile = entry.profile as Record<string, Record<string, unknown> | undefined> | undefined;
  const missing = CHARACTER_SECTIONS.filter((section) => !SECTION_FIELDS[section].some(([group, field]) => filled(profile?.[group]?.[field])));
  if (!missing.length) return { level: "complete", missing };
  const hasText = Boolean(characterGuidanceText(entry)) || [entry.profile?.unclassifiedNotes, ...Object.values(profile?.story ?? {})].some(filled);
  return { level: missing.length === CHARACTER_SECTIONS.length && !hasText ? "name_only" : "needs_expansion", missing };
}

/** Checks a rating that was stored with an import preview. */
export function isCharacterCompleteness(value: unknown): value is CharacterCompleteness {
  if (typeof value !== "object" || value === null) return false;
  const { level, missing } = value as Record<string, unknown>;
  return COMPLETENESS_LEVELS.some((known) => known === level)
    && Array.isArray(missing) && missing.every((section) => CHARACTER_SECTIONS.includes(section));
}
