import { castFieldSchema, isCastStateField, type CastCharacter, type CastTrackedField } from "../../contracts/src/campaign-cast.js";
import { castFactPolicyOutputVersion, type CastClothingChange, type CastFactPolicy } from "../../contracts/src/campaign-cast-discovery.js";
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

const characterIds = ({ characters }: Pick<CastFactFixture, "characters">) => (key: string) =>
  `00000000-0000-4000-9000-${String(Object.keys(characters).indexOf(key) + 1).padStart(12, "0")}`;
function evaluationPerson(fixture: Pick<CastFactFixture, "characters">, key: string, pointOfView: string): CastCharacter {
  const { names, pronouns } = fixture.characters[key]!;
  return { id: characterIds(fixture)(key), name: names[0]!, aliases: names.slice(1), origin: key === pointOfView ? { kind: "protagonist" } : { kind: "discovered" },
    profile: pronouns ? { "identity.pronouns": { she: "she/her", he: "he/him", they: "they/them" }[pronouns] } : {}, overrides: [], observations: [],
    pinned: false, ignored: false, removed: false, revision: 1 } as unknown as CastCharacter;
}
const evaluationSource = (text: string) => ({ scope, turnId: "00000000-0000-4000-8000-000000000003", turnNumber: 1, narrationRevision: 0, sourceHash: sha256(text), timelineRevision: 0,
  paragraphs: [{ id: "p1", text }] });

/** Judges each labelled proposal alone, with the validator that publication uses. */
export function evaluateCastFacts(fixture: CastFactFixture, factPolicy: CastFactPolicy): CastFactOutcome[] {
  const idOf = characterIds(fixture);
  return fixture.paragraphs.flatMap((paragraph) => {
    const people = [...new Set([...paragraph.cast, paragraph.pointOfView])].map((key) => evaluationPerson(fixture, key, paragraph.pointOfView));
    // The old policy's provider output cannot name status or structured appearance. The newest one has clothes in a field of their own.
    return paragraph.proposals.filter((proposal) => factPolicy === "strict" ? castFieldSchema.safeParse(proposal.field).success : factPolicy !== "outfit_v3" || proposal.field !== "state.clothing").map((proposal) => {
      const names = fixture.characters[proposal.character]!.names;
      const name = names.find((item) => paragraph.text.includes(item)) ?? "you";
      const validation = validateCastDiscovery({
        source: evaluationSource(paragraph.text),
        output: { version: castFactPolicyOutputVersion[factPolicy], characters: [{ localKey: "subject", name, aliases: [], existingCharacterId: idOf(proposal.character),
          identityEvidence: [{ paragraphId: "p1", quote: paragraph.text }], ...(factPolicy === "outfit_v3" ? { clothing: null } : {}),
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

/** A garment and the words of the story that show it. */
type OutfitGarment = [item: string, quote: string];
export type CastOutfitFixture = {
  characters: CastFactFixture["characters"];
  paragraphs: { id: string; kind: string; pointOfView: string; text: string; before: Record<string, string>; after: Record<string, string>;
    proposals: { character: string; identity: string; change: CastClothingChange["change"]; wears: OutfitGarment[]; tookOff: OutfitGarment[]; label: "true" | "false" | "unclear";
      /** How the model writes the name, and whether it names the known person. Absent: as the cast does, and yes. */
      name?: string; known?: boolean }[] }[];
};
export type CastOutfitOutcome = { paragraphId: string; character: string; label: "true" | "false" | "unclear"; outfit: string | null; unclear: boolean; right: boolean };

/** Judges each reported change of clothes alone. The older policies get each garment as the clothing fact that they know. */
export function evaluateCastOutfits(fixture: CastOutfitFixture, factPolicy: Exclude<CastFactPolicy, "strict">): CastOutfitOutcome[] {
  const idOf = characterIds(fixture);
  return fixture.paragraphs.flatMap((paragraph) => paragraph.proposals.map((proposal) => {
    const cited = (garments: OutfitGarment[]) => garments.map(([item, quote]) => ({ item, paragraphId: "p1", quote }));
    const wears = cited(proposal.wears), tookOff = cited(proposal.tookOff);
    const validation = validateCastDiscovery({
      source: evaluationSource(paragraph.text),
      output: { version: castFactPolicyOutputVersion[factPolicy], characters: [{ localKey: "subject", name: proposal.name ?? fixture.characters[proposal.character]!.names[0]!, aliases: [],
        existingCharacterId: proposal.known === false ? null : idOf(proposal.character), identityEvidence: [{ paragraphId: "p1", quote: proposal.identity }],
        ...(factPolicy === "outfit_v3" ? { clothing: { wears, tookOff, change: proposal.change }, observations: [] } : { observations: [...wears, ...tookOff].map(({ item, ...evidence }) =>
          ({ ...evidence, field: "state.clothing", value: item, mode: "fact", speakerCharacterId: null })) }) }] },
      knownCharacters: Object.keys(fixture.characters).map((key) => evaluationPerson(fixture, key, paragraph.pointOfView)), identityPolicy: "confident_v3", factPolicy,
      pointOfViewCharacterId: idOf(paragraph.pointOfView), currentOutfits: new Map(Object.entries(paragraph.before).map(([key, clothing]) => [idOf(key), clothing])) });
    const accepted = validation.accepted[0], outfit = accepted?.observations.find((observation) => observation.field === "state.clothing")?.value ?? null;
    const now = outfit ?? (accepted?.outfit?.unchanged ? paragraph.before[proposal.character]! : null), unclear = accepted?.outfit?.unclear === true;
    return { paragraphId: paragraph.id, character: proposal.character, label: proposal.label, outfit, unclear,
      right: proposal.label === "true" ? now === paragraph.after[proposal.character] : outfit === null && unclear === (proposal.label === "unclear") };
  }));
}
