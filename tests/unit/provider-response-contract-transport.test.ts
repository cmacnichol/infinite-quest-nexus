import { logger } from "../../packages/logger/src/index.js";
import { providerProfileInputSchema } from "../../packages/contracts/src/generation.js";
import { STORY_SYSTEM_PROMPT, STORY_MEMORY_PROMPT_PROTOCOL_VERSION, storyOutputEncodingContract } from "../../packages/contracts/src/story-prompt.js";
import { composeEffectiveStorySystemPrompt } from "../../packages/story-engine/src/effective-story-system-prompt.js";
import { buildStoryMemoryUserPrompt, buildStoryUserPrompt } from "../../packages/story-engine/src/prompt.js";
import { checkedStoryRequest } from "../../packages/story-engine/src/providers/text/prepared.js";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { manifestUpstreamHash } from "../../packages/contracts/src/text-response-format.js";
import { providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import {
  callTextProvider,
  createProviderTransport,
  providerTransportErrorDetails,
  type ProviderTransport,
  type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { serializeProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { makeStructuredOutputStory } from "../fixtures/generation-validation/structured-output-cases.js";
import { getProviderOutputSchemaV2, openAiOutputSchemaVersions, type ProviderOutputSchemaOperationV2 } from "../../packages/contracts/src/provider-output-schema.js";

const profile: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.example/api/v1", model: "requested/model",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8
};

function transport(fetcher: typeof fetch): ProviderTransport {
  return createProviderTransport({
    fetcher,
    policy: { async approve(url) { return { url, origin: url.origin, address: "127.0.0.1", family: 4, port: 443, servername: url.hostname }; } }
  });
}

function contract(mode: "json_object" | "json_schema", streaming = false): any {
  if (mode === "json_object") return { version: 1, mode, operation: "story", streaming, forbidFormatFallback: true };
  const schema = getProviderOutputSchema("story");
  return {
    version: 1, mode, operation: "story", streaming, forbidFormatFallback: true,
    schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
    providerRoutingSlugs: ["provider/region"], routeConfigHash: "b".repeat(64), adapterProtocol: "text-schema-adapter-v1"
  };
}

function trustedPresetContract(): any {
  const schema = getProviderOutputSchemaV2("story");
  return {
    version: 2, mode: "json_schema", admission: { mode: "json_schema", basis: "preset_trusted" },
    operation: "story", streaming: false, forbidFormatFallback: true,
    schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
    authority: { kind: "preset_trusted", routeBasisHash: "a".repeat(64), planHash: "b".repeat(64) }
  };
}

async function failure(mode: "json_object" | "json_schema", response: Response, request: Record<string, unknown> = {}) {
  const fetcher = vi.fn(async () => response);
  let error: any;
  try {
    await callTextProvider(profile, { systemPrompt: "private prompt", input: "private input", responseContract: contract(mode), ...request } as never, transport(fetcher as typeof fetch));
  } catch (caught) { error = caught; }
  return { error, fetcher };
}

function sse(chunks: string[], terminalError?: Error): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      if (terminalError) setTimeout(() => controller.error(terminalError), 0); else controller.close();
    }
  });
}

describe("Manifest gateway", () => {
  const manifest = { ...profile, providerType: "manifest" as const, model: "auto" };
  const request = { systemPrompt: "rules", input: "action" };

  it.each([
    ["M200", "provider_account_limit", "authentication", "manifest"],
    ["M302", "provider_model_unavailable", "model_unavailable", ""],
    ["M101", "provider_route_unavailable", "provider_unavailable", ""],
    ["M005", "provider_authentication_failed", "authentication", ""]
  ])("rejects the HTTP 200 gateway message %s without retaining assistant text", async (marker, code, reason, provider) => {
    const response = Response.json({ choices: [{ message: { content: `[🦚 Manifest ${marker}] mnfst_PRIVATE PRIVATE_PROMPT` } }] },
      { headers: provider ? { "X-Manifest-Provider": provider } : {} });
    const error = await callTextProvider(manifest, request,
      transport(async () => response)).catch(e => e);
    expect(error).toMatchObject({ code, retryable: false,
      providerFailure: { httpStatus: 200, reason, emittedOutput: false, rejection: { manifestCode: marker } } });
    expect(error.message).toContain(marker);
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it.each(["M302", "M200"])("recognizes split HTTP 200 %s without a routing header or any provisional answer", async marker => {
    const onChunk = vi.fn();
    const response = new Response(sse([" [", "🦚 Man", "ifest M", marker.slice(1), "] PRIVATE_PROMPT"].map(content =>
      "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n").concat("data: [DONE]\n\n")),
    { headers: { "content-type": "text/event-stream" } });
    const error = await callTextProvider(manifest, { ...request, onChunk }, transport(async () => response)).catch(e => e);
    expect(onChunk).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: marker === "M302" ? "provider_model_unavailable" : "provider_account_limit",
      providerFailure: { source: "sse_error", httpStatus: 200, emittedOutput: false, rejection: { manifestCode: marker } } });
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it.each([[true, true], [false, true], [true, false], [false, false]])(
    "keeps accounting on a blocked answer (stream %s, gateway header %s)", async (stream, blocked) => {
      const headers = new Headers();
      if (blocked) headers.set("X-Manifest-Provider", "manifest");
      const content = "[🦚 Manifest M200] PRIVATE";
      const usage = { prompt_tokens: 3, cost: "0.002" };
      const onChunk = vi.fn();
      const response = stream ? new Response(sse([
        'data: {"usage":{"cost":"0.002"},"choices":[]}\n\n',
        "data: " + JSON.stringify({ choices: [{ delta: { content } }], usage: { prompt_tokens: 3 } }) + "\n\ndata: [DONE]\n\n"
      ]), { headers }) : Response.json({ choices: [{ message: { content } }], usage }, { headers });
      if (stream) response.headers.set("content-type", "text/event-stream");
      await expect(callTextProvider(manifest, { ...request, ...(stream ? { onChunk } : {}) }, transport(async () => response)))
        .rejects.toMatchObject({ code: "provider_account_limit", observedUsage: { inputTokens: 3 },
          observedReportedCost: { amount: "0.002", currency: "USD" } });
      expect(onChunk).not.toHaveBeenCalled();
    });

  it("preserves the first structured Manifest error after visible output without replaying the stream", async () => {
    const onChunk = vi.fn();
    const response = new Response(sse([
      'data: {"choices":[{"delta":{"content":"partial"}}],"usage":{"cost":"0.0002"}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1}}\n\n',
      'data: {"error":{"code":"manifest_auth","message":"[🦚 Manifest M005] PRIVATE"}}\n\n',
      'data: {"choices":[{"delta":{"content":"PRIVATE"}}]}\n\ndata: [DONE]\n\n'
    ]), { headers: { "content-type": "text/event-stream" } });
    const error = await callTextProvider(manifest, { ...request, onChunk }, transport(async () => response)).catch(e => e);
    expect(onChunk).toHaveBeenCalledExactlyOnceWith("partial", "partial");
    expect(error).toMatchObject({ code: "provider_authentication_failed", retryable: false,
      observedReportedCost: { amount: "0.0002", currency: "USD" }, observedUsage: { inputTokens: 2, outputTokens: 1 },
      providerFailure: { source: "sse_error", httpStatus: 200, emittedOutput: true, rejection: { manifestCode: "M005" } } });
    expect(JSON.stringify(error) + error.message).not.toContain("PRIVATE");
  });

  it("delivers an ordinary bracketed stream intact once it diverges from the gateway prefix", async () => {
    const onChunk = vi.fn();
    const response = new Response(sse(["  [", "A", "] [🦚 Manifest M200]"].map(content =>
      "data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n").concat("data: [DONE]\n\n")),
    { headers: { "content-type": "text/event-stream" } });
    const result = await callTextProvider(manifest, { ...request, onChunk }, transport(async () => response));
    expect(result.content).toBe("[A] [🦚 Manifest M200]");
    expect(onChunk.mock.calls.map(([delta]) => delta).join("")).toBe("  [A] [🦚 Manifest M200]");
  });

  it("rejects a gateway spending block without retaining its assistant message", async () => {
    const response = Response.json({ choices: [{ message: { content: "Spending limit reached. Bearer canary-secret" } }] },
      { headers: { "X-Manifest-Provider": "Manifest" } });
    const error = await callTextProvider(manifest, request, transport(async () => response)).catch(e => e);
    expect(error).toMatchObject({ code: "provider_account_limit", retryable: false, returnedProviderRoute: "Manifest" });
    expect(error.message).toMatch(/Manifest.*spending limit/i);
    expect(JSON.stringify(error)).not.toContain("canary-secret");
  });

  it("fails a streamed block before any delivery and preserves the safe reason", async () => {
    const onChunk = vi.fn();
    const response = new Response(sse([
      'data: {"choices":[{"delta":{"content":"Spend"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"ing limit exceeded. private canary"}}]}\n\n',
      'data: [DONE]\n\n'
    ]), { headers: { "Content-Type": "text/event-stream", "X-Manifest-Provider": "manifest" } });
    const error = await callTextProvider(manifest, { ...request, onChunk },
      transport(async () => response)).catch(e => e);
    expect(onChunk).not.toHaveBeenCalled();
    expect(error).toMatchObject({ code: "provider_account_limit", returnedProviderRoute: "manifest" });
    expect(error.message).toMatch(/Manifest.*spending limit/i);
    expect(JSON.stringify(error)).not.toContain("private canary");
  });

  it.each([false, true])("prefers the gateway identity and records zero-based fallback diagnostics (stream %s)", async stream => {
    const headers = { "X-Manifest-Model": "vendor/served-v2", "X-Manifest-Provider": "openrouter",
      "X-Manifest-Tier": "simple", "X-Manifest-Fallback-From": "original",
      "X-Manifest-Fallback-Index": "0", "X-Manifest-Fallback-Exhausted": "false" };
    const data = { model: "auto", provider: "proxy", choices: [{ [stream ? "delta" : "message"]: { content: "answer" }, finish_reason: "stop" }] };
    const result = await callTextProvider(manifest, { ...request, ...(stream ? { onChunk: vi.fn() } : {}) }, transport(async () =>
      stream ? new Response("data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n", { headers: { ...headers, "content-type": "text/event-stream" } })
        : Response.json(data, { headers })));
    expect(result).toMatchObject({
      content: "answer", returnedModel: "vendor/served-v2", modelInstanceId: "vendor/served-v2", returnedProviderRoute: "openrouter",
      manifestRouting: { tier: "simple", fallbackFrom: "original", fallbackIndex: 0, fallbackExhausted: false },
      rawMetadata: { model: "vendor/served-v2", provider: "openrouter" }
    });
  });

  it.each([false, true])("prices the exact Manifest fallback route from its own inventory (stream %s)", async stream => {
    const headers = { "X-Manifest-Model": "vendor/served", "X-Manifest-Provider": "vendor", "X-Manifest-Fallback-From": "vendor/primary" };
    const usage = { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 };
    const data = { model: "vendor/primary", choices: [{ [stream ? "delta" : "message"]: { content: "answer" }, finish_reason: "stop" }] };
    const result = await callTextProvider(manifest, { ...request, ...(stream ? { onChunk: vi.fn() } : {}) }, transport(async url => {
      if (String(url).endsWith("/models?cost=true&capabilities=true")) return Response.json({ data: [
        { id: "vendor/primary", cost: { input: 5, output: 10 } },
        { id: "vendor/served", cost: { input: 0.1, output: 0.4 } }
      ] });
      return stream ? new Response("data: " + JSON.stringify(data) + "\n\ndata: " + JSON.stringify({ choices: [], usage }) + "\n\ndata: [DONE]\n\n",
        { headers: { ...headers, "content-type": "text/event-stream" } }) : Response.json({ ...data, usage }, { headers });
    }));
    expect(result.reportedCost).toEqual({ amount: "0.00002", currency: "USD" });
  });

  it.each([
    { name: "explicit charge", usage: { prompt_tokens: 1, completion_tokens: 2, cost: "0.005", currency: "EUR" }, cost: { amount: "0.005", currency: "EUR" } },
    { name: "explicit zero", usage: { cost: 0 }, cost: { amount: "0", currency: "USD" } },
    { name: "no usage", usage: undefined, cost: null },
    { name: "partial usage", usage: { completion_tokens: 1 }, cost: null },
    { name: "contradictory total", usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 9 }, cost: null },
    { name: "malformed cache", usage: { prompt_tokens: 1, completion_tokens: 2, prompt_tokens_details: { cached_tokens: -1 } }, cost: null }
  ])("skips Manifest price discovery for $name in a stream", async ({ usage, cost }) => {
    const fetcher = vi.fn(async () => new Response("data: " + JSON.stringify({
      choices: [{ delta: { content: "answer" }, finish_reason: "stop" }], usage
    }) + "\n\ndata: [DONE]\n\n", { headers: { "X-Manifest-Model": "vendor/model", "content-type": "text/event-stream" } }));
    const result = await callTextProvider(manifest, { ...request, onChunk: vi.fn() }, transport(fetcher));
    expect(result.reportedCost).toEqual(cost);
    expect(fetcher).toHaveBeenCalledTimes(1);
    if (!usage) expect(result).toMatchObject({ usageReported: false, observedUsage: null });
  });

  it.each([
    { name: "zero", served: "vendor/model", rows: [{ id: "vendor/model", cost: { input: 0, output: 0 } }], amount: "0" },
    { name: "missing header", served: undefined, rows: [{ id: "vendor/model", cost: { input: 1, output: 2 } }] },
    { name: "custom alias", served: "custom:11111111-1111-4111-8111-111111111111/model", rows: [{ id: "vendor/model", cost: { input: 1, output: 2 } }] },
    { name: "one rate", served: "vendor/model", rows: [{ id: "vendor/model", cost: { input: 1 } }] },
    { name: "ambiguous ID", served: "vendor/model", rows: [{ id: "vendor/model" }, { id: "vendor/model", cost: { input: 1, output: 2 } }] },
    { name: "inventory unavailable", served: "vendor/model", rows: null }
  ])("keeps the Manifest answer and never guesses a charge for $name", async ({ served, rows, amount }) => {
    const manual = { ...manifest, model: "vendor/model", configuration: { modelPrices: { "vendor/model": { input: "1", output: "2" } } } };
    const result = await callTextProvider(manual, request, transport(async url => {
      if (String(url).includes("/models?")) return rows ? Response.json({ data: rows }) : new Response(null, { status: 503 });
      return Response.json({ model: "vendor/model", usage: { prompt_tokens: 1, completion_tokens: 2 },
        choices: [{ message: { content: "answer" }, finish_reason: "stop" }] },
      { headers: served ? { "X-Manifest-Model": served } : {} });
    }));
    expect(result.content).toBe("answer");
    expect(result.reportedCost).toEqual(amount ? { amount, currency: "USD" } : null);
  });

  it("retains a Manifest stream charge before a separate final usage frame", async () => {
    const fetcher = vi.fn(async () => new Response(sse([
      'data: {"choices":[{"delta":{"content":"answer"},"finish_reason":"stop"}],"usage":{"cost":0.001}}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":80,"completion_tokens":30}}\n\n',
      'data: [DONE]\n\n'
    ]), { headers: { "X-Manifest-Model": "vendor/model", "content-type": "text/event-stream" } }));
    const result = await callTextProvider(manifest, { ...request, onChunk: vi.fn() }, transport(fetcher));
    expect(result.reportedCost).toEqual({ amount: "0.001", currency: "USD" });
    expect(result.observedUsage).toEqual({ inputTokens: 80, outputTokens: 30 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("allows a Manifest wire probe to observe usage without a second request", async () => {
    const fetcher = vi.fn(async () => Response.json({ usage: { prompt_tokens: 80, completion_tokens: 30 },
      choices: [{ message: { content: "answer" }, finish_reason: "stop" }] }, { headers: { "X-Manifest-Model": "vendor/model" } }));
    const result = await callTextProvider(manifest, { ...request, skipPriceLookup: true }, transport(fetcher));
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ reportedCost: null, observedUsage: { inputTokens: 80, outputTokens: 30 } });
  });

  it("ignores gateway headers from other provider types and discards malformed Manifest fields", async () => {
    const data = { model: "body/model", provider: "body", choices: [{ message: { content: "answer" } }] };
    const response = (provider: string) => Response.json(data, { headers: {
      "X-Manifest-Provider": provider, "X-Manifest-Model": "Bearer canary-secret", "X-Manifest-Fallback-Index": "-1",
      "X-Manifest-Tier": "Private prose", "X-Manifest-Fallback-From": "mnfst_canary", "X-Manifest-Fallback-Exhausted": "yes"
    } });
    for (const result of [
      await callTextProvider(profile, request, transport(async () => response("manifest"))),
      await callTextProvider(manifest, request, transport(async () => response("Bearer canary"))),
      await callTextProvider(manifest, request, transport(async () => Response.json(data)))
    ]) {
      expect(result).toMatchObject({ content: "answer", returnedModel: "body/model", returnedProviderRoute: "body" });
      expect(result).not.toHaveProperty("manifestRouting");
    }
  });
});

describe("prepared response-contract transport", () => {
  it.each([
    JSON.stringify({ error: { type: "invalid_request_error", message: 'Unimplemented keys: ["uniqueItems"] private prompt' } }),
    'Unimplemented keys: ["uniqueItems"]\r\nAuthorization: Bearer canary-key'
  ])("preserves a safe reason for rejected Chat schemas across wrapping", async body => {
    const { error } = await failure("json_schema", new Response(body, { status: 400, headers: { "x-request-id": "req_01" } }));
    expect(error.message).toContain("HTTP 400");
    expect(error.message).toContain("uniqueItems");
    expect(error.providerFailure).toMatchObject({ reason: "schema_invalid", rejection: { keyword: "uniqueItems" } });
    expect(error).toMatchObject({ responseId: null, providerRequestId: "req_01" });
    expect([error.message, error.cause.message, JSON.stringify(error.providerFailure)].join(" ")).not.toMatch(/private prompt|canary-key|Authorization/);
  });
  it.each(["lmstudio", "openai", "anthropic", "openai_compatible"] as const)("does not echo unrecognized %s error bodies", async providerType => {
    const fetcher = vi.fn(async () => new Response("<html>private prompt\r\nAuthorization: Bearer canary-key</html>", { status: 400 }));
    const error = await callTextProvider({ ...profile, providerType, apiKey: "canary-key" }, {
      systemPrompt: "private prompt", input: "private input", responseFormatFallback: "forbid"
    }, transport(fetcher as typeof fetch)).catch(cause => cause);
    expect(error.message).toBe("Provider request failed, HTTP 400. The provider rejected the request.");
    expect(JSON.stringify(error)).not.toMatch(/private prompt|canary-key|Authorization/);
  });

  it.each(["lmstudio", "openai", "anthropic", "openai_compatible"] as const)("keeps %s SSE reasons and status without upstream text", async providerType => {
    const errorData = { type: "invalid_request_error", code: "invalid_json_schema", message: "private input, Bearer canary-key" };
    const event = providerType === "openai" ? { ...errorData, type: "error" } : { type: "error", error: errorData };
    const fetcher = vi.fn(async () => new Response("data: " + JSON.stringify(event) + "\n\n", {
      headers: { "content-type": "text/event-stream" }
    }));
    const error = await callTextProvider({ ...profile, providerType, apiKey: "canary-key" }, {
      systemPrompt: "private prompt", input: "private input", onChunk: vi.fn()
    }, transport(fetcher as typeof fetch)).catch(cause => cause);
    expect(error.providerFailure).toMatchObject({ source: "sse_error", httpStatus: 200, rejection: { code: "invalid_json_schema" } });
    expect(error.message).toContain("invalid_json_schema");
    expect(error.message).not.toMatch(/private input|canary-key/);
  });

  it.each(["https://lm.example", "https://lm.example/api/v1"])("sends the exact structured request to LM Studio at %s", async (baseUrl) => {
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      expect(String(url)).toBe("https://lm.example/v1/chat/completions");
      const body = JSON.parse(String(init?.body));
      expect(body.messages).toEqual([{ role: "system", content: "system" }, { role: "user", content: "full context" }]);
      expect(body.response_format.json_schema.schema).toEqual(getProviderOutputSchema("story").schema);
      expect(body).not.toHaveProperty("previous_response_id");
      return Response.json({ id: "compatible-id", choices: [{ message: { content: "{}" }, finish_reason: "stop" }] });
    });
    await expect(callTextProvider({ ...profile, providerType: "lmstudio", baseUrl }, {
      systemPrompt: "system", input: "full context", previousResponseId: "native-id",
      responseContract: { ...contract("json_schema"), providerRoutingSlugs: [] }
    }, transport(fetcher as typeof fetch))).resolves.toMatchObject({ content: "{}", responseId: "compatible-id" });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("keeps an unverified automatic LM Studio invocation on native chat", async () => {
    const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      if (String(url).endsWith("/models")) return Response.json({ models: [{ key: profile.model, loaded_instances: [{ id: profile.model }] }] });
      expect(String(url)).toBe("https://lm.example/api/v1/chat");
      expect(JSON.parse(String(init?.body))).toMatchObject({ input: "full context", system_prompt: "system", store: true });
      expect(JSON.parse(String(init?.body))).not.toHaveProperty("response_format");
      return Response.json({ response_id: "native-id", output: [{ type: "message", content: "{}" }] });
    });
    await expect(callTextProvider({ ...profile, providerType: "lmstudio", baseUrl: "https://lm.example" }, {
      systemPrompt: "system", input: "full context", responseContract: contract("json_object")
    }, transport(fetcher as typeof fetch))).resolves.toMatchObject({ content: "{}", responseId: "native-id" });
  });

  it("streams native LM Studio messages without reasoning and reads final response metadata", async () => {
    const content = '{"narration":"Rain falls."}';
    const frames = [
      { type: "reasoning.delta", content: "Private fixture reasoning." },
      { type: "message.delta", content },
      { type: "chat.end", result: { response_id: "native-response", model_instance_id: profile.model,
        output: [{ type: "reasoning", content: "Private fixture reasoning." }, { type: "message", content }],
        stats: { input_tokens: 20, total_output_tokens: 10 } } }
    ].map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`);
    const fetcher = vi.fn(async (url: RequestInfo | URL) => String(url).endsWith("/models")
      ? Response.json({ models: [{ key: profile.model, loaded_instances: [{ id: profile.model }] }] })
      : new Response(sse(frames), { headers: { "content-type": "text/event-stream" } }));
    const onChunk = vi.fn();
    await expect(callTextProvider({ ...profile, providerType: "lmstudio", baseUrl: "https://lm.example" }, {
      systemPrompt: "system", input: "input", onChunk
    }, transport(fetcher as typeof fetch))).resolves.toMatchObject({
      content, responseId: "native-response", usage: { inputTokens: 20, outputTokens: 10 }
    });
    expect(onChunk.mock.calls).toEqual([[content, content]]);
  });

  it.each([
    ["OpenRouter", profile],
    ["OpenAI-compatible", { ...profile, providerType: "openai_compatible" as const }],
    ["LM Studio", { ...profile, providerType: "lmstudio" as const }]
  ])("rejects a trusted preset v2 contract before %s transport", async (_name, providerProfile) => {
    const fetcher = vi.fn(async () => new Response("unexpected transport", { status: 500 }));
    await expect(callTextProvider(providerProfile, {
      systemPrompt: "system", input: "input", responseContract: trustedPresetContract()
    }, transport(fetcher as typeof fetch))).rejects.toThrow();
    expect(fetcher).not.toHaveBeenCalled();
  });

  function verifiedStoryContract(providerType: "openrouter" | "openai_compatible", streaming: boolean) {
    const schema = getProviderOutputSchemaV2("story");
    return { version: 2 as const, mode: "json_schema" as const, admission: { mode: "json_schema" as const, basis: "model_verified" as const,
      verification: { version: 2 as const, providerType, endpointIdentity: "endpoint", model: profile.model, routeConfigHash: "a".repeat(64), adapterProtocol: "text-schema-adapter-v2" as const,
        operation: "story" as const, schemaHash: schema.schemaHash, streaming, verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-10-18T00:00:00.000Z", providerRoutingSlugs: providerType === "openrouter" ? ["verified/route"] : [], nativeOpenTrackerObjects: true } },
      operation: "story" as const, streaming, forbidFormatFallback: true as const, schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
      authority: { kind: "model_verified" as const, providerProfileId: "00000000-0000-4000-8000-000000000001", providerType, endpointIdentity: "endpoint", model: profile.model, providerConfigurationHash: "b".repeat(64), routeConfigHash: "a".repeat(64), verificationRegistryHash: "c".repeat(64) } };
  }

  it("keeps a reasoning-only stream out of V2 content and failure evidence", async () => {
    const onChunk = vi.fn();
    const stream = sse([
      'data: {"id":"stream-id","choices":[{"delta":{"reasoning_content":"PRIVATE"},"finish_reason":"stop"}]}\n\n',
      "data: [DONE]\n\n"
    ]);
    const provider = transport(async () => new Response(stream, { headers: { "content-type": "text/event-stream" } }));
    try {
      const failure = await callTextProvider({ ...profile, providerType: "openai_compatible" }, {
        systemPrompt: "system", input: "input", onChunk, responseContract: verifiedStoryContract("openai_compatible", true)
      }, provider).catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: "PreparedResponseContractError", responseId: "stream-id", partialContent: "" });
      expect(JSON.stringify(failure)).not.toContain("PRIVATE");
      expect(onChunk).not.toHaveBeenCalled();
    } finally { await provider.close(); }
  });

  describe("a server that answers without enforcing the schema", () => {
    const WARNING = '199 omlx "response_format strict json_schema not enforced; grammar-constrained decoding unavailable, output is best-effort and NOT schema-enforced"';
    const answer = '{"visible":true}';
    const reply = (streaming: boolean, warning: string | null, cancelled = vi.fn()) => {
      const headers = { "content-type": streaming ? "text/event-stream" : "application/json", ...(warning ? { warning } : {}) };
      const text = streaming
        ? `data: ${JSON.stringify({ id: "omlx-id", model: profile.model, choices: [{ delta: { content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`
        : JSON.stringify({ id: "omlx-id", model: profile.model, choices: [{ message: { content: answer }, finish_reason: "stop" }] });
      let sent = false;
      return new Response(new ReadableStream({ pull(controller) {
        if (sent) return controller.close();
        sent = true; controller.enqueue(new TextEncoder().encode(text));
      }, cancel: cancelled }, { highWaterMark: 0 }), { headers });
    };
    const call = (configuration: Record<string, unknown>, streaming: boolean, response: Response, changes: Record<string, unknown> = {}) => {
      const onChunk = vi.fn();
      const provider = transport((async () => response) as typeof fetch);
      return { onChunk, result: callTextProvider({ ...profile, providerType: "openai_compatible", configuration }, {
        systemPrompt: "system", input: "input", ...(streaming ? { onChunk } : {}), responseContract: verifiedStoryContract("openai_compatible", streaming), ...changes
      }, provider).finally(() => provider.close()) };
    };

    it.each([[false, {}], [true, {}], [false, { textResponseFormatPolicy: "required" }], [true, { textResponseFormatPolicy: "required", compatibleServer: "omlx" }]] as const)(
      "stops a required schema before the first token (stream %s, %j)", async (streaming, configuration) => {
        const cancelled = vi.fn();
        const { onChunk, result } = call(configuration, streaming, reply(streaming, WARNING, cancelled));
        await expect(result).rejects.toMatchObject({ name: "PreparedResponseContractError", code: "provider_schema_not_enforced",
          diagnosticCode: "provider_schema_unsupported", retryable: false, partialContent: "" });
        expect(cancelled).toHaveBeenCalledOnce();
        expect(onChunk).not.toHaveBeenCalled();
      });

    it.each([[false, "auto"], [true, "auto"], [false, "legacy"]] as const)("keeps and marks the answer when no schema is required (stream %s, %s)", async (streaming, textResponseFormatPolicy) => {
      const warnings = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
      try {
        await expect(call({ textResponseFormatPolicy }, streaming, reply(streaming, WARNING)).result).resolves.toMatchObject({ content: answer, schemaNotEnforced: true });
        expect(warnings).toHaveBeenCalledWith(expect.objectContaining({ event: "provider_schema_not_enforced", operation: "story", streaming, outcome: "kept" }));
      } finally { warnings.mockRestore(); }
    });

    it("finds the header among others and ignores every other warning", async () => {
      await expect(call({}, false, reply(false, `110 proxy "Response is Stale", ${WARNING}`)).result).rejects.toMatchObject({ code: "provider_schema_not_enforced" });
      for (const other of [null, '199 proxy "response_format not enforced"', '199 omlx "context truncated"', '110 omlx "Response is Stale"']) {
        const result = await call({}, false, reply(false, other)).result;
        expect(result.content).toBe(answer);
        expect(result).not.toHaveProperty("schemaNotEnforced");
      }
      // A request without a schema has nothing to enforce, and another provider type is not read.
      const unbound = await call({}, false, reply(false, WARNING), { responseContract: contract("json_object") }).result;
      expect(unbound).not.toHaveProperty("schemaNotEnforced");
    });
  });

  it("pins verified v2 OpenRouter routes on the exact schema request", async () => {
    const v2 = verifiedStoryContract("openrouter", false);
    const fetcher = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response(JSON.stringify({ error: { code: "invalid_schema" } }), { status: 400 }));
    await expect(callTextProvider(profile, { systemPrompt: "system", input: "input", responseContract: v2 }, transport(fetcher as typeof fetch))).rejects.toThrow();
    const body = JSON.parse(String((fetcher.mock.calls[0]?.[1] as RequestInit).body));
    expect(body).toMatchObject({ response_format: { type: "json_schema" }, provider: { require_parameters: true, only: ["verified/route"] } });
  });
  it.each([
    ["json_object", "unsupported_response_format", "provider_schema_unsupported"],
    ["json_schema", "invalid_schema", "provider_schema_invalid"],
    ["json_object", "no_endpoint", "provider_route_unavailable"],
    ["json_schema", "content_filter", "provider_refusal"]
  ] as const)("classifies %s HTTP failures as %s without a redispatch", async (mode, code, diagnosticCode) => {
    const { error, fetcher } = await failure(mode, new Response(JSON.stringify({ id: "body-id", model: "body-model", provider: "body-route", usage: { prompt_tokens: 100, cost: 0 }, error: { code, message: "private upstream detail" } }), { status: 400, headers: { "x-generation-id": "header-id" } }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ observedUsage: { inputTokens: 100 }, observedReportedCost: { amount: "0", currency: "USD" } });
    expect(error).toMatchObject({ diagnosticCode, responseId: "header-id", returnedModel: "body-model", returnedProviderRoute: "body-route", preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) } });
    expect(error.message).not.toContain("private upstream detail");
  });

  it.each(["json_object", "json_schema"] as const)("treats a non-stream refusal as a recoverable structured failure for %s", async (mode) => {
    const { error, fetcher } = await failure(mode, new Response(JSON.stringify({ id: "refusal-id", model: "actual-model", provider: "actual-route", choices: [{ message: { refusal: "private refusal", content: null }, finish_reason: "content_filter" }] }), { status: 200 }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "refusal-id", returnedModel: "actual-model", returnedProviderRoute: "actual-route", partialContent: "" });
    expect(error.message).not.toContain("private refusal");
  });

  it.each(["json_object", "json_schema"] as const)("treats ordinary non-stream refusal text as refusal for %s", async (mode) => {
    const { error, fetcher } = await failure(mode, new Response(JSON.stringify({ id: "ordinary-id", choices: [{ message: { refusal: "I cannot help with that.", content: null }, finish_reason: "stop" }] }), { status: 200 }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "ordinary-id", partialContent: "" });
    expect(error.message).not.toContain("I cannot help");
  });

  it.each(["json_object", "json_schema"] as const)("treats ordinary top-level refusal text as refusal for %s", async (mode) => {
    const { error, fetcher } = await failure(mode, new Response(JSON.stringify({ id: "top-id", refusal: "This response cannot be completed.", choices: [{ message: { content: null }, finish_reason: "stop" }] }), { status: 200 }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "top-id" });
  });

  it.each(["json_object", "json_schema"] as const)("preserves response evidence for malformed successful JSON in %s mode", async (mode) => {
    const { error, fetcher } = await failure(mode, new Response("{ private malformed", { status: 200, headers: { "x-generation-id": "malformed-header" } }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ responseId: "malformed-header", preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) }, returnedModel: null, returnedProviderRoute: null, partialContent: "" });
    expect(error.message).not.toContain("private malformed");
  });

  it.each(["json_object", "json_schema"] as const)("captures stream refusal and early event metadata for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "stream-id", model: "stream-model", provider: "stream-route", type: "response.refusal.delta", choices: [{ delta: { refusal: "private stream refusal" } }] })}\n\n`]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error, fetcher } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "stream-id", returnedModel: "stream-model", returnedProviderRoute: "stream-route", partialContent: "" });
    expect(error.message).not.toContain("private stream refusal");
  });

  it.each(["json_object", "json_schema"] as const)("treats ordinary streamed delta refusal text as refusal for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "ordinary-stream", choices: [{ delta: { refusal: "I cannot help with that." }, finish_reason: "stop" }] })}\n\n`]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error, fetcher } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "ordinary-stream", partialContent: "" });
  });

  it("rejects reasoning-only LM Studio streams and prioritizes refusal", async () => {
    const lmStudio = { ...profile, providerType: "lmstudio" as const, baseUrl: "https://lm.example" };
    const request = (onChunk: () => void) => ({ systemPrompt: "system", input: "input", onChunk, responseContract: { ...contract("json_schema", true), providerRoutingSlugs: [] } });
    const stream = (...deltas: Record<string, unknown>[]) => vi.fn(async () => new Response(sse([
      ...deltas.map(delta => `data: ${JSON.stringify({ id: "reasoning-stream", choices: [{ delta }] })}\n\n`),
      `data: ${JSON.stringify({ id: "reasoning-stream", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`, "data: [DONE]\n\n"
    ]), { status: 200, headers: { "content-type": "text/event-stream" } }));
    const answered = vi.fn();
    await expect(callTextProvider(lmStudio, request(answered), transport(stream({ reasoning_content: "{" }, { reasoning_content: "}" }) as typeof fetch)))
      .rejects.toMatchObject({ code: "empty_output", partialContent: "" });
    expect(answered).not.toHaveBeenCalled();

    const refused = vi.fn();
    const fetcher = stream({ reasoning_content: "{}" }, { refusal: "I cannot help with that." });
    await expect(callTextProvider(lmStudio, request(refused), transport(fetcher as typeof fetch)))
      .rejects.toMatchObject({ name: "PreparedResponseContractError", diagnosticCode: "provider_refusal", partialContent: "" });
    expect(refused).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each(["json_object", "json_schema"] as const)("classifies a structured SSE error event as refusal for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "error-id", model: "error-model", provider: "error-route", type: "error", error: { code: "content_filter", message: "private error detail" } })}\n\n`]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error, fetcher } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "error-id", returnedModel: "error-model", returnedProviderRoute: "error-route" });
    expect(error.message).not.toContain("private error detail");
  });

  it.each([
    { code: "content_filter" },
    { type: "content_policy_violation" },
    { code: 403, metadata: { error_type: "refusal" } },
    { code: 403, metadata: { error_type: "content_policy_violation" } }
  ])("stops a Chat stream at a structured policy decision %j with or without a schema", async decision => {
    for (const schema of [false, true]) for (const partial of ["", "part"]) {
      const frames = [
        ...(partial ? [{ choices: [{ delta: { content: partial } }] }] : []),
        { error: { ...decision, message: "PRIVATE" }, choices: [{ finish_reason: "error" }] },
        { choices: [{ delta: { content: "PRIVATE" } }] }
      ].map(frame => "data: " + JSON.stringify(frame) + "\n\n");
      const response = new Response(sse(frames, new Error("disconnected")), { headers: { "content-type": "text/event-stream" } });
      const onChunk = vi.fn();
      const { error, fetcher } = await failure("json_schema", response, {
        onChunk, responseContract: schema ? contract("json_schema", true) : undefined
      });
      expect(fetcher).toHaveBeenCalledOnce();
      expect(onChunk.mock.calls).toEqual(partial ? [[partial, partial]] : []);
      expect(error).toMatchObject({
        code: "provider_refusal", diagnosticCode: "provider_refusal", routeFailureReason: "refusal", retryable: false,
        partialContent: partial, providerFailure: { source: "sse_error", httpStatus: 200, emittedOutput: !!partial, reason: "refusal" }
      });
      expect(error.message).not.toContain("PRIVATE");
    }
  });

  it.each([
    [402, "payment_required", "authentication"],
    [403, "permission_denied", "authentication"],
    [502, "provider_unavailable", "provider_unavailable"]
  ] as const)("keeps non-policy SSE failure %s distinct from a refusal", async (code, errorType, reason) => {
    for (const schema of [false, true]) {
      const frame = { error: { code, message: "content_filter", param: "refusal", metadata: { error_type: errorType } } };
      const response = new Response("data: " + JSON.stringify(frame) + "\n\n", { headers: { "content-type": "text/event-stream" } });
      const { error } = await failure("json_schema", response, {
        onChunk: vi.fn(), responseContract: schema ? contract("json_schema", true) : undefined
      });
      expect(error.providerFailure).toMatchObject({ reason, upstreamStatus: code });
      expect(error.diagnosticCode).not.toBe("provider_refusal");
      if (!schema) expect(error.statusCode).toBe(code);
    }
  });

  it("recognizes a policy decision carried by a named Chat error event", async () => {
    const response = new Response('event: error\ndata: {"code":"content_filter"}\n\ndata: [DONE]\n\n',
      { headers: { "content-type": "text/event-stream" } });
    const { error } = await failure("json_schema", response, { onChunk: vi.fn(), responseContract: undefined });
    expect(error).toMatchObject({ code: "provider_refusal", retryable: false });
  });

  it("retains the conflicting OpenRouter identity and billed usage on a rejected stream", async () => {
    const frames = [
      { id: "stream-id", model: profile.model, provider: "provider/region", choices: [{ delta: { role: "assistant" } }] },
      { model: "different/model", provider: "other/region", choices: [{ delta: { content: "{}" }, finish_reason: "stop" }] },
      { choices: [], usage: { prompt_tokens: 18, completion_tokens: 2, total_tokens: 20, cost: 0.0001 } }
    ];
    const response = new Response(frames.map(frame => "data: " + JSON.stringify(frame) + "\n\n").join("") + "data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream" } });
    const { error } = await failure("json_schema", response, { onChunk: vi.fn(), responseContract: contract("json_schema", true) });
    expect(error).toMatchObject({
      responseId: "stream-id", returnedModel: "different/model", returnedProviderRoute: "other/region", partialContent: "{}",
      observedUsage: { inputTokens: 18, outputTokens: 2, totalTokens: 20 }, observedReportedCost: { amount: "0.0001", currency: "USD" }
    });
  });

  it("keeps the conflicting Chat model when the connection drops after an initial echo", async () => {
    const frames = [profile.model, "sibling"].map(model => "data: " + JSON.stringify({
      id: "stream-id", model, choices: [{ delta: { content: "part" } }]
    }) + "\n\n");
    const client = transport(async () => new Response(sse(frames, new Error("disconnected")), {
      headers: { "content-type": "text/event-stream" }
    }));
    try {
      await expect(callTextProvider({ ...profile, providerType: "openai_compatible" }, {
        systemPrompt: "system", input: "input", onChunk: vi.fn(), responseContract: contract("json_object", true)
      }, client)).rejects.toMatchObject({ responseId: "stream-id", returnedModel: "sibling", partialContent: "partpart" });
    } finally { await client.close(); }
  });

  it.each(["json_object", "json_schema"] as const)("fails a prepared stream after content on a generic SSE error event for %s", async (mode) => {
    const response = new Response(sse([
      `data: ${JSON.stringify({ id: "generic-id", model: "actual-model", provider: "actual-route", choices: [{ delta: { content: "partial" } }] })}\n\n`,
      `data: ${JSON.stringify({ type: "error", error: { code: "server_error", message: "private provider error" } })}\n\n`
    ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error, fetcher } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ diagnosticCode: null, responseId: "generic-id", returnedModel: "actual-model", returnedProviderRoute: "actual-route", partialContent: "partial" });
    expect(error.message).not.toContain("private provider error");
  });

  it.each(["json_object", "json_schema"] as const)("rejects malformed prepared SSE data with private partial evidence for %s", async (mode) => {
    const response = new Response(sse([
      `data: ${JSON.stringify({ id: "malformed-stream", choices: [{ delta: { content: "partial" } }] })}\n\n`,
      "data: { malformed\n\n"
    ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(error).toMatchObject({ responseId: "malformed-stream", partialContent: "partial", preparedRequest: { body: expect.any(String) } });
  });

  it.each(["json_object", "json_schema"] as const)("rejects a clean prepared SSE close without a terminal signal for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "incomplete-stream", choices: [{ delta: { content: "partial" } }] })}\n\n`]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(error).toMatchObject({ responseId: "incomplete-stream", partialContent: "partial" });
  });

  it.each(["json_object", "json_schema"] as const)("accepts a [DONE]-terminated prepared stream for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "done-stream", choices: [{ delta: { content: "{}" } }] })}\n\n`, "data: [DONE]\n\n"]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const result = await callTextProvider(profile, { systemPrompt: "stream", input: "stream", onChunk: () => undefined, responseContract: contract(mode, true) } as never, transport(vi.fn(async () => response) as typeof fetch));
    expect(result).toMatchObject({ content: "{}", responseId: "done-stream" });
  });

  it.each(["json_object", "json_schema"] as const)("retains partial text and earlier stream metadata after truncation for %s", async (mode) => {
    const response = new Response(sse([`data: ${JSON.stringify({ id: "partial-id", model: "partial-model", provider: "partial-route", choices: [{ delta: { content: "partial" } }] })}\n\n`], new Error("body timeout private")), { status: 200, headers: { "content-type": "text/event-stream" } });
    const { error, fetcher } = await failure(mode, response, { onChunk: () => undefined, responseContract: contract(mode, true) });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ responseId: "partial-id", returnedModel: "partial-model", returnedProviderRoute: "partial-route", partialContent: "partial", preparedRequest: { body: expect.any(String) } });
    expect(error.message).not.toContain("private");
  });

  it.each(["json_object", "json_schema"] as const)("wraps post-header response limits for %s", async (mode) => {
    const { error, fetcher } = await failure(mode, new Response("{}", { status: 200, headers: { "content-length": String(5 * 1024 * 1024), "x-generation-id": "limit-id" } }));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ responseId: "limit-id", preparedRequest: { body: expect.any(String) }, partialContent: "" });
    expect(error.message).not.toContain("private");
  });

  it.each(["json_object", "json_schema"] as const)("retains prepared evidence after an initial send timeout for %s", async (mode) => {
    const fetcher = vi.fn(async () => { throw new Error("connect timeout private detail"); });
    let error: any;
    try {
      await callTextProvider(profile, { systemPrompt: "private", input: "private", responseContract: contract(mode) } as never, transport(fetcher as typeof fetch));
    } catch (caught) { error = caught; }
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ responseId: null, returnedModel: null, returnedProviderRoute: null, partialContent: "", preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) } });
    expect(providerTransportErrorDetails(error)).toMatchObject({ timedOut: true, operation: "story generation" });
    expect(error.message).not.toContain("private detail");
  });

  it.each(["json_object", "json_schema"] as const)("retains complete length-finished output and null observed identities for %s", async (mode) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "complete-id", choices: [{ message: { content: "{}" }, finish_reason: "length" }], usage: {} }), { status: 200 }));
    const result = await callTextProvider(profile, { systemPrompt: "complete", input: "complete", responseContract: contract(mode) } as never, transport(fetcher as typeof fetch));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(result).toMatchObject({ content: "{}", finishReason: "length", outputLimited: true, responseId: "complete-id", returnedModel: null, returnedProviderRoute: null });
  });

  it.each(["json_object", "json_schema"] as const)("uses earlier SSE model and route observations for successful %s streams", async (mode) => {
    const response = new Response(sse([
      `data: ${JSON.stringify({ id: "stream-success", model: "early-model", provider: "early-route", choices: [{ delta: { content: "{}" } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`
    ]), { status: 200, headers: { "content-type": "text/event-stream" } });
    const result = await callTextProvider(profile, { systemPrompt: "stream", input: "stream", onChunk: () => undefined, responseContract: contract(mode, true) } as never, transport(vi.fn(async () => response) as typeof fetch));
    expect(result).toMatchObject({ content: "{}", responseId: "stream-success", returnedModel: "early-model", returnedProviderRoute: "early-route" });
  });

  it.each(["json_object", "json_schema"] as const)("normalizes invalid observed success identities to null for %s", async (mode) => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ id: "identity-id", model: `actual\u0000model`, provider: "x".repeat(257), choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: {} }), { status: 200 }));
    const result = await callTextProvider(profile, { systemPrompt: "identity", input: "identity", responseContract: contract(mode) } as never, transport(fetcher as typeof fetch));
    expect(result).toMatchObject({ returnedModel: null, returnedProviderRoute: null });
  });

  it.each(["json_object", "json_schema"] as const)("normalizes invalid observed error identities to null for %s", async (mode) => {
    const { error } = await failure(mode, new Response(JSON.stringify({ id: "error-identity", model: "x".repeat(257), provider: `route\u0000value`, error: { code: "invalid_schema" } }), { status: 400 }));
    expect(error).toMatchObject({ returnedModel: null, returnedProviderRoute: null });
  });

  it.each(["json_object", "json_schema"] as const)("preserves provider transport details when a response body fails for %s", async (mode) => {
    const response = new Response(sse([], new Error("body timeout private detail")), { status: 200, headers: { "x-generation-id": "body-id" } });
    const { error, fetcher } = await failure(mode, response);
    expect(fetcher).toHaveBeenCalledOnce();
    expect(error).toMatchObject({ responseId: "body-id", preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) } });
    expect(providerTransportErrorDetails(error)).toMatchObject({ timedOut: true, operation: "story generation" });
    expect(error.message).not.toContain("private detail");
  });

  it("leaves historical response-format fallback behavior unchanged", async () => {
    const fetcher = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { message: "response_format unsupported" } }), { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "legacy", choices: [{ message: { content: "{}" }, finish_reason: "stop" }], usage: {} }), { status: 200 }));
    await expect(callTextProvider(profile, { systemPrompt: "legacy", input: "legacy", canonicalBudgeting: true }, transport(fetcher as typeof fetch))).resolves.toMatchObject({ content: "{}" });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });
});

describe("Anthropic response contracts", () => {
  const anthropic: TextProviderProfile = { ...profile, providerType: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-test-model", apiKey: "test-key" };
  function schemaContract(operation: "story" | "choices", version: string, streaming = false): any {
    const schema = getProviderOutputSchemaV2(operation, version);
    return {
      version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
      schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
      admission: { mode: "json_schema", basis: "model_verified", verification: {
        version: 2, providerType: "anthropic", endpointIdentity: "endpoint", model: anthropic.model, routeConfigHash: "a".repeat(64),
        adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming,
        verifiedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-20T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true } },
      authority: { kind: "model_verified", providerProfileId: "00000000-0000-4000-8000-000000000001", providerType: "anthropic", endpointIdentity: "endpoint",
        model: anthropic.model, providerConfigurationHash: "b".repeat(64), routeConfigHash: "a".repeat(64), verificationRegistryHash: "c".repeat(64) }
    };
  }
  const message = (text: string, fields: Record<string, unknown> = {}) => ({ id: "msg_01", type: "message", role: "assistant", model: "claude-test-model",
    content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 20, output_tokens: 9 }, ...fields });
  const answering = (body: unknown, init?: ResponseInit) => vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(body, init));
  const sent = (fetcher: ReturnType<typeof answering>) => JSON.parse(String(fetcher.mock.calls[0]![1]!.body));

  it("sends the wire schema in the provider's schema output format and returns output in the original shape", async () => {
    const contract = schemaContract("story", "story-native-v3-anthropic-wire");
    const wireOutput = { narration_paragraphs: ["The door opens."], tracker_updates: [[{ key: "name", value: "Gold" }, { key: "value", value: "12" }]] };
    const fetcher = answering(message(JSON.stringify(wireOutput)));
    const result = await callTextProvider(anthropic, { systemPrompt: "system", input: "input", responseContract: contract }, transport(fetcher as typeof fetch));

    expect(sent(fetcher)).toEqual({
      model: "claude-test-model", max_tokens: 4096, system: "system", messages: [{ role: "user", content: "input" }],
      output_config: { format: { type: "json_schema", schema: contract.schema } }
    });
    expect(JSON.parse(result.content)).toEqual({ narration_paragraphs: ["The door opens."], tracker_updates: [{ name: "Gold", value: "12" }] });
    expect(result.preparedRequest?.body).toBe(String(fetcher.mock.calls[0]![1]!.body));
  });

  it("recovers from a rejected response with a user message last, so no assistant prefill is sent", async () => {
    const fetcher = answering(message(JSON.stringify({ choices: ["Go north.", "Go south.", "Wait.", "Speak."], custom_action_suggestion: "Open the door." })));
    await callTextProvider(anthropic, {
      systemPrompt: "system", input: "input", recoveryInput: "Return JSON that matches the schema.",
      rejectedResponse: "{\"choices\":[]}", responseContract: schemaContract("choices", "choices-v2-anthropic-wire")
    } as never, transport(fetcher as typeof fetch));
    const roles = sent(fetcher).messages.map((item: { role: string }) => item.role);
    expect(roles.at(-1)).toBe("user");
    expect(sent(fetcher).messages.at(-1).content).toBe("Return JSON that matches the schema.");
    expect(sent(fetcher)).toHaveProperty("output_config.format.type", "json_schema");
  });

  it("rejects a complete response that breaks a limit the wire schema leaves out", async () => {
    const fetcher = answering(message(JSON.stringify({ choices: ["Only one."], custom_action_suggestion: "Open the door." })));
    const error: any = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2-anthropic-wire") }, transport(fetcher as typeof fetch))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "PreparedResponseContractError", responseId: "msg_01", partialContent: expect.stringContaining("Only one.") });
    expect(error.cause?.message).toBe("A completed Anthropic response breaks a limit of the original schema.");
  });

  it("does not decode a response cut at the token limit", async () => {
    const fetcher = answering(message("{\"choices\":[\"a\"", { stop_reason: "max_tokens" }));
    const result = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2-anthropic-wire") }, transport(fetcher as typeof fetch));
    expect(result).toMatchObject({ content: "{\"choices\":[\"a\"", outputLimited: true });
  });

  it.each([
    ["a schema version that is not an Anthropic wire version", () => schemaContract("choices", "choices-v2"), "is not an Anthropic wire version"],
    ["a version 1 contract", () => ({ ...contract("json_schema"), providerRoutingSlugs: [] }), "accepts only a version 2 JSON Schema response contract"],
    ["a JSON-object contract", () => contract("json_object"), "accepts only a version 2 JSON Schema response contract"]
  ])("refuses %s before anything is sent", async (_label, build, message) => {
    const fetcher = answering({});
    await expect(callTextProvider(anthropic, { systemPrompt: "s", input: "i", responseContract: build() } as never, transport(fetcher as typeof fetch)))
      .rejects.toThrow(message);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("reports a schema the provider rejects as an unsupported schema, without the provider's text", async () => {
    const fetcher = answering({ type: "error", error: { type: "invalid_request_error", message: "output_config.format.schema: Schema is too complex for compilation." }, request_id: "req_01" }, { status: 400 });
    const error: any = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2-anthropic-wire") }, transport(fetcher as typeof fetch))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: "PreparedResponseContractError", diagnosticCode: "provider_schema_unsupported", statusCode: 400, providerRequestId: "req_01", responseId: null,
      preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) }
    });
    expect(error.message).toContain("output schema");
    expect(error.message).not.toContain("too complex");
    expect(error.cause.message).not.toContain("too complex");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("reports a refusal of a schema-bound request as a refusal", async () => {
    const fetcher = answering(message("I can't help with that.", { stop_reason: "refusal" }));
    const error: any = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2-anthropic-wire") }, transport(fetcher as typeof fetch))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "PreparedResponseContractError", diagnosticCode: "provider_refusal", responseId: "msg_01",
      observedUsage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 } });
  });
});

describe("OpenAI response contracts", () => {
  const openAi: TextProviderProfile = { ...profile, providerType: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-test-model", apiKey: "test-key" };
  function schemaContract(operation: ProviderOutputSchemaOperationV2, version: string, streaming = false, providerType = "openai"): any {
    const schema = getProviderOutputSchemaV2(operation, version);
    const endpointIdentity = providerEndpointIdentity(providerType === "openai" ? openAi.baseUrl : compatible.baseUrl);
    return {
      version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
      schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
      admission: { mode: "json_schema", basis: "model_verified", verification: {
        version: 2, providerType, endpointIdentity, model: openAi.model, routeConfigHash: "a".repeat(64),
        adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming,
        verifiedAt: "2026-12-01T00:00:00.000Z", expiresAt: "2026-12-20T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true } },
      authority: { kind: "model_verified", providerProfileId: "00000000-0000-4000-8000-000000000001", providerType, endpointIdentity,
        model: openAi.model, providerConfigurationHash: "b".repeat(64), routeConfigHash: "a".repeat(64), verificationRegistryHash: "c".repeat(64) }
    };
  }
  const usage = { input_tokens: 20, output_tokens: 9 };
  const response = (content: unknown[], fields: Record<string, unknown> = {}) => ({ id: "resp_01", object: "response", status: "completed",
    model: "gpt-test-model", error: null, incomplete_details: null,
    output: [{ id: "msg_01", type: "message", role: "assistant", status: "completed", content }], usage, ...fields });
  const text = (value: string) => ({ type: "output_text", text: value, annotations: [] });
  const answering = (body: unknown, init?: ResponseInit) => vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json(body, init));
  const sent = (fetcher: ReturnType<typeof answering>) => JSON.parse(String(fetcher.mock.calls[0]![1]!.body));
  const choices = { choices: ["Go north.", "Go south.", "Wait.", "Speak."], custom_action_suggestion: "Open the door." };

  it("checks unchanged native output and rejects unsupported fine-tune constraints before dispatch", async () => {
    const contract = schemaContract("choices", "choices-v2");
    const fetcher = answering(response([text('{"choices":[]}')]));
    await expect(callTextProvider(openAi, { systemPrompt: "s", input: "i", responseContract: contract },
      transport(fetcher as typeof fetch))).rejects.toMatchObject({ name: "PreparedResponseContractError" });
    const model = "ft:gpt-4.1-mini:example:model";
    const prepared = serializeProviderRequest(openAi, { systemPrompt: "s", input: "i", responseContract: contract });
    contract.authority.model = contract.admission.verification.model = model;
    const body = prepared.body.replace(openAi.model, model);
    const preparedRequest = { ...prepared, body, payloadHash: createHash("sha256").update(body).digest("hex") };
    await expect(callTextProvider({ ...openAi, model }, { systemPrompt: "s", input: "i", responseContract: contract, preparedRequest },
      transport(fetcher as typeof fetch))).rejects.toThrow(/choices.*fine-tuned.*maxItems/);
    await expect(callTextProvider({ ...openAi, model }, { systemPrompt: "s", input: "i", responseContract: contract },
      transport(fetcher as typeof fetch))).rejects.toThrow(/choices.*fine-tuned.*maxItems/);
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("sends a registered schema OpenAI accepts as it is, strictly, in text.format, and returns output that passes the contract", async () => {
    const contract = schemaContract("choices", "choices-v2");
    const fetcher = answering(response([text(JSON.stringify(choices))]));
    const result = await callTextProvider(openAi, { systemPrompt: "system", input: "input", responseContract: contract }, transport(fetcher as typeof fetch));

    expect(sent(fetcher)).toEqual({
      model: "gpt-test-model", instructions: "system", input: [{ role: "user", content: "input" }],
      text: { format: { type: "json_schema", name: "infinite_quest_choices_v2", schema: contract.schema, strict: true } },
      max_output_tokens: 4096, store: false
    });
    expect(JSON.parse(result.content)).toEqual(choices);
    expect(result.preparedRequest?.body).toBe(String(fetcher.mock.calls[0]![1]!.body));
  });

  it("sends the OpenAI wire version of a schema with an open object and returns output in the original shape", async () => {
    const contract = schemaContract("story", "story-native-v3-openai-wire");
    const { narration, ...fields } = makeStructuredOutputStory();
    const wireOutput = { ...fields, narration_paragraphs: [narration], tracker_updates: [[{ key: "name", value: "Gold" }, { key: "value", value: "12" }]] };
    const fetcher = answering(response([text(JSON.stringify(wireOutput))]));
    const result = await callTextProvider(openAi, { systemPrompt: "system", input: "input", responseContract: contract }, transport(fetcher as typeof fetch));
    expect(sent(fetcher).text.format).toMatchObject({ type: "json_schema", name: "infinite_quest_story_paragraphs_v3_openai", strict: true });
    expect(JSON.parse(result.content)).toEqual({ ...fields, narration_paragraphs: [narration], tracker_updates: [{ name: "Gold", value: "12" }] });
  });

  const compatible = { ...openAi, providerType: "openai_compatible" as const, baseUrl: "https://chat.example/v1" };
  const gateway = { ...compatible, providerType: "manifest" as const, model: "local/author" };
  function manifestContract(streaming = false, operation: "choices" | "story" = "choices") {
    const contract = schemaContract(operation, openAiOutputSchemaVersions(operation)[0]!.version, streaming, "manifest");
    contract.authority.model = contract.admission.verification.model = gateway.model;
    contract.admission.verification.manifestUpstreamHash = manifestUpstreamHash("custom:fixture", "custom:fixture/author");
    return contract;
  }
  const routed = { "x-manifest-provider": "custom:fixture", "x-manifest-model": "custom:fixture/author", "x-manifest-tier": "direct" };

  it("accepts a verified named Manifest operation only from the observed upstream", async () => {
    const body = { choices: [{ message: { content: JSON.stringify(choices) }, finish_reason: "stop" }] };
    const request = { systemPrompt: "s", input: "i", responseContract: manifestContract() };
    const send = (headers: Record<string, string>) => callTextProvider(gateway, request, transport(answering(body, { headers }) as typeof fetch));
    expect(JSON.parse((await send(routed)).content)).toEqual(choices);
    for (const headers of [{}, { ...routed, "x-manifest-provider": "other" }, { ...routed, "x-manifest-model": "other/author" },
      { ...routed, "x-manifest-fallback-index": "0" }]) {
      await expect(send(headers)).rejects.toThrow();
    }
  });

  it.each([true, false])("reports headerless Manifest errors under Required policy (stream %s)", async streaming => {
    const content = "[🦚 Manifest M302] PRIVATE";
    const onChunk = vi.fn();
    const response = streaming ? new Response(sse(["data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\ndata: [DONE]\n\n"]),
      { headers: { "content-type": "text/event-stream" } }) : Response.json({ choices: [{ message: { content } }] });
    const err = await callTextProvider(gateway, { systemPrompt: "s", input: "i", responseContract: manifestContract(streaming),
      ...(streaming ? { onChunk } : {}) }, transport(async () => response)).catch(e => e);
    expect(err).toMatchObject({ cause: { code: "provider_model_unavailable" }, providerFailure: { rejection: { manifestCode: "M302" } } });
    expect(onChunk).not.toHaveBeenCalled();
    expect(JSON.stringify(err)).not.toContain("PRIVATE");
  });

  it("blocks changed Manifest routes before any streamed output", async () => {
    const onChunk = vi.fn();
    const fetcher = async () => new Response('data: {"choices":[{"delta":{"content":"wrong"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      { headers: { ...routed, "x-manifest-provider": "other", "content-type": "text/event-stream" } });
    await expect(callTextProvider(gateway, { systemPrompt: "s", input: "i", onChunk, responseContract: manifestContract(true) },
      transport(fetcher as typeof fetch))).rejects.toThrow();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("rejects empty visible Manifest content and explicit schema rejection without retrying as Legacy", async () => {
    for (const [status, data] of [[200, { choices: [{ message: { content: [{ type: "reasoning", text: JSON.stringify(choices) }] }, finish_reason: "stop" }] }],
      [200, { choices: [{ message: { content: "", reasoning: "private" }, finish_reason: "stop" }] }],
      [400, { error: { code: "invalid_json_schema" } }]] as const) {
      const fetcher = answering(data, { status, headers: routed });
      await expect(callTextProvider(gateway, { systemPrompt: "s", input: "i", responseContract: manifestContract() },
        transport(fetcher as typeof fetch))).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
    }
  });

  const strictContract = (operation: ProviderOutputSchemaOperationV2, streaming = false) =>
    schemaContract(operation, openAiOutputSchemaVersions(operation)[0]!.version, streaming, compatible.providerType);

  it.each([true, false])("rejects a strict Chat contract from a different endpoint before dispatch (prepared %s)", async prepared => {
    const request = { systemPrompt: "system", input: "input", responseContract: strictContract("story") };
    const fetcher = answering({});
    const foreign = { ...compatible, baseUrl: "https://other.example/v1" };
    await expect(callTextProvider(foreign, { ...request, ...(prepared ? { preparedRequest: serializeProviderRequest(compatible, request) } : {}) },
      transport(fetcher))).rejects.toThrow(/verified endpoint/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("rejects a checksummed Chat body for a different schema or delivery mode before dispatch", async () => {
    const request = { systemPrompt: "system", input: "input", responseContract: strictContract("story") };
    const fetcher = answering({});
    for (const other of [
      { ...request, responseContract: strictContract("event_trigger_before") },
      { ...request, responseContract: strictContract("story", true), onChunk: vi.fn() }
    ]) {
      const preparedRequest = serializeProviderRequest(compatible, other);
      await expect(callTextProvider(compatible, { ...request, preparedRequest }, transport(fetcher))).rejects.toThrow(/verified schema/);
    }
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("checks the strict Chat schema hash even when the supplied body names the verified version", async () => {
    const request = { systemPrompt: "system", input: "input", responseContract: strictContract("story") };
    const prepared = serializeProviderRequest(compatible, request);
    const payload = JSON.parse(prepared.body);
    payload.response_format.json_schema.schema.properties.tracker_updates.maxItems = 1;
    const body = JSON.stringify(payload);
    const preparedRequest = { ...prepared, body, payloadHash: createHash("sha256").update(body).digest("hex") };
    const fetcher = answering({});
    await expect(callTextProvider(compatible, { ...request, preparedRequest }, transport(fetcher))).rejects.toThrow(/verified schema/);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each([undefined, 32_768, 16_384])("fits the verified OpenAI Story request at the default output reserve for context %s", contextWindowTokens => {
    const model = openAi.model;
    const profile = providerProfileInputSchema.parse({ name: "Native", providerType: "openai", defaultModel: model,
      baseUrl: openAi.baseUrl, contextWindowTokens });
    const schema = openAiOutputSchemaVersions("story")[0]!;
    const responseContract = schemaContract("story", schema.version, false, openAi.providerType);
    for (const memory of [true, false]) {
      const systemPrompt = composeEffectiveStorySystemPrompt({
        writerPrompt: STORY_SYSTEM_PROMPT, storyOnlyPolicy: null,
        storyMemoryPromptProtocol: memory ? STORY_MEMORY_PROMPT_PROTOCOL_VERSION : null,
        encodingContract: storyOutputEncodingContract(schema.version)
      });
      const input = (memory ? buildStoryMemoryUserPrompt : buildStoryUserPrompt)(
        { worldCanon: {}, campaignCanon: {}, chronicle: [], currentScene: null }, "Wait.");
      const prepared = checkedStoryRequest({ ...openAi, model, dialectRevision: 6, contextWindowTokens: profile.contextWindowTokens,
        maxOutputTokens: profile.maxOutputTokens }, { systemPrompt, input, responseContract });
      expect(prepared.budgetAudit?.inputLimit).toBe(profile.contextWindowTokens - profile.maxOutputTokens);
    }
  });

  it.each([openAi, compatible])("rejects repeated nested tracker keys on direct and prepared $providerType calls", async target => {
    const { narration, ...fields } = makeStructuredOutputStory();
    const value = { pairs: [{ key: "a", value: true }, { key: "a", value: false }] };
    const content = JSON.stringify({ ...fields, narration_paragraphs: [narration], tracker_updates: [[{ key: "value", value }]] });
    const request = { systemPrompt: "system", input: "input",
      responseContract: schemaContract("story", openAiOutputSchemaVersions("story")[0]!.version, false, target.providerType) };
    for (const prepared of [false, true]) {
      const fetcher = answering(target === openAi ? response([text(content)]) : { choices: [{ message: { content }, finish_reason: "stop" }] });
      await expect(callTextProvider(target, { ...request, ...(prepared ? { preparedRequest: serializeProviderRequest(target, request) } : {}) },
        transport(fetcher))).rejects.toMatchObject({ name: "PreparedResponseContractError", cause: { message: expect.stringContaining("Repeated") } });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it.each([["openai_compatible", true], ["openai_compatible", false], ["manifest", true], ["manifest", false]] as const)(
    "decodes typed tracker values for %s strict Chat, including whole repair (stream %s)", async (provider, streaming) => {
    const target = provider === "manifest" ? gateway : compatible;
    const headers = target === gateway ? routed : {};
    const responseContract = target === gateway ? manifestContract(streaming, "story") : strictContract("story", streaming);
    const { narration, ...fields } = makeStructuredOutputStory();
    const wire = { ...fields, narration_paragraphs: [narration], tracker_updates: [[{ key: "value",
      value: { pairs: [{ key: "history", value: [null, true, 2, { pairs: [] }] }] } }]] };
    const content = JSON.stringify(wire);
    const request = { systemPrompt: "system", input: "input", responseContract, ...(streaming ? { onChunk: vi.fn() }
      : { recoveryInput: "Repair the draft.", completeRejectedDraft: { content: '{"choices":[]}', complete: true as const } }) };
    const preparedRequest = serializeProviderRequest(target, request);
    const fetcher = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(init?.body).toBe(preparedRequest.body);
      const body = JSON.parse(String(init?.body));
      expect(body.response_format.json_schema).toEqual({ name: responseContract.schemaName, schema: responseContract.schema, strict: true });
      if (!streaming) {
        expect(body.messages.slice(-2)).toEqual([{ role: "assistant", content: '{"choices":[]}' }, { role: "user", content: "Repair the draft." }]);
        return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] }, { headers });
      }
      return new Response(sse([content.slice(0, -10), content.slice(-10)].map((part, index) =>
        `data: ${JSON.stringify({ choices: [{ delta: { content: part }, finish_reason: index ? "stop" : null }] })}\n\n`).concat("data: [DONE]\n\n")),
      { headers: { ...headers, "content-type": "text/event-stream" } });
    });
    const result = await callTextProvider(target, { ...request, preparedRequest }, transport(fetcher));
    expect(JSON.parse(result.content)).toEqual({ ...wire, tracker_updates: [{ value: { history: [null, true, 2, {}] } }] });
  });

  it.each([
    ["event_trigger_after", { activated_trigger_ids: [], reasons: [{ key: "t", value: 1 }] }],
    ["event_trigger_before", { activated_trigger_ids: [], reasons: [{ key: "t", value: "A" }, { key: "t", value: "B" }] }],
    ["story", { tracker_updates: [] }],
    ["continuity_review", { version: "story-continuity-review-v1", verdict: "uncertain", findings: [{ kind: "omission",
      category: "thread_loss", severity: "warning", expectedEvidenceIds: ["a".repeat(64), "a".repeat(64)], outputPath: "/narration", explanation: "Missing." }] }]
  ] as const)("rejects invalid strict %s responses without retry, direct and prepared", async (operation, value) => {
    const request = { systemPrompt: "system", input: "input", responseContract: strictContract(operation) };
    for (const prepared of [false, true]) {
      const fetcher = answering({ choices: [{ message: { content: JSON.stringify(value) }, finish_reason: "stop" }] });
      await expect(callTextProvider(compatible, { ...request, ...(prepared ? { preparedRequest: serializeProviderRequest(compatible, request) } : {}) },
        transport(fetcher))).rejects.toMatchObject({ name: "PreparedResponseContractError" });
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it("recovers from a rejected response with the rejected draft and a user message after it", async () => {
    const fetcher = answering(response([text(JSON.stringify(choices))]));
    await callTextProvider(openAi, {
      systemPrompt: "system", input: "input", recoveryInput: "Return JSON that matches the schema.",
      rejectedResponse: "{\"choices\":[]}", responseContract: schemaContract("choices", "choices-v2")
    } as never, transport(fetcher as typeof fetch));
    expect(sent(fetcher).input.at(-1)).toEqual({ role: "user", content: "Return JSON that matches the schema." });
    expect(sent(fetcher)).toHaveProperty("text.format.strict", true);
  });

  it("does not decode a response cut at the output limit", async () => {
    const fetcher = answering(response([text("{\"choices\":[\"a\"")], { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } }));
    const result = await callTextProvider(openAi, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2") }, transport(fetcher as typeof fetch));
    expect(result).toMatchObject({ content: "{\"choices\":[\"a\"", outputLimited: true });
  });

  it.each([
    ["an Anthropic wire version", () => schemaContract("choices", "choices-v2-anthropic-wire"), "is not a version OpenAI is sent"],
    ["a registered version OpenAI does not accept as it is", () => schemaContract("story", "story-native-v3"), "features OpenAI does not accept"],
    ["a version 1 contract", () => ({ ...contract("json_schema"), providerRoutingSlugs: [] }), "This provider adapter does not support prepared response contracts."],
    ["a JSON-object contract", () => contract("json_object"), "This provider adapter does not support prepared response contracts."]
  ])("refuses %s before anything is sent", async (_label, build, message) => {
    const fetcher = answering({});
    await expect(callTextProvider(openAi, { systemPrompt: "s", input: "i", responseContract: build() } as never, transport(fetcher as typeof fetch)))
      .rejects.toThrow(message);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it.each(["invalid_prompt", "bio_policy", "misalignment_policy_violation", "insufficient_quota",
    "credit_balance_exhausted", "organization_spend_limit_exceeded", "project_spend_limit_exceeded",
    "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded"])("stops before any fallback on %s", async signal => {
    const code = signal === "invalid_prompt" ? "provider_invalid_prompt" : signal.includes("policy") ? "provider_refusal" : "provider_account_limit";
    for (const field of ["code", "type"]) {
      const error = { [field]: signal, message: "PRIVATE structured output" };
      for (const target of [openAi, compatible]) {
        const fetcher = answering({ error }, { status: 429, headers: { "x-request-id": "req_1" } });
        const failure = await callTextProvider(target, { input: "i", systemPrompt: "s" }, transport(fetcher as typeof fetch)).catch(e => e);
        expect(fetcher).toHaveBeenCalledOnce();
        expect(failure).toMatchObject({ code, statusCode: 429, providerFailure: { httpStatus: 429 } });
        expect(failure.message).not.toContain("PRIVATE");
      }
      for (const target of [openAi, compatible]) {
        const event = target === openAi ? { type: "error", code: signal, message: "PRIVATE" } : { error };
        const fetcher = vi.fn(async () => new Response("data: " + JSON.stringify(event) + "\n\n",
          { headers: { "content-type": "text/event-stream" } }));
        await expect(callTextProvider(target, { input: "i", systemPrompt: "s", onChunk: vi.fn() },
          transport(fetcher as typeof fetch))).rejects.toMatchObject({ code, providerFailure: { httpStatus: 200 } });
        expect(fetcher).toHaveBeenCalledOnce();
      }
      for (const streaming of [false, true]) {
        const failed = response([], { status: "failed", error });
        const fetcher = vi.fn(async () => streaming
          ? new Response("data: " + JSON.stringify({ type: "response.failed", response: failed }) + "\n\n", { headers: { "content-type": "text/event-stream" } })
          : Response.json(failed));
        await expect(callTextProvider(openAi, { input: "i", systemPrompt: "s", ...(streaming ? { onChunk: vi.fn() } : {}) },
          transport(fetcher as typeof fetch))).rejects.toMatchObject({ code, responseId: "resp_01" });
        expect(fetcher).toHaveBeenCalledOnce();
      }
    }
  });

  it("reports a schema the provider rejects as an unsupported schema, without the provider's text", async () => {
    const fetcher = answering({ error: { message: "Invalid schema for response_format 'x': too deep.", type: "invalid_request_error", param: "text.format.schema", code: "invalid_json_schema" } },
      { status: 400, headers: { "x-request-id": "req_01" } });
    const error: any = await callTextProvider(openAi, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2") }, transport(fetcher as typeof fetch))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      name: "PreparedResponseContractError", diagnosticCode: "provider_schema_unsupported", statusCode: 400, providerRequestId: "req_01", responseId: null,
      preparedRequest: { body: expect.any(String), payloadHash: expect.any(String) }
    });
    expect(error.message).toContain("invalid_json_schema");
    expect(error.message).not.toContain("too deep");
    expect(error.cause.message).not.toContain("too deep");
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it("selects only final messages once a Responses message has a phase", async () => {
    const message = (value: string, phase?: string | null) => ({ type: "message", phase, content: [text(value)] });
    const run = (output: unknown[]) => callTextProvider(openAi, { systemPrompt: "s", input: "i" },
      transport(answering(response([], { output })) as typeof fetch));
    const commentary = message("PRIVATE", "commentary");
    await expect(run([message("before"), commentary, message("A", "final_answer"), message("B", "final_answer")]))
      .resolves.toMatchObject({ content: "AB" });
    await expect(run([message("A"), message("B", null)])).resolves.toMatchObject({ content: "AB" });
    await expect(run([commentary])).rejects.toMatchObject({ code: "empty_output", partialContent: "" });
    await expect(run([{ ...commentary, content: [{ type: "refusal", refusal: "PRIVATE" }] }, message("A", "final_answer")]))
      .rejects.toMatchObject({ code: "provider_refusal", partialContent: "A" });
  });

  it.each([null, "  "])("keeps visible output for an empty refusal field (%s)", async (refusal) => {
    const fetcher = answering(response([{ type: "refusal", refusal }, { type: "output_text", text: "Visible" }]));
    await expect(callTextProvider(openAi, { systemPrompt: "s", input: "i" }, transport(fetcher as typeof fetch)))
      .resolves.toMatchObject({ content: "Visible" });
  });

  it("reports a refusal of a schema-bound request as a refusal", async () => {
    const fetcher = answering(response([{ type: "refusal", refusal: "I can't help with that." }]));
    const error: any = await callTextProvider(openAi, { systemPrompt: "s", input: "i", responseContract: schemaContract("choices", "choices-v2") }, transport(fetcher as typeof fetch))
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "PreparedResponseContractError", diagnosticCode: "provider_refusal", responseId: "resp_01",
      observedUsage: { inputTokens: 20, outputTokens: 9, totalTokens: 29 } });
  });

  const frame = (item: unknown) => "data: " + JSON.stringify(item) + "\n\n";
  const delta = (value: string, index = 0) => frame({ type: "response.output_text.delta", item_id: "msg_01", output_index: 0, content_index: index, delta: value });
  const streamed = (body: string, broken = false) => vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(body)); },
    pull(controller) { if (broken) controller.error(new Error("disconnect")); else controller.close(); }
  }), { headers: { "content-type": "text/event-stream" } }));

  it.each(["added", "done", "terminal"])("limits callbacks and strict decoding to final answers with phases at %s", async when => {
    const answer = JSON.stringify(choices);
    const output = [
      { id: "msg_01", type: "message", content: [text("PRIVATE")] },
      { id: "msg_02", type: "message", phase: "commentary", content: [text("PRIVATE")] },
      { id: "msg_03", type: "message", phase: "final_answer", content: [text(answer)] }
    ];
    const body = output.map((item, output_index) => {
      const part = frame({ type: "response.output_text.delta", item_id: item.id, output_index, content_index: 0, delta: item.content[0]!.text });
      if (when === "terminal") return part;
      const event = frame({ type: "response.output_item." + when, output_index, item });
      return when === "added" ? event + part : part + event;
    }).join("");
    const onChunk = vi.fn();
    const run = (items: unknown[]) => callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk,
      responseContract: schemaContract("choices", "choices-v2", true)
    }, transport(streamed(body + frame({ type: "response.completed", response: response([], { output: items }) })) as typeof fetch));
    await expect(run(output)).resolves.toMatchObject({ content: answer });
    expect(onChunk.mock.calls).toEqual([[answer, answer]]);
    onChunk.mockClear();
    await expect(run([output[0], output[1], { ...output[2], content: [text("changed")] }])).rejects.toBeDefined();
    await expect(run([{ ...output[0], content: [text("changed")] }, ...output.slice(1)])).rejects.toBeDefined();
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("keeps commentary out of failure evidence, partial output and observers", async () => {
    const item = { id: "msg_01", type: "message", phase: "commentary", content: [text("PRIVATE")] };
    const prefix = frame({ type: "response.output_item.added", output_index: 0, item }) + delta("PRIVATE");
    const onChunk = vi.fn();
    const run = (end: string) => callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk },
      transport(streamed(prefix + end, !end) as typeof fetch));
    const terminal = (status: string, fields: Record<string, unknown> = {}) =>
      frame({ type: "response." + status, response: response([], { output: [item], status, ...fields }) });
    await expect(run(terminal("completed"))).rejects.toMatchObject({ code: "empty_output", partialContent: "" });
    await expect(run(terminal("failed", { error: { code: "server_error" } }))).rejects.toMatchObject({ statusCode: 500, partialContent: "" });
    await expect(run(terminal("incomplete", { incomplete_details: { reason: "max_output_tokens" } })))
      .resolves.toMatchObject({ outputLimited: true, content: "" });
    await expect(run(frame({ type: "response.refusal.delta", delta: "PRIVATE" })))
      .rejects.toMatchObject({ code: "provider_refusal", partialContent: "" });
    await expect(run("")).rejects.toMatchObject({ partialContent: "" });
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("delivers an identified final answer before the terminal response", async () => {
    const item = { id: "msg_01", type: "message", phase: "final_answer", content: [text("{}")] };
    const encoder = new TextEncoder();
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const onChunk = vi.fn();
    const result = callTextProvider(openAi, { systemPrompt: "s", input: "i", onChunk }, transport(async () =>
      new Response(stream.readable, { headers: { "content-type": "text/event-stream" } })));
    await writer.write(encoder.encode(frame({ type: "response.output_item.added", output_index: 0, item }) + delta("{}")));
    await writer.write(encoder.encode(": heartbeat\n\n"));
    const shownBeforeTerminal = onChunk.mock.calls.slice();
    await writer.write(encoder.encode(frame({ type: "response.completed", response: response([], { output: [item] }) })));
    await writer.close();
    await expect(result).resolves.toMatchObject({ content: "{}" });
    expect(shownBeforeTerminal).toEqual([["{}", "{}"]]);
  });

  it("publishes verified unphased deltas at completion without waiting for the connection to close", async () => {
    const encoder = new TextEncoder();
    const stream = new TransformStream<Uint8Array, Uint8Array>();
    const writer = stream.writable.getWriter();
    const onChunk = vi.fn();
    const result = callTextProvider(openAi, { systemPrompt: "s", input: "i", onChunk }, transport(async () =>
      new Response(stream.readable, { headers: { "content-type": "text/event-stream" } })));
    await writer.write(encoder.encode(delta("{") + delta("}")));
    await writer.write(encoder.encode(": heartbeat\n\n"));
    expect(onChunk).not.toHaveBeenCalled();
    await writer.write(encoder.encode(frame({ type: "response.completed", response: response([text("{}")]) })));
    await writer.write(encoder.encode(": heartbeat\n\n"));
    const shownBeforeClose = onChunk.mock.calls.slice();
    await writer.close();
    await expect(result).resolves.toMatchObject({ content: "{}" });
    expect(shownBeforeClose).toEqual([["{", "{"], ["}", "{}"]]);
    expect(onChunk.mock.calls).toEqual(shownBeforeClose);
  });

  it.each(["added", "done"])("rejects a message %s event after the completed response", async suffix => {
    const body = delta("{") + delta("}") + frame({ type: "response.completed", response: response([text("{}")]) })
      + frame({ type: "response.output_item." + suffix, output_index: 0,
        item: { id: "msg_01", type: "message", phase: "commentary", content: [text("{}")] } });
    await expect(callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk: vi.fn() },
      transport(streamed(body) as typeof fetch))).rejects.toMatchObject({
      message: "The streamed answer is inconsistent with the provider response.", responseId: "resp_01"
    });
  });

  it("rejects ambiguous message identity before publishing deferred deltas", async () => {
    const first = { id: "msg_01", type: "message", content: [text("PRIVATE")] };
    const last = { ...first, phase: "final_answer", content: [text("{}")] };
    const onChunk = vi.fn();
    const body = delta("PRIVATE") + frame({ type: "response.output_text.delta", output_index: 1,
      content_index: 0, item_id: last.id, delta: "{}" })
      + frame({ type: "response.completed", response: response([], { output: [first, last] }) });
    await expect(callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk },
      transport(streamed(body) as typeof fetch))).rejects.toMatchObject({ partialContent: "" });
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("does not publish pending deltas after a refusal or account rejection", async () => {
    const onChunk = vi.fn(() => { throw new Error("callback must not run"); });
    for (const [event, code] of [
      [{ type: "response.refusal.done", refusal: "PRIVATE" }, "provider_refusal"],
      [{ type: "error", code: "insufficient_quota" }, "provider_account_limit"]
    ] as const) {
      await expect(callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk },
        transport(streamed(delta("part") + frame(event)) as typeof fetch))).rejects.toMatchObject({ code, partialContent: "part" });
    }
    expect(onChunk).not.toHaveBeenCalled();
  });

  it("checks cancellation between deferred callbacks", async () => {
    const abort = new AbortController();
    const reason = new Error("cancel");
    const onChunk = vi.fn(async () => { await Promise.resolve(); abort.abort(reason); });
    const body = delta("{") + delta("}") + frame({ type: "response.completed", response: response([text("{}")]) });
    const priced = { ...openAi, configuration: { modelPrices: { [openAi.model]: { input: "0.01", output: "0.02" } } } };
    await expect(callTextProvider(priced, { input: "i", systemPrompt: "s", onChunk, abortSignal: abort.signal },
      transport(streamed(body) as typeof fetch))).rejects.toBe(reason);
    expect(reason).toMatchObject({
      responseId: "resp_01", returnedModel: openAi.model, observedUsage: { inputTokens: 20, outputTokens: 9 },
      observedReportedCost: { amount: "0.38", currency: "USD" }
    });
    expect(onChunk.mock.calls).toEqual([["{", "{"]]);
  });

  it.each([false, true])("matches terminal text to each streamed part (schema %s)", async strict => {
    const answer = JSON.stringify(choices);
    const end = frame({ type: "response.completed", response: response([text(answer.slice(0, 6)), text(answer.slice(6))]) });
    const parts = delta(answer.slice(0, 6)) + delta(answer.slice(6), 1);
    const onChunk = vi.fn();
    const run = (body: string) => callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk,
      ...(strict ? { responseContract: schemaContract("choices", "choices-v2", true) } : {}) }, transport(streamed(body) as typeof fetch));
    await expect(run(parts + end)).resolves.toMatchObject({ content: answer });
    for (const bad of ["", delta(answer), parts.replace("Go north.", "Go south."), parts.replace("msg_01", "msg_02"),
      parts.replace('"output_index":0', '"output_index":1'), "data: {oops\n\n" + parts]) {
      onChunk.mockClear();
      await expect(run(bad + end)).rejects.toBeDefined();
      expect(onChunk).not.toHaveBeenCalled();
    }
  });

  it.each([false, true])("stops on a failed output recorder (async %s)", async promise => {
    const cause = new Error("PRIVATE lost lease");
    const onChunk = vi.fn(() => { if (promise) return Promise.reject(cause); throw cause; });
    const body = delta("{") + delta("}") + frame({ type: "response.completed", response: response([text("{}")]) });
    const error = await callTextProvider(openAi, { input: "i", systemPrompt: "s", onChunk }, transport(streamed(body) as typeof fetch)).catch(e => e);
    expect(error.cause).toBe(cause);
    expect(JSON.stringify(error)).not.toContain("PRIVATE");
    expect(onChunk).toHaveBeenCalledOnce();
  });

  it.each([openAi, compatible])("retains explicit refusal across a broken $providerType stream", async target => {
    const native = target === openAi;
    for (const strict of [true, false]) for (const partial of [true, false]) for (const broken of [true, false]) {
      const first = native ? frame({ type: "response.created", response: { id: "resp_01", model: target.model } }) : "";
      const prefix = partial ? (native ? delta("{}") : frame({ choices: [{ delta: { content: "{}" } }] })) : "";
      const refusal = native ? (partial ? { type: "response.refusal.delta", delta: "PRIVATE" } : { type: "response.refusal.done", refusal: "PRIVATE" })
        : { id: "resp_01", model: target.model, choices: [partial ? { delta: { refusal: "PRIVATE" } } : { finish_reason: "content_filter" }] };
      const fetcher = streamed(first + prefix + frame(refusal) + (broken ? "" : "data: {oops\n\n"), broken);
      const error = await callTextProvider(target, { input: "i", systemPrompt: "s", onChunk: vi.fn(),
        ...(strict ? { responseContract: schemaContract("choices", "choices-v2", true, target.providerType) } : {})
      }, transport(fetcher as typeof fetch)).catch(e => e);
      expect(error).toMatchObject({ diagnosticCode: "provider_refusal", responseId: "resp_01", returnedModel: target.model });
      expect(JSON.stringify(error)).not.toContain("PRIVATE");
      expect(fetcher).toHaveBeenCalledOnce();
    }
  });

  it("reports a refusal in a streamed schema-bound response as a refusal", async () => {
    const event = (type: string, body: Record<string, unknown>) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
    const stream = event("response.created", { response: { id: "resp_02", status: "in_progress", output: [], usage: null } })
      + event("response.refusal.delta", { item_id: "msg_01", output_index: 0, content_index: 0, delta: "I can't help with that." })
      + event("response.completed", { response: response([{ type: "refusal", refusal: "I can't help with that." }], { id: "resp_02" }) });
    const fetcher = vi.fn(async () => new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    const shown: string[] = [];
    const error: any = await callTextProvider(openAi, { systemPrompt: "s", input: "i", onChunk: (delta: string) => { shown.push(delta); },
      responseContract: schemaContract("choices", "choices-v2", true) }, transport(fetcher as unknown as typeof fetch)).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ name: "PreparedResponseContractError", diagnosticCode: "provider_refusal", responseId: "resp_02" });
    expect(shown).toEqual([]);
  });
});
