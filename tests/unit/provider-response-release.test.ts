import { once } from "node:events";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../packages/logger/src/index.js";
import { discoverOpenRouterPresets } from "../../packages/story-engine/src/openrouter-presets.js";
import { ensureLmStudioModelLoaded } from "../../packages/story-engine/src/provider-inventory.js";
import { readBoundedResponseText } from "../../packages/story-engine/src/provider-response.js";
import { createProviderTransport, type ProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { callTextProvider, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import { readSseFrames } from "../../packages/story-engine/src/providers/text/sse-framer.js";
import { downloadArtifact } from "../../services/runtime/src/illustration-image-job-adapter.js";

/** Longer than any of these steps takes, and shorter than the test timeout, so a hang fails with a clear message. */
const HANG_MS = 2_000;

async function within<T>(work: Promise<T>, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} did not happen within ${HANG_MS} ms.`)), HANG_MS);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

/** Sends without end, as fast as the client reads, so only the client can end the reply. Its size cannot fit a buffer. */
function sendForever(response: ServerResponse, chunk: string): void {
  const send = () => { while (!response.destroyed && response.write(chunk)); };
  response.on("drain", send);
  send();
}

const chatEvent = `data: ${JSON.stringify({ choices: [{ delta: { content: "The lantern glows. " } }] })}\n\n`;

describe("provider replies that are not read to the end", () => {
  let server: Server;
  let baseUrl: string;
  let transport: ProviderTransport;
  let respond: (url: string, response: ServerResponse) => void;
  let replyClosed: Promise<void>;

  function createTransport(closeTimeoutMs?: number): ProviderTransport {
    return createProviderTransport({
      ...(closeTimeoutMs === undefined ? {} : { closeTimeoutMs }),
      policy: {
        approve: async (url) => ({
          url, origin: url.origin, address: "127.0.0.1", family: 4, port: Number(url.port), servername: url.hostname
        })
      }
    });
  }

  beforeEach(async () => {
    let closed!: () => void;
    replyClosed = new Promise((resolve) => { closed = resolve; });
    respond = (_url, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      sendForever(response, chatEvent.repeat(50));
    };
    server = createServer((request, response) => {
      response.on("close", () => { if (!response.writableFinished) closed(); });
      request.resume();
      respond(request.url ?? "", response);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    baseUrl = `http://provider.test:${(server.address() as AddressInfo).port}`;
    transport = createTransport();
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });

  const profile = (providerType: TextProviderProfile["providerType"]): TextProviderProfile => ({
    providerType, baseUrl: `${baseUrl}/v1`, model: "local/model-a", contextWindowTokens: 131_072,
    maxOutputTokens: 4_096, temperature: 0.8, apiKey: "test-key", requestTimeoutMs: 60_000, configuration: {}
  });
  const open = () => transport.fetch(profile("openai_compatible"), "story generation", `${baseUrl}/v1/chat/completions`, {});

  it.each(["stops reading", "fails"])("closes the connection when the reader of a stream %s", async (outcome) => {
    const response = await open();
    const reading = (async () => {
      for await (const _ of readSseFrames(response)) {
        if (outcome === "fails") throw new Error("lease lost");
        break;
      }
    })();
    if (outcome === "fails") await expect(reading).rejects.toThrow("lease lost");
    else await reading;

    await within(replyClosed, "Closing the abandoned reply");
    await within(transport.close(), "Closing the transport");
  });

  it("closes the connection when a story is abandoned while it streams", async () => {
    const story = callTextProvider(profile("openai_compatible"), {
      systemPrompt: "You are the narrator.", input: "Open the door.",
      onChunk: () => { throw new Error("lease lost"); }
    }, transport);

    await expect(within(story, "Ending the story request")).rejects.toThrow();
    await within(replyClosed, "Closing the abandoned reply");
    await within(transport.close(), "Closing the transport");
  });

  it.each([
    ["is refused", 500, {}, "artifact_download_failed"],
    ["declares too large a file", 200, { "content-length": String(21 * 1024 * 1024) }, "image_too_large"]
  ] as const)("does not wait for the rest of an image download that %s", async (_name, status, headers, code) => {
    respond = (_url, response) => { response.writeHead(status, headers); sendForever(response, "x".repeat(16_384)); };
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/image.png`;
    const download = downloadArtifact({ source: "url", url } as never, 60_000, true);
    await expect(within(download, "Ending the download")).rejects.toMatchObject({ code });
    await within(replyClosed, "Closing the abandoned download");
  });

  it("closes a reply nobody read once the shutdown limit passes, and says so", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    transport = createTransport(50);
    const response = await open();

    await within(transport.close(), "Closing the transport");

    await within(replyClosed, "Closing the unread reply");
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: "provider_transport_close_forced", timeoutMs: 50, destinationCount: 1 });
    // Still referenced here: a reply that is garbage collected before it is read would be closed without the limit.
    expect(response.bodyUsed).toBe(false);
  });

  it("lets a reply that ends within the shutdown limit finish", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    respond = (_url, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.write("{\"text\":");
      setTimeout(() => response.end("\"The door opens.\"}"), 100);
    };
    const response = await open();
    const [body] = await within(Promise.all([response.json(), transport.close()]), "Finishing the reply");

    expect(body).toEqual({ text: "The door opens." });
    expect(warn).not.toHaveBeenCalled();
  });
});

/**
 * Node closes an untouched reply when it is garbage collected, so a connection that closes in the end proves nothing
 * about these callers. Each must cancel the reply itself, before it returns.
 */
describe("provider replies that a caller gives up on", () => {
  function endless(status: number, headers: Record<string, string> = {}) {
    const cancelled = vi.fn();
    const response = new Response(new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(1_024)); },
      cancel: cancelled
    }), { status, headers });
    return { response, cancelled };
  }
  const answering = (...responses: Response[]): ProviderTransport => ({
    fetch: async () => responses.shift()!, validateSdkEndpoint: async () => undefined, close: async () => undefined
  });
  const profile = { baseUrl: "http://provider.test/v1", model: "local/model-a", apiKey: "test-key" };

  it("cancels a JSON reply when reading it fails", async () => {
    const { response, cancelled } = endless(200);
    await expect(readBoundedResponseText(response, 1024 * 1024, () => { throw new Error("stopped"); })).rejects.toThrow("stopped");
    expect(cancelled).toHaveBeenCalledOnce();
    expect(response.body!.locked).toBe(false);
  });

  it.each([[401, {}], [404, {}], [500, {}], [200, { "content-length": String(1024 ** 3) }]] as const)(
    "cancels the reply when preset discovery is refused with %i %j", async (status, headers) => {
      const { response, cancelled } = endless(status, headers);
      await expect(discoverOpenRouterPresets({ ...profile, providerType: "openrouter" }, { offset: 0, limit: 10 }, answering(response)))
        .rejects.toThrow();
      expect(cancelled).toHaveBeenCalledOnce();
    });

  it("cancels the reply when LM Studio refuses to load a model", async () => {
    const { response, cancelled } = endless(500);
    const models = Response.json({ models: [{ key: "local/model-a", type: "embedding", loaded_instances: [] }] });
    await ensureLmStudioModelLoaded({ ...profile, providerType: "lmstudio", contextWindowTokens: 8_192, maxOutputTokens: 1_024, temperature: 0 },
      "embedding model loading", answering(models, response));
    expect(cancelled).toHaveBeenCalledOnce();
  });
});
