import {
  appendExpectedTurnNumber,
  type CampaignStoreController,
  type GenerationProjectionSession,
  type GenerationRun,
  type GenerationWorkflow,
  type IdFactory,
  type StoryTurnInputMode
} from "@infinite-quest/client-core";
import { generationReviewSummarySchema, type GenerationResult, type StoryLengthProfile, type TurnInputModeSource } from "@infinite-quest/contracts";


export interface StoryGenerationCampaign {
  readonly id: string;
  readonly activeTurnNumber: number;
}

export interface StoryGenerationSubmission {
  readonly action: string;
  readonly requestedInputMode: StoryTurnInputMode;
  readonly resolvedInputMode: "action" | "scene";
  readonly inputModeSource: TurnInputModeSource;
  readonly storyLengthProfileOverride?: StoryLengthProfile;
  /** Only a new turn sends it. A replacement keeps the turn's character. */
  readonly pointOfViewCharacterId?: string;
}

export interface StoryGenerationController {
  resume(campaignId: string): Promise<boolean>;
  submitAppend(submission: StoryGenerationSubmission): Promise<boolean>;
  submitReplacement(replacementTurnId: string, submission: StoryGenerationSubmission): Promise<boolean>;
  cancel(): Promise<boolean>;
  readCurrentReview(): Promise<import("@infinite-quest/contracts").GenerationReviewDetail | null>;
  decideReview(request: import("@infinite-quest/contracts").GenerationReviewDecisionRequest): Promise<boolean>;
  retry(): Promise<boolean>;
  discard(): Promise<boolean>;
  dispose(): void;
}

export interface StoryGenerationControllerDependencies {
  readonly workflow: GenerationWorkflow;
  readonly campaignStore: CampaignStoreController;
  readonly idFactory: IdFactory;
  /** The controller refuses to apply a run after this authoritative scope changes. */
  readonly currentCampaign: () => StoryGenerationCampaign | null;
  readonly onSubmitted?: (run: GenerationRun, submission: StoryGenerationSubmission) => void;
  readonly onCompleted?: (result: GenerationResult) => void | Promise<void>;
  readonly onError?: (error: unknown, step: StoryGenerationStep) => void;
}

/** What the player or the page was doing when an error came. */
export type StoryGenerationStep = "start" | "follow" | "cancel" | "review" | "retry" | "discard";

interface AttachedRun {
  readonly run: GenerationRun;
  readonly session: GenerationProjectionSession;
  readonly abort: AbortController;
  readonly epoch: number;
  monitoring: boolean;
}

/**
 * Coordinates the shared durable generation workflow with the campaign store.
 * It deliberately owns neither HTTP transport nor a second accepted-turn cache.
 */
export function createStoryGenerationController(
  dependencies: StoryGenerationControllerDependencies
): StoryGenerationController {
  let disposed = false;
  let epoch = 0;
  let active: AttachedRun | null = null;
  let submitting = false;

  const isCurrent = (entry: AttachedRun) => !disposed
    && active === entry
    && entry.epoch === epoch
    && dependencies.currentCampaign()?.id === entry.run.campaignId;

  const detach = () => {
    active?.abort.abort();
    active = null;
    epoch += 1;
  };

  const finalizeCompleted = async (entry: AttachedRun, result: GenerationResult): Promise<boolean> => {
    if (!isCurrent(entry)) return false;
    await dependencies.onCompleted?.(result);
    if (!isCurrent(entry)) return false;
    active = null;
    epoch += 1;
    return true;
  };

  const finalizeTerminal = (entry: AttachedRun): boolean => {
    if (!isCurrent(entry)) return false;
    entry.abort.abort();
    active = null;
    epoch += 1;
    return true;
  };

  const monitor = (entry: AttachedRun, retryFirst = false) => {
    if (entry.monitoring) return;
    entry.monitoring = true;
    void (async () => {
      let loadedReviewIdentity: string | null = null;
      try {
        const events = retryFirst ? entry.run.retryGeneration(entry.abort.signal) : entry.run.watch(entry.abort.signal);
        for await (const event of events) {
          if (!isCurrent(entry)) return;
          entry.session.apply(event);
          const reviewResult = event.type === "status" ? generationReviewSummarySchema.safeParse(event.snapshot.review) : null;
          if (reviewResult?.success && reviewResult.data.state === "pending") {
            const review = reviewResult.data;
            const identity = `${review.version}:${review.reviewId}:${review.revision}`;
            if (identity !== loadedReviewIdentity) {
              loadedReviewIdentity = identity;
              // A live review can arrive after attach's initial loadReview call.
              // Campaign-store fences this request against later review revisions.
              void entry.session.loadReview();
            }
          }
          if (event.type === "settled" && event.outcome === "completed" && isCurrent(entry)) {
            await finalizeCompleted(entry, event.result);
          } else if (event.type === "settled" && (event.outcome === "cancelled" || event.outcome === "discarded") && isCurrent(entry)) {
            finalizeTerminal(entry);
          }
        }
      } catch (error) {
        if (isCurrent(entry)) dependencies.onError?.(error, "follow");
      } finally {
        entry.monitoring = false;
      }
    })();
  };

  const adopt = (run: GenerationRun): AttachedRun | null => {
    const campaign = dependencies.currentCampaign();
    if (disposed || campaign?.id !== run.campaignId) return null;
    detach();
    const entry: AttachedRun = {
      run,
      session: dependencies.campaignStore.attachGeneration(run),
      abort: new AbortController(),
      epoch,
      monitoring: false
    };
    active = entry;
    // The saved review is read only after its public summary identifies one;
    // attaching a run must never decide or retry a candidate automatically.
    if (typeof entry.session.loadReview === "function") void entry.session.loadReview();
    return entry;
  };

  const attach = (run: GenerationRun, retryFirst = false): boolean => {
    const entry = adopt(run);
    if (entry) monitor(entry, retryFirst);
    return entry !== null;
  };

  /** The attempt on the page. A page that could not follow it yet looks it up first, so its buttons work all the same. */
  const attempt = async (): Promise<AttachedRun | null> => {
    const campaign = dependencies.currentCampaign();
    if (active || submitting || disposed || !campaign || !dependencies.campaignStore.store.get().generation) return active;
    const run = await dependencies.workflow.resume(campaign.id);
    return active ?? (run && adopt(run));
  };

  const submissionRequest = (submission: StoryGenerationSubmission) => ({
    action: submission.action,
    requestedInputMode: submission.requestedInputMode,
    resolvedInputMode: submission.resolvedInputMode,
    inputModeSource: submission.inputModeSource,
    ...(submission.storyLengthProfileOverride ? { storyLengthProfileOverride: submission.storyLengthProfileOverride } : {}),
    idempotencyKey: dependencies.idFactory.create(),
    context: {}
  });

  return {
    async resume(campaignId) {
      if (disposed || active !== null || submitting || dependencies.currentCampaign()?.id !== campaignId) return false;
      try {
        const run = await dependencies.workflow.resume(campaignId);
        return run !== null && attach(run);
      } catch (error) {
        dependencies.onError?.(error, "follow");
        return false;
      }
    },
    async submitAppend(submission) {
      const campaign = dependencies.currentCampaign();
      if (disposed || campaign === null || active !== null || submitting) return false;
      submitting = true;
      try {
        const run = await dependencies.workflow.submit(campaign.id, {
          operationKind: "append",
          expectedTurnNumber: appendExpectedTurnNumber(campaign),
          request: {
            ...submissionRequest(submission),
            ...(submission.pointOfViewCharacterId ? { pointOfViewCharacterId: submission.pointOfViewCharacterId } : {})
          }
        });
        if (dependencies.currentCampaign()?.id !== campaign.id
          || dependencies.currentCampaign()?.activeTurnNumber !== campaign.activeTurnNumber) return false;
        dependencies.onSubmitted?.(run, submission);
        return attach(run);
      } catch (error) {
        dependencies.onError?.(error, "start");
        return false;
      } finally {
        submitting = false;
      }
    },
    async submitReplacement(replacementTurnId, submission) {
      const campaign = dependencies.currentCampaign();
      if (disposed || campaign === null || active !== null || submitting || !replacementTurnId || campaign.activeTurnNumber < 1) return false;
      submitting = true;
      try {
        const run = await dependencies.workflow.submit(campaign.id, {
          operationKind: "replace_latest",
          replacementTurnId,
          request: { ...submissionRequest(submission), expectedCurrentTurnNumber: campaign.activeTurnNumber }
        });
        if (run.operationKind !== "replace_latest" || run.replacementTurnId !== replacementTurnId) {
          dependencies.onError?.(new Error("Replacement generation did not preserve its authoritative target."), "start");
          return false;
        }
        return attach(run);
      } catch (error) {
        dependencies.onError?.(error, "start");
        return false;
      } finally {
        submitting = false;
      }
    },
    async cancel() {
      const entry = active;
      if (!entry || !isCurrent(entry)) return false;
      try {
        await entry.run.cancelGeneration();
        return true;
      } catch (error) {
        if (isCurrent(entry)) dependencies.onError?.(error, "cancel");
        return false;
      }
    },
    async decideReview(request) {
      const entry = active;
      if (!entry || !isCurrent(entry)) return false;
      try {
        await entry.session.decideReview(request);
        if (!isCurrent(entry)) return false;
        // A successful decision queues this same job. Reconnect an ended
        // watcher without issuing another retry or duplicating a live stream.
        monitor(entry);
        return true;
      } catch (error) {
        if (isCurrent(entry)) dependencies.onError?.(error, "review");
        return false;
      }
    },
    async readCurrentReview() {
      const entry = active;
      if (!entry || !isCurrent(entry)) return null;
      try {
        return await entry.run.getReview();
      } catch (error) {
        if (isCurrent(entry)) dependencies.onError?.(error, "review");
        return null;
      }
    },
    async retry() {
      let entry: AttachedRun | null = null;
      try {
        entry = await attempt();
        if (!entry || !isCurrent(entry)) return false;
        const generation = dependencies.campaignStore.store.get().generation;
        if (generation?.result.state === "unavailable") {
          const event = await entry.run.fetchResult();
          if (!isCurrent(entry)) return false;
          entry.session.apply(event);
          return event.type === "settled" && event.outcome === "completed"
            ? finalizeCompleted(entry, event.result)
            : true;
        }
        return attach(entry.run, true);
      } catch (error) {
        if (!entry || isCurrent(entry)) dependencies.onError?.(error, "retry");
        return false;
      }
    },
    async discard() {
      let entry: AttachedRun | null = null;
      try {
        entry = await attempt();
        if (!entry || !isCurrent(entry)) return false;
        await entry.run.discardGeneration();
        if (!isCurrent(entry)) return false;
        entry.session.apply({ type: "settled", outcome: "discarded", error: new Error("Generation discarded.") });
        return finalizeTerminal(entry);
      } catch (error) {
        if (!entry || isCurrent(entry)) dependencies.onError?.(error, "discard");
        return false;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      detach();
    }
  };
}
