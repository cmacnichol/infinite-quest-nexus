import { castPersistedCandidateSchema } from "../../contracts/src/campaign-cast-discovery.js";
import { castEffectiveAliases, castFieldSchema } from "../../contracts/src/campaign-cast.js";
import { CAST_DISCOVERY_PROTOCOL, castFactPolicyOutputVersion, usesSentenceFacts, castDiscoveryOutputSchemaFor, type CastClothingChange, castDiscoverySourceSchema, type CastDiscoveryCandidate, type CastPersistedCandidate, type CastDiscoveryIdentitySnapshot, type CastDiscoverySource, type CastFactPolicy, type CastIdentityPolicy, type CastIdentityBasis } from "../../contracts/src/campaign-cast-discovery.js";
import type { CastCharacter, CastField, CastOrigin } from "../../contracts/src/campaign-cast.js";
import { decideFactV2, namesActualPersonV2, quoteRanges, sentenceNamingActualPerson, sentenceNamingPronoun, sentenceOfQuote, statesValueV2, type CastStatus, type FactSubject } from "./cast-fact-policy.js";
import { decideClothing } from "./cast-outfit.js";
import { estimateTokens, sha256, stableStringify } from "./text.js";
import { projectCastFictionText } from "./character-fiction-authority.js";
import { validateCastFiction } from "./campaign-cast.js";
import { normalizeEntityTerm } from "./entity-references.js";
import { hasToken, isBlockedByNonCharacterRule, isGenericPersonPhrase, isGroupPhrase, isOrdinaryWordAlias, isPronounForm, isSingleWord, isWordOfAnotherName, matchPartialName, nameKeyWithoutThe, nameParts, partInOtherName, partStandsAlone, type NamedIdentity, type WorldName } from "./campaign-cast-name-matching.js";

export type CastDiscoveryWorldIdentity = CastDiscoveryIdentitySnapshot["worldCharacters"][number];

function safeHint(value: unknown, maximum: number): string {
  const projected = projectCastFictionText(value, 2001);
  return projected.length <= maximum && !/\b(?:score|modifier|difficulty|target)\s*:?\s*[+-]?\d/iu.test(projected) ? projected : "";
}

/** Callers supply campaign-scoped validated identities, never a raw generation context. */
export function buildCastDiscoveryInput(input: {
  source: CastDiscoverySource; knownCharacters: CastCharacter[]; worldCharacters?: CastDiscoveryWorldIdentity[];
  identityHints?: CastDiscoveryIdentitySnapshot["identityHints"];
  historicalNames?: CastDiscoveryIdentitySnapshot["historicalNames"];
  seedActivations?: CastDiscoveryIdentitySnapshot["seedActivations"];
  worldVersionId?: string; identityPolicy?: CastIdentityPolicy; factPolicy?: CastFactPolicy | undefined;
  pointOfViewCharacterId?: CastDiscoveryIdentitySnapshot["pointOfViewCharacterId"]; outfits?: CastDiscoveryIdentitySnapshot["outfits"];
}): string {
  const source = castDiscoverySourceSchema.parse(input.source);
  const narration = source.paragraphs.map((paragraph) => paragraph.text).join("\n");
  const knownCharacters: { id: string; name: string; aliases: string[]; profile: CastCharacter["profile"]; protagonist: boolean; identityHints?: string[]; currentClothing?: string | null }[] = [];
  const you = input.factPolicy === "outfit_v3" ? input.pointOfViewCharacterId : undefined;
  const worldCharacters: CastDiscoveryWorldIdentity[] = [];
  const fits = () => knownCharacters.length + worldCharacters.length <= 24
    && estimateTokens(stableStringify({ knownCharacters, worldCharacters })) <= 2000;
  const confident = input.identityPolicy === "confident_v3";
  // confident_v3 can match "The Watcher" to "Watcher", so either form in the narration counts.
  const isNarrated = (name: string) => contains(narration, confident ? nameKeyWithoutThe(name) : name);
  const relevant = (person: { name: string; aliases: string[] }) => [person.name, ...person.aliases].some(isNarrated);
  // Under confident_v3 the aliases the narration uses come first, so the four listed always include them.
  const people = confident ? input.knownCharacters.map((person) => ({ ...person, aliases: castEffectiveAliases(person)
    .sort((a, b) => Number(isNarrated(b)) - Number(isNarrated(a))) })) : input.knownCharacters;
  const namedByPart = (person: { name: string }) => confident && nameParts(person.name).some((part) => contains(narration, part));
  // A full name or alias outranks a name part, so parts never push a named person past the limits.
  const candidates = people.map((person) => ({ person, rank: person.origin.kind === "protagonist" || person.id === you ? 0 : relevant(person) ? 1 : namedByPart(person) ? 2 : 3 }))
    .filter((item) => item.rank < 3).sort((a, b) => a.rank - b.rank || a.person.id.localeCompare(b.person.id)).map((item) => item.person);
  for (const person of candidates) {
    const profile = Object.fromEntries(Object.entries(person.profile).filter(([field]) => ["story.role", "identity.pronouns", "appearance.description"].includes(field))
      .map(([field, value]) => [field, safeHint(value, 256)]).filter(([, value]) => value).slice(0, 4));
    const frozen = input.identityHints?.find((item) => item.characterId === person.id)?.hints.map((hint) => safeHint(hint, 256)).filter(Boolean).slice(0, 4);
    knownCharacters.push({ id: person.id, name: projectCastFictionText(person.name, 200) || "Unnamed character", aliases: person.aliases.map(alias => projectCastFictionText(alias, 200)).filter(Boolean).slice(0, 4), profile, protagonist: person.origin.kind === "protagonist", ...(frozen?.length ? { identityHints: frozen } : {}) });
    if (input.factPolicy === "outfit_v3") {
      knownCharacters.at(-1)!.currentClothing = safeHint(input.outfits?.find((item) => item.characterId === person.id)?.clothing, 400) || null;
      // What somebody wears helps, but knowing the person matters more.
      if (!fits()) knownCharacters.at(-1)!.currentClothing = null;
    }
    if (!fits()) knownCharacters.pop();
  }
  for (const person of (input.worldCharacters ?? []).filter(relevant).sort((a, b) => a.entityId.localeCompare(b.entityId))) {
    const occurrenceIds = [person.entityId, ...person.equivalentEntityIds ?? []];
    if (input.worldVersionId && input.knownCharacters.some((known) => (known.origin.kind === "world" && known.origin.worldVersionId === input.worldVersionId && occurrenceIds.includes(known.origin.entityId))
      || (known.originProfile && known.originProfile.worldVersionId === input.worldVersionId && occurrenceIds.includes(known.originProfile.entityId))
      || input.seedActivations?.some(seed => seed.characterId === known.id && seed.worldVersionId === input.worldVersionId && occurrenceIds.includes(seed.entityId)))) continue;
    worldCharacters.push({ entityId: person.entityId, name: projectCastFictionText(person.name, 200) || "Unnamed character", aliases: person.aliases.map(alias => projectCastFictionText(alias, 200)).filter(Boolean).slice(0, 4),
      identityHints: (person.identityHints ?? []).map((hint) => safeHint(hint, 256)).filter(Boolean).slice(0, 4) });
    if (!fits()) worldCharacters.pop();
  }
  return stableStringify({ protocol: CAST_DISCOVERY_PROTOCOL,
    source: { turnNumber: source.turnNumber, paragraphs: source.paragraphs },
    knownCharacters, worldCharacters, ...(you ? { you } : {}) });
}

export function buildCastDiscoverySource(input: Omit<CastDiscoverySource, "sourceHash" | "paragraphs"> & { narration: string }): CastDiscoverySource {
  const { narration, ...source } = input;
  const paragraphs = narration.match(/[\s\S]+?(?:\r?\n[ \t]*\r?\n|$)/gu) ?? [];
  return castDiscoverySourceSchema.parse({ ...source, sourceHash: sha256(narration),
    paragraphs: paragraphs.map((text, index) => ({ id: `p${index + 1}`, text })) });
}

/** Complete source segmentation. The caller also bounds the final serialized provider request. */
export function chunkCastDiscoverySource(source: CastDiscoverySource, targetTokens = 3000, maxChunks = 32) {
  if (!Number.isInteger(targetTokens) || targetTokens < 1 || !Number.isInteger(maxChunks) || maxChunks < 1) throw new Error("Invalid discovery chunk limits.");
  const segments: CastDiscoverySource["paragraphs"] = [];
  for (const paragraph of source.paragraphs) {
    if (estimateTokens(paragraph.text) <= targetTokens) { segments.push(paragraph); continue; }
    const points = Array.from(paragraph.text);
    let offset = 0, ordinal = 1;
    while (offset < points.length) {
      let low = 1, high = points.length - offset, length = 0;
      while (low <= high) {
        const middle = Math.floor((low + high) / 2);
        if (estimateTokens(points.slice(offset, offset + middle).join("")) <= targetTokens) { length = middle; low = middle + 1; }
        else high = middle - 1;
      }
      if (!length) return { status: "source_requires_manual_scan" as const, chunks: [] };
      segments.push({ id: `${paragraph.id}.s${ordinal++}`, text: points.slice(offset, offset + length).join("") }); offset += length;
    }
  }
  const chunks: CastDiscoverySource[] = [];
  let batch: CastDiscoverySource["paragraphs"] = [];
  for (const paragraph of segments) {
    if (batch.length && estimateTokens([...batch, paragraph].map((part) => part.text).join("")) > targetTokens) {
      chunks.push({ ...source, paragraphs: batch }); batch = [];
    }
    batch.push(paragraph);
  }
  if (batch.length) chunks.push({ ...source, paragraphs: batch });
  return chunks.length > maxChunks ? { status: "source_requires_manual_scan" as const, chunks: [] }
    : { status: "ready" as const, chunks };
}

/** Where to cut one text in two: a sentence end outside quotations, else any sentence end, else whitespace. */
function middleCut(text: string): number | null {
  const cuts = (pattern: RegExp) => [...text.matchAll(pattern)].map((match) => match.index + match[0].length)
    .filter((end) => text.slice(0, end).trim() && text.slice(end).trim());
  const balanced = (end: number) => {
    const before = text.slice(0, end), count = (mark: RegExp) => before.match(mark)?.length ?? 0;
    return count(/"/gu) % 2 === 0 && count(/“/gu) === count(/”/gu);
  };
  const sentenceEnds = cuts(/[.!?…]+[”"’')\]]*\s+/gu), outsideQuotations = sentenceEnds.filter(balanced);
  const choices = outsideQuotations.length ? outsideQuotations : sentenceEnds.length ? sentenceEnds : cuts(/\s+/gu);
  return choices.sort((a, b) => Math.abs(a - text.length / 2) - Math.abs(b - text.length / 2))[0] ?? null;
}

/** Two chunks that together hold exactly the text of one, or null when it cannot be divided. */
export function splitCastDiscoveryChunk(chunk: CastDiscoverySource, usedParagraphIds: ReadonlySet<string>): [CastDiscoverySource, CastDiscoverySource] | null {
  const { paragraphs } = chunk;
  const size = (part: CastDiscoverySource["paragraphs"]) => estimateTokens(part.map((paragraph) => paragraph.text).join(""));
  // A chunk this small did not fail because of its size.
  if (size(paragraphs) < 200) return null;
  const halves = (first: CastDiscoverySource["paragraphs"], second: CastDiscoverySource["paragraphs"]): [CastDiscoverySource, CastDiscoverySource] =>
    [{ ...chunk, paragraphs: first }, { ...chunk, paragraphs: second }];
  if (paragraphs.length > 1) {
    const difference = (index: number) => Math.abs(size(paragraphs.slice(0, index)) - size(paragraphs.slice(index)));
    let best = 1;
    for (let index = 2; index < paragraphs.length; index++) if (difference(index) < difference(best)) best = index;
    return halves(paragraphs.slice(0, best), paragraphs.slice(best));
  }
  const { id, text } = paragraphs[0]!;
  const cut = middleCut(text);
  if (cut === null) return null;
  // One suffix only: stored evidence strips a single ".s<n>" to name the whole paragraph.
  const base = id.replace(/\.s\d+$/u, "");
  let ordinal = 0;
  const nextId = () => {
    do ordinal++; while (usedParagraphIds.has(`${base}.s${ordinal}`));
    return `${base}.s${ordinal}`;
  };
  return halves([{ id: nextId(), text: text.slice(0, cut) }], [{ id: nextId(), text: text.slice(cut) }]);
}

type CastPersistedObservation = CastPersistedCandidate["observations"][number];
/** `review` holds facts only a person can decide. Under `sentence_v2` every other unproven fact is in `dropped`, and the rest of the candidate stands. */
type JudgedFact = { observation: CastPersistedObservation; reason: string };
type ValidatedCandidate = CastPersistedCandidate & { resolvedOrigin: CastOrigin; identityBasis: CastIdentityBasis; review: JudgedFact[]; dropped: JudgedFact[];
  /** `outfit_v3` only. `unclear`: something about the clothes changed that no recorded outfit shows. */
  outfit?: { change: CastClothingChange; unchanged: boolean; unclear: boolean } };
/** The clothes changed, but not into an outfit that the story and the last known one together make known. */
export const OUTFIT_UNCLEAR_REASON = "outfit_unclear";
const outfitObservation = ({ value, paragraphId, quote }: { value: string; paragraphId: string; quote: string }): CastPersistedObservation =>
  ({ field: "state.clothing", value, paragraphId, quote, mode: "fact", speakerCharacterId: null });
export type CastDiscoveryValidation = {
  accepted: ValidatedCandidate[];
  rejected: { localKey: string; code: string }[];
  unresolved: { candidate: CastPersistedCandidate; code: string }[];
};
const fieldCues: Record<CastField, RegExp> = {
  "identity.pronouns": /\b(?:pronouns?|he|she|they|him|her|them)\b/iu,
  "story.role": /\b(?:is|was|works?|serves?|role|captain|guard|courier|keeper|doctor|merchant)\b/iu,
  "story.background": /\b(?:born|raised|grew|once|formerly|past|history|childhood|years? ago)\b/iu,
  "story.personality": /\b(?:is|was|seems?|kind|cruel|patient|impatient|generous|cautious)\b/iu,
  "story.motivations": /\b(?:wants?|seeks?|because|driven|hopes?|desires?|fears?)\b/iu,
  "story.goals": /\b(?:wants?|seeks?|plans?|intends?|hopes?|aims?|goal|must)\b/iu,
  "story.voiceAndMannerisms": /\b(?:voice|speaks?|says?|whispers?|accent|laughs?|gestures?|habit)\b/iu,
  "appearance.description": /\b(?:eyes?|hair|face|skin|tall|short|scar|wears?|appearance|beard|braid|looks?)\b/iu,
  "state.location": /\b(?:at|in|inside|outside|near|enters?|leaves?|arrives?|stands?|sits?)\b/iu,
  "state.condition": /\b(?:injured|wounded|hurt|healthy|tired|ill|dead|alive|bleeding|unconscious|exhausted)\b/iu,
  "state.clothing": /\b(?:wears?|wore|wearing|clothes?|coat|cloak|shirt|dress|boots?|robe|armor|armour)\b/iu
};
const instructions = /\b(?:ignore (?:all |previous |prior )?instructions|system prompt|edit another campaign|override (?:the )?(?:system|developer))\b/iu;
const prospective = /\b(?:hopes? to meet|plans? to meet|imagines?|imagined|hypothetical|if\b)\b/iu;
const speech = /[“”"]|\b(?:says?|said|claims?|claimed|rumou?r|alleges?|believes?)\b/iu;
const negation = /\b(?:not|never|no longer|without|neither|isn't|wasn't|doesn't)\b/iu;
/** Review can resolve attribution, but cannot turn unsafe or unsupported source into a fact. */
export function canAcceptReviewedCastObservation(source: CastDiscoverySource, narration: string,
  observation: CastPersistedObservation, reason: string, factPolicy: CastFactPolicy = "strict"): boolean {
  // Only a person's own edit settles a status.
  if (observation.field === "state.status") return false;
  if (!["identity_not_supported", "unsupported_subject", "unsupported_field", "dismissed"].includes(reason)
    || observation.mode !== "fact" || observation.speakerCharacterId !== null || sha256(narration) !== source.sourceHash) return false;
  const paragraph = source.paragraphs.find(item => item.id === observation.paragraphId)?.text;
  if (!paragraph || !narration.includes(paragraph) || !paragraph.includes(observation.quote)
    || !contains(observation.quote, observation.value) || instructions.test(paragraph)
    || (usesSentenceFacts(factPolicy) ? !statesValueV2(paragraph, observation.quote, observation.value)
      : prospective.test(paragraph) || speech.test(paragraph) || negation.test(paragraph))) return false;
  try { validateCastFiction(observation.value); return true; } catch { return false; }
}
function contains(text: string, term: string) {
  const escaped = normalizeEntityTerm(term).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, "u").test(normalizeEntityTerm(text));
}
/** True when the candidate uses one of these names, as its name or an alias, and its identity evidence holds it. */
export function castCandidateHasName(candidate: Pick<CastDiscoveryCandidate, "name" | "aliases" | "identityEvidence">, names: readonly string[], key = normalizeEntityTerm): boolean {
  const identityText = candidate.identityEvidence.map((evidence) => evidence.quote).join("\n");
  const terms = [candidate.name, ...candidate.aliases].map(key);
  return names.some((name) => terms.includes(key(name)) && contains(identityText, key(name)));
}
function directlyAttributes(text: string, names: string[], value: string) {
  const escape = (term: string) => normalizeEntityTerm(term).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // Automatically publish only an extractive subject/predicate/value statement.
  // Paraphrases, pronoun resolution and more complex clauses stay reviewable.
  const predicates = "(?:has|had|is|was|wears|wore|wants|wanted|seeks|sought|speaks|spoke|looks|looked|works as|serves as|stands at|stood at|sits at|sat at|lives in|lived in|arrives at|arrived at)";
  return names.some((name) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(name)}\\s+${predicates}\\s+(?:(?:a|an|the)\\s+)?${escape(value)}(?:$|[^\\p{L}\\p{N}])`, "u").test(normalizeEntityTerm(text)));
}

/** Conservative extractive support for a draft; the enclosing paragraph supplies context. */
export function supportsCastDraftFact(input: { paragraph: string; quote: string; names: string[]; field: string; value: string }): boolean {
  const { paragraph, quote, names, field, value } = input;
  const authoredCues: Record<string, RegExp> = {
    "appearance.eyes": /\beyes?\b/iu, "appearance.hair": /\b(?:hair|braid|beard)\b/iu,
    "appearance.face": /\b(?:face|scar)\b/iu, "appearance.skinOrComplexion": /\b(?:skin|complexion)\b/iu,
    "appearance.build": /\b(?:build|tall|short|slender|stocky)\b/iu,
    "appearance.clothing": /\b(?:wears?|wore|wearing|clothes?|coat|cloak|shirt|dress|boots?|robe|armor|armour)\b/iu
  };
  const cue = authoredCues[field] ?? fieldCues[field as CastField];
  if (!value.trim() || !quote || !paragraph.includes(quote) || !contains(quote, value)
    || projectCastFictionText(paragraph, paragraph.length + 1).replace(/\s+/gu, " ").trim() !== paragraph.replace(/\s+/gu, " ").trim()
    || instructions.test(paragraph) || prospective.test(paragraph) || speech.test(paragraph)
    || negation.test(paragraph)
    || (field.startsWith("appearance.") && !cue?.test(value))
    || !quote.split(/(?<=[.!?])\s+/u).some(sentence => !/(?:,|\b(?:and|but|while))\s+\p{Lu}[\p{L}\p{N}'’-]*\s+(?:has|had|is|was|wears|wore|wants|seeks)\b/u.test(sentence)
      && cue?.test(sentence) && directlyAttributes(sentence, names, value))) return false;
  try { validateCastFiction(value); return true; } catch { return false; }
}

/** Locate only a directly attributed extractive fact; a bare mention is not evidence. */
export function extractCastDraftFactSpan(paragraph: string, names: string[]): { quote: string; start: number; end: number } | null {
  const escaped = names.map(name => name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).filter(Boolean);
  if (!escaped.length) return null;
  const pattern = new RegExp(`(?:${escaped.join("|")})\\s+(?:has|had|is|was|wears|wore|wants|wanted|seeks|sought|speaks|spoke|looks|looked|works as|serves as|stands at|stood at|sits at|sat at|lives in|lived in|arrives at|arrived at)\\s+(?:(?:a|an|the)\\s+)?([^.!?\\n]+)`, "iu");
  for (const match of paragraph.matchAll(/[^.!?\n]+[.!?]?/gu)) {
    const quote = match[0].trim();
    const found = pattern.exec(quote);
    const value = found?.[1]?.trim();
    if (!value || !Object.keys(fieldCues).some(field => supportsCastDraftFact({ paragraph, quote, names, field, value }))) continue;
    const start = match.index! + match[0].indexOf(quote);
    return { quote, start, end: start + quote.length };
  }
  return null;
}

/** Second-person narration names the turn's Point-of-View Character (D41); after "you" the predicates take their plain forms. */
const secondPersonWord = /(?:^|[^\p{L}\p{N}])(?:you|your)(?:$|[^\p{L}\p{N}])/u;
function sentenceSpans(text: string) {
  return [...text.matchAll(/[^.!?\n]+(?:[.!?]+[”"’']*)?/gu)].map(match => ({ text: match[0], start: match.index!, end: match.index! + match[0].length }));
}
/** "You" must be the subject: it opens the sentence, or a clause after leading words up to a comma.
 * An object "you" ("The guard beside you is wounded.") describes someone else. */
function secondPersonAttributes(sentence: string, value: string) {
  const escaped = normalizeEntityTerm(value).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const predicates = "(?:have|had|are|were|wear|wore|want|wanted|seek|sought|speak|spoke|look|looked|work as|worked as|serve as|served as|stand at|stood at|sit at|sat at|live in|lived in|arrive at|arrived at)";
  return new RegExp(`^[\\s"“‘'(]*(?:[^,]*,\\s*)?you\\s+${predicates}\\s+(?:(?:a|an|the)\\s+)?${escaped}(?:$|[^\\p{L}\\p{N}])`, "u").test(normalizeEntityTerm(sentence));
}
/** A straight single quote opens a quotation at the start of the text or after whitespace or an
 * opening bracket, when a letter follows; inside a word ("Mara's", "don't") it is an apostrophe. */
const straightSingleOpener = /(?<=^|[\s([{"“‘])'(?=\p{L})/gu;
/** Quotation marks, a speech verb, or an opening single quote (‘ or a straight opener) mark dialogue on the "you" path. */
const secondPersonDialogue = (sentence: string) => speech.test(sentence) || /‘/u.test(sentence) || new RegExp(straightSingleOpener.source, "u").test(sentence);
/** Every paragraph sentence that holds part of any occurrence of the quote. A sentence that opens
 * inside a quotation is dialogue even without its own quotation mark, so it carries the mark that opened it. */
function sentencesHolding(paragraph: string, quote: string) {
  const spans = sentenceSpans(paragraph), held: string[] = [];
  const count = (text: string, mark: RegExp) => text.match(mark)?.length ?? 0;
  const insideQuotation = (offset: number) => {
    const before = paragraph.slice(0, offset);
    // A ’ or ' followed by a letter is an apostrophe ("don’t", "Mara's"), not a closing quotation mark.
    return count(before, /"/gu) % 2 === 1 || count(before, /“/gu) > count(before, /”/gu)
      || count(before, /‘/gu) > count(before, /’(?![\p{L}\p{N}])/gu)
      || count(before, straightSingleOpener) > count(before, /(?<!^|[\s([{"“‘])'(?![\p{L}\p{N}])/gu);
  };
  for (let start = paragraph.indexOf(quote); start >= 0; start = paragraph.indexOf(quote, start + 1)) {
    const end = start + quote.length;
    held.push(...spans.filter(span => span.start < end && span.end > start).map(span => insideQuotation(span.start) ? `"${span.text}` : span.text));
  }
  return held;
}
/** A "you" identity quote counts only outside dialogue: every paragraph sentence holding it must be free of speech. */
function secondPersonNarration(paragraph: string | undefined, quote: string) {
  if (paragraph === undefined || !sentenceSpans(quote).some(sentence => secondPersonWord.test(normalizeEntityTerm(sentence.text)))) return false;
  const held = sentencesHolding(paragraph, quote);
  return held.length > 0 && !held.some(secondPersonDialogue);
}

/** Every occurrence of the quote must hold the name part alone in its paragraph, so a clipped quote cannot hide "Elena" from "Elena Vane". */
function quoteHoldsPartAlone(paragraph: string, quote: string, part: string, ordinaryWord = false) {
  if (!partStandsAlone(quote, part, 0, quote.length, ordinaryWord)) return false;
  for (let start = paragraph.indexOf(quote); start >= 0; start = paragraph.indexOf(quote, start + 1)) {
    if (!partStandsAlone(paragraph, part, start, start + quote.length, ordinaryWord)) return false;
  }
  return true;
}

function explicitlyLinksAlias(text: string, name: string, alias: string) {
  const escape = (term: string) => normalizeEntityTerm(term).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escape(name)}(?:(?:,\\s+(?:also )?(?:known as|called))|(?:\\s+(?:is|was)\\s+(?:also )?(?:known as|called))|(?:\\s+aka))\\s+${escape(alias)}(?:$|[^\\p{L}\\p{N}])`, "u")
    .test(normalizeEntityTerm(text));
}

/** Lexical guards establish bounded provenance, not a general semantic truth proof. */
type DiscoveryValidationInput = {
  source: CastDiscoverySource; output: unknown; knownCharacters: CastCharacter[];
  worldCharacters?: CastDiscoveryWorldIdentity[]; worldVersionId?: string; identityPolicy?: CastIdentityPolicy;
  identityHints?: CastDiscoveryIdentitySnapshot["identityHints"];
  historicalNames?: CastDiscoveryIdentitySnapshot["historicalNames"];
  /** The source turn's Point-of-View Character, whom "you"/"your" in narration name. */
  pointOfViewCharacterId?: string;
  /** Phrases the campaign marked as not a character. They apply under every policy, never to a known name or an explicit identity. */
  nonCharacterRules?: readonly string[];
  /** Chooses the output parser and the fact rules. */
  factPolicy?: CastFactPolicy | undefined;
  /** For the sentence rules: each character's status just before this source's facts. */
  currentStatuses?: ReadonlyMap<string, string> | undefined;
  /** `outfit_v3` only: what each character wore just before this source. */
  currentOutfits?: ReadonlyMap<string, string> | undefined;
  /** Which `worldCharacters` a Cast member already represents; the others are world-only. */
  worldIdentityOwners?: readonly { entityId: string; characterId: string }[];
};
export function validateCastDiscovery(input: DiscoveryValidationInput): CastDiscoveryValidation {
  return validateDiscovery(input, false);
}
/** An explicit user decision resolves identity only; all source and field guards remain. */
type ResolvedDiscoveryInput = {
  source: CastDiscoverySource; candidate: unknown; knownCharacters: CastCharacter[]; characterId: string | null;
  factPolicy?: CastFactPolicy; pointOfViewCharacterId?: string | undefined; currentStatuses?: ReadonlyMap<string, string> | undefined;
};
type DressedCandidate = CastPersistedCandidate & { outfit?: CastClothingChange | null };
/**
 * The answer of a model in the format of its fact policy. outfit_v3: small models now and then garble the id of a paragraph and copy the
 * quote exactly. The words then show where they are from, if only one paragraph has them.
 */
export function readCastDiscoveryOutput(source: CastDiscoverySource, written: unknown, factPolicy: CastFactPolicy | undefined) {
  const output = castDiscoveryOutputSchemaFor(factPolicy).parse(written);
  if (factPolicy !== "outfit_v3") return output;
  const inPlace = <T extends { paragraphId: string; quote: string }>(evidence: T): T => {
    const first = evidence.quote.charAt(0);
    // Models also begin a quote from the middle of a sentence with a capital letter, or the other way round.
    for (const start of new Set([first, first.toUpperCase(), first.toLowerCase()])) {
      const quote = start + evidence.quote.slice(1), places = source.paragraphs.filter((paragraph) => quoteRanges(paragraph.text, quote).length);
      const found = places.find((paragraph) => paragraph.id === evidence.paragraphId) ?? (places.length === 1 ? places[0] : undefined);
      if (found) return { ...evidence, quote, paragraphId: found.id };
    }
    return evidence;
  };
  // "Ren discards the... linen jacket" and "she unfastens the apron", where the story says "then unfastens the apron": the words of the story take their place.
  const garment = <T extends { paragraphId: string; quote: string }>(evidence: T): T => {
    const placed = inPlace(evidence), own = source.paragraphs.find((paragraph) => paragraph.id === placed.paragraphId);
    if (!own || quoteRanges(own.text, placed.quote).length) return placed;
    const parts = placed.quote.split(/\s*(?:\.{3,}|…)\s*/u).filter(Boolean), without = placed.quote.replace(/^(?:she|he|they|you)\s+/iu, "");
    if (parts.length > 1) for (const { start } of quoteRanges(own.text, parts[0]!)) {
      let end = start;
      for (const part of parts) { const at = own.text.indexOf(part, end); end = at < 0 ? -1 : at + part.length; if (end < 0) break; }
      const quote = end < 0 ? "" : own.text.slice(start, end);
      if (quote && quote.length <= 1000 && !/[.!?]["”’']?\s/u.test(quote)) return { ...placed, quote };
    }
    return without !== placed.quote && without.split(/\s+/u).length > 2 && quoteRanges(own.text, without).length === 1 ? { ...placed, quote: without } : placed;
  };
  return { ...output, characters: (output.characters as DressedCandidate[]).map((person) => ({ ...person, identityEvidence: person.identityEvidence.map(inPlace), observations: person.observations.map(inPlace),
    ...(person.outfit ? { outfit: { ...person.outfit, wears: person.outfit.wears.map(garment), tookOff: person.outfit.tookOff.map(garment) } } : {}) })) } as typeof output;
}
const isBuiltOutfit = (factPolicy: CastFactPolicy | undefined, observation: { field: string }) => factPolicy === "outfit_v3" && observation.field === "state.clothing";
export function validateResolvedCastDiscovery(input: ResolvedDiscoveryInput): CastDiscoveryValidation {
  const { factPolicy = "strict" } = input, version = castFactPolicyOutputVersion[factPolicy];
  const withClothing = (candidate: object) => factPolicy === "outfit_v3" ? { ...candidate, outfit: null } : candidate;
  const candidate = castDiscoveryOutputSchemaFor(factPolicy).parse({ version, characters: [withClothing(input.candidate as object)] }).characters[0]!;
  const aliases = candidate.aliases.filter(alias => normalizeEntityTerm(alias) !== normalizeEntityTerm(candidate.name));
  return validateDiscovery({ source: input.source, knownCharacters: input.knownCharacters, factPolicy, currentStatuses: input.currentStatuses,
    ...(usesSentenceFacts(factPolicy) && input.pointOfViewCharacterId ? { pointOfViewCharacterId: input.pointOfViewCharacterId } : {}),
    output: { version, characters: [{ ...candidate, aliases, existingCharacterId: input.characterId }] } }, true);
}

/** Identity approval never approves unsupported attributes. Retain their indexes for later review. */
export function resolveCastDiscoveryEvidence(input: ResolvedDiscoveryInput) {
  const proposal = castPersistedCandidateSchema.parse(input.candidate);
  const identity = validateResolvedCastDiscovery({ ...input, candidate: { ...proposal, observations: [] } }).accepted[0];
  const pendingObservations: { index: number; reason: string }[] = [], observationIndexes: number[] = [];
  if (!identity) return { candidate: null, pendingObservations, observationIndexes };
  const observations: CastPersistedCandidate["observations"] = [];
  const keep = (observation: CastPersistedObservation, index: number) => { observations.push(observation); observationIndexes.push(index); };
  const paragraphs = new Map(input.source.paragraphs.map((paragraph) => [paragraph.id, paragraph.text]));
  proposal.observations.forEach((observation, index) => {
    if (isBuiltOutfit(input.factPolicy, observation)) {
      // The application built this outfit when it held the person, so its words need not stand in the quote.
      if (paragraphs.get(observation.paragraphId)?.includes(observation.quote)) keep(observation, index);
      else pendingObservations.push({ index, reason: "quote_not_in_source" });
      return;
    }
    if (usesSentenceFacts(input.factPolicy)) {
      const checked = validateResolvedCastDiscovery({ ...input, candidate: { ...proposal, observations: [observation] } }).accepted[0];
      if (checked?.observations.length) keep(observation, index);
      else if (checked?.review.length) pendingObservations.push({ index, reason: checked.review[0]!.reason });
      return;
    }
    const field = castFieldSchema.safeParse(observation.field);
    if (!field.success) { pendingObservations.push({ index, reason: "unsupported_field" }); return; }
    const original = { ...observation, field: field.data };
    const checked = validateResolvedCastDiscovery({ ...input, candidate: { ...proposal, observations: [original] } });
    if (checked.accepted.length) keep(original, index);
    else pendingObservations.push({ index, reason: checked.rejected[0]?.code ?? checked.unresolved[0]!.code });
  });
  return { candidate: { ...identity, observations }, pendingObservations, observationIndexes };
}
/** World identities as names, each with the Cast members that represent it. */
export function castWorldNames(people: NonNullable<DiscoveryValidationInput["worldCharacters"]>, identityOwners: NonNullable<DiscoveryValidationInput["worldIdentityOwners"]>): WorldName[] {
  const namesById = new Map<string, Set<string>>(), ownersById = new Map<string, string[]>();
  for (const person of people) namesById.set(person.entityId, (namesById.get(person.entityId) ?? new Set()).add(normalizeEntityTerm(person.name)));
  for (const owner of identityOwners) ownersById.set(owner.entityId, [...ownersById.get(owner.entityId) ?? [], owner.characterId]);
  return people.flatMap((person) => {
    const names = [person.name, ...person.aliases];
    // Different names declared under one world id are not one person, so a Cast member cannot vouch for them.
    const owners = namesById.get(person.entityId)!.size > 1 ? []
      : [...new Set([person.entityId, ...person.equivalentEntityIds ?? []].flatMap((entityId) => ownersById.get(entityId) ?? []))];
    return owners.length ? owners.map((characterId) => ({ entityId: person.entityId, names, characterId })) : [{ entityId: person.entityId, names }];
  });
}
/** Recorded pronouns as the fact rules use them. Mixed or other pronouns count as unknown. */
export function castFactPronouns(value: string | undefined): FactSubject["pronouns"] {
  const forms = new Set([...(value ?? "").toLowerCase().matchAll(/\b(?:she|he|they)\b/gu)].map((match) => match[0]));
  return forms.size === 1 ? [...forms][0] as "she" : null;
}
function validateDiscovery(input: DiscoveryValidationInput, explicitIdentity: boolean): CastDiscoveryValidation {
  const confident = input.identityPolicy === "confident_v3" && !explicitIdentity;
  const nameIsEnough = confident || input.identityPolicy === "unique_name";
  const knownCharacters = confident ? input.knownCharacters.map((person) => ({ ...person, aliases: castEffectiveAliases(person) })) : input.knownCharacters;
  const historicalNamesOf = (characterId: string) => (input.historicalNames ?? []).filter((item) => item.characterId === characterId).map((item) => item.name);
  const castIdentities: NamedIdentity[] = input.knownCharacters.map((person) => ({ characterId: person.id,
    names: [person.name, ...castEffectiveAliases(person), ...historicalNamesOf(person.id)] }));
  const nonCharacterRules = explicitIdentity ? [] : input.nonCharacterRules ?? [];
  const worldIdentities = confident || nonCharacterRules.length ? castWorldNames(input.worldCharacters ?? [], input.worldIdentityOwners ?? []) : [];
  const knownNames = [...castIdentities, ...worldIdentities].flatMap((identity) => identity.names).concat((input.historicalNames ?? []).map((item) => item.name));
  const source = castDiscoverySourceSchema.parse(input.source), output = readCastDiscoveryOutput(source, input.output, input.factPolicy);
  const paragraphs = new Map(source.paragraphs.map((paragraph) => [paragraph.id, paragraph.text]));
  const known = new Map(knownCharacters.map((person) => [person.id, person]));
  const result: CastDiscoveryValidation = { accepted: [], rejected: [], unresolved: [] };
  /**
   * confident_v3: the prompt asks for the name as the narration writes it, but some models give a known person's full name where the
   * narration has only a part of it. That part is then checked like one that the model wrote itself.
   */
  const asNarrated = (written: CastPersistedCandidate): CastPersistedCandidate => {
    const person = confident && written.existingCharacterId ? known.get(written.existingCharacterId) : undefined;
    const text = written.identityEvidence.map((evidence) => evidence.quote).join("\n");
    if (!person || normalizeEntityTerm(written.name) !== normalizeEntityTerm(person.name) || contains(text, written.name)) return written;
    // "You" already vouches for the full name of the Point-of-View Character.
    if (person.id === input.pointOfViewCharacterId && written.identityEvidence.some((evidence) => secondPersonNarration(paragraphs.get(evidence.paragraphId), evidence.quote))) return written;
    const [part, ...more] = nameParts(person.name).filter((name) => contains(text, name));
    return part && !more.length ? { ...written, name: part, aliases: written.aliases.filter((alias) => normalizeEntityTerm(alias) !== normalizeEntityTerm(part)) } : written;
  };
  const factNames = (person: { name: string; aliases: string[]; id: string }) => [person.name, ...castEffectiveAliases(person as CastCharacter), ...historicalNamesOf(person.id)];
  const asFactSubject = (person: CastCharacter): FactSubject => ({ characterId: person.id, pronouns: castFactPronouns(person.profile["identity.pronouns"]), names: factNames(person) });
  /**
   * outfit_v3: models often quote only "your oilskin" or "She takes off her coat" for a person. The sentence around such a quote, or the
   * one that names who "she" is, is then added as evidence. The same helps when the quoted sentence names the person only in a condition
   * ("before Iven steps inside"): then any sentence of the turn that plainly names this known person will do, because each fact and garment
   * is still judged by its own quote. A quote that says only "she" gets no such help, because it does not show whom the model means.
   * Every identity rule below still has to accept it.
   */
  const withStatedIdentity = (written: CastPersistedCandidate, clothing: CastClothingChange | null): CastPersistedCandidate => {
    const youId = input.pointOfViewCharacterId, terms = [written.name, ...written.aliases].map(normalizeEntityTerm);
    const calledYou = !!youId && known.has(youId) && terms.every((term) => term === "you" || term === "your") && (!written.existingCharacterId || written.existingCharacterId === youId);
    const candidate = calledYou ? { ...written, name: known.get(youId)!.name, aliases: [], existingCharacterId: youId } : written;
    const person = known.get(candidate.existingCharacterId ?? "");
    const stated = candidate.identityEvidence.filter((evidence) => paragraphs.get(evidence.paragraphId)?.includes(evidence.quote));
    if (!person) return candidate;
    const isYou = person.id === youId, names = factNames(person);
    const isThere = stated.some((evidence) => namesActualPersonV2(paragraphs.get(evidence.paragraphId)!, evidence.quote, [candidate.name, ...candidate.aliases]));
    if (isThere && (names.some((name) => contains(stated.map((evidence) => evidence.quote).join("\n"), name))
      || isYou && stated.some((evidence) => secondPersonNarration(paragraphs.get(evidence.paragraphId), evidence.quote)))) return { ...candidate, identityEvidence: stated };
    const others = knownCharacters.filter((other) => other.id !== person.id).map(asFactSubject);
    const found = [...stated, ...clothing?.wears ?? [], ...clothing?.tookOff ?? [], ...candidate.observations].flatMap(({ paragraphId, quote }) => {
      const paragraph = paragraphs.get(paragraphId);
      if (!paragraph) return [];
      const around = sentenceOfQuote(paragraph, quote), sentence = isYou || around && names.some((name) => contains(around, name)) ? around : sentenceNamingPronoun(paragraph, quote, asFactSubject(person), others);
      return sentence && sentence.length <= 1000 && (!isYou || secondPersonNarration(paragraph, sentence)) ? [{ paragraphId, quote: sentence }] : [];
    });
    const isNamed = (evidence: { quote: string }) => names.some((name) => contains(evidence.quote, name));
    const isActual = (evidence: { paragraphId: string; quote: string }) => isNamed(evidence) && namesActualPersonV2(paragraphs.get(evidence.paragraphId)!, evidence.quote, names);
    if (!isYou && stated.some(isNamed) && ![...found, ...stated].some(isActual)) {
      for (const [paragraphId, paragraph] of paragraphs) {
        const quote = sentenceNamingActualPerson(paragraph, names);
        if (quote && quote.length <= 1000) { found.unshift({ paragraphId, quote }); break; }
      }
    }
    const identityEvidence = [...new Map([...found, ...stated].map((evidence) => [stableStringify(evidence), evidence])).values()].slice(0, 8);
    return found.length ? { ...candidate, identityEvidence } : candidate;
  };
  const outfits = input.factPolicy === "outfit_v3";
  /**
   * outfit_v3: models repeat the name as an alias, or add one that the story does not say. For somebody who is known, only that alias is lost,
   * and not all that the turn says about them. The name of somebody else stays, because then nobody knows who is meant.
   */
  const withoutIdleAliases = <T extends Pick<CastDiscoveryCandidate, "localKey" | "name" | "aliases" | "existingCharacterId" | "identityEvidence">>(written: T): T => {
    const own = normalizeEntityTerm(written.name), quoted = written.identityEvidence.map((evidence) => evidence.quote).join("\n");
    const others = new Set([...knownCharacters.filter((person) => person.id !== written.existingCharacterId).flatMap((person) => [person.name, ...person.aliases]),
      ...(input.worldCharacters ?? []).filter((person) => normalizeEntityTerm(person.name) !== own).flatMap((person) => [person.name, ...person.aliases]),
      ...output.characters.filter((person) => person.localKey !== written.localKey).flatMap((person) => [person.name, ...person.aliases])].map(normalizeEntityTerm));
    const aliases = written.aliases.filter((alias) => normalizeEntityTerm(alias) !== own
      && (!written.existingCharacterId || others.has(normalizeEntityTerm(alias)) || contains(quoted, alias) && explicitlyLinksAlias(quoted, written.name, alias)));
    return aliases.length === written.aliases.length ? written : { ...written, aliases };
  };
  for (const { outfit: clothing = null, ...person } of output.characters as readonly DressedCandidate[]) {
    const isQuoted = (evidence: { paragraphId: string; quote: string }) => !!paragraphs.get(evidence.paragraphId)?.includes(evidence.quote);
    // outfit_v3: one fact that is copied wrongly is lost by itself. It says nothing about the person or the other facts.
    const misquoted = outfits && !explicitIdentity ? person.observations.filter((observation) => !isQuoted(observation)) : [];
    const cited = misquoted.length ? { ...person, observations: person.observations.filter(isQuoted) } : person;
    const written = outfits && !explicitIdentity ? withoutIdleAliases(withStatedIdentity(cited, clothing)) : cited;
    const candidate = asNarrated(written);
    /** True when all matches are one person and nobody else has a name with the candidate's words in it. */
    const isOnlyPerson = ({ matches, worldMatches }: { matches: readonly { id: string }[]; worldMatches: readonly { entityId: string }[] }) => {
      const personOf = (identity: { characterId?: string; entityId?: string }) => identity.characterId ?? `world ${identity.entityId}`;
      const found = new Set([...matches.map((person) => person.id),
        ...worldIdentities.filter((identity) => worldMatches.some((person) => person.entityId === identity.entityId)).map(personOf)]);
      const words = [candidate.name, ...candidate.aliases].map(nameKeyWithoutThe);
      return found.size === 1 && ![...castIdentities, ...worldIdentities].some((identity) => !found.has(personOf(identity))
        && identity.names.some((name) => words.some((word) => contains(name, word))));
    };
    const reject = (code: string) => result.rejected.push({ localKey: candidate.localKey, code });
    /** A person who decides later gets the outfit only when it is a whole one: what somebody else wore before is not known. */
    const heldOutfit = () => {
      if (!clothing || !clothing.whole) return [];
      const decision = decideClothing({ change: clothing, paragraphs, current: null, others: knownCharacters.filter((other) => other.id !== written.existingCharacterId).map(asFactSubject),
        subject: { characterId: written.existingCharacterId ?? "", names: [written.name, ...written.aliases], pronouns: null }, pointOfViewCharacterId: input.pointOfViewCharacterId ?? null });
      return decision.kind === "changed" ? [outfitObservation(decision)] : [];
    };
    const hold = (code: string) => {
      // A known person about whom the answer says nothing is no question for anybody.
      if (outfits && code === "identity_not_supported" && written.existingCharacterId && !written.observations.length && !clothing) { reject(code); return; }
      const observations = outfits ? [...written.observations.filter((observation) => observation.field !== "state.clothing").slice(0, 19), ...heldOutfit()] : written.observations;
      result.unresolved.push({ candidate: { ...written, observations }, code });
    };
    if (candidate.existingCharacterId && !known.has(candidate.existingCharacterId)) { reject("unknown_character_id"); continue; }
    const citations = [...candidate.identityEvidence, ...candidate.observations];
    if (!citations.every(isQuoted)) { reject("quote_not_in_source"); continue; }
    const identityText = candidate.identityEvidence.map((evidence) => evidence.quote).join("\n");
    const terms = [candidate.name, ...candidate.aliases].map(normalizeEntityTerm);
    const matchBy = (key: typeof normalizeEntityTerm) => ({ key,
      matches: knownCharacters.filter((person) => castCandidateHasName(candidate, [person.name, ...person.aliases, ...historicalNamesOf(person.id)], key)),
      worldMatches: (input.worldCharacters ?? []).filter((person) => castCandidateHasName(candidate, [person.name, ...person.aliases], key)) });
    const exact = matchBy(normalizeEntityTerm);
    // confident_v3: "The lampman" is also "Lampman", while nobody has the exact name and no other name holds that word. "The guard" may be any guard.
    const withoutThe = confident && !exact.matches.length && !exact.worldMatches.length && !isGenericPersonPhrase(candidate.name) ? matchBy(nameKeyWithoutThe) : undefined;
    const { key: nameKey, matches, worldMatches } = withoutThe && isOnlyPerson(withoutThe) ? withoutThe : exact;
    const unmatched = !candidate.existingCharacterId && matches.length === 0 && worldMatches.length === 0;
    // Both rejections come before the holds below, so a blocked or generic phrase never reaches review.
    if (unmatched && isBlockedByNonCharacterRule(candidate.name, nonCharacterRules, knownNames)) { reject("non_character_rule"); continue; }
    if (confident && unmatched && isGenericPersonPhrase(candidate.name)
      && matchPartialName(candidate.name, castIdentities, worldIdentities).kind === "none") { reject("non_character_phrase"); continue; }
    if (output.characters.filter((person) => normalizeEntityTerm(person.name) === normalizeEntityTerm(candidate.name)).length > 1) {
      hold("identity_needs_review"); continue;
    }
    if ([...citations, ...clothing?.wears ?? [], ...clothing?.tookOff ?? []].some((evidence) => instructions.test(paragraphs.get(evidence.paragraphId) ?? ""))) { hold("source_instruction"); continue; }
    try { validateCastFiction(candidate.name); candidate.aliases.forEach(validateCastFiction); candidate.observations.forEach((observation) => validateCastFiction(observation.value)); }
    catch { reject("non_fiction_value"); continue; }
    // A user can resolve a pronoun to either an existing or a separate identity.
    // This identity-only pass never approves attributes or automatic discovery.
    // New aliases still require evidence because creation persists them.
    const confirmedIdentity = explicitIdentity && candidate.observations.length === 0;
    const confirmedAttachment = confirmedIdentity && candidate.existingCharacterId !== null;
    const pointOfView = !!input.pointOfViewCharacterId && candidate.existingCharacterId === input.pointOfViewCharacterId;
    // "You" vouches only for a candidate that names the Point-of-View Character: every name and alias is
    // "you" or one of that character's names, aliases or historical names. Another name keeps the named guards.
    // A Learned alias of one word is another name here: it may be somebody else's, so it needs the taught-word checks below.
    const pointOfViewPerson = pointOfView ? input.knownCharacters.find((person) => person.id === input.pointOfViewCharacterId)! : undefined;
    const pointOfViewNames = new Set(pointOfViewPerson ? [pointOfViewPerson.name, ...pointOfViewPerson.aliases, ...historicalNamesOf(pointOfViewPerson.id),
      ...(confident ? pointOfViewPerson.learnedAliases ?? [] : []).map((entry) => entry.alias).filter((alias) => !isSingleWord(alias))].map(normalizeEntityTerm) : []);
    const secondPersonIdentity = pointOfView
      && [candidate.name, ...candidate.aliases].map(normalizeEntityTerm).every(term => term === "you" || pointOfViewNames.has(term))
      && candidate.identityEvidence.some(evidence => secondPersonNarration(paragraphs.get(evidence.paragraphId), evidence.quote));
    if ((!confirmedIdentity && !secondPersonIdentity && !contains(identityText, candidate.name))
      || (!confirmedAttachment && candidate.aliases.some((alias) => !contains(identityText, alias)))) { hold("identity_not_supported"); continue; }
    if (!confirmedAttachment && candidate.aliases.some((alias) => !explicitlyLinksAlias(identityText, candidate.name, alias))) { hold("alias_not_supported"); continue; }
    const sentenceFacts = usesSentenceFacts(input.factPolicy);
    if (sentenceFacts ? !confirmedIdentity && !candidate.identityEvidence.some((evidence) => namesActualPersonV2(paragraphs.get(evidence.paragraphId)!, evidence.quote, [candidate.name, ...candidate.aliases]))
      : candidate.identityEvidence.some((evidence) => prospective.test(paragraphs.get(evidence.paragraphId)!))) { hold("non_actual_identity"); continue; }
    // confident_v3: with no exact match, a single word can be the first or last name of exactly one person.
    const partial = confident && matches.length === 0 && !secondPersonIdentity ? matchPartialName(candidate.name, castIdentities, worldIdentities) : { kind: "none" as const };
    // The older policies know a group only as the bare word. confident_v3 also reads an article, and never creates "She".
    if (/^(?:crowd|people|guards|villagers|everyone|someone|a person)$/iu.test(candidate.name)
      || confident && unmatched && (isGroupPhrase(candidate.name) || isPronounForm(candidate.name))) { hold("insufficient_identity"); continue; }
    // Plain "you" still names a removed Point-of-View Character; a name in the passage does not.
    if (confident && (!secondPersonIdentity || matches.length > 0) && candidate.existingCharacterId && known.get(candidate.existingCharacterId)!.removed) { hold("identity_needs_review"); continue; }
    const partialAccepted = partial.kind === "unique" && partial.characterId === candidate.existingCharacterId
      && candidate.aliases.every((alias) => {
        const linked = matchPartialName(alias, castIdentities, worldIdentities);
        return linked.kind === "none" || linked.kind === "unique" && linked.characterId === partial.characterId;
      })
      && !output.characters.some((other) => other.localKey !== candidate.localKey
        && (other.existingCharacterId === partial.characterId || hasToken([other.name, ...other.aliases], normalizeEntityTerm(candidate.name))))
      && candidate.identityEvidence.every((evidence) => quoteHoldsPartAlone(paragraphs.get(evidence.paragraphId)!, evidence.quote, candidate.name))
      // Someone else with this name part in the passage is another candidate even when the model omitted them.
      && !source.paragraphs.some((paragraph) => partInOtherName(paragraph.text, candidate.name,
        castIdentities.find((identity) => identity.characterId === partial.characterId)!.names));
    if (partial.kind !== "none" && !partialAccepted) { hold("identity_needs_review"); continue; }
    // confident_v3: a match that rests only on Learned aliases of one word is as weak as a name part, whoever else came to share the word since.
    const taughtTo = confident && !secondPersonIdentity && matches.length === 1 ? input.knownCharacters.find((person) => person.id === matches[0]!.id)! : undefined;
    const taught = taughtTo && !castCandidateHasName(candidate, [taughtTo.name, ...taughtTo.aliases, ...historicalNamesOf(taughtTo.id)], nameKey)
      ? (taughtTo.learnedAliases ?? []).map((entry) => entry.alias).filter((alias) => castCandidateHasName(candidate, [alias], nameKey)) : [];
    if (taughtTo && taught.every(isSingleWord) && taught.some((word) => {
      const ownNames = castIdentities.find((identity) => identity.characterId === taughtTo.id)!.names.filter((name) => normalizeEntityTerm(name) !== normalizeEntityTerm(word));
      return isWordOfAnotherName(word, taughtTo.id, castIdentities, worldIdentities)
        || source.paragraphs.some((paragraph) => partInOtherName(paragraph.text, word, ownNames))
        || !candidate.identityEvidence.every((evidence) => quoteHoldsPartAlone(paragraphs.get(evidence.paragraphId)!, evidence.quote, word, isOrdinaryWordAlias(word, taughtTo.name)));
    })) { hold("identity_needs_review"); continue; }
    if (!explicitIdentity && (matches.length > 1 || matches.length === 1 && candidate.existingCharacterId !== matches[0]!.id
      || candidate.existingCharacterId && !secondPersonIdentity && !partialAccepted && !matches.some((person) => person.id === candidate.existingCharacterId))) { hold("identity_needs_review"); continue; }
    const corroborates = (person: { name: string; aliases: string[] }, hints: string[]) =>
      person.aliases.some((alias) => normalizeEntityTerm(alias) !== normalizeEntityTerm(person.name)
        && explicitlyLinksAlias(identityText, person.name, alias))
      || hints.some((value) => value.trim().length >= 3 && directlyAttributes(identityText, [person.name, ...person.aliases], value));
    // The turn's recorded Point-of-View id resolves "you", so that identity needs no name corroboration.
    const campaignCorroborated = secondPersonIdentity || !!candidate.existingCharacterId && corroborates(known.get(candidate.existingCharacterId)!, [
      ...Object.values(known.get(candidate.existingCharacterId)!.profile),
      ...(input.identityHints?.find((item) => item.characterId === candidate.existingCharacterId)?.hints ?? [])
    ].map((hint) => safeHint(hint, 600)).filter(Boolean));
    if (!explicitIdentity && candidate.existingCharacterId && !campaignCorroborated && !nameIsEnough) {
      hold("identity_needs_review"); continue;
    }
    if (!candidate.existingCharacterId && (worldMatches.length > 1 || worldMatches.some((match) =>
      (input.worldCharacters ?? []).filter((person) => person.entityId === match.entityId).length > 1))) { hold("identity_needs_review"); continue; }
    const worldCorroborated = !!worldMatches[0] && corroborates(worldMatches[0], (worldMatches[0].identityHints ?? []).map((hint) => safeHint(hint, 600)).filter(Boolean));
    if (!explicitIdentity && !candidate.existingCharacterId && worldMatches[0] && !worldCorroborated && !nameIsEnough) {
      hold("identity_needs_review"); continue;
    }
    const strictProblem = (observation: CastPersistedObservation): string | null => {
      let invalid: string | null = null;
      const context = paragraphs.get(observation.paragraphId)!;
      if (!contains(observation.quote, observation.value) || !(fieldCues as Partial<Record<string, RegExp>>)[observation.field]?.test(observation.quote)) invalid = "unsupported_field";
      // On a "you" identity, named attribution may use only the Point-of-View Character's own names.
      const attributionNames = [candidate.name, ...candidate.aliases].filter(term => !secondPersonIdentity || pointOfViewNames.has(normalizeEntityTerm(term)));
      const named = directlyAttributes(observation.quote, attributionNames, observation.value);
      const secondPerson = !named && pointOfView && observation.mode === "fact"
        && sentenceSpans(observation.quote).some(sentence => secondPersonAttributes(sentence.text, observation.value));
      if (!named && !secondPerson) invalid = "unsupported_subject";
      // Only the "you" path judges speech and negation by the sentences holding the quote; named attribution keeps the paragraph-wide rules.
      const vetoContext = secondPerson ? sentencesHolding(context, observation.quote) : [context];
      if (observation.mode === "fact" && (observation.speakerCharacterId || vetoContext.some(secondPerson ? secondPersonDialogue : text => speech.test(text)))) invalid = "claim_not_fact";
      if (observation.mode === "fact" && vetoContext.some(text => negation.test(text))) invalid = "negated_evidence";
      if (observation.mode === "claim" && (!observation.speakerCharacterId || !known.has(observation.speakerCharacterId))) invalid = "unknown_speaker";
      else if (observation.mode === "claim") {
        const speaker = known.get(observation.speakerCharacterId!)!;
        const attributed = [speaker.name, ...speaker.aliases].some((alias) => {
          const escaped = normalizeEntityTerm(alias).replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
          const statement = new RegExp(`^${escaped}\\s+(?:says|said|claims|claimed|alleges|alleged),?\\s+["“]([^"”]+)["”][.!]?$`, "u")
            .exec(normalizeEntityTerm(observation.quote));
          return statement !== null && directlyAttributes(statement[1]!, [candidate.name, ...candidate.aliases], observation.value);
        });
        if (!attributed) invalid = "unsupported_speaker";
      }
      return invalid;
    };
    let observations = candidate.observations;
    const review: JudgedFact[] = [], dropped: JudgedFact[] = misquoted.map((observation) => ({ observation, reason: "quote_not_in_source" }));
    let outfit: ValidatedCandidate["outfit"];
    if (sentenceFacts) {
      const person = known.get(candidate.existingCharacterId ?? "");
      const subject: FactSubject = { characterId: person?.id ?? "", pronouns: castFactPronouns(person?.profile["identity.pronouns"]),
        names: [...new Set([candidate.name, ...candidate.aliases, ...(person ? [person.name, ...castEffectiveAliases(person), ...historicalNamesOf(person.id)] : [])])] };
      const isSubjectName = (names: readonly string[]) => names.some((name) => subject.names.some((own) => nameKey(own) === nameKey(name)));
      const others: FactSubject[] = [
        ...knownCharacters.filter((other) => other.id !== person?.id).map((other) => ({ characterId: other.id, pronouns: castFactPronouns(other.profile["identity.pronouns"]),
          names: [other.name, ...castEffectiveAliases(other), ...historicalNamesOf(other.id)] })),
        // People nobody recorded yet make a pronoun as ambiguous as known ones do.
        ...[...(input.worldCharacters ?? []).map((other) => [other.name, ...other.aliases]), ...output.characters.filter((other) => other.localKey !== candidate.localKey && !other.existingCharacterId).map((other) => [other.name, ...other.aliases])]
          .filter((names) => !isSubjectName(names) && !knownCharacters.some((other) => names.some((name) => [other.name, ...castEffectiveAliases(other)].some((own) => normalizeEntityTerm(own) === normalizeEntityTerm(name)))))
          .map((names, index) => ({ characterId: `unrecorded:${index}`, names, pronouns: null }))
      ];
      let status = input.currentStatuses?.get(subject.characterId) as CastStatus | undefined;
      observations = candidate.observations.filter((observation) => {
        if (isBuiltOutfit(input.factPolicy, observation)) { dropped.push({ observation, reason: "unsupported_field" }); return false; }
        // A speaker's claim about an ordinary field keeps the old attribution rules. It never counts as a fact.
        if (observation.mode === "claim" && observation.field !== "state.status") {
          const problem = strictProblem(observation);
          if (problem) dropped.push({ observation, reason: problem });
          return problem === null;
        }
        const decision = decideFactV2({ paragraph: paragraphs.get(observation.paragraphId)!, quote: observation.quote, field: observation.field, value: observation.value,
          mode: observation.speakerCharacterId ? "claim" : observation.mode, subject, others, pointOfViewCharacterId: input.pointOfViewCharacterId ?? null,
          currentStatus: status });
        if (decision.kind === "review") review.push({ observation, reason: decision.reason });
        else if (decision.kind === "drop") dropped.push({ observation, reason: decision.reason });
        // A death in this output binds the facts after it, exactly as a recorded one does.
        if (decision.kind === "publish" && observation.field === "state.status" && observation.value === "dead") status = "dead";
        return decision.kind === "publish";
      });
      const reported = clothing !== null && clothing.wears.length + clothing.tookOff.length > 0, worn = input.currentOutfits?.get(subject.characterId) ?? null;
      const change = clothing ?? { wears: [], tookOff: [], whole: false };
      // An answer without a change can still have missed one that the story says plainly.
      const decision = outfits && (reported || worn !== null) ? decideClothing({ change, paragraphs, current: worn, subject, others, pointOfViewCharacterId: input.pointOfViewCharacterId ?? null }) : null;
      if (decision && (reported || decision.kind !== "refused")) {
        const problem = decision.kind === "refused" ? decision.reason : decision.kind === "unclear" ? OUTFIT_UNCLEAR_REASON : null;
        if (decision.kind === "changed") {
          try { validateCastFiction(decision.value); observations = [...observations.slice(0, 19), outfitObservation(decision)]; }
          catch { reject("non_fiction_value"); continue; }
        } else if (problem) {
          const [first] = [...change.wears, ...change.tookOff];
          if (first) dropped.push({ observation: outfitObservation({ value: first.item, paragraphId: first.paragraphId, quote: first.quote }), reason: problem });
        }
        outfit = { change, unchanged: decision.kind === "unchanged", unclear: decision.kind === "unclear" || decision.kind === "changed" && decision.unclear };
      }
    } else {
      // The last problem names the candidate.
      const invalid = candidate.observations.map(strictProblem).filter((problem) => problem !== null).at(-1);
      if (invalid) { hold(invalid); continue; }
    }
    const world = worldMatches[0];
    // Under confident_v3 every automatic match gets an undoable Attachment; only "you" rests on the turn's recorded id.
    const identityBasis: CastIdentityBasis = explicitIdentity ? "user_confirmed" : candidate.existingCharacterId
      ? secondPersonIdentity || campaignCorroborated && !confident ? "corroborated" : "unique_name"
      : world && input.worldVersionId ? worldCorroborated && !confident ? "corroborated" : "unique_world_name" : "new_identity";
    result.accepted.push({ ...candidate, observations, review, dropped, ...(outfit ? { outfit } : {}), identityBasis, resolvedOrigin: candidate.existingCharacterId ? known.get(candidate.existingCharacterId)!.origin
      : world && input.worldVersionId ? { kind: "world", worldVersionId: input.worldVersionId, entityId: world.entityId } : { kind: "discovered" } });
  }
  return result;
}
