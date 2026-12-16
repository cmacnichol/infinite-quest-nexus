import type { TextStreamInterpreter } from "./wire.js";

function hasFinishReason(record: Record<string, any>): boolean {
  return record?.finish_reason !== null && record?.finish_reason !== undefined
    || (Array.isArray(record?.choices) && record.choices.some((choice: any) => choice?.finish_reason !== null && choice?.finish_reason !== undefined));
}

/** Chat Completions: unnamed events, one chunk object each, closed by a `[DONE]` line. */
export const interpretOpenAiChatStream: TextStreamInterpreter = (data, _state, eventName) => {
  if (data === "[DONE]") return { terminal: true };
  const record = JSON.parse(data);
  if (eventName === "error" && record?.error == null) return { record: { type: "error", error: record } };
  let delta = "";
  if (record.choices?.[0]?.delta?.content !== undefined) {
    delta = String(record.choices[0].delta.content || "");
  } else if (typeof record.choices?.[0]?.text === "string") {
    delta = record.choices[0].text;
  }
  return { record, delta, terminal: hasFinishReason(record) };
};
