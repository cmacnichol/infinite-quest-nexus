import type { CastCharacter } from "../../contracts/src/campaign-cast.js";
import { MAX_ILLUSTRATION_CAST_MEMBERS, type IllustrationCast, type IllustrationCastMember, type IllustrationDescribedPerson } from "../../contracts/src/illustration-cast.js";
import type { CharacterProfile } from "../../contracts/src/world-library.js";
import { findCastMentions, sentenceInitial } from "./campaign-cast-mentions.js";
import { hasToken, nameParts, partInOtherName, partStandsAlone } from "./campaign-cast-name-matching.js";
import { garmentWord, namesClothes, outfitItems } from "./cast-outfit.js";
import { projectCastName } from "./character-fiction-authority.js";
import { normalizeEntityTerm } from "./entity-references.js";
import { directIllustrationPassage, PEOPLE_HEADING } from "./illustrations.js";
import { sceneOutfits, type SceneTexts } from "./illustration-clothes.js";
import { CLOTHES_LABELS, completeLook, genderWord, personNoun } from "./illustration-looks.js";
import { castCharacterAuthority } from "./point-of-view-authority.js";
import { truncateAtBoundary } from "./text.js";
import { characterAppearanceEntries, effectiveCampaignCharacter, type AppearanceEntry } from "./world-characters.js";

/** Someone a passage may show, before it is known which passage that is. */
export type IllustrationCastPerson = Omit<IllustrationCastMember, "id" | "named"> & Readonly<{
  /** The cast row the name search uses. Null for a Starting Character without one. */
  character: CastCharacter | null;
}>;

/** Long enough for a full description in a cast list. */
const LIST_LOOK_CHARACTERS = 600;
/** An image prompt has room for several people only when each one stays short. */
const PROMPT_LOOK_CHARACTERS = 300;
const PROMPT_CLOTHES_CHARACTERS = 140;
const DIRECT_PEOPLE = 4;
/** What makes a person recognizable comes first, because a long description is cut at the end. */
const LOOK_ORDER: readonly AppearanceEntry["field"][] = ["apparentAge", "genderPresentation", "ancestryOrSpecies", "build", "skinOrComplexion",
  "hair", "eyes", "clothing", "distinguishingFeatures", "otherVisualDetails", "equipmentAndAccessories", "face"];

/** One line of fiction without game notation and without the brackets that mark a cast id. Empty when no fiction is left. */
function plain(value: unknown, limit: number): string {
  const text = projectCastName(typeof value === "string" ? value : "", 4_000).replace(/[[\]]/gu, "")
    .replace(/\s+(?=[,;.])/gu, "").replace(/\s+/gu, " ").trim();
  return truncateAtBoundary(text, limit).replace(/[\s.;,:]+$/u, "");
}

/** The parts that fit, in order. A part that is too long gives way to a shorter one after it. */
function joinWithin(parts: readonly string[], limit: number): string {
  let joined = "";
  for (const part of parts) {
    const next = joined ? `${joined}; ${part}` : part;
    if (part && next.length <= limit) joined = next;
  }
  return joined;
}

function shorten(look: string, limit: number): string {
  if (look.length <= limit) return look;
  const cut = look.lastIndexOf("; ", limit);
  return cut > 0 ? look.slice(0, cut) : plain(look, limit);
}

/**
 * The recorded clothes of someone. `current`: nothing that happened since can have changed them.
 * `late`: they come from the pictured turn itself, so the usual clothes say more about how it began.
 */
export type IllustrationClothes = Readonly<{ text: string; current: boolean; late?: boolean }>;

/** What can be seen of someone. The recorded situation wins over the usual clothing. */
function describeLook(profile: CharacterProfile | null, guidance: string, situation: CastCharacter["profile"], clothes: IllustrationClothes | null): string {
  const worn = plain(clothes?.text, PROMPT_CLOTHES_CHARACTERS + 20), condition = plain(situation["state.condition"], 120);
  const entries = profile ? characterAppearanceEntries(profile) : [];
  const parts = LOOK_ORDER.flatMap((field) => {
    if (field === "clothing" && worn && !(clothes!.late && plain(entries.find((candidate) => candidate.field === field)?.value, 160))) return [`${clothes!.current ? CLOTHES_LABELS.current : CLOTHES_LABELS.older}: ${worn}`];
    const entry = entries.find((candidate) => candidate.field === field);
    const value = entry && plain(entry.value, field === "otherVisualDetails" ? 300 : 160);
    return value ? [`${entry.shortLabel}: ${value}`] : [];
  });
  if (!profile && guidance) parts.unshift(`description: ${plain(guidance, 400)}`);
  return joinWithin([...parts, condition ? `condition: ${condition}` : ""], LIST_LOOK_CHARACTERS);
}

const recordedNow = (person: CastCharacter | null): IllustrationClothes | null => person?.profile["state.clothing"] ? { text: person.profile["state.clothing"], current: true } : null;
const spellings = (character: CastCharacter) => [...character.aliases, ...(character.learnedAliases ?? []).map((entry) => entry.alias)];

function names(name: string, aliases: readonly string[]) {
  const shown = plain(name, 200) || "Unnamed character";
  return { name: shown, aliases: [...new Set(aliases.map((alias) => plain(alias, 200)))].filter((alias) => alias && alias !== shown).slice(0, 40) };
}

/** Someone from the cast, as they looked at that point in the story. */
export function illustrationCastPerson(character: CastCharacter, then: CastCharacter | null, leads: boolean, clothes = recordedNow(then ?? character)): IllustrationCastPerson {
  const profileOf = (person: CastCharacter | null) => person && castCharacterAuthority(person).profile;
  const earlier = profileOf(then), current = profileOf(character);
  // An appearance first written later is better than none.
  const profile = earlier && characterAppearanceEntries(earlier).length ? earlier : current;
  return {
    character, characterId: character.id, leads, ...names(character.name, spellings(character)),
    pronouns: plain(current?.identity.pronouns, 100),
    look: describeLook(profile, "", (then ?? character).profile, clothes)
  };
}

/** The Starting Character keeps lasting features in the campaign's own profile. The cast row has only the situation. */
export function illustrationStartingPerson(
  campaignProfile: unknown, snapshot: unknown, character: CastCharacter | null, then: CastCharacter | null, leads: boolean, clothes = recordedNow(then ?? character),
): IllustrationCastPerson {
  const effective = effectiveCampaignCharacter(campaignProfile, snapshot);
  return {
    character, characterId: character?.id ?? null, leads,
    ...names(effective.name || character?.name || "", [...effective.profile?.identity.aliases ?? [], ...character ? spellings(character) : []]),
    pronouns: plain(effective.profile?.identity.pronouns, 100),
    look: describeLook(effective.profile, effective.legacyGuidance, (then ?? character)?.profile ?? {}, clothes)
  };
}

/**
 * Words that can open a sentence without an article, so "Rain falls" and "Will you" do not show that a character of that name is
 * there. Other names, such as Rose, would need "the" to mean the ordinary word.
 */
const SENTENCE_OPENERS = new Set(["hope", "grace", "faith", "joy", "mercy", "patience", "prudence", "charity", "will", "may", "june", "april",
  "august", "dawn", "summer", "autumn", "winter", "sky", "storm", "rain", "river", "stone", "ash", "forest", "amber", "honey", "art", "mark",
  "chase", "bear", "rich", "sunny", "frank", "earnest", "noble", "young"]);

/**
 * A story gives a full name once and then says "Marian". Such a part of a name counts when nobody else has it and the text
 * does not use it in a longer name, other than the person's own. The leader is "you" in the text, but the text model may
 * still answer with the first name.
 */
function withNameParts(people: readonly IllustrationCastPerson[], text: string): IllustrationCastPerson[] {
  return people.map((person) => {
    const others = people.filter((other) => other !== person).flatMap((other) => [other.name, ...other.aliases]);
    const own = [person.name, ...person.aliases];
    const rest = own.filter((name) => /\s/u.test(name)).reduce((left, name) => left.replace(wholeWord(name), ","), text);
    const parts = nameParts(person.name).filter((part, index) => !person.aliases.includes(part) && !hasToken(others, normalizeEntityTerm(part))
      && (!partInOtherName(text, part, own) && partStandsAlone(rest, part) || person.leads && index === 0));
    return parts.length ? { ...person, aliases: [...person.aliases, ...parts].slice(0, 41),
      character: person.character && { ...person.character, aliases: [...person.character.aliases, ...parts] } } : person;
  });
}

/** The leader, everyone the passage names or may name, and then the people just before it, whom the passage may call "she". */
export function selectIllustrationCast(everyone: readonly IllustrationCastPerson[], passage: string, before: string): IllustrationCast {
  const people = withNameParts(everyone, `${before}\n\n${passage}`);
  const leader = people.find((person) => person.leads);
  const characters = people.flatMap((person) => person.character ? [person.character] : []);
  // The search leaves out the leader. An empty id would stand for the Starting Character, who can be a bystander here.
  const mentioned = (text: string) => [...new Set(findCastMentions({ paragraphs: [{ id: "passage", text }] }, characters, leader?.characterId, { atSentenceStart: true })
    .map((mention) => mention.characterId))].flatMap((id) => people.find((person) => person.characterId === id) ?? []);
  const inPassage = mentioned(passage), named = inPassage.filter((person) => findName(person, passage));
  const chosen = [...new Set([...leader ? [leader] : [], ...inPassage, ...mentioned(before)])].slice(0, MAX_ILLUSTRATION_CAST_MEMBERS);
  return {
    version: 1, visible: null,
    members: chosen.map(({ character: _character, ...person }, index) => ({ id: `C${index + 1}`, ...person, named: named.some((other) => other.characterId === person.characterId) }))
  };
}

/** Whom a finished description shows, for the request that makes a picture from it. */
export function illustrationDescribedPeople(cast: IllustrationCast): IllustrationDescribedPerson[] {
  return (cast.visible ?? []).flatMap(({ id, look }) => {
    const member = cast.members.find((candidate) => candidate.id === id);
    return member ? [{ characterId: member.characterId, look }] : [];
  });
}

/** The way back. Only the words come from the request; who somebody is comes from the campaign, and strangers are left out. */
export function describedIllustrationCast(people: readonly IllustrationCastPerson[], described: readonly IllustrationDescribedPerson[]): IllustrationCast {
  const members = [...new Map(described.map((entry) => [entry.characterId, entry.look]))].flatMap(([characterId, look], index) => {
    const person = people.find((candidate) => candidate.characterId === characterId);
    if (!person) return [];
    const { character: _character, ...member } = person;
    return [{ id: `C${index + 1}`, ...member, named: false, look }];
  });
  return { version: 1, members, visible: members.map(({ id, look }) => ({ id, look })) };
}

/** What the text model reads about the people. */
export function illustrationCastList(cast: IllustrationCast): string {
  return cast.members.map((member) => [
    `[${member.id}] ${member.name}${member.aliases.length ? `, also called ${member.aliases.slice(0, 4).join(", ")}` : ""}.`,
    member.leads ? "Leads this turn: \"you\" or \"I\" in the passage." : member.named ? "" : "Not clearly named in this passage, but may be there.",
    member.pronouns ? `Pronouns: ${member.pronouns}.` : "",
    member.look ? `${capitalized(member.look)}.` : "No recorded look; use only what the passage says."
  ].filter(Boolean).join(" ")).join("\n");
}

const capitalized = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const uncapitalized = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const promptLook = (member: IllustrationCastMember) => shorten(member.look, PROMPT_LOOK_CHARACTERS);
/** Someone without a recorded look still has a gender when the pronouns say it. */
const recordedLook = (member: IllustrationCastMember) => {
  const word = member.look ? null : genderWord(member);
  return word ? `a ${word}` : promptLook(member);
};
const visibleEntries = (members: readonly IllustrationCastMember[]) => members.map((member) => ({ id: member.id, look: promptLook(member) }));

/** The gender of someone for whom only the pronouns say it. They are not a part of the look. */
const saysGender = (member: IllustrationCastMember) => {
  const word = /(?:^|; )gender presentation: /u.test(member.look) ? null : genderWord(member);
  return word ? `${word}; ` : "";
};

/** One line for each person, for a prompt that uses their names. People without a recorded look would only add a name. */
function peopleLines(members: readonly IllustrationCastMember[], text: string): string {
  const called = leaderWord(text);
  return members.filter((member) => member.look).map((member) =>
    `${member.name}${member.leads && called ? ` ("${called}" in the passage)` : ""}: ${saysGender(member)}${promptLook(member)}.`).join("\n");
}

/** Without a text model, the leader and the people whom the shown part of the passage names are taken to be in the picture. */
export function directIllustrationCast(cast: IllustrationCast, passage: string): { cast: IllustrationCast; people: string } {
  const shown = directIllustrationPassage(passage);
  const members = cast.members.filter((member) => member.leads || member.named && findName(member, shown)).slice(0, DIRECT_PEOPLE);
  return { cast: { ...cast, visible: visibleEntries(members) }, people: peopleLines(members, shown) };
}

export type IllustrationSceneAnswer = Readonly<{
  prompt: string;
  /** Absent when the answer has no list, for example with a prompt the user wrote before cast lists. */
  characters?: ReadonlyArray<Readonly<{ id: string; look: string; wears?: string }>>;
}>;

const bareId = (id: string) => id.replace(/[[\]\s]/gu, "").toUpperCase();
const WEARING = ", wearing ";
const CAST_ID = /\[\s*(c\d+)\s*\]/giu;
/** The instruction asks for the number of visible people at the start: "Medium shot, two people." */
const PEOPLE_COUNT = /(?<![\p{L}\p{N}])(one|two|three|four|five|six|seven|eight|[1-8])\s+(?:visible\s+)?(?:people|persons?|figures?)(?![\p{L}])/iu;
const COUNTS = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
function statedPeople(scene: string): number | null {
  const count = PEOPLE_COUNT.exec(scene.slice(0, 160))?.[1]?.toLowerCase();
  return count === undefined ? null : Number(count) || COUNTS.indexOf(count) + 1;
}
/** "[C1, C2]", "(C1)" and "[C1 and C2]". */
const GROUPED_IDS = /[[(]\s*(c\d+(?:(?:\s*[,;/&]\s*|\s+)(?:and\s+)?c\d+)*)\s*[\])]/giu;
const BARE_ID = /(?<![\p{L}\p{N}_[])C\d+(?![\p{L}\p{N}_\]])/gu;

/** Writes every id as "[C1]". Models do not always keep the brackets. Text that only looks like an id stays, unless it has square brackets. */
function withMarkedIds(text: string, known: (id: string) => boolean): string {
  return text.replace(GROUPED_IDS, (token: string, list: string) => {
    const ids = list.match(/c\d+/giu)!.map((id) => id.toUpperCase());
    if (!token.startsWith("[") && !ids.some(known)) return token;
    const marked = ids.map((id) => `[${id}]`), last = marked.pop()!;
    return marked.length ? `${marked.join(", ")} and ${last}` : last;
  }).replace(BARE_ID, (id) => known(id) ? `[${id}]` : id);
}

/** Speech, which has a "you" and an "I" of its own, or a word for the leader. "I" can also be the number of a king or a chapter. */
const SPEECH_OR_LEADER = new RegExp([
  "(?<!\\d)\"[^\"\\n]*\"|“[^”]*”",
  "\\b(?:([Yy]ou(?:rself)?|[Mm]e|[Mm]yself)|([Yy]ours?|[Mm]y|[Mm]ine))\\b",
  "(?<!\\b(?:War|Part|Act|Chapter|Book|Volume|Type|Phase|Mark|(?:King|Queen|Emperor|Empress|Pope)\\s\\p{Lu}\\p{L}*)\\s)\\b(I)\\b(?=['’]|\\s+\\p{Ll})"
].join("|"), "gu");

/** How a text speaks of the person who leads the turn: "you", "I", or null when it does not. Speech does not count. */
export function leaderWord(text: string): "you" | "I" | null {
  for (const [, person, possessive, first] of text.matchAll(SPEECH_OR_LEADER)) {
    const word = person ?? possessive ?? first;
    if (word) return /^you/iu.test(word) ? "you" : "I";
  }
  return null;
}

/**
 * Writes the leader's id where a scene says "you" or "I" after all. An image model does not know who that is, and the person's
 * look would be added as if it were somebody else. A list that leaves the leader out means a look through their eyes.
 */
function withLeaderId(text: string, leader: IllustrationCastMember, listed: boolean): string {
  const opens = [...text.matchAll(SPEECH_OR_LEADER)].some((match) => (match[1] ?? match[3]) && startsSentence(text, match.index));
  const called = listed || opens ? `[${leader.id}]` : "the viewer";
  return text.replace(SPEECH_OR_LEADER, (token: string, person?: string, possessive?: string, first?: string) => possessive ? `${called}'s` : person ?? first ? called : token)
    .replace(new RegExp(`(${literal(called)})(?:['’](?:re|m)|\\s(?:are|am))\\b`, "gu"), "$1 is").replace(new RegExp(`(${literal(called)})(?:['’]ve|\\shave)\\b`, "gu"), "$1 has");
}

const startsSentence = (text: string, offset: number) => /(?:^|[.!?:]["”’)]*\s+|\n\s*)$/u.test(text.slice(0, offset));

/** A look as a noun phrase that `following` goes on from. The stored form is a list of features and needs a person to belong to. */
function asPerson(look: string, noun: string, following = ""): string {
  if (!look) return "a person";
  // "a lean woman, grey coat's hand" would give the hand to the coat.
  if (!/^(?:an?|the|one)\s/iu.test(look) || /^['’]s\b/u.test(following)) return `a ${noun} (${look})`;
  // A comma closes the description before the sentence goes on.
  return look.charAt(0).toLowerCase() + look.slice(1) + (look.includes(",") && /^\s+[\p{L}\p{N}]/u.test(following) ? "," : "");
}

/**
 * Turns the text model's scene into one an image model can use: every cast id becomes that person's look. Only people from
 * the list that was sent are accepted, so an invented id cannot bring someone else into the picture. `texts` is what the model
 * read, for an instruction that asks for clothes apart from the look: Nexus then decides what each person wears.
 */
export function resolveIllustrationScene(cast: IllustrationCast, answer: IllustrationSceneAnswer, texts?: SceneTexts): { scene: string; cast: IllustrationCast } {
  const members = new Map(cast.members.map((member) => [member.id, member]));
  const visible = new Map<string, string>();
  const nounOf = (member: IllustrationCastMember) => personNoun(member, visible.get(member.id));
  // A model can list somebody twice. The first entry counts.
  const written = [...new Map((answer.characters ?? []).map((entry) => ({ ...entry, id: bareId(entry.id) })).reverse().map((entry) => [entry.id, entry])).values()].reverse();
  const outfits = texts && sceneOutfits(cast.members, texts, new Map(written.map((entry) => [entry.id, plain(entry.wears, PROMPT_CLOTHES_CHARACTERS)])));
  for (const { id, look, wears } of written) {
    const member = members.get(id);
    if (!member || visible.has(id)) continue;
    const outfit = plain(outfits?.get(id), PROMPT_CLOTHES_CHARACTERS), clothes = wears === undefined && namesClothes(look) || outfitNamedIn(look, outfit) ? "" : outfit, limit = PROMPT_LOOK_CHARACTERS - (clothes ? WEARING.length + clothes.length : 0);
    const features = plain(look, limit) || (clothes ? `a ${personNoun(member)}` : "");
    visible.set(id, features ? `${completeLook(features, member, limit)}${clothes && WEARING + uncapitalized(clothes)}` : recordedLook(member));
  }
  const used = new Set<string>(), leader = cast.members.find((member) => member.leads);
  const marked = withMarkedIds(answer.prompt, (id) => members.has(id));
  let scene = (leader ? withLeaderId(marked, leader, !answer.characters?.length || visible.has(leader.id) || marked.includes(`[${leader.id}]`)) : marked).replace(CAST_ID, (token: string, written: string, offset: number, text: string) => {
    const id = written.toUpperCase(), member = members.get(id);
    const following = text.slice(offset + token.length);
    let words = "another person";
    if (member && used.has(id)) words = `the same ${nounOf(member)}`;
    else if (member) {
      used.add(id);
      if (!visible.has(id)) visible.set(id, recordedLook(member));
      words = asPerson(visible.get(id)!, nounOf(member), following);
    }
    return startsSentence(text, offset) ? capitalized(words) : words;
  });

  const unplaced = [...visible].filter(([id, look]) => !used.has(id) && look), stated = statedPeople(answer.prompt);
  let remaining: IllustrationCastMember[] = [], placed = used.size;
  for (const [id, look] of unplaced) {
    const member = members.get(id)!;
    const name = findName(member, scene);
    if (!name) { remaining.push(member); continue; }
    placed++;
    const following = scene.slice(name.index + name[0].length), words = asPerson(look, nounOf(member), following);
    scene = `${scene.slice(0, name.index)}${startsSentence(scene, name.index) ? capitalized(words) : words}${following}`;
  }
  // "Two people", and both have their place: whoever else is on the list has left the scene, or is not in view.
  if (stated !== null && placed >= stated) {
    for (const member of remaining) visible.delete(member.id);
    remaining = [];
  }
  if (remaining.length) scene = `${scene.trim()}\n\nAlso in the scene: ${remaining.map((member) => asPerson(visible.get(member.id)!, nounOf(member))).join("; ")}.`;

  if (!answer.characters && !used.size) {
    // Nothing says who is in the picture, so the leader and the people the scene names are taken to be in it.
    const assumed = cast.members.filter((member) => member.leads || findName(member, scene)).slice(0, DIRECT_PEOPLE);
    const people = peopleLines(assumed, "");
    if (people) scene = `${scene.trim()}\n\n${PEOPLE_HEADING}\n${people}`;
    for (const entry of visibleEntries(assumed)) visible.set(entry.id, entry.look);
  }
  return { scene: scene.trim(), cast: { ...cast, visible: [...visible].map(([id, look]) => ({ id, look })) } };
}

/** The look can name the clothes already. An answer in the older format has no `wears` at all, so there any clothes in the look count, also new ones. */
const outfitNamedIn = (look: string, outfit: string) => outfitItems(outfit).every((item) => wholeWord(garmentWord(item)).test(look.toLocaleLowerCase("en-US")));

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const wholeWord = (term: string) => new RegExp(`(?<![\\p{L}\\p{N}])${literal(term)}(?![\\p{L}\\p{N}])`, "gu");

/** Where a text names someone, the longest spelling first. */
export function findName(person: Pick<IllustrationCastMember, "name" | "aliases">, text: string): RegExpExecArray | undefined {
  return [person.name, ...person.aliases].sort((a, b) => b.length - a.length).map((term) => {
    const opener = SENTENCE_OPENERS.has(term.toLocaleLowerCase("en-US"));
    return [...text.matchAll(wholeWord(term))].find((match) => !opener || !sentenceInitial(text, match.index));
  }).find(Boolean);
}

/** A finished scene without how the people look, so that library matching compares what happens and not who is there. */
export function illustrationSceneWithoutLooks(scene: string, cast: IllustrationCast | null): string {
  const looks = [...cast?.visible ?? [], ...visibleEntries(cast?.members ?? [])].map((entry) => entry.look).filter(Boolean);
  const bare = [...new Set(looks)].sort((a, b) => b.length - a.length)
    .reduce((text, look) => text.replace(new RegExp(literal(look), "giu"), " "), scene);
  return bare.trim() ? bare : scene;
}
