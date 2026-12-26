import type { IllustrationCastMember } from "../../contracts/src/illustration-cast.js";
import { castFactPronouns } from "./campaign-cast-discovery.js";
import { factSentences, type FactSubject } from "./cast-fact-policy.js";
import { beforeGarment, garmentReader } from "./cast-garment-policy.js";
import { applyOutfitChange, garmentsIn, garmentWord, isPlaceholder, isVagueGarment, materialName, namesClothes, outfitHolds, outfitItem, outfitItems } from "./cast-outfit.js";
import { recordedClothes } from "./illustration-looks.js";

/** What the text model read, in the order of the story. */
export type SceneTexts = Readonly<{ previous: string; earlier: string; passage: string }>;

/** The text model likes to copy the label of the cast list, or a part of it. */
const label = /^\s*(?:(?:is\s+)?(?:now|still|currently)\s+)?(?:(?:(?:is\s+)?wear(?:s|ing)(?:\s+now)?|wore(?:\s+last)?|usually\s+wears|dressed\s+in)\s*:?\s+)?/iu;
/** What the text model says that somebody wears, without its label and without "n/a". */
function answered(wears: string): string {
  const text = wears.replace(label, "").replace(/[\s.;,]+$/u, ""), parts = text.split(/\s*[,;]\s*/u);
  return parts.some(isPlaceholder) ? parts.filter((part) => !isPlaceholder(part)).join(", ") : text;
}
/** The recorded outfit is a list. The words of the text model read better when they name the same garments. */
function phrase(outfit: string, wears: string): string {
  const own = outfitItems(outfit), said = outfitItems(wears);
  return said.length === own.length && own.every((item) => outfitHolds(wears, item)) && said.every((item) => outfitHolds(outfit, item)) ? wears : outfit;
}

/** "You change into a green gown", "Dressed in a green gown, Mara …": nothing of the old outfit stays. The first word of the new one is enough to find it. */
const completeChange = /(?<![\p{L}])(?:chang(?:e|es|ed|ing)\s+(?:(?!into\b)[\p{L}'’-]+\s+){0,6}?into|dress(?:es|ed|ing)?\s+(?:(?:yourself|himself|herself|themselves|themself|warmly|quickly|slowly)\s+)*in)\s+(?:(?:an?|the|your|his|her|their|my|some)\s+)?([\p{L}'’-]+)/giu;

const offVerbs = "(?:(?:takes?|took|taking|pulls?|pulled|pulling|strips?|stripped|stripping|slips?|slipped|slipping|shrugs?|shrugged|shrugging|kicks?|kicked|kicking|throws?|threw|throwing|tugs?|tugged|tugging|peels?|peeled|peeling|tears?|tore|tearing) off"
  + "|(?:changes?|changed|changing|slips?|slipped|slipping|steps?|stepped|stepping|gets?|got|getting|climbs?|climbed|climbing) out of|removes?|removed|removing|sheds?|shedding|discards?|discarded|discarding|hangs?(?: up)?|hung(?: up)?|hanging(?: up)?"
  + "|(?:lays?|laid|laying) aside|leaves?|left|leaving|swaps?|swapped|swapping|exchanges?|exchanged|exchanging|trades?|traded|trading)";
/** Whether a sentence says plainly that a garment comes off. Other words for it count only when the answer leaves the garment out. */
function comesOff(sentence: string, garment: string): boolean {
  const word = garment.replace(/[^\p{L}\p{N}-]/gu, "");
  return Boolean(word) && new RegExp(`(?<!\\p{L})(?:lift|tak|took|pull|pluck|shrug|peel|slid|slip|tug|sweep|swept|snatch)\\p{L}*\\s+${beforeGarment}${word}\\s+(?:up\\s+|away\\s+)?from\\s+(?:his|her|their|your)\\s+(?:own\\s+)?(?:head|hair|neck|shoulders?|hands?|feet|foot|brow)(?!\\p{L})|(?<!\\p{L})(?:${offVerbs}\\s+${beforeGarment}${word}(?!\\p{L})(?!\\s+on\\s*(?:[.,;!]|$))|(?:takes?|took|taking|pulls?|pulled|pulling|kicks?|kicked|tugs?|tugged|strips?|stripped|shrugs?|shrugged|shrugging|slides?|slid|sliding|slips?|slipped|slipping|lifts?|lifted|lifting|peels?|peeled|peeling)\\s+${beforeGarment}${word}\\s+off(?!\\p{L})(?!\\s+(?:the|an?)\\s+(?!shoulder|head)))`, "iu").test(sentence);
}

/** "Plops the hat onto your head", "lifts the hat and plops it onto your head": who does it does not have the hat any more. "Adjusts the hat" and "plops a hat" do not say that. */
function handsOver(sentence: string, garment: string): boolean {
  const word = garment.replace(/[^\p{L}\p{N}-]/gu, "");
  return Boolean(word) && new RegExp(`(?<!\\p{L})(?:put|plac|set|plop|plunk|lay|laid|drap|wrap|lower|drop|press|settl|perch|plant|clap|cram|jam|slip|slid|hang|hung)\\p{L}*\\s+(?:(?:the|his|her|their|your)\\s+(?:[\\p{L}-]+\\s+){0,3}${word}|(?<=(?<!\\p{L})(?:the|his|her|their|your)\\s+(?:[\\p{L}-]+\\s+){0,3}${word}(?:(?!\\s(?:the|an?|another|some)\\s)[^.;:!?]){1,80})(?:it|them))\\s+(?:\\p{L}+\\s+){0,2}(?:on|onto|upon|over|around|about)\\s+(?:your|his|her|their|\\p{Lu}[\\p{L}'’-]*)\\s+(?:own\\s+)?(?:[\\p{L}-]+\\s+)?(?:head|hair|neck|shoulders?|hands?|feet|brow)(?!\\p{L})`, "iu").test(sentence);
}

/** For somebody whose known clothes came off. With only boots, or no word about clothes, an image model could leave them out. */
const PLAIN_CLOTHES = "plain clothes";

/** Clothes that replace the others, when the answer leaves the others out. */
const wholeOutfit = /^(?:gown|dress|robe|suit|uniform|overalls|costume|jumpsuit|kimono|pyjamas|pajamas|nightgown|habit)s?$/iu;

/**
 * What each visible person wears in a picture. The text model finds the garments, but it often gives them to the wrong person or
 * keeps one that came off. So Nexus compares every garment in the answer with the sentences about each person, by the rules of
 * tracking: the last sentence about it decides. Without a sentence, a garment needs the record of this person. Where Nexus cannot
 * tell whom a sentence means, the answer stands if it gives the garment to one person and nothing speaks for another.
 */
export function sceneOutfits(members: readonly IllustrationCastMember[], texts: SceneTexts, worn: ReadonlyMap<string, string>): Map<string, string> {
  const subjects = new Map<string, FactSubject>(members.map((member) => [member.id, { characterId: member.id, names: [member.name, ...member.aliases], pronouns: castFactPronouns(member.pronouns) }]));
  const pointOfViewCharacterId = members.find((member) => member.leads)?.id ?? null;
  const story = [["previous", texts.previous], ["earlier", texts.earlier], ["passage", texts.passage]] as const;
  const readers = new Map<string, ReturnType<typeof garmentReader>>();
  const readerOf = (text: string, who: FactSubject) => {
    const key = `${who.characterId} ${story.findIndex(([, part]) => part === text)}`;
    const reader = readers.get(key) ?? garmentReader(text, who, [...subjects.values()].filter((other) => other !== who), pointOfViewCharacterId);
    readers.set(key, reader);
    return reader;
  };
  const answers = new Map([...worn].map(([id, written]) => [id, answered(written)]));
  const everything = [...answers.values()].flatMap(outfitItems);
  return new Map([...answers].flatMap(([id, wears]) => {
    const member = members.find((candidate) => candidate.id === id), subject = subjects.get(id);
    if (!member || !subject) return [];
    const recorded = recordedClothes(member.look);
    // The record already has what happened in the previous scene.
    const sentences = story.filter(([part, text]) => text && !(part === "previous" && recorded?.current)).flatMap(([, text]) => factSentences(text).map((sentence) => ({ text, quote: sentence.text.trim() })));
    const decide = ({ text, quote }: (typeof sentences)[number], item: string, on: boolean, who = subject) => {
      const decision = readerOf(text, who)({ start: 0, end: text.length }, { quote, item: outfitItem(item) || item, worn: on });
      return decision.kind === "publish" ? "yes" : decision.reason;
    };
    const shows = (sentence: (typeof sentences)[number], item: string, on: boolean) => decide(sentence, item, on) === "yes";
    /** Only this person can have it, as far as the answer, the records and the story say. */
    const nobodyElse = (item: string) => {
      const garment = garmentWord(item), verdicts = garment ? sentences.map((sentence) => decide(sentence, garment, true)).filter((verdict) => verdict !== "item_not_in_quote") : [];
      return verdicts.length > 0 && verdicts.every((verdict) => verdict === "unsupported_subject" || verdict === "ambiguous_subject")
        && members.every((other) => other === member || !outfitHolds(answers.get(other.id) ?? "", item) && !outfitHolds(recordedClothes(other.look)?.text ?? "", item))
        && [...subjects.values()].every((who) => sentences.every((sentence) => !(["it", "them", garment].some((word) => comesOff(sentence.quote, word)) && decide(sentence, garment, false, who) === "yes") && (who === subject || decide(sentence, garment, true, who) !== "yes")));
    };
    /** Whether the story leaves this garment on (true) or off (false), or says nothing about it on this person. */
    const before = recorded?.text ?? null, all = outfitItems(before ?? answers.get(id)!);
    const isOff = (sentence: (typeof sentences)[number], item: string) => comesOff(sentence.quote, garmentWord(item)) && shows(sentence, item, false)
      || handsOver(sentence.quote, garmentWord(item)) && shows(sentence, item, false) && !shows(sentence, item, true);
    const inStory = (item: string) => {
      const whole = all.find((own) => garmentWord(own) === garmentWord(item)) ?? item;
      return item ? sentences.reduce<boolean | null>((last, sentence) => {
        const material = materialName(all, whole, sentence.quote);
        return isOff(sentence, item) || material && isOff(sentence, material) ? false : shows(sentence, item, true) ? true : last;
      }, null) : null;
    };
    const inRecord = (item: string) => before !== null && outfitHolds(before, item);
    /** "Rich emerald fabric" is the gown that the story shows on this person. */
    const withName = (item: string) => {
      const garment = isVagueGarment(item) ? garmentsIn(sentences.map(({ quote }) => quote).join(" ")).find((word) => !inRecord(word) && (inStory(word) || nobodyElse(word))) : undefined;
      return garment ? `${item.slice(0, item.toLowerCase().lastIndexOf(garmentWord(item)))}${garment}` : item;
    };
    const own = outfitItems(wears).map(withName);
    const puts = own.filter((item) => inStory(garmentWord(item)) || !inRecord(item) && nobodyElse(item));
    // A garment that the answer gives to somebody else has to be in the sentence as it stands there.
    for (const item of everything) if (!isVagueGarment(item) && !puts.some((other) => garmentWord(other) === garmentWord(item) || outfitHolds(other, item) || outfitHolds(item, other)) && inStory(item)) puts.push(item);
    const allNew = sentences.some((sentence) => [...sentence.quote.matchAll(completeChange)].some((match) => shows(sentence, match[1]!, true)));
    // After a complete change the old clothes count only when the story shows them again.
    const outfit = allNew && puts.length ? null : before, added = puts.filter((item) => outfit === null || !inRecord(item));
    // Where nothing is known, plain clothes that fit the setting may stay. Those of another person may not.
    const mentioned = (item: string) => sentences.some(({ quote }) => new RegExp(`(?<![\\p{L}\\p{N}])${garmentWord(item).replace(/[^\p{L}\p{N}-]/gu, "")}(?![\\p{L}\\p{N}])`, "iu").test(quote));
    const guessed = own.filter((item) => added.includes(item) || !mentioned(item) && !inRecord(item));
    if (outfit === null) {
      const kept = [...guessed, ...added.filter((item) => !own.includes(item))];
      return [[id, kept.length || before === null ? phrase(kept.join(", "), wears) : before] as const];
    }
    const newOutfit = added.some((item) => wholeOutfit.test(garmentWord(item)));
    const leftOut = (item: string) => own.length > 0 && !own.some((other) => outfitHolds(item, other)) && (newOutfit || sentences.some((sentence) => shows(sentence, garmentWord(item), false)));
    const result = applyOutfitChange(outfit, { all: false, wears: added, tookOff: outfitItems(outfit).filter((item) => inStory(garmentWord(item)) === false || leftOut(item)) });
    if (result.kind === "unchanged") return [[id, phrase(outfit, wears)] as const];
    // "unclear": the last known garment came off. What the person wears now is not known, but it is not that garment.
    const rest = result.kind === "changed" ? result.value : guessed.join(", ");
    return [[id, namesClothes(rest) || !namesClothes(outfit) && rest ? phrase(rest, wears) : [rest, PLAIN_CLOTHES].filter(Boolean).join(", ")] as const];
  }));
}
