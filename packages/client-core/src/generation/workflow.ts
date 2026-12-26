import { generationStreamSnapshotSchema, type GenerationActionResponse } from "@infinite-quest/contracts";
import { isDefiniteStartRefusal } from "./failure-presentation.js";
import { createGenerationMachine } from "./machine.js";
import { createGenerationSubmissionCoordinator } from "./submission.js";
import {
  GenerationWorkflowProtocolError,
  type GenerationEvent,
  type GenerationRun,
  type GenerationWorkflow,
  type GenerationWorkflowDependencies
} from "./types.js";

type GenerationOperation =
  | Pick<Extract<import("@infinite-quest/contracts").GenerationStreamSnapshot, { operationKind: "append" }>, "operationKind" | "replacementTurnId">
  | Pick<Extract<import("@infinite-quest/contracts").GenerationStreamSnapshot, { operationKind: "replace_latest" }>, "operationKind" | "replacementTurnId">;

export function createGenerationWorkflow(dependencies: GenerationWorkflowDependencies): GenerationWorkflow {
  const submissions = createGenerationSubmissionCoordinator({
    api: dependencies.api,
    clock: dependencies.clock,
    store: dependencies.pendingSubmissions
  });

  /** The turn on the server that a submission without a confirmed outcome became. */
  const findUnconfirmed = async (campaignId: string): Promise<GenerationRun | null> => {
    const submission = submissions.load(campaignId);
    if (!submission || submission.jobId !== undefined) return null;
    const { pendingGeneration, generationRecovery } = await dependencies.api.syncStatus(campaignId);
    const started = pendingGeneration?.action === submission.request.action ? pendingGeneration : pendingGeneration ? null : generationRecovery;
    if (!started || started.status === "completed" || started.operationKind !== submission.operationKind || started.expectedTurnNumber !== submission.expectedTurnNumber) return null;
    if (submission.operationKind === "replace_latest" && submission.replacementTurnId !== undefined && started.replacementTurnId !== submission.replacementTurnId) return null;
    submissions.acknowledge(campaignId, submission, started);
    return createRun(campaignId, started.id, started, dependencies);
  };

  return {
    async submit(campaignId, submission) {
      try {
        const response = await submissions.submit(campaignId, submission);
        return createRun(campaignId, response.id, response, dependencies);
      } catch (error) {
        if (isDefiniteStartRefusal(error)) throw error;
        // Perhaps only the answer was lost. The server knows, and asking it starts nothing.
        const found = await findUnconfirmed(campaignId).catch(() => null);
        if (!found) throw error;
        return found;
      }
    },
    async resume(campaignId) {
      const sync = await dependencies.api.syncStatus(campaignId);
      if (sync.pendingGeneration) {
        dependencies.pendingSubmissions.clear(campaignId);
        return createRun(campaignId, sync.pendingGeneration.id, sync.pendingGeneration, dependencies);
      }
      const recovery = sync.generationRecovery;
      const completedTurnAlreadyLoaded = recovery?.status === "completed"
        && recovery.resultTurnId !== null
        && sync.turns?.turns.some((turn) => turn.id === recovery.resultTurnId);
      if (completedTurnAlreadyLoaded) {
        dependencies.pendingSubmissions.clear(campaignId);
        return null;
      }
      if (recovery) {
        dependencies.pendingSubmissions.clear(campaignId);
        return createRun(campaignId, recovery.id, recovery, dependencies);
      }
      const submission = submissions.load(campaignId);
      if (!submission) return null;
      const completedReplacementAlreadyLoaded = submission.operationKind === "replace_latest"
        && submission.replacementTurnId !== undefined
        && sync.turns?.turns.some((turn) => (
          turn.turnNumber === submission.expectedTurnNumber
          && turn.id !== submission.replacementTurnId
        ));
      if (completedReplacementAlreadyLoaded) {
        dependencies.pendingSubmissions.clear(campaignId);
        return null;
      }
      if (submission.jobId) {
        if (submission.operationKind === "append") {
          return createRun(campaignId, submission.jobId, { operationKind: "append", replacementTurnId: null }, dependencies);
        }
        return createRun(campaignId, submission.jobId, {
          operationKind: "replace_latest",
          replacementTurnId: submission.replacementTurnId
        }, dependencies);
      }
      // The server does not have this turn, and only the player may send it again. Its key is of no use once the story has gone on.
      if (submission.operationKind === "append" && sync.campaign.activeTurnNumber >= submission.expectedTurnNumber) dependencies.pendingSubmissions.clear(campaignId);
      return null;
    }
  };
}

function createRun(
  campaignId: string,
  jobId: string,
  operation: GenerationOperation,
  dependencies: GenerationWorkflowDependencies
): GenerationRun {
  const machine = createGenerationMachine();
  // A resumed review remains an explicit user decision even if a reconnecting
  // stream frame has not yet repeated its public review summary.
  let reviewRequiresDecision = "review" in operation && operation.review !== undefined;
  let latestSnapshot: import("@infinite-quest/contracts").GenerationStreamSnapshot | null = null;
  let watcherActive = false;
  let inFlightTerminalAction: {
    action: "cancel" | "discard";
    response: Promise<GenerationActionResponse>;
  } | null = null;
  let inFlightReviewDecision: Promise<GenerationActionResponse> | null = null;

  async function fetchResult(): Promise<
    | Extract<GenerationEvent, { type: "settled"; outcome: "completed" }>
    | Extract<GenerationEvent, { type: "result_unavailable" }>
  > {
    try {
      const result = await dependencies.api.result(jobId);
      dependencies.pendingSubmissions.clear(campaignId);
      return { type: "settled", outcome: "completed", result };
    } catch (cause) {
      return { type: "result_unavailable", jobId, error: toError(cause) };
    }
  }

  async function performAction(
    action: "retry" | "cancel" | "discard"
  ): Promise<GenerationActionResponse> {
    const response = dependencies.api[action](jobId).then((actionResponse) => {
      const expectedStatus = action === "retry"
        ? ["queued", "replacement_queued"]
        : action === "cancel"
          ? ["cancelled"]
          : ["discarded"];
      if (actionResponse.id !== jobId
        || !expectedStatus.includes(actionResponse.status)
        || actionResponse.operationKind !== operation.operationKind
        || actionResponse.replacementTurnId !== operation.replacementTurnId) {
        throw new GenerationWorkflowProtocolError("action_response_mismatch");
      }
      if (action === "retry") machine.acknowledgeRetry();
      if (action === "cancel") machine.acknowledgeCancel();
      if (action === "discard") machine.acknowledgeDiscard();
      return actionResponse;
    });
    if (action === "cancel" || action === "discard") {
      inFlightTerminalAction = { action, response };
    }
    return response;
  }

  async function retryOrUnrecoverable(
    recoverableSnapshot?: import("@infinite-quest/contracts").GenerationStreamSnapshot
  ): Promise<Readonly<{ error: Error | null; reviewSnapshot: import("@infinite-quest/contracts").GenerationStreamSnapshot | null }>> {
    try {
      await performAction("retry");
      return { error: null, reviewSnapshot: null };
    } catch (cause) {
      if (cause instanceof GenerationWorkflowProtocolError) throw cause;
      if (isReviewDecisionRequired(cause)) {
        const reviewed = await reconcileRecoverableReview(recoverableSnapshot ?? null);
        return { error: toError(cause), reviewSnapshot: reviewed?.review === undefined ? null : reviewed };
      }
      return { error: toError(cause), reviewSnapshot: null };
    }
  }

  function decideReview(request: import("@infinite-quest/contracts").GenerationReviewDecisionRequest): Promise<GenerationActionResponse> {
    if (inFlightReviewDecision) return inFlightReviewDecision;
    const response = dependencies.api.decideReview(jobId, request).then((actionResponse) => {
      if (actionResponse.id !== jobId
        || !["queued", "replacement_queued"].includes(actionResponse.status)
        || actionResponse.operationKind !== operation.operationKind
        || actionResponse.replacementTurnId !== operation.replacementTurnId) {
        throw new GenerationWorkflowProtocolError("action_response_mismatch");
      }
      machine.acknowledgeReviewDecision(request.reviewId, request.revision);
      return actionResponse;
    });
    inFlightReviewDecision = response;
    void response.then(
      () => { if (inFlightReviewDecision === response) inFlightReviewDecision = null; },
      () => { if (inFlightReviewDecision === response) inFlightReviewDecision = null; }
    );
    return response;
  }

  async function observeSnapshot(snapshot: import("@infinite-quest/contracts").GenerationStreamSnapshot) {
    if (snapshot.operationKind !== operation.operationKind || snapshot.replacementTurnId !== operation.replacementTurnId) {
      throw new GenerationWorkflowProtocolError("invalid_snapshot");
    }
    try {
      return machine.observe(snapshot);
    } catch (cause) {
      const action = inFlightTerminalAction;
      const matchesInFlightTerminal = cause instanceof GenerationWorkflowProtocolError
        && cause.kind === "invalid_snapshot"
        && action != null
        && ((action.action === "cancel" && snapshot.status === "cancelled")
          || (action.action === "discard" && snapshot.status === "discarded"));
      if (!matchesInFlightTerminal) throw cause;
      await action.response;
      return machine.observe(snapshot);
    }
  }

  async function reconcileRecoverableReview(
    snapshot: import("@infinite-quest/contracts").GenerationStreamSnapshot | null
  ): Promise<import("@infinite-quest/contracts").GenerationStreamSnapshot | null> {
    if (snapshot?.review !== undefined) {
      reviewRequiresDecision = true;
      return snapshot;
    }
    try {
      const refreshed = await dependencies.api.syncStatus(campaignId);
      const recovery = refreshed.generationRecovery;
      if (recovery?.id === jobId
        && recovery.status === "recoverable"
        && recovery.operationKind === operation.operationKind
        && recovery.replacementTurnId === operation.replacementTurnId) {
        if (recovery.review !== undefined) {
          reviewRequiresDecision = true;
          if (snapshot) return { ...snapshot, review: recovery.review };
          return generationStreamSnapshotSchema.parse({
            id: recovery.id,
            campaignId,
            expectedTurnNumber: recovery.expectedTurnNumber,
            status: recovery.status,
            action: "",
            operationKind: recovery.operationKind,
            replacementTurnId: recovery.replacementTurnId,
            attempts: recovery.attempts,
            partialNarration: null,
            errorCode: recovery.errorCode,
            errorMessage: recovery.errorMessage,
            failureDiagnostic: recovery.failureDiagnostic,
            diagnostic: recovery.diagnostic ?? null,
            resultTurnId: recovery.resultTurnId,
            review: recovery.review
          });
        }
        return snapshot;
      }
    } catch {
      reviewRequiresDecision = true;
      return snapshot;
    }
    // Only a matching recoverable record can confirm legacy retry authority.
    reviewRequiresDecision = true;
    return snapshot;
  }

  async function* observe(signal: import("../ports.js").AbortSignalLike, retryFirst: boolean): AsyncIterable<GenerationEvent> {
    if (watcherActive) throw new GenerationWorkflowProtocolError("watch_already_active");
    watcherActive = true;
    try {
      if (signal.aborted) {
        yield { type: "detached", jobId };
        return;
      }
      if (retryFirst) {
        const retry = await retryOrUnrecoverable(latestSnapshot ?? undefined);
        if (retry.reviewSnapshot) yield { type: "status", snapshot: retry.reviewSnapshot };
        if (retry.error) {
          yield { type: "settled", outcome: "unrecoverable", error: retry.error };
          return;
        }
      }

      while (true) {
        let restart = false;
        let terminalAccepted = false;
        let deferredFailedSnapshot: import("@infinite-quest/contracts").GenerationStreamSnapshot | null = null;
        const iterator = dependencies.source.watch(jobId, signal)[Symbol.asyncIterator]();
        const aborted = Symbol("aborted");
        let resolveAbort: (() => void) | undefined;
        const abortPromise = new Promise<typeof aborted>((resolve) => {
          resolveAbort = () => resolve(aborted);
        });
        const onAbort = () => {
          resolveAbort?.();
          void closeIterator();
        };
        let iteratorClosed = false;
        const closeIterator = async () => {
          if (iteratorClosed) return;
          iteratorClosed = true;
          await iterator.return?.();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
          while (true) {
            if (signal.aborted) {
              await closeIterator();
              yield { type: "detached", jobId };
              return;
            }
            const next = await Promise.race([iterator.next(), abortPromise]);
            if (next === aborted) {
              await closeIterator();
              yield { type: "detached", jobId };
              return;
            }
            if (next.done) break;
            const sourceEvent = next.value;
            if (sourceEvent.kind === "degraded") {
              yield { type: "degraded", reason: sourceEvent.reason, consecutiveFailures: sourceEvent.consecutiveFailures };
              continue;
            }
            const parsed = generationStreamSnapshotSchema.safeParse(sourceEvent.snapshot);
            if (!parsed.success) throw new GenerationWorkflowProtocolError("invalid_snapshot", { cause: parsed.error });
            latestSnapshot = parsed.data;
            const reconciled = parsed.data.status === "recoverable"
              ? await reconcileRecoverableReview(parsed.data) ?? parsed.data
              : parsed.data;
            let observation = await observeSnapshot(reconciled);
            // A new watcher must settle even if this run already observed the terminal snapshot.
            if (observation.kind === "duplicate"
              && ["completed", "failed", "discarded", "cancelled", "recoverable"].includes(parsed.data.status)
              && !(reconciled.status === "recoverable" && reconciled.review !== undefined)) {
              observation = {
                kind: "accepted",
                snapshot: parsed.data,
                narrationChanged: false,
                terminal: true
              };
            }
            if (observation.kind !== "accepted") continue;
            yield { type: "status", snapshot: observation.snapshot };
            if (observation.narrationChanged) {
              yield { type: "narration", text: observation.snapshot.partialNarration ?? "" };
            }
            if (!observation.terminal) continue;
            terminalAccepted = true;

            if (observation.snapshot.status === "completed") {
              yield await fetchResult();
              return;
            }
            if (observation.snapshot.status === "recoverable") {
              if (reviewRequiresDecision) {
                yield { type: "settled", outcome: "unrecoverable", error: terminalError(observation.snapshot.errorMessage) };
                return;
              }
              if (observation.snapshot.attempts === 1) {
                try {
                  const retry = await retryOrUnrecoverable(observation.snapshot);
                  if (retry.reviewSnapshot) yield { type: "status", snapshot: retry.reviewSnapshot };
                  if (retry.error) {
                    yield { type: "settled", outcome: "unrecoverable", error: retry.error };
                    return;
                  }
                  restart = true;
                  break;
                } catch (cause) {
                  throw cause;
                }
              }
              yield { type: "settled", outcome: "unrecoverable", error: terminalError(observation.snapshot.errorMessage) };
              return;
            }
            if (observation.snapshot.status === "cancelled" || observation.snapshot.status === "discarded") {
              dependencies.pendingSubmissions.clear(campaignId);
              yield {
                type: "settled",
                outcome: observation.snapshot.status,
                error: terminalError(observation.snapshot.errorMessage)
              };
              return;
            }
            if (observation.snapshot.status === "failed") {
              if (inFlightTerminalAction) {
                deferredFailedSnapshot = observation.snapshot;
                continue;
              }
              yield {
                type: "settled",
                outcome: "failed",
                error: terminalError(observation.snapshot.errorMessage)
              };
              return;
            }
            throw new GenerationWorkflowProtocolError("invalid_snapshot");
          }
        } finally {
          signal.removeEventListener("abort", onAbort);
          await closeIterator();
        }
        if (signal.aborted) {
          yield { type: "detached", jobId };
          return;
        }
        if (restart) continue;
        if (deferredFailedSnapshot) {
          yield {
            type: "settled",
            outcome: "failed",
            error: terminalError(deferredFailedSnapshot.errorMessage)
          };
          return;
        }
        if (!terminalAccepted) throw new GenerationWorkflowProtocolError("source_ended_before_terminal");
        return;
      }
    } finally {
      watcherActive = false;
    }
  }

  const run = {
    campaignId,
    jobId,
    watch(signal: import("../ports.js").AbortSignalLike) {
      return observe(signal, false);
    },
    retryGeneration(signal: import("../ports.js").AbortSignalLike) {
      return observe(signal, true);
    },
    getReview() {
      return dependencies.api.getReview(jobId);
    },
    decideReview,
    cancelGeneration() {
      return performAction("cancel");
    },
    discardGeneration() {
      return performAction("discard");
    },
    fetchResult
  };
  return operation.operationKind === "append"
    ? { ...run, operationKind: "append", replacementTurnId: null }
    : { ...run, operationKind: "replace_latest", replacementTurnId: operation.replacementTurnId };
}

function terminalError(message: string | null | undefined): Error {
  return new Error(message ?? "Generation reached a terminal state.");
}

function toError(cause: unknown): Error {
  return cause instanceof Error ? cause : new Error(String(cause));
}

function isReviewDecisionRequired(cause: unknown): boolean {
  if (typeof cause !== "object" || cause === null) return false;
  const candidate = cause as { statusCode?: unknown; details?: { code?: unknown } };
  return candidate.statusCode === 409 && candidate.details?.code === "generation_review_required";
}
