import { isCastStateField, type CAST_STATUS_VALUES, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { STATUS_AFTER_DEATH_REASON, STATUS_CLAIM_REASON } from "../../contracts/src/campaign-cast-discovery.js";

/**
 * The `sentence_v2` fact rules. A fact is published only when one clause of the narration says it about one character.
 * The grammar is positive: a clause must match a known subject, verb and value. Negation, plans and guesses do not
 * match, so they need no veto list. Every unknown construction is dropped.
 */
export type CastStatus = typeof CAST_STATUS_VALUES[number];
export type FactSubject = { characterId: string; names: readonly string[]; pronouns: "she" | "he" | "they" | null };
export type FactDecision = { kind: "publish" } | { kind: "review"; reason: string } | { kind: "drop"; reason: string };
type Span = { start: number; end: number };
export type FactSentence = Span & { text: string; speech: Span[] };

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Same length as the input, so every offset stays valid. */
const plain = (text: string) => text.replace(/[’‘ʼ]/gu, "'");
const word = (text: string) => `(?<![\\p{L}\\p{N}])${text}(?![\\p{L}\\p{N}])`;
const MASK = "\u0001";

/** Quoted speech. A dash that opens a line makes the whole line speech, because nothing marks where it ends. */
function speechSpans(paragraph: string): Span[] {
  const spans: Span[] = [];
  const closers: Record<string, RegExp> = { "“": /”/gu, "\"": /"/gu, "«": /»/gu, "„": /[“”]/gu, "‘": /’(?![\p{L}\p{N}])/gu, "'": /'(?![\p{L}\p{N}])/gu };
  let index = 0;
  while (index < paragraph.length) {
    const lineStart = index === 0 || /\n\s*$/u.test(paragraph.slice(0, index));
    if (lineStart && /^\s*(?:[—–]|-\s)/u.test(paragraph.slice(index))) {
      const end = paragraph.indexOf("\n", index + 1), stop = end < 0 ? paragraph.length : end;
      spans.push({ start: index, end: stop }); index = stop + 1; continue;
    }
    const mark = paragraph[index]!, closer = closers[mark];
    const single = mark === "'" || mark === "‘";
    const opens = closer && (mark !== "'" || (index === 0 || /[\s([{"“]/u.test(paragraph[index - 1]!)) && /\p{L}/u.test(paragraph[index + 1] ?? ""));
    if (!opens) { index++; continue; }
    closer.lastIndex = index + 1;
    const found = closer.exec(paragraph);
    // A lone apostrophe ("'Tis") opens nothing. A lone double mark hides the rest of the paragraph.
    if (!found && single) { index++; continue; }
    const end = found ? found.index + 1 : paragraph.length;
    spans.push({ start: index, end }); index = end;
  }
  return spans;
}

const abbreviation = /(?:^|[^\p{L}])(?:mr|mrs|ms|dr|st|sr|jr|capt|lt|sgt|col|gen|prof)$/iu;
export function factSentences(paragraph: string): FactSentence[] {
  const speech = speechSpans(paragraph), sentences: FactSentence[] = [];
  const inside = (offset: number) => speech.find((span) => offset >= span.start && offset < span.end);
  const push = (start: number, end: number) => {
    if (paragraph.slice(start, end).trim()) sentences.push({ text: paragraph.slice(start, end), start, end, speech: speech.filter((span) => span.start < end && span.end > start) });
  };
  let start = 0, index = 0;
  while (index < paragraph.length) {
    const span = inside(index);
    if (span) {
      index = span.end;
      // "…fine." Mara was bleeding. — the speech ended its own sentence. "…hurt?" she asked. did not.
      if (/[.!?…]["”»’']?$/u.test(paragraph.slice(span.start, span.end)) && /^\s+[\p{Lu}"“«„]/u.test(paragraph.slice(index))) { push(start, index); start = index; }
      continue;
    }
    const character = paragraph[index]!;
    if (character === "\n" || /[.!?…]/u.test(character) && !(character === "." && abbreviation.test(paragraph.slice(start, index)))
      && /^[.!?…]*["”»’')]*(?:\s|$)/u.test(paragraph.slice(index))) {
      const tail = /^[.!?…\n]*["”»’')]*/u.exec(paragraph.slice(index))![0].length || 1;
      push(start, index + tail); start = index + tail; index = start; continue;
    }
    index++;
  }
  push(start, paragraph.length);
  return sentences;
}

type Mention = Span & { kind: "subject" | "other" | "unnamed" | "group" | "pronoun" | "you"; form?: "she" | "he" | "they"; possessive: boolean; name?: string; characterId?: string };
const PEOPLE = "guard|woman|man|girl|boy|child|stranger|sailor|soldier|knight|priest|priestess|merchant|innkeeper|prisoner|servant|maid|captain|king|queen|prince|princess|lord|lady|thief|bandit|witch|wizard|mage|healer|surgeon|doctor|nurse|smith|farmer|hunter|driver|rider|messenger|courier|clerk|witness|widow|brother|sister|mother|father|son|daughter|uncle|aunt|cousin|friend|wife|husband|lover|companion|assassin|monk|nun|bard|beggar|cook|baker|ferryman|fisherman|scout|archer|sergeant|lieutenant|commander|general|apprentice|master|mistress|elder|youth|figure|person|creature|horse|mare|dog|hound|wolf|bear|cat|hawk|corpse|ship";
const GROUPS = "guards|women|men|girls|boys|children|strangers|sailors|soldiers|knights|priests|merchants|prisoners|servants|bandits|thieves|riders|refugees|villagers|travell?ers|pilgrims|twins|brothers|sisters|friends|companions|hunters|scouts|archers|wolves|horses|dogs|others|people|crowd|crew|company|family|pair|everyone|everybody";
const unnamedPerson = new RegExp(word(`(?:(?:the|a|an|another|one|some|that|this|his|her|their|your|my|our)\\s+(?:[\\p{L}-]+\\s+){0,2}(?:${PEOPLE})|someone|somebody|anyone|anybody)`), "giu");
const groupOfPeople = new RegExp(word(`(?:${GROUPS})`), "giu");
/** Capitalized words that are not names. A name after a preposition is a place, not a person. */
const notAName = /^(?:the|a|an|this|that|these|those|his|her|their|your|my|our|its|she|he|they|you|it|we|i|and|but|or|so|yet|then|now|when|while|as|if|unless|whether|after|before|since|until|once|because|though|although|even|only|just|still|there|here|where|what|who|why|how|which|whose|nobody|no|not|none|nothing|everything|something|everyone|everybody|someone|somebody|all|both|each|every|one|two|three|four|five|by|at|in|on|under|over|near|from|to|with|without|for|of|into|through|across|behind|beside|inside|outside|above|below|beyond|along|around|toward|towards|meanwhile|later|soon|finally|again|outside|rain|snow|dawn|dusk|night|morning|evening|listen|go|yes|according|perhaps|maybe|suddenly|monday|tuesday|wednesday|thursday|friday|saturday|sunday|salt|blood|\p{L}+ly|\p{L}+ing)$/iu;

function mentionsIn(paragraph: string, masked: string, subject: FactSubject, others: readonly FactSubject[]): Mention[] {
  const taken: Mention[] = [];
  const free = (span: Span) => !taken.some((item) => item.start < span.end && item.end > span.start);
  const possessive = (end: number, text: string) => /^'s(?![\p{L}])/u.test(masked.slice(end)) || /s$/u.test(text) && /^'(?![\p{L}])/u.test(masked.slice(end));
  const add = (pattern: RegExp, make: (text: string, span: Span) => Omit<Mention, "start" | "end" | "possessive"> & { possessive?: boolean } | null) => {
    for (const match of masked.matchAll(pattern)) {
      const span = { start: match.index, end: match.index + match[0].length };
      if (!free(span)) continue;
      const made = make(match[0], span);
      if (made) taken.push({ possessive: possessive(span.end, match[0]), ...made, ...span });
    }
  };
  const known = [subject, ...others].flatMap((person, index) => person.names.filter((name) => name.trim() && !/^you$/iu.test(name)).map((name) => ({ name: plain(name), person, kind: index === 0 ? "subject" as const : "other" as const })))
    .sort((a, b) => b.name.length - a.name.length);
  for (const item of known) add(new RegExp(word(escape(item.name)), "gu"), () => ({ kind: item.kind, name: item.name, characterId: item.person.characterId }));
  add(unnamedPerson, () => ({ kind: "unnamed" }));
  add(groupOfPeople, () => ({ kind: "group" }));
  add(new RegExp(word("(?:she|he|they)"), "giu"), (text) => ({ kind: "pronoun", form: text.toLowerCase() as "she" }));
  add(new RegExp(word("(?:her|his|their)"), "giu"), (text) => ({ kind: "pronoun", form: ({ her: "she", his: "he", their: "they" } as const)[text.toLowerCase() as "her"], possessive: true }));
  add(new RegExp(word("(?:him|them)"), "giu"), () => ({ kind: "unnamed" }));
  add(new RegExp(word("your"), "giu"), () => ({ kind: "you", possessive: true }));
  add(new RegExp(word("you"), "giu"), () => ({ kind: "you" }));
  // A capitalized word nobody in the cast owns can be a new person, so it makes a pronoun ambiguous.
  add(/(?<![\p{L}\p{N}'])\p{Lu}[\p{L}'-]+/gu, (text, span) => notAName.test(text)
    || /(?:^|[^\p{L}])(?:in|at|to|from|of|near|toward|towards|into|through|past|around|for|outside|inside|reach|reached|reaches|enter|entered|enters|left|leaves)\s+(?:the\s+)?$/iu.test(masked.slice(0, span.start))
    ? null : { kind: "unnamed" });
  return taken.sort((a, b) => a.start - b.start);
}

type Governor = "condition" | "comparison" | "mental" | "report";
type Clause = Span & { text: string; opener: string; punctuated: boolean; governor: Governor | null };
const REPORT = "says?|said|claims?|claimed|tells?|told|reports?|reported|swears?|swore|insists?|insisted|alleges?|alleged|announces?|announced|writes?|wrote|hears?|heard|mutters?|muttered|whispers?|whispered";
const MENTAL = "dream(?:s|ed|t)?|imagine[sd]?|remember(?:s|ed)?|recall(?:s|ed)?|believe[sd]?|thinks?|thought|suppose[sd]?|fear(?:s|ed)?|hope[sd]?|wish(?:es|ed)?|suspect(?:s|ed)?|doubt(?:s|ed)?|pretend(?:s|ed)?|feign(?:s|ed)?|expect(?:s|ed)?|wonder(?:s|ed)?|assume[sd]?|guess(?:es|ed)?|seem(?:s|ed)?|appear(?:s|ed)?|supposedly|allegedly|apparently|seemingly";
const splitter = new RegExp(`[,;:—–()]|\\s-\\s|${word("(?:as if|as though|even if|only if|and|but|or|yet|while|when|whenever|because|though|although|until|till|before|after|since|as|so|that|which|who|whose|whom|where|if|unless|whether|than|like)")}|(?<=${word(`(?:${REPORT}|${MENTAL})`)})\\s+(?!to(?![\\p{L}]))`, "giu");
const hearsay = /\b(?:according to|rumou?r has it|it is said|word is|they say|or so)\b/iu;

/** "If Mara is late, …", "Had Tom been faster, …", "You are dead if you stay", "To the council, Mara was dead". */
const conditionalSentence = /^\s*(?:and\s+|but\s+)?(?:(?:if|unless|only if|when|whenever|every time|until|before|had|were|should)(?![\p{L}])|(?:to|for)\s[^,.]*,)|(?<!\bas|\beven)\s(?:if|unless)\s/iu;

function clausesOf(sentence: FactSentence, masked: string, mentions: readonly Mention[]): Clause[] {
  const text = masked.slice(sentence.start, sentence.end), clauses: Clause[] = [];
  const hasSpeech = text.includes(MASK);
  let start = 0, opener = "", punctuated = true;
  const push = (end: number) => { clauses.push({ start: sentence.start + start, end: sentence.start + end, text: text.slice(start, end), opener, punctuated, governor: null }); };
  for (const match of text.matchAll(splitter)) {
    const token = match[0].trim().toLowerCase(), at = match.index;
    if (token === "and") {
      // "Mara and Tom were wounded" is one subject.
      const before = mentions.some((item) => item.end === sentence.start + text.slice(0, at).trimEnd().length && !text.slice(start, item.start - sentence.start).trim());
      const after = mentions.some((item) => item.start === sentence.start + at + match[0].length + (/^\s*/u.exec(text.slice(at + match[0].length))![0].length));
      if (before && after) continue;
    }
    if (token === "like" && /(?:would|'d|you|i|we|they)\s+$/iu.test(text.slice(0, at))) continue;
    push(at); start = at + match[0].length;
    const gap = !clauses.at(-1)!.text.trim() && clauses.length > 1;
    // ", and" is one boundary: the word names it, and the comma still ends a condition.
    punctuated = /[,;:—–()-]/u.test(token) || gap && punctuated;
    opener = /^\p{L}/u.test(token) ? token : "";
    if (gap) clauses.pop();
  }
  push(text.length);
  let carried: Governor | null = hearsay.test(text) ? "report" : null;
  const everywhere = carried;
  for (const clause of clauses) {
    if (clause.punctuated && (carried === "condition" || carried === "comparison")) carried = everywhere;
    if (clause.opener === "but" || /;/u.test(masked.slice(clause.start - 1, clause.start))) carried = everywhere;
    if (/^(?:if|unless|whether|even if|only if|when|whenever|until|till|before)$/u.test(clause.opener)) carried = "condition";
    else if (/^(?:as if|as though|like)$/u.test(clause.opener)) carried = "comparison";
    // "It was not true that Mara was dead": only a known report says who answers for the clause.
    else if (clause.opener === "that") carried ??= "mental";
    clause.governor = carried;
    const last = /([\p{L}]+)\s*$/u.exec(clause.text)?.[1] ?? "";
    const next = clauses[clauses.indexOf(clause) + 1];
    if (next && !next.punctuated && new RegExp(`^(?:${MENTAL})$`, "iu").test(last)) carried = "mental";
    else if (next && !next.punctuated && new RegExp(`^(?:${REPORT})$`, "iu").test(last) && (!hasSpeech || next.opener === "that")) carried = "report";
  }
  // "If Mara is late, she is dead": the result is as conditional as the condition. "Even if" keeps its result.
  if (conditionalSentence.test(text)) for (const clause of clauses) clause.governor ??= "condition";
  // "Mara is dead, Tom said."
  const tail = clauses.at(-1)!;
  if (!hasSpeech && clauses.length > 1 && new RegExp(`^[\\p{L}\\s']*${word(`(?:${REPORT}|thinks|thought|believes|believed)`)}[^\\p{L}]*$`, "iu").test(tail.text)) for (const clause of clauses) clause.governor ??= "report";
  return clauses;
}

/** Something that did not happen, whatever its sentences say. */
const fictionFrame = /\b(?:in (?:the|a|his|her|your|their|my) (?:dream|dreams|vision|nightmare|story|song|painting|play|tale|mind|imagination|portrait|game)|dream(?:s|ed|t|ing)?|nightmare|on ?stage|imagine[sd]?)\b/iu;
/** Something that happened, but not now. */
const pastFrame = /\b(?:(?:years?|months?|weeks?|days?|ages|long) ago|once upon|as a (?:child|boy|girl)|back then|in those days|in (?:the|his|her|your|their) (?:memory|memories)|remember(?:s|ed)?|recall(?:s|ed)?|yesterday|tomorrow|by (?:winter|spring|summer|autumn)|last (?:night|week|year|winter|spring|summer|autumn|month))\b/iu;
const frameEnds = /\b(?:woke|awoke|wakes|awake|now|today|present)\b/iu;
function framedBefore(sentences: readonly FactSentence[], masked: string, index: number, lasting: boolean): boolean {
  let framed = false;
  for (let at = 0; at <= index; at++) {
    const text = masked.slice(sentences[at]!.start, sentences[at]!.end);
    if (frameEnds.test(text)) framed = false;
    if (fictionFrame.test(text) || !lasting && pastFrame.test(text)) framed = true;
  }
  return framed;
}

const ADV = "(?:(?!(?:hardly|barely|scarcely|nearly|supposedly|allegedly|apparently|seemingly|possibly|probably|reportedly|presumably|likely|only)\\b)[\\p{L}]+ly|now|still|already|also|again|then|just|too|so|very|quite|soon|both|all|at last|at once)";
const ADVS = `(?:${ADV}\\s+)*`;
const COPULA = "(?:is|was|are|were|am|'s|'re|lies|lay|lie|sits|sat|sit|stands|stood|stand|remains|remained|remain|feels|felt|feel|grows|grew|grow|becomes|became|become|falls|fell|fall|gets|got|get|turns|turned|turn)";
const DETERMINER = "(?:a|an|the|his|her|their|your|its|some)";
const ARTICLE = `(?:${DETERMINER}\\s+)?`;
/** Up to two adjectives before the value. Prepositions and verbs end the phrase. */
const ADJECTIVES = "(?:(?!(?:of|in|at|on|to|from|with|for|by|and|not|no)\\b)[\\p{L}-]+\\s+){0,2}";
const BODY = "(?:(?:left|right|upper|lower|bad|good|sword)\\s+)?(?:arm|arms|leg|legs|hand|hands|foot|feet|shoulder|shoulders|head|face|side|chest|back|knee|knees|ankle|wrist|elbow|rib|ribs|nose|lip|lips|eye|eyes|ear|ears|neck|throat|finger|fingers|thigh|hip|forehead|scalp|temple|jaw|palm|palms|skin|body)";
const exact = (pattern: string) => new RegExp(`^\\s*${pattern}$`, "iu");

const conditionVerb = /^(?:limps?|limped|bleeds?|bled|shivers?|shivered|collapses?|collapsed|faints?|fainted|staggers?|staggered|trembles?|trembled|coughs?|coughed|vomits?|vomited)\b/iu;
const conditionParticiple = /^(?:limping|bleeding|shivering|staggering|trembling|coughing|starving|recovering|freezing|sweating|choking)\b/iu;
const conditionAdjective = /^(?:(?:badly|gravely|severely|lightly|mortally|still)\s+)?(?:wounded|injured|hurt|exhausted|unconscious|conscious|feverish|bandaged|tired|weary|ill|sick|healthy|healed|unharmed|unhurt|weak|pale|drunk|asleep|awake|dizzy|hungry|blind|numb|soaked|drenched|poisoned|burned|burnt|bruised|battered|paraly[sz]ed|delirious|pregnant|concussed)\b/iu;
const conditionOfLimb = /^(?:broken|sprained|dislocated|swollen|cut|torn|crushed|fractured|stiff|bloody)\b/iu;
const conditionNoun = /\b(?:fever|wounds?|cuts?|gash|burns?|bruises?|concussion|cough|limp|sprain|fracture|broken|injury|injuries|headache|poison)\b/iu;
const garment = /\b(?:cloaks?|coats?|shirts?|dress(?:es)?|boots?|shoes?|sandals|robes?|gown|armou?r|mail|hats?|helmet|helm|hood|gloves?|gauntlets|scarf|shawl|trousers|breeches|skirts?|tunics?|jackets?|vest|waistcoat|uniform|rags|apron|mask|veil|belt|stockings|shirtsleeves|underclothes|clothes|clothing|nightgown|leathers|furs?|cape|crown|livery|habit|kimono|sari)\b/iu;
const wearVerb = "(?:wears?|wore|(?:is|was|are|were|'s|'re) (?:now |still )?(?:wearing|dressed in|clad in|wrapped in)|pulls? on|pulled on|puts? on|dons?|donned|shrugs? on|shrugged on|shrugs? into|shrugged into|slips? on|slipped on|slips? into|slipped into|changes? into|changed into|strips? to|stripped to|(?:is|was|are|were) stripped to)";
const removeVerb = /^(?:shrugs?|shrugged|takes?|took|pulls?|pulled|kicks?|kicked|strips?|stripped) off\b/iu;
const presence = "(?:(?:is|was|are|were|'s|'re|waits?|waited|kneels?|knelt|sleeps?|slept|crouche[sd]?|crouch|rests?|rested|stays?|stayed|remains?|remained|hides?|hid)\\s+(?:now\\s+|still\\s+|alone\\s+)*|(?:stands?|stood|sits?|sat|lies?|lay)\\s+(?:(?:now|still|alone|dead|asleep|unconscious|waiting|down)\\s+)*)(?:at|in|inside|outside|near|on|by|beside|beneath|under|behind|aboard|atop|within|among|above|below|between)";
const arrival = "(?:(?:arrives?|arrived) (?:at|in|on)|reache[sd]|reach|enters?|entered|(?:returns?|returned|came|went|walked|rode|ran|climbed|hurried|marched|sailed) to|(?:returns?|returned|comes?|came|goes|go|went|steps?|stepped|walks?|walked|slips?|slipped|climbs?|climbed|strides?|strode|rides?|rode|runs?|ran|crawls?|crawled|stumbles?|stumbled) (?:into|onto|inside|aboard))";
const notAPlace = /^(?:(?:a|an|the|his|her|their|your)\s+)?(?:(?:great|deep|terrible|some|real|good|bad|no)\s+)?(?:trouble|pain|love|tears|shock|danger|doubt|charge|silence|hurry|haste|mourning|thought|agony|despair|fear|anger|rage|disguise|debt|command|control|prayer|conversation|agreement|time|peace|mood|state|ease|work|rest|war|way|own|teens|twenties|thirties|forties|fifties|sixties|dream|dreams|mind|memory|rags|bed clothes|edge|end|odds|risk|fault|once|last|least|first|element|fire|story|tale|loss|verge|brink|guard|attack|position|favou?r|mercy|truth|matter|subject)\b/iu;
const goalVerb = "(?:(?:wants?|wanted|intends?|intended|plans?|planned|hopes?|hoped|aims?|aimed|means?|meant|vows?|vowed|resolves?|resolved|decides?|decided|longs?|longed)(?: to)?|seeks?|sought|(?:is|was|are|were) (?:determined|resolved|desperate) to)";
/** A state the same sentence ends: "unconscious for an hour", "bleeding until Tom came". */
const endsAfter = /^\s*(?:no (?:longer|more)\b|for (?:a|an|the|one|two|three|four|five|six|several|some|many|most|days|hours|weeks|years|moments)\b|until\b|when\b|last\b)/iu;
/** "Mara was wounded" describes her. "Mara wounded the guard" does not, and neither does "hurt Tom". */
const takesObject = /^\s+(?:the|a|an|his|her|their|him|them|you|your|it|two|three)\b/iu;

/** Words that move a state into a tale, a game or a figure of speech. */
const figurative = /\b(?:wars?|acts?|scenes?|tales?|story|stories|songs?|versions?|plays?|games?|paintings?|portraits?|pictures?|pride|spirit|minds?|words|feelings|memory|it)\b/iu;
/** What may follow a state in its clause: nothing, an adverb, or where and how it came about. "Sick of the noise" is not sickness. */
const tailPattern = new RegExp(`^\\s*(?:${ADV}(?:\\s+|(?=[^\\p{L}])|$))*(?:(?:in|at|on|near|among|amid|beside|by|beneath|under|against|behind|from|inside|outside|across|over|after|during|with (?=(?:a|an|the|his|her|their|your|hunger|cold|fever|exhaustion|pain|thirst|blood)(?![\\p{L}])))(?:\\s*[\\p{L}'-]+){1,9})?[^\\p{L}]*$`, "iu");
const plainTail = (rest: string) => tailPattern.test(rest) && !figurative.test(rest);

function valuePredicate(field: CastTrackedField, value: string, pre: string, post: string, tail: string, inherited: boolean, limb: boolean): boolean {
  const bare = value.replace(new RegExp(`^${DETERMINER}\\s+`, "iu"), "");
  if (field === "state.condition") {
    if (endsAfter.test(post)) return false;
    if (conditionVerb.test(value)) return !limb && !figurative.test(tail) && exact(ADVS).test(pre);
    if (!conditionNoun.test(bare) && (conditionParticiple.test(value) ? figurative.test(tail) : !plainTail(tail))) return false;
    if (conditionParticiple.test(value)) return exact(inherited ? `(?:${COPULA}\\s+)?${ADVS}` : `${ADVS}${COPULA}\\s+${ADVS}`).test(pre);
    if (conditionAdjective.test(value) || limb && conditionOfLimb.test(value))
      return !takesObject.test(post) && exact(inherited ? `(?:${COPULA}\\s+)?${ADVS}` : `${ADVS}${COPULA}\\s+${ADVS}`).test(pre);
    return !limb && conditionNoun.test(bare) && exact(`${ADVS}(?:has|have|had|nurses|nursed|suffers from|suffered from|bears|bore)\\s+${ARTICLE}${ADJECTIVES}`).test(pre);
  }
  if (limb) return false;
  if (field === "state.clothing") return garment.test(value) && (removeVerb.test(value) ? exact(ADVS).test(pre)
    : exact(`${ADVS}${wearVerb}\\s+${ARTICLE}(?:pair of\\s+)?${ADJECTIVES}`).test(pre));
  if (field === "state.location") return !notAPlace.test(value) && !endsAfter.test(post) && exact(`${ADVS}(?:${presence}|${arrival})\\s+${ARTICLE}${ADJECTIVES}`).test(pre);
  if (field === "story.goals") return !/^(?:nothing|something|more|it|that|this|them|him|her|no)$/iu.test(value) && exact(`${ADVS}${goalVerb}\\s+${ARTICLE}`).test(pre);
  return false;
}

/** The field a possessed feature belongs to: "Mara's hair is red". */
const features: Partial<Record<CastTrackedField, string>> = {
  "appearance.hair": "(?:hair|beard|braids?)", "appearance.eyes": "eyes", "appearance.skinOrComplexion": "(?:skin|complexion)",
  "appearance.face": "face", "appearance.build": "build", "story.voiceAndMannerisms": "voice"
};
const stableCues: Partial<Record<CastTrackedField, RegExp>> = {
  "story.background": /\b(?:born|raised|grew up|orphan(?:ed)?|former|once)\b/iu,
  "story.personality": /\b(?:kind|cruel|patient|impatient|generous|cautious|brave|cowardly|stubborn|honest|dishonest|proud|humble|shy|cheerful|gloomy|loyal|reckless|curious|greedy|gentle|stern|quiet|talkative)\b/iu,
  "story.motivations": /\S/u, "story.voiceAndMannerisms": /\b(?:voice|accent|lisp|stutter|softly|loudly|whisper|drawl|laugh)\b/iu,
  "appearance.description": /\b(?:eyes?|hair|face|skin|tall|short|scars?|beard|braids?|freckles|tattoos?)\b/iu,
  "appearance.eyes": /\beyes?\b/iu, "appearance.hair": /\b(?:hair|braids?|beard|bald)\b/iu, "appearance.face": /\b(?:face|scars?|freckles|nose|jaw|chin|cheekbones?)\b/iu,
  "appearance.skinOrComplexion": /\b(?:skin|complexion|freckles)\b/iu, "appearance.build": /\b(?:build|tall|short|slender|stocky|thin|broad|muscular|lean|heavyset)\b/iu,
  "appearance.ancestryOrSpecies": /\b(?:elf|elven|dwarf|dwarven|human|orc|orcish|halfling|gnome|goblin|troll|giant|android|vampire|werewolf)\b/iu,
  "appearance.apparentAge": /\b(?:years? old|old|young|elderly|middle-aged|teenage|teenager|in (?:his|her|their) (?:teens|twenties|thirties|forties|fifties|sixties|seventies))\b/iu,
  "appearance.genderPresentation": /\b(?:masculine|feminine|androgynous)\b/iu,
  "appearance.distinguishingFeatures": /\b(?:scars?|tattoos?|birthmark|eyepatch|missing|freckles|limp|brand|piercings?)\b/iu
};
function stablePredicate(field: CastTrackedField, value: string, pre: string): boolean {
  if (field === "story.role") return exact(`${ADVS}(?:(?:is|was) (?:a|an|the)|(?:works|worked|serves|served) as (?:a|an|the))\\s+`).test(pre) || /^(?:a|an|the)\s/iu.test(value) && exact(`${ADVS}(?:is|was|works as|worked as|serves as|served as)\\s+`).test(pre);
  if (field === "identity.pronouns") return exact("uses?\\s+").test(pre) && /^(?:she|he|they)\b/iu.test(value);
  if (!stableCues[field]?.test(value)) return false;
  if (field === "story.motivations") return exact(`${ADVS}(?:is|was) driven by\\s+${ARTICLE}`).test(pre);
  if (field === "story.personality") return exact(`${ADVS}(?:is|was)\\s+${ADVS}`).test(pre);
  return exact(`${ADVS}(?:has|had|is|was|speaks|spoke)\\s+(?:with\\s+)?${ARTICLE}`).test(pre);
}

const DEATH = `(?:(?:is|was|are|were|'s|'re|lies|lay|falls|fell|drops|dropped)\\s+${ADVS}(?:down\\s+)?dead(?!\\s+(?:tired|drunk|set|serious|certain|weight|calm|asleep|silent|sure|ahead|on|still|end|to|against|last|center|centre|even|wrong|right)\\b|-)|(?:has |had )?(?:died|perished)(?!\\s+(?:down|away|out|laughing|inside|a little)\\b)|dies(?!\\s+(?:down|away|out|laughing|inside|a little|if|unless)\\b)|(?:is|was|were|are|has been|had been)\\s+${ADVS}(?:killed|slain|murdered|executed|beheaded|hanged|assassinated|put to death)|(?:draws?|drew|takes?|took|breathes?|breathed)\\s+(?:one|his|her|their|your|a)\\s+(?:last|final|dying)(?:\\s+breath)?(?!\\s+(?:look|sip|bite|step|chance|swing|shot|bow))|(?:bleeds|bled) out|(?:succumbs|succumbed) to)`;
const GONE_MARK = "(?:for good(?!\\s+(?:measure|reason|luck|cause|behaviou?r|money))|forever|for ever|never to return|never to be seen again)";
const GROUP_LEFT = "(?:party|company|group|crew|order|guild|expedition|caravan|band|city|town|village|country|kingdom|island|valley|realm|land|service)";
const statusOf: Record<CastStatus, { after: RegExp; possessed?: RegExp }> = {
  dead: { after: new RegExp(`^\\s*${ADVS}${DEATH}(?![\\p{L}])`, "iu"), possessed: /^\s*(?:'s?)?\s*heart\s+(?:stops|stopped)\b/iu },
  missing: { after: new RegExp(`^\\s*${ADVS}(?:(?:is|was|are|were|has been|had been|remains|remained|goes|went)\\s+${ADVS}missing(?!\\s+(?:a|an|the|his|her|their|your|one|two|three|some|from|out)\\b)|(?:is|was|are|were)\\s+nowhere to be (?:found|seen)|(?:(?:has|had)\\s+)?(?:vanished|disappeared)\\s+without (?:a )?trace)(?![\\p{L}])`, "iu"),
    possessed: /^\s*(?:'s?)?\s*whereabouts\s+(?:are|were|remain|remained)\s+unknown\b/iu },
  departed: { after: new RegExp(`^\\s*${ADVS}(?:(?:(?:has|had)\\s+)?(?:(?:left|leaves|leave)(?!\\s+(?:a|an|the|his|her|their|your)\\s+(?:[\\p{L}-]+\\s+){0,2}?(?!${GROUP_LEFT}(?![\\p{L}]))[\\p{L}-]+\\s+${GONE_MARK})|departed|departs|depart|rode|rides|sailed|sails|walked|walks|moved|moves|went|goes)(?:\\s+(?!if\\b|unless\\b|not\\b)[\\p{L}'-]+){0,8}\\s*,?\\s*${GONE_MARK}|(?:is|was|are|were) gone ${GONE_MARK})(?![\\p{L}])`, "iu") },
  alive: { after: new RegExp(`^\\s*${ADVS}(?:(?:is|was|are|were|'s|'re)\\s+${ADVS}(?:alive|back)(?!\\s+(?:to|then)\\b)|(?:has |had )?(?:returns?|returned|reappears?|reappeared)(?=\\s*(?:$|[^\\p{L}\\s]|(?:to|from|at|in|with|home|alive|safe|safely|and|on|by|after|before)(?![\\p{L}])))|(?:comes|came|come) back|(?:is|was) found (?:alive|safe))(?![\\p{L}])`, "iu") }
};
const leftTheGroup = new RegExp(`^\\s*${ADVS}(?:(?:has|had)\\s+)?(?:left|leaves|leave|quits?|deserts?|deserted)\\s+the\\s+(?:party|company|group|crew|order|guild|expedition|caravan|band)(?![\\p{L}])`, "iu");
const LEAD = `(?:(?:and|but|so|then|now|still|yet|soon|later|finally|again|outside|inside|meanwhile|there|at last|${ADV})\\s+|(?:by|at|in|after|before|on|until|during)\\s+(?:the\\s+|a\\s+|that\\s+)?[\\p{L}]+\\s+)*`;

/** Speech, conjunctions and short openings may stand before the subject. Anything else makes it part of another phrase. */
const leadPattern = new RegExp(`^[\\s${MASK}]*${LEAD}$`, "iu");

type Located = { paragraph: string; masked: string; sentences: FactSentence[]; mentions: Mention[]; clauses: Clause[][] };
function locate(paragraph: string, subject: FactSubject, others: readonly FactSubject[], keepSpeech = false): Located {
  const sentences = factSentences(paragraph), text = plain(paragraph);
  let masked = text;
  if (!keepSpeech) for (const span of speechSpans(paragraph)) masked = masked.slice(0, span.start) + MASK.repeat(span.end - span.start) + masked.slice(span.end);
  const mentions = mentionsIn(text, masked, subject, others);
  return { paragraph: text, masked, sentences, mentions, clauses: sentences.map((sentence) => clausesOf(sentence, masked, mentions)) };
}

/** A pronoun names one character only when nobody else in the paragraph can be meant (Ruling 5). */
function pronounMeansSubject(located: Located, mention: Mention, subject: FactSubject, others: readonly FactSubject[]): boolean {
  if (located.mentions.some((item) => item.kind === "unnamed" || item.kind === "group")) return false;
  // A character found in this turn has an empty identity, which still counts.
  const named = new Set(located.mentions.filter((item) => item.start < mention.start && item.characterId !== undefined).map((item) => item.characterId!));
  if (!named.has(subject.characterId)) return false;
  const all = [subject, ...others];
  // A name that speech alone holds still makes the pronoun ambiguous.
  for (const person of others) if (person.names.some((name) => !/^you$/iu.test(name) && new RegExp(word(escape(plain(name))), "u").test(located.paragraph.slice(0, mention.start)))) named.add(person.characterId);
  if (mention.form === "they") return named.size === 1 && (subject.pronouns === null || subject.pronouns === "they");
  const fits = [...named].filter((id) => { const pronouns = all.find((person) => person.characterId === id)!.pronouns; return pronouns === null || pronouns === mention.form; });
  return fits.length === 1 && fits[0] === subject.characterId;
}

type Reading = { pre: string; limb: boolean; inherited: boolean; end: number };
/** How a clause names the subject, or null when it speaks about somebody or something else. */
function readSubject(located: Located, sentenceIndex: number, clauseIndex: number, until: number, subject: FactSubject, others: readonly FactSubject[], pointOfView: boolean, pronounsAllowed: boolean): Reading | null {
  const clauses = located.clauses[sentenceIndex]!, clause = clauses[clauseIndex]!;
  const means = (mention: Mention) => mention.kind === "subject" && !others.some((person) => person.names.some((name) => plain(name) === mention.name))
    || mention.kind === "you" && pointOfView && pronounsAllowed
    || mention.kind === "pronoun" && pronounsAllowed && pronounMeansSubject(located, mention, subject, others);
  const inClause = located.mentions.filter((item) => item.start >= clause.start && item.start < until && item.end <= clause.end);
  const opening = inClause.find((item) => leadPattern.test(located.masked.slice(clause.start, item.start)));
  if (opening) {
    const rest = inClause.filter((item) => item !== opening);
    if (opening.possessive) {
      const after = located.masked.slice(opening.end, until), limb = new RegExp(`^(?:'s?)?\\s+${BODY}(?![\\p{L}])`, "iu").exec(after);
      return limb && means(opening) && !rest.some((item) => !item.possessive) ? { pre: after.slice(limb[0].length), limb: true, inherited: false, end: opening.end + limb[0].length } : null;
    }
    const partner = rest.find((item) => item.start > opening.end && /^\s+and\s+$/iu.test(located.masked.slice(opening.end, item.start)));
    const last = partner ?? opening;
    if (rest.some((item) => item !== partner && !item.possessive) || !(means(opening) || partner && means(partner))) return null;
    return { pre: located.masked.slice(last.end, until), limb: false, inherited: false, end: last.end };
  }
  if (inClause.some((item) => !item.possessive)) return null;
  // "Mara sat down, bleeding", "and is exhausted": the subject of the clause before. A relative clause between them does not count.
  if (!/^(?:|and|but|or|yet|who)$/u.test(clause.opener)) return null;
  for (let index = clauseIndex - 1; index >= 0; index--) {
    const before = clauses[index]!;
    if (/^(?:who|whose|whom|which|that)$/u.test(before.opener) && clause.opener !== "who") continue;
    const people = located.mentions.filter((item) => item.start >= before.start && item.end <= before.end && !item.possessive);
    if (!people.length) { if (before.governor && !clause.governor) return null; continue; }
    const pre = located.masked.slice(clause.start, until);
    // A participle after two people can describe either one.
    if (people.length > 1 && !new RegExp(`^\\s*${ADVS}${COPULA}\\s`, "iu").test(pre)) return null;
    if (!leadPattern.test(located.masked.slice(before.start, people[0]!.start)) || !means(people[0]!)) return null;
    return { pre, limb: false, inherited: true, end: clause.start };
  }
  return null;
}

const drop = (reason: string): FactDecision => ({ kind: "drop", reason });
function quoteRanges(paragraph: string, quote: string): Span[] {
  const ranges: Span[] = [];
  if (!quote) return ranges;
  for (let start = paragraph.indexOf(quote); start >= 0; start = paragraph.indexOf(quote, start + 1)) ranges.push({ start, end: start + quote.length });
  return ranges;
}
const touches = (span: Span, ranges: readonly Span[]) => ranges.some((range) => range.start < span.end && range.end > span.start);

type StatusReading = "stated" | "claimed" | null;
function readStatus(located: Located, ranges: readonly Span[], status: CastStatus, subject: FactSubject, others: readonly FactSubject[], pointOfView: boolean): StatusReading {
  let claimed = false;
  const names = subject.names.filter((name) => !/^you$/iu.test(name)).map((name) => escape(plain(name))).join("|");
  for (const [sentenceIndex, sentence] of located.sentences.entries()) {
    if (!touches(sentence, ranges)) continue;
    const text = located.masked.slice(sentence.start, sentence.end);
    if (/\?["”»’']?\s*$/u.test(text) || framedBefore(located.sentences, located.masked, sentenceIndex, false)) continue;
    const found = (governor: Governor | null | undefined) => { if (!governor) return "stated" as const; if (governor === "report") claimed = true; return null; };
    if (status === "missing" && names && new RegExp(`^\\s*(?:and\\s+|but\\s+|still,?\\s+)?(?:nobody|no one|no-one)\\s+(?:here\\s+)?(?:knows|knew)\\s+where\\s+(?:${names})\\s+(?:is|was|has gone|had gone|went)(?![\\p{L}])`, "iu").test(text)
      && found(hearsay.test(text) ? "report" : null)) return "stated";
    for (const [clauseIndex, clause] of located.clauses[sentenceIndex]!.entries()) {
      const people = located.mentions.filter((item) => item.start >= clause.start && item.end <= clause.end);
      // "Mara killed Tom." The killer opens the clause, and only adverbs stand before the verb.
      if (status === "dead") for (const target of people.filter((item) => item.kind === "subject" && !item.possessive)) {
        const killer = people[0]!;
        if (killer !== target && !killer.possessive && leadPattern.test(located.masked.slice(clause.start, killer.start))
          && new RegExp(`^\\s+${ADVS}(?:kills|killed|slays|slew|murders|murdered|executes|executed|beheads|beheaded|strangled)\\s+$`, "iu").test(located.masked.slice(killer.end, target.start)) && plainTail(located.masked.slice(target.end, clause.end)) && found(clause.governor)) return "stated";
      }
      const opening = people.find((item) => leadPattern.test(located.masked.slice(clause.start, item.start)));
      if (opening?.possessive) {
        if (opening.kind === "subject" && statusOf[status].possessed?.test(located.masked.slice(opening.end, clause.end)) && found(clause.governor)) return "stated";
        continue;
      }
      // "Mara and Tom are dead" speaks about both.
      const partner = opening ? people.find((item) => !item.possessive && item.start > opening.end && /^\s+and\s+$/iu.test(located.masked.slice(opening.end, item.start))) : undefined;
      const reading = readSubject(located, sentenceIndex, clauseIndex, (partner ?? opening)?.end ?? clause.start, subject, others, pointOfView, true);
      if (!reading) continue;
      const from = partner?.end ?? reading.end, rest = located.masked.slice(from, sentence.end);
      const matched = statusOf[status].after.exec(rest) ?? (status === "departed" ? leftTheGroup.exec(rest) : null);
      if (!matched) continue;
      // Only a lasting exit may run past its clause, and nobody else may stand in it.
      if (status === "departed" ? located.mentions.some((item) => item.kind !== "group" && item.start >= from && item.end <= from + matched[0].length && !item.possessive) : from + matched[0].trimEnd().length > clause.end) continue;
      if (status === "departed" && /^\s*(?:for (?:an?|the) (?:hour|moment|while|day|night|morning|evening))\b/iu.test(rest.slice(matched[0].length))) continue;
      const after = located.masked.slice(from + matched[0].length, clause.end);
      if (figurative.test(after) || status === "dead" && !/\b(?:to|last|final|dying)$/iu.test(matched[0]) && !plainTail(after)) continue;
      if (status === "missing" && !/^\s*(?:now|still|again|today|since\b.*|in the (?:hills|woods|forest|mountains|storm|snow|dark|marsh|desert|fog))?[^\p{L}]*$/iu.test(after)) continue;
      if (found(clause.governor)) return "stated";
    }
  }
  return claimed ? "claimed" : null;
}

function decideStatus(located: Located, ranges: readonly Span[], input: Parameters<typeof decideFactV2>[0], pointOfView: boolean): FactDecision {
  const status = input.value as CastStatus;
  if (!Object.hasOwn(statusOf, status)) return drop("unsupported_value");
  const reading = input.mode === "fact" ? readStatus(located, ranges, status, input.subject, input.others, pointOfView) : null;
  if (reading === "stated") {
    if (input.currentStatus === "dead" && status !== "dead") return { kind: "review", reason: STATUS_AFTER_DEATH_REASON };
    if (status === "alive" && input.currentStatus !== "missing" && input.currentStatus !== "departed") return drop("status_unchanged");
    return { kind: "publish" };
  }
  // What a speaker says about a named person is worth a question, and no more.
  const spoken = reading === "claimed" || located.sentences.flatMap((sentence) => sentence.speech).some((span) => {
    if (!touches(span, ranges)) return false;
    const said = input.paragraph.slice(span.start, span.end).replace(/^[\s"“”«»„‘'—–-]+|["“”»’']+$/gu, "");
    const inner = locate(said, input.subject, input.others, true);
    // "Dead, he told me" has no name, and "you" inside speech is whoever listens.
    return readStatus(inner, [{ start: 0, end: said.length }], status, input.subject, input.others, false) !== null && inner.mentions.some((item) => item.kind === "subject");
  });
  if (!spoken) return drop("unsupported_status");
  if (status === "alive" && !["missing", "departed", "dead"].includes(input.currentStatus ?? "")) return drop("status_unchanged");
  return input.currentStatus === status ? drop("status_unchanged") : { kind: "review", reason: STATUS_CLAIM_REASON };
}

export function decideFactV2(input: { paragraph: string; quote: string; field: CastTrackedField; value: string; mode: "fact" | "claim";
  subject: FactSubject; others: readonly FactSubject[]; pointOfViewCharacterId: string | null; currentStatus?: CastStatus | undefined }): FactDecision {
  const ranges = quoteRanges(input.paragraph, input.quote);
  if (!ranges.length) return drop("quote_not_in_source");
  const pointOfView = input.subject.characterId === input.pointOfViewCharacterId;
  const located = locate(input.paragraph, input.subject, input.others);
  if (input.field === "state.status") return decideStatus(located, ranges, input, pointOfView);
  if (input.mode !== "fact") return drop("claim_not_fact");
  const value = plain(input.value.trim());
  if (!value) return drop("unsupported_value");
  const situation = isCastStateField(input.field);
  let reason = "unsupported_subject", published = false;
  for (const match of plain(input.paragraph).matchAll(new RegExp(word(escape(value).replace(/\s+/gu, "\\s+")), "giu"))) {
    const at = { start: match.index, end: match.index + match[0].length };
    if (!ranges.some((range) => range.start <= at.start && range.end >= at.end)) continue;
    if (located.masked.slice(at.start, at.end).includes(MASK)) { reason = "claim_not_fact"; continue; }
    const sentenceIndex = located.sentences.findIndex((sentence) => sentence.start <= at.start && sentence.end >= at.end);
    const sentence = located.sentences[sentenceIndex];
    if (!sentence) continue;
    if (/\?["”»’']?\s*$/u.test(sentence.text)) { reason = "question"; continue; }
    if (framedBefore(located.sentences, located.masked, sentenceIndex, !situation)) { reason = "not_present"; continue; }
    const clauseIndex = located.clauses[sentenceIndex]!.findIndex((clause) => clause.start <= at.start && clause.end > at.start);
    const clause = located.clauses[sentenceIndex]![clauseIndex];
    if (!clause) continue;
    if (clause.governor) { reason = clause.governor === "report" ? "claim_not_fact" : clause.governor === "condition" ? "conditional" : "not_actual"; continue; }
    const post = located.masked.slice(at.end, sentence.end);
    if (situation) {
      const reading = readSubject(located, sentenceIndex, clauseIndex, at.start, input.subject, input.others, pointOfView, true);
      if (reading && valuePredicate(input.field, value, reading.pre, post, located.masked.slice(at.end, Math.max(at.end, clause.end)), reading.inherited, reading.limb)) published = true;
      else if (reading) reason = "unsupported_field";
      continue;
    }
    // Lasting fields need the name itself, in the clause that holds the value.
    const opening = located.mentions.find((item) => item.kind === "subject" && item.start >= clause.start && item.end <= at.start
      && leadPattern.test(located.masked.slice(clause.start, item.start)));
    if (!opening || input.others.some((person) => person.names.some((name) => plain(name) === opening.name))) continue;
    const pre = located.masked.slice(opening.end, at.start), feature = features[input.field];
    if (opening.possessive ? feature !== undefined && new RegExp(`^(?:'s?)?\\s+${feature}\\s+(?:is|are|was|were)\\s+${ADVS}$`, "iu").test(pre) : stablePredicate(input.field, value, pre)) published = true;
    else reason = "unsupported_field";
  }
  return published ? { kind: "publish" } : drop(reason);
}

/** Whether a quote names somebody who is there, and not only in a condition, a plan or a fantasy. */
export function namesActualPersonV2(paragraph: string, quote: string, names: readonly string[]): boolean {
  const ranges = quoteRanges(paragraph, quote), nobody: FactSubject = { characterId: "", names, pronouns: null };
  const located = locate(paragraph, nobody, [], true);
  const mentions = located.mentions.filter((item) => (item.kind === "subject" || item.kind === "you") && touches(item, ranges));
  if (!mentions.length) return true;
  return mentions.some((mention) => {
    const index = located.sentences.findIndex((sentence) => sentence.start <= mention.start && sentence.end >= mention.end);
    if (index < 0 || /\b(?:hopes? to meet|plans? to meet|imagines?|imagined|hypothetical)\b/iu.test(located.sentences[index]!.text)) return false;
    return located.clauses[index]!.find((clause) => clause.start <= mention.start && clause.end >= mention.end)?.governor !== "condition";
  });
}

/** A person may attach a value to somebody only when the narration itself states it, whoever it is about. */
export function statesValueV2(paragraph: string, quote: string, value: string): boolean {
  const ranges = quoteRanges(paragraph, quote), located = locate(paragraph, { characterId: "", names: [], pronouns: null }, []);
  return [...plain(paragraph).matchAll(new RegExp(word(escape(plain(value.trim())).replace(/\s+/gu, "\\s+")), "giu"))].some((match) => {
    const at = { start: match.index, end: match.index + match[0].length };
    if (!ranges.some((range) => range.start <= at.start && range.end >= at.end) || located.masked.slice(at.start, at.end).includes(MASK)) return false;
    const index = located.sentences.findIndex((sentence) => sentence.start <= at.start && sentence.end >= at.end);
    if (index < 0 || /\?["”»’']?\s*$/u.test(located.sentences[index]!.text) || framedBefore(located.sentences, located.masked, index, true)) return false;
    const clause = located.clauses[index]!.find((item) => item.start <= at.start && item.end > at.start);
    return !!clause && !clause.governor && !/\b(?:not|never|no longer|without|neither|nor|cannot)\b|n't\b/iu.test(clause.text);
  });
}

/** Verbs that only move a garment around. Someone who mends a shirt does not wear it. */
const handles = /\b(?:picks?|picked|holds?|held|carr(?:y|ies|ied)|folds?|folded|hands?|handed|gives?|gave|offers?|offered|brings?|brought|fetch(?:es|ed)?|buys?|bought|sells?|sold|mends?|mended|sews?|sewed|wash(?:es|ed)?|dries|dried|looks?|looked|sees?|saw|finds?|found|admires?|admired|touch(?:es|ed)?|lays?|laid|packs?|packed|unpacks?|unpacked|hangs?|hung|drops?|dropped|lends?|lent|borrows?|borrowed|steals?|stole|shows?|showed|choos(?:es|e)|chose|takes?|took|leaves?|left|reach(?:es|ed)?|grabs?|grabbed|searches|searched)\b/iu;
const dresses = /\b(?:wear(?:s|ing)?|wore|dress(?:es|ed)?|clad|dons?|donned|(?:puts?|pulls?|pulled|slips?|slipped|shrugs?|shrugged|throws?|threw|tugs?|tugged|has|had|with) (?:\S+ ){0,2}on|(?:into|in))\b/iu;
/** "You take the coat from its hook and put it on." */
const putsItOn = /\b(?:(?:puts?|pulls?|pulled|slips?|slipped|shrugs?|shrugged|throws?|threw|tugs?|tugged) (?:it|them) (?:back )?on|(?:puts?|pulls?|pulled|slips?|slipped|shrugs?|shrugged|throws?|threw) on|(?:shrugs?|shrugged|slips?|slipped|gets?|got|climbs?|climbed) into (?:it|them)|(?:wears?|wore|dons?|donned|buttons?|buttoned|zips?|zipped|laces?|laced|ties?|tied) (?:it|them))\b/iu;
/** Somebody who rolls up the sleeves puts nothing on. */
const garmentPart = /^(?:(?!with\s|of\s)[\p{L}-]+\s+){0,3}(?:sleeves?|collars?|cuffs?|hems?|buttons?|buckles?|laces|pockets?|lapels?)$/iu;
/** "Around Tom's shoulders" is on Tom. "On Tom's chair" and "over Tom's arm" are not. */
const onBody = /^(?:'s?)?\s+(?:[\p{L}-]+\s+){0,2}(?:shoulders?|neck|head|hair|ears?|face|back|chest|waist|hips?|body|hands?|fingers?|wrists?|feet|foot)(?![\p{L}])/iu;
const notYet = /\b(?:will|would|shall|should|could|can|may|might|must|ought|needs?|going to|about to|(?:want|plan|intend|hope|mean|decide|wish|long|refuse|forget|try|tries|offer|promise|agree|threaten)\p{L}* to)\b|'ll\b|'d\b/iu;
const notSo = /\b(?:not|never|no longer|without|neither|nor|cannot)\b|n't\b/iu;
/** A person in a picture is not there. */
const likeness = /\b(?:portrait|painting|picture|photograph|photo|statue|drawing|poster|film|sketch)\b/iu;
const subordinate = /^(?:while|when|whenever|because|though|although|until|till|before|after|since|as|that|which|who|whose|whom|where|if|unless|whether|than|like|as if|as though|even if|only if)$/u;
const participle = new RegExp(`^\\s*${ADVS}(?:dressed|clad|wrapped|wearing|bundled|in)(?![\\p{L}])`, "iu");

const PREPOSITION = "(?:in|inside|into|at|on|near|by|behind|beside|outside|under|before|after|from|with|during|until|of|to)";
const preposition = new RegExp(`(?<![\\p{L}])${PREPOSITION}\\s+$`, "iu");
const placeLead = new RegExp(`^[\\s${MASK}]*(?:(?:and|but|so|then|now|later|up|down|back|out|over)\\s+)*${PREPOSITION}\\s+(?:[\\p{L}'-]+\\s+){1,4}$`, "iu");
const startsNoName = /^(?:dressed|clad|wrapped|wearing|bundled|barefoot|back|up|down|out|over|upstairs|downstairs|home|alone|once|halfway|deep|high|far)$/iu;

type Actors = { people: Mention[]; end: number };
/** Who acts in a clause: the people that open it, or those of the clause that it continues. */
function actorsOf(located: Located, sentenceIndex: number, clauseIndex: number): Actors | null {
  const clauses = located.clauses[sentenceIndex]!, clause = clauses[clauseIndex]!;
  const openingOf = (item: Clause) => {
    const people = located.mentions.filter((mention) => mention.start >= item.start && mention.end <= item.end);
    const first = people.find((mention) => leadPattern.test(located.masked.slice(item.start, mention.start)));
    // "Back in your room Tom puts on a coat": the words before Tom only say where.
    const opening = first && !(first.possessive && preposition.test(located.masked.slice(item.start, first.start))) ? first
      : people.find((mention) => { const before = located.masked.slice(item.start, mention.start); return !mention.possessive && placeLead.test(before) && !preposition.test(before); }) ?? first;
    if (!opening) return null;
    if (opening.possessive) return { people: [], end: opening.end };
    const partner = people.find((mention) => mention.start > opening.end && /^\s+and\s+$/iu.test(located.masked.slice(opening.end, mention.start)));
    return { people: partner ? [opening, partner] : [opening], end: (partner ?? opening).end };
  };
  const own = openingOf(clause);
  if (own) return own.people.length ? own : null;
  if (!/^(?:|and|but|or|yet|then)$/u.test(clause.opener)) return null;
  for (let index = clauseIndex - 1; index >= 0; index--) {
    const before = clauses[index]!;
    // "Tom packs while you wait, and puts on a coat": the comma leads back past the clause in between.
    if (clause.punctuated && index > 0 && subordinate.test(before.opener)) continue;
    const found = openingOf(before);
    if (found) return found.people.length ? { people: found.people, end: clause.start } : null;
  }
  return null;
}

/**
 * Whether one reported garment is on, or off, this person. A model has already read the passage, so no list of garments or verbs is needed.
 * This looks for what speaks against its answer: speech, a question, a plan, a memory, a negation, or another person.
 */
export function decideGarmentV3(input: { paragraph: string; quote: string; item: string; worn: boolean; subject: FactSubject; others: readonly FactSubject[];
  pointOfViewCharacterId: string | null; /** What the garment may be called instead, when the outfit has it under another name. */ alsoCalled?: string }): FactDecision {
  const ranges = quoteRanges(input.paragraph, input.quote);
  if (!ranges.length) return drop("quote_not_in_source");
  if (garmentPart.test(input.item.trim())) return drop("not_a_garment");
  const { subject, others } = input, pointOfView = subject.characterId === input.pointOfViewCharacterId;
  const read = locate(input.paragraph, subject, others);
  // "Dressed" and "Back" at the start of a sentence are no names.
  const located = { ...read, mentions: read.mentions.filter((mention) => mention.kind !== "unnamed" || !startsNoName.test(read.masked.slice(mention.start, mention.end))) };
  const find = (text: string) => text.trim() ? [...plain(input.paragraph).matchAll(new RegExp(word(escape(plain(text.trim())).replace(/\s+/gu, "\\s+")), "giu"))]
    .map((match) => ({ start: match.index, end: match.index + match[0].length })).filter((at) => ranges.some((range) => range.start <= at.start && range.end >= at.end)) : [];
  /** Under a name the quote does not have, the garment is wherever the quote ends. */
  const lastWords = () => ranges.flatMap((range) => { const last = /[\p{L}\p{N}]+[^\p{L}\p{N}]*$/u.exec(input.paragraph.slice(range.start, range.end)); return last ? [{ start: range.start + last.index, end: range.start + last.index + 1 }] : []; });
  const named = find(input.item), renamed = named.length || input.alsoCalled === undefined ? named : find(input.alsoCalled);
  // Only something that comes off may have another name: nobody can put on what the quote does not name.
  const places = renamed.length || input.alsoCalled === undefined || input.worn ? renamed : lastWords();
  if (!places.length) return drop("item_not_in_quote");
  const means = (mention: Mention) => mention.kind === "subject" && !others.some((person) => person.names.some((name) => plain(name) === mention.name))
    || mention.kind === "you" && pointOfView || mention.kind === "pronoun" && pronounMeansSubject(located, mention, subject, others);
  /** A pronoun that fits the person is no sign of somebody else. */
  const isOther = (mention: Mention) => !means(mention) && (mention.kind !== "pronoun" || subject.pronouns !== null && mention.form !== subject.pronouns);
  const judge = (at: Span): string | null => {
    if (located.masked.slice(at.start, at.end).includes(MASK)) return "claim_not_fact";
    const sentenceIndex = located.sentences.findIndex((sentence) => sentence.start <= at.start && sentence.end >= at.end), sentence = located.sentences[sentenceIndex];
    if (!sentence) return "unsupported_subject";
    if (/\?["”»’']?\s*$/u.test(sentence.text)) return "question";
    if (framedBefore(located.sentences, located.masked, sentenceIndex, false)) return "not_present";
    const clauses = located.clauses[sentenceIndex]!, clauseIndex = clauses.findIndex((clause) => clause.start <= at.start && clause.end > at.start), clause = clauses[clauseIndex];
    if (!clause) return "unsupported_subject";
    if (clause.governor) return clause.governor === "report" ? "claim_not_fact" : clause.governor === "condition" ? "conditional" : "not_actual";
    const before = located.masked.slice(clause.start, at.start), after = located.masked.slice(at.end, clause.end);
    if (notSo.test(before)) return "negated_evidence";
    if (notYet.test(before)) return "not_actual";
    const people = located.mentions.filter((mention) => mention.start >= clause.start && mention.end <= clause.end);
    const owner = people.findLast((mention) => mention.possessive && mention.end <= at.start && /^(?:'s?)?\s+(?:[\p{L}-]+\s+){0,3}$/u.test(located.masked.slice(mention.end, at.start)));
    const actors = actorsOf(located, sentenceIndex, clauseIndex);
    /** "Tom helps you into a coat", "she drapes a shawl over Mara's shoulders". */
    const between = people.filter((mention) => mention.end <= at.start && mention.start >= (actors?.end ?? 0) && !actors?.people.includes(mention) && mention !== owner), nearest = between.at(-1);
    const isDressed = (mention: Mention) => !mention.possessive || onBody.test(located.masked.slice(mention.end));
    const receivers = people.filter((mention) => !actors?.people.includes(mention) && mention !== owner && (mention.end <= at.start
      ? mention === nearest && (!mention.possessive || /^\s+(?:into|in)\b/iu.test(located.masked.slice(mention.end))) && /\b(?:into|in|on|with)\b/iu.test(located.masked.slice(mention.end, at.start))
      : isDressed(mention) && (/^\s*(?:over|around|about|on|onto|upon)\s+$/iu.test(located.masked.slice(at.end, mention.start))
        // "The hat slides down over your ears"
        || mention.possessive && /^(?:\s+[\p{L}-]+){1,3}\s+(?:over|around|about|onto|upon)\s+$/iu.test(located.masked.slice(at.end, mention.start)))));
    /** "You take off the cloak and lay it around Tom's shoulders", "Tom finds a coat and helps you into it": a later clause says who gets it. */
    const passedOn = located.mentions.filter((mention) => {
      const later = clauses.find((item) => item.start <= mention.start && item.end >= mention.end);
      if (!later || mention.start < clause.end || later.governor || !isDressed(mention)) return false;
      const said = located.masked.slice(later.start, mention.start);
      return (/\b(?:it|them)\s+(?:over|around|about|on|onto|upon)\s+$/iu.test(said) || /\bhelp(?:s|ed)?\s+$/iu.test(said) && /^\s+(?:into|in)\s+(?:it|them)(?![\p{L}])/iu.test(located.masked.slice(mention.end))) && !notSo.test(said) && !notYet.test(said);
    });
    if (input.worn) {
      if (likeness.test(before)) return "not_present";
      if (passedOn.length) return passedOn.some(means) ? null : "unsupported_subject";
      if (handles.test(before) && !dresses.test(before) && !receivers.length && !putsItOn.test(located.masked.slice(at.end, located.sentences[sentenceIndex + 1]?.end ?? sentence.end))) return "only_handled";
      if (receivers.length) return receivers.some(means) ? null : "unsupported_subject";
      const toSomebody = between.some((mention) => !mention.possessive && !means(mention));
      if (actors) return actors.people.some(means) && !(owner && isOther(owner) && !dresses.test(before)) && !toSomebody ? null : "unsupported_subject";
    } else {
      if (owner && isOther(owner)) return "unsupported_subject";
      if (actors) return actors.people.some(means) || owner && means(owner) ? null : "unsupported_subject";
    }
    if (owner) return means(owner) ? null : "unsupported_subject";
    // "Dressed in a green gown, Mara greets Tom": the clause speaks about whoever opens the next one.
    if (participle.test(clause.text) || !people.length) {
      const next = clauses[clauseIndex + 1] && actorsOf(located, sentenceIndex, clauseIndex + 1);
      if (next) return next.people.some(means) ? null : "unsupported_subject";
    }
    const inSentence = located.mentions.filter((mention) => mention.start >= sentence.start && mention.end <= sentence.end);
    return inSentence.some(means) && !inSentence.some(isOther) ? null : "unsupported_subject";
  };
  const problems = places.map(judge);
  return problems.includes(null) ? { kind: "publish" } : drop(problems[0]!);
}

/** The whole sentence, outside of speech, that holds a quote. A model often cuts its quote down to a few words. */
export function sentenceOfQuote(paragraph: string, quote: string): string | null {
  const start = paragraph.indexOf(quote);
  if (start < 0) return null;
  return factSentences(paragraph).find((sentence) => sentence.start <= start && sentence.end > start && !sentence.speech.some((span) => span.start <= start && span.end > start))?.text.trim() ?? null;
}

/** When "she" in the sentence of a quote can mean only this person, the sentence of the paragraph that names them. */
export function sentenceNamingPronoun(paragraph: string, quote: string, subject: FactSubject, others: readonly FactSubject[]): string | null {
  const start = paragraph.indexOf(quote);
  if (start < 0) return null;
  const located = locate(paragraph, subject, others);
  const sentence = located.sentences.find((item) => item.start <= start && item.end > start);
  if (!sentence || !located.mentions.some((item) => item.kind === "pronoun" && item.start >= sentence.start && item.end <= sentence.end && pronounMeansSubject(located, item, subject, others))) return null;
  const named = located.mentions.find((item) => item.kind === "subject" && item.start < sentence.end);
  return named ? located.sentences.find((item) => item.start <= named.start && item.end >= named.end)!.text.trim() : null;
}
