import type { TextStreamInterpreter } from "./wire.js";

/**
 * OpenAI Responses: named events whose JSON `type` matches the event name. `response.created` carries the response
 * id and model; `response.output_text.delta` carries the narration; `response.completed`, `response.incomplete` and
 * `response.failed` close the stream and carry the whole response, with its usage. An `error` event is recorded, so
 * the adapter fails the request, whether a `response.failed` event follows it or the stream simply ends.
 *
 * Reasoning and unknown events are ignored. A refusal signal survives a missing terminal response. OpenAI does not say that a Responses stream sends `[DONE]`; one that arrives is ignored, so a
 * stream that ends with it and no terminal event is still incomplete.
 */
const TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

export const interpretOpenAiResponsesStream: TextStreamInterpreter = (data, _state, eventName) => {
  if (data === "[DONE]") return null;
  const event = JSON.parse(data);
  const type = event?.type;
  if (eventName && eventName !== "message" && eventName !== type) throw new Error("Inconsistent Responses event.");
  if (type === "response.refusal.delta" || type === "response.refusal.done") {
    const value = type === "response.refusal.delta" ? event.delta : event.refusal;
    return typeof value === "string" && value.trim() ? { refused: true } : null;
  }
  if ((type === "response.output_item.added" || type === "response.output_item.done") && event.item?.type === "message") {
    const { output_index: outputIndex, item } = event;
    if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || typeof item.id !== "string" || !item.id) {
      throw new Error("Invalid message item.");
    }
    const refused = Array.isArray(item.content) && item.content.some((part: Record<string, unknown>) =>
      part?.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim());
    return { responseMessage: { itemId: item.id, outputIndex, phase: item.phase }, refused };
  }
  if (type === "response.output_text.delta") {
    const { output_index: outputIndex, content_index: contentIndex, item_id: itemId, delta } = event;
    if (!Number.isSafeInteger(outputIndex) || outputIndex < 0 || !Number.isSafeInteger(contentIndex) || contentIndex < 0
      || typeof itemId !== "string" || !itemId || typeof delta !== "string") throw new Error("Invalid answer delta.");
    return { delta, answerPart: { outputIndex, contentIndex, itemId } };
  }
  const observedModel = event?.response?.model;
  if (type === "response.in_progress" || type === "response.queued") return { observedModel };
  if (TERMINAL_EVENTS.has(type)) return { record: event, observedModel, terminal: true };
  if (type === "response.created" || type === "error") return { record: event, observedModel };
  return null;
};
