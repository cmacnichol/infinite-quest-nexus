import type { TextStreamInterpreter } from "./wire.js";

/**
 * Anthropic Messages: named events. `message_start` carries the response id, the model and the input usage; text
 * deltas carry the narration; `message_delta` carries the stop reason and cumulative usage; `message_stop` closes
 * the stream. Thinking, tool input and signature deltas, block boundaries, pings and unknown events are ignored.
 * An `error` event is recorded, so the adapter fails the request.
 */
export const interpretAnthropicMessagesStream: TextStreamInterpreter = (data) => {
  const event = JSON.parse(data);
  switch (event?.type) {
    case "message_start":
    case "message_delta":
    case "error":
      return { record: event };
    case "content_block_delta":
      return event.delta?.type === "text_delta" && typeof event.delta.text === "string" && event.delta.text
        ? { delta: event.delta.text } : null;
    case "message_stop":
      return { terminal: true };
    default:
      return null;
  }
};
