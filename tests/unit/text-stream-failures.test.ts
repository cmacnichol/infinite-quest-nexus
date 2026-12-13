import { describe, expect, it } from "vitest";
import type { ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { callTextProvider, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";

/**
 * Streams that fail after the response began. The stream text follows the shapes the providers document, recorded
 * in `docs/review/provider-api-sources`: OpenRouter puts an error object on a chunk whose finish reason is
 * "error", under HTTP 200; LM Studio native sends an `error` event and still closes with `chat.end`.
 */
const openRouter: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/model-a",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", configuration: {}
};
const lmStudio: TextProviderProfile = { ...openRouter, providerType: "lmstudio", baseUrl: "http://lmstudio.test:1234/v1", model: "local/model-a" };
const compatible: TextProviderProfile = { ...openRouter, providerType: "openai_compatible", baseUrl: "http://compatible.test/v1" };

const chunk = (fields: Record<string, unknown>) =>
  `data: ${JSON.stringify({ id: "gen-1", object: "chat.completion.chunk", model: "vendor/model-a", provider: "Upstream", ...fields })}\n\n`;
const text = (content: string) => chunk({ choices: [{ index: 0, delta: { content }, finish_reason: null }] });
const native = (type: string, fields: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

const OPENROUTER_ERROR = text("The door ") + text("opens")
  + chunk({ error: { code: 502, message: "Provider disconnected unexpectedly" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
const OPENROUTER_RATE_LIMIT = text("The door ")
  + chunk({ error: { code: 429, message: "Rate limit exceeded: free-models-per-min" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
const OPENROUTER_NAMED_CODE = text("The door ")
  + chunk({ error: { code: "server_error", message: "Upstream idle timeout" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] });
const FINISH_ERROR_ONLY = text("The door ") + chunk({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }) + "data: [DONE]\n\n";
const CUT_OFF = text("The door ") + text("opens");
const COMPLETE = text("The door ") + text("opens.") + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + "data: [DONE]\n\n";

const LMSTUDIO_START = native("chat.start", { model_instance_id: "local/model-a" }) + native("message.start")
  + native("message.delta", { content: "The door " }) + native("message.delta", { content: "opens" });
const LMSTUDIO_END = (content: string) => native("chat.end", { result: { model_instance_id: "local/model-a",
  output: [{ type: "message", content }], stats: { input_tokens: 12, total_output_tokens: 4 }, response_id: "resp_1" } });
const LMSTUDIO_ERROR = LMSTUDIO_START
  + native("error", { error: { type: "invalid_request", message: "\"model\" is required", code: "missing_required_parameter", param: "model" } })
  + LMSTUDIO_END("The door opens");
const LMSTUDIO_CUT_OFF = LMSTUDIO_START;
const LMSTUDIO_COMPLETE = LMSTUDIO_START + native("message.end") + LMSTUDIO_END("The door opens");

function answering(stream: string): ProviderTransport {
  return {
    fetch: async (_profile, _operation, url) => url.endsWith("/models")
      ? new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
      : new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }),
    validateSdkEndpoint: async () => undefined,
    close: async () => undefined
  };
}

async function run(profile: TextProviderProfile, stream: string) {
  const shown: string[] = [];
  const outcome = await callTextProvider(profile, { systemPrompt: "You are the narrator.", input: "Open the door.",
    onChunk: (delta) => { shown.push(delta); } }, answering(stream)).then((value) => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }));
  return { ...outcome, shown: shown.join("") };
}

describe("a Chat Completions stream that fails after it began", () => {
  it("fails with the provider's message and code when a chunk carries an error object", async () => {
    const { error, shown } = await run(openRouter, OPENROUTER_ERROR);
    expect(error).toMatchObject({ name: "ProviderHttpError", statusCode: 502,
      message: "Provider stream failed: Provider disconnected unexpectedly (502)" });
    // The narration already shown stays with the failure, as it does for a broken connection.
    expect(shown).toBe("The door opens");
    expect(error).toMatchObject({ partialContent: "The door opens", responseId: "gen-1", returnedModel: "vendor/model-a",
      providerFailure: { source: "sse_error", successfulResponseStarted: true, emittedOutput: true } });
  });

  it("keeps the status of a rate limit sent inside the stream", async () => {
    const { error } = await run(openRouter, OPENROUTER_RATE_LIMIT);
    expect(error).toMatchObject({ statusCode: 429, message: "Provider stream failed: Rate limit exceeded: free-models-per-min (429)" });
  });

  it("reports a named code, and treats it as an upstream failure", async () => {
    const { error } = await run(openRouter, OPENROUTER_NAMED_CODE);
    expect(error).toMatchObject({ statusCode: 502, message: "Provider stream failed: Upstream idle timeout (server_error)" });
  });

  it("fails when a choice finishes with the reason \"error\" and no error object", async () => {
    const { error } = await run(compatible, FINISH_ERROR_ONLY);
    expect(error).toMatchObject({ statusCode: 502, message: "Provider stream failed: The provider reported an error.", partialContent: "The door " });
  });

  it("treats a stream that closes without a finish reason or [DONE] as incomplete", async () => {
    for (const profile of [openRouter, compatible]) {
      const { error, shown } = await run(profile, CUT_OFF);
      expect(error).toMatchObject({ name: "ProviderHttpError", statusCode: 502,
        message: "Provider stream ended before the response completed.", partialContent: "The door opens" });
      expect(shown).toBe("The door opens");
    }
  });

  it("still completes a stream that ends properly", async () => {
    const { value, error } = await run(openRouter, COMPLETE);
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ content: "The door opens.", finishReason: "stop" });
  });
});

describe("an LM Studio native stream that fails after it began", () => {
  it("fails on an error event, though chat.end still follows it", async () => {
    const { error, shown } = await run(lmStudio, LMSTUDIO_ERROR);
    expect(error).toMatchObject({ name: "ProviderHttpError", statusCode: 502,
      message: "Provider stream failed: \"model\" is required (missing_required_parameter)", partialContent: "The door opens" });
    expect(shown).toBe("The door opens");
  });

  it("treats a stream that closes without chat.end as incomplete", async () => {
    const { error } = await run(lmStudio, LMSTUDIO_CUT_OFF);
    expect(error).toMatchObject({ statusCode: 502, message: "Provider stream ended before the response completed.", partialContent: "The door opens" });
  });

  it("still completes a stream that ends properly", async () => {
    const { value, error } = await run(lmStudio, LMSTUDIO_COMPLETE);
    expect(error).toBeUndefined();
    expect(value).toMatchObject({ content: "The door opens", responseId: "resp_1" });
  });
});
