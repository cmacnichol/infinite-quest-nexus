import { castAuthoredPathSchema, castTrackedFieldSchema, isCastFeatureList, joinCastFeatures, splitCastFeatures, type CastAuthoredPath, type CastCharacter, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import type { FleshOutPath } from "../../contracts/src/campaign-cast-flesh-out.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { castAuthoredFieldLimit, isCastUpdatingPath } from "./campaign-cast.js";
import { castFactPronouns, supportsCastDraftFact } from "./campaign-cast-discovery.js";
import { projectCastFictionText } from "./character-fiction-authority.js";

const TRACKED_LIMIT = 2_000;
const filled = (value: unknown) => Array.isArray(value) ? value.length > 0 : typeof value === "string" && value.trim().length > 0;

/** The profile a character's authored values are written to. Null for a Discovered or Added Character, which has none. */
export function fleshOutProfile(person: Pick<CastCharacter, "origin" | "campaignProfile">, starting: CharacterProfile | null): CharacterProfile | null {
  return person.origin.kind === "protagonist" ? starting : (person.campaignProfile as CharacterProfile | undefined) ?? null;
}
export function profileValue(profile: CharacterProfile, path: string): string | string[] | undefined {
  const [section, key] = path.split(".");
  const value = (profile as unknown as Record<string, unknown>)[section!];
  return (key ? (value as Record<string, unknown> | undefined)?.[key] : value) as string | string[] | undefined;
}

/**
 * The blank fields that may be proposed. A field the story already speaks about is not blank, also when its facts conflict.
 * A character without a profile can store only tracked fields, and the older appearance text is never written again.
 */
export function fleshOutEligiblePaths(person: Pick<CastCharacter, "origin" | "campaignProfile" | "profile">, starting: CharacterProfile | null,
  observedPaths: readonly string[] = []): FleshOutPath[] {
  const profile = fleshOutProfile(person, starting);
  if (person.origin.kind === "protagonist" && !profile) return [];
  const paths: readonly (CastAuthoredPath | CastTrackedField)[] = profile ? castAuthoredPathSchema.options
    : castTrackedFieldSchema.options.filter((path) => path !== "appearance.description");
  return paths.filter((path) => path !== "unclassifiedNotes" && !isCastUpdatingPath(path) && !observedPaths.includes(path)
    && !filled((person.profile as Record<string, string | undefined>)[path]) && !(profile && filled(profileValue(profile, path))));
}

/** The value as the target stores it: distinguishing features are a list in a profile and one text in the cast. */
export function normalizeFleshOutValue(path: string, value: string | readonly string[], hasProfile: boolean): string | string[] {
  const text = typeof value === "string" ? value.trim() : joinCastFeatures(value);
  return isCastFeatureList(path) && hasProfile ? splitCastFeatures(text) : text;
}

const PRONOUN_WORDS = { she: /\b(?:she|her|hers|herself)\b/iu, he: /\b(?:he|him|his|himself)\b/iu, they: /\b(?:they|them|their|theirs|themself|themselves)\b/iu } as const;

/**
 * Decides one proposal. The server sets the tag: with evidence it must pass the same support rule as before, and a failed
 * quote drops the value. A false quote must not turn into an invention.
 */
export function checkFleshOutProposal(input: { path: string; value: string | readonly string[]; eligiblePaths: readonly string[]; hasProfile: boolean;
  names: readonly string[]; pronouns: string | undefined; evidence: readonly ({ quote: string } | undefined)[] }):
  { ok: true; tag: "story" | "suggested"; value: string | string[] } | { ok: false; reason: "unavailable" | "unsafe" | "too_long" | "unsupported" | "contradicts_pronouns" } {
  if (!input.eligiblePaths.includes(input.path)) return { ok: false, reason: "unavailable" };
  const value = normalizeFleshOutValue(input.path, input.value, input.hasProfile), items = typeof value === "string" ? [value] : value;
  if (!items.length || items.some((item) => !item)) return { ok: false, reason: "unavailable" };
  // A name or instruction that only looks like fiction changes under the projection.
  if (items.some((item) => projectCastFictionText(item, item.length + 1) !== item)) return { ok: false, reason: "unsafe" };
  if (typeof value === "string" ? value.length > (input.hasProfile ? castAuthoredFieldLimit(input.path) : TRACKED_LIMIT) : value.length > 50 || value.some((item) => item.length > TRACKED_LIMIT)) return { ok: false, reason: "too_long" };
  if (input.evidence.length) {
    const text = typeof value === "string" ? value : joinCastFeatures(value);
    return input.evidence.every((item) => item && supportsCastDraftFact({ paragraph: item.quote, quote: item.quote, names: [...input.names], field: input.path, value: text }))
      ? { ok: true, tag: "story", value } : { ok: false, reason: "unsupported" };
  }
  const pronouns = castFactPronouns(input.pronouns), words = items.join(" ");
  // Other people in the text have their own pronouns, so only a text that never uses this character's is a contradiction.
  if (pronouns && !PRONOUN_WORDS[pronouns].test(words) && (["she", "he"] as const).some((form) => form !== pronouns && PRONOUN_WORDS[form].test(words))) return { ok: false, reason: "contradicts_pronouns" };
  return { ok: true, tag: "suggested", value };
}
