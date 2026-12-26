import type { CastClothingChange } from "../../contracts/src/campaign-cast-discovery.js";
import { sentenceOfQuote, type FactSubject } from "./cast-fact-policy.js";
import { beforeGarment, garmentReader } from "./cast-garment-policy.js";

/**
 * An outfit is stored as one text, because the field, its history and the archives hold texts. A model only reports which items
 * came and went, and this module builds the new outfit from the old one. The newest items stand first.
 */
/** `replaces`: a new gown, costume or uniform takes the place of the shirt, trousers or overalls. */
export type OutfitChange = { all: boolean; wears: readonly string[]; tookOff: readonly string[]; replaces?: boolean };
export type OutfitResult = { kind: "changed"; value: string; unclear: boolean } | { kind: "unchanged" } | { kind: "unclear" };

const MAX_ITEMS = 12, MAX_CHARACTERS = 400;
const determiner = /^(?:(?:a|an|the|his|her|their|your|my|its|some|own)\s+)+/iu;
const amount = /^(?:pairs? of|set of)\s+/iu;
const colour = /^(?:black|white|red|blue|green|gr[ae]y|brown|yellow|gold|silver|purple|pink|orange|navy|cream|beige)$/iu;
const describing = /^(?:long|short|heavy|light|thick|thin|soft|rough|old|new|loose|tight|flowing|faded|worn|torn|plain|simple|elegant|warm|woollen|silken|oversized|fitted|tattered|patched|battered|dark|bright|pale|wide|deep|rich|big|large|small|clean|dirty|damp|lacy|silky|formal|(?!stock|legg)\p{L}+ing|(?!twe)\p{L}+ed)$/iu;
/** Words for all clothes at once. Taking them off leaves nothing that a list can name. */
const everything = /^(?:(?:[\p{L}-]+\s+)?(?:clothes|clothing|things|garments)|outfit|everything)$/iu;

/** "The green silk of her gown" is a green silk gown, and "the heavy fabric of his coat" a heavy coat. */
const materialOf = /^(.*?)(?<![\p{L}-])(?:(silk|velvet|wool|linen|leather|cotton|satin|fur|lace|denim|tweed|canvas)|fabric|cloth|material|folds?|weight)\s+of\s+(?:his|her|their|your|its|the|an?)\s+(.+)$/iu;
/** "The pair of old boots" is "old boots" in a list. */
export function outfitItem(text: string): string {
  return text.trim().replace(materialOf, (_all, before: string, material: string | undefined, garment: string) => `${before}${material ? `${material} ` : ""}${garment}`).replace(/^[\s"“”'‘’.,;:]+|[\s"“”‘’.,;:!?]+$/gu, "").replace(determiner, "").replace(amount, "").replace(determiner, "").trim();
}

/** What a model writes when it has no answer. */
const placeholder = /^(?:n\s?[/.]\s?a|none|unknown|unspecified|not (?:applicable|mentioned|specified|described|stated|known|given)|[-–—]+)$/iu;
export const isPlaceholder = (text: string): boolean => placeholder.test(outfitItem(text));

/** The items of an outfit, however a person or a model wrote it. */
export function outfitItems(outfit: string): string[] {
  const items: string[] = [];
  let pending = "";
  for (const part of outfit.split(/\s*(?:[,;\n]|\.\s|(?<![\p{L}-])(?:and|over|under|beneath|underneath|plus)(?![\p{L}-]))\s*/iu)) {
    const item = outfitItem(part);
    if (!item || placeholder.test(item)) continue;
    // "A black and white shirt" is one item.
    if (colour.test(item)) { pending += `${item} and `; continue; }
    // "A long, flowing gown" is one item as well.
    if (describing.test(item)) { pending += `${item} `; continue; }
    items.push(pending + item); pending = "";
  }
  if (pending) items.push(pending.replace(/ (?:and )?$/u, ""));
  return items;
}

const words = (item: string) => item.toLocaleLowerCase().replace(/[’']s\b/gu, "").split(/[^\p{L}\p{N}-]+/u).filter(Boolean);
/** The garment itself: "coat" in "a long coat with brass buttons". */
export function garmentWord(item: string): string {
  return words(outfitItem(item).split(/\s(?:with|of|from|in|for|that|which)\s/iu)[0]!).at(-1) ?? "";
}
const plural = (word: string) => word.replace(/(?:(?<=[^aeiou]s|x|sh|ch)es|(?<!s)s)$/u, "");
const sameGarment = (a: string, b: string) => plural(garmentWord(a)) === plural(garmentWord(b));
const details = (item: string) => words(outfitItem(item)).filter((word) => plural(word) !== plural(garmentWord(item)));
/** Whether two names can mean one thing: "the coat" and "a brown coat" can, "a red coat" and "a brown coat" cannot. */
function canBeOne(a: string, b: string): boolean {
  if (!sameGarment(a, b)) return false;
  const first = details(a), second = details(b);
  return first.every((word) => second.includes(word)) || second.every((word) => first.includes(word));
}

/** "The wet cloak" that comes off is the long grey cloak in the list. Only another colour says that it is another one. */
function isTheOneWorn(own: string, item: string): boolean {
  return (sameGarment(own, item) || isKindOf(own, item) || isKindOf(item, own)) && sameColour(own, item);
}

/** Stories call a raincoat "the coat" in the next sentence. */
const kinds: Readonly<Record<string, RegExp>> = {
  coat: /^(?:rain|over|great|top|pea|trench|frock|tail)coat$|^(?:oilskin|parka|duster)$/u, dress: /^(?:ball|evening)?gown$|^sundress$/u, gown: /^(?:dress|ballgown)$/u, hat: /^(?:cap|beret|fedora|bonnet|bowler|tricorne?)$/u,
  sweater: /^(?:jumper|pullover)$/u, trouser: /^(?:pant|slack|breeche|jean)$/u, shirt: /^(?:t-|under|sweat|night)?shirt$|^blouse$/u, scarf: /^(?:head|neck)scarf$/u
};
const isKindOf = (item: string, general: string) => { const word = plural(garmentWord(item)); return !/\b(?:dressing|night)[ -]?gown$/iu.test(outfitItem(item)) && word !== plural(garmentWord(general)) && (kinds[plural(garmentWord(general))]?.test(word) ?? false); };
const sameColour = (a: string, b: string) => { const [first, second] = [a, b].map((text) => details(text).filter((word) => colour.test(word))); return !first!.length || !second!.length || first!.some((word) => second!.includes(word)); };
/** Clothes that are worn alone, and what then cannot stay on under them. */
const alone = /^(?:gown|dress|ballgown|sundress|nightgown|costume|uniform|jumpsuit)$/u;
const bodyClothes = /^(?:(?:t-|under|sweat|night)?shirt|tee|blouse|top|sweater|jumper|pullover|hoodie|trouser|pant|slack|breeche|jean|short|legging|skirt|overall|dungaree|gown|dress|ballgown|sundress|nightgown|costume|uniform|jumpsuit)$/u;
/** Whether a description of somebody names clothes. "Short hair" and "a bun on top" do not. */
export const namesClothes = (text: string): boolean => words(text).some((word) => !/^(?:short|top|slack)$|scape$/u.test(word)
  && (bodyClothes.test(plural(word)) || outerwear.test(plural(word)) || /^(?:robe|\p{L}*suit|tunic|toga|kimono|kilt|cardigan|waistcoat|vest|doublet|jerkin|bodice|corset|smock|apron|armou?r|pyjama|pajama|clothe|clothing|outfit)$/u.test(plural(word))));
/** "Rich emerald fabric" names no garment. */
export const isVagueGarment = (item: string) => /^(?:fabric|cloth|material|garment|folds?|layers?|silk|velvet|wool|leather|fur)$/u.test(garmentWord(item));
/** "She shrugs the crimson velvet off" is about the coat, when that is the only velvet that the person wears. "The green velvet" is something else. */
export const materialName = (own: readonly string[], item: string, sentence: string): string | null => {
  const material = /(?<![\p{L}-])(silk|velvet|wool|leather|fur|satin|linen|denim|tweed)(?![\p{L}-])/iu.exec(item)?.[1]?.toLowerCase();
  if (!material || garmentWord(item) === material || own.filter((other) => words(other).includes(material)).length !== 1) return null;
  const named = new RegExp(`(?<![\\p{L}-])((?:[\\p{L}-]+\\s+){1,3}${material})(?=\\s*(?:[,.;:!?—–]|$)|\\s+(?:off|from|and|before|as|while|then|with)(?!\\p{L}))`, "iu").exec(sentence);
  return named && words(named[1]!).every((word) => !colour.test(word) || words(item).includes(word)) ? material : null;
};
const outerwear = /(?:(?<!waist)coat|cloak|cape|jacket|parka|anorak|poncho|shawl)$/u;
/** "Peels off the heavy, waxed fabric" or "the waterproof jacket" is about the raincoat, when that is the only thing of this kind that the person wears. */
const outerGarment = (outfit: string | null, item: string): string => {
  const own = outfitItems(outfit ?? ""), outer = own.filter((other) => outerwear.test(plural(garmentWord(other)))) as [string, ...string[]] | [];
  const isOuter = outerwear.test(plural(garmentWord(item))) && !another.test(item);
  return (isVagueGarment(item) || isOuter) && outer.length === 1 && sameColour(outer[0], item) && !own.some((other) => canBeOne(other, item) || isCalled(other, item)) ? outer[0] : item;
};
/** The garments that a text names, for example "gown" and "dress". */
export const garmentsIn = (text: string): string[] => [...new Set(words(text).filter((word) => bodyClothes.test(plural(word))))];
const isAlone = (item: string) => alone.test(plural(garmentWord(item))) && !/\bdressing[ -]?gown$/iu.test(item);
/** "Pulls the dress over her jeans", and not "a gown that flows over the floor". */
const isOverClothes = (text: string) => [...text.matchAll(/\b(?:over|on top of)\s+(?:the|an?|his|her|their|your)\s+((?:[\p{L}-]+\s+){0,3}[\p{L}-]+)/giu)].some((match) => words(match[1]!).some((word) => bodyClothes.test(plural(word))));
/** "The cloak is gone, replaced by a red jacket", "trades his vest for a clean shirt": the sentence about the new garment says what it replaces. */
const isReplacedIn = (sentence: string, garment: string) => { const word = garmentWord(garment).replace(/[^\p{L}\p{N}-]/gu, "");
  return word !== "" && new RegExp(`(?<!\\p{L})${word}(?!\\p{L})[^.;:!?]{0,60}\\b(?:replaced\\s+(?:by|with)|g(?:ives?|iven|ave)\\s+way\\s+to)\\s|\\b(?:trad|swap|exchang|replac)\\p{L}*\\s+${beforeGarment}${word}\\s+(?:for|with)\\s`, "iu").test(sentence); };
const another = /\b(?:clean|fresh|dry|new|spare|different|second|other)\b/iu;
/** Whether an item of the outfit is what the story calls by a more general word: the raincoat is "the coat", but not "a dry coat". */
const isCalled = (own: string, item: string) => isKindOf(own, item) && sameColour(own, item) && !another.test(item);

/** "A green silk gown" is the long green gown that somebody wears already: the same garment in the same colour, and not "a clean green gown". */
const isStillWorn = (own: string, item: string) => sameGarment(own, item) && [own, item].every((text) => details(text).some((word) => colour.test(word))) && sameColour(own, item) && !another.test(item);

/** Whether the outfit names this item, so that an answer may use its words for something the narration calls by another name. */
export const outfitHolds = (outfit: string, item: string): boolean => outfitItems(outfit).some((own) => canBeOne(own, item) || isCalled(own, item));

/**
 * `unclear` means that the clothes changed and the result is not known. It never guesses, and an outfit never becomes empty:
 * somebody who took off the last item on the list wears something that the story did not name.
 */
export function applyOutfitChange(current: string | null, change: OutfitChange): OutfitResult {
  const before = outfitItems(current ?? "");
  let unclear = false, kept = [...before];
  const gone: string[] = [];
  const added: string[] = [];
  const dressesNew = change.all || change.tookOff.some((item) => everything.test(outfitItem(item)));
  if (dressesNew) kept = [];
  else for (const item of change.tookOff) {
    const exact = kept.filter((own) => canBeOne(own, item)), same = kept.filter((own) => sameGarment(own, item) && isTheOneWorn(own, item)), taken = exact.length ? exact : same.length ? same : kept.filter((own) => isTheOneWorn(own, item));
    // Models name a garment twice when the story takes it off and then hangs it up.
    if (!taken.length && gone.some((own) => canBeOne(own, item) || isTheOneWorn(own, item))) continue;
    if (!taken.length || !exact.length && taken.length > 1) { unclear = true; continue; }
    gone.push(...taken);
    kept = kept.filter((own) => !taken.includes(own));
  }
  for (const text of change.wears) {
    // "A long, flowing gown" is one item of a list that commas separate.
    const item = outfitItem(text).replace(/\s*,\s*/gu, " ");
    if (!item || everything.test(item) || added.some((other) => canBeOne(other, item))) continue;
    const at = kept.findIndex((own) => canBeOne(own, item));
    if (at >= 0) { if (details(item).length > details(kept[at]!).length) kept[at] = item; continue; }
    // "The coat" is the raincoat of the list.
    if (kept.some((own) => isCalled(own, item) || isStillWorn(own, item))) continue;
    // Nobody wears two coats: a red one replaces the brown one.
    kept = kept.filter((own) => !sameGarment(own, item) && !isKindOf(own, item) && !isKindOf(item, own));
    // After a complete change, a gown that was known before keeps its better description.
    added.push((dressesNew && before.find((own) => canBeOne(own, item) ? details(own).length > details(item).length : isStillWorn(own, item))) || item);
  }
  // Somebody who comes back in a gown has neither the overalls nor the T-shirt on under it.
  if (change.replaces && added.some(isAlone)) kept = kept.filter((own) => !bodyClothes.test(plural(garmentWord(own))) || change.wears.some((item) => canBeOne(own, item)));
  const items = [...added, ...kept].slice(0, MAX_ITEMS);
  while (items.length > 1 && items.join(", ").length > MAX_CHARACTERS) items.pop();
  if (!items.length || dressesNew && !added.length) return { kind: "unclear" };
  if (items.length === before.length && items.every((item, index) => item === before[index])) return unclear ? { kind: "unclear" } : { kind: "unchanged" };
  return { kind: "changed", value: items.join(", ").slice(0, MAX_CHARACTERS), unclear };
}

/** `unclear`: something about the clothes changed that the new outfit does not show, so nobody should rely on it. */
export type ClothingDecision = { kind: "changed"; value: string; paragraphId: string; quote: string; unclear: boolean }
  | { kind: "unchanged" } | { kind: "unclear" } | { kind: "refused"; reason: string };

/** Checks every reported garment against the story and builds the new outfit from those that pass. */
export function decideClothing(input: { change: CastClothingChange; paragraphs: ReadonlyMap<string, string>; current: string | null;
  subject: FactSubject; others: readonly FactSubject[]; pointOfViewCharacterId: string | null }): ClothingDecision {
  const { paragraphs, current, subject, others, pointOfViewCharacterId } = input, named = (garment: CastClothingChange["wears"][number]) => !isPlaceholder(garment.item);
  const change = { ...input.change, wears: input.change.wears.filter(named), tookOff: input.change.tookOff.filter(named) };
  type Garment = CastClothingChange["wears"][number];
  const reasons: string[] = [], supported: Garment[] = [];
  let missed = false, turn = "";
  const places = new Map<string, { start: number; end: number }>();
  for (const [id, text] of paragraphs) { turn += `${turn && "\n"}${text}`; places.set(id, { start: turn.length - text.length, end: turn.length }); }
  const decide = garmentReader(turn, subject, others, pointOfViewCharacterId);
  const holds = (garment: Garment) => current !== null && outfitHolds(current, garment.item);
  /** Where the turn says it. */
  const position = (garment: Garment) => { const place = places.get(garment.paragraphId); return place === undefined ? -1 : place.start + Math.max(0, paragraphs.get(garment.paragraphId)!.indexOf(garment.quote)); };
  const twice = (garment: Garment, others: readonly Garment[]) => others.filter((other) => canBeOne(other.item, garment.item) || isCalled(other.item, garment.item) || isCalled(garment.item, other.item));
  /** The turn shows the garment on this person before it comes off. */
  const seenOn = (garment: Garment): boolean => twice(garment, change.wears).some((other) => position(other) < position(garment) && read(other, true).kind !== "drop");
  const read = (garment: Garment, worn: boolean) => {
    const place = places.get(garment.paragraphId);
    return place === undefined ? { kind: "drop" as const, reason: "quote_not_in_source" }
      : decide(place, { quote: garment.quote, item: outfitItem(garment.item) || garment.item, worn, seenOn: !worn && seenOn(garment), ...(holds(garment) ? { alsoCalled: garmentWord(garment.item) } : {}) });
  };
  const judge = (garments: readonly Garment[], worn: boolean) => garments.filter((garment) => {
    const decision = read(garment, worn);
    // "review": the story does not say whom it means, and nothing speaks against the answer.
    if (decision.kind !== "drop") { supported.push(garment); return true; }
    reasons.push(decision.reason);
    // What the person already wears needs no proof. Anything else that is refused may be a part of the change that is missing now.
    if (!worn || !holds(garment)) missed = true;
    return false;
  });
  // A garment in both lists: what the turn says last counts. In one sentence it is still on, because somebody who loosens a tie did not take it off.
  const cameOff = (garment: Garment, taken: readonly Garment[]) => twice(garment, taken).some((other) => position(other) > position(garment));
  // A plan, or somebody else's coat, takes nothing off.
  const shownOff = change.tookOff.filter((garment) => read(garment, false).kind !== "drop"), offAgain = change.wears.filter((garment) => cameOff(garment, shownOff));
  const worn = judge(change.wears.filter((garment) => !offAgain.includes(garment)), true), wears = worn.map((garment) => garment.item);
  // The answer says that a new garment came off again, and the story does not show it.
  if (worn.some((garment) => !holds(garment) && cameOff(garment, change.tookOff))) missed = true;
  // What came and went within the turn leaves the outfit as it was.
  const tookOff = judge(change.tookOff.filter((garment) => { const both = twice(garment, [...worn, ...offAgain]); return !both.length || both.every((other) => offAgain.includes(other)) && holds(garment); }), false).map((garment) => garment.item);
  if (!supported.length && offAgain.length) return { kind: "unchanged" };
  if (!supported.length) return { kind: "refused", reason: reasons[0] ?? "nothing_reported" };
  const said = worn.map((garment) => ({ item: garment.item, sentence: sentenceOfQuote(paragraphs.get(garment.paragraphId) ?? "", garment.quote) ?? garment.quote }));
  // Models leave out what comes off when the new garment is in the same sentence.
  const reported = [...change.wears, ...change.tookOff], replaced = outfitItems(current ?? "").filter((own) => !reported.some((garment) => canBeOne(own, garment.item) || isCalled(own, garment.item)) && said.some(({ sentence }) => isReplacedIn(sentence, own)));
  const layered = said.some(({ item, sentence }) => isAlone(item) && isOverClothes(sentence.slice(sentence.toLowerCase().indexOf(garmentWord(item)))));
  const result = applyOutfitChange(current, { all: change.whole, wears, tookOff: [...tookOff.map((item) => outerGarment(current, item)), ...replaced], replaces: !layered });
  if (result.kind === "changed") return { ...result, unclear: result.unclear || missed, paragraphId: supported[0]!.paragraphId, quote: supported[0]!.quote };
  return result.kind === "unchanged" && missed ? { kind: "unclear" } : result;
}
