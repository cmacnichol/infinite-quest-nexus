import type { TextStreamInterpreter } from "./wire.js";

/**
 * OpenAI Responses: named events whose JSON `type` matches the event name. `response.created` carries the response
 * id and model; `response.output_text.delta` carries the narration; `response.completed`, `response.incomplete` and
 * `response.failed` close the stream and carry the whole response, with its usage. An `error` event is recorded, so
 * the adapter fails the request, whether a `response.failed` event follows it or the stream simply ends.
 *
 * Reasoning, refusal deltas, output item boundaries and unknown events are ignored: a refusal is read from the
 * terminal response. OpenAI does not say that a Responses stream sends `[DONE]`; one that arrives is ignored, so a
 * stream that ends with it and no terminal event is still incomplete.
 */
const TERMINAL_EVENTS = new Set(["response.completed", "response.incomplete", "response.failed"]);

export const interpretOpenAiResponsesStream: TextStreamInterpreter = (data) => {
  if (data === "[DONE]") return null;
  const event = JSON.parse(data);
  const type = event?.type;
  if (type === "response.output_text.delta") {
    return typeof event.delta === "string" && event.delta ? { delta: event.delta } : null;
  }
  const observedModel = event?.response?.model;
  if (type === "response.in_progress" || type === "response.queued") return { observedModel };
  if (TERMINAL_EVENTS.has(type)) return { record: event, observedModel, terminal: true };
  if (type === "response.created" || type === "error") return { record: event, observedModel };
  return null;
};
