import type { CampaignProjection } from "@infinite-quest/client-core";
import type { RetainedAppendPrompt } from "@infinite-quest/client-web";
import type { CampaignSyncStatus } from "@infinite-quest/contracts";
import type { StoryPlayerComposition } from "../story-player-composition.js";

/** Keeps the text of a turn that is being written, so it comes back when that turn fails, also after a reload. */
export function createFailedPromptKeeper(stores: Pick<StoryPlayerComposition, "failedTurnPrompts" | "pendingSubmissions">) {
  let kept: RetainedAppendPrompt | null = null;
  const pending = (campaignId: string) => { try { return stores.pendingSubmissions.load(campaignId); } catch { return null; } };
  const keep = (prompt: RetainedAppendPrompt): void => {
    if (!prompt.generationId || !prompt.action || !Number.isSafeInteger(prompt.expectedTurnNumber) || prompt.expectedTurnNumber < 1) return;
    kept = prompt;
    stores.failedTurnPrompts?.save(prompt);
  };
  return {
    keep,
    forget(campaignId?: string): void {
      const owner = kept?.campaignId ?? campaignId;
      kept = null;
      if (owner) stores.failedTurnPrompts?.clear(owner);
    },
    text: (): string | null => kept?.action ?? null,
    /** Finds the text of a turn that this page did not send itself. */
    readFrom(sync: CampaignSyncStatus): void {
      const generation = sync.pendingGeneration ?? sync.generationRecovery;
      if (generation?.operationKind !== "append") return;
      const saved = stores.failedTurnPrompts?.load(sync.campaign.id);
      if (saved?.expectedTurnNumber === generation.expectedTurnNumber && saved.generationId === generation.id) { kept = saved; return; }
      const sent = pending(sync.campaign.id);
      if (sent?.operationKind !== "append" || sent.expectedTurnNumber !== generation.expectedTurnNumber) return;
      // When the answer was lost, the text shows that it is the same turn. A failed turn comes without its text, and this one was not accepted either way.
      const same = sent.jobId === undefined ? !sync.pendingGeneration || sync.pendingGeneration.action === sent.request.action : sent.jobId === sync.pendingGeneration?.id;
      if (same) keep({ campaignId: sync.campaign.id, expectedTurnNumber: generation.expectedTurnNumber, generationId: generation.id, action: sent.request.action, requestedInputMode: sent.request.resolvedInputMode });
    },
    /** The text of a rewrite of this turn that the server did not confirm. */
    unsentRewrite(campaignId: string, turnId: string): string | null {
      const sent = pending(campaignId);
      return sent?.operationKind === "replace_latest" && sent.jobId === undefined && sent.replacementTurnId === turnId ? sent.request.action : null;
    },
    /** The character of a turn that is still being written. */
    pointOfView: (sync: CampaignSyncStatus): string | undefined =>
      sync.pendingGeneration?.operationKind === "append" ? pending(sync.campaign.id)?.request.pointOfViewCharacterId : undefined,
    /** The text for the turn after the campaign's latest one, once. */
    take(campaign: CampaignProjection["campaign"]): RetainedAppendPrompt | null {
      const prompt = kept;
      if (!prompt || campaign?.id !== prompt.campaignId || campaign.activeTurnNumber + 1 !== prompt.expectedTurnNumber) return null;
      kept = null;
      return prompt;
    }
  };
}

/** The turn failed for good, so its text goes back into the input. */
export function isUnrecoverableAppendFailure(generation: CampaignProjection["generation"]): boolean {
  return generation?.operation.operationKind === "append" && generation.result.state === "failed"
    && generation.snapshot?.status !== "recoverable" && generation.review?.summary.state !== "pending";
}
