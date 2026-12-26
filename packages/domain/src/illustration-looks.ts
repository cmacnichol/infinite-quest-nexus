import type { IllustrationCastMember } from "../../contracts/src/illustration-cast.js";
import { APPEARANCE_SHORT_LABELS } from "./world-characters.js";

/** What is known about someone. `look` is the recorded list, such as "age: about seventy; hair: white beard". */
type Described = Pick<IllustrationCastMember, "look" | "pronouns">;

/** What the record says about someone's clothes at this point in the story. The last is the label of the profile field. */
export const CLOTHES_LABELS = { current: "wears now", older: "wore last", usual: "usually wears" } as const;
const LABELED = new RegExp(`(?:^|; )(${[...APPEARANCE_SHORT_LABELS, ...Object.values(CLOTHES_LABELS), "condition", "description"].join("|")}): `, "gu");

function recordedFeatures(look: string): Map<string, string> {
  const found = [...look.matchAll(LABELED)];
  return new Map(found.map((match, index) => [match[1]!, look.slice(match.index + match[0].length, found[index + 1]?.index ?? look.length)]));
}

/** The recorded clothes. `current` when the record has every change up to the scene. */
export function recordedClothes(look: string): { text: string; current: boolean } | null {
  const features = recordedFeatures(look), now = features.get(CLOTHES_LABELS.current);
  const text = now ?? features.get(CLOTHES_LABELS.older) ?? features.get(CLOTHES_LABELS.usual);
  return text ? { text, current: now !== undefined } : null;
}

const PERSON_NOUNS: Readonly<Record<string, string>> = { man: "man", woman: "woman", boy: "boy", girl: "girl", gentleman: "man", lady: "woman", lad: "boy", lass: "girl" };
const PERSON_NOUN = new RegExp(`\\b(${Object.keys(PERSON_NOUNS).join("|")})\\b`, "iu");
const SAYS_GENDER = new RegExp(`${PERSON_NOUN.source}|\\b(?:male|female|masculine|feminine|non-?binary|mother|father|grandmother|grandfather|sister|brother|daughter|son|wife|husband|queen|king|princess|prince|priestess|nun|monk)\\b`, "iu");
const OWN_GENDER = /\b(?:(fe)?male|(feminine)|masculine)\b/iu;
const NEITHER = /\b(?:non-?binary|agender|genderless|gender-?fluid|neither)\b/iu;
const YOUNG = /\b(?:child|kid|toddler|infant|baby|pre-?teen|teens?|teenage[dr]?|adolescent|youngster)\b/iu;

function isYoung(text: string): boolean {
  const years = /\b(\d{1,3})\b(?!\s*(?:centur|decade|hundred|thousand))/u.exec(text)?.[1];
  return years ? Number(years) < 18 : YOUNG.test(text);
}

/** "boy", "woman" or "female elf": the word for someone's recorded gender, or null when nothing says it. */
export function genderWord({ look, pronouns }: Described, described = ""): string | null {
  const recorded = recordedFeatures(look), gender = recorded.get("gender presentation") ?? "";
  if (NEITHER.test(gender)) return null;
  const noun = PERSON_NOUN.exec(gender)?.[1];
  if (noun) return PERSON_NOUNS[noun.toLowerCase()]!;
  const own = OWN_GENDER.exec(gender);
  const she = /\bshe\b/iu.test(pronouns), he = /\bhe\b/iu.test(pronouns);
  if (!own && she === he) return null;
  const female = own ? Boolean(own[1] || own[2]) : she;
  const ancestry = recorded.get("ancestry") ?? "";
  // "A man" would turn a wolf or an elf into a human.
  if (ancestry && !/\bhuman\b/iu.test(ancestry)) return `${female ? "female" : "male"} ${/^[\p{L}' -]{1,30}$/u.test(ancestry) ? ancestry : "figure"}`;
  if (isYoung(recorded.get("age") ?? described)) return female ? "girl" : "boy";
  return female ? "woman" : "man";
}

/** The word to call someone by. "person" only when neither the record nor the description says more. */
export function personNoun(member: Described, described = ""): string {
  const noun = NEITHER.test(described) ? undefined : PERSON_NOUN.exec(described)?.[1];
  return genderWord(member, described) ?? (noun ? PERSON_NOUNS[noun.toLowerCase()]! : "person");
}

const article = (text: string) => /^(?:[aeio]|u(?!ni|se)|8|1[18]\b)/iu.test(text) && !/^(?:one\b|eu)/iu.test(text) ? "an" : "a";
/** "18-year-old boy with freckles", which lacks only its article. */
const BARE_PERSON = new RegExp(`^(?:[\\p{L}\\p{N}'’-]+\\s+){0,6}(?:${Object.keys(PERSON_NOUNS).join("|")})\\b(?!['’])`, "iu");
export const withArticle = (look: string) => !/^(?:an?|the|one)\s/iu.test(look) && BARE_PERSON.test(look) ? `${article(look)} ${look}` : look;

/** Words that stand where the gender belongs, before the first comma. */
const VAGUE = /^([^,;:]*?)\b(?:(person|individual|figure|human|someone|somebody|child|kid)|(teenager|teen|adolescent|youth|youngster))\b(?!['’-])/iu;
const AGE_FIRST = /^((?:an?\s+)?(?:[\p{L}-]+\s+){0,2}\d{1,3}[- ]years?[- ]old)(?=\s*(?:[,;]|$)|\s+(?:with|in|wearing|who)\b)/iu;

function withGender(look: string, word: string): string {
  const vague = VAGUE.exec(look);
  if (vague) {
    const before = vague[1]!.replace(/^(?:an?\s+)/iu, ""), named = `${before}${vague[3] ? "teenage " : ""}${word}`;
    return `${/^the\s/iu.test(named) ? "" : `${article(named)} `}${named}${look.slice(vague[0].length)}`;
  }
  const age = AGE_FIRST.exec(look);
  if (age) return `${age[1]} ${word}${look.slice(age[0].length)}`;
  return `${article(word)} ${word}, ${look}`;
}

/** The features that stay the same from scene to scene, and the words that show a description already speaks of them. */
const LASTING: readonly (readonly [label: string, said: RegExp])[] = [
  ["age", /\d|\b(?:aged?|old|older|elderly|young|younger|adult|middle-aged|child|kid|teen\w*|adolescent|youth|(?:twen|thir|for|fif|six|seven|eigh|nine)ties)\b/iu],
  ["gender presentation", /(?!)/u],
  ["ancestry", /(?!)/u],
  ["build", /\b(?:build|built|frame|tall|petite|slim|slender|lean|thin|wiry|lanky|stocky|stout|burly|broad|muscular|athletic|heavy\w*|plump)\b/iu],
  ["skin", /\b(?:skin(?:ned)?|complexion|freckle[ds]?|tan(?:ned)?|scales|fur|feathers)\b|-skinned\b/iu],
  ["hair", /\b(?:hair(?:ed)?|braid(?:s|ed)?|curl(?:s|y)|ponytail|pigtails|dreadlocks|locks|bun|bald|shaved|beard(?:ed)?|blonde?|brunette|redhead(?:ed)?|mane)\b|-haired\b/iu],
  ["eyes", /\beyes?\b|-eyed\b/iu],
  ["marks", /(?!)/u],
  ["face", /\b(?:face[ds]?|features|cheek\w*|jaw\w*)\b|-faced\b/iu]
];
/** Words that two features can share without being the same. */
const COMMON = new Set(["with", "from", "into", "through", "that", "usually", "often", "slightly", "very", "left", "right", "small", "large", "long", "short", "dark", "light",
  "pale", "black", "brown", "blue", "green", "grey", "gray", "white", "golden", "silver", "warm", "human"]);

/** "Boy, looks like a girl" says more than the word for the gender. "Young man" does not. */
function beyondGender(value: string): string {
  const [first = "", ...rest] = value.split(/,\s*/u);
  return PERSON_NOUN.test(first) || OWN_GENDER.test(first) ? rest.join(", ") : value;
}

const saidAlready = (look: string, value: string) => (value.toLowerCase().match(/[\p{L}]{4,}/gu) ?? []).some((word) => !COMMON.has(word) && look.toLowerCase().includes(word));

/**
 * A text model's description with what it left out: the gender, and the recorded features that never change. What the
 * description does say stays, because the passage can have changed it. Clothes are never added for that reason.
 */
export function completeLook(described: string, member: Described, limit: number): string {
  const word = genderWord(member, described);
  let look = withArticle(word && !SAYS_GENDER.test(described) ? withGender(described, word) : described);
  const recorded = recordedFeatures(member.look);
  for (const [label, said] of LASTING) {
    const text = recorded.get(label)?.split(/[.;]/u)[0]!.trim() ?? "";
    const value = label === "gender presentation" ? beyondGender(text) : text;
    if (!value || value.length > 100 || label === "ancestry" && /^human$/iu.test(value) || said.test(look) || saidAlready(look, value)) continue;
    const own = label === "ancestry" ? value : value.charAt(0).toLowerCase() + value.slice(1);
    // "black" alone would not say what is black.
    const longer = `${look}, ${own}${/^(?:skin|hair|eyes|face)$/u.test(label) && !said.test(own) ? ` ${label}` : ""}`;
    if (longer.length <= limit) look = longer;
  }
  return look;
}
