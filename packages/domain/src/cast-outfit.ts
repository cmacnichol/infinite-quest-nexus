import type { CastClothingChange } from "../../contracts/src/campaign-cast-discovery.js";
import { decideGarmentV3, type FactSubject } from "./cast-fact-policy.js";

/**
 * An outfit is stored as one text, because the field, its history and the archives hold texts. A model only reports which items
 * came and went, and this module builds the new outfit from the old one. The newest items stand first.
 */
export type OutfitChange = { all: boolean; wears: readonly string[]; tookOff: readonly string[] };
export type OutfitResult = { kind: "changed"; value: string; unclear: boolean } | { kind: "unchanged" } | { kind: "unclear" };

const MAX_ITEMS = 12, MAX_CHARACTERS = 400;
const determiner = /^(?:(?:a|an|the|his|her|their|your|my|its|some|own)\s+)+/iu;
const amount = /^(?:pairs? of|set of)\s+/iu;
const colour = /^(?:black|white|red|blue|green|gr[ae]y|brown|yellow|gold|silver|purple|pink|orange|navy|cream|beige)$/iu;
/** Words for all clothes at once. Taking them off leaves nothing that a list can name. */
const everything = /^(?:(?:[\p{L}-]+\s+)?(?:clothes|clothing|things|garments)|outfit|everything)$/iu;

/** "The pair of old boots" is "old boots" in a list. */
export function outfitItem(text: string): string {
  return text.trim().replace(/^[\s"“”'‘’.,;:]+|[\s"“”‘’.,;:!?]+$/gu, "").replace(determiner, "").replace(amount, "").replace(determiner, "").trim();
}

/** The items of an outfit, however a person or a model wrote it. */
export function outfitItems(outfit: string): string[] {
  const items: string[] = [];
  let pending = "";
  for (const part of outfit.split(/\s*(?:[,;\n]|\.\s|(?<![\p{L}-])(?:and|over|under|beneath|underneath|plus)(?![\p{L}-]))\s*/iu)) {
    const item = outfitItem(part);
    if (!item) continue;
    // "A black and white shirt" is one item.
    if (colour.test(item)) { pending += `${item} and `; continue; }
    items.push(pending + item); pending = "";
  }
  if (pending) items.push(pending.replace(/ and $/u, ""));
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
  const [first, second] = [own, item].map((text) => details(text).filter((word) => colour.test(word)));
  return sameGarment(own, item) && (!first!.length || !second!.length || first!.some((word) => second!.includes(word)));
}

/** Whether the outfit names this item, so that an answer may use its words for something the narration calls by another name. */
export const outfitHolds = (outfit: string, item: string): boolean => outfitItems(outfit).some((own) => canBeOne(own, item));

/**
 * `unclear` means that the clothes changed and the result is not known. It never guesses, and an outfit never becomes empty:
 * somebody who took off the last item on the list wears something that the story did not name.
 */
export function applyOutfitChange(current: string | null, change: OutfitChange): OutfitResult {
  const before = outfitItems(current ?? "");
  let unclear = false, kept = [...before];
  const added: string[] = [];
  const dressesNew = change.all || change.tookOff.some((item) => everything.test(outfitItem(item)));
  if (dressesNew) kept = [];
  else for (const item of change.tookOff) {
    const exact = kept.filter((own) => canBeOne(own, item)), taken = exact.length ? exact : kept.filter((own) => isTheOneWorn(own, item));
    if (!taken.length || !exact.length && taken.length > 1) { unclear = true; continue; }
    kept = kept.filter((own) => !taken.includes(own));
  }
  for (const text of change.wears) {
    const item = outfitItem(text);
    if (!item || everything.test(item) || added.some((other) => canBeOne(other, item))) continue;
    const at = kept.findIndex((own) => canBeOne(own, item));
    if (at >= 0) { if (details(item).length > details(kept[at]!).length) kept[at] = item; continue; }
    // Nobody wears two coats: a red one replaces the brown one.
    kept = kept.filter((own) => !sameGarment(own, item));
    added.push(item);
  }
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
  const { change, paragraphs, current, subject, others, pointOfViewCharacterId } = input;
  const reasons: string[] = [], supported: CastClothingChange["wears"] = [];
  let missed = false;
  const judge = (garments: CastClothingChange["wears"], worn: boolean) => garments.filter((garment) => {
    const paragraph = paragraphs.get(garment.paragraphId), known = current !== null && outfitHolds(current, garment.item);
    const decision = paragraph === undefined ? { kind: "drop" as const, reason: "quote_not_in_source" }
      : decideGarmentV3({ paragraph, quote: garment.quote, item: outfitItem(garment.item) || garment.item, worn, subject, others, pointOfViewCharacterId, ...(known ? { alsoCalled: garmentWord(garment.item) } : {}) });
    if (decision.kind === "publish") { supported.push(garment); return true; }
    reasons.push(decision.reason);
    // What the person already wears needs no proof. Anything else that is refused may be a part of the change that is missing now.
    if (!worn || !known) missed = true;
    return false;
  }).map((garment) => garment.item);
  const wears = judge(change.wears, true);
  // A garment in both lists is still on: somebody who loosens a tie did not take it off.
  const tookOff = judge(change.tookOff.filter((garment) => !change.wears.some((other) => canBeOne(other.item, garment.item))), false);
  if (!supported.length) return { kind: "refused", reason: reasons[0] ?? "nothing_reported" };
  const result = applyOutfitChange(current, { all: change.change === "all", wears, tookOff });
  if (result.kind === "changed") return { ...result, unclear: result.unclear || missed, paragraphId: supported[0]!.paragraphId, quote: supported[0]!.quote };
  return result.kind === "unchanged" && missed ? { kind: "unclear" } : result;
}
