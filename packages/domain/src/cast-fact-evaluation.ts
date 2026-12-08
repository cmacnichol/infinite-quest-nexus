import { castFieldSchema, isCastStateField, type CastCharacter, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import type { CastFactPolicy } from "../../contracts/src/campaign-cast-discovery.js";
import { validateCastDiscovery } from "./campaign-cast-discovery.js";
import { sha256 } from "./text.js";

export type CastFactLabel = "true" | "false" | "review";
export type CastFactFixture = {
  characters: Record<string, { names: string[]; pronouns: "she" | "he" | "they" | null }>;
  paragraphs: { id: string; kind: string; cast: string[]; pointOfView: string; text: string;
    proposals: { character: string; field: CastTrackedField; value: string; quote: string; label: CastFactLabel }[] }[];
};
export type CastFactOutcome = { paragraphId: string; character: string; field: CastTrackedField; value: string; label: CastFactLabel; result: "published" | "review" | "dropped" };
export type CastFactScore = {
  paragraphs: number;
  /** Situation fields and status. */
  situation: { published: number; correct: number; falseRate: number };
  /** Every other field. */
  stable: { published: number; correct: number; precision: number };
  reviewItems: number; reviewItemsPerParagraph: number;
};

/** Held-back paragraphs measure the rules. They never guide them. */
export function isHeldBackCastFactParagraph(id: string): boolean {
  return [3, 6, 9].includes(Number(id.slice(1)) % 10);
}

const scope = { ownerUserId: "00000000-0000-4000-8000-000000000001", campaignId: "00000000-0000-4000-8000-000000000002" };
const isSituation = (field: CastTrackedField) => isCastStateField(field) || field === "state.status";

/** Judges each labelled proposal alone, with the validator that publication uses. */
export function evaluateCastFacts(fixture: CastFactFixture, factPolicy: CastFactPolicy): CastFactOutcome[] {
  const idOf = (key: string) => `00000000-0000-4000-9000-${String(Object.keys(fixture.characters).indexOf(key) + 1).padStart(12, "0")}`;
  return fixture.paragraphs.flatMap((paragraph) => {
    const people: CastCharacter[] = [...new Set([...paragraph.cast, paragraph.pointOfView])].map((key) => {
      const { names, pronouns } = fixture.characters[key]!;
      return { id: idOf(key), name: names[0]!, aliases: names.slice(1), origin: key === paragraph.pointOfView ? { kind: "protagonist" } : { kind: "discovered" },
        profile: pronouns ? { "identity.pronouns": { she: "she/her", he: "he/him", they: "they/them" }[pronouns] } : {}, overrides: [], observations: [],
        pinned: false, ignored: false, removed: false, revision: 1 } as unknown as CastCharacter;
    });
    // The old policy's provider output cannot name status or structured appearance.
    return paragraph.proposals.filter((proposal) => factPolicy !== "strict" || castFieldSchema.safeParse(proposal.field).success).map((proposal) => {
      const names = fixture.characters[proposal.character]!.names;
      const name = names.find((item) => paragraph.text.includes(item)) ?? "you";
      const validation = validateCastDiscovery({
        source: { scope, turnId: "00000000-0000-4000-8000-000000000003", turnNumber: 1, narrationRevision: 0, sourceHash: sha256(paragraph.text), timelineRevision: 0,
          paragraphs: [{ id: "p1", text: paragraph.text }] },
        output: { version: factPolicy === "strict" ? 1 : 2, characters: [{ localKey: "subject", name, aliases: [], existingCharacterId: idOf(proposal.character),
          identityEvidence: [{ paragraphId: "p1", quote: paragraph.text }],
          observations: [{ paragraphId: "p1", quote: proposal.quote, field: proposal.field, value: proposal.value, mode: "fact", speakerCharacterId: null }] }] },
        knownCharacters: people, identityPolicy: "confident_v3", factPolicy, pointOfViewCharacterId: idOf(paragraph.pointOfView) });
      const accepted = validation.accepted[0];
      return { paragraphId: paragraph.id, character: proposal.character, field: proposal.field, value: proposal.value, label: proposal.label,
        result: accepted?.observations.length ? "published" : validation.unresolved.length || accepted?.review.length ? "review" : "dropped" };
    });
  });
}

export function scoreCastFacts(outcomes: readonly CastFactOutcome[], paragraphs: number): CastFactScore {
  const published = outcomes.filter((item) => item.result === "published");
  const count = (items: readonly CastFactOutcome[]) => ({ published: items.length, correct: items.filter((item) => item.label === "true").length });
  const situation = count(published.filter((item) => isSituation(item.field))), stable = count(published.filter((item) => !isSituation(item.field)));
  const reviewItems = outcomes.filter((item) => item.result === "review").length;
  return { paragraphs,
    situation: { ...situation, falseRate: situation.published ? (situation.published - situation.correct) / situation.published : 0 },
    stable: { ...stable, precision: stable.published ? stable.correct / stable.published : 1 },
    reviewItems, reviewItemsPerParagraph: paragraphs ? reviewItems / paragraphs : 0 };
}
