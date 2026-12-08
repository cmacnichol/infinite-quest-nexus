import { normalizeCastAlias, normalizeNonCharacterPhrase, type CastCandidateList } from "@infinite-quest/contracts";

export type ReviewCandidate = CastCandidateList["candidates"][number];
export type ReviewAnswer = { kind: "same_as"; characterId: string } | { kind: "new_character" } | { kind: "not_a_character" } | { kind: "dismiss" };
/** Unresolved identities that one answer settles. `suggested` is null when only the user can tell. */
export type ReviewGroup = { key: string; names: string[]; suggested: ReviewAnswer | null; targetIds: string[]; items: ReviewCandidate[] };

function suggestedAnswer({ suggestion }: ReviewCandidate, peopleIds: ReadonlySet<string>): ReviewAnswer | null {
  if (!suggestion?.answer) return null;
  if (suggestion.answer !== "same_as") return { kind: suggestion.answer };
  const characterId = suggestion.targets[0]?.characterId;
  return characterId && peopleIds.has(characterId) ? { kind: "same_as", characterId } : null;
}

function groupKey(name: string, answer: ReviewAnswer | null): string {
  if (answer?.kind === "same_as") return `same_as:${answer.characterId}`;
  if (answer?.kind === "not_a_character") return `not_a_character:${normalizeNonCharacterPhrase(name)}`;
  return `${answer?.kind ?? "unanswered"}:${normalizeCastAlias(name)}`;
}

/** Groups with a suggestion come first; otherwise groups keep the order their first items appeared in. */
export function groupReviewIdentities(candidates: readonly ReviewCandidate[], peopleIds: ReadonlySet<string>): ReviewGroup[] {
  const groups = new Map<string, ReviewGroup>();
  for (const candidate of candidates) {
    if (candidate.resolvedCharacterId) continue;
    const name = candidate.proposal.name, suggested = suggestedAnswer(candidate, peopleIds), key = groupKey(name, suggested);
    const group = groups.get(key) ?? { key, names: [], suggested, targetIds: [], items: [] };
    groups.set(key, group);
    group.items.push(candidate);
    if (!group.names.some(known => normalizeCastAlias(known) === normalizeCastAlias(name))) group.names.push(name);
    for (const { characterId } of candidate.suggestion?.targets ?? []) if (!group.targetIds.includes(characterId)) group.targetIds.push(characterId);
  }
  const ordered = [...groups.values()];
  return [...ordered.filter(group => group.suggested), ...ordered.filter(group => !group.suggested)];
}
