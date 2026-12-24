import { isCastFeatureList, joinCastFeatures, type CastCharacter } from "../../contracts/src/campaign-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { stripMechanicsLeakage, truncateAtBoundary } from "./text.js";

export const PORTRAIT_TEMPLATE_VERSION = "character-portrait-v2";

/** The template's order. Nothing outside this list reaches the picture's prompt. */
const PORTRAIT_FIELDS = {
  ancestryOrSpecies: "Ancestry or species", apparentAge: "Apparent age", genderPresentation: "Gender presentation", build: "Build",
  skinOrComplexion: "Skin or complexion", face: "Face", eyes: "Eyes", hair: "Hair", distinguishingFeatures: "Distinguishing features",
  clothing: "Clothing", equipmentAndAccessories: "Equipment and accessories"
} as const;
export type PortraitField = keyof typeof PORTRAIT_FIELDS;
/** `otherVisualDetails` is used only when no other field has a value. */
export type PortraitAppearance = Partial<Record<PortraitField | "otherVisualDetails", string>>;

const text = (value: unknown) => Array.isArray(value) ? joinCastFeatures(value.filter((item): item is string => typeof item === "string")) : typeof value === "string" ? value.trim() : "";

/** The appearance of an authored profile, as in a world draft or a Starting Character. */
export function profilePortraitAppearance(profile: CharacterProfile | null | undefined): PortraitAppearance {
  const source = (profile?.appearance ?? {}) as Record<string, unknown>;
  return Object.fromEntries([...Object.keys(PORTRAIT_FIELDS), "otherVisualDetails"].flatMap((field) => { const value = text(source[field]); return value ? [[field, value]] : []; }));
}

/** Authored values first, then what the story showed. The older appearance text counts as other visual details. */
export function castPortraitAppearance(person: Pick<CastCharacter, "profile" | "campaignProfile">, starting: CharacterProfile | null = null): PortraitAppearance {
  const authored = profilePortraitAppearance(starting ?? person.campaignProfile as CharacterProfile | undefined), tracked = person.profile as Record<string, string | undefined>;
  const appearance: PortraitAppearance = { ...authored };
  for (const field of [...Object.keys(PORTRAIT_FIELDS), "otherVisualDetails"] as (PortraitField | "otherVisualDetails")[]) {
    const path = `appearance.${field}`, value = tracked[path]?.trim();
    // An edit in the campaign replaces the authored value. A list keeps its authored form.
    if (value && (!appearance[field] || !isCastFeatureList(path))) appearance[field] = value;
  }
  const older = tracked["appearance.description"]?.trim();
  if (older && !appearance.otherVisualDetails) appearance.otherVisualDetails = older;
  return appearance;
}

const usable = (value: string | undefined) => stripMechanicsLeakage(value ?? "").text.replace(/\s+/gu, " ").trim();

export function hasPortraitAppearance(appearance: PortraitAppearance): boolean {
  return Object.values(appearance).some((value) => usable(value).length > 0);
}

/**
 * What is known about a person besides the appearance and helps a picture: an automatic portrait uses it where the appearance is silent.
 * `wearing` is what the character wears at this point in the story. A portrait is for longer than that, so only swimwear or a missing shirt counts from it.
 */
export type PortraitAbout = Readonly<{ pronouns: string; role: string; description: string; wearing?: string }>;
/** What the editor of the Starting Character shows: the profile, and the free text that was written before there were profiles. */
export type PortraitStarting = Readonly<{ profile: CharacterProfile; legacyCharacterText: string }>;
export function castPortraitAbout(person: Pick<CastCharacter, "profile" | "campaignProfile" | "originProfile">, starting: PortraitStarting | null = null): PortraitAbout {
  const authored = starting?.profile ?? person.campaignProfile as CharacterProfile | undefined, tracked = person.profile as Record<string, string | undefined>;
  const wearing = text(tracked["state.clothing"]);
  return { pronouns: text(tracked["identity.pronouns"]) || text(authored?.identity.pronouns), role: text(tracked["story.role"]) || text(authored?.story.role),
    description: text(starting?.legacyCharacterText ?? person.originProfile?.legacyCharacterText), ...(wearing ? { wearing } : {}) };
}

/** Species that wear clothes, and the words for the gender presentation of a person ("male" and "female" also fit an animal). */
const HUMANLIKE = /(?<!\bnon-|\bnon |\bnot )\b(?:human|humanoid|person|man|woman|boy|girl|masculine|feminine|androgynous|elf|elven|dwarf|dwarven|orc|orcish|halfling|gnome|goblin|vampire|werewolf|android)\b/iu;
const CREATURE = /\b(?:animal|beast|creature|monster|wolf|dog|hound|cat|horse|pony|fox|bear|bird|raven|crow|owl|hawk|falcon|eagle|snake|serpent|spider|rat|mouse|lion|tiger|lizard|fish|dragon|fur|feathers|scales|paws|hooves|muzzle|snout|robot|drone|machine|automaton|golem)\b(?!-|\s+(?:hair|tattoo))/iu;

const SWIMWEAR = /(?<!\b(?:no|not|never|without)\b[^,;]{0,40})\b(?:swimsuits?|swimwear|swimming costume|bathing suits?|bikinis?|tankinis?|wetsuits?|rash ?guards?|(?:swim|swimming|board) ?(?:trunks|shorts|briefs|top))\b/iu;
const NO_SHIRT = /(?<!\b(?:no longer|not|never|rarely) )\b(?:shirtless|topless|bare[- ]?chest(?:ed)?|(?:stripped|bare) to the waist|(?:without|no|never wears?|never wearing|not wearing|(?:takes|took|pulls|pulled|shrugs|shrugged|strips|stripped) off) (?:(?:a|an|any|his|her|their|the) )?(?:shirt|top)(?! hat))\b/iu;

/** A number below 18, but not the end of "twenty-five" or a part of "1,000". */
const YOUNG_NUMBER = String.raw`(?<!ty[- ]|\d[,.]?)\b(?:\d|1[0-7]|(?:thir|four|fif|six|seven)teen|five|six|seven|eight|nine|ten|eleven|twelve)\b(?![,.]\d| (?:hundred|thousand|centur|decades))`;
const YOUNG_AGE = new RegExp(YOUNG_NUMBER, "iu");
const YOUNG = new RegExp(String.raw`\b(?:child(?:ren)?|kid|toddler|infant|baby|boy|girl|pre-?teen|teen(?:s|age|aged|agers?)?|adolescent|underage)\b|${YOUNG_NUMBER}[- ]years?[- ]old`, "iu");
const ADULT = /\b(?:1[89]|[2-9]\ds?|\d{3,}|eighteen|nineteen|(?:twen|thir|for|fif|six|seven|eigh|nine)t(?:y|ies)|adult|grown|middle-aged|elderly)\b/iu;

const recordsOf = (appearance: PortraitAppearance, about: PortraitAbout | undefined) => [...Object.values(appearance), about?.description, about?.wearing].map(usable).filter(Boolean);

/** Without a clear age, a word such as "girl" in any record is enough. */
function seemsUnderage(appearance: PortraitAppearance, about: PortraitAbout | undefined): boolean {
  const age = usable(appearance.apparentAge);
  return YOUNG.test(age) || YOUNG_AGE.test(age) || !ADULT.test(age) && YOUNG.test([...recordsOf(appearance, about), usable(about?.role)].join("\n"));
}

/**
 * What the records say when a plain shirt would contradict them: the sentence that names swimwear, or else the one that says there is no shirt. Swimwear is
 * then added, so that the picture still has clothes.
 */
function beachClothing(appearance: PortraitAppearance, about: PortraitAbout | undefined, genre: string): string {
  const sentences = recordsOf(appearance, about).flatMap((record) => record.split(/;|(?<=[.!?])\s/u)).map((sentence) => sentence.trim().replace(/[.!?]+$/u, ""));
  const swimwear = sentences.find((sentence) => SWIMWEAR.test(sentence)), bare = sentences.find((sentence) => NO_SHIRT.test(sentence));
  return swimwear ? truncateAtBoundary(swimwear, 400) : bare ? `${truncateAtBoundary(bare, 300)}, in swimwear${usable(genre) ? " that suits the genre" : ""}` : "";
}

/**
 * Without a word about clothes, image models often draw bare shoulders. But a model that follows such a line also dresses a wolf or a robot, even when
 * the line makes an exception for them. So the line is only there for a character that seems to be a person. In doubt the prompt says nothing.
 */
function clothingWhenUnknown(appearance: PortraitAppearance, described: readonly string[], genre: string, about?: PortraitAbout): string {
  const species = usable(appearance.ancestryOrSpecies), humanlike = HUMANLIKE.test(`${species}, ${usable(appearance.genderPresentation)}`);
  if (species ? !humanlike && CREATURE.test(species) : CREATURE.test([...Object.values(appearance).map(usable), ...described].join("\n"))) return "";
  // Only an adult gets a portrait in swimwear from these records. Anyone younger keeps the plain shirt, whatever the free text says.
  const beach = beachClothing(appearance, about, genre), underage = Boolean(beach) && seemsUnderage(appearance, about);
  if (beach && !underage) return `${PORTRAIT_FIELDS.clothing}: ${beach}`;
  if (species && !humanlike && !underage) return "";
  // It names a garment, because "simple clothes" is not enough for some models. A free text may name other clothes, and then they count.
  return `${PORTRAIT_FIELDS.clothing}: ${described.length && !underage ? "as described above, otherwise " : ""}a plain shirt that covers the shoulders${usable(genre) ? " and suits the genre" : ""}`;
}

/** A fixed template with the world's genre and tone (D18). It has no campaign art style, no story text and no game data. */
export function characterPortraitPrompt(input: { name: string; appearance: PortraitAppearance; genre: string; tone: string; about?: PortraitAbout }): string {
  const line = (label: string, value: string | undefined, limit: number) => { const clean = usable(value); return clean ? `${label}: ${truncateAtBoundary(clean, limit)}` : ""; };
  const name = usable(input.name), known = (Object.keys(PORTRAIT_FIELDS) as PortraitField[]).some((field) => usable(input.appearance[field]));
  const described = (known ? [] : [
    ...(input.about && !hasPortraitAppearance(input.appearance) ? [line("Role", input.about.role, 300), line("Description", input.about.description, 800)] : []),
    line("Appearance", input.appearance.otherVisualDetails, 1_500)
  ]).filter(Boolean);
  const fields = (Object.keys(PORTRAIT_FIELDS) as PortraitField[]).map((field) => line(PORTRAIT_FIELDS[field], input.appearance[field], 400) || (field === "clothing" ? clothingWhenUnknown(input.appearance, described, input.genre, input.about) : "")).filter(Boolean);
  return [
    `Create a character portrait${name ? ` of ${name}` : ""}: one person, head and shoulders, facing the viewer, soft even light, plain background.`,
    ...(input.about && !usable(input.appearance.genderPresentation) ? [line("Pronouns", input.about.pronouns, 100)] : []),
    ...described, ...fields,
    line("Genre", input.genre, 200), line("Tone", input.tone, 200),
    "Show only this person. No text, no logos, no frame and no interface elements."
  ].filter(Boolean).join("\n");
}
