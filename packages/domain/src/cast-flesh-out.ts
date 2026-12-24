import { castAuthoredPathSchema, castTrackedFieldSchema, isCastFeatureList, joinCastFeatures, splitCastFeatures, type CastAuthoredPath, type CastCharacter, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH } from "../../contracts/src/campaign-cast-context.js";
import type { FleshOutPath } from "../../contracts/src/campaign-cast-flesh-out.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { castAuthoredFieldLimit, isCastUpdatingPath } from "./campaign-cast.js";
import { castFactPronouns, supportsCastDraftFact } from "./campaign-cast-discovery.js";
import { projectCastFictionText } from "./character-fiction-authority.js";

const TRACKED_LIMIT = 2_000;
/**
 * Fields that the story keeps up to date and that a complete character has as well. A value for one of them is a State Edit,
 * so a later story fact replaces it. The other situation fields say what happens now, and only the story says that.
 */
const UPDATING_PATHS: readonly string[] = ["story.goals", "state.clothing"];
/** What the point of view block of a turn sends of one such field. */
const UPDATING_LIMIT = POINT_OF_VIEW_SITUATION_VALUE_MAX_LENGTH;
/** Offered, but a character is complete without them: fields for what fits nowhere else (ADR 0059), and goals, which the story writes as it goes. */
const OPTIONAL_PATHS: readonly string[] = ["story.goals", "story.otherGuidance", "appearance.otherVisualDetails"];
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
 * Such a character has no usual clothing, so their current clothing is offered instead.
 */
export function fleshOutEligiblePaths(person: Pick<CastCharacter, "origin" | "campaignProfile" | "profile">, starting: CharacterProfile | null,
  observedPaths: readonly string[] = []): FleshOutPath[] {
  const profile = fleshOutProfile(person, starting);
  if (person.origin.kind === "protagonist" && !profile) return [];
  const paths: readonly (CastAuthoredPath | CastTrackedField)[] = profile ? [...castAuthoredPathSchema.options, "story.goals"]
    : castTrackedFieldSchema.options.filter((path) => path !== "appearance.description");
  return paths.filter((path) => path !== "unclassifiedNotes" && (!isCastUpdatingPath(path) || UPDATING_PATHS.includes(path)) && !observedPaths.includes(path)
    && !filled((person.profile as Record<string, string | undefined>)[path]) && !(profile && filled(profileValue(profile, path))));
}

/** The offered fields that a complete character still needs a value for. */
export function fleshOutMissingPaths(eligiblePaths: readonly FleshOutPath[], filledPaths: readonly string[]): FleshOutPath[] {
  return eligiblePaths.filter((path) => !filledPaths.includes(path) && !OPTIONAL_PATHS.includes(path));
}

/** The value as the target stores it: distinguishing features are a list in a profile and one text in the cast. */
export function normalizeFleshOutValue(path: string, value: string | readonly string[], hasProfile: boolean): string | string[] {
  // Line breaks and doubled spaces are not a reason to refuse a value: the fiction check below writes single spaces.
  const joined = typeof value === "string" ? value : joinCastFeatures(value);
  const text = (isCastFeatureList(path) ? joined.trim().replace(/\s*;?\s*\n\s*/gu, "; ") : joined).replace(/\s+/gu, " ").trim();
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
  const updating = UPDATING_PATHS.includes(input.path);
  if (typeof value === "string" ? value.length > (updating ? UPDATING_LIMIT : input.hasProfile ? castAuthoredFieldLimit(input.path) : TRACKED_LIMIT) : value.length > 50 || value.some((item) => item.length > TRACKED_LIMIT)) return { ok: false, reason: "too_long" };
  if (input.evidence.length) {
    // The tracker records what the story says about these itself, so here they are only ever a suggestion.
    if (updating) return { ok: false, reason: "unsupported" };
    const text = typeof value === "string" ? value : joinCastFeatures(value);
    return input.evidence.every((item) => item && supportsCastDraftFact({ paragraph: item.quote, quote: item.quote, names: [...input.names], field: input.path, value: text }))
      ? { ok: true, tag: "story", value } : { ok: false, reason: "unsupported" };
  }
  const pronouns = castFactPronouns(input.pronouns), words = items.join(" ");
  // Other people in the text have their own pronouns, so only a text that never uses this character's is a contradiction.
  if (pronouns && !PRONOUN_WORDS[pronouns].test(words) && (["she", "he"] as const).some((form) => form !== pronouns && PRONOUN_WORDS[form].test(words))) return { ok: false, reason: "contradicts_pronouns" };
  return { ok: true, tag: "suggested", value };
}
