import { authoredPathForCastField, PROFILE_EDIT_PROPOSAL_REASON, type CastCandidateList, type CastField } from "@infinite-quest/contracts";

type Candidate = CastCandidateList["candidates"][number];
type Detail = NonNullable<Candidate["details"]>[number];
type Entry = { candidate: Candidate; detail: Detail };
/** `currentValue` and `replacesField` describe what a Profile Edit Proposal's Apply replaces in the authored profile. */
export type ReviewItem = { kind: "identity"; candidate: Candidate } | { kind: "detail"; characterId: string; field: string; profileProposal: boolean; entries: Entry[]; currentValue?: string; replacesField?: string };
const AUTHORED_PATH_LABELS: Record<string, string> = { "appearance.otherVisualDetails": "Other visual details" };
/** The authored profile field a proposal on this cast field replaces, when it is not the same field. */
function replacedProfileField(field: string): string | undefined {
  const path = authoredPathForCastField(field as CastField);
  return path === field ? undefined : AUTHORED_PATH_LABELS[path] ?? path;
}
export function buildReviewQueue(matches: Candidate[], details: Candidate[]): ReviewItem[] {
  const queue: ReviewItem[] = matches.filter(candidate => !candidate.resolvedCharacterId).map(candidate => ({ kind: "identity", candidate }));
  const groups = new Map<string, Extract<ReviewItem, { kind: "detail" }>>();
  for (const candidate of details) if (candidate.resolvedCharacterId) for (const detail of candidate.details ?? []) {
    // A Profile Edit Proposal is decided apart from observations of the same field: applying it changes the authored profile.
    const profileProposal = detail.reason === PROFILE_EDIT_PROPOSAL_REASON;
    const key = JSON.stringify([candidate.resolvedCharacterId, detail.field, profileProposal]);
    let group = groups.get(key);
    if (!group) {
      const replacesField = profileProposal ? replacedProfileField(detail.field) : undefined;
      group = { kind: "detail", characterId: candidate.resolvedCharacterId, field: detail.field, profileProposal, entries: [], ...(replacesField ? { replacesField } : {}) };
      groups.set(key, group); queue.push(group);
    }
    if (profileProposal && group.currentValue === undefined && detail.currentValue !== undefined) group.currentValue = detail.currentValue;
    group.entries.push({ candidate, detail });
  }
  for (const group of groups.values()) group.entries.sort((a, b) => a.candidate.source.turnNumber - b.candidate.source.turnNumber);
  return queue;
}

/** The Needs attention total counts every suggestion; the pass groups details by character and field, so say both when they differ. */
export function reviewPassProgress(queue: readonly ReviewItem[]): string {
  const suggestions = queue.reduce((sum, item) => sum + (item.kind === "identity" ? 1 : item.entries.length), 0);
  const left = `${suggestions} ${suggestions === 1 ? "suggestion" : "suggestions"} left in this pass`;
  return suggestions === queue.length ? `${left}.` : `${left}, in ${queue.length} ${queue.length === 1 ? "decision" : "decisions"}.`;
}
