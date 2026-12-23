import type { GenerationReviewDecisionRequest, GenerationReviewDetail } from "@infinite-quest/contracts";
import type { StoryGenerationController } from "../story-player-generation.js";

export type ReviewDecision = "keep" | "retry" | "repair_format";

function requestFor(decision: ReviewDecision, review: GenerationReviewDetail): GenerationReviewDecisionRequest | null {
  const { reviewId, revision } = review;
  if (decision === "keep") return review.canKeep ? { reviewId, revision, decision } : null;
  if (decision === "retry") return review.canRetry ? { reviewId, revision, decision } : null;
  return review.version === 2 && review.canRepairFormat && review.formatRepair ? { reviewId, revision, decision, repairPlanHash: review.formatRepair.planHash } : null;
}

/**
 * Sends what the player decided about a turn that needs a review. It asks for the review again first, because another tab
 * can have settled it. Returns what went wrong, or null.
 */
export async function decideReview(
  generation: Pick<StoryGenerationController, "readCurrentReview" | "decideReview">,
  shown: Readonly<{ reviewId: string; revision: number }>,
  decision: ReviewDecision,
  /** Reads the campaign again. The server knows whether the turn was accepted or replaced meanwhile. */
  refresh: () => Promise<void>
): Promise<string | null> {
  const current = await generation.readCurrentReview();
  if (current === null || current.reviewId !== shown.reviewId || current.revision !== shown.revision || current.state !== "pending") {
    await refresh();
    return "The review changed. Reloaded status before sending a decision.";
  }
  const request = requestFor(decision, current);
  if (!request) return "This review no longer offers that decision.";
  if (await generation.decideReview(request)) return null;
  await refresh();
  return "Your decision could not be saved. The turn remains unchanged.";
}
