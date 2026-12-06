import { castAttachmentSchema, type CastAttachment, type CastCommand, type CastSourceRange } from "../../contracts/src/campaign-cast.js";
import type { CastDiscoverySource } from "../../contracts/src/campaign-cast-discovery.js";
import { holdsForm } from "./campaign-cast-name-matching.js";

export type CastAttachmentEvent = { id: string; effective_turn_number: number; attachment?: CastAttachment | null | undefined;
  payload: readonly { command: CastCommand }[] };

/** Project only detach decisions retained at the requested history boundary. */
export function projectCastAttachments(events: readonly CastAttachmentEvent[], boundary: number): {
  active: CastAttachment[]; detached: CastAttachment[]; suppressedObservationIds: Set<string>; detachedEventIds: Set<string>;
} {
  const attachments = new Map<string, CastAttachment>();
  const detachedEventIds = new Set<string>();
  for (const event of events) {
    if (event.effective_turn_number > boundary) continue;
    if (event.attachment) attachments.set(event.id, castAttachmentSchema.parse(event.attachment));
    for (const { command } of event.payload) if (command.kind === "detach" && attachments.has(command.eventId)) detachedEventIds.add(command.eventId);
  }
  const active: CastAttachment[] = [], detached: CastAttachment[] = [], suppressedObservationIds = new Set<string>();
  for (const attachment of attachments.values()) {
    if (detachedEventIds.has(attachment.eventId)) {
      detached.push(attachment);
      attachment.observationIds.forEach((id) => suppressedObservationIds.add(id));
    } else active.push(attachment);
  }
  return { active, detached, suppressedObservationIds, detachedEventIds };
}

/** Extraction splits a long paragraph into segments ("p1.s2"). Retained evidence names the whole paragraph. */
export const castSourceParagraphId = (id: string) => id.replace(/\.s\d+$/u, "");

/** The cited passages as ranges of the complete source, or null when a quote is not unique in its paragraph. */
export function castCitationRanges(source: CastDiscoverySource, citations: readonly { paragraphId: string; quote: string }[]): CastSourceRange[] | null {
  const ranges: CastSourceRange[] = [];
  for (const citation of citations) {
    const paragraphId = castSourceParagraphId(citation.paragraphId);
    const text = source.paragraphs.find((paragraph) => paragraph.id === paragraphId)?.text, start = text?.indexOf(citation.quote) ?? -1;
    if (text === undefined || start < 0 || text.indexOf(citation.quote, start + 1) !== -1) return null;
    ranges.push({ turnId: source.turnId, narrationRevision: source.narrationRevision, sourceHash: source.sourceHash, paragraphId, start, end: start + citation.quote.length });
  }
  return ranges;
}

export type CastLearnAlias = Extract<CastCommand, { kind: "learn_alias" }>;
/**
 * Every match confirmed in review holds a `learn_alias`. When its form could not be taught, the alias is the character's
 * name at that time, which only marks the match as confirmed. A taught form is always in the cited passage; a marker
 * whose name is not must stay a marker after the Starting Character, whose old names are not in the journal, is renamed.
 */
export function isConfirmationMarker(command: CastLearnAlias, event: readonly { command: CastCommand }[]): boolean {
  const quotes = event.flatMap((item) => item.command.kind === "mention" && item.command.characterId === command.characterId ? [item.command.evidence.quote] : []);
  return quotes.length > 0 && !quotes.some((quote) => holdsForm(quote, command.alias));
}

export function castRangesOverlap(a: CastAttachment["sourceRanges"][number], b: CastAttachment["sourceRanges"][number]): boolean {
  return a.turnId === b.turnId && a.narrationRevision === b.narrationRevision && a.sourceHash === b.sourceHash
    && a.paragraphId === b.paragraphId && a.start < b.end && b.start < a.end;
}
