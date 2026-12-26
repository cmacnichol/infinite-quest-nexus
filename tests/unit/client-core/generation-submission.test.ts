import { describe, expect, it } from "vitest";
import type { GenerationEnqueueResponse, GenerationRetryLatestRequest } from "../../../packages/contracts/src/index.js";
import type { GenerationSubmissionInput, StoredGenerationSubmission } from "../../../packages/client-core/src/generation/types.js";
import { NexusApiError } from "../../../packages/client-core/src/errors.js";
import { createGenerationSubmissionCoordinator } from "../../../packages/client-core/src/generation/submission.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const replacementTurnId = "33333333-3333-4333-8333-333333333333";

type AppendGenerationSubmissionInput = Extract<GenerationSubmissionInput, { operationKind: "append" }>;

function input(): AppendGenerationSubmissionInput {
  return {
    operationKind: "append",
    expectedTurnNumber: 1,
    request: {
      action: "Open the gate",
      requestedInputMode: "action",
      resolvedInputMode: "action",
      inputModeSource: "explicit",
      idempotencyKey: "submission-key",
      context: { budgetTokens: 32000, compression: "auto", recentTurns: 8 }
    }
  };
}

function replacementRequest(): GenerationRetryLatestRequest {
  return { ...input().request, idempotencyKey: "replacement-key", expectedCurrentTurnNumber: 7 };
}

// @ts-expect-error replace_latest requires the nested current turn number
const missingReplacementTurn: GenerationSubmissionInput = { operationKind: "replace_latest", request: input().request };

// @ts-expect-error replace_latest derives the stored turn number from request
const duplicateReplacementTurn: GenerationSubmissionInput = { operationKind: "replace_latest", expectedTurnNumber: 4, request: replacementRequest() };

void missingReplacementTurn;
void duplicateReplacementTurn;

function response(overrides: Partial<GenerationEnqueueResponse> = {}): GenerationEnqueueResponse {
  return { id: jobId, status: "queued", duplicate: false, ...overrides };
}

describe("generation submission coordinator", () => {
  it("stamps and saves the envelope before enqueue, then saves the returned durable job id", async () => {
    const events: string[] = [];
    const saved: StoredGenerationSubmission[] = [];
    const coordinator = createGenerationSubmissionCoordinator({
      api: {
        async enqueue() {
          events.push("enqueue");
          expect(saved).toEqual([{ ...input(), createdAt: 1_000 }]);
          return response();
        },
        async enqueueReplacement() {
          throw new Error("unexpected replacement enqueue");
        }
      },
      clock: { now: () => 1_000 },
      store: {
        load: () => null,
        save(_campaignId, submission) {
          events.push("save");
          saved.push(submission);
        },
        clear: () => undefined
      }
    });

    await expect(coordinator.submit(campaignId, input())).resolves.toEqual(response());
    expect(events).toEqual(["save", "enqueue", "save"]);
    expect(saved).toEqual([
      { ...input(), createdAt: 1_000 },
      { ...input(), createdAt: 1_000, jobId }
    ]);
  });

  it("derives replacement storage turn from the request before enqueuing the intact request", async () => {
    const saved: StoredGenerationSubmission[] = [];
    const replacement = replacementRequest();
    const replacementResponse: GenerationEnqueueResponse = {
      id: jobId,
      status: "replacement_queued",
      duplicate: false,
      operationKind: "replace_latest",
      replacementTurnId
    };
    const coordinator = createGenerationSubmissionCoordinator({
      api: {
        async enqueue() {
          throw new Error("unexpected append enqueue");
        },
        async enqueueReplacement(_campaignId, request) {
          expect(request).toEqual(replacement);
          expect(saved).toEqual([
            { operationKind: "replace_latest", request: replacement, expectedTurnNumber: 7, createdAt: 1_000 }
          ]);
          return replacementResponse;
        }
      },
      clock: { now: () => 1_000 },
      store: {
        load: () => null,
        save(_campaignId, submission) {
          saved.push(submission);
        },
        clear: () => undefined
      }
    });

    const forgedInput: unknown = {
      operationKind: "replace_latest",
      expectedTurnNumber: 4,
      request: replacement
    };
    await expect(coordinator.submit(campaignId, forgedInput as GenerationSubmissionInput)).resolves.toEqual(replacementResponse);
    expect(saved).toEqual([
      { operationKind: "replace_latest", request: replacement, expectedTurnNumber: 7, createdAt: 1_000 },
      { operationKind: "replace_latest", request: replacement, expectedTurnNumber: 7, createdAt: 1_000, jobId, replacementTurnId }
    ]);
  });

  it("persists the server-validated replacement target with a durable replacement job", async () => {
    const saved: StoredGenerationSubmission[] = [];
    const coordinator = createGenerationSubmissionCoordinator({
      api: {
        async enqueue() {
          throw new Error("unexpected append enqueue");
        },
        async enqueueReplacement() {
          return {
            id: jobId,
            status: "replacement_queued",
            duplicate: false,
            operationKind: "replace_latest",
            replacementTurnId
          };
        }
      },
      clock: { now: () => 1_000 },
      store: {
        load: () => null,
        save(_campaignId, value) { saved.push(value); },
        clear: () => undefined
      }
    });

    await coordinator.submit(campaignId, { operationKind: "replace_latest", request: replacementRequest() });

    expect(saved.at(-1)).toMatchObject({
      operationKind: "replace_latest",
      jobId,
      replacementTurnId
    });
  });

  it("uses one injected clock for the exact fifteen-minute expiry boundary", () => {
    let now = 1_000;
    let record: StoredGenerationSubmission | null = { ...input(), createdAt: 0, jobId };
    const coordinator = createGenerationSubmissionCoordinator({
      api: { enqueue: async () => response(), enqueueReplacement: async () => response() },
      clock: { now: () => now },
      store: {
        load: () => record,
        save: () => undefined,
        clear: () => { record = null; }
      }
    });

    now = 900_000 - 1;
    expect(coordinator.load(campaignId)).toEqual(record);
    now = 900_000;
    expect(coordinator.load(campaignId)).toBeNull();
    expect(record).toBeNull();
    // An unconfirmed turn is never sent by itself, so its key may wait as long as the player does.
    record = { ...input(), createdAt: 0 };
    expect(coordinator.load(campaignId)).toEqual(record);
  });

  it("keeps the key of an unconfirmed turn for the same place in the story, and nothing after a refusal", async () => {
    let record: StoredGenerationSubmission | null = null;
    const sent: string[] = [];
    const answers: Array<Error | GenerationEnqueueResponse> = [];
    const answer = async (_campaignId: string, request: { idempotencyKey: string }) => {
      sent.push(request.idempotencyKey);
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    };
    const coordinator = createGenerationSubmissionCoordinator({
      api: { enqueue: answer, enqueueReplacement: answer },
      clock: { now: () => 1_000_000_000 },
      store: { load: () => record, save: (_campaignId, value) => { record = value; }, clear: () => { record = null; } }
    });
    const append = (key: string, expectedTurnNumber = 1) => ({ ...input(), expectedTurnNumber, request: { ...input().request, idempotencyKey: key } });
    const replace = (key: string, target?: string) => ({ operationKind: "replace_latest" as const, request: { ...replacementRequest(), idempotencyKey: key }, ...(target ? { replacementTurnId: target } : {}) });
    const attempt = async (submission: GenerationSubmissionInput, ...next: Array<Error | GenerationEnqueueResponse>) => {
      answers.push(...next);
      return coordinator.submit(campaignId, submission).then((value) => value.id, () => "failed");
    };
    const lost = new TypeError("fetch failed"), refused = (statusCode: number) => new NexusApiError("Refused.", { statusCode });

    await attempt(append("a1"), lost);
    await attempt(append("a2"), refused(500));
    await attempt(append("a3"), refused(408));
    expect(sent).toEqual(["a1", "a1", "a1"]);
    // The story has gone on, so this is another turn.
    await attempt(append("a4", 2), lost);
    await attempt(append("a5", 2), refused(409));
    expect(record).toBeNull();
    await attempt(append("a6", 2), response({ operationKind: "append", replacementTurnId: null } as Partial<GenerationEnqueueResponse>));
    expect(record).toMatchObject({ jobId });
    // A confirmed turn is over for this purpose, whatever becomes of it.
    await attempt(append("a7", 2), lost);
    expect(sent.slice(3)).toEqual(["a4", "a4", "a6", "a7"]);

    sent.length = 0;
    const other = "44444444-4444-4444-8444-444444444444";
    await attempt(replace("r1", replacementTurnId), lost);
    await attempt(replace("r2", replacementTurnId), lost);
    // The rewrite did arrive and its result is replaced now. The turn number is still the same.
    await attempt(replace("r3", other), lost);
    await attempt(replace("r4"), lost);
    expect(sent).toEqual(["r1", "r1", "r3", "r4"]);

    sent.length = 0;
    record = null;
    await attempt(append("b1"), lost);
    // The first one did begin, and was cancelled in another window.
    await attempt(append("b2"), response({ status: "cancelled", duplicate: true } as Partial<GenerationEnqueueResponse>), response());
    expect(sent).toEqual(["b1", "b1", "b2"]);
  });

  it("preserves saved failed or completed job ids for later workflow recovery", () => {
    const saved = { ...input(), createdAt: 1_000, jobId };
    const coordinator = createGenerationSubmissionCoordinator({
      api: { enqueue: async () => response(), enqueueReplacement: async () => response() },
      clock: { now: () => 1_000 },
      store: { load: () => saved, save: () => undefined, clear: () => undefined }
    });

    expect(coordinator.load(campaignId)).toEqual(saved);
  });
});
