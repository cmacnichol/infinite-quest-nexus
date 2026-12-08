import { CAST_POV_SITUATION_FIELDS, castTrackedFieldSchema, isCastFeatureList, splitCastFeatures, type CastCharacter } from "../../contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../contracts/src/world-library.js";
import { completeCharacterFictionProfile, projectCastFictionText, type CharacterFictionAuthority } from "./character-fiction-authority.js";
import { sha256, stableStringify } from "./text.js";
import { characterVisualReference } from "./world-characters.js";

export type CastCharacterAuthority = Omit<CharacterFictionAuthority, "source"> & Readonly<{ source: "cast_profile" }>;
type Section = Record<string, unknown>;

/** Protected authority is never shortened; the request planner reports an overflow instead. */
const fiction = (value: unknown) => projectCastFictionText(value, Number.MAX_SAFE_INTEGER);

function projectSection(section: Section): Section {
  return Object.fromEntries(Object.entries(section).map(([key, value]) =>
    [key, Array.isArray(value) ? value.map(fiction).filter(Boolean) : fiction(value)]));
}

/**
 * Fiction-only authority for a Cast member who is not the Starting Character. It starts from the campaign profile, and the
 * effective folded value wins, as the character page shows. The situation block carries the recorded situation, so those
 * fields are left out. An authored goal has no evidence and is not in that block, so it stays here.
 */
export function castCharacterAuthority(person: CastCharacter): CastCharacterAuthority {
  const base = characterProfileSchema.parse(person.campaignProfile ?? {});
  const identity: Section = { ...projectSection(base.identity), aliases: person.aliases.map((alias) => projectCastFictionText(alias, 200)).filter(Boolean) };
  const story = projectSection(base.story), appearance = projectSection(base.appearance);
  const sections: Record<string, Section> = { identity, story, appearance };
  if (person.profile["story.goals"] !== undefined && person.fieldSources?.["story.goals"] !== "authored") story.goals = "";
  for (const field of castTrackedFieldSchema.options) {
    if ((CAST_POV_SITUATION_FIELDS as readonly string[]).includes(field)) continue;
    const value = fiction(person.profile[field]);
    if (!value) continue;
    if (field === "appearance.description") {
      appearance.otherVisualDetails = [...new Set([appearance.otherVisualDetails, value].filter(Boolean))].join("\n");
      continue;
    }
    const [section, key] = field.split(".") as [string, string];
    sections[section]![key] = isCastFeatureList(field) ? splitCastFeatures(value) : value;
  }
  const projected = completeCharacterFictionProfile(characterProfileSchema.parse({ ...sections, unclassifiedNotes: fiction(base.unclassifiedNotes) }));
  const empty = [projected.profile.story, projected.profile.appearance, { notes: projected.profile.unclassifiedNotes }]
    .every((section) => Object.values(section).every((value) => Array.isArray(value) ? !value.length : !value));
  return {
    source: "cast_profile",
    name: projectCastFictionText(person.name, 200) || "Unnamed character",
    characterText: empty ? fiction(person.originProfile?.legacyCharacterText) : "",
    profile: projected.profile,
    omittedExtensionFieldCount: projected.omittedExtensionFieldCount
  };
}

/** What an illustration may show. Empty when no appearance is known, never another character's. */
export function castVisualReference(person: CastCharacter, limit: number): string {
  const authority = castCharacterAuthority(person);
  return characterVisualReference({ name: authority.name, profile: authority.profile }, null, limit);
}

/** The name is all the story would get. Aliases and the recorded situation are not guidance. */
export function isThinAuthority(authority: Readonly<{ characterText: string; profile: CharacterFictionAuthority["profile"] }>): boolean {
  if (authority.characterText) return false;
  if (!authority.profile) return true;
  const { identity: { aliases: _aliases, ...identity }, story, appearance, unclassifiedNotes } = authority.profile;
  return [identity, story, appearance, { unclassifiedNotes }].every((section) => Object.values(section).every((value) => Array.isArray(value) ? !value.length : !value));
}

/** Changes with the sent profile, not with the cast revision. */
export function pointOfViewProfileFingerprint(authority: Readonly<{ source: string; name: string; characterText: string; profile: unknown }>): string {
  return sha256(stableStringify({ source: authority.source, name: authority.name, characterText: authority.characterText, profile: authority.profile }));
}
