import { abandonResponseBody, MAX_PROVIDER_SSE_RESPONSE_BYTES, ProviderResponseTooLargeError } from "../../provider-response.js";

/**
 * One server-sent event. `data` is the event's data lines joined by a newline, as the format defines; `dataLines`
 * keeps them apart for servers that put one JSON document on each line of a single event.
 */
export type SseFrame = Readonly<{ event: string | null; data: string; dataLines: readonly string[] }>;

function frameOf(block: string): SseFrame | null {
  let event: string | null = null;
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/)) {
    if (line.startsWith("data:")) {
      const value = line.slice(5).trim();
      if (value) dataLines.push(value);
    } else if (line.startsWith("event:")) {
      event = line.slice(6).trim() || null;
    }
    // Comment lines (a leading colon), `id:` and `retry:` carry nothing a text dialect reads.
  }
  return dataLines.length === 0 ? null : { event, data: dataLines.join("\n"), dataLines };
}

/** What the framer reports to, and is stopped by, while it reads: the idle limit of a streamed request. */
export type SseReadWatch = Readonly<{ signal: AbortSignal; touch(): void }>;

/**
 * Frames a server-sent event response. It knows nothing about any wire dialect: it yields each event that has data,
 * including one the server left unterminated when it closed the stream.
 *
 * With a watch, every chunk read counts as activity, whatever it holds: an event, part of one, or a keep-alive
 * comment. When the watch's signal aborts, the read ends and the signal's reason is thrown.
 *
 * A caller that stops early, by leaving its loop or throwing from it, ends the response too.
 */
export async function* readSseFrames(
  response: Response,
  maxBytes = MAX_PROVIDER_SSE_RESPONSE_BYTES,
  watch?: SseReadWatch
): AsyncGenerator<SseFrame> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Response body stream is not readable.");
  const decoder = new TextDecoder();
  let buffer = "";
  let receivedBytes = 0;
  // A body that does not follow the request's abort signal is cancelled here, so a silent stream always ends.
  const stop = () => abandonResponseBody(reader);
  watch?.signal.addEventListener("abort", stop, { once: true });
  try {
    while (true) {
      if (watch?.signal.aborted) throw watch.signal.reason;
      const { done, value } = await reader.read();
      if (watch?.signal.aborted) throw watch.signal.reason;
      if (done) break;
      watch?.touch();
      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) throw new ProviderResponseTooLargeError(maxBytes);
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split(/\r?\n\r?\n/);
      buffer = blocks.pop() || "";
      for (const block of blocks) {
        const frame = frameOf(block);
        if (frame) yield frame;
      }
    }
    const last = frameOf(buffer + decoder.decode());
    if (last) yield last;
  } finally {
    watch?.signal.removeEventListener("abort", stop);
    stop();
    reader.releaseLock();
  }
}
