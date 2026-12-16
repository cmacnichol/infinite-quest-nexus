import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProviderStreamIdleError, providerFetch, providerTransportErrorDetails, responseIdleLimit }
  from "../../packages/story-engine/src/provider-http.js";
import type { ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { callTextProvider, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import { readSseFrames } from "../../packages/story-engine/src/providers/text/sse-framer.js";

/** The request timeout of every profile here. One second is the shortest a profile may state. */
const TIMEOUT_MS = 1_000;

const openRouter: TextProviderProfile = {
  providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: "vendor/model-a",
  contextWindowTokens: 131_072, maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key",
  requestTimeoutMs: TIMEOUT_MS, configuration: {}
};
const lmStudio: TextProviderProfile = {
  ...openRouter, providerType: "lmstudio", baseUrl: "http://lmstudio.test:1234/v1", model: "local/model-a"
};
const request = { systemPrompt: "You are the narrator.", input: "Open the door." };

type Step = Readonly<{ afterMs: number; text?: string }>;
const chat = (content: string) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const native = (type: string, fields: Record<string, unknown> = {}) => `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;

/**
 * A provider that answers at once and then follows a script: each step waits, then sends its text or, with no text,
 * closes the stream. A script that never closes leaves the stream open and silent. Unless `ignoresAbort` is set the
 * body fails when the request is aborted, as a real connection does.
 */
function scripted(steps: readonly Step[], options: { contentType?: string; ignoresAbort?: boolean; headersAfterMs?: number } = {}) {
  const signals: AbortSignal[] = [];
  const fetcher = async (url: string, init: RequestInit): Promise<Response> => {
    if (url.endsWith("/models")) return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } });
    const signal = init.signal as AbortSignal;
    signals.push(signal);
    if (options.headersAfterMs) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, options.headersAfterMs);
        signal.addEventListener("abort", () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      });
    }
    const encoder = new TextEncoder();
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        let at = 0;
        for (const step of steps) {
          at += step.afterMs;
          setTimeout(() => {
            try { if (step.text === undefined) controller.close(); else controller.enqueue(encoder.encode(step.text)); } catch { /* The stream already ended. */ }
          }, at);
        }
        if (!options.ignoresAbort) {
          signal.addEventListener("abort", () => { try { controller.error(signal.reason); } catch { /* The stream already ended. */ } }, { once: true });
        }
      }
    }), { status: 200, headers: { "content-type": options.contentType ?? "text/event-stream" } });
  };
  const transport: ProviderTransport = {
    fetch: (_profile, _operation, url, init) => fetcher(url, init),
    validateSdkEndpoint: async () => undefined,
    close: async () => undefined
  };
  return { transport, signals };
}

/** Runs a call to its end under fake timers, and returns what it resolved or rejected with. */
async function settle<T>(call: Promise<T>, forMs: number): Promise<{ value?: T; error?: unknown }> {
  const outcome = call.then((value) => ({ value }), (error: unknown) => ({ error }));
  await vi.advanceTimersByTimeAsync(forMs);
  return outcome;
}

afterEach(() => { vi.useRealTimers(); });

describe("the request timeout of a streamed request is an idle limit", () => {
  it("lets a stream that keeps producing events run far past the timeout", async () => {
    vi.useFakeTimers();
    const words = ["The ", "door ", "opens ", "onto ", "the ", "harbor."];
    const { transport, signals } = scripted([
      ...words.map((word) => ({ afterMs: 700, text: chat(word) })),
      { afterMs: 700, text: "data: [DONE]\n\n" }, { afterMs: 0 }
    ]);
    const chunks: string[] = [];
    const { value, error } = await settle(
      callTextProvider(openRouter, { ...request, onChunk: (delta) => { chunks.push(delta); } }, transport), 10_000);
    expect(error).toBeUndefined();
    // 4.9 seconds of stream under a one-second timeout.
    expect(value?.content).toBe("The door opens onto the harbor.");
    expect(chunks).toEqual(words);
    expect(signals[0]!.aborted).toBe(false);
  });

  it.each(["openai", "openai_compatible"] as const)("preserves %s rejections across idle timeout and suppresses later output", async providerType => {
    vi.useFakeTimers();
    const profile = { ...openRouter, providerType, baseUrl: "https://test.example/v1" };
    const responses = providerType === "openai";
    const late = responses ? native("response.output_text.delta", { item_id: "msg", output_index: 0, content_index: 0, delta: "PRIVATE" }) : chat("PRIVATE");
    for (const refusal of [true, false]) {
      const first = refusal
        ? responses ? native("response.refusal.done", { refusal: "PRIVATE" }) : 'data: {"choices":[{"delta":{"refusal":"PRIVATE"}}]}\n\n'
        : responses ? native("error", { code: "insufficient_quota" }) : 'data: {"error":{"type":"insufficient_quota"}}\n\n';
      const { transport } = scripted([{ afterMs: 100, text: first + late }]);
      const onChunk = vi.fn();
      const { error } = await settle(callTextProvider(profile, { ...request, onChunk }, transport), 5_000);
      expect(error).toMatchObject({ code: refusal ? "provider_refusal" : "provider_account_limit" });
      expect(onChunk).not.toHaveBeenCalled();
      expect(providerTransportErrorDetails(error)).toBeNull();
      expect(JSON.stringify(error)).not.toContain("PRIVATE");
    }
  });

  it.each([[550, true], [1_100, true], [550, false]] as const)(
    "excludes %sms deferred Responses callbacks from provider silence and resumes the watch (close %s)",
    async (callbackMs, close) => {
      vi.useFakeTimers();
      const profile = { ...openRouter, providerType: "openai" as const, baseUrl: "https://test.example/v1" };
      const item = { id: "msg", type: "message", content: [{ type: "output_text", text: "{}" }] };
      const { transport, signals } = scripted([
        ...["{", "}"].map(delta => ({ afterMs: 0, text: native("response.output_text.delta", {
          item_id: item.id, output_index: 0, content_index: 0, delta
        }) })),
        { afterMs: 0, text: native("response.completed", { response: { model: profile.model, status: "completed", output: [item] } }) },
        ...(close ? [{ afterMs: 0 }] : [])
      ]);
      const onChunk = vi.fn(async () => { await new Promise(resolve => setTimeout(resolve, callbackMs)); });
      const { value, error } = await settle(callTextProvider(profile, { ...request, onChunk }, transport), 5_000);
      expect(onChunk.mock.calls).toEqual([["{", "{"], ["}", "{}"]]);
      if (close) {
        expect(error).toBeUndefined();
        expect(value?.content).toBe("{}");
        expect(signals[0]!.aborted).toBe(false);
      } else {
        expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT", durationMs: 2 * callbackMs + TIMEOUT_MS });
      }
    }
  );

  it("abandons a stream that goes silent for the timeout, and says it was idle", async () => {
    vi.useFakeTimers();
    const { transport, signals } = scripted([{ afterMs: 100, text: chat("The door") }]);
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, transport), 5_000);
    expect(error).toMatchObject({ name: "ProviderTimeoutError", code: "provider_request_timeout", statusCode: 504, partialContent: "The door" });
    expect((error as Error).message).toMatch(/OpenRouter story generation went idle: nothing arrived from the provider for 0 minutes/);
    expect((error as Error).message).not.toContain("timed out after");
    expect(providerTransportErrorDetails(error)).toMatchObject({
      timedOut: true, timeoutMs: TIMEOUT_MS, transportCode: "STREAM_IDLE_TIMEOUT", causeCategory: "timeout",
      causeMessage: "The provider stream went idle."
    });
    // The request itself was closed, with the idle limit as the reason.
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[0]!.reason).toBeInstanceOf(ProviderStreamIdleError);
    // It was abandoned one timeout after the last event, not one timeout after the request began.
    expect(providerTransportErrorDetails(error)!.durationMs).toBe(100 + TIMEOUT_MS);
  });

  it("abandons a silent stream whose body does not follow the request's abort", async () => {
    vi.useFakeTimers();
    const { transport } = scripted([{ afterMs: 100, text: chat("The door") }], { ignoresAbort: true });
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, transport), 5_000);
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT" });
    expect(error).toMatchObject({ partialContent: "The door" });
  });

  it("counts the wait for the response to begin as silence", async () => {
    vi.useFakeTimers();
    const { transport } = scripted([{ afterMs: 0, text: chat("late") }, { afterMs: 0 }], { headersAfterMs: 1_500 });
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, transport), 5_000);
    expect((error as Error).message).toContain("went idle");
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT", durationMs: TIMEOUT_MS });
  });

  it("counts keep-alive comments as activity", async () => {
    vi.useFakeTimers();
    const { transport } = scripted([
      ...Array.from({ length: 5 }, () => ({ afterMs: 700, text: ": OPENROUTER PROCESSING\n\n" })),
      { afterMs: 700, text: chat("Done.") }, { afterMs: 0, text: "data: [DONE]\n\n" }, { afterMs: 0 }
    ]);
    const { value } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, transport), 10_000);
    expect(value?.content).toBe("Done.");
  });

  it("counts LM Studio model-load and prompt-processing events as activity", async () => {
    vi.useFakeTimers();
    const { transport } = scripted([
      { afterMs: 0, text: native("chat.start", { model_instance_id: "local/model-a" }) },
      { afterMs: 700, text: native("model_load.start", { model_instance_id: "local/model-a" }) },
      ...[0.25, 0.5, 0.75].map((progress) => ({ afterMs: 700, text: native("model_load.progress", { progress }) })),
      { afterMs: 700, text: native("model_load.end", { load_time_seconds: 2.8 }) },
      { afterMs: 700, text: native("prompt_processing.start") },
      ...[0.3, 0.6, 0.9].map((progress) => ({ afterMs: 700, text: native("prompt_processing.progress", { progress }) })),
      { afterMs: 700, text: native("prompt_processing.end") },
      { afterMs: 700, text: native("message.start") },
      { afterMs: 700, text: native("message.delta", { content: "The door opens." }) },
      { afterMs: 700, text: native("message.end") },
      { afterMs: 0, text: native("chat.end", { result: { model_instance_id: "local/model-a", output: [{ type: "message", content: "The door opens." }],
        stats: { input_tokens: 12, total_output_tokens: 4 }, response_id: "resp_1" } }) },
      { afterMs: 0 }
    ]);
    const chunks: string[] = [];
    const { value, error } = await settle(
      callTextProvider(lmStudio, { ...request, onChunk: (delta) => { chunks.push(delta); } }, transport), 20_000);
    expect(error).toBeUndefined();
    // No story text arrives for 7.7 seconds; the load and processing events keep the request alive.
    expect(value?.content).toBe("The door opens.");
    expect(chunks.join("")).toBe("The door opens.");
  });

  it("abandons an LM Studio stream that stops during model load", async () => {
    vi.useFakeTimers();
    const { transport } = scripted([
      { afterMs: 0, text: native("chat.start") }, { afterMs: 700, text: native("model_load.start") },
      { afterMs: 700, text: native("model_load.progress", { progress: 0.25 }) }
    ]);
    const { error } = await settle(callTextProvider(lmStudio, { ...request, onChunk: () => undefined }, transport), 10_000);
    expect((error as Error).message).toMatch(/^LM Studio story generation went idle/);
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT", durationMs: 1_400 + TIMEOUT_MS });
  });

  it("leaves a stream stopped by the caller as a cancellation, not an idle failure", async () => {
    vi.useFakeTimers();
    const cancel = new AbortController();
    const { transport } = scripted([{ afterMs: 100, text: chat("The door") }]);
    const call = callTextProvider(openRouter, { ...request, onChunk: () => undefined, abortSignal: cancel.signal }, transport);
    setTimeout(() => cancel.abort(), 400);
    const { error } = await settle(call, 5_000);
    expect(providerTransportErrorDetails(error)?.transportCode).not.toBe("STREAM_IDLE_TIMEOUT");
    expect((error as Error).message).not.toContain("went idle");
  });

  it("bounds a plain body answered to a streamed request, then ends the watch", async () => {
    vi.useFakeTimers();
    const body = JSON.stringify({ choices: [{ message: { content: "Plain." }, finish_reason: "stop" }] });
    const answered = scripted([{ afterMs: 100, text: body }, { afterMs: 0 }], { contentType: "application/json" });
    const { value } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, answered.transport), 5_000);
    expect(value?.content).toBe("Plain.");
    expect(answered.signals[0]!.aborted).toBe(false);

    // A plain body that keeps arriving is active, however long it takes: 3.5 seconds here.
    const slices = Array.from({ length: 5 }, (_, index) => body.slice(index * 15, index === 4 ? undefined : index * 15 + 15));
    const slow = scripted([...slices.map((text) => ({ afterMs: 700, text })), { afterMs: 0 }], { contentType: "application/json" });
    const arrived = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, slow.transport), 10_000);
    expect(arrived.error).toBeUndefined();
    expect(arrived.value?.content).toBe("Plain.");

    const stalled = scripted([{ afterMs: 100, text: body.slice(0, 20) }], { contentType: "application/json" });
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined }, stalled.transport), 5_000);
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT" });
  });
});

describe("an error body answered to a streamed request", () => {
  const refusal = JSON.stringify({ error: { message: "The model is overloaded. Try again shortly.", code: 503 } });
  const refused = (steps: readonly Step[]) => {
    const { transport } = scripted([]);
    const encoder = new TextEncoder();
    return { ...transport, fetch: async (_profile: unknown, _operation: string, _url: string, init: RequestInit) => {
      const signal = init.signal as AbortSignal;
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        let at = 0;
        for (const step of steps) {
          at += step.afterMs;
          setTimeout(() => { try { if (step.text === undefined) controller.close(); else controller.enqueue(encoder.encode(step.text)); } catch { /* ended */ } }, at);
        }
        signal.addEventListener("abort", () => { try { controller.error(signal.reason); } catch { /* ended */ } }, { once: true });
      } }), { status: 503, headers: { "content-type": "application/json" } });
    } } as ProviderTransport;
  };

  it("is read to its end while it keeps arriving, and reported as the provider's error", async () => {
    vi.useFakeTimers();
    const parts = [refusal.slice(0, 20), refusal.slice(20, 40), refusal.slice(40)];
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined },
      refused([...parts.map((text) => ({ afterMs: 700, text })), { afterMs: 0 }])), 10_000);
    expect(error).toMatchObject({ statusCode: 503 });
    expect(error).toMatchObject({ providerFailure: { upstreamStatus: 503, rejection: { reason: "unavailable" } } });
    expect((error as Error).message).toContain("The provider is temporarily unavailable.");
    expect((error as Error).message).not.toContain("The model is overloaded");
  });

  it("is abandoned as idle when it stops arriving", async () => {
    vi.useFakeTimers();
    const { error } = await settle(callTextProvider(openRouter, { ...request, onChunk: () => undefined },
      refused([{ afterMs: 100, text: refusal.slice(0, 20) }])), 10_000);
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT" });
  });
});

describe("the request timeout of a non-streamed request is still a total limit", () => {
  it("ends a response that is still arriving when the timeout passes", async () => {
    // AbortSignal.timeout does not run on fake timers, so this case takes the real second.
    const body = JSON.stringify({ choices: [{ message: { content: "Never finished." }, finish_reason: "stop" }] });
    const { transport, signals } = scripted(
      Array.from({ length: 8 }, (_, index) => ({ afterMs: 200, text: body.slice(index * 4, index * 4 + 4) })), { contentType: "application/json" });
    const error = await callTextProvider(openRouter, request, transport).then(() => undefined, (failure: unknown) => failure);
    expect((error as Error).message).toContain("timed out after 0 minutes before a complete response was received");
    expect((error as Error).message).not.toContain("went idle");
    expect(providerTransportErrorDetails(error)).toMatchObject({
      timedOut: true, transportCode: "REQUEST_TIMEOUT", causeMessage: "The provider request timed out."
    });
    expect(signals[0]!.aborted).toBe(true);
  });

  it("states no idle limit for a request sent without the idle mode", async () => {
    const { transport } = scripted([{ afterMs: 0, text: "{}" }, { afterMs: 0 }], { contentType: "application/json" });
    const url = "https://openrouter.ai/api/v1/chat/completions";
    expect(responseIdleLimit(await providerFetch(openRouter, "story generation", url, { method: "POST" }, transport))).toBeUndefined();
    const idle = responseIdleLimit(await providerFetch(openRouter, "story generation", url, { method: "POST" }, transport, undefined, "idle"));
    expect(idle).toBeDefined();
    idle!.stop();
  });
});

describe("the stream framer under a watch", () => {
  const streamOf = (start: (controller: ReadableStreamDefaultController<Uint8Array>) => void) =>
    new Response(new ReadableStream<Uint8Array>({ start }), { headers: { "content-type": "text/event-stream" } });

  it("reports each chunk read, including one that completes no event", async () => {
    const encoder = new TextEncoder();
    const response = streamOf((controller) => {
      for (const part of ["data: {\"a\"", ":1}\n\n", ": keep-alive\n\n", "data: {\"b\":2}\n\n"]) controller.enqueue(encoder.encode(part));
      controller.close();
    });
    const touch = vi.fn();
    const frames: string[] = [];
    for await (const frame of readSseFrames(response, undefined, { signal: new AbortController().signal, touch })) frames.push(frame.data);
    expect(frames).toEqual(["{\"a\":1}", "{\"b\":2}"]);
    expect(touch).toHaveBeenCalledTimes(4);
  });

  it("ends a read that is waiting when the watch aborts, with the watch's reason", async () => {
    const watch = new AbortController();
    const response = streamOf(() => undefined);
    const reading = (async () => { for await (const frame of readSseFrames(response, undefined, { signal: watch.signal, touch: () => undefined })) void frame; })();
    const reason = new ProviderStreamIdleError();
    watch.abort(reason);
    await expect(reading).rejects.toBe(reason);
    expect(response.body!.locked).toBe(false);
  });
});

describe("the idle limit over a real connection", () => {
  let server: Server | undefined;
  afterEach(async () => {
    server?.closeAllConnections();
    await new Promise<void>((resolve) => { if (server) server.close(() => resolve()); else resolve(); });
    server = undefined;
  });

  /** A local server that sends `events` chat events 400 ms apart, then ends the stream or leaves it open. */
  async function serving(events: number, ending: "done" | "silent") {
    let closedByClient = false;
    server = createServer((request, response) => {
      request.resume();
      response.on("close", () => { closedByClient = !response.writableEnded; });
      response.writeHead(200, { "content-type": "text/event-stream" });
      let sent = 0;
      const timer = setInterval(() => {
        if (sent < events) { sent += 1; response.write(chat(`part ${sent}. `)); return; }
        clearInterval(timer);
        if (ending === "done") response.end("data: [DONE]\n\n");
      }, 400);
      response.on("close", () => clearInterval(timer));
    });
    await new Promise<void>((resolve) => { server!.listen(0, "127.0.0.1", resolve); });
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    const transport: ProviderTransport = {
      fetch: (_profile, _operation, url, init) => fetch(url, init),
      validateSdkEndpoint: async () => undefined,
      close: async () => undefined
    };
    return { profile: { ...openRouter, providerType: "openai_compatible" as const, baseUrl }, transport, closedByClient: () => closedByClient };
  }

  it("lets a two-second stream finish under a one-second timeout", async () => {
    const { profile, transport } = await serving(5, "done");
    const result = await callTextProvider(profile, { ...request, onChunk: () => undefined }, transport);
    expect(result.content).toBe("part 1. part 2. part 3. part 4. part 5.");
  });

  it("closes the connection of a stream that goes silent, and says it was idle", async () => {
    const { profile, transport, closedByClient } = await serving(1, "silent");
    const startedAt = Date.now();
    const error = await callTextProvider(profile, { ...request, onChunk: () => undefined }, transport).then(() => undefined, (failure: unknown) => failure);
    expect((error as Error).message).toContain("went idle");
    expect(providerTransportErrorDetails(error)).toMatchObject({ transportCode: "STREAM_IDLE_TIMEOUT", timedOut: true });
    expect(error).toMatchObject({ partialContent: "part 1. " });
    // One event at 400 ms, then a second of silence.
    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(1_300);
    await vi.waitFor(() => expect(closedByClient()).toBe(true));
  });
});
