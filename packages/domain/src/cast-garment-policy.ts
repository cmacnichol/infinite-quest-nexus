import { ADVS, clausesOf, escape, factSentences, hearsay, leadPattern, MASK, MENTAL, mentionsIn, plain, quoteRanges, REPORT, speechSpans, word,
  type Clause, type FactDecision, type FactSentence, type FactSubject, type Mention, type Span } from "./cast-fact-policy.js";

/**
 * The garment rules of `outfit_v3`. A model has already read the turn, so no list of garments is needed. The rules look for what speaks
 * against its answer: speech, a question, a plan, a memory, a negation, a garment that is only carried, or another person.
 * They answer "publish" when the text names the person, "review" when it does not say whom it means but nothing speaks for
 * somebody else, and "drop" otherwise.
 */
export type GarmentReport = Readonly<{ paragraph: string; quote: string; item: string; worn: boolean; subject: FactSubject; others: readonly FactSubject[]; pointOfViewCharacterId: string | null;
  /** What the garment may be called instead, when the outfit has it under another name. */ alsoCalled?: string;
  /** For a garment that comes off: the turn showed it on this person before, so somebody else can take it off them. */ seenOn?: boolean;
  /** The rest of the turn around the paragraph. A pronoun can mean somebody of the paragraph before, and a coat can be put on in the next. */ before?: string; after?: string }>;
/** 2: this person. 1: possibly this person. 0: somebody else. */
type Certainty = 0 | 1 | 2;

const PERSON = "(?:you|him|her|them)", SELF = "(?:yourself|himself|herself|themself|themselves|oneself)", OWNER = "(?:your|his|her|their|\\p{Lu}[\\p{L}-]*'s?)";
const BODY = "(?:shoulders|neck|throat|head|hair|ears?|face|back|chest|waist|hips?|body|hands?|fingers?|wrists?|feet|foot|legs?|torso|frame|forehead|brow|eyes|nose|mouth)";
const MOVES = "(?:put(?:s|ting)?|pull(?:s|ed|ing)?|slip(?:s|ped|ping)?|slid(?:es?|ing)?|shrug(?:s|ged|ging)?|throw(?:s|ing)?|threw|tug(?:s|ged|ging)?|draw(?:s|ing)?|drew|eas(?:es?|ed|ing)|sling(?:s|ing)?|slung|drap(?:es?|ed|ing)|wrap(?:s|ped|ping)?"
  + "|settl(?:es?|ed|ing)|work(?:s|ed|ing)?|wriggl(?:es?|ed|ing)|toss(?:es|ed|ing)?|swing(?:s|ing)?|swung|lay(?:s|ing)?|laid|plac(?:es?|ed|ing)|set(?:s|ting)?|jam(?:s|med|ming)?|plop(?:s|ped|ping)?|clap(?:s|ped|ping)?|cram(?:s|med|ming)?|perch(?:es|ed|ing)?|plant(?:s|ed|ing)?|tuck(?:s|ed|ing)?|loop(?:s|ed|ing)?|t(?:ies?|ied|ying)|get(?:s|ting)?|got|lower(?:s|ed|ing)?|fasten(?:s|ed|ing)?)";
const ENTERS = "(?:shrug(?:s|ged|ging)?|slip(?:s|ped|ping)?|slid(?:es?|ing)?|step(?:s|ped|ping)?|climb(?:s|ed|ing)?|get(?:s|ting)?|got|wriggl(?:es?|ed|ing)|eas(?:es?|ed|ing)|struggl(?:es?|ed|ing)|bundl(?:es?|ed|ing)|help(?:s|ed|ing)?|settl(?:es?|ed|ing)|chang(?:es?|ed|ing)|sink(?:s|ing)?|sank|snuggl(?:es?|ed|ing)|burrow(?:s|ed|ing)?|button(?:s|ed|ing)?|zip(?:s|ped|ping)?|duck(?:s|ed|ing)?)";
const CLOSES = "(?:button(?:s|ed|ing)?|zip(?:s|ped|ping)?|fasten(?:s|ed|ing)?|buckl(?:es?|ed|ing)|lac(?:es?|ed|ing)|t(?:ies?|ied|ying)|belt(?:s|ed|ing)?|cinch(?:es|ed|ing)?|strap(?:s|ped|ping)?|clasp(?:s|ed|ing)?|pin(?:s|ned|ning)?|do(?:es|ing)? up|did up|clos(?:es?|ed|ing)|secur(?:es?|ed|ing)|adjust(?:s|ed|ing)?|straighten(?:s|ed|ing)?)";
const WEARS = "(?:wear(?:s|ing)?|wore|don(?:s|ned|ning)?)";
const FASTENING = "(?:buttons?|toggles?|clasps?|zips?|zipper|laces|collar|belt|straps?|buckles?|fastenings?|fasteners?|ties|cords?|hood|cuffs?|lapels?|sleeves?)";
const QUICKLY = "(?:(?:[\\p{L}]+ly|back|up|down|low|high|tight|close|snug|once more|again|right|straight)\\s+)*";

const article = "(?:an?|the|this|that|your|his|her|their|its|my|both)";
/** What may stand between the verb and the garment: "takes off [her heavy winter] coat", but not "hangs the lamp beside her coat". */
export const beforeGarment = `(?:${article}\\s+)?(?:(?!(?:${article}|and|or|but|then|for|into|in|with|to|at|by|from|while|as|on|onto|upon|over|under|beside|near|next|behind|before|after|around|against|between|through|of|off|out|up|down)\\b)[\\p{L}'’-]+,?\\s+){0,4}?`;
const PULLS = `(?:${MOVES}|tak(?:es?|ing)|took|kick(?:s|ed|ing)?|peel(?:s|ed|ing)?|strip(?:s|ped|ping)?|tear(?:s|ing)?|tore|lift(?:s|ed|ing)?|unw(?:ind(?:s|ing)?|ound)|unwrap(?:s|ped|ping)?|unt(?:ies?|ied|ying)|unclasp(?:s|ed|ing)?|pluck(?:s|ed|ing)?|snatch(?:es|ed|ing)?)`;
/** "Slides off the cloak", "changes out of her overalls", "sheds his coat". */
const comesOff = new RegExp(`(?<![\\p{L}])(?:${PULLS}\\s+off|${ENTERS}\\s+(?:(?:${SELF}|${PERSON}|\\p{Lu}[\\p{L}'-]+)\\s+)?(?:back\\s+)?out\\s+of|peel(?:s|ed|ing)?\\s+${SELF}\\s+out\\s+of|remov(?:es?|ed|ing)|shed(?:s|ding)?|discard(?:s|ed|ing)?|doff(?:s|ed|ing)?)\\s+${beforeGarment}$`, "iu");
/** "Slides the cloak off your shoulders", "lifts the hat from his head". The goggles that dangle from a neck are worn. */
const pulls = new RegExp(`(?<![\\p{L}])${PULLS}\\s+${beforeGarment}$`, "iu"), offAfter = /^\s+(?:[\p{L}]+ly\s+|right\s+|back\s+)*off(?![\p{L}])(?!\s+the\s+shoulder)/iu;
const fromBody = new RegExp(`^\\s+(?:up\\s+|away\\s+)?from\\s+(?:${OWNER}|the)\\s+(?:[\\p{L}-]+\\s+){0,2}${BODY}(?![\\p{L}])`, "iu");
const falls = /^\s+(?:slides?|slid|slips?|slipped|falls?|fell|drops?|dropped|glides?|glided)\s+(?:down\s+)?(?:off(?![\p{L}])|from(?![\p{L}])|to\s+(?:the|your|his|her|their)\s+(?:floor|ground|feet|deck|boards?)(?![\p{L}]))/iu;
/** "Goggles dangling from her neck" are on her. */
/** "The hat still perched atop your head", "resting low on his brow". In somebody's hands or on the knees it is not worn. */
const sitsOn = /^\s+(?:[\p{L}-]+\s+){0,3}?(?:perch(?:es|ed|ing)|sit(?:s|ting)|sat|rest(?:s|ed|ing)|balanc(?:es?|ed|ing)|planted|jammed)\s+(?:[\p{L}-]+\s+){0,2}?(?:on|atop|on\s+top\s+of)\s+$/iu;
const wornThere = /^(?:'s?)?\s+(?:[\p{L}-]+\s+){0,2}(?:head|hair|forehead|brow|nose|ears?|neck|shoulders|hips?)(?![\p{L}])/iu;
const hangsFrom = /^\s+(?:[\p{L}-]+\s+){0,2}?(?:dangl(?:es?|ed|ing)|hang(?:s|ing)?|hung|swing(?:s|ing)?|swung)\s+(?:[\p{L}]+ly\s+)?from\s+$/iu;
const takesOff = (before: string, after: string) => comesOff.test(before) || falls.test(after) || pulls.test(before) && (offAfter.test(after) || fromBody.test(after));

/** Verbs that only move a garment around. Someone who mends a shirt does not wear it. */
const handles = new RegExp(word("(?:pick(?:s|ed|ing)?|hold(?:s|ing)?|held|carr(?:y|ies|ied|ying)|fold(?:s|ed|ing)?|(?<!(?:your|his|her|their|the|both|two|\\p{L}+'s|\\p{L}+ed|\\p{L}+ing)\\s)hand(?:s|ed|ing)|giv(?:es?|ing)|gave|offer(?:s|ed|ing)?|bring(?:s|ing)?|brought|fetch(?:es|ed|ing)?|buy(?:s|ing)?|bought|sell(?:s|ing)?|sold|mend(?:s|ed|ing)?|repair(?:s|ed|ing)?|stitch(?:es|ed|ing)?|sew(?:s|ed|ing)?"
  + "|wash(?:es|ed|ing)?|dr(?:y|ies|ied|ying)|find(?:s|ing)?|found|lay(?:s|ing)?|laid|pack(?:s|ed|ing)?|unpack(?:s|ed|ing)?|unfold(?:s|ed|ing)?|hang(?:s|ing)?|hung|drop(?:s|ped|ping)?|lend(?:s|ing)?|lent|borrow(?:s|ed|ing)?|steal(?:s|ing)?|stole"
  + "|show(?:s|ed|ing)?|choos(?:es?|ing)|chose|tak(?:es?|ing)|took|leav(?:es?|ing)|left|reach(?:es|ed|ing)?|grab(?:s|bed|bing)?|search(?:es|ed|ing)?|retriev(?:es?|ed|ing)|select(?:s|ed|ing)?|snatch(?:es|ed|ing)?|pluck(?:s|ed|ing)?|lift(?:s|ed|ing)?|(?:pull|draw)(?:s|ed|ing)? out|produc(?:es?|ed|ing))"), "iu");
/** "Pulls the collar of her shirt away from her neck." */
const partOf = new RegExp(`(?:${FASTENING}|hem|brim|edges?|fabric|pockets?)\\s+of\\s+(?:[\\p{L}'-]+\\s+){0,4}$`, "iu");
/** What somebody only looks at or walks to is not on them, unless it is their own. */
const looksAt = new RegExp(`${word("(?:look(?:s|ed|ing)?|see(?:s|ing)?|saw|admir(?:es?|ed|ing)|touch(?:es|ed|ing)?|pat(?:s|ted|ting)?|inspect(?:s|ed|ing)?|examin(?:es?|ed|ing)|watch(?:es|ed|ing)?|eye(?:s|d|ing)?|study|studies|studied)")}|(?<!(?:chang|switch|strip)\\p{L}*\\s)(?<![\\p{L}])(?:to|toward|towards|about|near|beside|behind|past)\\s+(?:[\\p{L}-]+\\s+){1,4}$`, "iu");
const comparison = /\blike\s+(?:an?|the)\s+(?:[\p{L}-]+\s+){0,3}$/iu;
const dresses = new RegExp(word(`(?:${WEARS}|dress(?:es|ed|ing)?|clad|${MOVES} (?:\\S+ ){0,2}on|(?:has|had|have|having|with) (?:\\S+ ){0,2}on|into|in)`), "iu");
/** "Throws the coat over a chair", "lays it on his desk". */
const PLACE = `(?:(?:the|an?|its|one|some|top|another)(?![\\p{L}])|${OWNER}\\s+(?:[\\p{L}-]+\\s+){0,2}(?:arms?|laps?|knees?|chair|bed|desk|table|bag|pack|trunk|shoulder)(?![\\p{L}]))`;
const putsAway = new RegExp(`^\\s+(?:back\\s+)?(?:(?:over|on|onto|across|in|into|beside|against|to|at|upon)\\s+${PLACE}|aside(?![\\p{L}])|away(?![\\p{L}]))`, "iu");
/** "Your cloak, heavy with rain, is quickly shed", "his coat has been hung on a hook". */
const isTakenOff = new RegExp(`^(?:,[^,.;:!?]{1,60},)?\\s+(?:is|are|was|were|has\\s+been|have\\s+been)\\s+(?:[\\p{L}]+ly\\s+|soon\\s+)?(?:(?:shed|removed|(?:taken|pulled|stripped|peeled|torn|kicked)\\s+off|hung\\s+up)(?![\\p{L}])|(?:hung|draped|tossed|thrown|laid)${putsAway.source.slice(1)})`, "iu");
/** "His helmet resting on the bench", "a coat hanging by the door". */
const liesElsewhere = new RegExp(`^\\s+(?:[\\p{L}-]+\\s+){0,2}?(?:rest(?:s|ed|ing)?|l(?:ies|ay|ying)|hang(?:s|ing)?|hung|draped|sit(?:s|ting)?|sat|slung|thrown|folded|discarded|abandoned|forgotten|crumpled|tossed|piled|heaped|dr(?:ies|ying)|left|waiting|st(?:ands?|anding|ood))\\s+(?:[\\p{L}-]+\\s+){0,2}?(?:on|over|by|beside|from|in|inside|across|at|near|against|behind|next to)\\s+(?!an?\\s+(?:[\\p{L}-]+\\s+){0,3}(?:dress|gown|shirt|blouse|tunic|sweater|jumpsuit|suit|robe|armou?r|mail|uniform|scrubs|vest|waistcoat|t-shirt|jacket)(?![\\p{L}]))${PLACE}`, "iu");
const moves = new RegExp(word(MOVES), "iu");
/** "Unclasps the cloak and tosses it onto the bench", "unbuttons her cardigan and lets it fall to the floor". */
const thenAway = new RegExp(`^[^.;:!?]{0,60}?(?:,|\\sand|\\sthen|\\sbefore)\\s+(?:[\\p{L}]+ly\\s+)?(?:${MOVES}|h(?:ang(?:s|ing)?|ung)|drop(?:s|ped|ping)?|fold(?:s|ed|ing)?|leav(?:es?|ing)|left|let(?:s|ting)?)\\s+(?:it|them)\\s+(?:(?:up|down|back|over)\\s+)?(?:(?:fall|drop|slide|slip)(?![\\p{L}])|(?:over|on|onto|across|in|into|beside|against|to|at|upon|by|near)\\s+${PLACE}|aside(?![\\p{L}])|away(?![\\p{L}])|up(?![\\p{L}]))`, "iu");
/** "Moves to the racks, where a heavy coat hangs": nobody has it on. */
const whereItIs = /(?<![\p{L}])where\s+(?:[\p{L}'’-]+\s+){0,8}$/iu, hangsThere = /^\s+(?:of\s+(?:[\p{L}-]+\s+){1,3})?(?:hangs?|hung|lies|lay|waits?|waited|rests?|rested|stands?|stood|sits?|sat)(?![\p{L}])(?!.*(?<![\p{L}])(?:you|him|her|them|his|your|their|shoulders?|body)(?![\p{L}]))/iu;
const closesIt = new RegExp(`^${CLOSES}\\s`, "iu");
/** What rubs against a basket or lies in a bag is with somebody and not on them. */
const carried = /^\s+(?:still\s+|now\s+)?(?:[\p{L}-]+\s+){0,2}?(?:against|beside|among|under|in|inside|atop|on)\s+(?:[\p{L}'’-]+\s+){0,3}(?:basket|bag|satchel|pack|backpack|rucksack|suitcase|bundle|box|crate|arms?|items|things|parcels?)(?![\p{L}])/iu;
/** "A button from your shirt has snagged": the shirt is still on. */
const pieceFrom = new RegExp(`(?<![\\p{L}])(?:${FASTENING}|threads?|scraps?|strips?|patch(?:es)?|feathers?|sequins?|beads?|smell|scent|warmth|weight)\\s+(?:torn\\s+|loose\\s+)?(?:from|of|off)\\s+(?:[\\p{L}'’-]+\\s+){0,4}$`, "iu");
/** Somebody who rolls up the sleeves puts nothing on. */
const garmentPart = /^(?:(?!with\s|of\s)[\p{L}-]+\s+){0,3}(?:sleeves?|collars?|cuffs?|hems?|buttons?|buckles?|laces|pockets?|lapels?|brims?)$/iu;
/** "Around Tom's shoulders" is on Tom. "On Tom's chair" and "over Tom's arm" are not. */
const onBody = new RegExp(`^(?:'s?)?\\s+(?:[\\p{L}-]+\\s+){0,2}${BODY}(?![\\p{L}])`, "iu");
const notYet = /\b(?:will|would|shall|should|could|can|may|might|must|ought|needs?|going to|about to|(?:want|plan|intend|hope|mean|decide|wish|long|refuse|forget|try|tries|offer|promise|agree|threaten)\p{L}* to|(?:consider|suggest|avoid|propos|discuss)\p{L}*|instead of|think\p{L}* (?:about|of))\b|'ll\b|'d\b/iu;
const notSo = /\b(?:not|never|no longer|neither|nor|cannot)\b|n't\b|\bwithout\s+(?:[\p{L}-]+\s+){0,3}$/iu;
/** "Without a word" says nothing about clothes, but "she no longer wears" says that they are off. */
const stillWears = /\b(?:wear(?:s|ing)?|wore|dressed|in|has|have|had)\b/iu;
/** "The dress is gone, replaced by a sweater": the sentence before says whose. */
const replaced = /\b(?:replaced (?:by|with)|(?:gives|gave|given) way to)\s+(?:[\p{L}-]+,?\s+){0,5}$/iu, takesPlace = /^\s+(?:has |have |had )?(?:taken|takes?|took|in) (?:its|their) place\b/iu;
/** A person in a picture is not there. */
const likeness = /\b(?:portrait|painting|picture|photograph|photo|statue|drawing|poster|film|sketch)\b/iu;
const subordinate = /^(?:while|when|whenever|because|though|although|until|till|before|after|since|as|that|which|who|whose|whom|where|if|unless|whether|than|like|as if|as though|even if|only if)$/u;
const participle = new RegExp(`^\\s*${ADVS}(?:dressed|clad|wrapped|wearing|bundled|in)(?![\\p{L}])`, "iu");

const PREPOSITION = "(?:in|inside|into|at|on|near|by|behind|beside|outside|under|before|after|from|with|during|until|of|to)";
const preposition = new RegExp(`(?<![\\p{L}])${PREPOSITION}\\s+$`, "iu");
const placeLead = new RegExp(`^[\\s${MASK}]*(?:(?:and|but|so|then|now|later|up|down|back|out|over)\\s+)*${PREPOSITION}\\s+(?:[\\p{L}'-]+\\s+){1,4}$`, "iu");
/** Words that open a sentence with a capital letter, and other capital letters that are no names. */
const noName = /^(?:barefoot|back|up|down|out|over|upstairs|downstairs|home|alone|halfway|deep|high|far|beneath|underneath|among|amid|against|despite|during|instead|together|between|within|upon|another|other|others|some|many|most|few|several|such|first|second|third|next|last|let|well|good|right|almost|nearly|already|always|never|sometimes|often|rather|besides|elsewhere|somewhere|nowhere|everywhere|half|twice|enough|more|less|much|little|long|cold|warm|dark|light|steam|smoke|wind|water|dust|silence|sunlight|moonlight|firelight|thunder|heat|it|that|there|here|he|she|you|they|we|what|who|t-shirts?|\p{L}{3,}ed|clad)(?:'(?:s|re|ll|d|ve))?$/iu;
const initials = /^\p{Lu}{2,}$/u;
/** People without a name whom the older rules do not know. */
const stranger = new RegExp(word("(?:the|an?|another|that|this|some)\\s+(?:[\\p{L}-]+\\s+){0,2}(?:hero|heroine|actor|actress|villain|cowboy|newcomer|passenger|visitor|guest|customer|waiter|waitress|bartender|porter|officer|dancer|singer|bride|groom|client|colleague|neighbou?r|student|teacher|conductor|model)"), "giu");

/** What several people do together may include this person. */
const together = new RegExp(word("(?:(?:both|all|each|none|the (?:two|three|four|five|six)) of (?:you|them|us)|you (?:both|all|two|three)|they (?:both|all)|everyone|everybody|the (?:others|group|crew|team|party|company)|others|crew|company)"), "giu");
/** "Wraps a towel around her", and not "her towel". */
const noPossession = /^\s*(?:$|[^\p{L}\s'-]|(?:and|but|or|as|while|with|in|into|on|onto|over|around|from|to|at|for|off|out|up|down|before|after|when|then|by|through|against|an?|the|his|your|its|their|toward|towards|away|again|too|once)(?![\p{L}]))/iu;

type Passage = Readonly<{ text: string; masked: string; paragraphs: Span[]; sentences: FactSentence[]; mentions: Mention[]; clauses: Clause[][] }>;
/** Quotation marks pair up within a paragraph only, so every paragraph is read on its own. */
function readPassage(source: string, subject: FactSubject, others: readonly FactSubject[]): Passage {
  const text = plain(source), paragraphs = [...text.matchAll(/[^\n]+/gu)].map((match) => ({ start: match.index, end: match.index + match[0].length }));
  const sentences: FactSentence[] = [];
  let masked = text;
  for (const { start, end } of paragraphs) {
    const own = source.slice(start, end), moved = (span: Span) => ({ start: span.start + start, end: span.end + start });
    for (const span of speechSpans(own).map(moved)) masked = masked.slice(0, span.start) + MASK.repeat(span.end - span.start) + masked.slice(span.end);
    sentences.push(...factSentences(own).map((sentence) => ({ ...sentence, ...moved(sentence), speech: sentence.speech.map(moved) })));
  }
  const groups = [...masked.matchAll(together)].map((match) => ({ kind: "group" as const, name: "together", possessive: false, start: match.index, end: match.index + match[0].length }));
  const added: Mention[] = [...groups, ...[...masked.matchAll(stranger)].map((match) => ({ kind: "unnamed" as const, possessive: /^'s?(?![\p{L}])/u.test(masked.slice(match.index + match[0].length)), start: match.index, end: match.index + match[0].length }))];
  const mentions = [...added, ...mentionsIn(text, masked, subject, others).filter((item) => !added.some((own) => own.start < item.end && own.end > item.start)).flatMap((item): Mention[] => {
    const said = masked.slice(item.start, item.end).toLowerCase(), rest = masked.slice(item.end);
    // "Her figure draped in a gown" is about her.
    if (item.kind === "unnamed" && /(?<![\p{L}])(?:her|his|their|your|\p{Lu}[\p{L}-]*['’]s)\s+(?:[\p{L}-]+\s+){0,2}(?:figure|frame|form)$/iu.test(masked.slice(Math.max(0, item.start - 40), item.end))) return [];
    // "A pair of trousers" is nobody.
    if (item.kind === "group" && /(?:^|\s)pair$/u.test(said) && /^\s+of\s/u.test(rest)) return [];
    if (item.kind === "unnamed" && (noName.test(said) || initials.test(masked.slice(item.start, item.end)))) return [];
    if (said === "him") return [{ ...item, kind: "pronoun", form: "he", possessive: false }];
    // "Pulls them on" is about boots.
    if (said === "them") return new RegExp(`${word(`(?:${MOVES}|${CLOSES}|${WEARS}|kick(?:s|ed|ing)?|tak(?:es?|ing)|took)`)}\\s+$`, "iu").test(masked.slice(0, item.start)) || /^\s+(?:on|off|aside)(?![\p{L}])/iu.test(rest) ? [] : [{ ...item, kind: "pronoun", form: "they", possessive: false }];
    return [said === "her" && noPossession.test(rest) ? { ...item, possessive: false } : item];
  })].sort((a, b) => a.start - b.start);
  return { text, masked, paragraphs, sentences, mentions, clauses: sentences.map((sentence) => governed(masked.slice(sentence.start, sentence.end), clausesOf(sentence, masked, mentions))) };
}

const asks = /\b(?:wonder(?:s|ed|ing)?|ask(?:s|ed|ing)?|see|check(?:s|ed|ing)?|know(?:s|ing)?|knew|unsure|sure|test(?:s|ed|ing)?|decid(?:es?|ed|ing))\s*$/iu;
/**
 * What answers for a clause. Unlike a lasting fact, a garment changes in the middle of the action: "When Mara comes out, the overalls are
 * gone" and "before you leave, you put on a coat" both happen. Only "if" and its like leave it open.
 */
function governed(text: string, clauses: Clause[]): Clause[] {
  const everywhere = hearsay.test(text) ? "report" as const : null;
  let carried: Clause["governor"] = everywhere, open = /^\s*(?:(?:and|but)\s+)?(?:(?:if|unless|only if|whenever|every time)(?![\p{L}])|(?:had|were|should)\s)/iu.test(text);
  for (const [index, clause] of clauses.entries()) {
    const said = clauses[index - 1]?.text ?? "", last = /(\p{L}+)\s*$/u.exec(said)?.[1] ?? "";
    // "She thinks for a moment, pulling on her coat": the thought ends at the comma.
    if (clause.punctuated || clause.opener === "but") carried = everywhere;
    if (!clause.punctuated && /^(?:|that)$/u.test(clause.opener) && index > 0) {
      // "Elena appears from the shadows" is no guess.
      if (new RegExp(`^(?:${MENTAL})$`, "iu").test(last) && !(/^appear/iu.test(last) && /^\s*(?:from|in|at|on|out|beside|behind|with|by|near|through|again|around|before|under)(?![\p{L}])/iu.test(clause.text))) carried = "mental";
      else if (new RegExp(`^(?:${REPORT})$`, "iu").test(last) && (!text.includes(MASK) || clause.opener === "that")) carried = "report";
      else if (clause.opener === "that" && /\b(?:true|false|possible|likely|unlikely|rumou?r|chance|idea)$/iu.test(said.trim())) carried = "mental";
    } else if (/^(?:and|yet|then)$/u.test(clause.opener) && (carried === "mental" || carried === "report")) carried = everywhere;
    if (/^(?:if|unless|whether|even if|only if|whenever|until|till)$/u.test(clause.opener)) {
      carried = "condition";
      if (/^(?:if|unless|only if)$/u.test(clause.opener) && !asks.test(said)) open = true;
    } else if (/^(?:as if|as though|like)$/u.test(clause.opener)) carried = "comparison";
    clause.governor = carried;
  }
  if (open) for (const clause of clauses) clause.governor ??= "condition";
  const tail = clauses.at(-1)!;
  if (!text.includes(MASK) && clauses.length > 1 && new RegExp(`^[\\p{L}\\s']*${word(`(?:${REPORT}|thinks|thought|believes|believed)`)}[^\\p{L}]*$`, "iu").test(tail.text)) for (const clause of clauses) clause.governor ??= "report";
  return clauses;
}

/** Something that did not happen, or not now. A stage is a real place, and a costume is really worn. */
const unreal = /\b(?:on (?:the |an? )?(?:[\p{L}-]+ )?(?:screen|television|tv)|in (?:the|an?|his|her|your|their|my|this|that) (?:[\p{L}-]+ )?(?:dreams?|visions?|nightmares?|story|stories|songs?|paintings?|tales?|mind|imagination|portraits?|films?|movies?|photographs?|photos?|pictures?|memory|memories)|dream(?:s|ed|t|ing)? (?:of|about|that)|nightmares?|imagin(?:es?|ed|ing)|once upon|as a (?:child|boy|girl)|back then|in those days|remember(?:s|ed|ing)?(?! to)|recall(?:s|ed|ing)?|(?:years?|months?|weeks?|days?|ages|long) ago|yesterday|tomorrow|last (?:night|week|year|winter|spring|summer|autumn|month))\b/giu;
/** These hold for all that follows in the paragraph. */
const wholeScene = /^(?:dream|nightmare|on )/iu;
const frameEnds = /\b(?:woke|awoke|wakes|awake|now|today|present)\b/iu, pastTense = /\b(?:was|were|had|wore|\p{L}+ed)\b/iu, woreThen = /\b(?:wore|(?:was|were) wearing|had on|used to)\b/iu;

type Actors = { people: Mention[]; end: number };
/** Who acts in a clause: the people that open it, or those of the clause that it continues. */
function actorsOf(passage: Passage, sentenceIndex: number, clauseIndex: number): Actors | null {
  const clauses = passage.clauses[sentenceIndex]!, clause = clauses[clauseIndex]!;
  const openingOf = (item: Clause) => {
    const people = passage.mentions.filter((mention) => mention.start >= item.start && mention.end <= item.end);
    const first = people.find((mention) => leadPattern.test(passage.masked.slice(item.start, mention.start)));
    // "Back in your room Tom puts on a coat": the words before Tom only say where.
    const opening = first && !(first.possessive && preposition.test(passage.masked.slice(item.start, first.start))) ? first
      : people.find((mention) => { const before = passage.masked.slice(item.start, mention.start); return !mention.possessive && placeLead.test(before) && !preposition.test(before); }) ?? first;
    if (!opening) return null;
    if (opening.possessive) return { people: [], end: opening.end };
    const partner = people.find((mention) => mention.start > opening.end && /^\s+and\s+$/iu.test(passage.masked.slice(opening.end, mention.start)));
    return { people: partner ? [opening, partner] : [opening], end: (partner ?? opening).end };
  };
  const own = openingOf(clause);
  if (own) return own.people.length ? own : null;
  if (!/^(?:|and|but|or|yet|then|before|after|while)$/u.test(clause.opener)) return null;
  for (let index = clauseIndex - 1; index >= 0; index--) {
    const before = clauses[index]!;
    // "Tom packs while you wait, and puts on a coat": the comma leads back past the clause in between.
    if (clause.punctuated && index > 0 && subordinate.test(before.opener)) continue;
    const found = openingOf(before);
    if (found) return found.people.length ? { people: found.people, end: clause.start } : null;
  }
  return null;
}

/** Reads the garments of one person in one text. The text is analysed once, however many garments are asked for. */
export function garmentReader(source: string, subject: FactSubject, others: readonly FactSubject[], pointOfViewCharacterId: string | null) {
  const passage = readPassage(source, subject, others), { masked, mentions, sentences } = passage;
  const pointOfView = subject.characterId === pointOfViewCharacterId, secondPerson = pointOfViewCharacterId !== null && mentions.some((mention) => mention.kind === "you");
  const names = [subject, ...others].flatMap((person) => person.names).filter((name) => name.trim()).map((name) => escape(plain(name))).sort((a, b) => b.length - a.length);
  const people = new Map([subject, ...others].map((person) => [person.characterId, person]));
  const textOf = (mention: Mention) => masked.slice(mention.start, mention.end);
  const sentenceAt = (offset: number) => sentences.findIndex((sentence) => sentence.start <= offset && sentence.end > offset);
  const within = (start: number, end: number) => mentions.filter((mention) => mention.start >= start && mention.end <= end);

  /** Goes back from a pronoun to the nearest words that name somebody it fits. */
  const pronounMeans = (mention: Mention): Certainty => {
    const form = mention.form!;
    if (subject.pronouns !== null && subject.pronouns !== form) return form === "they" ? 1 : 0;
    const fits = (item: Mention) => { const id = item.characterId, person = id === undefined ? undefined : people.get(id); return person !== undefined && (person.pronouns === null || person.pronouns === form); };
    // Who is called "you" is not "he" as well.
    const candidates = (start: number, end: number) => within(start, end).filter((item) => fits(item) && !(secondPerson && item.characterId === pointOfViewCharacterId));
    if (pointOfView && secondPerson) return form === "they" ? 1 : 0;
    const sentence = sentences[sentenceAt(mention.start)];
    if (!sentence) return 0;
    const paragraph = passage.paragraphs.findIndex((span) => span.start <= mention.start && span.end >= mention.end);
    const namedBefore = () => candidates(0, sentence.end).some((item) => item.characterId === subject.characterId);
    // "Pulling on his coat, Tom nods."
    const comma = masked.indexOf(",", mention.end);
    if (comma > 0 && comma < sentence.end && !candidates(sentence.start, mention.start).length && /^[\s\u0001]*(?:as|when|while|before|after|with|without|once|still|\p{L}+ing|\p{L}+ed)(?![\p{L}])/iu.test(masked.slice(sentence.start, comma))) {
      const next = candidates(comma, sentence.end)[0];
      if (next) return next.characterId === subject.characterId ? 2 : namedBefore() ? 1 : 0;
    }
    const scopes: Span[] = [{ start: sentence.start, end: mention.start }, { start: passage.paragraphs[paragraph]!.start, end: sentence.start }, ...passage.paragraphs.slice(0, paragraph).reverse()];
    let doubt = false;
    for (const scope of scopes) {
      const ids = new Set(candidates(scope.start, scope.end).map((item) => item.characterId));
      if (within(scope.start, scope.end).some((item) => item.kind === "unnamed")) doubt = true;
      if (!ids.size) continue;
      const spoken = passage.text.slice(scope.start, scope.end);
      if ([...people.values()].some((person) => person !== subject && (person.pronouns === null || person.pronouns === form) && !ids.has(person.characterId) && person.names.some((name) => !/^you$/iu.test(name) && new RegExp(word(escape(plain(name))), "u").test(spoken)))) doubt = true;
      // Somebody else in the same sentence fits better than anyone before it.
      if (!ids.has(subject.characterId)) return scope !== scopes[0] && namedBefore() ? 1 : 0;
      return ids.size === 1 && !doubt ? 2 : 1;
    }
    // Nobody in the turn has a name that fits.
    return doubt ? 0 : 1;
  };
  const known = new Map<Mention, Certainty>();
  const refers = (mention: Mention): Certainty => {
    let result = known.get(mention);
    if (result === undefined) {
      result = mention.kind === "subject" ? others.some((person) => person.names.some((name) => plain(name) === mention.name)) ? 1 : 2
        : mention.kind === "you" ? pointOfView ? 2 : 0 : mention.kind === "group" ? mention.name === "together" ? 1 : 0 : mention.kind === "pronoun" ? pronounMeans(mention) : 0;
      known.set(mention, result);
    }
    return result;
  };
  const best = (list: readonly Mention[]) => Math.max(0, ...list.map(refers)) as Certainty;
  const verdict = (certainty: Certainty) => certainty === 2 ? null : certainty === 1 ? "ambiguous_subject" : "unsupported_subject";

  /** Where the text after a garment, or a quote without its name, puts "it" on somebody. */
  const putOn = (start: number, end: number, garment: string): Array<Span & { who: Certainty }> => {
    const thing = `(?:it|them|(?:the|its|their|that|this)\\s+(?:[\\p{L}-]+\\s+){0,3}(?:fabric|garments?|cloth|wool|material|leather|silk|velvet|folds?|layers?|weight|clothes|gear|outfit|suit|costume|pair${garment ? `|${escape(garment)}` : ""}))`;
    const someone = `(?:${["you", "him", "her", "them", ...names].join("|")})`;
    const patterns = [
      `${MOVES}\\s+${thing}\\s+${QUICKLY}on(?:to)?(?![\\p{L}])(?!\\s+(?:the|an?|its|top|one|another)(?![\\p{L}]))(?!\\s+${OWNER}\\s+(?!(?:[\\p{L}-]+\\s+){0,2}${BODY}(?![\\p{L}])))(?:\\s+(?:${OWNER}(?=\\s)|${PERSON}(?![\\p{L}])))?`,
      `${MOVES}\\s+${thing}\\s+${QUICKLY}(?:over|around|about|across|onto|upon)\\s+(?:${someone}(?![\\p{L}']|\\s+(?:arms?|laps?|knees?|shoulder)(?![\\p{L}]))|${SELF}|${OWNER}\\s+(?!(?:[\\p{L}-]+\\s+){0,2}(?:arms?|laps?|knees?|shoulder|chair|bed|desk|table|bag|pack)(?![\\p{L}])))`,
      `${MOVES}\\s+${thing}\\s+${QUICKLY}(?:tight(?:er|ly)?|close(?:r|ly)?|snug(?:ly)?)`,
      `${ENTERS}\\s+(?:(?:${SELF}|${someone})\\s+)?${QUICKLY}into\\s+${thing}`,
      `${MOVES}\\s+${OWNER}\\s+(?:[\\p{L}-]+\\s+){0,2}(?:hands?|arms?|feet|foot|legs?|head|fingers)\\s+(?:back\\s+)?(?:into|through)\\s+(?:${thing}|(?:the|its|their)\\s+(?:[\\p{L}-]+\\s+){0,2}sleeves?)`,
      `(?:${WEARS}|${CLOSES})\\s+(?:${thing}(?!\\s+to(?![\\p{L}]))|(?:the|its|your|his|her|their)\\s+(?:[\\p{L}-]+\\s+){0,2}${FASTENING})`,
      `wrap(?:s|ped|ping)?\\s+(?:(?:${SELF}|${someone})\\s+)?(?:up\\s+)?in\\s+${thing}`,
      `(?:it|they)\\s+(?:${QUICKLY}(?:fits?|fitted)(?!\\s+in)|${QUICKLY}(?:hangs?|hung|settles?|settled|sits?|sat|falls?|fell|drapes?|draped|feels?|felt|rests?|rested)\\s+(?:[\\p{L}-]+\\s+){0,2}(?:over|around|on|to|from|about|past)\\s+(?:${PERSON}|${OWNER}\\s+(?:[\\p{L}-]+\\s+){0,2}${BODY}))`
    ];
    return patterns.flatMap((pattern) => [...masked.slice(start, end).matchAll(new RegExp(`(?<![\\p{L}\\p{N}])${pattern}`, "giu"))]).flatMap((match) => {
      const at = { start: start + match.index, end: start + match.index + match[0].length }, sentenceIndex = sentenceAt(at.start), sentence = sentences[sentenceIndex];
      const clauseIndex = passage.clauses[sentenceIndex]?.findIndex((clause) => clause.start <= at.start && clause.end > at.start) ?? -1, clause = passage.clauses[sentenceIndex]?.[clauseIndex];
      if (!sentence || !clause || clause.governor || /\?["”»’']?\s*$/u.test(sentence.text)) return [];
      const before = masked.slice(clause.start, at.start);
      if (notSo.test(before) || notYet.test(before)) return [];
      // "Lays it around Tom's shoulders" is about Tom, whoever does it.
      const receivers = within(at.start, sentence.end).filter((mention) => mention.start < at.end), actors = actorsOf(passage, sentenceIndex, clauseIndex);
      // "Plops it onto yours": on your head.
      const theirs = /^(?:\s+on(?:to)?|\s+over)?\s+(yours|hers|his|theirs)(?!\s+\p{L})(?!\p{L})/iu.exec(masked.slice(at.end, sentence.end))?.[1]?.toLowerCase();
      if (theirs) return [{ ...at, who: (theirs === "yours" ? pointOfView ? 2 : 0 : subject.pronouns === { hers: "she", his: "he", theirs: "they" }[theirs] ? 1 : 0) as Certainty }];
      const who = receivers.length ? best(receivers) : actors ? best(actors.people) : within(sentence.start, at.start).length ? best(within(sentence.start, at.start)) : 1;
      return [{ ...at, who }];
    }).sort((a, b) => a.start - b.start);
  };

  return (paragraph: Span, garment: Pick<GarmentReport, "quote" | "item" | "worn" | "alsoCalled" | "seenOn">): FactDecision => {
    const drop = (reason: string): FactDecision => ({ kind: "drop", reason }), decided = (reason: string | null): FactDecision => reason === null ? { kind: "publish" } : reason === "ambiguous_subject" ? { kind: "review", reason } : drop(reason);
    const { worn, alsoCalled } = garment, item = plain(garment.item.trim()), ranges = quoteRanges(source.slice(paragraph.start, paragraph.end), garment.quote).map((range) => ({ start: range.start + paragraph.start, end: range.end + paragraph.start }));
    if (!ranges.length) return drop("quote_not_in_source");
    if (garmentPart.test(item)) return drop("not_a_garment");
    const last = /[\p{L}\p{N}-]+$/u.exec(item.split(/\s(?:with|of|from|in|for|that|which)\s/iu)[0]!)?.[0] ?? "";
    const find = (words: string, inside: readonly Span[]) => words ? [...passage.text.matchAll(new RegExp(word(escape(words).replace(/\s+/gu, "\\s+")), "giu"))]
      .map((match) => ({ start: match.index, end: match.index + match[0].length })).filter((at) => inside.some((range) => range.start <= at.start && range.end >= at.end)) : [];
    const judge = (at: Span): string | null => {
      if (masked.slice(at.start, at.end).includes(MASK)) return "claim_not_fact";
      const sentenceIndex = sentenceAt(at.start), sentence = sentences[sentenceIndex];
      if (!sentence) return "unsupported_subject";
      if (/\?["”»’']?\s*$/u.test(sentence.text)) return "question";
      const clauses = passage.clauses[sentenceIndex]!, clauseIndex = clauses.findIndex((clause) => clause.start <= at.start && clause.end > at.start), clause = clauses[clauseIndex];
      if (!clause) return "unsupported_subject";
      const before = masked.slice(clause.start, at.start), after = masked.slice(at.end, clause.end);
      const paragraphStart = passage.paragraphs.find((span) => span.start <= at.start && span.end >= at.end)?.start ?? 0;
      const frames = [...masked.slice(paragraphStart, sentence.end).matchAll(unreal)].map((match) => ({ start: match.index + paragraphStart, whole: wholeScene.test(match[0]) }));
      if (frames.some(({ start: frame, whole }) => frame >= sentence.start ? frame < at.start || woreThen.test(before) : (whole || pastTense.test(masked.slice(clause.start, clause.end))) && !frameEnds.test(masked.slice(frame, at.start)))) return "not_present";
      if (clause.governor) return clause.governor === "report" ? "claim_not_fact" : clause.governor === "condition" ? "conditional" : "not_actual";
      if (notSo.test(before) && (worn || !stillWears.test(before))) return "negated_evidence";
      if (notYet.test(before) || comparison.test(before)) return "not_actual";
      const named = within(clause.start, clause.end), inSentence = within(sentence.start, sentence.end);
      const owner = named.findLast((mention) => mention.possessive && mention.end <= at.start && /^(?:'s?)?\s+(?:[\p{L}-]+\s+){0,3}$/u.test(masked.slice(mention.end, at.start)));
      const actors = actorsOf(passage, sentenceIndex, clauseIndex);

      if (worn) {
        if (likeness.test(before)) return "not_present";
        // "Tom helps you into a coat", "she drapes a shawl over Mara's shoulders".
        const between = named.filter((mention) => mention.end <= at.start && mention.start >= (actors?.end ?? 0) && !actors?.people.includes(mention) && mention !== owner), nearest = between.at(-1);
        const isDressed = (mention: Mention) => !mention.possessive || onBody.test(masked.slice(mention.end));
        const receivers = named.filter((mention) => !actors?.people.includes(mention) && mention !== owner && (mention.end <= at.start
          ? mention === nearest && (!mention.possessive || /^\s+(?:into|in)\b/iu.test(masked.slice(mention.end))) && /\b(?:into|in|on|with)\b/iu.test(masked.slice(mention.end, at.start))
          : isDressed(mention) && (/^\s*(?:over|around|about|on|onto|upon)\s+$/iu.test(masked.slice(at.end, mention.start))
            // "The hat slides down over your ears"
            || mention.possessive && (/^(?:\s+[\p{L}-]+){1,3}\s+(?:over|around|about|onto|upon)\s+$/iu.test(masked.slice(at.end, mention.start)) || hangsFrom.test(masked.slice(at.end, mention.start))
              || sitsOn.test(masked.slice(at.end, mention.start)) && wornThere.test(masked.slice(mention.end))))));
        const off = takesOff(before, after) || isTakenOff.test(masked.slice(at.end, sentence.end)) || thenAway.test(masked.slice(at.end, sentence.end)), dressed = !off && dresses.test(before), handled = off || !dressed && (handles.test(before) || looksAt.test(before) && !(owner && refers(owner)) || moves.test(before) && putsAway.test(after) && !partOf.test(before) || liesElsewhere.test(after) || whereItIs.test(masked.slice(sentence.start, at.start)) && hangsThere.test(after));
        /** "You take off the cloak and lay it around Tom's shoulders", "Tom finds a coat and helps you into it": what follows says who gets it. */
        const limit = Math.min(masked.length, at.end + 600), later = putOn(at.end, limit, last), given = later.find((place) => place.start < sentence.end) ?? (handled ? later[0] : undefined);
        if (given && (handled || !dressed && !receivers.length) && (given.who > 0 || handled)) return verdict(given.who);
        if (off) return "only_handled";
        if (given && given.start < sentence.end && given.who === 0 && !receivers.length) return "unsupported_subject";
        if (handled && !receivers.length) return "only_handled";
        if (receivers.length) return verdict(best(receivers));
        if (owner && refers(owner) === 0 && !dressed || between.some((mention) => !mention.possessive && refers(mention) === 0)) return "unsupported_subject";
        // "The wool of the waistcoat presses against the basket": nothing says that anybody has it on, and nobody wore it before.
        if (!dressed && !owner && alsoCalled === undefined && carried.test(after)) return "only_handled";
        // "She checks your helmet": it is on its owner, whoever acts.
        if (actors) return verdict(best(actors.people) || (owner && !dressed && refers(owner) ? 1 : 0));
      } else {
        if (pieceFrom.test(before) && !takesOff(before.replace(pieceFrom, ""), after) && !comesOff.test(before)) return "only_handled";
        // "You help Oswin out of his mail", "lifts the mail from his shoulders": whoever does it, it was on him.
        const from = inSentence.filter((mention) => mention.end <= at.start && mention.start >= clause.start && !mention.possessive && /^\s+(?:out of|off with|free of|free from)\s/iu.test(masked.slice(mention.end))
          || mention.start >= at.end && /\b(?:from|off)(?:\s+of)?\s+$/iu.test(masked.slice(at.end, mention.start)) && !hangsFrom.test(masked.slice(at.end, mention.start)) && (!mention.possessive || onBody.test(masked.slice(mention.end))));
        if (from.length) return verdict(best(from));
        if (owner && refers(owner) === 0) return "unsupported_subject";
        if (owner) return verdict(Math.max(refers(owner), actors ? best(actors.people) : 0) as Certainty);
        if (actors && best(actors.people) > 0) return verdict(best(actors.people));
        // "Tom removes the hat", after he put it on your head.
        if (actors && garment.seenOn) return "ambiguous_subject";
        // "As you slide the helmet away, Oswin sighs": the outfit says whose helmet it is.
        if (actors) return alsoCalled !== undefined && within(paragraphStart, sentence.end).some((mention) => refers(mention) > 0) ? "ambiguous_subject" : "unsupported_subject";
        if (!inSentence.length) return "ambiguous_subject";
      }
      if (owner) return verdict(refers(owner));
      // "Dressed in a green gown, Mara greets Tom": the clause speaks about whoever opens the next one.
      if (participle.test(clause.text) || !named.length) {
        const next = clauses[clauseIndex + 1] && actorsOf(passage, sentenceIndex, clauseIndex + 1);
        if (next) return verdict(best(next.people));
      }
      if (worn && !inSentence.length && (replaced.test(masked.slice(sentence.start, at.start)) || takesPlace.test(after))) return "ambiguous_subject";
      const possible = best(inSentence);
      return verdict(possible && inSentence.some((mention) => refers(mention) === 0) ? worn ? 0 : 1 : possible);
    };

    let places = find(item, ranges);
    if (!places.length) places = find(last, ranges);
    if (!places.length) {
      if (worn) {
        // "She pulls it over her shoulders", and the sentence before names the shawl.
        const named = find(last, [{ start: 0, end: ranges[0]!.end }]).at(-1);
        // "Mara steps into it. You fasten the buttons": who closes a garment does not have it on when somebody else just got into it.
        const on = named ? ranges.flatMap((range) => putOn(range.start, range.end, last).map((place) => {
          if (!closesIt.test(masked.slice(place.start, place.end))) return place;
          const wearer = putOn(named.end, place.start, last).at(-1)?.who ?? (judge(named) === "unsupported_subject" ? 0 : place.who);
          return wearer === 0 ? { ...place, who: wearer } : place;
        })) : [];
        return on.length ? decided(verdict(Math.max(...on.map((place) => place.who)) as Certainty)) : drop("item_not_in_quote");
      }
      // Only something that comes off may have another name: nobody can put on what the story does not name.
      if (alsoCalled === undefined && !find(last, [{ start: 0, end: ranges[0]!.end }]).length) return drop("item_not_in_quote");
      places = ranges.flatMap((range) => { const end = /[\p{L}\p{N}]+[^\p{L}\p{N}]*$/u.exec(source.slice(range.start, range.end)); return end ? [{ start: range.start + end.index, end: range.start + end.index + 1 }] : []; });
      if (!places.length) return drop("item_not_in_quote");
    }
    const problems = places.map(judge);
    return decided(problems.includes(null) ? null : problems.includes("ambiguous_subject") ? "ambiguous_subject" : problems[0]!);
  };
}

/** One reported garment in its paragraph, with the rest of the turn around it. */
export function decideGarmentV3(input: GarmentReport): FactDecision {
  const before = input.before ? `${input.before}\n` : "", start = before.length;
  return garmentReader(`${before}${input.paragraph}${input.after ? `\n${input.after}` : ""}`, input.subject, input.others, input.pointOfViewCharacterId)({ start, end: start + input.paragraph.length }, input);
}
