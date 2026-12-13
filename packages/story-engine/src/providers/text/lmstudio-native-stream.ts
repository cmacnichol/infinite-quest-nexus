import type { TextStreamInterpreter } from "./wire.js";

/**
 * LM Studio native chat: typed events. Reasoning events are dropped, message deltas carry the text, and `chat.end`
 * carries the whole result and closes the stream.
 */
export const interpretLmStudioNativeStream: TextStreamInterpreter = (data, state) => {
  if (data === "[DONE]") return { terminal: true };
  const event = JSON.parse(data);
  if (typeof event.type === "string" && event.type.startsWith("reasoning.")) return null;
  const ended = event.type === "chat.end";
  const record = ended && event.result && typeof event.result === "object" ? { ...event.result, type: event.type } : event;
  let delta = "";
  if (typeof record.content === "string" && record.type?.includes("delta")) {
    delta = record.content;
  } else if (Array.isArray(record.output)) {
    const lastMessage = record.output.findLast?.((item: any) => item?.type === "message" || item?.type === "message.delta");
    if (lastMessage?.content && typeof lastMessage.content === "string") {
      if (lastMessage.content.startsWith(state.accumulated)) {
        delta = lastMessage.content.slice(state.accumulated.length);
      } else if (!state.accumulated.startsWith(lastMessage.content)) {
        delta = lastMessage.content;
      }
    }
  }
  return { record, delta, terminal: ended || (record.finish_reason !== null && record.finish_reason !== undefined) };
};
