import { describe, expect, it, vi } from "vitest";
import { createSharedTextProviderCapacity } from "../../services/runtime/src/text-provider-capacity.js";
import { PreparedResponseContractError } from "../../packages/story-engine/src/provider-response-format.js";

import {
  PreparedRouteTerminalError,
  executePresetRoutes,
  classifyPresetRouteFailure,
  parseRetryAfterMilliseconds,
  shouldAdvancePresetRoute,
  type PhysicalAttemptRepository
} from "../../packages/story-engine/src/preset-route-execution.js";

const storyReservation = {
  kind: "story" as const,
  ownerUserId: "00000000-0000-4000-8000-000000000001",
  generationJobId: "00000000-0000-4000-8000-000000000002",
  invocationId: "story-invocation",
  workerId: "worker-a"
};

function attempts(): PhysicalAttemptRepository {
  const rows = new Map<number, any>();
  return {
    async summarize() {
      return { attemptCount: rows.size, completedCount: [...rows.values()].filter((row) => row.status === "completed").length,
        observedUsage: { inputTokens: null, outputTokens: null, totalTokens: null },
        usageCoverage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCosts: [] };
    },
    async reserve(input) {
      const prior = rows.get(input.candidateOrdinal);
      if (prior) return prior;
      const row = { id: `attempt-${input.candidateOrdinal}`, status: "reserved", ...input };
      rows.set(input.candidateOrdinal, row);
      return row;
    },
    async markDispatched(_reservation, attemptId) {
      const ordinal = Number(attemptId.split("-")[1]);
      const row = { ...rows.get(ordinal), status: "dispatched" };
      rows.set(ordinal, row);
      return row;
    },
    async recordResponseStart(_reservation, attemptId, evidence) {
      const ordinal = Number(attemptId.split("-")[1]);
      const row = { ...rows.get(ordinal), ...evidence };
      rows.set(ordinal, row);
      return row;
    },
    async recordOutput(_reservation, attemptId) {
      const ordinal = Number(attemptId.split("-")[1]);
      const row = { ...rows.get(ordinal), emittedOutput: true };
      rows.set(ordinal, row);
      return row;
    },
    async complete(_reservation, attemptId, completion) {
      const ordinal = Number(attemptId.split("-")[1]);
      const row = { ...rows.get(ordinal), status: "completed", ...completion };
      rows.set(ordinal, row);
      return row;
    }
  };
}

const candidates = [
  { modelId: "model-a", providerPolicy: { order: ["a", "b"], allow_fallbacks: false }, contextWindowTokens: 8_000, maxOutputTokens: 1_000 },
  { modelId: "model-b", providerPolicy: { only: ["b"], data_collection: "deny" as const }, contextWindowTokens: 8_000, maxOutputTokens: 1_000 }
];
const planProvenance = {
  planHash: "a".repeat(64),
  preset: { slug: "story-preset", versionId: "preset-v1", configHash: "b".repeat(64) }
} as const;

const rejectedEvidence = {
  version: 1 as const, source: "http_error" as const, observedAt: "2026-10-03T12:00:00.000Z",
  httpStatus: 429, upstreamStatus: null, reason: "rate_limit" as const, limitSource: "unknown" as const,
  upstreamCode: null, providerName: null, retryAfterMs: 0, retryAt: "2026-10-03T12:00:00.000Z",
  rateLimit: null, successfulResponseStarted: false, emittedOutput: false, metadataStatus: "absent" as const
};

describe("preset route execution", () => {
  it.each(["provider_returned_identity", "provider_attempt_finalization"] as const)("observes a returned result before %s fails", async (phase) => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const writeError = Object.assign(new Error("private database detail"), { code: "40001" });
    if (phase === "provider_attempt_finalization") complete.mockRejectedValueOnce(writeError);
    const observeResult = vi.fn();
    const observeFinalizationFailure = vi.fn();
    const invoke = vi.fn(async () => ({ responseId: "upstream-result",
      returnedModel: phase === "provider_returned_identity" ? "unexpected-model" : "model-a", content: "A lighthouse is visible." }));

    await expect(executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, observeResult, observeFinalizationFailure, totalDeadlineMs: 1000
    })).rejects.toBeInstanceOf(PreparedRouteTerminalError);
    expect(observeResult).toHaveBeenCalledExactlyOnceWith({
      physicalAttemptId: "attempt-0", providerResponseId: "upstream-result"
    });
    expect(observeResult.mock.invocationCallOrder[0]).toBeLessThan(complete.mock.invocationCallOrder[0]!);
    expect(observeFinalizationFailure).toHaveBeenCalledExactlyOnceWith({
      phase, physicalAttemptId: "attempt-0", providerResponseId: "upstream-result"
    }, phase === "provider_attempt_finalization" ? writeError : expect.objectContaining({ code: "prepared_route_identity_mismatch" }));
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("completes the attempt when the result observer throws", async () => {
    const repository = attempts();
    const observeResult = vi.fn(() => { throw new Error("diagnostic sink failed"); });
    await expect(executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }),
      invoke: async () => ({ responseId: "upstream-result", returnedModel: "model-a" }),
      observeResult, totalDeadlineMs: 1000
    })).resolves.toMatchObject({ attemptId: "attempt-0" });
    expect(observeResult).toHaveBeenCalledOnce();
  });

  it("retains precise schema classification when upstream evidence has unknown reason", () => {
    const providerFailure = { ...rejectedEvidence, httpStatus: 400, reason: "unknown", retryAfterMs: null, retryAt: null };
    expect(classifyPresetRouteFailure({ diagnosticCode: "provider_schema_invalid", providerFailure })).toMatchObject({
      reason: "schema_invalid", providerFailure: { reason: "unknown", httpStatus: 400 }, responseStarted: false
    });
  });
  it.each(["rejected-id", null])("advances a definitive rejected HTTP 429 with response ID %s", async (responseId) => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const invoke = vi.fn().mockRejectedValueOnce(Object.assign(new Error("PRIVATE"), {
      statusCode: 429, responseId, providerFailure: rejectedEvidence
    })).mockResolvedValueOnce({ responseId: "success", returnedModel: "model-b" });
    await expect(executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, totalDeadlineMs: 1000
    })).resolves.toMatchObject({ candidateOrdinal: 1 });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ outcome: "failed", failureDiagnostic: rejectedEvidence, providerResponseId: responseId });
  });

  it.each([
    { statusCode: 429, responseId: "legacy-id" },
    { statusCode: 429 },
    { code: "provider_transport_error" },
    { providerFailure: { ...rejectedEvidence, source: "transport_error" } },
    { providerFailure: { ...rejectedEvidence, source: "sse_error", httpStatus: 200 } },
    { statusCode: 429, providerFailure: { ...rejectedEvidence, source: "sse_error", httpStatus: 200, successfulResponseStarted: true } }
  ])("keeps started or unknown outcomes terminal: %j", async (fields) => {
    const invoke = vi.fn().mockRejectedValue(Object.assign(new Error("PRIVATE"), fields));
    const observeResult = vi.fn();
    await expect(executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, observeResult, totalDeadlineMs: 1000
    })).rejects.toBeInstanceOf(PreparedRouteTerminalError);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(observeResult).not.toHaveBeenCalled();
    expect(classifyPresetRouteFailure(fields).responseStarted).toBe(true);
  });

  it("retains Retry-After from evidence before eligible historical candidate dispatch", async () => {
    const providerFailure = { ...rejectedEvidence, retryAfterMs: 1000, retryAt: "2026-10-03T12:00:01.000Z" };
    const invoke = vi.fn().mockRejectedValueOnce({ providerFailure }).mockResolvedValueOnce({ responseId: "success", returnedModel: "model-b" });
    const sleep = vi.fn(async () => undefined);
    await executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, sleep, totalDeadlineMs: 5000 });
    expect(sleep).toHaveBeenCalledWith(1000, expect.any(AbortSignal));
    expect(invoke.mock.calls.map(([request]) => request.candidateOrdinal)).toEqual([0, 1]);
  });

  it("keeps a single remote preset terminal with Retry-After and retains bounded evidence", async () => {
    const providerFailure = { ...rejectedEvidence, retryAfterMs: 1000, retryAt: "2026-10-03T12:00:01.000Z", secret: "PRIVATE" };
    const invoke = vi.fn().mockRejectedValue(Object.assign(new Error("PRIVATE"), { statusCode: 429, responseId: "rejected-id", providerFailure }));
    const sleep = vi.fn();
    const error = await executePresetRoutes({ candidates: [{ ...candidates[0]!, modelId: "@preset/story-preset" }],
      planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, sleep, totalDeadlineMs: 5000
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({ attemptId: "attempt-0", providerResponseId: "rejected-id", providerFailure: { retryAfterMs: 1000 } });
    expect((error as any).providerFailure).not.toHaveProperty("secret");
    expect(invoke).toHaveBeenCalledTimes(1); expect(sleep).not.toHaveBeenCalled();
  });

  it("preserves callback start/output monotonically against rejected error evidence", async () => {
    const repository = attempts(); const complete = vi.spyOn(repository, "complete");
    const invoke = vi.fn(async ({ onResponseStart, onOutput }) => {
      await onResponseStart({ providerResponseId: "started" }); await onOutput("partial");
      throw Object.assign(new Error("PRIVATE"), { statusCode: 429, providerFailure: rejectedEvidence });
    });
    const error = await executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash" }), invoke, totalDeadlineMs: 1000
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({ providerFailure: { successfulResponseStarted: true, emittedOutput: true } });
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ failureDiagnostic: { successfulResponseStarted: true, emittedOutput: true } });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("binds a typed SSE error to its own candidate and keeps the route terminal", async () => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const providerFailure = {
      ...rejectedEvidence, source: "sse_error" as const, httpStatus: 200, upstreamStatus: 400, reason: "unknown" as const,
      successfulResponseStarted: true, retryAfterMs: null, retryAt: null
    };
    const prepareCandidate = () => ({ body: "{}", payloadHash: "hash" });
    const invoke = vi.fn()
      .mockRejectedValueOnce({ providerFailure: rejectedEvidence })
      .mockRejectedValueOnce(new PreparedResponseContractError(new Error("Provider SSE error"), prepareCandidate(), {
        responseId: "typed-error-id", providerFailure, openRouterErrorType: "invalid_request"
      }));
    await expect(executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate, invoke, totalDeadlineMs: 1_000 })).rejects.toMatchObject({
      code: "prepared_route_terminal", reason: "unknown", attemptId: "attempt-1",
      providerResponseId: "typed-error-id", openRouterErrorType: "invalid_request", providerFailure
    });
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(complete).toHaveBeenNthCalledWith(1, storyReservation, "attempt-0", expect.objectContaining({ openRouterErrorType: null }));
    expect(complete).toHaveBeenNthCalledWith(2, storyReservation, "attempt-1", expect.objectContaining({
      outcome: "failed", failureReason: "unknown", openRouterErrorType: "invalid_request", failureDiagnostic: providerFailure
    }));
  });

  it.each([false, true])("preserves capacity deadline versus caller cancellation (cancel=%s)", async (cancel) => {
    const capacity = createSharedTextProviderCapacity({ tryAcquire: async () => "lease", renew: async () => true, release: async () => {} }, 1);
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const controller = new AbortController();
    const invoke = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
      if (cancel) controller.abort();
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      signal.throwIfAborted();
      return { content: "unreachable", responseId: null };
    });
    await expect(capacity.withPermit({ timeoutMs: 30, signal: controller.signal }, signal => executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: repository, signal,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }), invoke, totalDeadlineMs: 1000
    }))).rejects.toMatchObject({ reason: cancel ? "cancelled" : "deadline" });
    expect(complete.mock.calls[0]?.[2].failureReason).toBe(cancel ? "cancelled" : "deadline");
    expect(invoke).toHaveBeenCalledTimes(1);
  });
  it.each([
    { only: ["deepinfra"], ignore: [], accepted: true },
    { only: ["other"], ignore: [], accepted: false },
    { only: ["deepinfra"], ignore: ["deepinfra"], accepted: false }
  ])("compares provider identity case consistently: %j", async ({ only, ignore, accepted }) => {
    const execution = executePresetRoutes({
      candidates: [{ ...candidates[0]!, providerPolicy: { only, ignore } }],
      planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async () => ({ content: "ok", returnedModel: "model-a", returnedProviderRoute: "DeepInfra" }),
      totalDeadlineMs: 1000
    });
    if (accepted) await expect(execution).resolves.toBeDefined();
    else await expect(execution).rejects.toMatchObject({ reason: "invalid_identity" });
  });
  it("uses candidates in frozen order and advances only after a safe pre-output rate limit", async () => {
    const invoke = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error("rate limited"), { providerFailure: rejectedEvidence, routeFailureReason: "rate_limit", retryAfterMs: 0 }))
      .mockResolvedValueOnce({ content: "ok", responseId: "response-b", returnedModel: "model-b", returnedProviderRoute: "b", usage: null, reportedCost: null });

    const result = await executePresetRoutes({
      candidates,
      planProvenance,
      logicalReservation: storyReservation,
      attempts: attempts(),
      prepareCandidate: (candidate, candidateOrdinal) => ({ body: JSON.stringify({ model: candidate.modelId, ordinal: candidateOrdinal }), payloadHash: `hash-${candidateOrdinal}` }),
      invoke,
      totalDeadlineMs: 1_000,
      sleep: async () => undefined
    });

    expect(invoke.mock.calls.map(([input]) => [input.candidateOrdinal, input.candidate.modelId])).toEqual([[0, "model-a"], [1, "model-b"]]);
    expect(result.attemptId).toBe("attempt-1");
    expect((result.value as { content: string }).content).toBe("ok");
  });

  it.each([
    ["authentication", false, false],
    ["schema_invalid", false, false],
    ["refusal", false, false],
    ["cancelled", false, false],
    ["deadline", false, false],
    ["ambiguous_transport", false, false],
    ["rate_limit", true, false],
    ["rate_limit", false, true]
  ] as const)("keeps %s terminal with emittedOutput=%s responseStarted=%s", (reason, emittedOutput, responseStarted) => {
    expect(shouldAdvancePresetRoute({ reason, emittedOutput, responseStarted })).toBe(false);
  });

  it.each(["rate_limit", "provider_unavailable", "model_unavailable"] as const)("advances %s before response evidence", (reason) => {
    expect(shouldAdvancePresetRoute({ reason, emittedOutput: false, responseStarted: false })).toBe(true);
  });

  it("does not resend an already dispatched unknown attempt after reclaim", async () => {
    const repository = attempts();
    const prior = await repository.reserve({ logicalReservation: storyReservation, planProvenance, candidateOrdinal: 0, candidate: candidates[0]!, request: { body: "{}", payloadHash: "hash-0" } });
    await repository.markDispatched(storyReservation, prior!.id, "hash-0");
    const invoke = vi.fn();
    await expect(executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }), invoke, totalDeadlineMs: 1_000
    })).rejects.toMatchObject({ code: "prepared_route_unknown_outcome" });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("blocks revoked authority before dispatch and leaves the reserved attempt undispatched", async () => {
    const repository = attempts();
    const markDispatched = vi.spyOn(repository, "markDispatched");
    const invoke = vi.fn();
    await expect(executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      beforeDispatch: async () => { throw Object.assign(new Error("revoked"), { routeFailureReason: "authentication" }); },
      invoke, totalDeadlineMs: 1_000
    })).rejects.toMatchObject({ reason: "authentication" });
    expect(markDispatched).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects returned identities outside the frozen candidate and provider policy", async () => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    await expect(executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async () => ({ content: "wrong", returnedModel: "model-x", returnedProviderRoute: "x", usage: null,
        observedUsage: { inputTokens: 11 }, reportedCost: { amount: "0.002", currency: "USD" } }),
      totalDeadlineMs: 1_000
    })).rejects.toMatchObject({ reason: "invalid_identity" });
    expect(complete).toHaveBeenCalledWith(storyReservation, "attempt-0", expect.objectContaining({
      outcome: "failed", failureReason: "invalid_identity", returnedModel: "model-x", returnedProviderRoute: "x",
      usage: { inputTokens: 11 }, reportedCost: { amount: "0.002", currency: "USD" }
    }));
  });

  it.each([
    [{ inputTokens: 100, cachedInputTokens: 80 }],
    [{ inputTokens: 100, cachedInputTokens: 70, cacheWriteInputTokens: 20 }],
    [{ inputTokens: 100, cacheWriteInputTokens: 0 }]
  ])("stores the cache read and write counts with the physical attempt: %j", async (observedUsage) => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    await executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async () => ({ content: "done", observedUsage }),
      totalDeadlineMs: 1_000
    });
    expect(complete).toHaveBeenCalledWith(storyReservation, "attempt-0", expect.objectContaining({
      outcome: "succeeded", usage: observedUsage
    }));
  });

  it("retains observed refusal accounting without advancing to a fallback candidate", async () => {
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const invoke = vi.fn(async () => { throw Object.assign(new Error("refusal"), {
      routeFailureReason: "refusal", responseId: "response-refusal", observedUsage: { outputTokens: 7 },
      observedReportedCost: { amount: "0.003", currency: "USD" }
    }); });
    await expect(executePresetRoutes({ candidates, planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: (_candidate, index) => ({ body: "{}", payloadHash: `hash-${index}` }), invoke, totalDeadlineMs: 1_000
    })).rejects.toMatchObject({ reason: "refusal" });
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(complete).toHaveBeenCalledWith(storyReservation, "attempt-0", expect.objectContaining({
      outcome: "failed", failureReason: "refusal", usage: { outputTokens: 7 }, reportedCost: { amount: "0.003", currency: "USD" }
    }));
  });

  it("parses Retry-After seconds and dates against the supplied clock", () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    expect(parseRetryAfterMilliseconds("1.5", now)).toBe(1_500);
    expect(parseRetryAfterMilliseconds("Sun, 20 Sep 2026 12:00:02 GMT", now)).toBe(2_000);
    expect(parseRetryAfterMilliseconds("invalid", now)).toBeNull();
  });

  it("bounds Retry-After by the total deadline", async () => {
    const invoke = vi.fn().mockRejectedValue(Object.assign(new Error("rate limited"), { providerFailure: rejectedEvidence, routeFailureReason: "rate_limit", retryAfterMs: 2_000 }));
    await expect(executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: (_candidate, index) => ({ body: "{}", payloadHash: `hash-${index}` }), invoke,
      totalDeadlineMs: 1_000, now: () => 0, sleep: async () => undefined
    })).rejects.toMatchObject({ code: "prepared_route_deadline_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("charges reservation and authority preflight time to the total deadline", async () => {
    let currentTime = 0;
    const repository = attempts();
    const markDispatched = vi.spyOn(repository, "markDispatched");
    const invoke = vi.fn();
    await expect(executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      beforeDispatch: async () => { currentTime = 1_001; },
      invoke, totalDeadlineMs: 1_000, now: () => currentTime
    })).rejects.toMatchObject({ code: "prepared_route_deadline_exceeded", reason: "deadline" });
    expect(markDispatched).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });

  it("normalizes an in-flight total-deadline abort as a terminal deadline error", async () => {
    const error = await executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async ({ signal }) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
      totalDeadlineMs: 5
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(PreparedRouteTerminalError);
    expect(error).toMatchObject({ code: "prepared_route_deadline_exceeded", reason: "deadline", attemptId: "attempt-0" });
  });

  it("does not end a streamed invocation at the total deadline", async () => {
    let aborted = false;
    const repository = attempts();
    const complete = vi.spyOn(repository, "complete");
    const result = await executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: repository,
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async ({ signal }) => {
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { returnedModel: "model-a", returnedProviderRoute: "a" };
      },
      totalDeadlineMs: 5, streamed: true
    });
    expect(result).toMatchObject({ attemptId: "attempt-0", candidateOrdinal: 0 });
    expect(aborted).toBe(false);
    expect(complete.mock.calls[0]?.[2]).toMatchObject({ outcome: "succeeded" });
  });

  it("still stops a streamed invocation when the caller cancels", async () => {
    const controller = new AbortController();
    const pending = executePresetRoutes({
      candidates: candidates.slice(0, 1), planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: () => ({ body: "{}", payloadHash: "hash-0" }),
      invoke: async ({ signal }) => new Promise<never>((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        setTimeout(() => controller.abort(), 20);
      }),
      totalDeadlineMs: 5, streamed: true, signal: controller.signal
    });
    await expect(pending).rejects.toMatchObject({ reason: "cancelled" });
  });

  it("does not dispatch a further streamed candidate once the deadline has passed", async () => {
    const invoke = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      throw Object.assign(new Error("rate limited"), { providerFailure: rejectedEvidence, routeFailureReason: "rate_limit", retryAfterMs: 0 });
    });
    await expect(executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: (_candidate, ordinal) => ({ body: "{}", payloadHash: `hash-${ordinal}` }),
      invoke, totalDeadlineMs: 5, streamed: true
    })).rejects.toMatchObject({ code: "prepared_route_deadline_exceeded" });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it("normalizes cancellation during Retry-After as a terminal cancellation error", async () => {
    const controller = new AbortController();
    const error = await executePresetRoutes({
      candidates, planProvenance, logicalReservation: storyReservation, attempts: attempts(),
      prepareCandidate: (_candidate, index) => ({ body: "{}", payloadHash: `hash-${index}` }),
      invoke: async () => { throw Object.assign(new Error("rate limited"), { providerFailure: rejectedEvidence, routeFailureReason: "rate_limit", retryAfterMs: 10 }); },
      totalDeadlineMs: 1_000, signal: controller.signal,
      sleep: async (_milliseconds, signal) => {
        controller.abort(new Error("stop"));
        throw signal.reason;
      }
    }).catch((value: unknown) => value);
    expect(error).toBeInstanceOf(PreparedRouteTerminalError);
    expect(error).toMatchObject({ code: "prepared_route_cancelled", reason: "cancelled", attemptId: "attempt-0" });
  });
});
