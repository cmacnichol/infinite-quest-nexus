import type { GenerationEnqueueResponse } from "@infinite-quest/contracts";
import type { Clock, PendingSubmissionStore } from "../ports.js";
import { isDefiniteStartRefusal } from "./failure-presentation.js";
import type { GenerationApiPort, GenerationSubmissionInput, StoredGenerationSubmission } from "./types.js";

const PENDING_SUBMISSION_TTL_MS = 15 * 60 * 1_000;

type StartedGeneration = Pick<Extract<GenerationEnqueueResponse, { operationKind: "append" }>, "id" | "operationKind" | "replacementTurnId">
  | Pick<Extract<GenerationEnqueueResponse, { operationKind: "replace_latest" }>, "id" | "operationKind" | "replacementTurnId">;

export interface GenerationSubmissionCoordinator {
  /**
   * Sends a turn. After a refusal nothing of it is kept. When the outcome is unknown, its key is kept: the server
   * recognizes the turn by that key, so sending it again cannot create a second one.
   */
  submit(campaignId: string, input: GenerationSubmissionInput): Promise<GenerationEnqueueResponse>;
  /** Notes which turn on the server this submission became. */
  acknowledge(campaignId: string, submission: StoredGenerationSubmission, started: StartedGeneration): void;
  load(campaignId: string): StoredGenerationSubmission | null;
}

interface GenerationSubmissionCoordinatorDependencies {
  api: Pick<GenerationApiPort, "enqueue" | "enqueueReplacement">;
  clock: Clock;
  store: PendingSubmissionStore;
}

export function createGenerationSubmissionCoordinator(
  { api, clock, store }: GenerationSubmissionCoordinatorDependencies
): GenerationSubmissionCoordinator {
  const load = (campaignId: string): StoredGenerationSubmission | null => {
    const submission = store.load(campaignId);
    if (!submission) return null;
    // An unconfirmed turn is only a key for the player's next try, which stays valid as long as the story stands still.
    if (submission.jobId !== undefined && clock.now() - submission.createdAt >= PENDING_SUBMISSION_TTL_MS) {
      store.clear(campaignId);
      return null;
    }
    return submission;
  };
  const acknowledge: GenerationSubmissionCoordinator["acknowledge"] = (campaignId, submission, started) => {
    if (submission.operationKind === "append") store.save(campaignId, { ...submission, jobId: started.id });
    else if (started.operationKind === "replace_latest") store.save(campaignId, { ...submission, jobId: started.id, replacementTurnId: started.replacementTurnId });
    else throw new Error("Generation enqueue operation mismatch.");
  };
  const send = async (campaignId: string, submission: StoredGenerationSubmission): Promise<GenerationEnqueueResponse> => {
    store.save(campaignId, submission);
    let response: GenerationEnqueueResponse;
    try {
      response = submission.operationKind === "append"
        ? await api.enqueue(campaignId, submission.request)
        : await api.enqueueReplacement(campaignId, submission.request);
    } catch (error) {
      if (isDefiniteStartRefusal(error)) store.clear(campaignId);
      throw error;
    }
    acknowledge(campaignId, submission, response);
    return response;
  };
  return {
    async submit(campaignId, input) {
      const submission = stamped(input, clock.now());
      const key = unconfirmedKey(load(campaignId), submission);
      if (key === null) return send(campaignId, submission);
      const response = await send(campaignId, { ...submission, request: { ...submission.request, idempotencyKey: key } } as StoredGenerationSubmission);
      // The earlier turn did begin and was given up since, so this one is new.
      return response.duplicate && ["cancelled", "discarded"].includes(response.status) ? send(campaignId, submission) : response;
    },
    acknowledge,
    load
  };
}

function stamped(input: GenerationSubmissionInput, createdAt: number): StoredGenerationSubmission {
  return input.operationKind === "append" ? { ...input, createdAt } : {
    operationKind: "replace_latest",
    request: input.request,
    expectedTurnNumber: input.request.expectedCurrentTurnNumber,
    createdAt,
    ...(input.replacementTurnId === undefined ? {} : { replacementTurnId: input.replacementTurnId })
  };
}

/** The key of an earlier try for the same place in the story whose outcome is not known. */
function unconfirmedKey(earlier: StoredGenerationSubmission | null, submission: StoredGenerationSubmission): string | null {
  if (!earlier || earlier.jobId !== undefined || earlier.expectedTurnNumber !== submission.expectedTurnNumber) return null;
  // A finished rewrite keeps the turn's number. Only the turn that was to be replaced shows whether it is still the same try.
  const sameTry = submission.operationKind === "append" ? earlier.operationKind === "append"
    : earlier.operationKind === "replace_latest" && submission.replacementTurnId !== undefined && earlier.replacementTurnId === submission.replacementTurnId;
  return sameTry ? earlier.request.idempotencyKey : null;
}
