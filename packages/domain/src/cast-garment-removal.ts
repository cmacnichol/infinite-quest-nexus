import { factSentences, plain } from "./cast-fact-policy.js";
import { beforeGarment } from "./cast-garment-policy.js";

/** Whether a sentence says in plain words that a garment comes off. Whose garment it is, and whether it happens at all, is for the garment rules. */

const letters = (garment: string) => garment.replace(/[^\p{L}\p{N}-]/gu, "");
/** "His left glove" is not a glove that somebody left. */
const leaves = "(?:leaves?|(?<!(?:the|his|her|their|your|my|its)\\s)left|leaving)";
const offVerbs = "(?:(?:takes?|took|taking|pulls?|pulled|pulling|strips?|stripped|stripping|slips?|slipped|slipping|shrugs?|shrugged|shrugging|kicks?|kicked|kicking|throws?|threw|throwing|tugs?|tugged|tugging|peels?|peeled|peeling|tears?|tore|tearing) off"
  + "|(?:changes?|changed|changing|slips?|slipped|slipping|steps?|stepped|stepping|gets?|got|getting|climbs?|climbed|climbing) out of|removes?|removed|removing|sheds?|shedding|discards?|discarded|discarding|hangs?(?: up)?|hung(?: up)?|hanging(?: up)?"
  + `|(?:lays?|laid|laying) aside|${leaves}|swaps?|swapped|swapping|exchanges?|exchanged|exchanging|trades?|traded|trading)`;
/** For pictures, where the answer of the text model speaks as well. */
export function comesOff(sentence: string, garment: string): boolean {
  const word = letters(garment);
  return Boolean(word) && new RegExp(`(?<!\\p{L})(?:lift|tak|took|pull|pluck|shrug|peel|slid|slip|tug|sweep|swept|snatch)\\p{L}*\\s+${beforeGarment}${word}\\s+(?:up\\s+|away\\s+)?from\\s+(?:his|her|their|your)\\s+(?:own\\s+)?(?:head|hair|neck|shoulders?|hands?|feet|foot|brow)(?!\\p{L})|(?<!\\p{L})(?:${offVerbs}\\s+${beforeGarment}${word}(?!\\p{L})(?!\\s+on\\s*(?:[.,;!]|$))|(?:takes?|took|taking|pulls?|pulled|pulling|kicks?|kicked|tugs?|tugged|strips?|stripped|shrugs?|shrugged|shrugging|slides?|slid|sliding|slips?|slipped|slipping|lifts?|lifted|lifting|peels?|peeled|peeling)\\s+${beforeGarment}${word}\\s+off(?!\\p{L})(?!\\s+(?:the|an?)\\s+(?!shoulder|head)))`, "iu").test(sentence);
}

/** "Shrugs out of it, feels the cold against the sweater, and drapes it over his shoulders" is about something else than the sweater: "it" came first, and the sweater is only where the cold is. */
function itCanMean(sentence: string, word: string): boolean {
  const at = sentence.search(new RegExp(`(?<!\\p{L})${word}(?!\\p{L})`, "iu")), before = sentence.slice(0, Math.max(at, 0));
  return at >= 0 && !/(?<!\p{L})(?:it|them)(?!\p{L})/iu.test(before)
    && !/(?<!\p{L})(?:against|on|onto|over|under|beneath|with|like|to|into|beside|behind|near|through)\s+(?:the|his|her|their|your|\p{Lu}[\p{L}-]*['’]s?)\s+(?:[\p{L}-]+,?\s+){0,3}$/iu.test(before);
}

/** "Plops the hat onto your head", "lifts the hat and plops it onto your head": who does it does not have the hat any more. "Adjusts the hat" and "plops a hat" do not say that. */
export function handsOver(sentence: string, garment: string): boolean {
  const word = letters(garment);
  const it = itCanMean(sentence, word) ? `|(?<=(?<!\\p{L})(?:the|his|her|their|your)\\s+(?:[\\p{L}-]+\\s+){0,3}${word}(?:(?!\\s(?:the|an?|another|some)\\s)[^.;:!?]){1,80})(?:it|them)` : "";
  return Boolean(word) && new RegExp(`(?<!\\p{L})(?:put|plac|set|plop|plunk|lay|laid|drap|wrap|lower|drop|press|settl|perch|plant|clap|cram|jam|slip|slid|hang|hung)\\p{L}*\\s+(?:(?:the|his|her|their|your)\\s+(?:[\\p{L}-]+\\s+){0,3}${word}${it})\\s+(?:\\p{L}+\\s+){0,2}(?:on|onto|upon|over|around|about)\\s+(?:your|his|her|their|\\p{Lu}[\\p{L}'’-]*)\\s+(?:own\\s+)?(?:[\\p{L}-]+\\s+)?(?:head|hair|neck|shoulders?|hands?|feet|brow)(?!\\p{L})`, "iu").test(sentence);
}

const OWNED = "(?:his|her|their|your|\\p{Lu}[\\p{L}-]*'s?)", BODY = "(?:shoulders?|neck|throat|head|hair|ears?|face|back|chest|waist|hips?|body|hands?|fingers?|wrists?|feet|foot|legs?|torso|frame|forehead|brow|eyes|nose)";
const SELF = "(?:yourself|himself|herself|themself|themselves)";
/** "Removes her coat buttons" and "takes off one of her boots" leave the coat and the boots on. */
const part = "(?!['’\\p{L}\\p{N}-])(?!\\s+(?:sleeves?|collar|cuffs?|hem|buttons?|buckles?|laces|pockets?|lapels?|brim|straps?|strings?|belt|hood|lining|liner|case|box|rack|stand)(?!\\p{L}))";
/** Where people put clothes that they do not wear. */
const PLACE = "(?:box|case|crate|chest|trunk|bag|satchel|pack|backpack|rucksack|suitcase|basket|hamper|bin|drawer|wardrobe|closet|cupboard|locker|shelf|shelves|cubby|hook|peg|nail|hanger|rack|coatrack|stand|post|railing|rail|banister|line|clothesline|chair|armchair|chairback|stool|bench|seat|sofa|couch|settee|bed|bunk|cot|mattress|table|nightstand|desk|counter|worktop|workbench|dresser|mantel|sill|windowsill|ledge|floor|floorboards|boards|deck|ground|grass|sand|rug|carpet|tiles|rock|stone|log|stump|branch|pile|heap|sink|tub|radiator|stove|mannequin|dummy|doorknob|hallstand)";
const STORES = "(?:put(?:s|ting)?|plac(?:es?|ed|ing)|set(?:s|ting)?|l(?:ays?|aid|aying)|h(?:angs?|ung|anging)|drap(?:es?|ed|ing)|toss(?:es|ed|ing)?|throw(?:s|ing)?|threw|fling(?:s|ing)?|flung|sling(?:s|ing)?|slung|drop(?:s|ped|ping)?|fold(?:s|ed|ing)?|stow(?:s|ed|ing)?|pack(?:s|ed|ing)?|return(?:s|ed|ing)?|stuff(?:s|ed|ing)?|shov(?:es?|ed|ing)|settl(?:es?|ed|ing)|nestl(?:es?|ed|ing)|tuck(?:s|ed|ing)?|lower(?:s|ed|ing)?|leav(?:es|ing)|left|let(?:s|ting)?)";
const PULLS = "(?:tak(?:es?|ing)|took|pull(?:s|ed|ing)?|strip(?:s|ped|ping)?|slip(?:s|ped|ping)?|slid(?:es?|ing)?|shrug(?:s|ged|ging)?|kick(?:s|ed|ing)?|throw(?:s|ing)?|threw|tug(?:s|ged|ging)?|peel(?:s|ed|ing)?|tear(?:s|ing)?|tore|toss(?:es|ed|ing)?|eas(?:es?|ed|ing)|yank(?:s|ed|ing)?|whip(?:s|ped|ping)?|sweep(?:s|ing)?|swept|lift(?:s|ed|ing)?|pluck(?:s|ed|ing)?|snatch(?:es|ed|ing)?|work(?:s|ed|ing)?|push(?:es|ed|ing)?|draw(?:s|ing)?|drew)";
const LEAVES = "(?:chang(?:es?|ed|ing)|slip(?:s|ped|ping)?|step(?:s|ped|ping)?|get(?:s|ting)?|got|climb(?:s|ed|ing)?|wriggl(?:es?|ed|ing)|shrug(?:s|ged|ging)?|struggl(?:es?|ed|ing)|eas(?:es?|ed|ing)|strip(?:s|ped|ping)?|peel(?:s|ed|ing)?)";
const DROPS = "(?:slid(?:es?|ing)?|slip(?:s|ped|ping)?|fall(?:s|ing)?|fell|drop(?:s|ped|ping)?|glid(?:es?|ed|ing)|tumbl(?:es?|ed|ing)|pool(?:s|ed|ing)?)";
const quickly = "(?:(?:\\p{L}+ly|back|down|up|over|carefully|neatly|right|safely|once more|again)\\s+)*";
const storedThere = `${quickly}(?:in|into|inside|on|onto|upon|over|across|to|by|beside|near|against|atop)\\s+(?:(?:the|an?|its|one|his|her|their|your|some)\\s+)(?:(?:back|arm|edge|side|foot|end|top|bottom|corner|seat)\\s+of\\s+(?:the|an?|his|her|their|your)\\s+)?(?:(?!of\\s)[\\p{L}'-]+,?\\s+){0,3}?${PLACE}(?!\\p{L})`;
/** "Off the rack" is where it was, and "off her shoulders" is her. */
const offBody = `${quickly}off(?!\\p{L})(?!\\s+(?:the|an?|its|this|that)\\s+(?!(?:\\p{L}+\\s+)?${BODY}(?!\\p{L})))(?!\\s+${OWNED}\\s+(?!(?:[\\p{L}-]+\\s+){0,2}${BODY}(?!\\p{L})))`;
const fromBody = `${quickly}(?:away\\s+)?from\\s+(?:(?:${OWNED}|the)\\s+)(?:[\\p{L}-]+\\s+){0,2}?${BODY}(?!\\p{L})`;
/** Between a garment and "it" nothing else may stand that "it" could mean. */
const nothingElse = "(?:(?!\\s(?:the|an?|another|some|his|her|their|your)\\s)[^.;:!?]){0,80}?";

/**
 * For tracking, where the answer says nothing about the garment. Here the sentence alone has to be enough, so only a garment that the
 * story treats as known counts ("her coat", "the coat"), and "leaves the coat open" or "takes a coat off the rack" do not.
 */
export function plainlyComesOff(sentence: string, garment: string): boolean {
  const word = letters(garment);
  if (!word) return false;
  const named = `(?:the|this|that|both|${OWNED})\\s+(?:own\\s+)?(?:(?!(?:left|right|other|first|second|spare|and|or|then|from|with|in|on|onto|over|under|of|off|out|to)\\s)[\\p{L}'-]+,?\\s+){0,4}?${word}${part}`;
  const it = `(?<=(?<!\\p{L})${named}${nothingElse}\\s)(?:it|them)`;
  const thing = itCanMean(plain(sentence), word) ? `(?:${named}|${it})` : named;
  const patterns = [
    `${PULLS}\\s+(?:back\\s+)?off\\s+${named}(?!\\s+(?:the|its)\\s)`,
    `${LEAVES}\\s+(?:${SELF}\\s+|quickly\\s+|back\\s+)?out\\s+of\\s+${named}`,
    `(?:remov(?:es?|ed|ing)|shed(?:s|ding)?|doff(?:s|ed|ing)?|discard(?:s|ed|ing)?|hang(?:s|ing)?\\s+up|hung\\s+up|lay(?:s|ing)?\\s+aside|laid\\s+aside)\\s+${named}(?!\\s+${quickly}from\\s+(?!${OWNED}\\s+(?:[\\p{L}-]+\\s+){0,2}${BODY}))`,
    `${PULLS}\\s+${thing}\\s+(?:${offBody}|${fromBody})`,
    `${STORES}\\s+${thing}\\s+(?:aside(?!\\p{L})|up\\s+to\\s+dry(?!\\p{L})|(?:(?:${DROPS})\\s+)?${storedThere})`,
    `${named}\\s+${quickly}${DROPS}\\s+(?:down\\s+)?(?:${offBody}|${fromBody}|to\\s+(?:the|his|her|their|your)\\s+(?:floor|ground|feet|deck|boards|floorboards)(?!\\p{L}))`,
    `${named}\\s+(?:is|are|was|were)\\s+gone(?!\\p{L})`,
    // "You fold the straw hat and hand it back to Mara." Only for a garment that this person wears.
    `(?:hand(?:s|ed|ing)?|giv(?:es?|ing)|gave|pass(?:es|ed|ing)?|return(?:s|ed|ing)?)\\s+${thing}\\s+(?:back\\s+|over\\s+)*to\\s+(?:her|him|them|you|\\p{Lu}[\\p{L}'-]+)(?!\\p{L})`,
    // "Your cloak, heavy with rain, is quickly shed and hung on a hook."
    `${named}(?:,(?:(?!\\s(?:the|an?|another|some|his|her|their|your)\\s)[^,.;:!?]){1,60},)?\\s+(?:is|are|was|were|has\\s+been|have\\s+been)\\s+(?:\\p{L}+ly\\s+|soon\\s+)?(?:shed|removed(?!\\s+from)|(?:taken|pulled|stripped|peeled|torn|kicked)\\s+off(?!\\p{L})|hung\\s+up(?!\\p{L})|(?:hung|draped|tossed|thrown|laid)\\s+${storedThere})`
  ];
  return new RegExp(`(?<![\\p{L}\\p{N}])(?:${patterns.join("|")})`, "iu").test(plain(sentence)) || handsOver(plain(sentence), word);
}

const WRAPS = "(?:pull(?:s|ed|ing)?|wrap(?:s|ped|ping)?|draw(?:s|ing)?|drew|drap(?:es?|ed|ing)|settl(?:es?|ed|ing)|sling(?:s|ing)?|slung|throw(?:s|ing)?|threw|swing(?:s|ing)?|swung|tug(?:s|ged|ging)?|slip(?:s|ped|ping)?)";
/**
 * The garment as the sentence names it, when somebody plainly puts it on: "You pull your grey wool cloak tightly around you", "she puts her
 * coat back on". Only their own or a known garment counts. "Pulls the blanket around her" names none, and "pulls the coat around Mara" is about her.
 */
export function plainlyGoesOn(sentence: string, garment: string): string | null {
  const word = letters(garment);
  if (!word) return null;
  const named = `(?:the|${OWNED})\\s+(?:own\\s+)?((?:(?!(?:and|or|then|from|with|in|on|onto|over|under|of|off|out|to|back)\\s)[\\p{L}'-]+,?\\s+){0,4}?${word})${part}`;
  const own = `(?:${SELF}|(?:his|her|their|your)\\s+(?:own\\s+)?(?:[\\p{L}-]+\\s+)?(?:shoulders?|neck|body|head|waist|chest|hips?))(?!\\p{L})`;
  const found = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[
    `(?:don(?:s|ned|ning)?|put(?:s|ting)?\\s+(?:back\\s+)?on|pull(?:s|ed|ing)?\\s+(?:back\\s+)?on|slip(?:s|ped|ping)?\\s+(?:back\\s+)?(?:on|into)|shrug(?:s|ged|ging)?\\s+(?:back\\s+)?(?:on|into))\\s+${named}`,
    `(?:put(?:s|ting)?|pull(?:s|ed|ing)?|slip(?:s|ped|ping)?|shrug(?:s|ged|ging)?)\\s+${named}\\s+(?:back\\s+)?on(?!\\p{L})(?!\\s+(?:the|an?|its|his|her|their|your|top|\\p{Lu}))`,
    // "He picks up his raincoat, slipping it on over his robe."
    `${named}(?:(?!\\s(?:the|an?|another|some)\\s)[^.;:!?]){1,60}?\\s(?:put(?:s|ting)?|pull(?:s|ed|ing)?|slip(?:s|ped|ping)?|shrug(?:s|ged|ging)?|throw(?:s|ing)?|threw)\\s+(?:it|them)\\s+(?:back\\s+)?on(?!\\p{L})(?!\\s+(?:the|an?|its|his|her|their|your|top|\\p{Lu}))`,
    `${WRAPS}\\s+${named}\\s+(?:(?:\\p{L}+ly|back|close|closer|tight|tighter)\\s+)*(?:around|about|over|across)\\s+(?:${own}|you(?!\\p{L})(?=\\s*(?:[,.;!]|and\\b|against\\b|as\\b|$)))`
  ].join("|")})`, "u").exec(plain(sentence));
  return found?.slice(1).find(Boolean) ?? null;
}

/** The sentences of a turn in the order of the story, each with its paragraph. */
export const sentencesOf = (paragraphs: ReadonlyMap<string, string>) => [...paragraphs].flatMap(([paragraphId, text]) => factSentences(text).map((sentence) => ({ paragraphId, quote: sentence.text.trim() })));
