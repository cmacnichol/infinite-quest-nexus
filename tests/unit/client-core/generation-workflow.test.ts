import { describe, expect, it } from "vitest";
import type { CampaignSyncStatus, GenerationActionResponse, GenerationEnqueueResponse, GenerationResult, GenerationReviewDecisionRequest, GenerationReviewDetail, GenerationStreamSnapshot } from "../../../packages/contracts/src/index.js";
import { createGenerationWorkflow, GenerationWorkflowProtocolError, NexusApiError } from "../../../packages/client-core/src/index.js";
import { generationDiagnosticPresentation } from "../../../packages/client-core/src/generation/projection.js";
import type { AbortSignalLike, PendingSubmissionStore } from "../../../packages/client-core/src/ports.js";
import type {
  GenerationApiPort,
  GenerationSnapshotSource,
  GenerationSourceEvent,
  GenerationSubmissionInput,
  StoredGenerationSubmission
} from "../../../packages/client-core/src/generation/types.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const jobId = "22222222-2222-4222-8222-222222222222";
const otherJobId = "33333333-3333-4333-8333-333333333333";
const replacementTurnId = "44444444-4444-4444-8444-444444444444";

function snapshot(overrides: Partial<GenerationStreamSnapshot> = {}): GenerationStreamSnapshot {
  return {
    id: jobId,
    campaignId,
    expectedTurnNumber: 1,
    status: "queued",
    action: "Open the gate",
    operationKind: "append",
    replacementTurnId: null,
    attempts: 1,
    partialNarration: null,
    errorCode: null,
    errorMessage: null,
    resultTurnId: null,
    ...overrides
  } as GenerationStreamSnapshot;
}

function submission() {
  return {
    operationKind: "append" as const,
    expectedTurnNumber: 1,
    request: {
      action: "Open the gate",
      requestedInputMode: "action" as const,
      resolvedInputMode: "action" as const,
      inputModeSource: "explicit" as const,
      idempotencyKey: "submission-key",
      context: { budgetTokens: 32000, compression: "auto" as const, recentTurns: 8 }
    }
  };
}

function enqueueResponse(id = jobId, status: GenerationEnqueueResponse["status"] = "queued"): GenerationEnqueueResponse {
  return { id, status, duplicate: false, operationKind: "append", replacementTurnId: null };
}

function actionResponse(status: GenerationActionResponse["status"], id = jobId): GenerationActionResponse {
  return { id, status, operationKind: "append", replacementTurnId: null };
}

function completedResult(): GenerationResult {
  return { id: jobId, status: "completed" } as GenerationResult;
}

type V1ReviewDetail = Extract<GenerationReviewDetail, { version: 1 }>;

function reviewDetail(overrides: Partial<V1ReviewDetail> = {}): V1ReviewDetail {
  return {
    version: 1,
    reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    revision: 1,
    state: "pending",
    stage: "continuity",
    candidateScope: "final",
    reasons: ["narrative_conflict"],
    canKeep: true,
    canRetry: true,
    narration: "The gate opens.",
    choices: ["Enter the gate"],
    findings: [{ code: "narrative_conflict", message: "Possible chronology contradiction." }],
    retryDescription: "Retry the continuity review.",
    retryFailure: null,
    omittedFindingCount: 0,
    ...overrides
  } as V1ReviewDetail;
}

function reviewSummary(overrides: Partial<V1ReviewDetail> = {}) {
  const detail = reviewDetail(overrides);
  return {
    version: detail.version,
    reviewId: detail.reviewId,
    revision: detail.revision,
    state: detail.state,
    stage: detail.stage,
    candidateScope: detail.candidateScope,
    reasons: detail.reasons,
    canKeep: detail.canKeep,
    canRetry: detail.canRetry
  };
}

function sync(pendingId: string | null = null): CampaignSyncStatus {
  return { pendingGeneration: pendingId ? { id: pendingId, operationKind: "append", replacementTurnId: null } : null } as CampaignSyncStatus;
}

function legacyRecovery(): CampaignSyncStatus {
  return {
    pendingGeneration: null,
    generationRecovery: {
      ...snapshot({ status: "recoverable" }),
      errorCode: "generation_failed",
      errorMessage: "Generation could not be completed."
    }
  } as unknown as CampaignSyncStatus;
}

function store(initial: StoredGenerationSubmission | null = null): PendingSubmissionStore & { value: StoredGenerationSubmission | null } {
  return {
    value: initial,
    load() { return this.value; },
    save(_campaignId, value) { this.value = value; },
    clear() { this.value = null; }
  };
}

function signal(initiallyAborted = false): AbortSignalLike & { abort(): void } {
  let aborted = initiallyAborted;
  const listeners = new Set<() => void>();
  return {
    get aborted() { return aborted; },
    addEventListener(_type, listener) { listeners.add(listener); },
    removeEventListener(_type, listener) { listeners.delete(listener); },
    abort() {
      aborted = true;
      for (const listener of listeners) listener();
    }
  };
}

function sourceFromSessions(sessions: GenerationSourceEvent[][]): GenerationSnapshotSource & { calls: number } {
  return {
    calls: 0,
    async *watch() {
      const session = sessions[this.calls++] ?? [];
      for (const event of session) yield event;
    }
  };
}

function api(overrides: Partial<GenerationApiPort> = {}): GenerationApiPort & { retries: number } {
  return {
    retries: 0,
    enqueue: async () => enqueueResponse(),
    enqueueReplacement: async () => enqueueResponse(),
    syncStatus: async () => sync(),
    result: async () => completedResult(),
    getReview: async () => reviewDetail(),
    decideReview: async () => actionResponse("queued"),
    retry: async () => actionResponse("queued"),
    cancel: async () => actionResponse("cancelled"),
    discard: async () => actionResponse("discarded"),
    ...overrides
  };
}

async function collect<T>(iterable: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of iterable) values.push(value);
  return values;
}

describe("generation workflow", () => {
  it("presents tracker identity recovery as a non-retryable discard and authority repair", () => {
    expect(generationDiagnosticPresentation({
      code: "tracker_update_identity_invalid",
      operation: "story_generation",
      action: "repair_authority"
    })).toMatchObject({
      retryable: false,
      message: "Discard this attempt, correct the campaign state or character profile, then generate a new turn. Your draft can be reused."
    });
  });
  it("keeps watching duplicate pending reviews until an explicit retry completes", async () => {
    const client = api({ retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const pending = snapshot({ status: "recoverable", review: reviewSummary() });
    const source: GenerationSnapshotSource = {
      async *watch() {
        yield { kind: "snapshot", snapshot: pending };
        yield { kind: "snapshot", snapshot: pending };
        await run.decideReview({ reviewId: reviewDetail().reviewId, revision: 1, decision: "retry" });
        yield { kind: "snapshot", snapshot: snapshot({ status: "queued", review: reviewSummary({ state: "decided", revision: 2 }) }) };
        yield { kind: "snapshot", snapshot: snapshot({ status: "completed", attempts: 2 }) };
      }
    };
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());
    const events = await collect(run.watch(signal()));
    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "completed" });
    expect(events.filter((event) => event.type === "status" && event.snapshot.status === "recoverable")).toHaveLength(1);
    expect(client.retries).toBe(0);
  });
  it("fetches only the selected review detail without starting or retrying generation", async () => {
    let reviewReads = 0;
    const client = api({
      getReview: async (id) => {
        reviewReads += 1;
        expect(id).toBe(jobId);
        return reviewDetail();
      },
      retry: async () => {
        throw new Error("review detail must not retry generation");
      }
    });
    const workflow = createGenerationWorkflow({ api: client, source: sourceFromSessions([]), clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    await expect(run.getReview()).resolves.toEqual(reviewDetail());
    expect(reviewReads).toBe(1);
  });

  it("does not dispatch generic retry for an unsupported recoverable review", async () => {
    const client = api({ syncStatus: async () => legacyRecovery(), retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const source = sourceFromSessions([[
      { kind: "snapshot", snapshot: snapshot({ status: "recoverable", review: { version: 3 } as never }) }
    ]]);
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());
    const aborted = signal();
    const iterator = run.watch(aborted)[Symbol.asyncIterator]();
    await iterator.next();
    const terminal = iterator.next();
    await Promise.resolve();
    await Promise.resolve();
    aborted.abort();
    await terminal;

    expect(client.retries).toBe(0);
  });

  it("does not dispatch generic retry while a supported review awaits an explicit decision", async () => {
    const client = api({ syncStatus: async () => legacyRecovery(), retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const source = sourceFromSessions([[
      // A reconnect can lose the review field on the stream frame. The
      // persisted recovery summary is still authoritative for this run.
      { kind: "snapshot", snapshot: snapshot({ status: "recoverable" }) }
    ]]);
    const workflow = createGenerationWorkflow({
      api: api({
        retry: async () => { client.retries += 1; return actionResponse("queued"); },
        syncStatus: async () => ({
          pendingGeneration: null,
          generationRecovery: {
            ...snapshot({ status: "recoverable", review: reviewSummary() }),
            errorCode: "generation_failed",
            errorMessage: "Generation could not be completed."
          }
        } as unknown as CampaignSyncStatus)
      }),
      source,
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.resume(campaignId);
    expect(run).not.toBeNull();
    const aborted = signal();
    const iterator = run!.watch(aborted)[Symbol.asyncIterator]();
    await iterator.next();
    const terminal = iterator.next();
    await Promise.resolve();
    await Promise.resolve();
    aborted.abort();
    await terminal;

    expect(client.retries).toBe(0);
  });

  it("refreshes missing review authority before recovering a first-attempt stream observation", async () => {
    let statusReads = 0;
    const client = api({
      syncStatus: async () => {
        statusReads += 1;
        return {
          pendingGeneration: null,
          generationRecovery: {
            ...snapshot({ status: "recoverable", review: reviewSummary() }),
            errorCode: "generation_failed",
            errorMessage: "Generation could not be completed."
          }
        } as unknown as CampaignSyncStatus;
      },
      retry: async () => {
        client.retries += 1;
        throw new Error("ordinary retry must wait for review authority");
      }
    });
    const workflow = createGenerationWorkflow({
      api: client,
      source: sourceFromSessions([[
        { kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }
      ]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, submission());

    const aborted = signal();
    const iterator = run.watch(aborted)[Symbol.asyncIterator]();
    const first = await iterator.next();
    const terminal = iterator.next();
    aborted.abort();
    await terminal;
    expect(statusReads).toBe(1);
    expect(first).toMatchObject({ value: { type: "status", snapshot: { review: reviewSummary() } } });
    expect(client.retries).toBe(0);
    await expect(run.decideReview({ reviewId: reviewDetail().reviewId, revision: reviewDetail().revision, decision: "retry" }))
      .resolves.toEqual(actionResponse("queued"));
  });

  it.each([
    ["the status read fails", async () => { throw new Error("status unavailable"); }],
    ["the status read belongs to another job", async () => sync(otherJobId)]
  ])("does not dispatch ordinary retry when %s", async (_label, syncStatus) => {
    const client = api({
      syncStatus,
      retry: async () => {
        client.retries += 1;
        return actionResponse("queued");
      }
    });
    const workflow = createGenerationWorkflow({
      api: client,
      source: sourceFromSessions([[
        { kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }
      ]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "unrecoverable" });
    expect(client.retries).toBe(0);
  });

  it("refreshes review authority after an ordinary retry races with a pending review", async () => {
    let statusReads = 0;
    const client = api({
      syncStatus: async () => {
        statusReads += 1;
        return statusReads === 1 ? legacyRecovery() : {
          pendingGeneration: null,
          generationRecovery: {
            ...snapshot({ status: "recoverable", review: reviewSummary() }),
            errorCode: "generation_failed",
            errorMessage: "Generation could not be completed."
          }
        } as unknown as CampaignSyncStatus;
      },
      retry: async () => {
        client.retries += 1;
        throw Object.assign(new Error("review required"), { statusCode: 409, details: { code: "generation_review_required" } });
      }
    });
    const workflow = createGenerationWorkflow({
      api: client,
      source: sourceFromSessions([[
        { kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }
      ]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(statusReads).toBe(2);
    expect(client.retries).toBe(1);
    expect(events).toContainEqual(expect.objectContaining({ type: "status", snapshot: expect.objectContaining({ review: reviewSummary() }) }));
    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "unrecoverable" });
  });

  it("emits the authoritative review snapshot when manual retry receives a review conflict before streaming", async () => {
    const decisions: GenerationReviewDecisionRequest[] = [];
    const client = api({
      syncStatus: async () => ({
        pendingGeneration: null,
        generationRecovery: {
          ...snapshot({ status: "recoverable", review: reviewSummary() }),
          errorCode: "generation_failed",
          errorMessage: "Generation could not be completed."
        }
      } as unknown as CampaignSyncStatus),
      retry: async () => {
        client.retries += 1;
        throw Object.assign(new Error("review required"), { statusCode: 409, details: { code: "generation_review_required" } });
      },
      decideReview: async (_id, request) => {
        decisions.push(request);
        return actionResponse("queued");
      }
    });
    const workflow = createGenerationWorkflow({
      api: client,
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.retryGeneration(signal()));

    expect(client.retries).toBe(1);
    expect(decisions).toEqual([]);
    expect(events).toContainEqual(expect.objectContaining({
      type: "status",
      snapshot: expect.objectContaining({
        id: jobId,
        campaignId,
        status: "recoverable",
        review: reviewSummary()
      })
    }));
    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "unrecoverable" });
  });

  it("retains a live pending review across a reconnect frame that omits its summary", async () => {
    const client = api({ syncStatus: async () => legacyRecovery(), retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const source = sourceFromSessions([[
      { kind: "snapshot", snapshot: snapshot({ status: "recoverable", review: reviewSummary() }) },
      { kind: "degraded", reason: "stream_lost", consecutiveFailures: 1 },
      { kind: "snapshot", snapshot: snapshot({ status: "recoverable" }) }
    ]]);
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(events).toContainEqual(expect.objectContaining({ type: "degraded", reason: "stream_lost" }));
    expect(client.retries).toBe(0);
  });

  it("submits an ambiguous review decision again with the identical request and resumes only through watch", async () => {
    const request: GenerationReviewDecisionRequest = {
      reviewId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      revision: 1,
      decision: "keep"
    };
    const decisions: GenerationReviewDecisionRequest[] = [];
    let first = true;
    const client = api({
      decideReview: async (_id, submitted) => {
        decisions.push(submitted);
        if (first) {
          first = false;
          throw new Error("network response lost");
        }
        return actionResponse("queued");
      },
      retry: async () => {
        throw new Error("review decisions must not use generic retry");
      }
    });
    const source = sourceFromSessions([[
      { kind: "snapshot", snapshot: snapshot({ status: "recoverable", review: reviewSummary() }) },
      { kind: "snapshot", snapshot: snapshot({ status: "queued", review: reviewSummary({ state: "decided", revision: 2 }) }) },
      { kind: "snapshot", snapshot: snapshot({ status: "failed", review: reviewSummary({ state: "decided", revision: 2 }) }) }
    ]]);
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    await expect(run.decideReview(request)).rejects.toThrow("network response lost");
    await expect(run.decideReview(request)).resolves.toEqual(actionResponse("queued"));
    expect(decisions).toEqual([request, request]);
    const events = await collect(run.watch(signal()));
    expect(events.filter((event) => event.type === "status").slice(0, 2)).toMatchObject([
      { snapshot: { status: "recoverable" } },
      { snapshot: { status: "queued" } }
    ]);
  });

  it("exposes replacement provenance before watching and preserves it through completion", async () => {
    const replacementSnapshot = snapshot({
      operationKind: "replace_latest",
      replacementTurnId,
      status: "replacement_queued"
    });
    const workflow = createGenerationWorkflow({
      api: api({
        enqueueReplacement: async () => ({
          id: jobId,
          status: "replacement_queued",
          duplicate: false,
          operationKind: "replace_latest",
          replacementTurnId
        } as GenerationEnqueueResponse)
      }),
      source: sourceFromSessions([[
        { kind: "snapshot", snapshot: replacementSnapshot },
        { kind: "snapshot", snapshot: { ...replacementSnapshot, status: "completed", resultTurnId: otherJobId } }
      ]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });

    const run = await workflow.submit(campaignId, {
      operationKind: "replace_latest",
      request: { ...submission().request, expectedCurrentTurnNumber: 1 }
    });

    expect(run).toMatchObject({ operationKind: "replace_latest", replacementTurnId });
    const events = await collect(run.watch(signal()));
    expect(events.filter((event) => event.type === "status")).toMatchObject([
      { snapshot: { operationKind: "replace_latest", replacementTurnId } },
      { snapshot: { operationKind: "replace_latest", replacementTurnId } }
    ]);
  });

  it("exports a submit handle without starting browser work and resumes an ambiguous server-pending job", async () => {
    const pending = store();
    const source = sourceFromSessions([]);
    const client = api({ syncStatus: async () => sync(otherJobId) });
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: pending });

    const run = await workflow.submit(campaignId, submission());
    expect(run.jobId).toBe(jobId);
    expect(source.calls).toBe(0);

    const resumed = await workflow.resume(campaignId);
    expect(resumed?.jobId).toBe(otherJobId);
    expect(pending.value).toBeNull();
  });

  it("prefers authoritative recovery over a saved submission without replaying its key", async () => {
    const pending = store({ ...submission(), createdAt: 1_000 });
    const replayedKeys: string[] = [];
    const client = api({
      enqueue: async (_campaignId, request) => {
        replayedKeys.push(request.idempotencyKey);
        return enqueueResponse(otherJobId);
      },
      syncStatus: async () => ({
        pendingGeneration: null,
        generationRecovery: {
          id: otherJobId,
          status: "recoverable",
          operationKind: "append",
          replacementTurnId: null,
          expectedTurnNumber: 1,
          attempts: 1,
          errorCode: "generation_failed",
          errorMessage: "Generation could not be completed.",
          resultTurnId: null
        }
      } as CampaignSyncStatus)
    });
    const workflow = createGenerationWorkflow({ api: client, source: sourceFromSessions([]), clock: { now: () => 1_000 }, pendingSubmissions: pending });

    const resumed = await workflow.resume(campaignId);

    expect(resumed?.jobId).toBe(otherJobId);
    expect(replayedKeys).toEqual([]);
    expect(pending.value).toBeNull();
  });

  it("resumes an authoritative completed recovery outside the returned turn window", async () => {
    const pending = store();
    const resultIds: string[] = [];
    const client = api({
      syncStatus: async () => ({
        pendingGeneration: null,
        turns: { turns: [], nextCursor: null },
        generationRecovery: {
          id: otherJobId,
          status: "completed",
          operationKind: "append",
          replacementTurnId: null,
          expectedTurnNumber: 51,
          attempts: 1,
          errorCode: null,
          errorMessage: null,
          resultTurnId: "44444444-4444-4444-8444-444444444444"
        }
      } as unknown as CampaignSyncStatus),
      result: async (id) => {
        resultIds.push(id);
        return { ...completedResult(), id: otherJobId };
      }
    });
    const workflow = createGenerationWorkflow({ api: client, source: sourceFromSessions([]), clock: { now: () => 1_000 }, pendingSubmissions: pending });

    const resumed = await workflow.resume(campaignId);

    expect(resumed?.jobId).toBe(otherJobId);
    await resumed?.fetchResult();
    expect(resultIds).toEqual([otherJobId]);
  });

  it("resumes a stored replacement job with its persisted validated target", async () => {
    const pending = store({
      operationKind: "replace_latest",
      expectedTurnNumber: 1,
      createdAt: 1_000,
      jobId,
      replacementTurnId,
      request: { ...submission().request, expectedCurrentTurnNumber: 1 }
    } as StoredGenerationSubmission);
    const workflow = createGenerationWorkflow({
      api: api({ syncStatus: async () => sync() }),
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: pending
    });

    await expect(workflow.resume(campaignId)).resolves.toMatchObject({
      jobId,
      operationKind: "replace_latest",
      replacementTurnId
    });
  });

  it("rejects a stream snapshot whose operation pair conflicts with the run", async () => {
    const workflow = createGenerationWorkflow({
      api: api({
        enqueueReplacement: async () => ({
          id: jobId,
          status: "replacement_queued",
          duplicate: false,
          operationKind: "replace_latest",
          replacementTurnId
        } as GenerationEnqueueResponse)
      }),
      source: sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot({ status: "replacement_queued" }) }]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, {
      operationKind: "replace_latest",
      request: { ...submission().request, expectedCurrentTurnNumber: 1 }
    });

    await expect(collect(run.watch(signal()))).rejects.toMatchObject({ kind: "invalid_snapshot" });
  });

  it("rejects a terminal action response whose operation pair conflicts with the run", async () => {
    const workflow = createGenerationWorkflow({
      api: api({
        enqueueReplacement: async () => ({
          id: jobId,
          status: "replacement_queued",
          duplicate: false,
          operationKind: "replace_latest",
          replacementTurnId
        } as GenerationEnqueueResponse),
        cancel: async () => actionResponse("cancelled")
      }),
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, {
      operationKind: "replace_latest",
      request: { ...submission().request, expectedCurrentTurnNumber: 1 }
    });

    await expect(run.cancelGeneration()).rejects.toMatchObject({ kind: "action_response_mismatch" });
  });

  it("clears a stale stored replacement job when sync contains its result and suppresses completed recovery", async () => {
    const pending = store({
      operationKind: "replace_latest",
      expectedTurnNumber: 1,
      createdAt: 1_000,
      jobId,
      replacementTurnId,
      request: { ...submission().request, expectedCurrentTurnNumber: 1 }
    });
    const workflow = createGenerationWorkflow({
      api: api({
        syncStatus: async () => ({
          pendingGeneration: null,
          turns: { turns: [{ id: otherJobId, turnNumber: 1 }], nextCursor: null },
          generationRecovery: null
        } as unknown as CampaignSyncStatus)
      }),
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: pending
    });

    await expect(workflow.resume(campaignId)).resolves.toBeNull();
    expect(pending.value).toBeNull();
  });

  it("auto-retries once through a fresh source session and then settles with the fetched result", async () => {
    const source = sourceFromSessions([
      [{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }],
      [
        { kind: "snapshot", snapshot: snapshot({ status: "queued", attempts: 1 }) },
        { kind: "snapshot", snapshot: snapshot({ status: "assessing", attempts: 2 }) },
        { kind: "snapshot", snapshot: snapshot({ status: "completed", attempts: 2 }) }
      ]
    ]);
    const client = api({ syncStatus: async () => legacyRecovery(), retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(client.retries).toBe(1);
    expect(source.calls).toBe(2);
    expect(events.at(-1)).toEqual({ type: "settled", outcome: "completed", result: completedResult() });
  });

  it("does not retry a consumed Story Direction choice-repair fence more than once", async () => {
    const source = sourceFromSessions([
      [{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }],
      [{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 2 }) }]
    ]);
    const client = api({ syncStatus: async () => legacyRecovery(), retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(client.retries).toBe(1);
    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "unrecoverable" });
  });

  it("does not auto-retry a recovered job after a prior attempt has already advanced", async () => {
    const pending = store({ ...submission(), createdAt: 1_000, jobId });
    const client = api({ syncStatus: async () => sync() });
    const source = sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 2 }) }]]);
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: pending });
    const run = await workflow.resume(campaignId);

    const events = await collect(run!.watch(signal()));

    expect(client.retries).toBe(0);
    expect(events.at(-1)).toMatchObject({ type: "settled", outcome: "unrecoverable" });
    expect(pending.value?.jobId).toBe(jobId);
  });

  it("detaches on consumer abort and routes explicit cancellation and discard only to their matching remote actions", async () => {
    const client = api();
    const workflow = createGenerationWorkflow({ api: client, source: sourceFromSessions([]), clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    await expect(collect(run.watch(signal(true)))).resolves.toEqual([{ type: "detached", jobId }]);
    await expect(run.cancelGeneration()).resolves.toEqual(actionResponse("cancelled"));
    await expect(run.discardGeneration()).resolves.toEqual(actionResponse("discarded"));
  });

  it("closes a stalled source iterator and detaches immediately when the consumer aborts", async () => {
    let close: (() => void) | undefined;
    let closed = false;
    const source: GenerationSnapshotSource = {
      watch() {
        let calls = 0;
        const iterator: AsyncIterableIterator<GenerationSourceEvent> = {
          async next() {
            calls += 1;
            if (calls === 1) return { done: false, value: { kind: "snapshot" as const, snapshot: snapshot() } };
            return new Promise<IteratorResult<GenerationSourceEvent>>((resolve) => { close = () => resolve({ done: true, value: undefined }); });
          },
          async return() {
            closed = true;
            close?.();
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() { return iterator; }
        };
        return iterator;
      }
    };
    const workflow = createGenerationWorkflow({ api: api({ syncStatus: async () => legacyRecovery() }), source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());
    const consumerSignal = signal();
    const iterator = run.watch(consumerSignal)[Symbol.asyncIterator]();
    await iterator.next();
    const detached = iterator.next();

    consumerSignal.abort();
    expect(await Promise.race([
      detached,
      new Promise<"timed_out">((resolve) => setTimeout(() => resolve("timed_out"), 20))
    ])).toEqual({ done: false, value: { type: "detached", jobId } });
    expect(closed).toBe(true);
  });

  it("reports a completed-result fetch failure without relabeling the durable job and recovers it after reload", async () => {
    const pending = store();
    let shouldFail = true;
    const client = api({
      result: async () => {
        if (shouldFail) throw new Error("temporary result outage");
        return completedResult();
      },
      syncStatus: async () => sync()
    });
    const workflow = createGenerationWorkflow({
      api: client,
      source: sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot({ status: "completed" }) }]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: pending
    });
    const run = await workflow.submit(campaignId, submission());

    await expect(collect(run.watch(signal()))).resolves.toMatchObject([{ type: "status" }, { type: "result_unavailable", jobId }]);
    expect(pending.value?.jobId).toBe(jobId);
    shouldFail = false;
    const resumed = await workflow.resume(campaignId);
    await expect(resumed!.fetchResult()).resolves.toEqual({ type: "settled", outcome: "completed", result: completedResult() });
    expect(pending.value).toBeNull();
  });

  it("forwards degraded transport health and strips full-snapshot timestamps before status events", async () => {
    const fullSnapshot = { ...snapshot({ status: "failed" }), updatedAt: "2026-01-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" };
    const workflow = createGenerationWorkflow({
      api: api(),
      source: sourceFromSessions([[{ kind: "degraded", reason: "stream_lost", consecutiveFailures: 2 }, { kind: "snapshot", snapshot: fullSnapshot as GenerationStreamSnapshot }]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const run = await workflow.submit(campaignId, submission());

    const events = await collect(run.watch(signal()));

    expect(events[0]).toEqual({ type: "degraded", reason: "stream_lost", consecutiveFailures: 2 });
    expect(events[1]).toMatchObject({ type: "status", snapshot: { status: "failed" } });
    expect("updatedAt" in (events[1] as { snapshot: object }).snapshot).toBe(false);
  });

  it.each([
    ["failed", "failed"],
    ["recoverable", "unrecoverable"],
    ["cancelled", "cancelled"],
    ["discarded", "discarded"],
    ["completed", "completed"]
  ] as const)("settles a repeated %s snapshot when monitoring the same run again", async (status, outcome) => {
    const terminal = snapshot({
      status,
      attempts: status === "recoverable" ? 2 : 1,
      partialNarration: "The gate opened.",
      errorMessage: "Generation could not be completed."
    });
    const source = sourceFromSessions([
      [{ kind: "snapshot", snapshot: terminal }],
      [{ kind: "snapshot", snapshot: terminal }]
    ]);
    const client = api({ retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    expect((await collect(run.watch(signal()))).at(-1)).toMatchObject({ type: "settled", outcome });
    const resumed = await collect(run.watch(signal()));

    expect(resumed.at(-1)).toMatchObject({ type: "settled", outcome });
    if (status !== "completed") {
      expect(resumed.at(-1)).toMatchObject({ error: new Error("Generation could not be completed.") });
    }
    expect(resumed.filter((event) => event.type === "narration")).toHaveLength(0);
    expect(client.retries).toBe(0);
  });

  it("fails protocol-safe on malformed snapshots or a non-terminal source completion", async () => {
    const malformed = createGenerationWorkflow({
      api: api(),
      source: sourceFromSessions([[{ kind: "snapshot", snapshot: { ...snapshot(), status: "not-a-status" } as unknown as GenerationStreamSnapshot }]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const malformedRun = await malformed.submit(campaignId, submission());
    await expect(collect(malformedRun.watch(signal()))).rejects.toMatchObject({ kind: "invalid_snapshot" } satisfies Partial<GenerationWorkflowProtocolError>);

    const early = createGenerationWorkflow({ api: api(), source: sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot() }]]), clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const earlyRun = await early.submit(campaignId, submission());
    await expect(collect(earlyRun.watch(signal()))).rejects.toMatchObject({ kind: "source_ended_before_terminal" } satisfies Partial<GenerationWorkflowProtocolError>);
  });

  it("rejects a second concurrent watcher for the same durable job", async () => {
    let release: (() => void) | undefined;
    const source: GenerationSnapshotSource = {
      async *watch() {
        await new Promise<void>((resolve) => { release = resolve; });
        yield { kind: "snapshot", snapshot: snapshot({ status: "cancelled" }) };
      }
    };
    const workflow = createGenerationWorkflow({ api: api({ syncStatus: async () => legacyRecovery() }), source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());
    const first = run.watch(signal())[Symbol.asyncIterator]();
    const firstNext = first.next();

    await expect(run.watch(signal())[Symbol.asyncIterator]().next()).rejects.toMatchObject({ kind: "watch_already_active" } satisfies Partial<GenerationWorkflowProtocolError>);
    release!();
    await firstNext;
  });

  it("closes each source session before retry restart and terminal settlement", async () => {
    const closeCounts = [0, 0];
    const sessions: GenerationSourceEvent[][] = [
      [{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }],
      [{ kind: "snapshot", snapshot: snapshot({ status: "completed", attempts: 2 }) }]
    ];
    let sessionIndex = 0;
    const source: GenerationSnapshotSource = {
      watch() {
        const currentIndex = sessionIndex++;
        const events = sessions[currentIndex]!;
        let index = 0;
        const iterator: AsyncIterableIterator<GenerationSourceEvent> = {
          async next() {
            const event = events[index++];
            if (event) return { done: false, value: event };
            return new Promise<IteratorResult<GenerationSourceEvent>>(() => undefined);
          },
          async return() {
            closeCounts[currentIndex] = (closeCounts[currentIndex] ?? 0) + 1;
            return { done: true, value: undefined };
          },
          [Symbol.asyncIterator]() { return iterator; }
        };
        return iterator;
      }
    };
    const workflow = createGenerationWorkflow({ api: api({ syncStatus: async () => legacyRecovery() }), source, clock: { now: () => 1_000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());

    await collect(run.watch(signal()));

    expect(closeCounts).toEqual([1, 1]);
  });

  it("emits unrecoverable for a manual retry transport failure but preserves retry protocol mismatches", async () => {
    const manual = createGenerationWorkflow({
      api: api({ retry: async () => { throw new Error("retry transport failed"); } }),
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const manualRun = await manual.submit(campaignId, submission());
    await expect(collect(manualRun.retryGeneration(signal()))).resolves.toMatchObject([
      { type: "settled", outcome: "unrecoverable" }
    ]);

    const mismatch = createGenerationWorkflow({
      api: api({ syncStatus: async () => legacyRecovery(), retry: async () => actionResponse("queued", otherJobId) }),
      source: sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot({ status: "recoverable", attempts: 1 }) }]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: store()
    });
    const mismatchRun = await mismatch.submit(campaignId, submission());
    await expect(collect(mismatchRun.watch(signal()))).rejects.toMatchObject({ kind: "action_response_mismatch" } satisfies Partial<GenerationWorkflowProtocolError>);
  });

  it("buffers active watcher cancel and discard terminal frames until their commands validate", async () => {
    for (const [operation, terminalStatus] of [["cancel", "cancelled"], ["discard", "discarded"]] as const) {
      let resolveCommand: ((response: GenerationActionResponse) => void) | undefined;
      const commandResponse = new Promise<GenerationActionResponse>((resolve) => { resolveCommand = resolve; });
      const pending = store();
      const client = api({
        cancel: async () => operation === "cancel" ? commandResponse : actionResponse("cancelled"),
        discard: async () => operation === "discard" ? commandResponse : actionResponse("discarded")
      });
      const workflow = createGenerationWorkflow({
        api: client,
        source: sourceFromSessions([[
          { kind: "snapshot", snapshot: snapshot({ status: "failed" }) },
          { kind: "snapshot", snapshot: snapshot({ status: terminalStatus }) }
        ]]),
        clock: { now: () => 1_000 },
        pendingSubmissions: pending
      });
      const run = await workflow.submit(campaignId, submission());
      const iterator = run.watch(signal())[Symbol.asyncIterator]();
      await iterator.next();
      const command = operation === "cancel" ? run.cancelGeneration() : run.discardGeneration();
      const terminal = iterator.next();
      let terminalResolved = false;
      void terminal.then(() => { terminalResolved = true; });

      await Promise.resolve();
      await Promise.resolve();
      expect(terminalResolved).toBe(false);

      resolveCommand!(actionResponse(terminalStatus));
      await expect(command).resolves.toEqual(actionResponse(terminalStatus));
      await expect(terminal).resolves.toMatchObject({ value: { type: "status", snapshot: { status: terminalStatus } } });
      await expect(iterator.next()).resolves.toMatchObject({ value: { type: "settled", outcome: terminalStatus } });
      expect(pending.value).toBeNull();
    }
  });

  it("settles the authoritative failed terminal once when a pending cancel command outlives the source", async () => {
    let resolveCancel: ((response: GenerationActionResponse) => void) | undefined;
    const cancelResponse = new Promise<GenerationActionResponse>((resolve) => { resolveCancel = resolve; });
    const pending = store();
    const workflow = createGenerationWorkflow({
      api: api({ cancel: async () => cancelResponse }),
      source: sourceFromSessions([[
        { kind: "snapshot", snapshot: snapshot({ status: "failed" }) }
      ]]),
      clock: { now: () => 1_000 },
      pendingSubmissions: pending
    });
    const run = await workflow.submit(campaignId, submission());
    const iterator = run.watch(signal())[Symbol.asyncIterator]();

    await iterator.next();
    const command = run.cancelGeneration();

    await expect(iterator.next()).resolves.toMatchObject({ value: { type: "settled", outcome: "failed" } });
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
    expect(pending.value?.jobId).toBe(jobId);

    resolveCancel!(actionResponse("cancelled"));
    await expect(command).resolves.toEqual(actionResponse("cancelled"));
    expect(pending.value?.jobId).toBe(jobId);
  });

  describe("a turn that was sent without a clear answer", () => {
    /** A server that knows its turns by their keys, and what happens to the next request on its way there or back. */
    function server() {
      const pending = store();
      const jobs = new Map<string, { id: string; action: string; status: string }>();
      const state = { trouble: null as "refused" | "request_lost" | "answer_lost" | "broken" | null, offline: false, activeTurnNumber: 0, sent: [] as string[] };
      const view = () => {
        const job = [...jobs.values()].at(-1);
        const shared = { id: job?.id, status: job?.status, expectedTurnNumber: 1, operationKind: "append", replacementTurnId: null };
        const active = job && ["queued", "generating"].includes(job.status), stopped = job && ["failed", "recoverable"].includes(job.status);
        return { campaign: { activeTurnNumber: state.activeTurnNumber }, activeTurnNumber: state.activeTurnNumber, pendingGeneration: active ? { ...shared, action: job.action } : null,
          generationRecovery: stopped ? shared : null, turns: { turns: [] } } as unknown as CampaignSyncStatus;
      };
      const client = api({
        async enqueue(_campaignId, request) {
          state.sent.push(request.action);
          const { trouble } = state;
          state.trouble = null;
          if (trouble === "refused") throw new NexusApiError("Refused.", { statusCode: 409 });
          if (trouble === "broken") throw new NexusApiError("Internal error.", { statusCode: 500 });
          if (trouble === "request_lost") throw new TypeError("fetch failed");
          const known = jobs.get(request.idempotencyKey);
          if (known && known.action !== request.action) throw new NexusApiError("Another request.", { statusCode: 409, details: { code: "idempotency_mismatch" } });
          const job = known ?? { id: jobs.size === 0 ? jobId : otherJobId, action: request.action, status: "queued" };
          jobs.set(request.idempotencyKey, job);
          if (trouble === "answer_lost") throw new TypeError("fetch failed");
          return { ...enqueueResponse(job.id), status: job.status, duplicate: known !== undefined } as never;
        },
        syncStatus: async () => { if (state.offline) throw new TypeError("fetch failed"); return view(); }
      });
      let keys = 0;
      const open = () => createGenerationWorkflow({ api: client, source: sourceFromSessions([]), clock: { now: () => 1_000 }, pendingSubmissions: pending });
      const send = (action = "Open the gate", workflow = open()) =>
        workflow.submit(campaignId, { ...submission(), request: { ...submission().request, action, idempotencyKey: `press-${keys += 1}` } } as Extract<GenerationSubmissionInput, { operationKind: "append" }>);
      return { pending, jobs, state, open, send };
    }

    it("keeps nothing after a refusal, also not over a reload", async () => {
      const { pending, jobs, state, open, send } = server();
      state.trouble = "refused";
      await expect(send()).rejects.toMatchObject({ statusCode: 409 });
      expect(pending.value).toBeNull();
      await expect(open().resume(campaignId)).resolves.toBeNull();
      expect([state.sent.length, jobs.size]).toEqual([1, 0]);
    });

    it.each(["request_lost", "broken"] as const)("never sends a turn by itself that did not arrive (%s), also after a reload", async (trouble) => {
      const { pending, jobs, state, open, send } = server();
      state.trouble = trouble;
      await expect(send()).rejects.toThrow();
      await expect(open().resume(campaignId)).resolves.toBeNull();
      await expect(open().resume(campaignId)).resolves.toBeNull();
      expect([state.sent.length, jobs.size]).toEqual([1, 0]);
      // The player sends it, or something else, once more.
      await expect(send("Climb the wall")).resolves.toMatchObject({ jobId });
      expect(jobs.size).toBe(1);
      expect(pending.value).toMatchObject({ jobId, request: { action: "Climb the wall" } });
    });

    it.each(["queued", "failed"])("follows a turn at once whose answer was lost and which is %s", async (status) => {
      const { jobs, state, open, send } = server();
      state.trouble = "answer_lost";
      const sending = send();
      [...jobs.values()].forEach((job) => { job.status = status; });
      await expect(sending).resolves.toMatchObject({ jobId, operationKind: "append" });
      await expect(open().resume(campaignId)).resolves.toMatchObject({ jobId });
      expect([state.sent.length, jobs.size]).toEqual([1, 1]);
    });

    it("finds a turn after a reload whose answer was lost while the server could not be asked", async () => {
      const { pending, jobs, state, open, send } = server();
      Object.assign(state, { trouble: "answer_lost", offline: true });
      await expect(send()).rejects.toThrow("fetch failed");
      state.offline = false;
      await expect(open().resume(campaignId)).resolves.toMatchObject({ jobId });
      expect(pending.value).toBeNull();
      expect([state.sent.length, jobs.size]).toEqual([1, 1]);
    });

    it("does not begin a second turn when the first one did arrive and is sent again", async () => {
      const { pending, jobs, state, open, send } = server();
      Object.assign(state, { trouble: "answer_lost", offline: true });
      await expect(send()).rejects.toThrow("fetch failed");
      // The turn is accepted in the meantime, which this page does not know.
      [...jobs.values()].forEach((job) => { job.status = "completed"; });
      state.activeTurnNumber = 1;
      await expect(send()).resolves.toMatchObject({ jobId });
      expect([state.sent.length, jobs.size]).toEqual([2, 1]);

      // Other text for the same place is refused, because the first text already has that place.
      pending.save(campaignId, { ...submission(), createdAt: 1_000, request: { ...submission().request, idempotencyKey: "press-1" } } as StoredGenerationSubmission);
      await expect(send("Climb the wall")).rejects.toMatchObject({ details: { code: "idempotency_mismatch" } });
      expect(jobs.size).toBe(1);

      // Once the page is opened again, the story has gone on and the next text is the next turn.
      state.offline = false;
      pending.save(campaignId, { ...submission(), createdAt: 1_000 } as StoredGenerationSubmission);
      await expect(open().resume(campaignId)).resolves.toBeNull();
      expect(pending.value).toBeNull();
    });
  });

  it("rejects a mismatched terminal command response without clearing durable recovery", async () => {
    const pending = store();
    const workflow = createGenerationWorkflow({
      api: api({ cancel: async () => actionResponse("cancelled", otherJobId) }),
      source: sourceFromSessions([]),
      clock: { now: () => 1_000 },
      pendingSubmissions: pending
    });
    const run = await workflow.submit(campaignId, submission());

    await expect(run.cancelGeneration()).rejects.toMatchObject({ kind: "action_response_mismatch" } satisfies Partial<GenerationWorkflowProtocolError>);
    expect(pending.value?.jobId).toBe(jobId);
  });
});

describe("provider failure workflow propagation", () => {
  it("retains nested evidence on a live failure without initiating advisory retries", async () => {
    const providerFailure = { version: 1 as const, source: "http_error" as const, httpStatus: 429, upstreamStatus: null,
      reason: "rate_limit" as const, limitSource: "upstream_provider" as const, retryAfterMs: 15000, retryAt: "2026-10-03T15:00:15.000Z" };
    const failureDiagnostic = { code: "provider_rate_limited" as const,
      message: "The provider rate limit was reached. Wait before retrying.", providerFailure };
    const client = api({ retry: async () => { client.retries += 1; return actionResponse("queued"); } });
    const source = sourceFromSessions([[{ kind: "snapshot", snapshot: snapshot({ status: "failed", failureDiagnostic }) }]]);
    const workflow = createGenerationWorkflow({ api: client, source, clock: { now: () => Date.parse(providerFailure.retryAt) + 60000 }, pendingSubmissions: store() });
    const run = await workflow.submit(campaignId, submission());
    const events = await collect(run.watch(signal()));
    expect(events).toContainEqual(expect.objectContaining({ type: "status", snapshot: expect.objectContaining({ failureDiagnostic }) }));
    expect(client.retries).toBe(0);
    expect(source.calls).toBe(1);
  });
});
