import type { IllustrationCastMember } from "../../contracts/src/illustration-cast.js";
import { castFactPronouns } from "./campaign-cast-discovery.js";
import { decideGarmentV3, factSentences, type FactSubject } from "./cast-fact-policy.js";
import { applyOutfitChange, decideClothing, garmentWord, outfitHolds, outfitItem, outfitItems } from "./cast-outfit.js";
import { recordedClothes } from "./illustration-looks.js";

/** One change of clothes that the text model found, with the sentence that says so. */
export type SceneClothingChange = Readonly<{ id: string; putsOn: readonly string[]; takesOff: readonly string[]; all: boolean; quote: string }>;
/** What the text model read, in the order of the story. */
export type SceneTexts = Readonly<{ previous: string; earlier: string; passage: string }>;

/** The text model likes to copy the label of the cast list, or a part of it. */
const label = /^\s*(?:(?:is\s+)?(?:now|still|currently)\s+)?(?:(?:(?:is\s+)?wear(?:s|ing)(?:\s+now)?|wore(?:\s+last)?|usually\s+wears|dressed\s+in)\s*:?\s+)?/iu;
/** The recorded outfit is a list. The words of the text model read better when they name the same garments. */
function phrase(outfit: string, wears: string): string {
  const own = outfitItems(outfit), said = outfitItems(wears);
  return said.length === own.length && own.every((item) => outfitHolds(wears, item)) && said.every((item) => outfitHolds(outfit, item)) ? wears : outfit;
}

/** It also copies the label in front of a sentence into the quote. */
const quoteLabel = /^\s*(?:previous scene|earlier in this turn|passage)\s*:\s*/iu;
const place = (text: string) => text.replace(/[’‘]/gu, "'").replace(/[“”]/gu, "\"");

/**
 * What each visible person wears in a picture. The text model says who changed what and what everyone wears, and it can give one
 * person the clothes of another. So every garment needs either the record of this person or a sentence of the story about them.
 */
export function sceneOutfits(members: readonly IllustrationCastMember[], texts: SceneTexts, changes: readonly SceneClothingChange[], worn: ReadonlyMap<string, string>): Map<string, string> {
  const subjects = new Map<string, FactSubject>(members.map((member) => [member.id, { characterId: member.id, names: [member.name, ...member.aliases], pronouns: castFactPronouns(member.pronouns) }]));
  const pointOfViewCharacterId = members.find((member) => member.leads)?.id ?? null;
  const story = [["previous", texts.previous], ["earlier", texts.earlier], ["passage", texts.passage]] as const, paragraphs = new Map<string, string>(story);
  const shows = (paragraph: string, quote: string, item: string, on: boolean, subject: FactSubject) => decideGarmentV3({ paragraph, quote, item: outfitItem(item) || item, worn: on, subject,
    others: [...subjects.values()].filter((other) => other !== subject), pointOfViewCharacterId }).kind === "publish";
  const cited = changes.flatMap((change) => {
    const quote = change.quote.replace(quoteLabel, "").trim(), at = story.findLastIndex(([, text]) => quote && place(text).includes(place(quote)));
    return at < 0 ? [] : [{ ...change, quote, part: story[at]![0], at: at * 1e6 + place(story[at]![1]).indexOf(place(quote)) }];
  });
  /** A small model finds the garment and its sentence, and then names the wrong person. The sentence says whose it is. */
  const owned = cited.flatMap((change) => {
    const paragraph = paragraphs.get(change.part)!, parts = new Map<string, { putsOn: string[]; takesOff: string[] }>();
    for (const [items, on] of [[change.putsOn, true], [change.takesOff, false]] as const) for (const item of items) {
      const owners = [...subjects].filter(([, subject]) => shows(paragraph, change.quote, item, on, subject)).map(([id]) => id);
      const id = owners.includes(change.id) || owners.length !== 1 ? change.id : owners[0]!, part = parts.get(id) ?? { putsOn: [], takesOff: [] };
      parts.set(id, part); (on ? part.putsOn : part.takesOff).push(item);
    }
    return [...parts].map(([id, part]) => ({ ...change, id, ...part }));
  }).sort((a, b) => a.at - b.at);

  return new Map([...worn].flatMap(([id, written]) => {
    const wears = written.replace(label, "").replace(/[\s.;,]+$/u, "");
    const member = members.find((candidate) => candidate.id === id), subject = subjects.get(id);
    if (!member || !subject) return [];
    const others = [...subjects.values()].filter((other) => other !== subject), recorded = recordedClothes(member.look);
    // The record already has what happened in the previous scene.
    const read = story.filter(([part, text]) => text && !(part === "previous" && recorded?.current));

    let outfit = recorded?.text ?? null, changed = false;
    // Several entries can come from one sentence, and only together they are the change.
    const own = new Map<number, (typeof owned)[number]>();
    for (const change of owned) if (change.id === id && read.some(([part]) => part === change.part)) {
      const same = own.get(change.at);
      own.set(change.at, same ? { ...change, putsOn: [...same.putsOn, ...change.putsOn], takesOff: [...same.takesOff, ...change.takesOff], all: same.all || change.all } : change);
    }
    for (const { part, quote, putsOn, takesOff, all } of own.values()) {
      const garments = (items: readonly string[]) => items.map((item) => ({ item, paragraphId: part, quote }));
      const decision = decideClothing({ change: { wears: garments(putsOn), tookOff: garments(takesOff), change: all ? "all" : "some" }, paragraphs, current: outfit, subject, others, pointOfViewCharacterId });
      if (decision.kind === "changed") outfit = decision.value;
      // After an unclear one the answer's own words are the better guess.
      if (decision.kind === "changed" || decision.kind === "unchanged") changed = true;
    }
    if (changed && outfit) return [[id, phrase(outfit, wears)] as const];

    // No change that the story confirms. The answer may still know one that its list leaves out.
    const sentences = read.flatMap(([, text]) => factSentences(text).map((sentence) => ({ text, quote: sentence.text.trim() })));
    const about = (item: string, on: boolean) => { const garment = garmentWord(item); return Boolean(garment) && sentences.some(({ text, quote }) => shows(text, quote, garment, on, subject)); };
    const items = outfitItems(wears), known = (item: string) => outfit !== null && outfitHolds(outfit, item);
    const added = items.filter((item) => !known(item) && about(item, true));
    if (outfit === null) {
      // Nothing is recorded, so plain clothes that fit the setting may stay. Those of another person may not.
      const mentioned = (item: string) => sentences.some(({ quote }) => new RegExp(`(?<![\\p{L}\\p{N}])${garmentWord(item).replace(/[^\p{L}\p{N}-]/gu, "")}(?![\\p{L}\\p{N}])`, "iu").test(quote));
      const kept = items.filter((item) => added.includes(item) || !mentioned(item));
      return [[id, phrase(kept.join(", "), wears)] as const];
    }
    const gone = outfitItems(outfit).filter((item) => !items.some((other) => outfitHolds(item, other)) && items.length > 0 && about(item, false));
    const result = applyOutfitChange(outfit, { all: false, wears: added, tookOff: gone });
    return [[id, phrase(result.kind === "changed" ? result.value : outfit, wears)] as const];
  }));
}
