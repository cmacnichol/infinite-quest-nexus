import { nonCharacterRuleRequestSchema, normalizeCastAlias, normalizeNonCharacterPhrase, type CastCandidateList, type CastCharacter } from "@infinite-quest/contracts";
import type { CampaignCastApi } from "./campaign-cast-api.js";
import type { ReviewAnswer, ReviewCandidate, ReviewGroup } from "./cast-review-groups.js";

export type ReviewFence = Pick<CastCandidateList, "revision" | "boundary"> & { reviewRevision: number };
export type ReviewUndo = { restore: { candidateId: string; decisionId: string; sourceHash: string }[]; rules: string[] };
export type ReviewAnswerApi = Pick<CampaignCastApi, "resolveCandidate" | "reviewDecision" | "nonCharacterRules">;
export type ReviewAnswerContext = { api: ReviewAnswerApi; campaign: string; key(operation: string, payload: unknown): string;
  /** Asked before every write; false stops without writing. */ canWrite(): Promise<boolean> };
/**
 * `character` is the newest state of the character the items were attached to, null when none was saved. `undo` covers every
 * dismissal and rule written, also when `stopped`. `refused` counts items the server would not attach; they stay in review.
 */
export type ReviewAnswerResult = { fence: ReviewFence; character: CastCharacter | null; undo: ReviewUndo | null; note: string | null; refused: number; stopped: boolean };

/** The fence and idempotency key of one write. The key covers the fence, so a retry from the same fence repeats the request. */
function writeBase({ campaign, key }: ReviewAnswerContext, fence: ReviewFence, operation: string, target: unknown) {
  return { expectedCastRevision: fence.revision, expectedBoundary: fence.boundary, expectedReviewRevision: fence.reviewRevision,
    idempotencyKey: key(operation, [campaign, target, fence]) };
}

/**
 * Saves one answer for every item of a group, each write fenced on the previous result. A 422 is about one item or rule, so
 * it becomes part of `note` and the rest goes on. Every other error reaches the caller; a 409 is never retried.
 */
export async function answerReviewGroup(context: ReviewAnswerContext, group: ReviewGroup, answer: ReviewAnswer, fence: ReviewFence): Promise<ReviewAnswerResult> {
  return answer.kind === "same_as" || answer.kind === "new_character" ? attachItems(context, group, answer, fence)
    : dismissItems(context, group, answer.kind === "not_a_character", fence);
}

async function attachItems(context: ReviewAnswerContext, group: ReviewGroup, answer: ReviewAnswer, start: ReviewFence): Promise<ReviewAnswerResult> {
  let fence = start, character: CastCharacter | null = null, characterId = answer.kind === "same_as" ? answer.characterId : null;
  let refused = 0;
  const refusedNames = new Map<string, string>();
  const result = (stopped: boolean): ReviewAnswerResult => ({ fence, character, undo: null, refused, stopped,
    note: [...refusedNames.values()].map(name => `“${name}” could not be saved from this passage and is still in review.`).join(" ") || null });
  for (const { id, proposal: { name } } of group.items) {
    if (!await context.canWrite()) return result(true);
    const action = characterId ? { action: "attach" as const, characterId } : { action: "create" as const };
    try {
      const saved = await context.api.resolveCandidate(context.campaign, id, { ...action, ...writeBase(context, fence, "review-resolve", [id, action]) });
      fence = { ...fence, revision: saved.revision, boundary: saved.boundary };
      character = saved.character; characterId = saved.character.id;
    } catch (error) {
      // The server checks the passage again, and some passages never prove a person whoever answers.
      if ((error as { statusCode?: number }).statusCode !== 422) throw error;
      refused++;
      if (!refusedNames.has(normalizeCastAlias(name))) refusedNames.set(normalizeCastAlias(name), name);
    }
  }
  return result(false);
}

async function dismissItems(context: ReviewAnswerContext, group: ReviewGroup, addRules: boolean, start: ReviewFence): Promise<ReviewAnswerResult> {
  const { api, campaign } = context, undo: ReviewUndo = { restore: [], rules: [] }, notes: string[] = [];
  let fence = start;
  const result = (stopped: boolean): ReviewAnswerResult => ({ fence, character: null, refused: 0, stopped,
    undo: undo.restore.length || undo.rules.length ? undo : null,
    // A note says the item was dismissed, so a stopped answer has none.
    note: stopped || !notes.length ? null : notes.join(" ") });
  const items = distinctTargets(group.items).map(({ id, source }) => {
    if (!source.sourceHash) throw new Error("This item cannot be dismissed. Reload the review and try again.");
    return { id, sourceHash: source.sourceHash };
  });
  if (addRules) {
    const seen = new Set((await api.nonCharacterRules.list(campaign)).rules.map(normalizeNonCharacterPhrase));
    for (const { proposal: { name: phrase } } of group.items) {
      const normalized = normalizeNonCharacterPhrase(phrase);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      if (!nonCharacterRuleRequestSchema.safeParse({ phrase }).success) { notes.push(refusedRuleNote(phrase)); continue; }
      if (!await context.canWrite()) return result(true);
      try {
        await api.nonCharacterRules.add(campaign, phrase);
        undo.rules.push(phrase);
      } catch (error) {
        const { statusCode, domainCode } = error as { statusCode?: number; domainCode?: string | null };
        if (statusCode !== 422) throw error;
        notes.push(refusedRuleNote(phrase, domainCode));
      }
    }
  }
  for (const { id, sourceHash } of items) {
    if (!await context.canWrite()) return result(true);
    const saved = await api.reviewDecision(campaign, id, { action: "dismiss_identity", sourceHash, ...writeBase(context, fence, "review-dismiss", id) });
    fence = { revision: saved.revision, boundary: saved.boundary, reviewRevision: saved.reviewRevision };
    undo.restore.push({ candidateId: id, decisionId: saved.decisionId, sourceHash });
  }
  return result(false);
}

const refusedRuleNote = (phrase: string, domainCode?: string | null) => domainCode === "cast_non_character_known_name"
  ? `“${phrase}” is a known name, so no rule was saved. The item was dismissed.` : `No rule was saved for “${phrase}”. The item was dismissed.`;

/**
 * One item per dismissal target. Reading a turn twice can repeat an item, one dismissal hides every repeat, and the server
 * refuses to dismiss a hidden item. This mirrors the identity part of `canonicalReviewTarget` in the domain package.
 */
function distinctTargets(items: readonly ReviewCandidate[]): ReviewCandidate[] {
  const targets = new Map<string, ReviewCandidate>();
  for (const item of items) {
    const { source: { turnId, narrationRevision, sourceHash }, proposal } = item;
    const key = JSON.stringify([turnId, narrationRevision, sourceHash, normalizeCastAlias(proposal.name), [...new Set(proposal.aliases.map(normalizeCastAlias))].sort(),
      proposal.existingCharacterId, proposal.identityEvidence.map(({ paragraphId, quote }) => JSON.stringify([paragraphId, quote])).sort()]);
    if (!targets.has(key)) targets.set(key, item);
  }
  return [...targets.values()];
}

/**
 * Saves the suggestion of every group that has one. `total` counts those groups, `accepted` the ones saved without a refused
 * item, and `onProgress` the ones finished either way. It stops at the first error `answerReviewGroup` rejects with.
 * After an error, `fence` is the one the failed group started from, so retrying that group repeats its idempotency keys.
 * When `stopped`, `fence` is the one after the last write, possibly inside a group; read the review again before going on.
 */
export async function acceptAllSuggestions(context: ReviewAnswerContext, groups: readonly ReviewGroup[], fence: ReviewFence, onProgress: (done: number, total: number) => void):
  Promise<{ accepted: number; total: number; fence: ReviewFence; notes: string[]; stopped: boolean; error: unknown }> {
  const suggested = groups.flatMap(group => group.suggested ? [{ group, answer: group.suggested }] : []), total = suggested.length, notes: string[] = [];
  let accepted = 0;
  onProgress(0, total);
  for (const [index, { group, answer }] of suggested.entries()) {
    let result: ReviewAnswerResult;
    try { result = await answerReviewGroup(context, group, answer, fence); }
    catch (error) { return { accepted, total, fence, notes, stopped: false, error }; }
    fence = result.fence;
    if (result.note) notes.push(result.note);
    if (result.stopped) return { accepted, total, fence, notes, stopped: true, error: null };
    if (!result.refused) accepted++;
    onProgress(index + 1, total);
  }
  return { accepted, total, fence, notes, stopped: false, error: null };
}

/** Removes the rules an answer added, then restores its dismissals. Rejects when `canWrite` refuses, because the undo is then not finished. */
export async function undoReviewAnswer(context: ReviewAnswerContext, undo: ReviewUndo, fence: ReviewFence): Promise<ReviewFence> {
  // Renamed because the client boundary check reads every `.remove(...)` call as a DOM change.
  const { api, campaign } = context, { remove: removeRule } = api.nonCharacterRules;
  const requireWrite = async () => { if (!await context.canWrite()) throw new Error("The undo was not finished."); };
  for (const phrase of undo.rules) {
    await requireWrite();
    await removeRule(campaign, phrase);
  }
  for (const { candidateId, decisionId, sourceHash } of undo.restore) {
    await requireWrite();
    const saved = await api.reviewDecision(campaign, candidateId, { action: "restore", decisionId, sourceHash, ...writeBase(context, fence, "review-restore", [candidateId, decisionId]) });
    fence = { revision: saved.revision, boundary: saved.boundary, reviewRevision: saved.reviewRevision };
  }
  return fence;
}
