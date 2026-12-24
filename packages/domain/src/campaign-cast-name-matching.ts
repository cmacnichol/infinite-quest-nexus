import type { CastIdentitySuggestion } from "../../contracts/src/campaign-cast-discovery.js";
import { normalizeNonCharacterPhrase } from "../../contracts/src/campaign-character-settings.js";
import { commonWordNames, sentenceInitial } from "./campaign-cast-mentions.js";
import { normalizeEntityTerm } from "./entity-references.js";

export type NamedIdentity = { characterId: string; names: string[] };
/** `names` are the character's own names; `learnedAliases` are the forms confirmed matches taught. A form in both is a name. */
export type SuggestibleIdentity = NamedIdentity & { learnedAliases?: readonly string[]; ignored: boolean; removed: boolean };
export type WorldName = { entityId: string; names: string[]; characterId?: string };
export type PartialNameMatch = { kind: "none" } | { kind: "unique"; characterId: string } | { kind: "ambiguous"; characterIds: string[] };

const honorifics = new Set(["mr", "mrs", "ms", "miss", "dr", "doctor", "sir", "lady", "lord", "captain", "father", "mother", "brother",
  "sister", "king", "queen", "prince", "princess", "master"]);
/** Ordinary sentence openers that do not make the following name part a second name word. */
const sentenceOpeners = new Set(["then", "when", "while", "as", "but", "and", "or", "so", "yet", "now", "once", "after", "before", "until",
  "if", "though", "although", "because", "since", "with", "without", "to", "from", "for", "at", "by", "behind", "beside", "near", "under",
  "over", "only", "even", "still", "suddenly", "finally", "later", "perhaps", "maybe", "that", "this", "what", "where", "why", "how", "who",
  "did", "does", "is", "was", "has", "had", "can", "could", "would", "should", "poor", "dear"]);
/** Abbreviated honorifics that may carry a full stop ("Mr. Vane"). */
const abbreviatedHonorifics = new Set([...honorifics, "st", "prof", "rev"]);
const articles = new Set(["a", "an", "the"]);
const determiners = new Set(["a", "an", "the", "my", "your", "his", "her", "their", "our", "this", "that", "another", "some"]);
/** Exported for tests. */
export const roleNouns = ["guard", "manager", "soldier", "merchant", "innkeeper", "keeper", "stranger", "captain", "doctor", "servant",
  "driver", "clerk", "priest", "man", "woman", "boy", "girl", "child", "person", "figure", "voice"];
/** Exported for tests. */
export const kinshipNouns = ["father", "mother", "parent", "brother", "sister", "son", "daughter", "uncle", "aunt", "cousin", "wife",
  "husband", "grandfather", "grandmother", "mum", "mom", "dad", "friend", "boss"];
const irregularPlurals: Record<string, string> = { man: "men", woman: "women", child: "children", person: "people", wife: "wives", boss: "bosses" };
const pluralOf = (noun: string) => irregularPlurals[noun] ?? `${noun}s`;
const roleOrKinship = new Set([...roleNouns, ...kinshipNouns]);
const groupWords = ["crowd", "people", "guards", "villagers", "everyone", "someone"];
const headNouns = new Set([...roleOrKinship, ...[...roleOrKinship].map(pluralOf), "persons", ...groupWords]);
const kinshipWords = new Set([...kinshipNouns, ...kinshipNouns.map(pluralOf)]);
const pronouns = new Set(["i", "me", "my", "mine", "myself", "you", "your", "yours", "yourself", "he", "him", "his", "himself", "she", "her",
  "hers", "herself", "it", "its", "itself", "we", "us", "our", "ours", "ourselves", "they", "them", "their", "theirs", "themselves", "one"]);

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Whole words, any case; a space in the value matches any run of whitespace. */
const wordRegExp = (value: string) => new RegExp(`(?<![\\p{L}\\p{N}\\p{M}_])${value.trim().split(/\s+/u).map(escapeRegExp).join("\\s+")}(?![\\p{L}\\p{N}\\p{M}_])`, "giu");
const tokens = (value: string) => value.split(/\s+/u).map(token => token.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "")).filter(Boolean);
const lower = (value: string) => value.toLocaleLowerCase("en-US");
const capitalised = (value: string) => /^\p{Lu}/u.test(value);

/** The key of a name without a leading "the": "The lampman" and "Lampman" can be one person, "a lampman" is somebody new. */
export const nameKeyWithoutThe = (name: string) => normalizeEntityTerm(name).replace(/^the (?=\S)/u, "");

/** First and last part of a name, at most two; honorifics dropped, never for single-word or article-led names. */
export function nameParts(name: string): string[] {
  let words = tokens(name);
  if (words.length === 0 || articles.has(lower(words[0]!))) return [];
  while (words.length > 0 && honorifics.has(lower(words[0]!))) words = words.slice(1);
  if (words.length < 2) return [];
  const candidates = words.length === 2 ? words : [words[0]!, words.at(-1)!];
  return candidates.filter(part => [...part].filter(char => /\p{L}/u.test(char)).length >= 3 && capitalised(part) && !roleOrKinship.has(lower(part)));
}

/** Conservative: whole whitespace tokens and every piece split on non-letters ("Smith-Vane", "Vane's") count. */
export function hasToken(names: readonly string[], token: string): boolean {
  return names.some(name => tokens(name).some(word => normalizeEntityTerm(word) === token
    || word.split(/[^\p{L}\p{N}\p{M}]+/u).some(piece => piece !== "" && normalizeEntityTerm(piece) === token)));
}

const singleWord = (form: string) => { const words = tokens(form); return words.length === 1 ? words[0]! : null; };
/** One word, so as an alias it is no stronger than a name part. */
export const isSingleWord = (form: string) => singleWord(form) !== null;

/** The form is one word that another identity or world entity also has in a name. A world entity this character represents does not count. */
export function isWordOfAnotherName(form: string, characterId: string, cast: readonly NamedIdentity[], world: readonly WorldName[]): boolean {
  const word = singleWord(form);
  return word !== null && [...cast, ...world].some(other => other.characterId !== characterId && hasToken(other.names, normalizeEntityTerm(word)));
}

/** "father" or "courier": narration writes it in any case. A nickname ("Fox") or a part of the person's own name is a name. */
export function isOrdinaryWordAlias(alias: string, ownName: string): boolean {
  return (!capitalised(alias) || headNouns.has(lower(alias))) && !nameParts(ownName).some(part => normalizeEntityTerm(part) === normalizeEntityTerm(alias));
}

/** A single narration token matched to a first or last name part. Uniqueness is stricter than matching. */
export function matchPartialName(form: string, cast: readonly NamedIdentity[], world: readonly WorldName[]): PartialNameMatch {
  const words = form.trim().split(/\s+/u);
  if (words.length !== 1 || !words[0]) return { kind: "none" };
  const token = normalizeEntityTerm(words[0]);
  const matched = cast.filter(identity => identity.names[0] !== undefined && nameParts(identity.names[0]).some(part => normalizeEntityTerm(part) === token));
  if (matched.length === 0) return { kind: "none" };
  const ids = new Set(matched.map(identity => identity.characterId));
  const conflicts = new Set<string>();
  for (const identity of cast) if (!ids.has(identity.characterId) && hasToken(identity.names, token)) conflicts.add(identity.characterId);
  let worldOnly = false;
  for (const entity of world) {
    if (!hasToken(entity.names, token) || (entity.characterId !== undefined && ids.size === 1 && ids.has(entity.characterId))) continue;
    if (entity.characterId !== undefined) conflicts.add(entity.characterId); else worldOnly = true;
  }
  if (ids.size === 1 && conflicts.size === 0 && !worldOnly) return { kind: "unique", characterId: [...ids][0]! };
  return { kind: "ambiguous", characterIds: [...new Set([...ids, ...conflicts])].sort() };
}

// What may join two words of one name: spaces or one line break (a blank line separates), a hyphen, lowercase particles, a quoted nickname.
const gap = "(?:[^\\S\\r\\n]+|[^\\S\\r\\n]*(?:\\r\\n|\\r|\\n)[^\\S\\r\\n]*)";
const hyphen = "[-\\u2010\\u2011]";
// In a nickname, a ' before a letter or digit is an apostrophe and any other closes it. One reading per text keeps long runs of quoted words fast.
const between = `(?:(?:von|van|de|del|della|der|den|di|da|du|la|le|bin|ibn|al)(?:${gap}|${hyphen})|["“‘'](?:[^"'“”‘’.,!?;:\\r\\n]|'(?=[\\p{L}\\p{N}])){1,40}["”’']${gap})*`;
const wordBefore = new RegExp(`(\\p{L}[\\p{L}\\p{N}\\p{M}'’\\u2010\\u2011-]*)(?:(\\.)${gap}?|${gap})${between}$`, "u");
const nameAfter = new RegExp(`^(?:${gap}|${hyphen})${between}\\p{Lu}`, "u");
/** "Smith-" or "O'" directly before the word. */
const joinedBefore = /\p{Lu}[\p{L}\p{N}\p{M}]*[-\u2010\u2011'’]$/u;

/** Far longer than any name. Without a limit the two patterns above are quadratic on one long unbroken token. */
const maximumBefore = 200;
const textBefore = (text: string, start: number) => text.slice(Math.max(0, start - maximumBefore), start);
const tokenCharacters = "[\\p{L}\\p{N}\\p{M}'’\\u2010\\u2011-]";
const tokenCharacter = new RegExp(tokenCharacters, "u");
const onlyJoining = new RegExp(`^${gap}?${between}$`, "u");
const onlyJoinedToken = new RegExp(`^${tokenCharacters}*[-\\u2010\\u2011'’]$`, "u");

/** The word is joined to a capitalised word before it. When the limit hides the start of what joins them, that counts too. */
function joinedToWordBefore(text: string, start: number): boolean {
  const before = textBefore(text, start), offset = start - maximumBefore;
  return joinedBefore.test(before) || offset > 0 && (onlyJoining.test(before) || onlyJoinedToken.test(before) && tokenCharacter.test(text[offset - 1]!));
}

/** The occurrence has another name word beside it: a longer name, an initial or an honorific, but not an ordinary sentence opener. */
function besideCapitalisedWord(text: string, start: number, end: number): boolean {
  if (nameAfter.test(text.slice(end)) || joinedToWordBefore(text, start)) return true;
  const offset = Math.max(0, start - maximumBefore), before = textBefore(text, start);
  const previous = wordBefore.exec(before);
  if (!previous) return false;
  // A word cut by the limit has lost its first letter, so it counts as a name word.
  if (offset > 0 && /^[\p{N}\p{M}'’\u2010\u2011-]*$/u.test(before.slice(0, previous.index)) && /\S/u.test(text[offset - 1]!)) return true;
  const word = previous[1]!;
  // A full stop ends the sentence unless it follows an honorific or a single initial.
  if (previous[2] && !abbreviatedHonorifics.has(lower(word)) && !/^\p{Lu}$/u.test(word)) return false;
  return word.split(/[-\u2010\u2011'’]/u).some(capitalised) && !(sentenceInitial(text, offset + previous.index) && sentenceOpeners.has(lower(word)));
}

/** True when the text holds the part in a longer name that is not one of the person's own names ("Elena Vane" for Aldous Vane). */
export function partInOtherName(text: string, part: string, ownNames: readonly string[]): boolean {
  if (!part) return false;
  // "Aldous Vane" inside "Aldous Vane Marsh" is not the person's own name.
  const own = ownNames.filter(name => name.trim()).flatMap(name => [...text.matchAll(wordRegExp(name))].map(match => ({ start: match.index, end: match.index + match[0].length })))
    .filter(span => !nameAfter.test(text.slice(span.end)) && !joinedToWordBefore(text, span.start));
  return [...text.matchAll(wordRegExp(part))].some(match => {
    const start = match.index, end = start + match[0].length;
    return capitalised(match[0]) && besideCapitalisedWord(text, start, end) && !own.some(span => span.start <= start && span.end >= end);
  });
}

const possessiveBefore = /(?<![\p{L}\p{N}\p{M}])(\p{L}[\p{L}\p{N}\p{M}\u2010\u2011-]*)(?:['’]s|(?<=s)['’])\s+(?:\p{Ll}+\s+){0,2}$/iu;
/** A lower-case word that is somebody's relative ("Mara's old father") or a title ("father Corin"). "Where's father" is neither. */
function ordinaryWordOfSomeoneElse(text: string, start: number, end: number): boolean {
  const owner = possessiveBefore.exec(textBefore(text, start))?.[1];
  return nameAfter.test(text.slice(end)) || owner !== undefined && !sentenceOpeners.has(lower(owner)) && !pronouns.has(lower(owner));
}

/**
 * True when the part appears, never beside another capitalised word, and (for common words) somewhere other than sentence start.
 * A range limits which occurrences count; the text around it still supplies the neighbouring words.
 * An ordinary word ("father") counts in any case, also at sentence start.
 */
export function partStandsAlone(text: string, part: string, from = 0, to = text.length, ordinaryWord = false): boolean {
  if (!part) return false;
  let found = false, sentenceMedial = false;
  for (const match of text.matchAll(wordRegExp(part))) {
    const start = match.index, end = start + match[0].length;
    const name = capitalised(match[0]);
    if (start < from || end > to || !name && !ordinaryWord) continue;
    found = true;
    if (name ? besideCapitalisedWord(text, start, end) : ordinaryWordOfSomeoneElse(text, start, end)) return false;
    if (!sentenceInitial(text, start)) sentenceMedial = true;
  }
  return found && (ordinaryWord || sentenceMedial || !commonWordNames.has(lower(part)));
}

/** Role nouns, groups, kinship and relational phrases ("the villagers", "your father", "the old innkeeper", "Mara's brother"). */
export function isGenericPersonPhrase(phrase: string): boolean {
  const words = phrase.trim().split(/\s+/u).filter(Boolean);
  if (words.length === 0) return false;
  if (words.length === 1) {
    const only = words[0]!;
    return capitalised(only) ? kinshipWords.has(lower(only)) : headNouns.has(only);
  }
  let index = 0;
  const first = words[0]!;
  if (determiners.has(lower(first)) || /['’]s$/iu.test(first)) index = 1;
  const rest = words.slice(index);
  const head = rest.at(-1)!, modifiers = rest.slice(0, -1);
  return modifiers.length <= 2 && modifiers.every(word => /^\p{Ll}/u.test(word)) && headNouns.has(head) && (index === 1 || modifiers.length > 0);
}

/** "The Villagers" or "some guards", in any case. A capital may make it a name, so it is weaker than a generic phrase. */
export function isGroupPhrase(phrase: string): boolean {
  const words = phrase.trim().split(/\s+/u).map(lower);
  return groupWords.includes(words.slice(words.length > 1 && determiners.has(words[0]!) ? 1 : 0).join(" "));
}

export function isPronounForm(form: string): boolean {
  return pronouns.has(normalizeEntityTerm(form));
}

/** Only the exact phrase is blocked, ignoring a leading article; a known name is never blocked. */
export function isBlockedByNonCharacterRule(form: string, rules: readonly string[], knownNames: readonly string[]): boolean {
  const key = normalizeNonCharacterPhrase(form);
  return rules.some(rule => normalizeNonCharacterPhrase(rule) === key) && !knownNames.some(name => normalizeNonCharacterPhrase(name) === key);
}

/** A form worth offering as an alias: not a pronoun, not any other identity's or world entity's name, and not one word of such a name. */
export function isTeachableForm(form: string, characterId: string, cast: readonly NamedIdentity[], world: readonly WorldName[]): boolean {
  const key = normalizeEntityTerm(form);
  if (!key || isPronounForm(form) || isWordOfAnotherName(form, characterId, cast, world)) return false;
  const taken = (names: readonly string[]) => names.some(name => normalizeEntityTerm(name) === key);
  return !cast.some(identity => identity.characterId !== characterId && taken(identity.names))
    && !world.some(entity => entity.characterId !== characterId && taken(entity.names));
}

const suggestionRank = { exact_name: 0, learned_alias: 1, proposed: 2, name_part: 3 } as const satisfies Record<CastIdentitySuggestion["targets"][number]["reason"], number>;

/**
 * Who a form under review probably is. Ignored and removed characters are never targets, but with world names they still
 * make a name ambiguous, and an ambiguous form gets no answer. A passage whose match was undone gets none either, and the
 * character it was undone from is no target: accepting every suggestion must not redo an undo.
 */
export function suggestCastIdentity({ undone, ...input }: { form: string; proposedCharacterId: string | null; cast: readonly SuggestibleIdentity[]; world: readonly WorldName[];
  undone?: { characterId: string | undefined } | undefined }): CastIdentitySuggestion {
  const key = normalizeEntityTerm(input.form), isExact = (name: string) => normalizeEntityTerm(name) === key;
  // As in matching, "the" makes a difference only for a plain role word or while somebody has the exact name.
  const needsExact = isGenericPersonPhrase(input.form)
    || [...input.cast.flatMap(({ names, learnedAliases = [] }) => [...names, ...learnedAliases]), ...input.world.flatMap(entity => entity.names)].some(isExact);
  const named = (names: readonly string[] = []) => names.some(name => needsExact ? isExact(name) : nameKeyWithoutThe(name) === nameKeyWithoutThe(input.form));
  const everyName = input.cast.map(({ characterId, names, learnedAliases = [] }) => ({ characterId, names: [...names, ...learnedAliases] }));
  const part = matchPartialName(input.form, everyName, input.world);
  const partOf = part.kind === "unique" ? [part.characterId] : part.kind === "ambiguous" ? part.characterIds : [];
  const matches = input.cast.flatMap(({ characterId, names, learnedAliases, ignored, removed }) => {
    const reason = named(names) ? "exact_name" as const : named(learnedAliases) ? "learned_alias" as const
      : characterId === input.proposedCharacterId ? "proposed" as const : partOf.includes(characterId) ? "name_part" as const : null;
    return reason ? [{ characterId, reason, eligible: !ignored && !removed }] : [];
  }).sort((a, b) => suggestionRank[a.reason] - suggestionRank[b.reason] || (a.characterId < b.characterId ? -1 : 1));
  const targets = matches.filter(match => match.eligible && (!undone || match.characterId !== undone.characterId)).slice(0, 3).map(({ characterId, reason }) => ({ characterId, reason }));
  if (undone) return { answer: null, targets };
  const [best, next] = matches;
  if (!best) {
    const namesakes = input.world.filter(entity => named(entity.names)), namesakeIds = new Set(namesakes.map(entity => entity.entityId));
    const generic = isGenericPersonPhrase(input.form);
    // "Corin" may be someone known only as "Corin Marsh". A role noun inside a name ("Harbour Guard") says nothing.
    const insideName = !generic && (input.cast.some(person => hasToken([...person.names, ...person.learnedAliases ?? []], key))
      || input.world.some(entity => !namesakeIds.has(entity.entityId) && hasToken(entity.names, key)));
    // A represented namesake is in the cast under another name, so a new character would double it.
    if (isPronounForm(input.form) || namesakeIds.size > 1 || namesakes.some(entity => entity.characterId !== undefined) || insideName) return { answer: null, targets };
    return { answer: generic && !namesakes.length ? "not_a_character" : "new_character", targets };
  }
  const worldNamesake = input.world.some(entity => entity.characterId !== best.characterId && named(entity.names));
  // A full name or taught phrase outweighs a shared name part; one taught word and the proposed character do not.
  const sharedPart = best.reason === "learned_alias" ? isWordOfAnotherName(input.form, best.characterId, everyName, input.world)
    : suggestionRank[best.reason] >= suggestionRank.proposed && (part.kind === "ambiguous" || partOf.some(id => id !== best.characterId));
  // Without the exact name, "The lampman" is nobody for sure while an "Old Lampman" exists too.
  const word = nameKeyWithoutThe(input.form);
  const sharedWord = !needsExact && suggestionRank[best.reason] <= suggestionRank.learned_alias && [...everyName, ...input.world].some(other =>
    other.characterId !== best.characterId && other.names.some(name => holdsForm(normalizeEntityTerm(name), word)));
  return { answer: best.eligible && next?.reason !== best.reason && !worldNamesake && !sharedPart && !sharedWord ? "same_as" : null, targets };
}

/** True when the text holds the form as whole words, in any case. */
export function holdsForm(text: string, form: string): boolean {
  return wordRegExp(form).test(text);
}

/** The longest full name in the quote, else a name part in it, else the first name. */
export function matchedForm(quote: string, names: readonly string[]): string {
  const inQuote = (value: string) => holdsForm(quote, value);
  const full = names.filter(name => name && inQuote(name)).sort((a, b) => b.length - a.length)[0];
  if (full !== undefined) return full;
  for (const name of names) for (const part of nameParts(name)) if (inQuote(part)) return part;
  return names[0] ?? "";
}
