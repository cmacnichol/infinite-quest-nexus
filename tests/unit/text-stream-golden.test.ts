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
type Dialect = "openai_chat" | "lmstudio_native" | "anthropic_messages" | "openai_responses";

const URLS: Record<Dialect, string> = {
  openai_chat: "https://openrouter.ai/api/v1/chat/completions",
  lmstudio_native: "http://lmstudio.test:1234/api/v1/chat",
  anthropic_messages: "https://api.anthropic.com/v1/messages",
  openai_responses: "https://api.openai.com/v1/responses"
};

function profile(dialect: Dialect): TextProviderProfile {
  return {
    providerType: dialect === "lmstudio_native" ? "lmstudio" : dialect === "anthropic_messages" ? "anthropic"
      : dialect === "openai_responses" ? "openai" : "openrouter",
    baseUrl: dialect === "lmstudio_native" ? "http://lmstudio.test:1234/v1"
      : dialect === "anthropic_messages" ? "https://api.anthropic.com"
        : dialect === "openai_responses" ? "https://api.openai.com/v1" : "https://openrouter.ai/api/v1",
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

/**
 * Anthropic Messages streams, in the event shapes recorded in `docs/review/provider-api-sources/anthropic.md`:
 * every event is named, a ping can come anywhere, a thinking block comes before the text, usage is cumulative and
 * `message_stop` closes the stream.
 */
const messages = (type: string, body: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const messageStart = (usage: Record<string, unknown> = { input_tokens: 25, output_tokens: 1 }) => messages("message_start", { message: {
  id: "msg_01", type: "message", role: "assistant", content: [], model: "claude-test-model-20260101", stop_reason: null, stop_sequence: null, usage } });
const textBlockStart = (index = 0) => messages("content_block_start", { index, content_block: { type: "text", text: "" } });
const textDelta = (text: string, index = 0) => messages("content_block_delta", { index, delta: { type: "text_delta", text } });
const blockStop = (index = 0) => messages("content_block_stop", { index });
const messageDelta = (stop_reason: string | null, usage: Record<string, unknown> = { output_tokens: 15 }) =>
  messages("message_delta", { delta: { stop_reason, stop_sequence: null }, usage });
const messageStop = messages("message_stop");
const thinkingBlock = messages("content_block_start", { index: 0, content_block: { type: "thinking", thinking: "", signature: "" } })
  + messages("content_block_delta", { index: 0, delta: { type: "thinking_delta", thinking: "Consider the door." } })
  + messages("content_block_delta", { index: 0, delta: { type: "signature_delta", signature: "c2lnbmF0dXJl" } }) + blockStop(0);
const MESSAGES_OPENING = messageStart() + textBlockStart() + messages("ping") + textDelta("The door ") + textDelta("opens");

const MESSAGES_STREAMS: Record<string, string> = {
  "start, ping, deltas, stop reason and stop": MESSAGES_OPENING + textDelta(" — slowly.") + blockStop() + messageDelta("end_turn") + messageStop,
  "thinking before the text": messageStart() + thinkingBlock + textBlockStart(1) + textDelta("The door opens.", 1) + blockStop(1)
    + messageDelta("end_turn") + messageStop,
  "an unknown event and an unknown delta": messageStart() + messages("future_event", { detail: "new" }) + textBlockStart()
    + messages("content_block_delta", { index: 0, delta: { type: "future_delta", value: "ignored" } }) + textDelta("Open.") + blockStop()
    + messageDelta("end_turn") + messageStop,
  "cumulative usage over two closing events": MESSAGES_OPENING + blockStop() + messageDelta(null, { output_tokens: 9 })
    + messageDelta("max_tokens", { input_tokens: 25, cache_read_input_tokens: 900, cache_creation_input_tokens: 90, output_tokens: 15 }) + messageStop,
  "overload error event": MESSAGES_OPENING + messages("error", { error: { type: "overloaded_error", message: "Overloaded" } }),
  "closed without the stop event": MESSAGES_OPENING + blockStop() + messageDelta("end_turn")
};

/**
 * OpenAI Responses streams, in the event shapes recorded in `docs/review/provider-api-sources/openai.md`: every event
 * is named and its `type` matches the name, a reasoning item can come before the message, the terminal event
 * carries the whole response with its usage, and the docs do not say that `[DONE]` follows.
 */
const responses = (type: string, body: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`;
const responseObject = (fields: Record<string, unknown>) => ({ id: "resp_123", object: "response", model: "gpt-test-model-2026-01-01",
  store: false, error: null, incomplete_details: null, output: [], usage: null, ...fields });
const responseCreated = responses("response.created", { sequence_number: 0, response: responseObject({ status: "in_progress" }) });
const outputText = (delta: string) => responses("response.output_text.delta", { item_id: "msg_123", output_index: 1, content_index: 0, delta, logprobs: [] });
const RESPONSES_USAGE = { input_tokens: 40, input_tokens_details: { cached_tokens: 32, cache_write_tokens: 0 },
  output_tokens: 20, output_tokens_details: { reasoning_tokens: 12 }, total_tokens: 60 };
const message = (text: string) => ({ id: "msg_123", type: "message", role: "assistant", status: "completed",
  content: [{ type: "output_text", text, annotations: [], logprobs: [] }] });
const responseCompleted = (text: string, fields: Record<string, unknown> = {}) => responses("response.completed",
  { response: responseObject({ status: "completed", output: [{ id: "rs_1", type: "reasoning", summary: [] }, message(text)], usage: RESPONSES_USAGE, ...fields }) });
const reasoningItem = responses("response.output_item.added", { output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } })
  + responses("response.reasoning_summary_text.delta", { item_id: "rs_1", output_index: 0, summary_index: 0, delta: "Consider the door." })
  + responses("response.output_item.done", { output_index: 0, item: { id: "rs_1", type: "reasoning", summary: [] } });
const RESPONSES_OPENING = responseCreated + responses("response.in_progress", { response: responseObject({ status: "in_progress" }) })
  + reasoningItem + responses("response.output_item.added", { output_index: 1, item: { id: "msg_123", type: "message", role: "assistant", content: [] } })
  + outputText("The door ") + outputText("opens");

const RESPONSES_STREAMS: Record<string, string> = {
  "created, reasoning, deltas and completed": RESPONSES_OPENING + outputText(" — slowly.")
    + responses("response.output_text.done", { item_id: "msg_123", output_index: 1, content_index: 0, text: "The door opens — slowly." })
    + responseCompleted("The door opens — slowly."),
  "completed followed by [DONE]": RESPONSES_OPENING + responseCompleted("The door opens") + "data: [DONE]\n\n",
  "comment line and an unknown event": ": Intermediate response events omitted.\n\n" + responseCreated + responses("response.future_event", { detail: "new" })
    + outputText("Open.") + responseCompleted("Open."),
  "incomplete at the output limit": RESPONSES_OPENING + responses("response.incomplete", { response: responseObject({ status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" }, output: [message("The door opens")], usage: RESPONSES_USAGE }) }),
  "failed": RESPONSES_OPENING + responses("response.failed", { response: responseObject({ status: "failed",
    error: { code: "server_error", message: "The model failed to generate a response." } }) }),
  "error event and the stream ends": RESPONSES_OPENING + responses("error", { code: "ERR_SOMETHING", message: "Something went wrong", param: null }),
  "closed without a terminal event": RESPONSES_OPENING,
  "[DONE] without a terminal event": RESPONSES_OPENING + "data: [DONE]\n\n"
};

describe("text stream golden reads", () => {
  for (const [name, text] of Object.entries(RESPONSES_STREAMS)) {
    it(`openai_responses: ${name}`, async () => {
      expect(await read("openai_responses", text)).toMatchSnapshot();
    });
    it(`openai_responses in 7-byte reads: ${name}`, async () => {
      expect(await read("openai_responses", text, { chunkBytes: 7 })).toEqual(await read("openai_responses", text));
    });
  }
  for (const [name, text] of Object.entries(MESSAGES_STREAMS)) {
    it(`anthropic_messages: ${name}`, async () => {
      expect(await read("anthropic_messages", text)).toMatchSnapshot();
    });
    it(`anthropic_messages in 7-byte reads: ${name}`, async () => {
      expect(await read("anthropic_messages", text, { chunkBytes: 7 })).toEqual(await read("anthropic_messages", text));
    });
  }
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
  it("reports the upstream status without copying an error chunk's message", async () => {
    const { error, shown } = await run(openRouter, OPENROUTER_ERROR);
    expect(error).toMatchObject({ name: "ProviderHttpError", statusCode: 502,
      message: "Provider stream failed, HTTP 200, upstream 502. The provider is temporarily unavailable." });
    // The narration already shown stays with the failure, as it does for a broken connection.
    expect(shown).toBe("The door opens");
    expect(error).toMatchObject({ partialContent: "The door opens", responseId: "gen-1", returnedModel: "vendor/model-a",
      providerFailure: { source: "sse_error", successfulResponseStarted: true, emittedOutput: true } });
  });

  it("keeps the status of a rate limit sent inside the stream", async () => {
    const { error } = await run(openRouter, OPENROUTER_RATE_LIMIT);
    expect(error).toMatchObject({ statusCode: 429, message: "Provider stream failed, HTTP 200, upstream 429. The provider rate limit was reached." });
  });

  it("reports a named code, and treats it as an upstream failure", async () => {
    const { error } = await run(openRouter, OPENROUTER_NAMED_CODE);
    expect(error).toMatchObject({ statusCode: 502, message: "Provider stream failed, HTTP 200. The provider is temporarily unavailable. (server_error)" });
  });

  it("fails when a choice finishes with the reason \"error\" and no error object", async () => {
    const { error } = await run(compatible, FINISH_ERROR_ONLY);
    expect(error).toMatchObject({ statusCode: 502, message: "Provider stream failed, HTTP 200.", partialContent: "The door " });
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

/**
 * From dialect revision 2 an OpenRouter request does not send `stream_options.include_usage`: OpenRouter documents
 * it as having no effect, and returns usage in every stream. Its usage chunk comes before `[DONE]` and, unlike
 * OpenAI's, has one choice with an empty delta that repeats the finish reason
 * (`docs/review/provider-api-sources/openrouter.md`).
 */
describe("an OpenRouter stream at dialect revision 2", () => {
  const usageChunk = chunk({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15, cost: 0.0004, prompt_tokens_details: { cached_tokens: 8 } } });
  const stream = text("The door ") + text("opens.") + chunk({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) + usageChunk + "data: [DONE]\n\n";

  it("asks for no usage and still records the usage the stream reports", async () => {
    const bodies: string[] = [];
    const transport: ProviderTransport = { ...answering(stream), fetch: async (target, operation, url, init) => {
      if (typeof init.body === "string") bodies.push(init.body);
      return answering(stream).fetch(target, operation, url, init);
    } };
    const value = await callTextProvider({ ...openRouter, dialectRevision: 2 }, { systemPrompt: "You are the narrator.", input: "Open the door.", onChunk: () => undefined }, transport);
    expect(bodies).toHaveLength(1);
    expect(JSON.parse(bodies[0]!)).toMatchObject({ stream: true, max_completion_tokens: 4_096 });
    expect(JSON.parse(bodies[0]!)).not.toHaveProperty("stream_options");
    expect(JSON.parse(bodies[0]!)).not.toHaveProperty("max_tokens");
    expect(value).toMatchObject({ content: "The door opens.", finishReason: "stop", usageReported: true,
      usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cachedInputTokens: 8 }, reportedCost: { amount: "0.0004", currency: "USD" } });
  });
});

describe("an LM Studio native stream that fails after it began", () => {
  it("fails on an error event, though chat.end still follows it", async () => {
    const { error, shown } = await run(lmStudio, LMSTUDIO_ERROR);
    expect(error).toMatchObject({ name: "ProviderHttpError", statusCode: 502,
      message: "Provider stream failed, HTTP 200. The provider rejected a request parameter. (invalid_request, missing_required_parameter)", partialContent: "The door opens" });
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

describe("an Anthropic Messages stream", () => {
  const anthropic: TextProviderProfile = { ...openRouter, providerType: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-test-model" };

  it("shows each text delta as it arrives and records the stop reason and usage", async () => {
    const result = await run(anthropic, MESSAGES_STREAMS["start, ping, deltas, stop reason and stop"]!);
    expect(result.error).toBeUndefined();
    expect(result.shown).toBe("The door opens — slowly.");
    expect(result.value).toMatchObject({
      content: "The door opens — slowly.", responseId: "msg_01", finishReason: "end_turn", outputLimited: false,
      returnedModel: "claude-test-model", usage: { inputTokens: 25, outputTokens: 15, totalTokens: 40 }, usageReported: true
    });
    expect(JSON.parse(result.value!.preparedRequest!.body)).toMatchObject({ stream: true });
  });

  it("shows no thinking content", async () => {
    const result = await run(anthropic, MESSAGES_STREAMS["thinking before the text"]!);
    expect(result).toMatchObject({ shown: "The door opens.", value: { content: "The door opens." } });
  });

  it("takes the totals from the last closing event and reports the token limit", async () => {
    const result = await run(anthropic, MESSAGES_STREAMS["cumulative usage over two closing events"]!);
    expect(result.value).toMatchObject({
      finishReason: "max_tokens", outputLimited: true,
      usage: { inputTokens: 1015, outputTokens: 15, totalTokens: 1030, cachedInputTokens: 900, cacheWriteInputTokens: 90 }
    });
  });

  it("fails on an overload error event and keeps the text shown so far", async () => {
    const result = await run(anthropic, MESSAGES_STREAMS["overload error event"]!);
    expect(result.value).toBeUndefined();
    expect(result.error).toMatchObject({
      statusCode: 529, routeFailureReason: "provider_unavailable", message: "Provider stream failed, HTTP 200. The provider is temporarily unavailable. (overloaded_error)",
      partialContent: "The door opens", providerResponseId: "msg_01", observedUsage: { inputTokens: 25, outputTokens: 1, totalTokens: 26 }
    });
    expect(result.shown).toBe("The door opens");
  });

  it("reports a rate limit inside a stream as a rate limit", async () => {
    const result = await run(anthropic, MESSAGES_OPENING + messages("error", { error: { type: "rate_limit_error", message: "Too many requests." } }));
    expect(result.error).toMatchObject({ statusCode: 429, message: "Provider stream failed, HTTP 200. The provider rate limit was reached. (rate_limit_error)" });
    expect(result.error).not.toHaveProperty("routeFailureReason");
  });

  it("fails as incomplete when the stream closes without the stop event", async () => {
    const result = await run(anthropic, MESSAGES_STREAMS["closed without the stop event"]!);
    expect(result.value).toBeUndefined();
    expect(result.error).toMatchObject({
      statusCode: 502, message: "Provider stream ended before the response completed.", partialContent: "The door opens"
    });
  });

  it("keeps the response id and usage when the connection breaks while the stream is read", async () => {
    const opening = new TextEncoder().encode(MESSAGES_OPENING);
    const transport: ProviderTransport = {
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(opening); },
        pull(controller) { controller.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })); }
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
      validateSdkEndpoint: async () => undefined, close: async () => undefined
    };
    const shown: string[] = [];
    const error = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", onChunk: (delta) => { shown.push(delta); } }, transport)
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({
      partialContent: "The door opens", responseId: "msg_01", providerResponseId: "msg_01",
      observedUsage: { inputTokens: 25, outputTokens: 1, totalTokens: 26 }
    });
    expect(shown.join("")).toBe("The door opens");
  });

  it("fails a refusal that arrives in the closing event", async () => {
    const result = await run(anthropic, MESSAGES_OPENING + blockStop() + messageDelta("refusal") + messageStop);
    expect(result.error).toMatchObject({ routeFailureReason: "refusal", diagnosticCode: "provider_refusal", partialContent: "The door opens" });
  });

  it("reads a whole JSON response answered to a streamed request", async () => {
    const transport: ProviderTransport = {
      fetch: async () => Response.json({ id: "msg_02", model: "claude-test-model", content: [{ type: "text", text: "Whole." }],
        stop_reason: "end_turn", usage: { input_tokens: 3, output_tokens: 2 } }),
      validateSdkEndpoint: async () => undefined, close: async () => undefined
    };
    const shown: string[] = [];
    const result = await callTextProvider(anthropic, { systemPrompt: "s", input: "i", onChunk: (delta) => { shown.push(delta); } }, transport);
    expect(result).toMatchObject({ content: "Whole.", responseId: "msg_02" });
    expect(shown).toEqual([]);
  });
});

/**
 * From dialect revision 3 an Anthropic request marks the end of the world's rules and canon. Two turns of one campaign
 * repeat that block exactly while the facts and the ledger after it grow, so the first turn writes the cache and the
 * second reads it. The counts are in the shapes recorded in `docs/review/provider-api-sources/anthropic.md`.
 */
describe("a repeat Anthropic turn at dialect revision 3", () => {
  const anthropic: TextProviderProfile = {
    ...openRouter, providerType: "anthropic", baseUrl: "https://api.anthropic.com", model: "claude-test-model", dialectRevision: 3
  };
  const turnInput = (turn: number, ledger: readonly string[]) => JSON.stringify({
    authoritative_context: {
      authoritativeRules: ["Magic has a cost."], worldCanon: { name: "Vale", era: "After the flood" },
      protectedFacts: [{ id: "f1", content: "The gate is shut." }], storyLedger: { entries: ledger }, currentScene: { turn }
    },
    current_turn_input: { mode: "action", text: "Open the door." }
  });
  const turn = (usage: Record<string, unknown>) => messageStart({ ...usage, output_tokens: 1 }) + textBlockStart() + textDelta("The door opens.")
    + blockStop() + messageDelta("end_turn", { output_tokens: 15 }) + messageStop;

  it("prices both reported write lifetimes on completed and interrupted Messages streams", async () => {
    const request = { systemPrompt: "System", input: "Input", onChunk: () => undefined };
    const profile = { ...anthropic, configuration: { modelPrices: { [anthropic.model]: {
      input: "0.001", output: "0.002", cacheWrite5m: "0.003", cacheWrite1h: "0.006"
    } } } };
    const usage = { input_tokens: 10, output_tokens: 1, cache_creation_input_tokens: 90,
      cache_creation: { ephemeral_5m_input_tokens: 60, ephemeral_1h_input_tokens: 30 } };
    expect((await callTextProvider(profile, request, answering(turn(usage)))).reportedCost).toEqual({ amount: "0.4", currency: "USD" });
    await expect(callTextProvider(profile, request, answering(messageStart(usage) + textBlockStart())))
      .rejects.toMatchObject({ observedReportedCost: { amount: "0.372", currency: "USD" } });
  });

  it("preserves explicit gateway charges from completed and interrupted Messages streams", async () => {
    const request = { systemPrompt: "System", input: "Input", onChunk: () => undefined };
    const charge = { amount: "0.01", currency: "USD" };
    const usage = { input_tokens: 10, cost: 0.01 };
    expect((await callTextProvider(anthropic, request, answering(turn(usage)))).reportedCost).toEqual(charge);
    await expect(callTextProvider(anthropic, request, answering(messageStart(usage) + textBlockStart())))
      .rejects.toMatchObject({ observedReportedCost: charge });
  });

  it("writes the cache on the first turn and reads it on the next", async () => {
    const bodies: Array<{ system: unknown; messages: Array<{ content: Array<{ text: string; cache_control?: unknown }> }> }> = [];
    const streams = [
      turn({ input_tokens: 40, cache_creation_input_tokens: 1_200, cache_read_input_tokens: 0 }),
      turn({ input_tokens: 55, cache_creation_input_tokens: 0, cache_read_input_tokens: 1_200 })
    ];
    const transport: ProviderTransport = { ...answering(""), fetch: async (target, operation, url, init) => {
      bodies.push(JSON.parse(String(init.body)));
      return answering(streams[bodies.length - 1]!).fetch(target, operation, url, init);
    } };
    const first = await callTextProvider(anthropic, { systemPrompt: "You are the narrator.", input: turnInput(1, []), onChunk: () => undefined }, transport);
    const second = await callTextProvider(anthropic, { systemPrompt: "You are the narrator.", input: turnInput(2, ["Open the door."]), onChunk: () => undefined }, transport);

    const [marked, rest] = [0, 1].map((index) => bodies.map((body) => body.messages[0]!.content[index]!));
    expect(marked![0]).toEqual(marked![1]);
    expect(marked![0]!.cache_control).toEqual({ type: "ephemeral", ttl: "1h" });
    expect(rest![0]!.text).not.toBe(rest![1]!.text);
    expect(bodies.map((body) => body.system)).toEqual(["You are the narrator.", "You are the narrator."]);

    expect(first.usage).toEqual({ inputTokens: 1_240, outputTokens: 15, totalTokens: 1_255, cachedInputTokens: 0, cacheWriteInputTokens: 1_200 });
    expect(second.usage).toEqual({ inputTokens: 1_255, outputTokens: 15, totalTokens: 1_270, cachedInputTokens: 1_200, cacheWriteInputTokens: 0 });
  });
});

/**
 * From dialect revision 4 an OpenRouter request to a model the job froze as one with a cache-write price marks the end
 * of the world's rules and canon. Two turns of one campaign repeat that part exactly, so the first turn writes the
 * cache and the second reads it, in the usage fields recorded in `docs/review/provider-api-sources/openrouter.md`.
 * The session header is sent as before.
 */
describe("a repeat OpenRouter turn at dialect revision 4", () => {
  const priced: TextProviderProfile = { ...openRouter, model: "vendor/model-a", dialectRevision: 4, cacheMarkerModel: "vendor/model-a" };
  const turnInput = (turn: number, ledger: readonly string[]) => JSON.stringify({
    authoritative_context: {
      authoritativeRules: ["Magic has a cost."], worldCanon: { name: "Vale" },
      protectedFacts: [], storyLedger: { entries: ledger }, currentScene: { turn }
    },
    current_turn_input: { mode: "action", text: "Open the door." }
  });
  const turn = (details: Record<string, unknown>) => text("The door opens.")
    + chunk({ choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1_300, completion_tokens: 15, total_tokens: 1_315, prompt_tokens_details: details } })
    + "data: [DONE]\n\n";

  it("writes the cache on the first turn and reads it on the next, with the session header unchanged", async () => {
    const sent: Array<{ body: { messages: Array<{ role: string; content: unknown }> }; headers: Record<string, string> }> = [];
    const streams = [turn({ cached_tokens: 0, cache_write_tokens: 1_200 }), turn({ cached_tokens: 1_200, cache_write_tokens: 0 })];
    const transport: ProviderTransport = { ...answering(""), fetch: async (target, operation, url, init) => {
      sent.push({ body: JSON.parse(String(init.body)), headers: init.headers as Record<string, string> });
      return answering(streams[sent.length - 1]!).fetch(target, operation, url, init);
    } };
    const call = (input: string) => callTextProvider(priced,
      { systemPrompt: "You are the narrator.", input, onChunk: () => undefined, sessionKey: "campaign-session" } as never, transport);
    const first = await call(turnInput(1, []));
    const second = await call(turnInput(2, ["Open the door."]));

    const parts = sent.map((request) => request.body.messages[1]!.content as Array<{ text: string; cache_control?: unknown }>);
    expect(parts[0]![0]).toEqual(parts[1]![0]);
    expect(parts[0]![0]!.cache_control).toEqual({ type: "ephemeral" });
    expect(parts[0]![1]!.text).not.toBe(parts[1]![1]!.text);
    for (const request of sent) expect(request.headers["x-session-id"]).toBe("campaign-session");

    expect(first.usage).toMatchObject({ inputTokens: 1_300, cachedInputTokens: 0, cacheWriteInputTokens: 1_200 });
    expect(second.usage).toMatchObject({ inputTokens: 1_300, cachedInputTokens: 1_200, cacheWriteInputTokens: 0 });
  });
});

describe("an OpenAI Responses stream", () => {
  const openAi: TextProviderProfile = { ...openRouter, providerType: "openai", baseUrl: "https://api.openai.com/v1", model: "gpt-test-model" };

  it("shows each text delta as it arrives, shows no reasoning, and records the usage from the completed event", async () => {
    const result = await run(openAi, RESPONSES_STREAMS["created, reasoning, deltas and completed"]!);
    expect(result.error).toBeUndefined();
    expect(result.shown).toBe("The door opens — slowly.");
    expect(result.value).toMatchObject({
      content: "The door opens — slowly.", responseId: "resp_123", finishReason: "completed", outputLimited: false,
      returnedModel: "gpt-test-model-2026-01-01", usageReported: true,
      usage: { inputTokens: 40, outputTokens: 20, totalTokens: 60, cachedInputTokens: 32 },
      rawMetadata: { reasoningTokens: 12 }
    });
    expect(JSON.parse(result.value!.preparedRequest!.body)).toMatchObject({ stream: true, store: false });
  });

  it("ignores a [DONE] line after the completed event", async () => {
    const result = await run(openAi, RESPONSES_STREAMS["completed followed by [DONE]"]!);
    expect(result).toMatchObject({ shown: "The door opens", value: { content: "The door opens", finishReason: "completed" } });
  });

  it("reports a response cut at the output limit as cut off, with its usage", async () => {
    const result = await run(openAi, RESPONSES_STREAMS["incomplete at the output limit"]!);
    expect(result.error).toBeUndefined();
    expect(result.value).toMatchObject({ content: "The door opens", finishReason: "max_output_tokens", outputLimited: true,
      usage: { inputTokens: 40, outputTokens: 20 } });
  });

  it("fails an incomplete response stopped by the content filter as a refusal", async () => {
    const result = await run(openAi, RESPONSES_OPENING + responses("response.incomplete", { response: responseObject({ status: "incomplete",
      incomplete_details: { reason: "content_filter" } }) }));
    expect(result.error).toMatchObject({ routeFailureReason: "refusal", diagnosticCode: "provider_refusal", partialContent: "The door opens" });
  });

  it("fails an incomplete response stopped for another reason", async () => {
    const result = await run(openAi, RESPONSES_OPENING + responses("response.incomplete", { response: responseObject({ status: "incomplete",
      incomplete_details: { reason: "reasoning_deadline_exceeded" } }) }));
    expect(result.error).toMatchObject({ statusCode: 502, partialContent: "The door opens",
      message: "Provider stopped before the response completed (incomplete: reasoning_deadline_exceeded)." });
  });

  it("fails a failed response with the status its code would have had, and keeps the text shown so far", async () => {
    const result = await run(openAi, RESPONSES_STREAMS["failed"]!);
    expect(result.value).toBeUndefined();
    expect(result.error).toMatchObject({ statusCode: 500, routeFailureReason: "provider_unavailable", partialContent: "The door opens",
      providerResponseId: "resp_123", message: "Provider stream failed, HTTP 200. The provider is temporarily unavailable. (server_error)" });
    expect(result.shown).toBe("The door opens");
  });

  it("fails on an error event, whether the stream then ends or a failed event follows", async () => {
    const failed = responses("response.failed", { response: responseObject({ status: "failed", error: { code: "server_error", message: "Failed." } }) });
    for (const stream of [RESPONSES_STREAMS["error event and the stream ends"]!, RESPONSES_STREAMS["error event and the stream ends"]! + failed]) {
      const result = await run(openAi, stream);
      expect(result.error).toMatchObject({ name: "ProviderHttpError", statusCode: 502, partialContent: "The door opens",
        responseId: "resp_123", message: "Provider stream failed, HTTP 200." });
      expect(result.shown).toBe("The door opens");
    }
  });

  it("reports a rate limit inside a stream as a rate limit", async () => {
    const result = await run(openAi, RESPONSES_OPENING + responses("error", { code: "rate_limit_exceeded", message: "Too many requests.", param: null }));
    expect(result.error).toMatchObject({ statusCode: 429, message: "Provider stream failed, HTTP 200. The provider rate limit was reached. (rate_limit_exceeded)" });
    expect(result.error).not.toHaveProperty("routeFailureReason");
  });

  it("fails as incomplete when the stream closes without a terminal event, also after [DONE]", async () => {
    for (const name of ["closed without a terminal event", "[DONE] without a terminal event"]) {
      const result = await run(openAi, RESPONSES_STREAMS[name]!);
      expect(result.value, name).toBeUndefined();
      expect(result.error, name).toMatchObject({ statusCode: 502, message: "Provider stream ended before the response completed.",
        partialContent: "The door opens", responseId: "resp_123" });
    }
  });

  it("keeps the response id when the connection breaks while the stream is read", async () => {
    const opening = new TextEncoder().encode(RESPONSES_OPENING);
    const transport: ProviderTransport = {
      fetch: async () => new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(opening); },
        pull(controller) { controller.error(Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })); }
      }), { status: 200, headers: { "content-type": "text/event-stream" } }),
      validateSdkEndpoint: async () => undefined, close: async () => undefined
    };
    const shown: string[] = [];
    const error = await callTextProvider(openAi, { systemPrompt: "s", input: "i", onChunk: (delta) => { shown.push(delta); } }, transport)
      .catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ partialContent: "The door opens", responseId: "resp_123", providerResponseId: "resp_123" });
    expect(shown.join("")).toBe("The door opens");
  });

  it("fails a refusal in the completed response", async () => {
    const refused = responses("response.completed", { response: responseObject({ status: "completed",
      output: [{ id: "msg_123", type: "message", role: "assistant", status: "completed", content: [{ type: "refusal", refusal: "I can't help with that." }] }],
      usage: RESPONSES_USAGE }) });
    const result = await run(openAi, responseCreated + refused);
    expect(result.error).toMatchObject({ routeFailureReason: "refusal", diagnosticCode: "provider_refusal", observedUsage: { inputTokens: 40 } });
  });

  it("reads a whole JSON response answered to a streamed request", async () => {
    const transport: ProviderTransport = {
      fetch: async () => Response.json(responseObject({ id: "resp_456", status: "completed", output: [message("Whole.")],
        usage: { input_tokens: 3, output_tokens: 2 } })),
      validateSdkEndpoint: async () => undefined, close: async () => undefined
    };
    const shown: string[] = [];
    const result = await callTextProvider(openAi, { systemPrompt: "s", input: "i", onChunk: (delta) => { shown.push(delta); } }, transport);
    expect(result).toMatchObject({ content: "Whole.", responseId: "resp_456" });
    expect(shown).toEqual([]);
  });
});
