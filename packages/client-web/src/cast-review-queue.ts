import { authoredPathForCastField, isStatusReviewReason, PROFILE_EDIT_PROPOSAL_REASON, type CastCandidateList, type CastCharacter, type CastField } from "@infinite-quest/contracts";
import type { CampaignCastApi } from "./campaign-cast-api.js";

type Candidate = CastCandidateList["candidates"][number];
type Detail = NonNullable<Candidate["details"]>[number];
type Entry = { candidate: Candidate; detail: Detail };
/** `status` is why a status needs a person: a speaker said it, or the story contradicts a recorded death. `currentValue` and `replacesField` describe what a Profile Edit Proposal's Apply replaces in the authored profile. */
export type ReviewItem = { kind: "identity"; candidate: Candidate } | { kind: "detail"; characterId: string; field: string; profileProposal: boolean; status?: string; entries: Entry[]; currentValue?: string; replacesField?: string };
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
    const status = isStatusReviewReason(detail.reason) ? detail.reason : undefined;
    const key = JSON.stringify([candidate.resolvedCharacterId, detail.field, profileProposal, status]);
    let group = groups.get(key);
    if (!group) {
      const replacesField = profileProposal ? replacedProfileField(detail.field) : undefined;
      group = { kind: "detail", characterId: candidate.resolvedCharacterId, field: detail.field, profileProposal, entries: [], ...(status ? { status } : {}), ...(replacesField ? { replacesField } : {}) };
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

export type CastReview = { matches: CastCandidateList; details: CastCandidateList; people: CastCharacter[] };
/**
 * Reads every pending review item and, when there is one, every character, all at one revision and boundary. `counts` is the
 * first page's. Resolves null as soon as `current` is false. A server without the combined view is read in two parts.
 */
export async function loadCastReview(api: Pick<CampaignCastApi, "candidates" | "list">, campaign: string, current: () => boolean): Promise<CastReview | null> {
  const changed = () => new Error("The story or cast changed. Reload review.");
  type Snapshot = Pick<CastCandidateList, "revision" | "boundary">;
  const same = (a: Snapshot, b: Snapshot) => a.revision === b.revision && JSON.stringify(a.boundary) === JSON.stringify(b.boundary);
  async function pages(view: "matches" | "details" | "review"): Promise<CastCandidateList | null> {
    let first: CastCandidateList | undefined, cursor: string | null = null;
    const candidates: Candidate[] = [];
    do {
      const page: CastCandidateList = await api.candidates(campaign, { view, limit: 50, ...(cursor ? { cursor } : {}) });
      if (!current()) return null;
      first ??= page;
      if (!same(page, first)) throw changed();
      candidates.push(...page.candidates);
      cursor = page.nextCursor;
    } while (cursor);
    return { ...first, candidates };
  }
  let matches: CastCandidateList | null, details: CastCandidateList | null;
  try {
    const review = await pages("review");
    matches = review && { ...review, candidates: review.candidates.filter(candidate => !candidate.resolvedCharacterId) };
    details = review && { ...review, candidates: review.candidates.filter(candidate => candidate.resolvedCharacterId) };
  } catch (error) {
    if ((error as { statusCode?: number }).statusCode !== 400) throw error;
    matches = await pages("matches"); details = matches && await pages("details");
  }
  if (!matches || !details) return null;
  if (!same(matches, details)) throw changed();
  const people: CastCharacter[] = [];
  let cursor: string | null = null;
  if (matches.candidates.length || details.candidates.length) do {
    const page: Awaited<ReturnType<CampaignCastApi["list"]>> = await api.list(campaign, { limit: 50, expectedRevision: matches.revision, ...(cursor ? { cursor } : {}) });
    if (!current()) return null;
    if (!same(page, matches)) throw changed();
    people.push(...page.characters); cursor = page.nextCursor;
  } while (cursor);
  return { matches, details, people };
}
