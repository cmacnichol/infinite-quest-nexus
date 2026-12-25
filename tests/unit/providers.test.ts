import type { Dispatcher } from "undici";
import { afterEach, describe, expect, it, vi } from "vitest";
import { providerProfileInputSchema } from "../../packages/contracts/src/generation.js";
import { parseProviderAllowlist } from "../../packages/database/src/config.js";
import { createProviderNetworkPolicy, ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import { ProviderResponseTooLargeError } from "../../packages/story-engine/src/provider-response.js";
import {
  MAX_IMAGE_PROVIDER_RESPONSE_BYTES,
  MAX_PROVIDER_JSON_RESPONSE_BYTES,
  MAX_PROVIDER_SSE_RESPONSE_BYTES,
  MAX_SOGNI_RESPONSE_BYTES
} from "../../packages/story-engine/src/provider-response.js";
import {
  callEmbeddingProvider,
  callImageProvider,
  callTextProvider,
  cancelImageProvider,
  createProviderTransport,
  discoverEmbeddingModels,
  discoverImageModels,
  discoverModels,
  logProviderExecutionError,
  logProviderTransportError,
  pollImageProvider,
  ProviderHttpError,
  providerTransportErrorDetails,
  reportedProviderCost,
  submitImageProvider,
  type ProviderRequest,
  type ProviderTransport,
  type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";
import { logger } from "../../packages/logger/src/index.js";
import { serializeLegacyProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { setSogniSdkClientFactoryForTests } from "../../packages/story-engine/src/providers/illustration/sogni-sdk/index.js";

const profile: TextProviderProfile = {
  providerType: "lmstudio",
  baseUrl: "http://lmstudio.test/v1",
  model: "loaded-instance-id",
  contextWindowTokens: 131072,
  maxOutputTokens: 4096,
  temperature: 0.8
};

it("ignores observer failures and excludes invalid generation IDs from header diagnostics", async () => {
  const onResponseHeaders = vi.fn(() => { throw new Error("observer failed"); });
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "{}" } }] }), { headers: { "x-generation-id": "private unexpected text" } }));
  await expect(callTextProvider({ ...profile, providerType: "openrouter" }, { systemPrompt: "private", input: "private", onResponseHeaders }, createTestProviderTransport(fetcher as typeof fetch))).resolves.toMatchObject({ content: "{}" });
  expect(onResponseHeaders).toHaveBeenCalledExactlyOnceWith({ statusCode: 200 });
});

it("reports safe response headers before consuming an authoring response", async () => {
  const onResponseHeaders = vi.fn();
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "gen-test", choices: [{ message: { content: "{}" }, finish_reason: "stop" }] }), { headers: { "x-generation-id": "gen-test", "authorization": "PRIVATE" } }));
  const result = await callTextProvider({ ...profile, providerType: "openrouter" }, { systemPrompt: "private", input: "private", onResponseHeaders }, createTestProviderTransport(fetcher as typeof fetch));
  expect(result.content).toBe("{}");
  expect(onResponseHeaders).toHaveBeenCalledExactlyOnceWith({ statusCode: 200, providerResponseId: "gen-test" });
});

function createTestProviderTransport(fetcher: typeof fetch): ProviderTransport {
  const dispatcher = {
    dispatch: vi.fn(),
    close: vi.fn(async () => undefined),
    destroy: vi.fn()
  } as unknown as Dispatcher;
  return createProviderTransport({
    fetcher,
    dispatcherFactory: () => dispatcher,
    policy: {
      async approve(url) {
        return {
          url,
          origin: url.origin,
          address: "127.0.0.1",
          family: 4,
          port: url.port ? Number(url.port) : url.protocol === "https:" ? 443 : 80,
          servername: url.hostname
        };
      }
    }
  });
}

afterEach(() => vi.restoreAllMocks());

describe("Manifest gateway failures", () => {
  const target = { ...profile, baseUrl: "https://manifest.test/v1", providerType: "manifest", model: "auto" } as const;
  const request = { systemPrompt: "system", input: "input" };

  it.each(["M201", "M202", "M203"])("passes %s through the normal HTTP 429 retry path", async marker => {
    const transport = createTestProviderTransport(async () => Response.json({ error: {
      message: `[🦚 Manifest ${marker}] PRIVATE_PROMPT`, type: "rate_limit_error", code: "untrusted_PRIVATE"
    } }, { status: 429, headers: { "Retry-After": "2", "X-Manifest-Provider": "manifest" } }));
    const error = await callTextProvider(target, request, transport).catch(e => e);
    expect(error).toMatchObject({ code: "provider_rate_limited", statusCode: 429, retryAfterMs: 2000,
      providerFailure: { reason: "rate_limit", retryAfterMs: 2000, rejection: { manifestCode: marker } } });
    expect(error.retryable).not.toBe(false);
    expect(error.message).toContain(marker);
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it.each([
    [402, "[🦚 Manifest M204] PRIVATE", "PLAN_LIMIT_REQUESTS", "M204"],
    [402, "PRIVATE", "PLAN_LIMIT_REQUESTS", "PLAN_LIMIT_REQUESTS"],
    [401, "[🦚 Manifest M004] PRIVATE", "manifest_auth", "M004"]
  ] as const)("reports safe Manifest discovery failures for %s %s", async (status, message, code, marker) => {
    const transport = createTestProviderTransport(async () => Response.json({ error: { message, code } }, { status }));
    const error = await discoverModels(target, transport).catch(e => e);
    expect(error).toMatchObject({ statusCode: status, retryable: false,
      code: status === 402 ? "provider_account_limit" : "provider_authentication_failed",
      providerFailure: { rejection: { manifestCode: marker } } });
    expect(error.message).toContain(marker);
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it.each([
    ["fallback_exhausted", {}],
    ["PRIVATE_UPSTREAM", { "X-Manifest-Fallback-Exhausted": "true" }]
  ] as const)("recognizes an exhausted chain even when Manifest preserves %s", async (code, headers) => {
    const transport = createTestProviderTransport(async () => Response.json({ error: {
      type: "invalid_request_error", code, message: "PRIVATE_PROMPT"
    } }, { status: 400, headers }));
    const error = await callTextProvider(target, request, transport).catch(e => e);
    expect(error).toMatchObject({ code: "provider_route_unavailable", statusCode: 400,
      providerFailure: { reason: "provider_unavailable", rejection: { manifestCode: "fallback_exhausted" } } });
    expect(error.message).toContain("fallback_exhausted");
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it("reports the harness authentication code without forwarding the key or provider message", async () => {
    const transport = createTestProviderTransport(async () => Response.json({ error: {
      type: "authentication_error", code: "manifest_auth", message: "[🦚 Manifest M005] mnfst_PRIVATE PRIVATE_PROMPT"
    } }, { status: 401 }));
    const error = await callTextProvider(target, request, transport).catch(e => e);
    expect(error).toMatchObject({ code: "provider_authentication_failed", statusCode: 401, retryable: false,
      providerFailure: { reason: "authentication", rejection: { manifestCode: "M005" } } });
    expect(error.message).toContain("M005");
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });
});

describe("text provider adapters", () => {
  it("returns typed HTTP retry metadata and forbids hidden response-format retries for authoring", async () => {
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("previous_response_id");
      return new Response(JSON.stringify({
        error: { message: "response_format unsupported; synthetic authorization detail" }
      }), {
        status: 401,
        headers: { "retry-after": "2" }
      });
    });

    let thrown: unknown;
    try {
      await callTextProvider(openAiProfile, {
        systemPrompt: "system",
        input: "input",
        responseFormatFallback: "forbid"
      }, createTestProviderTransport(fetcher as typeof fetch));
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderHttpError);
    expect(thrown).toMatchObject({ statusCode: 401, retryAfterMs: 2_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("returns an HTTP-date Retry-After delay through the production provider path", async () => {
    const now = Date.parse("2026-09-20T12:00:00.000Z");
    vi.spyOn(Date, "now").mockReturnValue(now);
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { message: "rate limited" } }), {
      status: 429,
      headers: { "retry-after": "Sun, 20 Sep 2026 12:00:02 GMT" }
    }));

    await expect(callTextProvider(openAiProfile, {
      systemPrompt: "system",
      input: "input",
      responseFormatFallback: "forbid"
    }, createTestProviderTransport(fetcher as typeof fetch)))
      .rejects.toMatchObject({ statusCode: 429, retryAfterMs: 2_000 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("remembers explicit JSON-object refusals only for the matching Chat settings (canonical %s)", async canonicalBudgeting => {
    const sent: string[] = [];
    const transport = createTestProviderTransport(async (_url, init) => {
      sent.push(String(init?.body));
      if (sent.length === 1) return Response.json({ error: "'response_format.type' must be 'json_schema' or 'text'" }, { status: 400 });
      return Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
    });
    const target = { ...profile, providerType: "openai_compatible" as const, configuration: { chatCompletions: { preset: "modern" } } };
    const request = { systemPrompt: "Return JSON.", input: "First", canonicalBudgeting };
    await callTextProvider(target, request, transport);
    const second = await callTextProvider({ ...target, dialectRevision: 5 }, { ...request, input: "Second" }, transport);
    expect(sent).toHaveLength(3);
    expect(sent.map(body => JSON.parse(body).response_format?.type)).toEqual(["json_object", undefined, undefined]);
    expect(second.preparedRequest?.body).toBe(sent[2]);
    for (const changed of [{ baseUrl: "https://another.test/v1" }, { model: "other" }, { apiKey: "other" }, { dialectRevision: 1 as const },
      { configuration: { streaming: true } }]) {
      await callTextProvider({ ...target, ...changed }, request, transport);
      expect(JSON.parse(sent.at(-1)!).response_format?.type).toBe("json_object");
    }
    await callTextProvider(target, { ...request, responseFormatFallback: "forbid" }, transport);
    expect(JSON.parse(sent.at(-1)!).response_format?.type).toBe("json_object");
  });

  it.each([
    [400, { message: "Messages must contain the word JSON to use response_format of type json_object" }],
    [400, { message: "Invalid grammar for structured output" }],
    [422, { message: "Invalid input for response_format" }],
    [400, { message: "response_format unsupported", code: "insufficient_quota" }],
    [400, { message: "response_format unsupported", type: "authentication_error" }],
    [400, { message: "response_format unsupported", code: "content_filter" }],
    [403, { message: "response_format unsupported" }],
    [429, { message: "response_format unsupported" }],
    [503, { message: "response_format unsupported" }]
  ] as const)("does not retry or learn from an unrelated %s error %j", async (status, error) => {
    const sent: string[] = [];
    const transport = createTestProviderTransport(async (_url, init) => {
      sent.push(String(init?.body));
      return sent.length === 1 ? Response.json({ error }, { status })
        : Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
    });
    const target = { ...profile, providerType: "openai_compatible" as const };
    const request = { systemPrompt: "Respond.", input: "Question." };
    await expect(callTextProvider(target, request, transport)).rejects.toThrow();
    expect(sent).toHaveLength(1);
    await callTextProvider(target, request, transport);
    expect(JSON.parse(sent[1]!).response_format?.type).toBe("json_object");
  });

  it("never retries a frozen Chat request or uses it to learn a JSON-object rejection", async () => {
    const target = { ...profile, providerType: "openai_compatible" as const };
    const request = { systemPrompt: "Return JSON.", input: "Test" };
    const preparedRequest = serializeLegacyProviderRequest(target, request);
    const sent: string[] = [];
    const transport = createTestProviderTransport(async (_url, init) => {
      sent.push(String(init?.body));
      return sent.length === 1 ? Response.json({ error: "response_format unsupported" }, { status: 400 })
        : Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
    });
    await expect(callTextProvider(target, { ...request, preparedRequest }, transport)).rejects.toThrow();
    expect(sent).toEqual([preparedRequest.body]);
    await callTextProvider(target, request, transport);
    expect(sent).toEqual([preparedRequest.body, preparedRequest.body]);
  });

  it("keeps the default compatible response-format fallback for non-authoring callers", async () => {
    const sentBodies: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(String(init?.body));
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: "response_format unsupported" } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        id: "fallback-response",
        choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        usage: {}
      }), { status: 200 });
    });
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };

    await callTextProvider(openAiProfile, {
      systemPrompt: "system",
      input: "input"
    }, createTestProviderTransport(fetcher as typeof fetch));

    expect(sentBodies).toHaveLength(2);
    expect(JSON.parse(sentBodies[0]!).response_format).toEqual({ type: "json_object" });
    expect(JSON.parse(sentBodies[1]!).response_format).toBeUndefined();
  });

  it("keeps response-chain recovery in the explicitly named legacy serializer", () => {
    const prepared = serializeLegacyProviderRequest(profile, {
      systemPrompt: "system prompt",
      input: "authoritative snapshot",
      previousResponseId: "legacy-response-id",
      recoveryInput: "return replacement JSON",
      rejectedResponse: "rejected draft"
    });

    expect(JSON.parse(prepared.body)).toEqual({
      model: "loaded-instance-id",
      input: "return replacement JSON",
      store: true,
      stream: false,
      temperature: 0.2,
      max_output_tokens: 4096,
      previous_response_id: "legacy-response-id"
    });
  });

  it("caps legacy authoring responses below the provider ceiling", () => {
    const bounded = serializeLegacyProviderRequest(profile, { systemPrompt: "system", input: "data", maxOutputTokens: 256 });
    expect(JSON.parse(bounded.body).max_output_tokens).toBe(256);
  });

  it("defaults provider request deadlines to five minutes", () => {
    const parsed = providerProfileInputSchema.parse({
      name: "Synthetic provider",
      providerType: "lmstudio",
      providerRole: "text",
      baseUrl: "http://lmstudio.test",
      defaultModel: "synthetic-model"
    });
    expect(parsed.requestTimeoutMs).toBe(300_000);
  });

  it("normalizes header timeouts into explicit safe transport diagnostics", async () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const timeoutProfile = {
      ...profile,
      baseUrl: "http://provider-internal-host.test/private/v1",
      model: "provider-internal-model",
      requestTimeoutMs: 420_000,
      apiKey: "synthetic-secret-token"
    };
    const fetcher = vi.fn(async () => {
      throw new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error Bearer synthetic-secret-token"), { code: "UND_ERR_HEADERS_TIMEOUT" }) });
    });
    let thrown: unknown;
    try {
      await callTextProvider(timeoutProfile, { systemPrompt: "secret prompt", input: "private action" }, createTestProviderTransport(fetcher as typeof fetch));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("timed out after 7 minutes");
    expect(providerTransportErrorDetails(thrown)).toMatchObject({
      timedOut: true,
      timeoutMs: 420_000,
      transportCode: "UND_ERR_HEADERS_TIMEOUT",
      causeCategory: "timeout",
      causeMessage: "The provider request timed out.",
      endpoint: "http://provider-internal-host.test/private/api/v1/chat"
    });
    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).toContain('"event":"provider_transport_error"');
    expect(logged).toContain('"diagnosticCode":"provider_request_timeout"');
    expect(logged).not.toContain("Headers Timeout Error");
    expect(logged).not.toContain("secret prompt");
    expect(logged).not.toContain("private action");
    expect(logged).not.toContain("synthetic-secret-token");
    expect(logged).not.toContain("provider-internal-host");
    expect(logged).not.toContain("provider-internal-model");
    expect(logged).not.toContain("UND_ERR_HEADERS_TIMEOUT");
    expect(logged).not.toContain("420000");

    loggerError.mockClear();
    logProviderTransportError(thrown, {
      generationJobId: "job-correlation-id",
      campaignId: "campaign-correlation-id"
    });
    expect(loggerError).toHaveBeenCalledWith(expect.objectContaining({
      event: "provider_transport_error_correlated",
      diagnosticCode: "provider_request_timeout",
      generationJobId: "job-correlation-id",
      campaignId: "campaign-correlation-id"
    }));
    const correlatedLog = JSON.stringify(loggerError.mock.calls);
    expect(correlatedLog).not.toContain("provider-internal-host");
    expect(correlatedLog).not.toContain("provider-internal-model");
    expect(correlatedLog).not.toContain("UND_ERR_HEADERS_TIMEOUT");
    expect(correlatedLog).not.toContain("420000");
    loggerError.mockRestore();
  });

  it("logs correlated provider HTTP failures without provider response content", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = Object.assign(
      new Error("Provider request failed (429): private upstream response"),
      {
        statusCode: 429,
        providerMessage: "private upstream response"
      }
    );

    logProviderExecutionError(failure, {
      chronicleJobId: "chronicle-job-correlation-id",
      campaignId: "campaign-correlation-id"
    });

    expect(loggerError).toHaveBeenCalledWith({
      event: "provider_execution_error_correlated",
      chronicleJobId: "chronicle-job-correlation-id",
      campaignId: "campaign-correlation-id",
      diagnosticCode: "provider_http_error",
      errorType: "Error",
      errorCauseDepth: 1,
      errorCauseTypes: ["Error"],
      failureReason: "provider_rate_limited",
      providerStatusCode: 429
    });
    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).not.toContain("private upstream response");
    expect(logged).not.toContain("providerMessage");
  });

  it("classifies invalid embedding responses without logging the error message", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = new Error("Embedding provider returned 1 vectors for 2 inputs.");

    logProviderExecutionError(failure, {
      chronicleJobId: "chronicle-job-correlation-id",
      campaignId: "campaign-correlation-id"
    });

    expect(loggerError).toHaveBeenCalledWith({
      event: "provider_execution_error_correlated",
      chronicleJobId: "chronicle-job-correlation-id",
      campaignId: "campaign-correlation-id",
      diagnosticCode: "provider_response_invalid",
      errorType: "Error",
      errorCauseDepth: 1,
      errorCauseTypes: ["Error"],
      failureReason: "embedding_vector_count_mismatch"
    });
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain(failure.message);
  });

  it.each([
    [
      "Chronicle chunk embedding provider capability is unavailable.",
      "embedding_capability_unavailable"
    ],
    [
      "Chronicle job lease heartbeat was lost.",
      "chronicle_heartbeat_lease_lost"
    ]
  ])("logs a safe reason for known Chronicle execution failure: %s", (message, failureReason) => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    logProviderExecutionError(
      new Error(message),
      { chronicleJobId: "chronicle-job-correlation-id" },
    );

    expect(loggerError).toHaveBeenCalledWith({
      event: "provider_execution_error_correlated",
      chronicleJobId: "chronicle-job-correlation-id",
      diagnosticCode: "provider_execution_failed",
      errorType: "Error",
      errorCauseDepth: 1,
      errorCauseTypes: ["Error"],
      failureReason
    });
  });

  it("does not expose arbitrary error details when the execution failure is unclassified", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = new TypeError("private provider detail synthetic-secret-token");

    logProviderExecutionError(failure, { chronicleJobId: "chronicle-job-correlation-id" });

    expect(loggerError).toHaveBeenCalledWith({
      event: "provider_execution_error_correlated",
      chronicleJobId: "chronicle-job-correlation-id",
      diagnosticCode: "provider_execution_failed",
      errorType: "TypeError",
      errorCauseDepth: 1,
      errorCauseTypes: ["TypeError"],
      failureReason: "unclassified"
    });
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain("synthetic-secret-token");
  });

  it("logs bounded response-size and nested cause details without response content", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = new Error("private wrapper", {
      cause: new ProviderResponseTooLargeError(4 * 1024 * 1024)
    });

    logProviderExecutionError(failure, { chronicleJobId: "chronicle-job-correlation-id" });

    expect(loggerError).toHaveBeenCalledWith({
      event: "provider_execution_error_correlated",
      chronicleJobId: "chronicle-job-correlation-id",
      diagnosticCode: "provider_response_too_large",
      errorType: "Error",
      errorCauseDepth: 2,
      errorCauseTypes: ["Error", "ProviderResponseTooLargeError"],
      errorCodes: ["provider_response_too_large"],
      failureReason: "provider_response_size_limit_exceeded",
      permanent: true,
      providerResponseLimitBytes: 4 * 1024 * 1024,
      providerStatusCode: 502,
      retryable: false
    });
    expect(JSON.stringify(loggerError.mock.calls)).not.toContain("private wrapper");
  });

  it("logs the controlled provider network-policy stage", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);

    logProviderExecutionError(
      new ProviderDestinationNotAllowedError("redirect"),
      { chronicleJobId: "chronicle-job-correlation-id" },
    );

    expect(loggerError).toHaveBeenCalledWith(expect.objectContaining({
      diagnosticCode: "provider_destination_not_allowed",
      errorCodes: ["PROVIDER_DESTINATION_NOT_ALLOWED"],
      failureReason: "provider_network_policy_rejected",
      providerDestinationStage: "redirect",
      providerStatusCode: 422
    }));
  });

  it("logs safe PostgreSQL and vector-dimension details without arbitrary database text", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = Object.assign(
      new Error("expected 4096 dimensions, not 3584; token=synthetic-secret-token"),
      {
        name: "error",
        code: "22000",
        schema: "public",
        table: "chronicle_memory_chunks",
        constraint: "chronicle_memory_chunks_embedding_check",
        routine: "CheckExpectedDim",
        detail: "synthetic-secret-token"
      },
    );

    logProviderExecutionError(failure, { chronicleJobId: "chronicle-job-correlation-id" });

    expect(loggerError).toHaveBeenCalledWith(expect.objectContaining({
      diagnosticCode: "provider_execution_failed",
      failureReason: "embedding_vector_dimension_mismatch_on_persist",
      errorType: "error",
      errorCodes: ["22000"],
      databaseErrorCode: "22000",
      databaseSchema: "public",
      databaseTable: "chronicle_memory_chunks",
      databaseConstraint: "chronicle_memory_chunks_embedding_check",
      databaseRoutine: "CheckExpectedDim",
      expectedEmbeddingDimensions: 4096,
      actualEmbeddingDimensions: 3584
    }));
    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).not.toContain("synthetic-secret-token");
    expect(logged).not.toContain("detail");
  });

  it("logs only controlled Chronicle chunk execution-stage context", () => {
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const failure = Object.assign(new Error("private commit failure synthetic-secret-token"), {
      providerExecutionContext: {
        executionStage: "parent_commit",
        parentOrdinal: 7,
        parentMemoryId: "66666666-6666-4666-8666-666666666666",
        attemptedBatchSize: 2,
        chunkCount: 3,
        embeddedChunkCount: 2,
        processedParents: 1,
        commitStage: "cost_recording",
        reportedCostPresent: true,
        reportedCostCount: 1,
        reportedCostNotation: "scientific",
        reportedCostCurrencyValid: true,
        privateDetail: "synthetic-secret-token"
      }
    });

    logProviderExecutionError(failure, { chronicleJobId: "chronicle-job-correlation-id" });

    expect(loggerError).toHaveBeenCalledWith(expect.objectContaining({
      failureReason: "chunk_cost_recording_failed",
      executionStage: "parent_commit",
      parentOrdinal: 7,
      parentMemoryId: "66666666-6666-4666-8666-666666666666",
      attemptedBatchSize: 2,
      chunkCount: 3,
      embeddedChunkCount: 2,
      processedParents: 1,
      commitStage: "cost_recording",
      reportedCostPresent: true,
      reportedCostCount: 1,
      reportedCostNotation: "scientific",
      reportedCostCurrencyValid: true
    }));
    const logged = JSON.stringify(loggerError.mock.calls);
    expect(logged).not.toContain("privateDetail");
    expect(logged).not.toContain("synthetic-secret-token");
  });

  it("keeps arbitrary transport causes out of provider logs and error surfaces", async () => {
    const privateMarker = "SECRET_AT_START_OF_TRANSPORT_CAUSE";
    const loggerError = vi.spyOn(logger, "error").mockImplementation(() => undefined);
    const fetcher = vi.fn(async () => {
      throw Object.assign(new TypeError(`${privateMarker}: upstream socket closed`), {
        code: "ECONNRESET"
      });
    });
    let thrown: unknown;
    try {
      await callTextProvider(
        profile,
        { systemPrompt: "private world prompt", input: "private lore" },
        createTestProviderTransport(fetcher as typeof fetch)
      );
    } catch (error) {
      thrown = error;
    }

    const details = providerTransportErrorDetails(thrown);
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("provider connection failed (ECONNRESET)");
    expect(thrown).not.toHaveProperty("cause");
    expect(details).toMatchObject({
      timedOut: false,
      transportCode: "ECONNRESET",
      causeCategory: "network",
      causeMessage: "The provider connection failed."
    });
    const exposed = JSON.stringify({
      error: {
        name: (thrown as Error).name,
        message: (thrown as Error).message,
        cause: (thrown as Error & { cause?: unknown }).cause
      },
      details,
      loggerCalls: loggerError.mock.calls
    });
    expect(exposed).not.toContain(privateMarker);
    expect(exposed).not.toContain("private world prompt");
    expect(exposed).not.toContain("private lore");
    loggerError.mockRestore();
  });

  it("attaches an abort deadline and configurable dispatcher to outbound requests", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      expect((init as RequestInit & { dispatcher?: unknown })?.dispatcher).toBeDefined();
      return new Response(JSON.stringify({ output: [{ type: "message", content: "{}" }], stats: {} }), { status: 200 });
    });
    await callTextProvider({ ...profile, requestTimeoutMs: 600_000 }, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch));
  });

  it("normalizes only explicit valid provider-reported costs", () => {
    expect(reportedProviderCost({ cost: 0.00001234 })).toEqual({ amount: "0.00001234", currency: "USD" });
    expect(reportedProviderCost({ cost: 1.2e-7, currency: "USD" })).toEqual({ amount: "0.00000012", currency: "USD" });
    expect(reportedProviderCost({ cost: "1.2e-7", currency: "usd" })).toEqual({ amount: "0.00000012", currency: "USD" });
    expect(reportedProviderCost({ cost: 0, currency: "usd" })).toEqual({ amount: "0", currency: "USD" });
    expect(reportedProviderCost({ prompt_tokens: 10 })).toBeNull();
    expect(reportedProviderCost({ cost: "1e-999999999999999999" })).toBeNull();
    expect(reportedProviderCost({ cost: "0.01", currency: { toString: null } })).toBeNull();
    expect(reportedProviderCost({ cost: -1 })).toBeNull();
    expect(reportedProviderCost({ cost: "not-a-number" })).toBeNull();
    expect(reportedProviderCost({ cost: 1, currency: "credits" })).toBeNull();
  });

  it("pins LM Studio to the selected loaded instance without a context_length load override", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const urlString = String(_url);
      if (urlString.endsWith("/api/v1/models")) {
        return new Response(JSON.stringify({
          models: [{ key: "loaded-instance-id", loaded_instances: [{ id: "loaded-instance-id" }] }]
        }), { status: 200 });
      }
      const body = JSON.parse(String(init?.body));
      expect(body.model).toBe("loaded-instance-id");
      expect(body.context_length).toBeUndefined();
      expect(body.previous_response_id).toBeUndefined();
      return new Response(JSON.stringify({
        model_instance_id: "loaded-instance-id",
        response_id: "response-1",
        output: [{ type: "message", content: "{}" }],
        stats: { input_tokens: 100, total_output_tokens: 4 }
      }), { status: 200 });
    });
    await callTextProvider(profile, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch));
    expect(fetcher.mock.calls.find((call) => String(call[0]).endsWith("/api/v1/chat"))?.[0]).toBe("http://lmstudio.test/api/v1/chat");
  });

  it("attempts to load the LM Studio campaign provider if it is available from the model list but not currently loaded", async () => {
    const unloadedProfile: TextProviderProfile = {
      ...profile,
      model: "qwen2.5-7b-instruct"
    };
    const calls: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const urlString = String(_url);
      calls.push(`${init?.method || "GET"} ${urlString}`);
      if (urlString.endsWith("/api/v1/models") && (!init?.method || init.method === "GET")) {
        return new Response(JSON.stringify({
          models: [{
            key: "qwen2.5-7b-instruct",
            display_name: "Qwen 2.5 7B",
            loaded_instances: []
          }]
        }), { status: 200 });
      }
      if (urlString.endsWith("/api/v1/models/load") && init?.method === "POST") {
        const body = JSON.parse(String(init.body));
        expect(body.model).toBe("qwen2.5-7b-instruct");
        return new Response(JSON.stringify({
          instance_id: "qwen2.5-7b-instruct",
          config: { context_length: 32768 }
        }), { status: 200 });
      }
      if (urlString.endsWith("/api/v1/chat") && init?.method === "POST") {
        return new Response(JSON.stringify({
          model_instance_id: "qwen2.5-7b-instruct",
          response_id: "resp-load-1",
          output: [{ type: "message", content: '{"narration":"Successfully loaded and generated."}' }],
          stats: { input_tokens: 50, total_output_tokens: 20 }
        }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${init?.method || "GET"} ${urlString}`);
    });
    const result = await callTextProvider(unloadedProfile, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch));
    expect(result.content).toBe('{"narration":"Successfully loaded and generated."}');
    expect(calls).toEqual([
      "GET http://lmstudio.test/api/v1/models",
      "POST http://lmstudio.test/api/v1/models/load",
      "POST http://lmstudio.test/api/v1/chat"
    ]);
  });

  it("offers Manifest auto first, without adopting listing limits or duplicating the gateway entry", async () => {
    const fetcher = async () => Response.json({ data: [{ id: "named", context_length: 16384 }, { id: "auto", context_length: 16384 }] });
    const models = await discoverModels({ ...profile, providerType: "manifest" }, createTestProviderTransport(fetcher));
    expect(models).toMatchObject([{ id: "auto", contextLength: 0 }, { id: "named", contextLength: 16384 }]);
    expect(await discoverModels({ ...profile, providerType: "manifest" }, createTestProviderTransport(async () => Response.json({ data: [] }))))
      .toMatchObject([{ id: "auto", contextLength: 0 }]);
  });

  it.each(["openai", "openai_compatible"] as const)("rejects malformed %s inventories without confusing them with a valid empty list", async (providerType) => {
    const discover = (body: string) => discoverModels({ ...profile, providerType },
      createTestProviderTransport(async () => new Response(body)));
    for (const bad of [
      "<html>private</html>", "null", "{}", '{"data":[],"error":"login"}', '{"object":"completion","data":[]}',
      '{"data":"private"}', '{"data":[null]}', '{"data":[{"id":17}]}', '{"data":[{"loaded_instances":[null]}]}'
    ]) {
      await expect(discover(bad)).rejects.toThrow("invalid model list");
    }
    await expect(discover('{"data":[]}')).resolves.toEqual([]);
    for (const listing of ['[{"id":"one"}]', '{"models":[{"key":"one"}]}']) {
      if (providerType === "openai") await expect(discover(listing)).rejects.toThrow("invalid model list");
      else await expect(discover(listing)).resolves.toMatchObject([{ id: "one" }]);
    }
  });

  it("never coerces malformed compatible IDs or loaded instances to model identifiers", async () => {
    const discover = (data: unknown[]) => discoverModels({ ...profile, providerType: "openai_compatible" },
      createTestProviderTransport(async () => Response.json({ data })));
    await expect(discover([{ loaded_instances: [{ id: "valid" }, { id: 42 }] }]))
      .resolves.toMatchObject([{ id: "valid", instanceId: "valid" }]);
    await expect(discover([{ id: "real", key: {}, loaded_instances: [{}] }, { id: " ", key: "fallback", instance_id: 42 }]))
      .resolves.toMatchObject([{ id: "real", instanceId: "real" }, { id: "fallback", instanceId: "fallback" }]);
    await expect(discover([{ loaded_instances: [{ id: 42 }] }])).rejects.toThrow("invalid model list");
  });

  it("reports the server that a compatible text model list names, and nothing for an owner it does not know", async () => {
    const rows = [{ id: "a", owned_by: "omlx" }, { id: "b", owned_by: "someone" }, { id: "c", owned_by: { omlx: true } }, { id: "d" }, { id: "e", owned_by: null }, { id: "f", owned_by: "lmstudio" }];
    const discover = (role: "text" | "embedding") => discoverModels({ ...profile, providerType: "openai_compatible" },
      createTestProviderTransport(async () => Response.json({ data: rows })), undefined, role);
    expect((await discover("text")).map(model => model.compatibleServer)).toEqual(["omlx", undefined, undefined, undefined, undefined, undefined]);
    for (const model of await discover("embedding")) expect(model).not.toHaveProperty("compatibleServer");
  });

  it("uses positive whole context lengths from compatible plain and loaded model listings", async () => {
    const fetcher = vi.fn(async () => Response.json({ data: [
      { id: "omlx", max_model_len: 32768 },
      { id: "missing" },
      { id: "invalid", context_length: -7, max_context_length: "8192", max_model_len: 1.5 },
      { id: "fallback", context_length: true, max_model_len: 8192 },
      { id: "loaded", max_model_len: 65536, loaded_instances: [
        { id: "loaded-1", config: { context_length: 4096 } },
        { id: "loaded-2", config: { context_length: -1 }, max_model_len: 16384 },
        { id: "loaded-3" }
      ] }
    ] }));
    const models = await discoverModels({ ...profile, providerType: "openai_compatible" },
      createTestProviderTransport(fetcher as typeof fetch));
    // Each instance answers under its own name. "loaded" names none of the three, so only the maximum is known for it.
    expect(models.map((model) => [model.id, model.contextLength, model.contextLimits])).toEqual([
      ["omlx", 32768, { maximumTokens: 32768, source: "model_list" }],
      ["missing", 0, undefined], ["invalid", 0, undefined],
      ["fallback", 8192, { maximumTokens: 8192, source: "model_list" }],
      ["loaded-1", 4096, { maximumTokens: 65536, loadedTokens: 4096, source: "model_list" }],
      ["loaded-2", 16384, { maximumTokens: 65536, loadedTokens: 16384, source: "model_list" }],
      ["loaded-3", 65536, { maximumTokens: 65536, source: "model_list" }],
      ["loaded", 65536, { maximumTokens: 65536, source: "model_list" }]
    ]);
  });

  describe("LM Studio through a compatible profile", () => {
    const named = { ...profile, providerType: "openai_compatible" as const, baseUrl: "https://studio.example/v1", apiKey: "studio-key", configuration: { compatibleServer: "lmstudio" } };
    const listUrl = "https://studio.example/v1/models", ownUrl = "https://studio.example/api/v1/models";
    /** `/v1/models` of LM Studio names the models and states no size. */
    const studio = (ids: string[], own: () => Response) => vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      String(url) === ownUrl ? own() : Response.json({ object: "list", data: ids.map(id => ({ id, object: "model", owned_by: "organization_owner" })) }));
    const discover = (fetcher: ReturnType<typeof studio>, chosen: typeof profile = named) => discoverModels(chosen, createTestProviderTransport(fetcher as typeof fetch));

    it("reads the sizes from LM Studio's own list on the same server with the same credential", async () => {
      const fetcher = studio(["observed", "smaller", "idle", "absent"], () => Response.json({ models: [
        { key: "observed", max_context_length: 8192, loaded_instances: [{ id: "observed", config: { context_length: 8192 } }] },
        { key: "smaller", max_context_length: 131072, loaded_instances: [{ id: "smaller", config: { context_length: 8192 } }] },
        { key: "idle", max_context_length: 32768, loaded_instances: [] }
      ] }));
      const models = await discover(fetcher);
      const source = "lmstudio_model_list";
      expect(models.map(({ id, loaded, contextLength, contextLimits }) => ({ id, loaded, contextLength, contextLimits }))).toEqual([
        { id: "observed", loaded: true, contextLength: 8192, contextLimits: { maximumTokens: 8192, loadedTokens: 8192, source } },
        { id: "smaller", loaded: true, contextLength: 8192, contextLimits: { maximumTokens: 131072, loadedTokens: 8192, source } },
        { id: "idle", loaded: false, contextLength: 32768, contextLimits: { maximumTokens: 32768, source } },
        { id: "absent", loaded: false, contextLength: 0, contextLimits: undefined }
      ]);
      expect(fetcher.mock.calls.map(([url]) => String(url)).sort()).toEqual([ownUrl, listUrl].sort());
      for (const [, init] of fetcher.mock.calls) expect(init?.headers).toMatchObject({ authorization: "Bearer studio-key" });
    });

    it("gives every instance its own size, and the shared name only what holds for all of them", async () => {
      const fetcher = studio(["story", "story:2", "named-a", "named-b", "other"], () => Response.json({ models: [
        { key: "story", max_context_length: 65536, loaded_instances: [{ id: "story", config: { context_length: 32768 } }, { id: "story:2", config: { context_length: 4096 } }] },
        { key: "other", max_context_length: 16384, loaded_instances: [{ id: "named-a", config: { context_length: 2048 } }, { id: "named-b", config: { context_length: 8192 } }] }
      ] }));
      const models = await discover(fetcher);
      expect(models.map(model => [model.id, model.contextLimits?.loadedTokens, model.contextLimits?.maximumTokens])).toEqual([
        ["story", 32768, 65536], ["story:2", 4096, 65536], ["named-a", 2048, 16384], ["named-b", 8192, 16384], ["other", undefined, 16384]
      ]);
    });

    it("keeps the list when LM Studio's own list is refused, broken or not about models", async () => {
      for (const own of [() => new Response("no", { status: 401 }), () => new Response("no", { status: 404 }), () => new Response("<html>"),
        () => Response.json({ error: "Unexpected endpoint" }), () => { throw new Error("offline"); }]) {
        const models = await discover(studio(["story"], own));
        expect(models).toEqual([expect.objectContaining({ id: "story", contextLength: 0 })]);
        expect(models[0]).not.toHaveProperty("contextLimits");
      }
    });

    it("asks no other compatible server for it", async () => {
      for (const configuration of [{}, { compatibleServer: "omlx" }, { compatibleServer: "vllm" }]) {
        const fetcher = studio(["story"], () => Response.json({ models: [{ key: "story", max_context_length: 8192 }] }));
        expect((await discover(fetcher, { ...named, configuration }))[0]).not.toHaveProperty("contextLimits");
        expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([listUrl]);
      }
    });
  });

  it("allows Manifest discovery on loopback and requires explicit approval for a private gateway", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request) => Response.json({ data: [{ id: "vendor/direct-model" }] }));
    const discover = async (host: string, allowlist?: string) => {
      const transport = createProviderTransport({
        policy: createProviderNetworkPolicy({ allowlist: parseProviderAllowlist(allowlist) }),
        fetcher
      });
      try {
        return await discoverModels({ ...profile, providerType: "manifest", baseUrl: `http://${host}:2099/v1`, model: "auto" }, transport);
      } finally {
        await transport.close();
      }
    };
    await expect(discover("10.20.30.40")).rejects.toMatchObject({ code: "PROVIDER_DESTINATION_NOT_ALLOWED" });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(discover("127.0.0.1")).resolves.toContainEqual(expect.objectContaining({ id: "vendor/direct-model" }));
    await expect(discover("10.20.30.40", "10.20.30.40")).resolves.toContainEqual(expect.objectContaining({ id: "vendor/direct-model" }));
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "http://127.0.0.1:2099/v1/models?cost=true&capabilities=true", "http://10.20.30.40:2099/v1/models?cost=true&capabilities=true"
    ]);
  });

  it("uses the advertised loaded context length and instance ID from model inventory", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      models: [{ key: "model-key", display_name: "Model Name", loaded_instances: [{ id: "instance-7", config: { context_length: 196608 } }] }]
    }), { status: 200 }));
    const models = await discoverModels(profile, createTestProviderTransport(fetcher as typeof fetch));
    expect(models).toEqual([expect.objectContaining({ id: "model-key", displayName: "Model Name", loaded: true, instanceId: "instance-7", contextLength: 196608, responseFormatAdvertisement: expect.objectContaining({ supportedParameters: null }) })]);
  });

  it("returns inactive models alongside loaded instances", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      models: [
        { key: "active-model", display_name: "Active Model", loaded_instances: [{ id: "active-instance", config: { context_length: 65536 } }] },
        { key: "inactive-model", display_name: "Inactive Model", max_context_length: 32768 }
      ]
    }), { status: 200 }));
    const models = await discoverModels(profile, createTestProviderTransport(fetcher as typeof fetch));
    expect(models).toEqual([
      expect.objectContaining({ id: "active-model", displayName: "Active Model", loaded: true, instanceId: "active-instance", contextLength: 65536, responseFormatAdvertisement: expect.objectContaining({ supportedParameters: null }) }),
      expect.objectContaining({ id: "inactive-model", displayName: "Inactive Model", loaded: false, instanceId: "inactive-model", contextLength: 32768, responseFormatAdvertisement: expect.objectContaining({ supportedParameters: null }) })
    ]);
  });

  it.each([
    ["both", ["response_format", "structured_outputs"], ["response_format", "structured_outputs"]],
    ["response only", ["response_format"], ["response_format"]],
    ["absent", undefined, null],
    ["empty", [], []],
    ["mixed malformed", ["response_format", 3], null],
    ["over limit", Array.from({ length: 129 }, (_, index) => `parameter-${index}`), null]
  ])("records %s response-format advertisement with a server observation time", async (_label, supported_parameters, expected) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "schema-model", supported_parameters }] }), { status: 200 }));
    const [model] = await discoverModels(profile, createTestProviderTransport(fetcher as typeof fetch));
    expect(model?.responseFormatAdvertisement).toMatchObject({ supportedParameters: expected, discoveredAt: expect.any(String) });
    expect(Number.isNaN(Date.parse(model!.responseFormatAdvertisement!.discoveredAt))).toBe(false);
  });

  it("keeps a gateway credential out of Manifest inventory fields", async () => {
    const apiKey = "mnfst_CANARY";
    const models = await discoverModels({ ...profile, providerType: "manifest", apiKey },
      createTestProviderTransport(async () => Response.json({ data: [
        { id: "vendor/one", name: apiKey, instance_id: apiKey, supported_parameters: ["response_format", apiKey] },
        { id: "vendor/two", display_name: "private-" + apiKey }, { id: "vendor/" + apiKey }
      ] })));
    expect(JSON.stringify(models)).not.toContain(apiKey);
    expect(models.map(item => item.id)).toEqual(["auto", "vendor/one", "vendor/two"]);
  });

  it("discovers Manifest per-million prices and bounded features, preserving zero and unknown", async () => {
    const fetcher = vi.fn(async (_url: RequestInfo | URL) => Response.json({ data: [
      { id: "auto" },
      { id: "vendor/one", cost: { input: 0.1, output: 0.4 }, capabilities: {
        features: ["stream", "tools", "private canary"], input_modalities: ["text"], output_modalities: ["text"]
      } },
      { id: "vendor/two-subscription", cost: { input: 0, output: null } },
      { id: "vendor/three", cost: { input: -1, output: "invalid" } }
    ] }));
    const models = await discoverModels({ ...profile, providerType: "manifest", baseUrl: "https://gateway.test/v1" },
      createTestProviderTransport(fetcher as typeof fetch));
    expect(String(fetcher.mock.calls[0]?.[0])).toBe("https://gateway.test/v1/models?cost=true&capabilities=true");
    expect(models.map(model => [model.id, model.manifest])).toEqual([
      ["auto", undefined],
      ["vendor/one", { inputUsdPerMillion: "0.1", outputUsdPerMillion: "0.4", features: ["stream", "tools"],
        inputModalities: ["text"], outputModalities: ["text"] }],
      ["vendor/two-subscription", { inputUsdPerMillion: "0" }],
      ["vendor/three", undefined]
    ]);
    expect(JSON.stringify(models)).not.toContain("private canary");
  });

  it("marks an OpenRouter model whose listing has a cache-write price, and no model that caches automatically", async () => {
    const openRouterProfile = { ...profile, providerType: "openrouter" as const, baseUrl: "https://openrouter.ai/api/v1" };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [
      { id: "vendor/explicit", pricing: { prompt: "0.000003", completion: "0.000015", input_cache_read: "0.0000003", input_cache_write: "0.00000375" } },
      { id: "vendor/hour-only", pricing: { prompt: "0.000003", input_cache_write_1h: "0.000006" } },
      { id: "vendor/automatic", pricing: { prompt: "0.000002", input_cache_read: "0.0000005" } },
      { id: "vendor/free-writes", pricing: { prompt: "0.000002", input_cache_write: "0" } },
      { id: "vendor/malformed", pricing: { input_cache_write: "unknown" } }
    ] }), { status: 200 }));
    const models = await discoverModels(openRouterProfile, createTestProviderTransport(fetcher as typeof fetch));
    expect(Object.fromEntries(models.map((model) => [model.id, model.promptCacheWritePriced ?? false]))).toEqual({
      "vendor/explicit": true, "vendor/hour-only": true, "vendor/automatic": false, "vendor/free-writes": false, "vendor/malformed": false
    });
    // Another provider type is never marked, whatever its listing says.
    const compatible = await discoverModels({ ...openRouterProfile, providerType: "openai_compatible" }, createTestProviderTransport(fetcher as typeof fetch));
    expect(compatible.some((model) => model.promptCacheWritePriced)).toBe(false);
  });

  it("detects LM Studio output exhaustion even when only token usage signals it", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      response_id: "partial",
      output: [{ type: "message", content: "{\"narration\":\"partial" }],
      stats: { input_tokens: 200, total_output_tokens: 4096 }
    }), { status: 200 }));
    const result = await callTextProvider(profile, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch));
    expect(result.outputLimited).toBe(true);
    expect(result.responseId).toBe("partial");
    expect(result.reportedCost).toBeNull();
  });

  it("resends the authoritative snapshot when LM Studio recovery has no response chain", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.previous_response_id).toBeUndefined();
      expect(body.input).toContain("authoritative snapshot");
      expect(body.input).toContain("RECOVERY REQUIREMENT");
      return new Response(JSON.stringify({ output: [{ type: "message", content: "{}" }], stats: {} }), { status: 200 });
    });
    await callTextProvider(profile, {
      systemPrompt: "system",
      input: "authoritative snapshot",
      recoveryInput: "return compact JSON"
    }, createTestProviderTransport(fetcher as typeof fetch));
  });

  it("includes the rejected response in stateless OpenRouter recovery", async () => {
    const openRouterProfile: TextProviderProfile = {
      ...profile,
      providerType: "openrouter",
      baseUrl: "https://openrouter.test/api/v1"
    };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.messages).toEqual([
        { role: "system", content: "system" },
        { role: "user", content: "authoritative snapshot" },
        { role: "assistant", content: '{"narration":"She rolls a 17."}' },
        { role: "user", content: "rewrite the rejected response" }
      ]);
      return new Response(JSON.stringify({
        id: "recovery-response",
        choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        usage: {}
      }), { status: 200 });
    });
    await callTextProvider(openRouterProfile, {
      systemPrompt: "system",
      input: "authoritative snapshot",
      recoveryInput: "rewrite the rejected response",
      rejectedResponse: '{"narration":"She rolls a 17."}'
    }, createTestProviderTransport(fetcher as typeof fetch));
  });

  it("uses the OpenAI-compatible embeddings endpoint and preserves input order", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const urlString = String(url);
      if (urlString.endsWith("/api/v1/models")) {
        return new Response(JSON.stringify({
          models: [{ key: "loaded-instance-id", loaded_instances: [{ id: "loaded-instance-id" }] }]
        }), { status: 200 });
      }
      expect(urlString).toBe("http://lmstudio.test/v1/embeddings");
      expect(JSON.parse(String(init?.body))).toEqual({ model: "loaded-instance-id", input: ["first", "second"] });
      return new Response(JSON.stringify({
        model: "embedding-model",
        data: [
          { index: 1, embedding: [0, 1, 0] },
          { index: 0, embedding: [1, 0, 0] }
        ],
        id: "embedding-response-1",
        usage: { prompt_tokens: 4, total_tokens: 4, cost: 0.000004 }
      }), { status: 200 });
    });
    const result = await callEmbeddingProvider(profile, ["first", "second"], createTestProviderTransport(fetcher as typeof fetch));
    expect(result.embeddings).toEqual([[1, 0, 0], [0, 1, 0]]);
    expect(result.model).toBe("embedding-model");
    expect(result.responseId).toBe("embedding-response-1");
    expect(result.reportedCost).toEqual({ amount: "0.000004", currency: "USD" });
  });

  it.each([
    ["duplicate indices", [{ index: 0, embedding: [1] }, { index: 0, embedding: [2] }]],
    ["no indices", [{ embedding: [1] }, { embedding: [2] }]],
    ["missing index", [{ index: 0, embedding: [1] }, { embedding: [2] }]],
    ["out-of-range index", [{ index: 0, embedding: [1] }, { index: 2, embedding: [2] }]],
    ["negative index", [{ index: -1, embedding: [1] }, { index: 0, embedding: [2] }]],
    ["fractional index", [{ index: 0, embedding: [1] }, { index: 1.5, embedding: [2] }]],
    ["string index", [{ index: 0, embedding: [1] }, { index: "1", embedding: [2] }]],
    ["missing result", [{ index: 0, embedding: [1] }]],
    ["malformed data", {}],
    ["malformed row", [{ index: 0, embedding: [1] }, null]],
    ...[[], [null], [true], ["2"], [1, "2"], "2"].map((embedding): [string, unknown] =>
      ["invalid vector", [{ index: 0, embedding: [1] }, { index: 1, embedding }]]
    )
  ])("rejects an entire embedding batch with %s", async (_, data) => {
    const transport = createTestProviderTransport(async () => new Response(JSON.stringify({ data })));
    await expect(callEmbeddingProvider({ ...profile, providerType: "openai_compatible" }, ["a", "b"], transport))
      .rejects.toThrow(/Embedding/);
  });

  it("rejects a complete embedding batch that contradicts configured dimensions", async () => {
    const transport = createTestProviderTransport(async () => Response.json({ data: [{ index: 0, embedding: [1, 0] }] }));
    await expect(callEmbeddingProvider({
      ...profile, providerType: "openai_compatible", configuration: { embeddingDimensions: 3 }
    }, ["document"], transport)).rejects.toThrow("dimensions do not match");
  });

  it("rejects inconsistent embedding dimensions", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      data: [{ index: 0, embedding: [1, 0] }, { index: 1, embedding: [0, 1, 0] }]
    }), { status: 200 }));
    await expect(callEmbeddingProvider(profile, ["first", "second"], createTestProviderTransport(fetcher as typeof fetch)))
      .rejects.toThrow("inconsistent dimensions");
  });

  it.each([
    ["loaded-instance-id", true], ["custom-gpt-image-1", true], ["gpt-image-1", false], ["gpt-image-1-mini", false],
    ["gpt-image-1.5", false], ["gpt-image-2", false], ["gpt-image-2-2026-04-21", false],
    ["gpt-image-2.5-flare-2026-09-08", false], ["gpt-image-2.6-sunburst", false], ["chatgpt-image-latest", false]
  ] as const)("uses the supported base64 request for image model %s", async (model, legacy) => {
    const imageProfile = { ...profile, model, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("http://images.test/v1/images/generations");
      const payload = JSON.parse(String(init?.body));
      if (legacy ? payload.response_format !== "b64_json" : "response_format" in payload) {
        return Response.json({ error: "Unsupported image response format" }, { status: 400 });
      }
      expect(payload).toEqual({
        model,
        prompt: "Synthetic fictional panorama.",
        n: 1,
        size: "1024x1024",
        quality: "high",
        output_format: "png",
        ...(legacy ? { response_format: "b64_json", seed: expect.any(Number) } : {})
      });
      return new Response(JSON.stringify({ id: "image-1", data: [{ b64_json: "aW1hZ2U=" }], usage: { cost: 0.04 } }), { status: 200 });
    });
    const result = await callImageProvider(imageProfile, {
      prompt: "Synthetic fictional panorama.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "high",
      outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(result).toMatchObject({ base64: "aW1hZ2U=", mimeType: "image/png", responseId: "image-1" });
    expect(result.reportedCost).toEqual({ amount: "0.04", currency: "USD" });
  });

  it.each([
    ["gpt-image-1", "1536x864", "high", "png"],
    ["gpt-image-1.5", "1024x1024", "hd", "png"],
    ["gpt-image-2", "1024x1024", "high", "svg"],
    ["gpt-image-2", "1023x1024", "medium", "jpeg"],
    ["gpt-image-2", "512x512", "low", "webp"],
    ["gpt-image-2", "3840x1024", "auto", "png"],
    ["gpt-image-2.5-flare", "4096x1536", "low", "png"],
    ["gpt-image-2.6-sunburst", "3072x3072", "high", "webp"]
  ])("rejects invalid GPT Image options before dispatch (%s, %s, %s, %s)", async (model, size, quality, outputFormat) => {
    const fetcher = vi.fn(async () => Response.json({ data: [{ b64_json: "aW1hZ2U=" }] }));
    const transport = createTestProviderTransport(fetcher as typeof fetch);
    await expect(callImageProvider({ ...profile, providerType: "openai_compatible", model }, {
      prompt: "A harbor.", aspectRatio: "1:1", size, quality, outputFormat
    } as Parameters<typeof callImageProvider>[1], transport)).rejects.toThrow(/GPT Image/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([
    ["gpt-image-1-mini", "1536x1024"], ["gpt-image-2", "1024x640"], ["gpt-image-2.5-sunburst", "1536x864"],
    ["gpt-image-2.6-flare", "3840x2160"]
  ])("sends a supported GPT Image size unchanged (%s, %s)", async (model, size) => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ size, quality: "medium", output_format: "webp" });
      expect(body).not.toHaveProperty("response_format");
      return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
    });
    await callImageProvider({ ...profile, providerType: "openai_compatible", model }, {
      prompt: "A harbor.", aspectRatio: "1:1", size, quality: "medium", outputFormat: "webp"
    }, createTestProviderTransport(fetcher as typeof fetch));
  });

  it("asks again when a server makes one picture for each request, each time with another seed", async () => {
    // mlx-serve ignores `n`, and uses the same seed whenever none is sent.
    const requests: { n: number; seed: number }[] = [];
    const costs = [0.1, 0.2];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      return Response.json({ created: requests.length, data: [{ b64_json: `cGljdHVyZS0${requests.length}` }], usage: { images: 1, cost: costs[requests.length - 1], details: { steps: 4 } } });
    });
    const result = await callImageProvider({ ...profile, providerType: "openai_compatible", model: "Qwen-Image-2.1-Turbo" }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "1024x1024", quality: "auto", outputFormat: "png", imageCount: 2
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(requests.map(({ n }) => n)).toEqual([2, 1]);
    expect(requests[0]!.seed).not.toBe(requests[1]!.seed);
    expect(result.artifacts).toEqual([1, 2].map((number) => ({ source: "base64", base64: `cGljdHVyZS0${number}`, mimeType: "image/png" })));
    expect(result.usage).toEqual({ images: 2, cost: expect.closeTo(0.3), details: { steps: 8 } });
    expect(result.reportedCost).toEqual({ amount: "0.3", currency: "USD" });
  });

  it.each([[["YQ==", "Yg=="]], [["YQ==", "Yg==", "Yw=="]], [["YQ==", "YQ==", "YQ=="]]])("asks once when all pictures come together, and hands on every one of %j, so that too many are refused", async (pictures) => {
    const fetcher = vi.fn(async () => Response.json({ data: pictures.map((b64_json) => ({ b64_json })), usage: { cost: 0.08 } }));
    const result = await callImageProvider({ ...profile, providerType: "openai_compatible", model: "gpt-image-2.6-flare" }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "1024x1024", quality: "auto", outputFormat: "png", imageCount: 2
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result.artifacts.map((artifact) => artifact.source === "base64" && artifact.base64)).toEqual(pictures);
    expect(result.reportedCost).toEqual({ amount: "0.08", currency: "USD" });
  });

  it("does not name a cost when only one of two requests reported it, and gives up when a picture never comes", async () => {
    const answers = [{ data: [{ b64_json: "YQ==" }], usage: { cost: 0.1 } }, { data: [{ b64_json: "Yg==" }] }, { data: [{ b64_json: "YQ==" }] }, { data: [] }];
    const transport = createTestProviderTransport((async () => Response.json(answers.shift())) as typeof fetch);
    const draw = () => callImageProvider({ ...profile, providerType: "openai_compatible", model: "house-renderer" }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "1024x1024", quality: "auto", outputFormat: "png", imageCount: 2
    }, transport);
    expect((await draw()).reportedCost).toBeNull();
    await expect(draw()).rejects.toThrow("did not contain image data");
    expect(answers).toEqual([]);

    // A server that ignores the seed draws the same picture again. Another attempt would not help.
    answers.push({ data: [{ b64_json: "YQ==" }] }, { data: [{ b64_json: "YQ==" }] });
    await expect(draw()).rejects.toMatchObject({ code: "image_repeated", permanent: true, message: expect.stringContaining("Pictures per segment") });
  });

  it.each(["gpt-image-2.6-flare", "FLUX.2-klein-4B-4bit"])("leaves the size out when the provider chooses it (%s)", async (model) => {
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("size");
      return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
    });
    await callImageProvider({ ...profile, providerType: "openai_compatible", model }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "auto", quality: "auto", outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 1]],
    ["image/jpeg", [0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1]],
    ["image/webp", [0x52, 0x49, 0x46, 0x46, 8, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 1]]
  ] as const)("takes the type %s from the picture, whatever format was asked for", async (mimeType, bytes) => {
    const base64 = Buffer.from(bytes).toString("base64");
    for (const outputFormat of ["png", "jpeg", "webp"] as const) {
      const result = await callImageProvider({ ...profile, providerType: "openai_compatible", model: "FLUX.2-klein-4B-4bit" }, {
        prompt: "A harbor.", aspectRatio: "1:1", size: "832x1216", quality: "auto", outputFormat
      }, createTestProviderTransport((async () => Response.json({ created: 0, data: [{ b64_json: base64 }] })) as typeof fetch));
      expect(result.mimeType).toBe(mimeType);
    }
  });

  it.each([
    [{ url: "https://images.test/temporary" }, /temporary URL/],
    [{ b64_json: "PHN2Zy8+", media_type: "image/svg+xml" }, /unsupported media type/]
  ] as const)("rejects non-raster or hosted GPT Image results without fetching them %#", async (image, reason) => {
    const fetcher = vi.fn(async () => Response.json({ data: [image] }));
    await expect(callImageProvider({ ...profile, providerType: "openai_compatible", model: "gpt-image-2" }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "1024x1024", quality: "medium", outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toThrow(reason);
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("keeps OpenRouter image requests independent of compatible model IDs", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://openrouter.test/api/v1/images");
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({ aspect_ratio: "1:1", size: "512x512" });
      expect(body).not.toHaveProperty("response_format");
      return Response.json({ data: [{ b64_json: "aW1hZ2U=" }] });
    });
    await callImageProvider({ ...profile, providerType: "openrouter", baseUrl: "https://openrouter.test/api/v1", model: "gpt-image-1" }, {
      prompt: "A harbor.", aspectRatio: "1:1", size: "512x512", quality: "medium", outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch));
  });

  it.each([
    ["in the prompt for a GPT Image model", "openai_compatible", "http://images.test", "gpt-image-1", "clause"],
    ["in the prompt for a DALL-E model", "openai_compatible", "http://images.test", "dall-e-3", "clause"],
    ["in the prompt for a GPT Image model on OpenRouter", "openrouter", "https://openrouter.test/api/v1", "openai/gpt-image-1", "clause"],
    ["in the prompt for a GPT model that also draws", "openrouter", "https://openrouter.test/api/v1", "openai/gpt-5-image-mini", "clause"],
    ["in the prompt for OpenAI itself, which refuses an unknown field", "openai_compatible", "https://api.openai.com/v1/", "image-model", "clause"],
    ["in their own field for another server", "openai_compatible", "http://images.test", "flux-schnell", "field"],
    ["nowhere for another model on OpenRouter, which has no field for them", "openrouter", "https://openrouter.test/api/v1", "vendor/flux", "nothing"]
  ] as const)("sends exclusions %s", async (_name, providerType, baseUrl, model, place) => {
    const imageProfile = { ...profile, providerType, baseUrl, model };
    let sent: Record<string, unknown> = {};
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent = JSON.parse(String(init?.body));
      return new Response(JSON.stringify({ id: "image-avoid", data: [{ b64_json: "aW1hZ2U=" }] }), { status: 200 });
    });
    await callImageProvider(imageProfile, {
      prompt: "A fictional lighthouse at dusk.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "high",
      outputFormat: "png",
      negativePrompt: "text, watermark"
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(sent.prompt).toBe(`A fictional lighthouse at dusk.${place === "clause" ? "\n\nAvoid: text, watermark." : ""}`);
    expect(sent.negative_prompt).toBe(place === "field" ? "text, watermark" : undefined);
  });

  it("returns both requested OpenAI-compatible image variants", async () => {
    const imageProfile = { ...profile, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body)).n).toBe(2);
      return new Response(JSON.stringify({
        id: "image-pair",
        data: [{ b64_json: "Zmlyc3Q=" }, { b64_json: "c2Vjb25k" }]
      }), { status: 200 });
    });
    const result = await callImageProvider(imageProfile, {
      prompt: "Two fictional panorama variants.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "high",
      outputFormat: "png",
      imageCount: 2
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(result.artifacts).toHaveLength(2);
    expect(result.artifacts.map((artifact) => artifact.source === "base64" ? artifact.base64 : "")).toEqual(["Zmlyc3Q=", "c2Vjb25k"]);
  });

  it("accepts an image response whose decoded artifact exceeds the generic JSON ceiling", async () => {
    const imageProfile = { ...profile, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const base64 = Buffer.alloc(MAX_PROVIDER_JSON_RESPONSE_BYTES + 1).toString("base64");
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      id: "large-image",
      data: [{ b64_json: base64 }]
    }), { status: 200 }));

    const result = await callImageProvider(imageProfile, {
      prompt: "A large fictional panorama.",
      size: "2048x2048",
      aspectRatio: "1:1",
      quality: "high",
      outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch));

    expect(result.base64).toHaveLength(base64.length);
  });

  it("rejects image provider responses beyond the image-specific ceiling", async () => {
    const imageProfile = { ...profile, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const fetcher = vi.fn(async () => new Response("{}", {
      status: 200,
      headers: { "content-length": String(MAX_IMAGE_PROVIDER_RESPONSE_BYTES + 1) }
    }));

    await expect(callImageProvider(imageProfile, {
      prompt: "An oversized fictional panorama.",
      size: "2048x2048",
      aspectRatio: "1:1",
      quality: "high",
      outputFormat: "png"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      code: "provider_response_too_large",
      limitBytes: MAX_IMAGE_PROVIDER_RESPONSE_BYTES
    });
  });

  it("uses OpenRouter's dedicated image-model inventory", async () => {
    const imageProfile = { ...profile, providerType: "openrouter" as const, baseUrl: "https://openrouter.ai/api/v1" };
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url) === "https://openrouter.ai/api/v1/images/models") {
        return new Response(JSON.stringify({ data: [
          {
            id: "synthetic/image-model",
            name: "Synthetic Image Model",
            architecture: { output_modalities: ["image"] },
            endpoints: "/api/v1/images/models/synthetic/image-model/endpoints"
          },
          { id: "synthetic/text-model", name: "Synthetic Text Model", architecture: { output_modalities: ["text"] } }
        ] }), { status: 200 });
      }
      expect(String(url)).toBe("https://openrouter.ai/api/v1/images/models/synthetic/image-model/endpoints");
      return new Response(JSON.stringify({ endpoints: [{
        provider_name: "Synthetic Images",
        pricing: [{ billable: "output_image", unit: "image", cost_usd: 0.04 }]
      }] }), { status: 200 });
    });
    expect(await discoverImageModels(imageProfile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([{
      id: "synthetic/image-model",
      displayName: "Synthetic Image Model",
      loaded: true,
      instanceId: "synthetic/image-model",
      contextLength: 0,
      pricing: {
        category: "image",
        entries: [{ billable: "output_image", unit: "image", costUsd: 0.04, provider: "Synthetic Images" }]
      }
    }]);
  });

  it("distinguishes oMLX vision-language input from image output and embedding output", async () => {
    const target = { ...profile, providerType: "openai_compatible" as const };
    const transport = createTestProviderTransport(async () => Response.json({ data: [
      { id: "vision", model_type: "vlm" }, { id: "encoder", model_type: "embedding" }
    ] }));
    expect(await discoverImageModels(target, transport)).toEqual([]);
    expect((await discoverModels(target, transport)).map(row => [row.id, row.textOutputUnsupported]))
      .toEqual([["vision", undefined], ["encoder", true]]);
  });

  it("honors explicit image generation support over a generic model type", async () => {
    const transport = createTestProviderTransport(async () => Response.json({ models: [
      { id: "multimodal", type: "llm", supports_image_generation: true },
      { id: "text", type: "llm" }
    ] }));
    expect((await discoverImageModels(profile, transport)).map(row => row.id)).toEqual(["multimodal"]);
  });

  it("filters LM Studio image inventories using advertised output modalities", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      models: [
        { key: "text-model", display_name: "Text Model", architecture: { output_modalities: ["text"] } },
        { key: "image-model", display_name: "Image Model", architecture: { output_modalities: ["image"] } },
        { key: "embedding-model", display_name: "Embedding Model", capabilities: { outputs: ["embeddings"] } }
      ]
    }), { status: 200 }));
    expect(await discoverImageModels(profile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([{
      id: "image-model",
      displayName: "Image Model",
      loaded: false,
      instanceId: "image-model",
      contextLength: 0
    }]);
  });

  it("recognizes image model families when a compatible endpoint omits modality metadata", async () => {
    const imageProfile = { ...profile, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({
      data: [
        { id: "vendor/chat-model" },
        { id: "vendor/flux-image-v2" },
        { id: "vendor/text-embedding-model" }
      ]
    }), { status: 200 }));
    expect(await discoverImageModels(imageProfile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([{
      id: "vendor/flux-image-v2",
      displayName: "vendor/flux-image-v2",
      loaded: false,
      instanceId: "vendor/flux-image-v2",
      contextLength: 0
    }]);
  });

  it("lists the image models of a server that names what each model can do", async () => {
    // The rows of mlx-serve: a loaded model has no `modality`, and a chat model that sees pictures is no image model.
    const target = { ...profile, providerType: "openai_compatible" as const };
    const row = (id: string, capabilities: string[], more: object = {}) => ({ id, object: "model", owned_by: "mlx-serve", loaded: false, state: "unloaded", capabilities, ...more });
    const transport = createTestProviderTransport(async () => Response.json({ object: "list", data: [
      row("Qwen3.5-9B-4bit", ["chat", "tool_use", "streaming", "json_schema", "vision"], { input_modalities: ["text", "image"] }),
      row("bge-small", ["embeddings"]),
      row("FLUX.2-klein-4B-4bit", ["image"], { loaded: true, state: "ready", input_modalities: ["text"] }),
      row("Krea-3-Turbo-8bit", ["image"], { modality: "image" }),
      row("LTX-2.3", ["video"], { modality: "video" })
    ] }));
    expect((await discoverImageModels(target, transport)).map(({ id, loaded }) => [id, loaded]))
      .toEqual([["FLUX.2-klein-4B-4bit", true], ["Krea-3-Turbo-8bit", false]]);
  });

  it("finds the image models of llama-swap by their ID, their name or what the operator configured", async () => {
    const target = { ...profile, providerType: "openai_compatible" as const };
    const row = (id: string, more: object = {}) => ({ id, object: "model", created: 1, owned_by: "llama-swap", status: { value: "unloaded" }, meta: { llamaswap: { type: "model" } }, ...more });
    const transport = createTestProviderTransport(async () => Response.json({ object: "list", data: [
      row("writer", { name: "Qwen3.5 9B", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"], modality: "text+image->text" }, capabilities: { vision: true } }),
      row("flux2-klein", { status: { value: "loaded" } }),
      row("fast-pictures", { name: "Krea 3 Turbo" }),
      row("house", { architecture: { input_modalities: ["text"], output_modalities: ["image"], modality: "text->image" }, capabilities: { image_generation: true } }),
      row("plain-chat")
    ] }));
    expect((await discoverImageModels(target, transport)).map(({ id, displayName, loaded }) => [id, displayName, loaded]))
      .toEqual([["flux2-klein", "flux2-klein", true], ["fast-pictures", "Krea 3 Turbo", false], ["house", "house", false]]);
  });

  it("does not hide a model that says nothing because the others say that they write text", async () => {
    const target = { ...profile, providerType: "openai_compatible" as const };
    const transport = createTestProviderTransport(async () => Response.json({ data: [{ id: "writer", type: "llm" }, { id: "house-renderer" }] }));
    expect((await discoverImageModels(target, transport)).map((model) => model.id)).toEqual(["house-renderer"]);
  });

  it.each([[403, "model_list_forbidden"], [404, "model_list_not_found"]])("says that the list of image models is missing (HTTP %i)", async (status, code) => {
    const transport = createTestProviderTransport(async () => new Response("private", { status }));
    await expect(discoverImageModels({ ...profile, providerType: "openai_compatible" }, transport)).rejects.toMatchObject({ code });
  });

  it("preserves opaque compatible inventories when the endpoint exposes no capability signal", async () => {
    const imageProfile = { ...profile, providerType: "openai_compatible" as const, baseUrl: "http://images.test" };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: "vendor/custom-renderer" }] }), { status: 200 }));
    expect(await discoverImageModels(imageProfile, createTestProviderTransport(fetcher as typeof fetch))).toHaveLength(1);
  });

  it.each(["openai_compatible", "lmstudio"] as const)("filters %s Chronicle choices before normalizing the inventory", async providerType => {
    const rows = [
      { id: "vision", model_type: "vlm" },
      { id: "chat", type: "llm" },
      null,
      { id: "text-only", output_modalities: ["text"] },
      { id: "vision-alias", model_type: "vision_language" },
      { id: "local", type: "local", model_type: "vlm", output_modalities: [] },
      { id: "encoder", model_type: "embedding" },
      { id: "mixed", architecture: { output_modalities: ["text", "embeddings"] } },
      { id: "renderer", capabilities: { outputs: ["image"] } },
      { id: "unknown", model_type: "future" },
      { id: "chat-by-name-only" }
    ];
    const transport = createTestProviderTransport(async () => Response.json({ data: rows }));
    const discover = async () => (await discoverEmbeddingModels({ ...profile, providerType }, transport)).map(item => item.id);
    expect(await discover()).toEqual(["encoder", "mixed", "unknown", "chat-by-name-only"]);
    rows.splice(2);
    expect(await discover()).toEqual([]);
  });

  it("does not offer Manifest text routing in an empty Chronicle inventory", async () => {
    const transport = createTestProviderTransport(async () => Response.json({ data: [
      { id: "chat", capabilities: { output_modalities: ["text"] } }
    ] }));
    expect(await discoverEmbeddingModels({ ...profile, providerType: "manifest" }, transport)).toEqual([]);
  });

  it("uses OpenRouter's dedicated embedding-model inventory", async () => {
    const embeddingProfile = { ...profile, providerType: "openrouter" as const, baseUrl: "https://openrouter.ai/api/v1" };
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://openrouter.ai/api/v1/embeddings/models");
      return new Response(JSON.stringify({
        data: [{
          id: "openai/text-embedding-3-small",
          name: "Text Embedding 3 Small",
          context_length: 8192,
          architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] }
        }]
      }), { status: 200 });
    });
    expect(await discoverEmbeddingModels(embeddingProfile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([{
      id: "openai/text-embedding-3-small",
      displayName: "Text Embedding 3 Small",
      loaded: true,
      instanceId: "openai/text-embedding-3-small",
      contextLength: 8192
    }]);
  });

  it("handles unparseable JSON in a failed provider response", async () => {
    const fetcher = vi.fn(async () => {
      return new Response("Internal Server Error - Invalid JSON [", {
        status: 500,
        statusText: "Internal Server Error"
      });
    });

    let thrownError: unknown;
    try {
      await callTextProvider(profile, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch));
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toBeInstanceOf(Error);
    expect((thrownError as Error).message).toContain("HTTP 500");
    expect((thrownError as Error).message).not.toContain("Invalid JSON");
    expect((thrownError as any).statusCode).toBe(500);
  });

  it("rejects oversized generic JSON responses with a safe permanent error", async () => {
    let cancellations = 0;
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        cancellations += 1;
      }
    }), {
      status: 200,
      headers: { "content-length": String(MAX_PROVIDER_JSON_RESPONSE_BYTES + 1) }
    }));

    await expect(callTextProvider(
      profile,
      { systemPrompt: "system", input: "input" },
      createTestProviderTransport(fetcher as typeof fetch)
    )).rejects.toMatchObject({
      code: "provider_response_too_large",
      permanent: true,
      statusCode: 502
    });
    expect(cancellations).toBe(2);
  });

  it("bounds response-format fallback inspection and does not retry an oversized error response", async () => {
    let cancelled = false;
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"error":"response_format is unsupported"}'));
      },
      cancel() {
        cancelled = true;
      }
    }), {
      status: 400,
      headers: { "content-length": String(MAX_PROVIDER_JSON_RESPONSE_BYTES + 1) }
    }));
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };

    await expect(callTextProvider(openAiProfile, {
      systemPrompt: "system",
      input: "input"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      code: "provider_response_too_large",
      limitBytes: MAX_PROVIDER_JSON_RESPONSE_BYTES
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(cancelled).toBe(true);
  });

  it("returns the exact fallback body that produced an OpenAI-compatible result", async () => {
    const sentBodies: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBodies.push(String(init?.body));
      if (sentBodies.length === 1) {
        return new Response(JSON.stringify({ error: { message: "response_format is unsupported" } }), { status: 400 });
      }
      return new Response(JSON.stringify({
        id: "fallback-response",
        choices: [{ message: { content: "{}" }, finish_reason: "stop" }],
        usage: {}
      }), { status: 200 });
    });
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };

    const result = await callTextProvider(openAiProfile, {
      systemPrompt: "private canary system",
      input: "private canary input"
    }, createTestProviderTransport(fetcher as typeof fetch));

    expect(sentBodies).toHaveLength(2);
    expect(JSON.parse(sentBodies[0]!).response_format).toEqual({ type: "json_object" });
    expect(JSON.parse(sentBodies[1]!).response_format).toBeUndefined();
    expect(result.preparedRequest).toEqual({
      body: sentBodies[1],
      payloadHash: expect.any(String)
    });
  });

  it("preserves provider destination denials through the public text adapter", async () => {
    const transport = createProviderTransport({
      policy: {
        async approve() {
          throw new ProviderDestinationNotAllowedError("address");
        }
      }
    });

    await expect(callTextProvider(
      profile,
      { systemPrompt: "system", input: "input" },
      transport
    )).rejects.toMatchObject({
      code: "PROVIDER_DESTINATION_NOT_ALLOWED",
      stage: "address",
      permanent: true,
      retryable: false
    });
  });

  it("sets stream: true when onChunk callback is supplied to callTextProvider", async () => {
    const streamChunks: string[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body));
      expect(body.stream).toBe(true);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\n'));
          controller.close();
        }
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" }
      });
    });
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };
    const result = await callTextProvider(openAiProfile, {
      systemPrompt: "system",
      input: "input",
      onChunk: (_delta, accumulated) => { streamChunks.push(accumulated); }
    }, createTestProviderTransport(fetcher as typeof fetch));
    expect(streamChunks).toEqual(["Hello", "Hello world"]);
    expect(result.content).toBe("Hello world");
    expect(result.preparedRequest).toEqual({
      body: expect.stringContaining('"stream":true'),
      payloadHash: expect.any(String)
    });
  });

  describe("Chat Completions refusals without a response contract", () => {
    const chatProfiles = [
      ["OpenAI-compatible", { ...profile, providerType: "openai_compatible", baseUrl: "https://compatible.test/v1" }],
      ["OpenRouter", { ...profile, providerType: "openrouter", baseUrl: "https://openrouter.test/api/v1" }],
      ["Manifest", { ...profile, providerType: "manifest", baseUrl: "https://manifest.test/v1" }]
    ] as const satisfies readonly (readonly [string, TextProviderProfile])[];
    const usage = { prompt_tokens: 40, completion_tokens: 3, total_tokens: 43 };
    const whole = (choice: Record<string, unknown>) => async () => Response.json({ id: "chat-refused", model: "returned-model", choices: [choice], usage });
    const streamed = (...events: Record<string, unknown>[]) => async () => new Response(
      [...events.map((event) => `data: ${JSON.stringify({ id: "chat-refused", model: "returned-model", ...event })}\n\n`), "data: [DONE]\n\n"].join(""),
      { headers: { "content-type": "text/event-stream" } });
    const refusal = { message: "The provider refused the request.", routeFailureReason: "refusal", diagnosticCode: "provider_refusal",
      responseId: "chat-refused", observedUsage: { inputTokens: 40, outputTokens: 3 } };

    it.each(chatProfiles)("fails a whole %s answer with a message refusal or a content filter, in one request", async (_name, chatProfile) => {
      for (const choice of [
        { message: { role: "assistant", content: null, refusal: "I can't help with that." }, finish_reason: "stop" },
        { message: { role: "assistant", content: "" }, finish_reason: "content_filter" }
      ]) {
        const fetcher = vi.fn(whole(choice));
        await expect(callTextProvider(chatProfile, { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch)))
          .rejects.toMatchObject({ ...refusal, partialContent: "" });
        expect(fetcher).toHaveBeenCalledOnce();
      }
    });

    it.each(chatProfiles)("fails a streamed %s answer with a delta refusal or a content filter, and keeps the text already shown", async (_name, chatProfile) => {
      for (const events of [
        [{ choices: [{ delta: { role: "assistant", refusal: "I can't" } }] }, { choices: [{ delta: { refusal: " help with that." }, finish_reason: "stop" }] }],
        [{ choices: [{ delta: { role: "assistant", content: "{\"narration\":\"The door" } }] }, { choices: [{ delta: {}, finish_reason: "content_filter" }] }]
      ] as Record<string, unknown>[][]) {
        const fetcher = vi.fn(streamed(...events, { choices: [], usage }));
        const shown: string[] = [];
        const error = await callTextProvider(chatProfile, { systemPrompt: "system", input: "input", onChunk: (delta) => { shown.push(delta); } },
          createTestProviderTransport(fetcher as typeof fetch)).then(() => null, (caught: unknown) => caught);
        expect(error).toMatchObject({ ...refusal, partialContent: shown.join("") });
        expect(fetcher).toHaveBeenCalledOnce();
      }
    });

    it("fails an answer that has content but was stopped by the content filter, as the reference says content was omitted", async () => {
      const fetcher = vi.fn(whole({ message: { role: "assistant", content: "{\"narration\":\"The door opens\"}" }, finish_reason: "content_filter" }));
      await expect(callTextProvider(chatProfiles[0][1], { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch)))
        .rejects.toMatchObject(refusal);
    });

    it.each<[string, { message: Record<string, unknown>; finish_reason: string }]>([
      ["a null refusal", { message: { role: "assistant", content: "{}", refusal: null }, finish_reason: "stop" }],
      ["no refusal field", { message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
      ["an empty refusal", { message: { role: "assistant", content: "{}", refusal: "" }, finish_reason: "stop" }],
      ...["eos_token", "stop_sequence", "abort", "recitation", "end_turn"].map((reason): [string, { message: Record<string, unknown>; finish_reason: string }] =>
        [`the finish reason ${reason}`, { message: { role: "assistant", content: "{}" }, finish_reason: reason }])
    ])("returns a whole answer with %s", async (_label, choice) => {
      const result = await callTextProvider(chatProfiles[0][1], { systemPrompt: "system", input: "input" },
        createTestProviderTransport(whole(choice) as typeof fetch));
      expect(result).toMatchObject({ content: "{}", finishReason: choice.finish_reason });
    });

    it.each(chatProfiles)("returns a streamed %s answer whose chunks carry a null or empty refusal", async (_name, chatProfile) => {
      const fetcher = streamed(
        { choices: [{ delta: { role: "assistant", content: "{", refusal: null } }] },
        { choices: [{ delta: { content: "}", refusal: "" }, finish_reason: "stop" }] }
      );
      await expect(callTextProvider(chatProfile, { systemPrompt: "system", input: "input", onChunk: () => undefined },
        createTestProviderTransport(fetcher as typeof fetch))).resolves.toMatchObject({ content: "{}", finishReason: "stop" });
    });

    it("fails a refusal in the answer to the request sent again without response_format", async () => {
      const sentBodies: string[] = [];
      const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
        sentBodies.push(String(init?.body));
        return sentBodies.length === 1
          ? new Response(JSON.stringify({ error: { message: "response_format is unsupported" } }), { status: 400 })
          : whole({ message: { role: "assistant", content: null, refusal: "I can't help with that." }, finish_reason: "stop" })();
      });
      await expect(callTextProvider(chatProfiles[0][1], { systemPrompt: "system", input: "input" }, createTestProviderTransport(fetcher as typeof fetch)))
        .rejects.toMatchObject(refusal);
      expect(sentBodies).toHaveLength(2);
      expect(JSON.parse(sentBodies[1]!).response_format).toBeUndefined();
    });
  });

  describe("cached prompt tokens", () => {
    const openAiProfile: TextProviderProfile = { ...profile, providerType: "openai_compatible", baseUrl: "https://api.openai.com/v1" };
    const request = { systemPrompt: "system", input: "input" };
    const usage = (details?: unknown) => ({ prompt_tokens: 100, completion_tokens: 5, total_tokens: 105, ...(details === undefined ? {} : { prompt_tokens_details: details }) });
    const call = (reported: unknown) => callTextProvider(openAiProfile, request, createTestProviderTransport(
      (async () => Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: reported })) as typeof fetch));

    it.each(["openai_compatible", "openrouter"] as const)("retains partial usage and charges from %s HTTP errors", async providerType => {
      const body = { error: { type: "invalid_request_error" }, usage: { prompt_tokens: 100, cost: 0.01 } };
      const transport = createTestProviderTransport(async () => Response.json(body, { status: 400 }));
      await expect(callTextProvider({ ...openAiProfile, providerType }, request, transport)).rejects.toMatchObject({
        statusCode: 400, observedUsage: { inputTokens: 100 }, observedReportedCost: { amount: "0.01", currency: "USD" }
      });
    });

    it.each(["100", null, false, -1, 3.2, 1e17, {}])("does not coerce invalid Chat counts (%j) or drop independent cost", async invalid => {
      const partial = { prompt_tokens: invalid, completion_tokens: 0, total_tokens: invalid, cost: "0.0625" };
      const frames = [{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }, { choices: [], usage: partial }]
        .map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("");
      const streamed = await callTextProvider(openAiProfile, { ...request, onChunk: () => undefined }, createTestProviderTransport(
        async () => new Response(frames, { headers: { "content-type": "text/event-stream" } })));
      for (const result of [await call(partial), streamed]) {
        expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0, totalTokens: 0 });
        expect(result.observedUsage).toEqual({ outputTokens: 0 });
        expect(result.reportedCost).toEqual({ amount: "0.0625", currency: "USD" });
      }
      const unreported = await call({ completion_tokens: invalid, cost: 0 });
      expect(unreported.usageReported).toBe(false);
      expect(unreported.observedUsage).toBeNull();
      expect(unreported.reportedCost).toEqual({ amount: "0", currency: "USD" });
    });

    it("reads cached prompt tokens from a JSON response", async () => {
      const result = await call(usage({ cached_tokens: 80 }));
      expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 80 });
      expect(result.observedUsage).toEqual(result.usage);
    });

    it("reads cached prompt tokens from a streamed response", async () => {
      const frames = [{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }, { choices: [], usage: usage({ cached_tokens: 80 }) }]
        .map((frame) => `data: ${JSON.stringify(frame)}

`).join("");
      const result = await callTextProvider(openAiProfile, { ...request, onChunk: () => undefined }, createTestProviderTransport(
        (async () => new Response(frames, { headers: { "content-type": "text/event-stream" } })) as typeof fetch));
      expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 80 });
      expect(result.observedUsage).toEqual(result.usage);
    });

    it("keeps a reported zero", async () => {
      const result = await call(usage({ cached_tokens: 0, cache_write_tokens: 0 }));
      expect(result.usage.cachedInputTokens).toBe(0);
      expect(result.observedUsage?.cachedInputTokens).toBe(0);
      expect(result.usage.cacheWriteInputTokens).toBe(0);
      expect(result.observedUsage?.cacheWriteInputTokens).toBe(0);
    });

    // OpenRouter reports cache writes for models with explicit caching. Both counts are already part of prompt_tokens.
    it("records OpenRouter cache writes without adding them to the input total", async () => {
      const openRouterProfile: TextProviderProfile = { ...profile, providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
      const reported = usage({ cached_tokens: 0, cache_write_tokens: 90 });
      const json = await callTextProvider(openRouterProfile, request, createTestProviderTransport(
        (async () => Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: reported })) as typeof fetch));
      expect(json.usage).toEqual({ inputTokens: 100, outputTokens: 5, totalTokens: 105, cachedInputTokens: 0, cacheWriteInputTokens: 90 });
      expect(json.observedUsage).toEqual(json.usage);
      const frames = [{ choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] }, { choices: [], usage: reported }]
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("");
      const streamed = await callTextProvider(openRouterProfile, { ...request, onChunk: () => undefined }, createTestProviderTransport(
        (async () => new Response(frames, { headers: { "content-type": "text/event-stream" } })) as typeof fetch));
      expect(streamed.usage).toEqual(json.usage);
      expect(streamed.observedUsage).toEqual(json.usage);
    });

    it.each([undefined, null, {}, [], { cached_tokens: null }, { cached_tokens: -1 }, { cached_tokens: 1.5 }, { cached_tokens: "80" },
      { cache_write_tokens: null }, { cache_write_tokens: -1 }, { cache_write_tokens: 1.5 }, { cache_write_tokens: "80" }])(
      "omits the count when the provider reports %j", async (details) => {
        const result = await call(usage(details));
        expect(result.usage).not.toHaveProperty("cachedInputTokens");
        expect(result.usage).not.toHaveProperty("cacheWriteInputTokens");
        expect(result.observedUsage).toEqual({ inputTokens: 100, outputTokens: 5, totalTokens: 105 });
      });
  });

  describe("Campaign session headers", () => {
    const sessionKey = "a".repeat(64);
    const openRouter: TextProviderProfile = { ...profile, providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1" };
    async function sent(target: TextProviderProfile, request: Partial<ProviderRequest>) {
      const calls: { session: string | null; manifestSession: string | null; body: string }[] = [];
      const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
        if (init?.method !== "POST" || !/\/chat(\/completions)?$/.test(String(url))) {
          return Response.json({ models: [{ key: target.model, type: "llm", loaded_instances: [{ id: target.model, config: { context_length: 32_768 } }] }] });
        }
        calls.push({ session: new Headers(init.headers).get("x-session-id"), manifestSession: new Headers(init.headers).get("x-session-key"), body: String(init.body) });
        return Response.json({ choices: [{ message: { content: "{}" }, finish_reason: "stop" }], output: [{ type: "message", content: "{}" }] });
      };
      const result = await callTextProvider(target, { systemPrompt: "system", input: "input", ...request }, createTestProviderTransport(fetcher as typeof fetch));
      expect(calls).toHaveLength(1);
      return { ...calls[0]!, payloadHash: result.preparedRequest!.payloadHash };
    }

    it("scopes x-session-key to Manifest campaign requests without changing the prepared bytes", async () => {
      const gateway: TextProviderProfile = { ...openRouter, providerType: "manifest", baseUrl: "https://gateway.test/v1" };
      const campaign = await sent(gateway, { sessionKey });
      const standalone = await sent(gateway, {});
      expect(campaign).toMatchObject({ manifestSession: sessionKey, session: null, body: standalone.body, payloadHash: standalone.payloadHash });
      expect(standalone.manifestSession).toBeNull();
      expect((await sent(openRouter, { sessionKey })).manifestSession).toBeNull();
      expect((await sent({ ...gateway, providerType: "openai_compatible" }, { sessionKey })).manifestSession).toBeNull();
    });

    it("sends x-session-id to OpenRouter", async () => {
      expect((await sent(openRouter, { sessionKey })).session).toBe(sessionKey);
      expect((await sent(openRouter, {})).session).toBeNull();
    });

    it.each([
      ["a compatible endpoint", { ...openRouter, providerType: "openai_compatible", baseUrl: "https://api.openai.com/v1" }],
      ["OpenRouter configured as a compatible endpoint", { ...openRouter, providerType: "openai_compatible" }],
      ["LM Studio", { ...openRouter, providerType: "lmstudio", baseUrl: "http://127.0.0.1:1234" }],
      ["another host with the openrouter type", { ...openRouter, baseUrl: "https://proxy.test/api/v1" }],
      ["another port with the openrouter type", { ...openRouter, baseUrl: "https://openrouter.ai:8443/api/v1" }],
      ["plain HTTP with the openrouter type", { ...openRouter, baseUrl: "http://openrouter.ai/api/v1" }],
      ["a lookalike host with the openrouter type", { ...openRouter, baseUrl: "https://openrouter.ai.example.test/api/v1" }]
    ] as [string, TextProviderProfile][])("does not send it to %s", async (_name, target) => {
      expect((await sent(target, { sessionKey })).session).toBeNull();
    });

    it("leaves the body and payload hash unchanged", async () => {
      const [without, withSession] = [await sent(openRouter, { canonicalBudgeting: true }), await sent(openRouter, { canonicalBudgeting: true, sessionKey })];
      expect(withSession.body).toBe(without.body);
      expect(withSession.payloadHash).toBe(without.payloadHash);
    });
  });

  it("cancels oversized SSE responses and returns a safe typed failure", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_PROVIDER_SSE_RESPONSE_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      }
    });
    const fetcher = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    }));
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };

    await expect(callTextProvider(openAiProfile, {
      systemPrompt: "system",
      input: "input",
      onChunk: vi.fn()
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      code: "provider_response_too_large",
      permanent: true
    });
    expect(cancelled).toBe(true);
  });

  it("normalizes a post-header SSE body timeout as a provider transport failure", async () => {
    const bodyTimeout = Object.assign(new Error("Body Timeout Error"), {
      name: "AbortError",
      code: "UND_ERR_BODY_TIMEOUT"
    });
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        throw bodyTimeout;
      }
    }), {
      status: 200,
      headers: { "content-type": "text/event-stream" }
    }));
    const openAiProfile: TextProviderProfile = {
      ...profile,
      providerType: "openai_compatible",
      baseUrl: "https://api.openai.com/v1"
    };

    let thrownError: unknown;
    try {
      await callTextProvider(openAiProfile, {
        systemPrompt: "system",
        input: "input",
        onChunk: vi.fn()
      }, createTestProviderTransport(fetcher as typeof fetch));
    } catch (error) {
      thrownError = error;
    }

    expect(thrownError).toMatchObject({
      code: "provider_request_timeout",
      statusCode: 504
    });
    expect(providerTransportErrorDetails(thrownError)).toMatchObject({
      timedOut: true,
      transportCode: "UND_ERR_BODY_TIMEOUT",
      causeCategory: "timeout",
      causeMessage: "The provider request timed out.",
      operation: "story generation"
    });
  });

  it("submits a durable Sogni workflow with bearer auth and an idempotency key", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai/v1",
      model: "flux2",
      apiKey: "sogni-secret",
      configuration: { tokenType: "auto", pollIntervalMs: 3_000 }
    };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://api.sogni.ai/v1/creative-agent/workflows");
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sogni-secret");
      expect(new Headers(init?.headers).get("idempotency-key")).toBe("illustration-job-1:revision-1");
      const body = JSON.parse(String(init?.body));
      expect(body).toMatchObject({
        token_type: "auto",
        app_source: "infinite-quest-nexus",
        confirm_cost: true,
        input: {
          steps: [
            { id: "image1", toolName: "generate_image", arguments: { prompt: "A fictional moonlit citadel.", model: "flux2" } },
            { id: "image2", toolName: "generate_image", arguments: { prompt: "A fictional moonlit citadel.", model: "flux2" } }
          ]
        }
      });
      return new Response(JSON.stringify({ status: "success", data: { workflow: { workflowId: "wf_test-1", status: "queued" } } }), { status: 201 });
    });
    await expect(submitImageProvider(sogniProfile, {
      prompt: "A fictional moonlit citadel.",
      size: "1280x720",
      aspectRatio: "16:9",
      quality: "high",
      outputFormat: "png",
      imageCount: 2,
      idempotencyKey: "illustration-job-1:revision-1"
    }, createTestProviderTransport(fetcher as typeof fetch))).resolves.toEqual({
      mode: "pending",
      remoteJobId: "wf_test-1",
      pollAfterMs: 3_000,
      providerMetadata: { status: "queued" }
    });
  });

  it("polls and cancels Sogni workflows without forwarding credentials to artifact URLs", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url).endsWith("/cancel")) {
        expect(init?.method).toBe("POST");
        return new Response(JSON.stringify({ status: "success" }), { status: 200 });
      }
      return new Response(JSON.stringify({
        status: "success",
        data: {
          workflow: {
            workflowId: "wf_test-1",
            status: "completed",
            steps: [{ artifacts: [{ url: "https://artifacts.sogni.ai/signed/image.png", mimeType: "image/png" }] }],
            usage: { cost: 0.25, currency: "USD" }
          }
        }
      }), { status: 200 });
    });
    await expect(pollImageProvider(sogniProfile, { remoteJobId: "wf_test-1" }, createTestProviderTransport(fetcher as typeof fetch))).resolves.toMatchObject({
      status: "completed",
      artifacts: [{ source: "url", url: "https://artifacts.sogni.ai/signed/image.png", mimeType: "image/png" }],
      reportedCost: { amount: "0.25", currency: "USD" }
    });
    await expect(cancelImageProvider(sogniProfile, { remoteJobId: "wf_test-1" }, createTestProviderTransport(fetcher as typeof fetch))).resolves.toBeUndefined();
  });

  it("normalizes Sogni rate limits and honors Retry-After", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ status: "error", errorCode: 209, message: "Slow down" }), {
      status: 429,
      headers: { "retry-after": "4" }
    }));
    await expect(submitImageProvider(sogniProfile, {
      prompt: "A fictional vista.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "auto",
      outputFormat: "png",
      idempotencyKey: "illustration-job-2:revision-1"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      normalized: { code: "rate_limited:209", retryable: true, statusCode: 429, retryAfterMs: 4_000 }
    });
  });

  it("rejects oversized Sogni REST responses with a permanent safe failure", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("{}"));
      },
      cancel() {
        cancelled = true;
      }
    });
    const fetcher = vi.fn(async () => new Response(stream, {
      status: 200,
      headers: { "content-length": String(MAX_SOGNI_RESPONSE_BYTES + 1) }
    }));

    await expect(submitImageProvider(sogniProfile, {
      prompt: "A fictional vista.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "auto",
      outputFormat: "png",
      idempotencyKey: "illustration-job-3:revision-1"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      code: "provider_response_too_large",
      permanent: true,
      normalized: { retryable: false }
    });
    expect(cancelled).toBe(true);
  });

  it("normalizes a post-header Sogni body abort as a retryable timeout", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const bodyTimeout = Object.assign(new Error("Body Timeout Error"), {
      name: "AbortError",
      code: "UND_ERR_BODY_TIMEOUT"
    });
    const fetcher = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
      pull() {
        throw bodyTimeout;
      }
    }), { status: 201 }));

    await expect(submitImageProvider(sogniProfile, {
      prompt: "A fictional vista.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "auto",
      outputFormat: "png",
      idempotencyKey: "illustration-job-4:revision-1"
    }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({
      code: "provider_request_timeout",
      permanent: false,
      normalized: {
        code: "provider_request_timeout",
        retryable: true
      }
    });
  });

  it("preserves provider destination denials through Sogni submission as permanent", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const transport = createProviderTransport({
      policy: {
        async approve() {
          throw new ProviderDestinationNotAllowedError("address");
        }
      }
    });

    await expect(submitImageProvider(sogniProfile, {
      prompt: "A fictional vista.",
      size: "1024x1024",
      aspectRatio: "1:1",
      quality: "auto",
      outputFormat: "png",
      idempotencyKey: "illustration-job-4:revision-1"
    }, transport)).rejects.toMatchObject({
      code: "PROVIDER_DESTINATION_NOT_ALLOWED",
      stage: "address",
      permanent: true,
      retryable: false
    });
  });

  it("uses Sogni's media catalog and keeps image models only", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toBe("https://socket.sogni.ai/api/v1/models/list");
      return new Response(JSON.stringify([
        { id: "qwen-chat", name: "Qwen chat", SID: 1, media: "text" },
        { id: "flux2", name: "Flux 2", SID: 2, media: "image" },
        { id: "wan22", name: "Wan 2.2", SID: 3, media: "video" },
        { id: "unclassified", name: "Unclassified", SID: 4 }
      ]), { status: 200 });
    });
    expect(await discoverImageModels(sogniProfile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([
      { id: "flux2", displayName: "Flux 2", loaded: false, instanceId: "flux2", contextLength: 0 }
    ]);
  });

  it("uses Sogni's Supernet media catalog instead of the LLM-only REST catalog", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni",
      baseUrl: "https://api.sogni.ai/v1",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(String(url)).toBe("https://socket.sogni.ai/api/v1/models/list");
      expect(new Headers(init?.headers).get("authorization")).toBeNull();
      return new Response(JSON.stringify([
        { id: "z_image_turbo_bf16", name: "Z-Image Turbo", SID: 10, media: "image" },
        { id: "ace_step_1.5", name: "ACE-Step", SID: 11, media: "audio" }
      ]), { status: 200 });
    });
    expect(await discoverImageModels(sogniProfile, createTestProviderTransport(fetcher as typeof fetch))).toEqual([{
      id: "z_image_turbo_bf16",
      displayName: "Z-Image Turbo",
      loaded: false,
      instanceId: "z_image_turbo_bf16",
      contextLength: 0
    }]);
  });

  it("discovers Sogni SDK models only through the injected pinned transport", async () => {
    const sogniProfile: TextProviderProfile = {
      ...profile,
      providerType: "sogni_sdk",
      baseUrl: "https://api.sogni.ai/v1",
      model: "flux2",
      apiKey: "sogni-secret"
    };
    const fetch = vi.fn(async (_profile, _operation, url) => {
      const responses: Record<string, unknown> = {
        "https://socket.sogni.ai/api/v1/models/list": [
          { id: "qwen-chat", name: "Qwen chat", SID: 1, media: "text", tier: "text-tier" },
          { id: "flux2", name: "Flux 2", SID: 2, media: "image", tier: "image-tier" }
        ],
        "https://socket.sogni.ai/api/v1/status/network/fast/models": { "2": 7 },
        "https://socket.sogni.ai/api/v1/status/network/relaxed/models": { "2": 3 },
        "https://socket.sogni.ai/api/v2/models/tiers": {
          "image-tier": {
            steps: { min: 1, max: 20, step: 1, default: 8 },
            guidance: { min: 0, max: 10, decimals: 1, default: 3.5 },
            sampler: { allowed: ["Euler a"], default: "Euler a" },
            scheduler: { allowed: ["Normal"], default: "Normal" }
          }
        },
        "https://socket.sogni.ai/api/v1/size-presets/network/fast/model/flux2": [
          { id: "small", label: "Small", width: 512, height: 512, ratio: "1:1" }
        ]
      };
      expect(responses).toHaveProperty(url);
      return new Response(JSON.stringify(responses[url]), { status: 200 });
    });
    const transport: ProviderTransport = {
      fetch,
      validateSdkEndpoint: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined)
    };
    const secondClient = vi.fn(async () => {
      throw new Error("Sogni inventory created a second network client");
    });
    setSogniSdkClientFactoryForTests(secondClient as never);
    try {
      await expect(discoverImageModels(sogniProfile, transport)).resolves.toEqual([{
        id: "flux2",
        displayName: "Flux 2",
      loaded: true,
      instanceId: "flux2",
      contextLength: 0,
      workerCount: 7,
      workerAvailability: [
        expect.objectContaining({ type: "fast", workerCount: 7 }),
        expect.objectContaining({ type: "relaxed", workerCount: 3 })
      ],
      media: "image",
      imageOptions: expect.objectContaining({
        samplers: ["euler_a"],
        defaultSampler: "euler_a",
        schedulers: ["normal"],
        defaultScheduler: "normal",
        sizePresets: [expect.objectContaining({ id: "small" })]
      })
    }]);
    expect(transport.validateSdkEndpoint).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledTimes(5);
      expect(secondClient).not.toHaveBeenCalled();
    } finally {
      setSogniSdkClientFactoryForTests();
    }
  });
});


describe("Anthropic Messages", () => {
  const anthropic: TextProviderProfile = {
    ...profile, providerType: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-test-model", apiKey: "test-key"
  };
  const request = { systemPrompt: "system", input: "input" };
  const message = (fields: Record<string, unknown> = {}) => ({
    id: "msg_01", type: "message", role: "assistant", model: "claude-test-model-20260101",
    content: [{ type: "text", text: "{\"narration\":\"Done.\"}" }], stop_reason: "end_turn",
    usage: { input_tokens: 12, output_tokens: 7 }, ...fields
  });
  const answer = (body: unknown, init?: ResponseInit) => createTestProviderTransport((async () => Response.json(body, init)) as typeof fetch);

  it("completes a turn that is not streamed and sends no sampling setting", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(message(), { headers: { "request-id": "req_01" } }));
    const result = await callTextProvider(anthropic, request, createTestProviderTransport(fetcher as typeof fetch));

    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://api.anthropic.com/v1/messages");
    expect(init?.headers).toMatchObject({ "x-api-key": "test-key", "anthropic-version": "2026-10-21" });
    expect(init?.headers).not.toHaveProperty("authorization");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "claude-test-model", max_tokens: 4096, system: "system", messages: [{ role: "user", content: "input" }]
    });
    expect(result).toMatchObject({
      content: "{\"narration\":\"Done.\"}", responseId: "msg_01", finishReason: "end_turn", outputLimited: false,
      returnedModel: "claude-test-model", modelInstanceId: "claude-test-model-20260101", reportedCost: null,
      usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 }, usageReported: true
    });
    expect(result.usage).not.toHaveProperty("cachedInputTokens");
    expect(result.usage).not.toHaveProperty("cacheWriteInputTokens");
  });

  it("records a reported zero for cache reads and writes", async () => {
    const result = await callTextProvider(anthropic, request, answer(message({
      usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 5 }
    })));
    expect(result.usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 0, cacheWriteInputTokens: 0 });
  });

  it("accepts a base URL that already names the API version path", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(message()));
    await callTextProvider({ ...anthropic, baseUrl: "https://gateway.test/proxy/v1/" }, request, createTestProviderTransport(fetcher as typeof fetch));
    expect(String(fetcher.mock.calls[0]![0])).toBe("https://gateway.test/proxy/v1/messages");
  });

  it("counts tokens read from and written to the cache as input", async () => {
    const result = await callTextProvider(anthropic, request, answer(message({
      usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 5 }
    })));
    expect(result.usage).toEqual({ inputTokens: 1000, outputTokens: 5, totalTokens: 1005, cachedInputTokens: 900, cacheWriteInputTokens: 90 });
    expect(result.observedUsage).toEqual(result.usage);
  });

  describe("entered model prices", () => {
    // Test prices in US dollars per token: 3, 15, 0.30, 3.75 and 6 per million tokens.
    const price = { input: "0.000003", output: "0.000015", cacheRead: "0.0000003", cacheWrite5m: "0.00000375", cacheWrite1h: "0.000006" };
    const priced = (prices: Record<string, unknown>): TextProviderProfile => ({ ...anthropic, configuration: { modelPrices: prices } });
    const cached = message({ usage: { input_tokens: 10, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 5 } });

    it.each(["other-model", "claude-test-model-other"])("omits calculated charges for the unrelated model %s", async model => {
      const profile = priced({ "claude-test-model": price });
      const unpriced = await callTextProvider(profile, request, answer(message({ model })));
      expect(unpriced.reportedCost).toBeNull();
      expect(unpriced.returnedModel).toBe(model);
      const explicit = await callTextProvider(profile, request, answer(message({ model, usage: { ...message().usage, cost: 0.01 } })));
      expect(explicit.reportedCost).toEqual({ amount: "0.01", currency: "USD" });
      await expect(callTextProvider(profile, request, answer(message({ model, stop_reason: "refusal" }))))
        .rejects.not.toHaveProperty("observedReportedCost", expect.anything());
    });

    it("prices both reported Anthropic write lifetimes even when the request has no marker", async () => {
      const usage = { ...cached.usage, cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 30 } };
      const result = await callTextProvider(priced({ "claude-test-model": price }), request, answer(message({ usage })));
      expect(result.reportedCost).toEqual({ amount: "0.00078", currency: "USD" });
      expect(result.observedUsage).toEqual({ inputTokens: 1000, outputTokens: 5, totalTokens: 1005, cachedInputTokens: 900, cacheWriteInputTokens: 90 });
    });

    it("costs a call at the prices entered for its model, charging cache reads and writes apart from uncached input", async () => {
      const result = await callTextProvider(priced({ "claude-test-model": price }), { ...request, dialectRevision: 3 }, answer(cached));
      // 10 uncached input, 900 read, 90 written, 5 output: no input token is charged twice.
      expect(result.reportedCost).toEqual({ amount: "0.000915", currency: "USD" });
    });

    it("prefers reported lifetimes over the sent marker and accepts an absent aggregate", async () => {
      const usage = { input_tokens: 10, output_tokens: 5, cache_creation: { ephemeral_5m_input_tokens: 90, ephemeral_1h_input_tokens: 0 } };
      const profile = priced({ "claude-test-model": { input: price.input, output: price.output, cacheWrite5m: price.cacheWrite5m } });
      const result = await callTextProvider(profile, { ...request, dialectRevision: 3 }, answer(message({ usage })));
      expect(result.usage.cacheWriteInputTokens).toBe(90);
      expect(result.reportedCost).toEqual({ amount: "0.0004425", currency: "USD" });
      expect((await callTextProvider(profile, { ...request, dialectRevision: 3 }, answer(message({
        usage: { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 90 }
      })))).reportedCost).toBeNull();
    });

    it("does not infer a price from a missing marker, an unrelated rate or inconsistent usage", async () => {
      const profile = priced({ "claude-test-model": price });
      expect((await callTextProvider(profile, request, answer(cached))).reportedCost).toBeNull();
      const oldRate = { input: price.input, output: price.output, cacheRead: price.cacheRead, cacheWrite: "0.1" };
      expect((await callTextProvider(priced({ "claude-test-model": oldRate }), { ...request, dialectRevision: 3 }, answer(cached))).reportedCost).toBeNull();
      for (const cache_creation of [
        { ephemeral_5m_input_tokens: 89, ephemeral_1h_input_tokens: 0 },
        { ephemeral_5m_input_tokens: 90 },
        { ephemeral_5m_input_tokens: -10, ephemeral_1h_input_tokens: 100 },
        { ephemeral_5m_input_tokens: "90", ephemeral_1h_input_tokens: 0 }
      ]) {
        const response = message({ usage: { ...cached.usage, cache_creation } });
        expect((await callTextProvider(profile, { ...request, dialectRevision: 3 }, answer(response))).reportedCost).toBeNull();
      }
    });

    it("sends the same request with and without prices", async () => {
      const bodies: string[] = [];
      const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => { bodies.push(String(init?.body)); return Response.json(message()); }) as typeof fetch;
      await callTextProvider(anthropic, request, createTestProviderTransport(fetcher));
      await callTextProvider(priced({ "claude-test-model": price }), request, createTestProviderTransport(fetcher));
      expect(bodies[1]).toBe(bodies[0]);
    });

    it("shows no cost without a price for the model, or for a cache use the model has no price for", async () => {
      expect((await callTextProvider(priced({ "claude-other-model": price }), request, answer(cached))).reportedCost).toBeNull();
      expect((await callTextProvider(priced({ "claude-test-model": { input: price.input, output: price.output } }), request, answer(cached))).reportedCost).toBeNull();
      expect((await callTextProvider(priced({ "claude-test-model": { input: price.input, output: price.output } }), request, answer(message()))).reportedCost)
        .toEqual({ amount: "0.000141", currency: "USD" });
      expect((await callTextProvider(priced({ "claude-test-model": price }), request, answer(message({ usage: {} })))).reportedCost).toBeNull();
    });

    it.each([0, 0.1234])("prefers the Anthropic gateway's explicit charge %s on success and failure", async cost => {
      const profile = priced({ "claude-test-model": price });
      const charge = { amount: String(cost), currency: "USD" };
      const usage = { input_tokens: 10, output_tokens: 5, cost };
      expect((await callTextProvider(profile, request, answer(message({ usage })))).reportedCost).toEqual(charge);
      await expect(callTextProvider(profile, request, answer(message({ usage: { cost }, stop_reason: "refusal" }))))
        .rejects.toMatchObject({ observedReportedCost: charge });
    });

    it("keeps partial usage and a gateway charge on an Anthropic HTTP rejection", async () => {
      const profile = priced({ "claude-test-model": price });
      const body = { error: { type: "invalid_request_error" }, usage: { input_tokens: 100, cost: 0.01 } };
      await expect(callTextProvider(profile, request, answer(body, { status: 400 }))).rejects.toMatchObject({
        statusCode: 400, observedUsage: { inputTokens: 100 }, observedReportedCost: { amount: "0.01", currency: "USD" }
      });
    });

    it("keeps partial Anthropic counts without billing cache reads as a complete input", async () => {
      const profile = priced({ "claude-test-model": price });
      const usage = { output_tokens: 5, cache_read_input_tokens: 2 };
      const result = await callTextProvider(profile, request, answer(message({ usage })));
      expect(result.observedUsage).toEqual({ outputTokens: 5, cachedInputTokens: 2 });
      expect(result.reportedCost).toBeNull();
      const error = await callTextProvider(profile, request, answer(message({ usage, stop_reason: "refusal", content: [] })))
        .then(() => { throw new Error("Accepted a refusal"); }, cause => cause);
      expect(error.observedUsage).toEqual(result.observedUsage);
      expect(error.observedReportedCost).toBeUndefined();
    });

    it("costs a failed call by the usage it reported", async () => {
      await expect(callTextProvider(priced({ "claude-test-model": price }), request, answer(message({ stop_reason: "refusal", content: [] }))))
        .rejects.toMatchObject({ routeFailureReason: "refusal", observedReportedCost: { amount: "0.000141", currency: "USD" } });
    });

    it("leaves a provider that reports its own cost unaffected", async () => {
      const openrouter: TextProviderProfile = { ...profile, providerType: "openrouter", model: "vendor/model", configuration: { modelPrices: { "vendor/model": price } } };
      const reply = (usage: Record<string, unknown>) => createTestProviderTransport((async () => Response.json({
        id: "gen-1", choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, ...usage }
      })) as typeof fetch);
      expect((await callTextProvider(openrouter, request, reply({ cost: 0.0042 }))).reportedCost).toEqual({ amount: "0.0042", currency: "USD" });
      expect((await callTextProvider(openrouter, request, reply({}))).reportedCost).toBeNull();
    });
  });

  it("joins the text blocks and ignores the other blocks", async () => {
    const result = await callTextProvider(anthropic, request, answer(message({
      content: [{ type: "thinking", thinking: "private" }, { type: "text", text: "{\"a\":" }, { type: "text", text: "1}" }]
    })));
    expect(result.content).toBe("{\"a\":1}");
  });

  it.each(["max_tokens", "model_context_window_exceeded"])("reports %s as a response cut at the token limit", async (stop_reason) => {
    const result = await callTextProvider(anthropic, request, answer(message({ stop_reason })));
    expect(result).toMatchObject({ outputLimited: true, finishReason: stop_reason });
  });

  it("fails a refusal and keeps its usage", async () => {
    await expect(callTextProvider(anthropic, request, answer(message({ stop_reason: "refusal", content: [] }))))
      .rejects.toMatchObject({
        message: "The provider refused the request.", routeFailureReason: "refusal", diagnosticCode: "provider_refusal",
        providerResponseId: "msg_01", observedUsage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 }
      });
  });

  it("does not repeat an unrecognized Anthropic termination reason", async () => {
    await expect(callTextProvider(anthropic, request, answer(message({ stop_reason: "private prompt" }))))
      .rejects.toMatchObject({ statusCode: 502, message: "Provider stopped before the response completed." });
  });

  it.each(["pause_turn", "tool_use", ""])("fails a response that stopped with '%s' before it completed", async (stop_reason) => {
    await expect(callTextProvider(anthropic, request, answer(message({ stop_reason }))))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining("stopped before the response completed") });
  });

  it("reports a rate limit with the delay the provider asked for", async () => {
    const thrown = await callTextProvider(anthropic, request, answer(
      { type: "error", error: { type: "rate_limit_error", message: "Too many requests." }, request_id: "req_02" },
      { status: 429, headers: { "retry-after": "7" } })).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ProviderHttpError);
    expect(thrown).toMatchObject({
      statusCode: 429, retryAfterMs: 7_000, providerRequestId: "req_02",
      message: "Provider request failed, HTTP 429. The provider rate limit was reached. (rate_limit_error)"
    });
    expect(thrown).not.toHaveProperty("routeFailureReason");
  });

  it.each([[529, "overloaded_error"], [500, "api_error"], [504, "timeout_error"]])(
    "reports status %i as a provider that is unavailable", async (status, type) => {
      await expect(callTextProvider(anthropic, request, answer(
        { type: "error", error: { type, message: "Try again." } }, { status, headers: { "retry-after": "3", "request-id": "req_03" } })))
        .rejects.toMatchObject({ statusCode: status, retryAfterMs: 3_000, routeFailureReason: "provider_unavailable", providerRequestId: "req_03" });
    });

  it.each([[401, "authentication_error"], [404, "not_found_error"], [400, "invalid_request_error"]])(
    "reports status %i with a recognized provider reason", async (status, type) => {
      await expect(callTextProvider(anthropic, request, answer({ type: "error", error: { type, message: "Rejected." } }, { status })))
        .rejects.toMatchObject({ statusCode: status, retryAfterMs: null, message: expect.stringContaining(`(${type})`), providerFailure: { httpStatus: status } });
    });

  it("keeps the Anthropic request ID when the response body fails before a message ID is available", async () => {
    const transport = createTestProviderTransport(async () => new Response("{", { headers: { "request-id": "req_broken" } }));
    const failure = await callTextProvider(anthropic, request, transport).catch((error: unknown) => error);
    expect(failure).toMatchObject({ providerRequestId: "req_broken" });
    expect(failure).not.toHaveProperty("providerResponseId");
  });

  it("reports an error body that is not JSON", async () => {
    const transport = createTestProviderTransport((async () => new Response("upstream gateway failure", { status: 502 })) as typeof fetch);
    await expect(callTextProvider(anthropic, request, transport))
      .rejects.toMatchObject({ statusCode: 502, message: "Provider request failed, HTTP 502. The provider is temporarily unavailable." });
  });

  it("lists every page of the provider's models with their context windows", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => String(url).includes("after_id=")
      ? Response.json({ data: [{ id: "claude-b", display_name: "Claude B", max_input_tokens: 200_000, max_tokens: 64_000 }], has_more: false, last_id: "claude-b" })
      : Response.json({ data: [{ id: "claude-a", display_name: "Claude A", max_input_tokens: 1_000_000, max_tokens: 128_000 }, { display_name: "No id" }], has_more: true, last_id: "claude-a" }));
    const models = await discoverModels(anthropic, createTestProviderTransport(fetcher as typeof fetch));

    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([
      "https://api.anthropic.com/v1/models?limit=1000", "https://api.anthropic.com/v1/models?limit=1000&after_id=claude-a"
    ]);
    expect(fetcher.mock.calls[0]![1]?.headers).toMatchObject({ "x-api-key": "test-key", "anthropic-version": "2026-10-21" });
    expect(models).toEqual([
      { id: "claude-a", displayName: "Claude A", loaded: false, instanceId: "claude-a", contextLength: 1_000_000 },
      { id: "claude-b", displayName: "Claude B", loaded: false, instanceId: "claude-b", contextLength: 200_000 }
    ]);
  });

  it("is a text provider type only", () => {
    const input = { name: "Anthropic", providerType: "anthropic", baseUrl: "https://api.anthropic.com" };
    expect(providerProfileInputSchema.safeParse(input).success).toBe(true);
    for (const providerRole of ["image", "embedding"]) {
      expect(providerProfileInputSchema.safeParse({ ...input, providerRole }).success).toBe(false);
    }
  });
});

describe("OpenAI Responses", () => {
  const openAi: TextProviderProfile = {
    ...profile, providerType: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-test-model", apiKey: "test-key"
  };
  const request = { systemPrompt: "system", input: "input" };
  const reply = (fields: Record<string, unknown> = {}) => ({
    id: "resp_01", object: "response", status: "completed", model: "gpt-test-model-2026-01-01", error: null, incomplete_details: null,
    output: [
      { id: "rs_01", type: "reasoning", summary: [], encrypted_content: "opaque" },
      { id: "msg_01", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: "{\"narration\":\"Done.\"}", annotations: [] }] }
    ],
    usage: {
      input_tokens: 1000, input_tokens_details: { cached_tokens: 900, cache_write_tokens: 50 },
      output_tokens: 70, output_tokens_details: { reasoning_tokens: 60 }, total_tokens: 1070
    },
    ...fields
  });
  const answer = (body: unknown, init?: ResponseInit) => createTestProviderTransport((async () => Response.json(body, init)) as typeof fetch);

  it.each([
    ["invalid_request_error", undefined, { input_tokens: 100, cost: 0.01 }, { inputTokens: 100 }, "0.01"],
    ["invalid_prompt", "other-model", { output_tokens: 0, cost: 0 }, { outputTokens: 0 }, "0"],
    ["invalid_prompt", openAi.model, { input_tokens: 100, output_tokens: 2 }, { inputTokens: 100, outputTokens: 2, totalTokens: 102 }, "0.104"],
    ["invalid_request_error", "other-model", { input_tokens: 100, output_tokens: 2 }, { inputTokens: 100, outputTokens: 2, totalTokens: 102 }, null],
    ["invalid_prompt", undefined, { input_tokens: 100, output_tokens: 2 }, { inputTokens: 100, outputTokens: 2, totalTokens: 102 }, null]
  ] as const)("keeps HTTP 400 usage for %s with model %s and usage %j", async (code, model, usage, observed, amount) => {
    const priced = { ...openAi, configuration: { modelPrices: { [openAi.model]: { input: "0.001", output: "0.002" } } } };
    const transport = answer({ error: { code }, model, usage }, { status: 400, headers: { "x-request-id": "req_01" } });
    const error = await callTextProvider(priced, request, transport)
      .then(() => { throw new Error("Accepted an HTTP error"); }, cause => cause);
    expect(error).toMatchObject({ statusCode: 400, providerRequestId: "req_01", observedUsage: observed });
    if (code === "invalid_prompt") expect(error).toMatchObject({ code: "provider_invalid_prompt", retryable: false });
    expect(error.observedReportedCost ?? null).toEqual(amount === null ? null : { amount, currency: "USD" });
  });

  it("keeps partial input usage without turning missing output into free output or losing the turn", async () => {
    const priced = { ...openAi, configuration: { modelPrices: { [openAi.model]: { input: "0.001", output: "0.002" } } } };
    const result = await callTextProvider(priced, request, answer(reply({ model: openAi.model, usage: { input_tokens: 100 } })));
    expect(result.content).toBe('{"narration":"Done."}');
    expect(result.reportedCost).toBeNull();
    expect(result.observedUsage).toEqual({ inputTokens: 100 });
  });

  it.each([
    [{ output_tokens: 2 }, { outputTokens: 2 }, null],
    [{ input_tokens: "100", output_tokens: 2 }, { outputTokens: 2 }, null],
    [{ input_tokens: 100, output_tokens: -2 }, { inputTokens: 100 }, null],
    [{ input_tokens: 100, output_tokens: 2.3 }, { inputTokens: 100 }, null],
    [{ input_tokens: null, output_tokens: 0, total_tokens: 10 }, { outputTokens: 0, totalTokens: 10 }, null],
    [{ input_tokens: 0, output_tokens: 0 }, { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, "0"],
    [{ input_tokens: 100, input_tokens_details: { cached_tokens: 30, cache_write_tokens: 20 },
      output_tokens: 10, output_tokens_details: { reasoning_tokens: 6 } },
    { inputTokens: 100, outputTokens: 10, totalTokens: 110, cachedInputTokens: 30, cacheWriteInputTokens: 20 }, "0.125"],
    [{ input_tokens: 12, output_tokens: 5, input_tokens_details: { cached_tokens: "10" } },
      { inputTokens: 12, outputTokens: 5, totalTokens: 17 }, null],
    [{ input_tokens: 12, output_tokens: 5, total_tokens: 11 }, { inputTokens: 12, outputTokens: 5, totalTokens: 11 }, null],
    [{ input_tokens: 100, cost: "0.0042" }, { inputTokens: 100 }, "0.0042"]
  ] as const)("keeps actual counts and charges on streamed and whole completions and failures for %j", async (usage, observed, amount) => {
    const price = { input: "0.001", output: "0.002", cacheRead: "0.0005", cacheWrite: "0.002" };
    const priced = { ...openAi, configuration: { modelPrices: { [openAi.model]: price } } };
    const frame = (record: unknown) => "data: " + JSON.stringify(record) + "\n\n";
    const text = '{"narration":"Done."}';
    const expectedCost = amount === null ? null : { amount, currency: "USD" };
    for (const streaming of [false, true]) {
      for (const failed of [false, true]) {
        const status = failed ? "failed" : "completed";
        const response = reply({ model: openAi.model, usage, status, ...(failed ? { output: [] } : {}) });
        const body = (failed ? "" : frame({ type: "response.output_text.delta", item_id: "msg_01", output_index: 1, content_index: 0, delta: text }))
          + frame({ type: "response." + status, response });
        const transport = streaming ? createTestProviderTransport(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }))
          : answer(response);
        const task = callTextProvider(priced, { ...request, ...(streaming ? { onChunk: () => undefined } : {}) }, transport);
        if (failed) {
          const error = await task.then(() => { throw new Error("Accepted a failed response"); }, cause => cause);
          expect(error.observedUsage).toEqual(observed);
          expect(error.observedReportedCost ?? null).toEqual(expectedCost);
        } else {
          const result = await task;
          expect(result.content).toBe(text);
          expect(result.observedUsage).toEqual(observed);
          expect(result.reportedCost).toEqual(expectedCost);
        }
      }
    }
  });

  it("completes a turn that is not streamed, statelessly, with usage that includes cached and reasoning tokens", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(reply()));
    const result = await callTextProvider(openAi, request, createTestProviderTransport(fetcher as typeof fetch));

    const [url, init] = fetcher.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    expect(init?.headers).toMatchObject({ authorization: "Bearer test-key", "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "gpt-test-model", instructions: "system", input: [{ role: "user", content: "input" }], max_output_tokens: 4096, store: false
    });
    expect(result).toMatchObject({
      content: "{\"narration\":\"Done.\"}", responseId: "resp_01", finishReason: "completed", outputLimited: false,
      returnedModel: "gpt-test-model-2026-01-01", modelInstanceId: "gpt-test-model-2026-01-01", reportedCost: null, usageReported: true,
      rawMetadata: { model: "gpt-test-model-2026-01-01", status: "completed", reasoningTokens: 60 }
    });
    expect(result.usage).toEqual({ inputTokens: 1000, outputTokens: 70, totalTokens: 1070, cachedInputTokens: 900, cacheWriteInputTokens: 50 });
    expect(result.observedUsage).toEqual(result.usage);
  });

  it.each([
    ["gpt-4.1-mini", "gpt-4.1-mini-2025-04-14", true],
    ["gpt-4.1-2025-04-14", "gpt-4.1", false],
    ["gpt-4o", "gpt-4o-2024-08-06", true],
    ["gpt-4o", "gpt-4o-2024-11-20", false],
    ["gpt-5.4", "gpt-5.4-pro-2026-03-05", false],
    ["gpt-5.4-pro", "gpt-5.4-pro-2026-03-05", true],
    ["gpt-test-model", "gpt-test-model-2026-01-01", false]
  ] as const)("checks prices in the documented alias direction from %s to %s", async (model, returned, matches) => {
    const priced = { ...openAi, baseUrl: "https://api.openai.com/", model, configuration: { modelPrices: { [model]: { input: "0.01", output: "0.02" } } } };
    const result = await callTextProvider(priced, request, answer(reply({ model: returned, usage: { input_tokens: 12, output_tokens: 5 } })));
    expect(result.returnedModel).toBe(returned);
    expect(result.reportedCost).toEqual(matches ? { amount: "0.22", currency: "USD" } : null);
  });

  it.each(["gpt-4.1", "gpt-4.1-2025-04-14", "gpt-4.1-mini", "gpt-4.1-mini-2025-04-14", "gpt-4.1-gateway", undefined])(
    "preserves the served ID and only prices failed calls by the verified model (%s)", async (model) => {
      const priced = { ...openAi, model: "gpt-4.1", configuration: { modelPrices: { "gpt-4.1": { input: "0.01", output: "0.02" } } } };
      const response = reply({ model, status: "failed", output: [], usage: { input_tokens: 12, output_tokens: 5 } });
      for (const streaming of [false, true]) {
        const transport = streaming ? createTestProviderTransport(async () => new Response(
          "data: " + JSON.stringify({ type: "response.failed", response }) + "\n\n",
          { headers: { "content-type": "text/event-stream" } })) : answer(response);
        const error = await callTextProvider(priced, { ...request, ...(streaming ? { onChunk: vi.fn() } : {}) }, transport)
          .catch((failure: unknown) => failure);
        expect(error).toMatchObject({ returnedModel: model ?? null, observedUsage: { inputTokens: 12, outputTokens: 5 } });
        if (model === priced.model || model === "gpt-4.1-2025-04-14") {
          expect(error).toMatchObject({ observedReportedCost: { amount: "0.22", currency: "USD" } });
        } else expect(error).not.toHaveProperty("observedReportedCost");
        await transport.close();
      }
    });

  it("routes a campaign's turns to one prompt cache, and a repeat turn reads from it", async () => {
    const sent: Array<{ body: Record<string, unknown>; headers: unknown }> = [];
    const replies = [
      reply({ usage: { input_tokens: 1200, input_tokens_details: { cached_tokens: 0 }, output_tokens: 70, total_tokens: 1270 } }),
      reply({ usage: { input_tokens: 1250, input_tokens_details: { cached_tokens: 1152 }, output_tokens: 70, total_tokens: 1320 } }),
      reply()
    ];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push({ body: JSON.parse(String(init?.body)), headers: init?.headers });
      return Response.json(replies[sent.length - 1]);
    });
    const transport = createTestProviderTransport(fetcher as typeof fetch);
    const campaign = { promptCacheKey: "c".repeat(64), sessionKey: "a".repeat(64), canonicalBudgeting: true };
    await callTextProvider(openAi, { ...request, ...campaign }, transport);
    const repeat = await callTextProvider(openAi, { ...request, input: "input, next turn", ...campaign }, transport);
    await callTextProvider(openAi, request, transport);

    expect(sent.map(({ body }) => body.prompt_cache_key)).toEqual(["c".repeat(64), "c".repeat(64), undefined]);
    expect(repeat.usage).toEqual({ inputTokens: 1250, outputTokens: 70, totalTokens: 1320, cachedInputTokens: 1152 });
    // The OpenRouter session never reaches OpenAI.
    for (const { headers } of sent) expect(JSON.stringify(headers)).not.toContain("a".repeat(64));
  });

  it("sends the profile's temperature only to a model of a family that takes one", async () => {
    const bodies: Record<string, unknown>[] = [];
    const fetcher = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json(reply());
    });
    const transport = createTestProviderTransport(fetcher as typeof fetch);
    await callTextProvider({ ...openAi, model: "gpt-4o" }, request, transport);
    await callTextProvider({ ...openAi, model: "gpt-4o" }, { ...request, recoveryInput: "Return valid JSON.", rejectedResponse: "{broken" }, transport);
    await callTextProvider({ ...openAi, model: "o3-mini" }, request, transport);
    await callTextProvider({ ...openAi, model: "gpt-5.5" }, { ...request, recoveryInput: "Return valid JSON." }, transport);
    expect(bodies.map((body) => body.temperature)).toEqual([0.8, 0.2, undefined, undefined]);
    expect(bodies[1]!.input).toEqual([
      { role: "user", content: "input" }, { role: "assistant", content: "{broken" }, { role: "user", content: "Return valid JSON." }
    ]);
  });

  it("accepts a custom base URL with or without the version path", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(reply()));
    const transport = createTestProviderTransport(fetcher as typeof fetch);
    await callTextProvider({ ...openAi, baseUrl: "https://gateway.test/proxy/v1/" }, request, transport);
    await callTextProvider({ ...openAi, baseUrl: "https://gateway.test/proxy" }, request, transport);
    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://gateway.test/proxy/v1/responses", "https://gateway.test/proxy/v1/responses"]);
  });

  it("reports a response cut at the output limit", async () => {
    const result = await callTextProvider(openAi, request, answer(reply({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } })));
    expect(result).toMatchObject({ outputLimited: true, finishReason: "max_output_tokens", content: "{\"narration\":\"Done.\"}" });
  });

  it("fails a refusal, and a response stopped by the content filter, and keeps their usage", async () => {
    const refused = reply({ output: [{ id: "msg_01", type: "message", role: "assistant", content: [{ type: "refusal", refusal: "I can't help with that." }] }] });
    for (const body of [refused, reply({ status: "incomplete", incomplete_details: { reason: "content_filter" } })]) {
      await expect(callTextProvider(openAi, request, answer(body))).rejects.toMatchObject({
        message: "The provider refused the request.", routeFailureReason: "refusal", diagnosticCode: "provider_refusal",
        providerResponseId: "resp_01", observedUsage: { inputTokens: 1000, outputTokens: 70 }
      });
    }
  });

  it.each(["max_messages", "steered", "reasoning_deadline_exceeded", ""])("fails a response left incomplete for '%s'", async (reason) => {
    await expect(callTextProvider(openAi, request, answer(reply({ status: "incomplete", incomplete_details: reason ? { reason } : null }))))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining("stopped before the response completed (incomplete:") });
  });

  it.each([{ status: "private prompt" }, { status: "incomplete", incomplete_details: { reason: "private prompt" } }])(
    "keeps unrecognized OpenAI termination metadata out of the failure", async fields => {
      await expect(callTextProvider(openAi, request, answer(reply(fields))))
        .rejects.toMatchObject({ statusCode: 502, message: expect.not.stringContaining("private prompt") });
    });

  it.each(["in_progress", "queued", "cancelled", ""])("fails a response with status '%s'", async (status) => {
    await expect(callTextProvider(openAi, request, answer(reply({ status }))))
      .rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining("stopped before the response completed") });
  });

  it.each([["server_error", 500, "provider_unavailable"], ["rate_limit_exceeded", 429, undefined], ["invalid_prompt", 400, "unknown"]])(
    "fails a response that failed with '%s'", async (code, statusCode, routeFailureReason) => {
      const thrown = await callTextProvider(openAi, request, answer(reply({
        status: "failed", output: [], usage: null, error: { code, message: "The model failed to generate a response." }
      }))).catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(ProviderHttpError);
      expect(thrown).toMatchObject({ statusCode, message: code === "invalid_prompt" ? expect.stringMatching(/prompt/) : expect.stringContaining(`(${code})`), providerResponseId: "resp_01" });
      expect((thrown as { routeFailureReason?: string }).routeFailureReason).toBe(routeFailureReason);
      expect(thrown).not.toHaveProperty("observedUsage");
    });

  it("reports a rate limit with the delay the provider asked for", async () => {
    const thrown = await callTextProvider(openAi, request, answer(
      { error: { message: "Your request rate increased too quickly.", type: "rate_limit_error", param: null, code: "slow_down" } },
      { status: 429, headers: { "retry-after": "7", "x-request-id": "req_02" } })).catch((error: unknown) => error);
    expect(thrown).toBeInstanceOf(ProviderHttpError);
    expect(thrown).toMatchObject({
      statusCode: 429, retryAfterMs: 7_000, providerRequestId: "req_02",
      message: "Provider request failed, HTTP 429. The provider rate limit was reached. (rate_limit_error, slow_down)"
    });
    expect(thrown).not.toHaveProperty("routeFailureReason");
  });

  it.each([[503, "service_unavailable_error", "server_is_overloaded"], [500, "server_error", null]])(
    "reports status %i as a provider that is unavailable", async (status, type, code) => {
      await expect(callTextProvider(openAi, request, answer(
        { error: { message: "Try again.", type, param: null, code } }, { status, headers: { "retry-after": "3" } })))
        .rejects.toMatchObject({ statusCode: status, retryAfterMs: 3_000, routeFailureReason: "provider_unavailable" });
    });

  it.each([[401, "invalid_request_error", "invalid_api_key"], [404, "invalid_request_error", "model_not_found"], [400, "invalid_request_error", null]])(
    "reports status %i with a recognized provider reason", async (status, type, code) => {
      const thrown = await callTextProvider(openAi, request, answer({ error: { message: "Rejected.", type, param: null, code } }, { status }))
        .catch((error: unknown) => error);
      expect(thrown).toMatchObject({ statusCode: status, retryAfterMs: null, message: expect.stringContaining(`(${[type, code].filter(Boolean).join(", ")})`), providerFailure: { httpStatus: status } });
      expect(thrown).not.toHaveProperty("routeFailureReason");
    });

  it("reports an error body that is not JSON", async () => {
    const transport = createTestProviderTransport((async () => new Response("upstream gateway failure", { status: 502 })) as typeof fetch);
    await expect(callTextProvider(openAi, request, transport))
      .rejects.toMatchObject({ statusCode: 502, message: "Provider request failed, HTTP 502. The provider is temporarily unavailable." });
  });

  it("refuses a version 1 response contract", async () => {
    const fetcher = vi.fn();
    await expect(callTextProvider(openAi, { ...request, responseContract: { version: 1, mode: "json_object", operation: "story", streaming: false, forbidFormatFallback: true } } as never,
      createTestProviderTransport(fetcher as unknown as typeof fetch))).rejects.toThrow("This provider adapter does not support prepared response contracts.");
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("keeps discovery and execution on each profile's bearer key without routing overrides", async () => {
    const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) =>
      Response.json(String(url).endsWith("/models") ? { data: [{ id: openAi.model }] } : reply()));
    const transport = createTestProviderTransport(fetcher as typeof fetch);
    const configuration = { headers: { "OpenAI-Organization": "other-org", "OpenAI-Project": "other-project", "X-Custom": "ignored" } };
    try {
      for (const apiKey of ["project-a-key", "project-b-key"]) {
        const scoped = { ...openAi, apiKey, configuration };
        await discoverModels(scoped, transport);
        await callTextProvider(scoped, request, transport);
        expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual([openAi.baseUrl + "/models", openAi.baseUrl + "/responses"]);
        for (const [, init] of fetcher.mock.calls) {
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer " + apiKey);
          expect(headers.has("OpenAI-Organization")).toBe(false);
          expect(headers.has("OpenAI-Project")).toBe(false);
          expect(headers.has("X-Custom")).toBe(false);
        }
        fetcher.mockClear();
      }
    } finally { await transport.close(); }
  });

  it("lists the provider's models, which state no context window", async () => {
    const fetcher = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({ object: "list", data: [
      { id: "gpt-a", object: "model", created: 1_686_935_002, owned_by: "openai" },
      { id: "gpt-b", object: "model", created: 1_686_935_003, owned_by: "system", shutdown_date: null },
      { object: "model", created: 1, owned_by: "openai" }
    ] }));
    const models = await discoverModels(openAi, createTestProviderTransport(fetcher as typeof fetch));

    expect(fetcher.mock.calls.map(([url]) => String(url))).toEqual(["https://api.openai.com/v1/models"]);
    expect(fetcher.mock.calls[0]![1]?.headers).toMatchObject({ authorization: "Bearer test-key" });
    expect(models).toEqual([
      { id: "gpt-a", displayName: "gpt-a", loaded: false, instanceId: "gpt-a", contextLength: 0 },
      { id: "gpt-b", displayName: "gpt-b", loaded: false, instanceId: "gpt-b", contextLength: 0 }
    ]);
  });

  it.each(["openai", "openai_compatible"] as const)("keeps only explicit retirement and non-text evidence for %s", async providerType => {
    const fetcher = vi.fn(async () => Response.json({ object: "list", data: [
      { id: "custom-2026-12-31", shutdown_date: "2026-02-30" },
      { id: "retiring", shutdown_date: "2027-01-01", output_modalities: ["text", "audio"] },
      { id: "other", shutdown_date: "x".repeat(800), architecture: { output_modalities: ["image"] } },
      { id: "unknown", output_modalities: ["unknown"] }
    ] }));
    const models = await discoverModels({ ...openAi, providerType }, createTestProviderTransport(fetcher as typeof fetch));
    expect(models.map(({ id, shutdownDate, textOutputUnsupported }) => [id, shutdownDate, textOutputUnsupported])).toEqual([
      ["custom-2026-12-31", undefined, undefined], ["retiring", "2027-01-01", undefined],
      ["other", undefined, true], ["unknown", undefined, undefined]
    ]);
  });

  it("is a text provider type only", () => {
    const input = { name: "OpenAI", providerType: "openai", baseUrl: "https://api.openai.com/v1" };
    expect(providerProfileInputSchema.safeParse(input).success).toBe(true);
    for (const providerRole of ["image", "embedding"]) {
      expect(providerProfileInputSchema.safeParse({ ...input, providerRole }).success).toBe(false);
    }
  });
});

it("captures bounded failure evidence for compatible calls without a prepared contract", async () => {
  const fetcher = vi.fn(async () => new Response('{"error":{"code":429}}', { status: 429, headers: { "retry-after": "2" } }));
  await expect(callTextProvider({ ...profile, providerType: "openai_compatible" }, { systemPrompt: "private", input: "private", responseFormatFallback: "forbid" }, createTestProviderTransport(fetcher as typeof fetch))).rejects.toMatchObject({ providerFailure: { source: "http_error", httpStatus: 429, upstreamStatus: 429, successfulResponseStarted: false, retryAfterMs: 2000 } });
  expect(fetcher).toHaveBeenCalledTimes(1);
});
