import { describe, expect, it } from "vitest";
import type { ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { callTextProvider, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import { readSseFrames } from "../../packages/story-engine/src/providers/text/sse-framer.js";
import { readSseStream } from "../../packages/story-engine/src/providers/text/stream.js";
import { textWires } from "../../packages/story-engine/src/providers/text/wires.js";

/**
 * Pins what the stream reader returns for each text wire dialect: the chunks delivered, the content, the recorded
 * events and the terminal signal. The snapshots were recorded before the reader was split into a framer and
 * per-dialect interpreters.
 */
type Dialect = "openai_chat" | "lmstudio_native";

const URLS: Record<Dialect, string> = {
  openai_chat: "https://openrouter.ai/api/v1/chat/completions",
  lmstudio_native: "http://lmstudio.test:1234/api/v1/chat"
};

function profile(dialect: Dialect): TextProviderProfile {
  return {
    providerType: dialect === "lmstudio_native" ? "lmstudio" : "openrouter",
    baseUrl: dialect === "lmstudio_native" ? "http://lmstudio.test:1234/v1" : "https://openrouter.ai/api/v1",
    model: "vendor/model-a", contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", configuration: {}
  };
}

/** Splits the text into byte chunks, so events and multi-byte characters arrive across reads. */
function streamed(text: string, chunkBytes: number): Response {
  const bytes = new TextEncoder().encode(text);
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkBytes) controller.enqueue(bytes.slice(offset, offset + chunkBytes));
      controller.close();
    }
  }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

async function read(dialect: Dialect, text: string, options: { chunkBytes?: number; strict?: boolean } = {}) {
  const chunks: string[] = [];
  const structuredErrors: unknown[] = [];
  try {
    const result = await readSseStream(streamed(text, options.chunkBytes ?? 1_000_000), (delta) => { chunks.push(delta); },
      textWires[dialect].interpretStream, profile(dialect), "story generation", URLS[dialect], options.strict ?? false, (frame) => { structuredErrors.push(frame); });
    return { ...result, chunks, structuredErrors };
  } catch (error) {
    const failure = error as Error & { partialContent?: string };
    return { error: failure.message, partialContent: failure.partialContent, chunks, structuredErrors };
  }
}

const data = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const chat = (content: string, extra: Record<string, unknown> = {}) =>
  data({ id: "gen-1", model: "vendor/model-a", provider: "Region", choices: [{ index: 0, delta: { content }, finish_reason: null }], ...extra });
const chatEnd = data({ id: "gen-1", model: "vendor/model-a", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
const chatUsage = data({ id: "gen-1", choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, prompt_tokens_details: { cached_tokens: 8 } } });
const DONE = "data: [DONE]\n\n";

const CHAT_STREAMS: Record<string, string> = {
  "deltas, finish reason, usage and done": chat("The door ") + chat("opens — ") + chat("slowly.") + chatEnd + chatUsage + DONE,
  "carriage returns": (chat("The door ") + chat("opens.") + chatEnd + DONE).replaceAll("\n", "\r\n"),
  "comment lines": ": OPENROUTER PROCESSING\n\n" + chat("The door ") + ": OPENROUTER PROCESSING\n\n" + chat("opens.") + chatEnd + DONE,
  "done without a finish reason": chat("The door opens.") + DONE,
  "finish reason without done": chat("The door opens.") + chatEnd,
  "neither finish reason nor done": chat("The door ") + chat("opens."),
  "legacy text completions": data({ id: "cmpl-1", choices: [{ text: "The door " }] }) + data({ id: "cmpl-1", choices: [{ text: "opens.", finish_reason: "stop" }] }) + DONE,
  "malformed event": chat("The door ") + "data: {not json\n\n" + chat("opens.") + chatEnd + DONE,
  "error object in a chunk": chat("The door ") + data({ id: "gen-1", error: { code: 502, message: "Upstream failed" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] }) + DONE,
  "two data lines in one event": `data: ${JSON.stringify({ choices: [{ delta: { content: "The door " } }] })}\ndata: ${JSON.stringify({ choices: [{ delta: { content: "opens." }, finish_reason: "stop" }] })}\n\n${DONE}`,
  "empty and null deltas": chat("") + data({ choices: [{ delta: { content: null } }] }) + chat("Open.") + chatEnd + DONE
};

const native = (type: string, body: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const nativeResult = {
  model_instance_id: "vendor/model-a", response_id: "resp_1",
  output: [{ type: "reasoning", content: "Think." }, { type: "message", content: "The door opens." }],
  stats: { input_tokens: 12, total_output_tokens: 5, tokens_per_second: 20.5, time_to_first_token_seconds: 0.4 }
};

const NATIVE_STREAMS: Record<string, string> = {
  "progress, reasoning, deltas and end": native("chat.start", { model_instance_id: "vendor/model-a" })
    + native("model_load.start") + native("model_load.progress", { progress: 0.5 }) + native("model_load.end", { load_time_seconds: 1.5 })
    + native("prompt_processing.start") + native("prompt_processing.end")
    + native("reasoning.start") + native("reasoning.delta", { content: "Think." }) + native("reasoning.end")
    + native("message.start") + native("message.delta", { content: "The door " }) + native("message.delta", { content: "opens." }) + native("message.end")
    + native("chat.end", { result: nativeResult }),
  "end without deltas": native("chat.start") + native("chat.end", { result: nativeResult }),
  "error event": native("chat.start") + native("message.delta", { content: "The door " }) + native("error", { error: { type: "unknown", message: "Model crashed" } }) + native("chat.end", { result: { ...nativeResult, output: [{ type: "message", content: "The door " }] } }),
  "deltas without end": native("chat.start") + native("message.delta", { content: "The door " }) + native("message.delta", { content: "opens." })
};

describe("text stream golden reads", () => {
  for (const [name, text] of Object.entries(CHAT_STREAMS)) {
    it(`openai_chat: ${name}`, async () => {
      expect(await read("openai_chat", text)).toMatchSnapshot();
    });
    it(`openai_chat in 7-byte reads: ${name}`, async () => {
      expect(await read("openai_chat", text, { chunkBytes: 7 })).toEqual(await read("openai_chat", text));
    });
  }
  it("openai_chat under a response contract: malformed event", async () => {
    expect(await read("openai_chat", CHAT_STREAMS["malformed event"]!, { strict: true })).toMatchSnapshot();
  });
  for (const [name, text] of Object.entries(NATIVE_STREAMS)) {
    it(`lmstudio_native: ${name}`, async () => {
      expect(await read("lmstudio_native", text)).toMatchSnapshot();
    });
    it(`lmstudio_native in 7-byte reads: ${name}`, async () => {
      expect(await read("lmstudio_native", text, { chunkBytes: 7 })).toEqual(await read("lmstudio_native", text));
    });
  }
});

describe("an event left unterminated when the stream closes", () => {
  it("openai_chat reads a final chunk that has no blank line after it", async () => {
    const result = await read("openai_chat", chat("The door ") + chatEnd.trimEnd());
    expect(result).toMatchObject({ content: "The door ", terminalSignal: true });
  });

  it("openai_chat reads a final done line that has no blank line after it", async () => {
    const result = await read("openai_chat", chat("The door opens.") + "data: [DONE]");
    expect(result).toMatchObject({ content: "The door opens.", terminalSignal: true });
  });

  it("lmstudio_native reads a final chat.end that has no blank line after it", async () => {
    const result = await read("lmstudio_native", native("message.delta", { content: "The door " }) + native("chat.end", { result: nativeResult }).trimEnd(), { chunkBytes: 7 });
    expect(result).toMatchObject({ content: "The door opens.", terminalSignal: true });
    expect((result as { finalData: Record<string, unknown> }).finalData.stats).toEqual(nativeResult.stats);
  });
});

describe("server-sent event framer", () => {
  async function frames(text: string, chunkBytes = 1_000_000) {
    const seen = [];
    for await (const frame of readSseFrames(streamed(text, chunkBytes))) seen.push({ event: frame.event, data: frame.data });
    return seen;
  }

  it("yields named and unnamed events and skips comments, ids and events without data", async () => {
    const text = ": keep-alive\n\nevent: message_start\ndata: {\"a\":1}\n\nid: 7\nretry: 100\n\ndata: {\"b\":2}\n\nevent: ping\n\n";
    expect(await frames(text)).toEqual([{ event: "message_start", data: "{\"a\":1}" }, { event: null, data: "{\"b\":2}" }]);
    expect(await frames(text.replaceAll("\n", "\r\n"), 3)).toEqual(await frames(text));
  });

  it("joins the data lines of one event", async () => {
    expect(await frames("event: delta\ndata: {\"text\":\ndata: \"split\"}\n\n")).toEqual([{ event: "delta", data: "{\"text\":\n\"split\"}" }]);
  });

  it("stops reading past the size limit", async () => {
    const read = async () => { for await (const _ of readSseFrames(streamed("data: 1\n\n".repeat(50), 16), 64)) { /* drain */ } };
    await expect(read()).rejects.toThrow(/too large|limit|exceed/i);
  });
});

describe("one JSON document spread over the data lines of one event", () => {
  it("is read as one event", async () => {
    const result = await read("openai_chat", "data: {\"choices\":[{\"delta\":\ndata: {\"content\":\"Open.\"},\"finish_reason\":\"stop\"}]}\n\n");
    expect(result).toMatchObject({ content: "Open.", terminalSignal: true });
  });
});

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
