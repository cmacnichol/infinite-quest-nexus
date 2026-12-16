import { providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";
import type { classifyResponseFormatFailure } from "../../provider-response-format.js";
import { ProviderHttpError, responseIdleLimit, responseStartTimes, transportFailure } from "../../provider-http.js";
import { observedProviderUsage, reportedProviderCost } from "../../provider-usage.js";
import type { TextProviderProfile } from "../../providers.js";
import { matchesOpenAiModel } from "./openai-model.js";
import { readSseFrames, type SseFrame } from "./sse-framer.js";
import type { TextStreamInterpreter } from "./wire.js";

export class OutputCallbackError extends Error {
  readonly code = "provider_output_callback_failed";
  constructor(cause: unknown) {
    super("Recording provider output failed.", { cause });
  }
}

export class InvalidResponseStreamError extends Error {
  constructor() { super("The streamed answer is inconsistent with the provider response."); }
}

/** Server-sent event reading and the response evidence shared by the text dialects. */

/**
 * Reads a streamed text response. The framer splits it into events and the dialect's interpreter says what each
 * event means; this function only keeps the running content, the recorded events and the terminal signal.
 */
export async function readSseStream(
  response: Response,
  onChunk: (delta: string, accumulated: string) => void | Promise<void>,
  interpret: TextStreamInterpreter,
  profile: TextProviderProfile,
  operation: string,
  url: string,
  strictResponseContract = false,
  onStructuredError?: (frame: unknown) => void,
  hasTerminalFailure?: () => boolean
): Promise<{ content: string; finalData: Record<string, any>; allData: Record<string, any>[]; terminalSignal: boolean }> {
  let accumulated = "";
  let finalData: Record<string, any> = {};
  const allData: Record<string, any>[] = [];
  let terminalSignal = false;
  // A streamed request is abandoned only when nothing arrives for the request timeout; each chunk restarts it.
  const idle = responseIdleLimit(response);

  try {
    for await (const frame of readSseFrames(response, undefined, idle)) {
      for (const data of eventDocuments(frame)) {
        let event;
        try {
          event = interpret(data, { accumulated }, frame.event);
        } catch {
          if (profile.providerType === "openai") throw new InvalidResponseStreamError();
          if (strictResponseContract) throw new Error("Provider returned malformed SSE data for the prepared response contract.");
          continue;
        }
        if (!event) continue;
        if (event.terminal) terminalSignal = true;
        if (event.record) {
          allData.push(event.record);
          finalData = { ...finalData, ...event.record };
        }
        try {
          if (onStructuredError && event.record && isStructuredSseError(event.record)) onStructuredError(event.record);
          // The provider has already sent the entire batch. Only time spent waiting for more data counts as idle.
          const resume = event.deferredDeltas?.length ? idle?.pause() : undefined;
          for (const delta of event.deferredDeltas ?? (event.delta ? [event.delta] : [])) {
            accumulated += delta;
            await onChunk(delta, accumulated);
          }
          resume?.();
        } catch (cause) {
          throw new OutputCallbackError(cause);
        }
      }
    }
  } catch (error) {
    if (error instanceof OutputCallbackError) throw error;
    // A trailing disconnect cannot supersede a provider decision already read.
    // Return the captured frames so the adapter can report usage and identity.
    if (hasTerminalFailure?.()) return { content: accumulated, finalData, allData, terminalSignal };
    if (error instanceof InvalidResponseStreamError) throw error;
    const failure = transportFailure(profile, operation, url, idle?.signal.aborted ? idle.signal.reason : error,
      responseStartTimes.get(response) ?? Date.now());
    Object.assign(failure, {
      ...responseContractStreamEvidence(response, allData, finalData, accumulated),
      ...(profile.providerType === "openai_compatible"
        ? { returnedModel: observedOpenAiStreamModel(profile, allData.map(item => item.model)) } : {}),
      partialContent: accumulated,
      observedUsage: observedProviderUsage(allData.findLast((item) => item.usage)?.usage ?? finalData.usage),
      observedReportedCost: reportedProviderCost(allData.findLast((item) => item.usage)?.usage ?? finalData.usage)
    });
    throw failure;
  } finally {
    idle?.stop();
  }
  return { content: accumulated, finalData, allData, terminalSignal };
}

/**
 * The documents one event carries. An event's data lines form one document, except where a server puts a separate
 * JSON document on each line of a single event.
 */
function eventDocuments(frame: SseFrame): readonly string[] {
  if (frame.dataLines.length === 1) return frame.dataLines;
  try {
    JSON.parse(frame.data);
    return [frame.data];
  } catch {
    return frame.dataLines;
  }
}

export type ResponseContractEvidence = {
  responseId: string | null;
  returnedModel: string | null;
  returnedProviderRoute: string | null;
  partialContent: string;
  diagnosticCode: ReturnType<typeof classifyResponseFormatFailure>;
};

export function safeResponseIdentity(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : null;
}

export function safeObservedIdentity(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
    && !/[\u0000-\u001F\u007F-\u009F]/.test(value) ? value : null;
}

/** Keep a conflicting model even if another event echoed the request. Prefer the served snapshot over its alias. */
export function observedOpenAiStreamModel(profile: TextProviderProfile, models: readonly unknown[]): string | null {
  const endpoint = providerEndpointIdentity(profile.baseUrl);
  let observed: string | null = null;
  for (const value of models) {
    if (value === undefined) continue;
    const model = safeObservedIdentity(value);
    if (!matchesOpenAiModel(endpoint, profile.model, model)) return model;
    if (!observed || model !== profile.model) observed = model;
  }
  return observed;
}

export function responseContractEvidence(response?: Response, data?: Record<string, any>, partialContent = ""): ResponseContractEvidence {
  const responseId = safeResponseIdentity(response?.headers.get("x-generation-id"))
    ?? safeResponseIdentity(data?.id) ?? safeResponseIdentity(data?.response_id);
  return {
    responseId,
    returnedModel: safeObservedIdentity(data?.model) ?? safeObservedIdentity(data?.model_instance_id),
    returnedProviderRoute: safeObservedIdentity(data?.provider),
    partialContent,
    diagnosticCode: null
  };
}

export function responseContractStreamEvidence(response: Response, data: Record<string, any>[], finalData: Record<string, any>, partialContent: string): ResponseContractEvidence {
  const first = (key: string) => data.map((item) => item[key]).find((value) => typeof value === "string" && value);
  return {
    ...responseContractEvidence(response, {
      id: first("id") ?? finalData.id,
      response_id: first("response_id") ?? finalData.response_id,
      model: first("model") ?? finalData.model,
      model_instance_id: first("model_instance_id") ?? finalData.model_instance_id,
      provider: first("provider") ?? finalData.provider
    }, partialContent)
  };
}

export function responseRefusal(data: Record<string, any> | undefined, allData: Record<string, any>[] = []): boolean {
  const events = [data, ...allData];
  const explicitRefusals = events.flatMap((item) => [
    item?.refusal,
    ...(Array.isArray(item?.choices) ? item.choices.flatMap((choice: any) => [choice?.message?.refusal, choice?.delta?.refusal]) : [])
  ]);
  if (explicitRefusals.some((value) => typeof value === "string" && value.trim().length > 0)) return true;
  const values = events.flatMap((item) => [
    item?.type, item?.refusal, item?.finish_reason, item?.status, item?.incomplete_details?.reason,
    item?.error?.code, item?.error?.type,
    ...(Array.isArray(item?.choices) ? item.choices.flatMap((choice: any) => [choice?.message?.refusal, choice?.delta?.refusal, choice?.finish_reason]) : [])
  ]);
  return values.some((value) => typeof value === "string" && /refusal|content_filter/i.test(value));
}

export function isStructuredSseError(item: Record<string, any>): boolean {
  return item?.type === "error" || (item?.error != null && typeof item.error === "object");
}

/**
 * Whether a recorded stream event reports that the response failed after it began: an error object, a named error
 * event, or a choice finished with the reason "error".
 */
export function isStreamFailure(item: Record<string, any>): boolean {
  return isStructuredSseError(item)
    || (Array.isArray(item?.choices) && item.choices.some((choice: any) => choice?.finish_reason === "error"));
}

/**
 * The failure a stream reported in an event, with the provider's message and code. Its status is the provider's
 * code when that is an HTTP error status, so a rate limit or an outage inside a stream is handled as one sent
 * before it; otherwise it is 502.
 */
export function streamFailureError(item: Record<string, any>): ProviderHttpError {
  const source = item?.error && typeof item.error === "object" ? item.error : {};
  const text = typeof source.message === "string" && source.message.trim() ? source.message.trim()
    : typeof item?.error === "string" && item.error.trim() ? item.error.trim() : "The provider reported an error.";
  const code = typeof source.code === "string" || typeof source.code === "number" ? String(source.code).trim()
    : typeof source.type === "string" ? source.type.trim() : "";
  const status = Number(source.code);
  return new ProviderHttpError(Number.isInteger(status) && status >= 400 && status <= 599 ? status : 502, null,
    `Provider stream failed: ${text.slice(0, 2000)}${code ? ` (${code.slice(0, 100)})` : ""}`);
}

/** The failure of a stream that closed without its dialect's terminal signal. */
export function incompleteStreamError(): ProviderHttpError {
  return new ProviderHttpError(502, null, "Provider stream ended before the response completed.");
}
