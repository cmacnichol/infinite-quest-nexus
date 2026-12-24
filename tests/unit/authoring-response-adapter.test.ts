import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../packages/logger/src/index.js";
import { ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import {
  callTextProvider,
  ProviderHttpError,
  ProviderTransportError,
  type ProviderResult
} from "../../packages/story-engine/src/providers.js";
import { ProviderResponseTooLargeError } from "../../packages/story-engine/src/provider-response.js";
import { classifyPresetRouteFailure, PreparedRouteTerminalError, type PresetRouteFailureReason } from "../../packages/story-engine/src/preset-route-execution.js";
import { responseFailureEvidence } from "../../packages/story-engine/src/provider-failure-diagnostics.js";
import { PreparedResponseContractError } from "../../packages/story-engine/src/provider-response-format.js";
import { extractJsonObject } from "../../packages/story-engine/src/output.js";
import { authoringFailureSchema } from "../../packages/contracts/src/authoring.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { validateGeneratedCharacter } from "../../packages/domain/src/authoring-output.js";
import {
  AuthoringResponseError,
  preparedRouteFailure,
  runAuthoringResponse
} from "../../services/runtime/src/authoring-response-adapter.js";

function providerResult(content: string, outputLimited = false): ProviderResult {
  return {
    content,
    outputLimited,
    responseId: "response-id",
    finishReason: "stop",
    modelInstanceId: "model",
    usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    reportedCost: null,
    rawMetadata: {}
  };
}

function timeoutError(): ProviderTransportError {
  return new ProviderTransportError("application-authored timeout", {
    providerType: "lmstudio",
    operation: "authoring",
    endpoint: "http://provider.test",
    model: "model",
    timeoutMs: 1_000,
    durationMs: 1_000,
    timedOut: true,
    transportCode: "timeout",
    causeCategory: "timeout",
    causeMessage: "The provider request timed out."
  });
}

it("logs correlated transport retries and failed repair validation without response content", async () => {
  const info = vi.spyOn(logger, "info").mockImplementation(() => undefined);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  const diagnosticContext = { authoringJobId: "job", stageKey: "source:chunk:0", stageGeneration: 2 };
  let calls = 0;
  try {
    await expect(runAuthoringResponse({
      stage: "source", diagnosticContext,
      request: async () => {
        if (++calls === 1) throw timeoutError();
        return providerResult("PRIVATE GENERATED TEXT");
      },
      parse: () => { throw new z.ZodError([{ code: "custom", path: ["facts", 9, "citations", 0], message: "PRIVATE VALIDATION MESSAGE", params: { authoringReason: "source_quote" } }]); },
      delay: async () => undefined
    })).rejects.toMatchObject({ authoringFailure: { code: "invalid_authoring_output" } });
    const events = [...info.mock.calls, ...warn.mock.calls].map(([event]) => event);
    expect(events).toContainEqual(expect.objectContaining({ ...diagnosticContext, event: "authoring_transport_retry", requestAttempt: 1 }));
    expect(events).toContainEqual(expect.objectContaining({ ...diagnosticContext, event: "authoring_validation_completed", requestAttempt: 3, repair: true, valid: false }));
    expect(events).toContainEqual(expect.objectContaining({ event: "authoring_repair_started", requestAttempt: 2 }));
    expect(JSON.stringify(events)).toContain("facts.9.citations.0");
    expect(JSON.stringify(events)).not.toContain("PRIVATE");
    expect(calls).toBe(3);
  } finally { info.mockRestore(); warn.mockRestore(); }
});

function creativeCharacter(overrides: Record<string, unknown> = {}) {
  return {
    id: "test-character",
    name: "Iris",
    characterText: "",
    profile: characterProfileSchema.parse({
      story: {
        role: "Cartographer",
        background: "Raised among shifting roads.",
        motivations: "Keep travelers safe."
      }
    }),
    ...overrides
  };
}

function parseCreativeCharacter(content: string) {
  return validateGeneratedCharacter(extractJsonObject(content), "creative");
}

describe("why a native text route ended", () => {
  const http = (status: number, extra: object = {}) => Object.assign(new ProviderHttpError(status, null, "PRIVATE"), extra);
  const transport = (timedOut: boolean) => timedOut ? timeoutError() : new ProviderTransportError("PRIVATE", { ...timeoutError().transport, timedOut: false });
  /** The error as the executor builds it: the provider's own error is inside the one of the response contract. */
  function ended(cause: Error, reason: PresetRouteFailureReason = classifyPresetRouteFailure(cause).reason, code = "prepared_route_terminal") {
    const details = { body: "PRIVATE", payloadHash: "hash" };
    return new PreparedRouteTerminalError(code, reason, "PRIVATE", "attempt", { cause: new PreparedResponseContractError(cause, details) });
  }
  const rejected = { code: "authoring_provider_rejected", retryable: false, issues: [] }, unavailable = { code: "authoring_provider_unavailable", retryable: true, issues: [] },
    timeout = { code: "authoring_provider_timeout", retryable: true, issues: [] };

  it.each([
    ["a refused request", http(400), rejected], ["a refused key", http(401), rejected], ["an unknown model", http(404), rejected],
    ["an account without credit", http(429, { code: "provider_account_limit", routeFailureReason: "authentication", retryable: false }), rejected],
    ["a busy provider that says it is no use to wait", http(429, { routeFailureReason: "provider_unavailable", retryable: false }), rejected],
    ["a refusal by the model", Object.assign(new Error("PRIVATE"), { routeFailureReason: "refusal", diagnosticCode: "provider_refusal" }), rejected],
    ["an address that the server may not use", new ProviderDestinationNotAllowedError("dns"), rejected],
    ["a rate limit", http(429), unavailable], ["a server fault", http(500), unavailable], ["an unavailable provider", http(503), unavailable],
    ["an overloaded provider with a status of its own", http(529, { routeFailureReason: "provider_unavailable" }), unavailable],
    ["a lost connection", transport(false), unavailable],
    ["a request that ran out of time", transport(true), timeout], ["a gateway that ran out of time", http(504), timeout],
    ["a request that is too large", http(413), { code: "authoring_context_exceeded", retryable: false, issues: [] }],
    ["an answer over the size limit of the server", new ProviderResponseTooLargeError(1), { code: "authoring_output_limit", retryable: false, issues: [] }],
    ["an answer that cannot be read", new SyntaxError("PRIVATE"), { code: "invalid_authoring_output", retryable: true, issues: [{ path: "", code: "custom", message: "Generated content failed validation." }] }]
  ])("finds the reason for %s", (_name, cause, expected) => {
    expect(preparedRouteFailure(ended(cause))).toEqual(expected);
  });

  it("reads what the route knows when that says more than the provider's error", () => {
    expect(preparedRouteFailure(ended(http(503), "deadline"))).toEqual(unavailable);
    expect(preparedRouteFailure(ended(new Error("PRIVATE"), "deadline"))).toEqual(timeout);
    expect(preparedRouteFailure(ended(new Error("PRIVATE"), "cancelled"))).toMatchObject({ code: "authoring_cancelled", retryable: false });
    expect(preparedRouteFailure(new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "PRIVATE"))).toEqual(unavailable);
    const providerFailure = responseFailureEvidence(new Response(null, { status: 400 }), { error: { code: "context_length_exceeded" } }, "parsed");
    expect(preparedRouteFailure(new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "PRIVATE", "attempt", { cause: http(400) }, { providerFailure }))).toMatchObject({ code: "authoring_context_exceeded", retryable: false });
  });

  it("names another model as the reason, in words of the application", () => {
    expect(preparedRouteFailure(ended(new Error("PRIVATE"), "invalid_identity"))).toEqual({ code: "invalid_authoring_output", retryable: true,
      issues: [{ path: "", code: "model_mismatch", message: "The answer came from another model or provider than the provider profile asks for." }] });
  });

  it("stores nothing for a lost claim, and does not blame the provider for a stopped worker or a changed profile", () => {
    const before = (code: string, reason: PresetRouteFailureReason) => preparedRouteFailure(new PreparedRouteTerminalError(code, reason, "PRIVATE"));
    expect(before("prepared_route_lease_lost", "cancelled")).toBeNull();
    expect(preparedRouteFailure(ended(http(400), "cancelled", "prepared_route_lease_lost"))).toBeNull();
    expect(before("prepared_route_unknown_outcome", "ambiguous_transport")).toMatchObject({ code: "authoring_retry_exhausted", retryable: true });
    expect(before("prepared_route_preflight_failed", "unknown")).toEqual(unavailable);
  });

  it("has a reason that a job can store for every end of a route", () => {
    const reasons: PresetRouteFailureReason[] = ["rate_limit", "provider_unavailable", "model_unavailable", "authentication", "schema_invalid", "refusal", "cancelled", "deadline", "ambiguous_transport", "invalid_identity", "unknown"];
    for (const reason of reasons) for (const cause of [http(400), http(503), transport(true), new Error("PRIVATE")]) {
      const failure = authoringFailureSchema.parse({ ...preparedRouteFailure(ended(cause, reason)), stage: "world" });
      expect(JSON.stringify(failure)).not.toContain("PRIVATE");
    }
  });
});

describe("runAuthoringResponse", () => {
  it("renders fixed application failures without raw details", () => {
    const error = new AuthoringResponseError({
      code: "authoring_conflict",
      stage: "world",
      retryable: false,
      issues: []
    });

    expect(error.message).toBe("The authoring proposal changed. Refresh and try again.");
  });

  it("renders a fixed source failure without provider diagnostics", () => {
    const error = new AuthoringResponseError({
      code: "source_evidence_invalid", stage: "source", retryable: false, issues: []
    });

    expect(error.message).toBe("Source extraction evidence was invalid.");
  });

  it("repairs malformed JSON with one complete replacement", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("{"))
      .mockResolvedValueOnce(providerResult('{"value":1}'));

    const result = await runAuthoringResponse({
      stage: "character",
      request,
      parse: (text) => JSON.parse(text),
      delay: async () => undefined
    });

    expect(result).toEqual({ value: 1 });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1]?.[0]).toMatchObject({
      repair: true,
      issues: [{ path: "generatedCharacter", code: "invalid_json" }]
    });
  });

  it("does not make a repair request after the current-claim guard refuses it", async () => {
    const request = vi.fn().mockResolvedValue(providerResult("{"));
    const currentClaim = vi.fn()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);

    await expect(runAuthoringResponse({
      stage: "world", request, parse: JSON.parse, delay: async () => undefined, currentClaim
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled", retryable: false } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(currentClaim).toHaveBeenCalledTimes(2);
  });

  it("fences transport before the initial request and acceptance after a valid response", async () => {
    const blocked = vi.fn().mockResolvedValue(providerResult('{"value":1}'));
    await expect(runAuthoringResponse({
      stage: "world", request: blocked, parse: JSON.parse, delay: async () => undefined, currentClaim: async () => false
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled", retryable: false } });
    expect(blocked).not.toHaveBeenCalled();

    const acceptedThenCancelled = vi.fn().mockResolvedValue(providerResult('{"value":1}'));
    const guard = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(runAuthoringResponse({
      stage: "world", request: acceptedThenCancelled, parse: JSON.parse, delay: async () => undefined, currentClaim: guard
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled", retryable: false } });
    expect(acceptedThenCancelled).toHaveBeenCalledTimes(1);
  });

  it("returns a usable answer when its repair fails, but not after the claim is gone", async () => {
    const run = (currentClaim: () => Promise<boolean>) => {
      let usable: { value: number } | undefined;
      const request = vi.fn().mockResolvedValueOnce(providerResult('{"value":1}')).mockRejectedValue(new Error("PRIVATE"));
      return runAuthoringResponse({
        stage: "character", request, delay: async () => undefined, currentClaim, usable: () => usable,
        parse: (text) => { usable = JSON.parse(text) as { value: number }; throw new z.ZodError([{ code: "custom", path: ["profile"], message: "Empty." }]); }
      });
    };
    await expect(run(async () => true)).resolves.toEqual({ value: 1 });
    const claim = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValue(false);
    await expect(run(claim)).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled" } });
  });

  it("uses the organizer candidate path for a malformed organizer response", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("{"))
      .mockResolvedValueOnce(providerResult('{"value":1}'));

    await runAuthoringResponse({ stage: "organizer", request, parse: JSON.parse, delay: async () => undefined });

    expect(request.mock.calls[1]?.[0].issues).toMatchObject([{ path: "profile", code: "invalid_json" }]);
  });

  it("stops cancellation during transport backoff before spending a retry call", async () => {
    let active = true;
    let calls = 0;
    await expect(runAuthoringResponse({
      stage: "character",
      request: async () => { calls += 1; throw timeoutError(); },
      parse: JSON.parse,
      currentClaim: async () => active,
      delay: async () => { active = false; }
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled", retryable: false } });
    expect(calls).toBe(1);
  });

  it("repairs a recognized schema failure with its safe issue", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult('{"value":"wrong"}'))
      .mockResolvedValueOnce(providerResult('{"value":1}'));
    const parse = (text: string) => z.object({ value: z.number() }).parse(JSON.parse(text));

    await expect(runAuthoringResponse({ stage: "world", request, parse, delay: async () => undefined }))
      .resolves.toEqual({ value: 1 });
    expect(request.mock.calls[1]?.[0].issues).toEqual([{
      path: "generatedWorld",
      code: "invalid_type",
      message: "Generated content has an invalid type."
    }]);
  });

  it("repairs a missing creative minimum through the actual parser and validator", async () => {
    const incomplete = creativeCharacter({
      profile: characterProfileSchema.parse({
        story: { role: "Cartographer", background: "Raised among shifting roads." }
      })
    });
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult(JSON.stringify(incomplete)))
      .mockResolvedValueOnce(providerResult(JSON.stringify(creativeCharacter())));

    await expect(runAuthoringResponse({
      stage: "character", request, parse: parseCreativeCharacter, delay: async () => undefined
    })).resolves.toMatchObject({ name: "Iris" });
    expect(request.mock.calls[1]?.[0].issues).toContainEqual({
      path: "profile.story.motivations",
      code: "custom",
      message: "Generated character needs a motivation, goal, or narrative hook."
    });
  });

  it.each(["I should reason about this before responding.", ""])
  ("repairs reasoning-only or empty output through the actual JSON extractor", async (content) => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult(content))
      .mockResolvedValueOnce(providerResult(JSON.stringify(creativeCharacter())));

    await expect(runAuthoringResponse({
      stage: "character", request, parse: parseCreativeCharacter, delay: async () => undefined
    })).resolves.toMatchObject({ name: "Iris" });
    expect(request.mock.calls[1]?.[0].issues).toContainEqual({
      path: "generatedCharacter",
      code: "invalid_json",
      message: "Generated authoring JSON is malformed."
    });
  });

  it("accepts a limited response only after parsing and semantic completion", async () => {
    await expect(runAuthoringResponse({
      stage: "character",
      request: async () => providerResult('{"value":1}', true),
      parse: (text) => z.object({ value: z.number() }).parse(JSON.parse(text)),
      delay: async () => undefined
    })).resolves.toEqual({ value: 1 });
  });

  it("repairs an incomplete limited response then returns a safe output-limit failure", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult('{"value":', true))
      .mockResolvedValueOnce(providerResult("", true));

    await expect(runAuthoringResponse({
      stage: "world", request, parse: (text) => JSON.parse(text), delay: async () => undefined
    })).rejects.toMatchObject({
      authoringFailure: { code: "authoring_output_limit", stage: "world", retryable: true }
    });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("keeps limited-output repair diagnostics within the contract issue cap", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("{}", true))
      .mockResolvedValueOnce(providerResult('{"value":1}'));
    let parses = 0;
    const parse = () => {
      parses += 1;
      if (parses === 2) return { value: 1 };
      throw new z.ZodError(Array.from({ length: 20 }, () => ({
        code: "custom",
        path: ["profile", "story", "role"],
        message: "untrusted"
      })));
    };

    await runAuthoringResponse({ stage: "character", request, parse, delay: async () => undefined });

    const issues = request.mock.calls[1]?.[0].issues;
    expect(issues).toHaveLength(20);
    expect(issues).toContainEqual(expect.objectContaining({ message: "Generated output was truncated before completion." }));
  });

  it("maps oversized provider responses to a nonretryable safe output-limit failure", async () => {
    const request = vi.fn().mockRejectedValue(new ProviderResponseTooLargeError(1));

    await expect(runAuthoringResponse({
      stage: "world", request, parse: JSON.parse, delay: async () => undefined
    })).rejects.toMatchObject({
      statusCode: 502,
      authoringFailure: { code: "authoring_output_limit", retryable: false }
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("projects an invalid repaired response without provider content or causes", async () => {
    const secret = "private-provider-output";
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("{}"))
      .mockResolvedValueOnce(providerResult(secret));

    let error: unknown;
    try {
      await runAuthoringResponse({
        stage: "organizer",
        request,
        parse: (text) => z.object({ complete: z.literal(true) }).parse(JSON.parse(text)),
        delay: async () => undefined
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(AuthoringResponseError);
    expect(error).toMatchObject({
      authoringFailure: { code: "invalid_authoring_output", stage: "organizer", retryable: true }
    });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect(error).not.toHaveProperty("cause");
  });

  it("does not retry authentication or network-policy failures", async () => {
    const authRequest = vi.fn().mockRejectedValue(new ProviderHttpError(401, null, "provider authentication failed"));
    await expect(runAuthoringResponse({
      stage: "character", request: authRequest, parse: JSON.parse, delay: async () => undefined
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_rejected", retryable: false } });
    expect(authRequest).toHaveBeenCalledTimes(1);

    const blockedRequest = vi.fn().mockRejectedValue(new ProviderDestinationNotAllowedError("dns"));
    await expect(runAuthoringResponse({
      stage: "character", request: blockedRequest, parse: JSON.parse, delay: async () => undefined
    })).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_rejected", retryable: false } });
    expect(blockedRequest).toHaveBeenCalledTimes(1);
  });

  it("propagates programming errors without misclassifying them as model output", async () => {
    const bug = new TypeError("application bug");
    const request = vi.fn().mockRejectedValue(bug);

    await expect(runAuthoringResponse({
      stage: "character", request, parse: JSON.parse, delay: async () => undefined
    })).rejects.toBe(bug);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each(["M203", "M204"])("uses the normal authoring retry policy for Manifest %s", async marker => {
    const limited = marker === "M203";
    const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: '{"value":1}' } }] }));
    fetch.mockResolvedValueOnce(Response.json({ error: {
      code: limited ? "rate_limit_error" : "PLAN_LIMIT_REQUESTS", message: "[🦚 Manifest " + marker + "] PRIVATE"
    } }, { status: limited ? 429 : 402, headers: { "retry-after": "2", "X-Manifest-Provider": "manifest" } }));
    const request = () => callTextProvider({
      providerType: "manifest", model: "auto", baseUrl: "https://provider.example/v1",
      contextWindowTokens: 16_000, maxOutputTokens: 4_096, temperature: 0
    }, { input: "i", systemPrompt: "s" }, { fetch, validateSdkEndpoint: async () => undefined, close: async () => undefined });
    const delay = vi.fn();
    const result = runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay });
    if (limited) {
      await expect(result).resolves.toEqual({ value: 1 });
      expect(delay).toHaveBeenCalledExactlyOnceWith(2000);
      expect(fetch).toHaveBeenCalledTimes(2);
    } else {
      await expect(result).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_rejected", retryable: false } });
      expect(delay).not.toHaveBeenCalled();
      expect(fetch).toHaveBeenCalledOnce();
    }
  });

  it("retries a rate limit once using its typed retry-after delay", async () => {
    const request = vi.fn()
      .mockRejectedValueOnce(new ProviderHttpError(429, 2_500, "rate limited"))
      .mockResolvedValueOnce(providerResult('{"value":1}'));
    const delay = vi.fn(async () => undefined);

    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay }))
      .resolves.toEqual({ value: 1 });
    expect(delay).toHaveBeenCalledWith(2_500);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([429, 500])("honors a seven-second retry floor for HTTP %s", async status => {
    const request = vi.fn()
      .mockRejectedValueOnce(new ProviderHttpError(status, 7_000, "rate limited"))
      .mockResolvedValueOnce(providerResult('{"value":1}'));
    const delay = vi.fn(async () => undefined);

    await runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay });

    expect(delay).toHaveBeenCalledWith(7_000);
  });

  it.each(["provider_account_limit", "provider_invalid_prompt", "provider_refusal"])("never retries a permanent %s even at HTTP 429", async code => {
    const request = vi.fn().mockRejectedValue(Object.assign(new ProviderHttpError(429, 7000, "private"), { code, retryable: false }));
    const delay = vi.fn();
    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay }))
      .rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_rejected", retryable: false } });
    expect(request).toHaveBeenCalledOnce();
    expect(delay).not.toHaveBeenCalled();
  });

  it.each([
    ["content_filter", "authoring_provider_rejected", 1],
    [502, "authoring_provider_unavailable", 2]
  ] as const)("distinguishes Chat SSE %s from other failures before authoring retries", async (code, expected, calls) => {
    const fetch = vi.fn(async () => new Response("data: " + JSON.stringify({ error: { code } }) + "\n\ndata: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } }));
    const request = () => callTextProvider({
      providerType: "openai_compatible", model: "test", baseUrl: "https://provider.example/v1",
      contextWindowTokens: 16_000, maxOutputTokens: 4_096, temperature: 0
    }, { input: "i", systemPrompt: "s", onChunk: vi.fn() }, {
      fetch, validateSdkEndpoint: async () => undefined, close: async () => undefined
    });
    const delay = vi.fn();
    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay }))
      .rejects.toMatchObject({ authoringFailure: { code: expected } });
    expect(fetch).toHaveBeenCalledTimes(calls);
    expect(delay).toHaveBeenCalledTimes(calls - 1);
  });

  it("neither retries nor repairs a refusal from the Chat Completions adapter", async () => {
    const refusal = Object.assign(new Error("The provider refused the request."), { routeFailureReason: "refusal", diagnosticCode: "provider_refusal" });
    const request = vi.fn().mockRejectedValue(refusal);
    const delay = vi.fn(async () => undefined);

    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay })).rejects.toBe(refusal);
    expect(request).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("stops after two timeouts", async () => {
    const request = vi.fn().mockRejectedValue(timeoutError());

    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay: async () => undefined }))
      .rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_timeout", retryable: true } });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["ambiguous timeout", () => timeoutError(), "authoring_provider_timeout"],
    ["exhausted route", () => new ProviderTransportError("route exhausted", {
      providerType: "openrouter", operation: "authoring", endpoint: "https://provider.test", model: "model",
      timeoutMs: 1_000, durationMs: 10, timedOut: false, transportCode: "route_exhausted",
      causeCategory: "network", causeMessage: "No route remained."
    }), "authoring_provider_unavailable"]
  ] as const)("treats prepared-executor %s failures as terminal", async (_label, error, code) => {
    const request = vi.fn().mockImplementation(async () => { throw error(); });
    const delay = vi.fn(async () => undefined);

    await expect(runAuthoringResponse({
      stage: "world", request, parse: JSON.parse, delay,
      transportRetryOwner: "prepared_executor"
    })).rejects.toMatchObject({ authoringFailure: { code, retryable: false } });
    expect(request).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it.each([
    ["schema terminal", "prepared_route_terminal", "schema_invalid"],
    ["refusal terminal", "prepared_route_terminal", "refusal"],
    ["candidate exhaustion", "prepared_route_exhausted", "provider_unavailable"],
    ["ambiguous dispatch", "prepared_route_unknown_outcome", "ambiguous_transport"],
    ["post-output terminal", "prepared_route_terminal", "unknown"]
  ] as const)("does not re-enter outer transport retry for a prepared %s", async (_label, code, reason) => {
    const terminal = new PreparedRouteTerminalError(code, reason as PresetRouteFailureReason, "prepared route stopped", "attempt-1");
    const request = vi.fn().mockRejectedValue(terminal);
    const delay = vi.fn(async () => undefined);

    await expect(runAuthoringResponse({
      stage: "source", request, parse: JSON.parse, delay,
      transportRetryOwner: "prepared_executor"
    })).rejects.toBe(terminal);
    expect(request).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("keeps malformed output plus repair transport failures inside four calls", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("{"))
      .mockRejectedValueOnce(timeoutError())
      .mockRejectedValueOnce(timeoutError());

    await expect(runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay: async () => undefined }))
      .rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_timeout" } });
    expect(request.mock.calls.length).toBeLessThanOrEqual(4);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("bounds rejected output by Unicode code points and labels diagnostic truncation", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(providerResult("😀".repeat(16_001)))
      .mockResolvedValueOnce(providerResult('{"value":1}'));

    await runAuthoringResponse({ stage: "world", request, parse: JSON.parse, delay: async () => undefined });

    const rejected = request.mock.calls[1]?.[0].rejectedResponse as string;
    expect(Array.from(rejected).length).toBeLessThanOrEqual(16_000);
    expect(rejected).toContain("[diagnostic truncated]");
  });
});
