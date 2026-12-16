import { providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";
import { stableJsonHash } from "../../../../contracts/src/provider-output-schema.js";
import { preparedResponseContractV2Schema } from "../../../../contracts/src/text-response-format.js";
import { captureProviderFailure, permanentProviderRejection } from "../../provider-failure-diagnostics.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import { ProviderHttpError, permanentProviderError, checkedJson, providerHttpError, responseIdleLimit } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError, openAiContractContent } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { observedNativeUsage, reportedProviderCost, reportedTokenCount, resultUsage } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { openAiResponseFormat, openAiResponsesWire } from "./openai-responses-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import { InvalidResponseStreamError, OutputCallbackError, incompleteStreamError, observedOpenAiStreamModel, readSseStream, safeObservedIdentity, safeResponseIdentity } from "./stream.js";

/** OpenAI's Responses API (`POST /v1/responses`), stateless, streamed or whole. */

const counting = textProviderCapabilities("openai")!.usage;

/**
 * `input_tokens` is the whole prompt. `input_tokens_details.cached_tokens` (read from the cache) and
 * `cache_write_tokens` (written to it) are parts of it. `output_tokens` includes the reasoning tokens, which are
 * billed as output; their count (`output_tokens_details.reasoning_tokens`) is kept beside the usage.
 */
function usageOf(usage: unknown) {
  const source = usage && typeof usage === "object" ? usage as Record<string, any> : {};
  const cache = { read: source.input_tokens_details?.cached_tokens, written: source.input_tokens_details?.cache_write_tokens };
  const reasoningTokens = reportedTokenCount(source.output_tokens_details?.reasoning_tokens);
  return { counts: observedNativeUsage(source, cache, counting), reportedCost: reportedProviderCost(usage), reasoningTokens };
}

/** Error types and statuses that mean the provider could not serve the request at the moment. */
const UNAVAILABLE_STATUSES = new Set([500, 503]);
const UNAVAILABLE_TYPES = new Set(["server_error", "service_unavailable_error"]);

/** An error response: `{ error: { message, type, param, code } }`. `retry-after` and `x-request-id` are kept. */
async function failure(response: Response): Promise<Error> {
  let text = "";
  const idle = responseIdleLimit(response);
  try { text = await readBoundedResponseText(response, MAX_PROVIDER_JSON_RESPONSE_BYTES, idle?.touch); } catch { /* The status alone is reported. */ }
  finally { idle?.stop(); }
  let data: Record<string, any> = {};
  try { data = text ? JSON.parse(text) ?? {} : {}; } catch { /* A body that is not JSON is reported as text. */ }
  const providerFailure = captureProviderFailure({
    source: "http_error", httpStatus: response.status, headers: response.headers, body: data,
    bodyStatus: !text ? "absent" : data?.error ? "parsed" : "malformed", observedAt: new Date(),
    knownProviderNames: [], successfulResponseStarted: false, emittedOutput: false
  });
  const providerRequestId = safeResponseIdentity(response.headers.get("x-request-id"));
  const { counts, reportedCost } = usageOf(data.usage);
  const responseId = safeResponseIdentity(data.id);
  const evidence = {
    providerRequestId, providerFailure, returnedModel: safeObservedIdentity(data.model),
    ...(responseId ? { responseId, providerResponseId: responseId } : {}),
    ...(reportedCost ? { observedReportedCost: reportedCost } : {}), ...counts
  };
  const rejection = permanentProviderError(data, response.status);
  if (rejection) return Object.assign(rejection, evidence);
  const type = typeof data.error?.type === "string" ? data.error.type.slice(0, 100) : "";
  const code = typeof data.error?.code === "string" ? data.error.code.slice(0, 100) : "";
  const message = String(data.error?.message || text || response.statusText).slice(0, 2000);
  const label = [type, code].filter(Boolean).join(", ");
  const error = providerHttpError(response, `Provider request failed (${response.status}): ${message}${label ? ` (${label})` : ""}`);
  return Object.assign(error, {
    ...evidence,
    // OpenAI rejects a strict schema it cannot use with a 400 whose code is `invalid_json_schema`.
    ...(response.status === 400 && (code === "invalid_json_schema" || /json_schema|text\.format/i.test(message))
      ? { responseFormatDiagnosticCode: "provider_schema_unsupported" } : {}),
    ...(UNAVAILABLE_STATUSES.has(response.status) || UNAVAILABLE_TYPES.has(type) ? { routeFailureReason: "provider_unavailable" } : {})
  });
}

/** The status a failed response's or an error event's code would have had as an error response of its own. */
function failedResponseStatus(code: string): number {
  return code === "rate_limit_exceeded" || code === "slow_down" ? 429
    : code === "server_error" ? 500 : code === "server_is_overloaded" ? 503 : 502;
}

/**
 * The failure an `error` event reports after the response began. Its `code` and `message` are top-level fields of
 * the event; there is no nested error object.
 */
function streamFailure(event: Record<string, any>): Error {
  const rejection = permanentProviderError(event);
  if (rejection) return rejection;
  const code = typeof event.code === "string" ? event.code.slice(0, 100) : "";
  const message = typeof event.message === "string" && event.message.trim()
    ? event.message.trim().slice(0, 2000) : "The provider reported an error.";
  const status = failedResponseStatus(code);
  return Object.assign(new ProviderHttpError(status, null, `Provider stream failed: ${message}${code ? ` (${code})` : ""}`),
    status === 500 || status === 503 ? { routeFailureReason: "provider_unavailable" } : {});
}

/**
 * Reads a streamed response. The terminal event (`response.completed`, `response.incomplete` or `response.failed`)
 * carries the whole response, with its status and usage, so that response is read as a whole one would be; its
 * text is the narration that was streamed. An `error` event, or a stream that closes without a terminal event,
 * fails the request and keeps the text shown so far, the response id and any usage reported.
 */
async function streamedResponse(response: Response, profile: TextProviderProfile, request: ProviderRequest, url: string): Promise<Record<string, any>> {
  // The events are also kept here, so a stream that breaks while it is read still reports its id and usage.
  const records: Record<string, any>[] = [];
  const models: unknown[] = [];
  let content = "";
  let refused = false;
  let rejected = false;
  const parts = new Map<string, { itemId: string; text: string }>();
  // A message can be labelled as late as the terminal response. Hold ambiguous deltas until the
  // phase of every message is known, preserving callback boundaries and wire order.
  const phases = new Map<string, string>();
  const itemIds = new Map<number, string>();
  const seenIds = new Set<string>();
  const pending: { itemId: string; delta: string }[] = [];
  const observeMessage = (outputIndex: number, itemId: string, phase?: unknown) => {
    const knownId = itemIds.get(outputIndex);
    if (knownId ? knownId !== itemId : seenIds.has(itemId)) throw new InvalidResponseStreamError();
    itemIds.set(outputIndex, itemId);
    seenIds.add(itemId);
    if (phase == null) return;
    if (typeof phase !== "string" || (phases.has(itemId) && phases.get(itemId) !== phase)) throw new InvalidResponseStreamError();
    phases.set(itemId, phase);
  };
  const checkCancellation = () => {
    if (!request.abortSignal?.aborted) return;
    const reason = request.abortSignal.reason;
    if (reason instanceof Error && Object.isExtensible(reason)) Object.assign(reason, evidence());
    throw reason;
  };
  const flush = async () => {
    for (const { itemId, delta } of pending) {
      if (phases.size && phases.get(itemId) !== "final_answer") continue;
      content += delta;
      // Keep partial evidence without publishing buffered output after a terminal rejection.
      if (refused || rejected) continue;
      checkCancellation();
      try { await request.onChunk!(delta, content); }
      catch (cause) { throw Object.assign(new OutputCallbackError(cause), evidence()); }
      checkCancellation();
    }
  };
  const refusalError = () => Object.assign(new Error("The provider refused the request."), {
    ...evidence(), code: "provider_refusal", routeFailureReason: "refusal", diagnosticCode: "provider_refusal"
  });
  const terminal = () => records.findLast((record) => record.type !== "error" && record.type !== "response.created");
  const servedModel = () => {
    // A terminal response is a complete response and must identify the model itself.
    if (terminal() && !safeObservedIdentity(terminal()?.response?.model)) return null;
    return observedOpenAiStreamModel(profile, models);
  };
  const evidence = () => {
    const responseId = safeResponseIdentity(terminal()?.response?.id)
      ?? safeResponseIdentity(records.find((record) => record.type === "response.created")?.response?.id);
    const { counts, reportedCost } = usageOf(records.findLast(record => record.response?.usage)?.response.usage);
    return {
      providerRequestId: safeResponseIdentity(response.headers.get("x-request-id")),
      partialContent: content,
      returnedModel: servedModel(),
      ...(responseId ? { responseId, providerResponseId: responseId } : {}),
      ...(reportedCost ? { observedReportedCost: reportedCost } : {}),
      ...counts
    };
  };
  const validateCompleted = (closing: Record<string, any>) => {
    const invalid = () => Object.assign(new InvalidResponseStreamError(), evidence());
    const selected = pending.filter(({ itemId }) => !phases.size || phases.get(itemId) === "final_answer").map(({ delta }) => delta);
    const completeText = content + selected.join("");
    if (!Array.isArray(closing.output) || outputParts(closing.output, phases).text !== completeText) throw invalid();
    for (const [outputIndex, item] of closing.output.entries()) {
      if (item?.type !== "message") continue;
      if (!Array.isArray(item.content)) throw invalid();
      for (const [contentIndex, part] of item.content.entries()) {
        if (part?.type !== "output_text") continue;
        const key = outputIndex + "/" + contentIndex;
        const streamed = parts.get(key);
        if ((streamed?.text ?? "") !== part.text || (streamed && streamed.itemId !== item.id)) throw invalid();
        parts.delete(key);
      }
    }
    if (parts.size) throw invalid();
    pending.length = 0;
    return selected;
  };
  let terminalSignal = false;
  try {
    ({ terminalSignal } = await readSseStream(response, async (delta, accumulated) => {
      request.abortSignal?.throwIfAborted();
      content = accumulated;
      await request.onChunk!(delta, accumulated);
      request.abortSignal?.throwIfAborted();
    }, (document, state, eventName) => {
      const event = openAiResponsesWire.interpretStream(document, state, eventName);
      if (event?.responseMessage && terminal()) throw new InvalidResponseStreamError();
      if (event?.refused) refused = true;
      if (event?.responseMessage) {
        const { outputIndex, itemId, phase } = event.responseMessage;
        observeMessage(outputIndex, itemId, phase);
      }
      if (event?.record?.type === "error" && permanentProviderRejection(event.record)) rejected = true;
      if ((rejected || refused) && event?.answerPart) return null;
      if (event?.answerPart && event.delta) {
        if (terminal()) throw new InvalidResponseStreamError();
        const { itemId, outputIndex, contentIndex } = event.answerPart;
        observeMessage(outputIndex, itemId);
        const key = outputIndex + "/" + contentIndex;
        const part = parts.get(key) ?? { itemId, text: "" };
        part.text += event.delta;
        parts.set(key, part);
        const phase = phases.get(itemId);
        if (phase !== "final_answer" || pending.length) {
          if (phase === undefined || phase === "final_answer") pending.push({ itemId, delta: event.delta });
          return null;
        }
      }
      if (event?.terminal) {
        if (terminal() || event.record?.response?.status !== event.record?.type.slice(9)) throw new InvalidResponseStreamError();
        const closing = event.record?.response;
        if (closing.status === "failed" && permanentProviderRejection(closing)) rejected = true;
        if (outputParts(closing.output).refusal || closing.incomplete_details?.reason === "content_filter") refused = true;
        if (Array.isArray(closing.output)) {
          for (const [index, item] of closing.output.entries()) {
            if (item?.type !== "message" || item.phase == null) continue;
            if (typeof item.id !== "string" || !item.id) throw new InvalidResponseStreamError();
            observeMessage(index, item.id, item.phase);
          }
        }
      }
      if (event?.observedModel !== undefined) models.push(event.observedModel);
      if (event?.record) records.push(event.record);
      if (event?.terminal && event.record?.response.status === "completed" && !refused && !rejected) {
        return { ...event, deferredDeltas: validateCompleted(event.record.response) };
      }
      return event;
    }, profile, "story generation", url, true, undefined,
    () => (refused || rejected) && !request.abortSignal?.aborted));
  } catch (error) {
    if (error instanceof OutputCallbackError && error.cause === request.abortSignal?.reason) checkCancellation();
    if (!request.abortSignal?.aborted && !(error instanceof InvalidResponseStreamError)) await flush();
    throw error && typeof error === "object" ? Object.assign(error, evidence()) : error;
  }
  checkCancellation();
  await flush();
  if (refused) throw refusalError();
  const reportedError = records.find(record => record.type === "error" && permanentProviderRejection(record))
    ?? records.find(record => record.type === "error");
  const closing = terminal()?.response;
  if (reportedError || !terminalSignal || !closing || typeof closing !== "object") {
    throw Object.assign(reportedError ? streamFailure(reportedError) : incompleteStreamError(), evidence(), {
      providerRequestId: safeResponseIdentity(response.headers.get("x-request-id")),
      ...(reportedError ? { providerFailure: captureProviderFailure({
        source: "sse_error", httpStatus: response.status, headers: response.headers, body: reportedError, bodyStatus: "parsed",
        observedAt: new Date(), knownProviderNames: [], successfulResponseStarted: true, emittedOutput: Boolean(content)
      }) } : {})
    });
  }
  // Failed and limited responses can omit partial text. Pass only the selected answer to the whole-response path.
  return { ...closing, model: servedModel(), output: [{ type: "message", phase: phases.size ? "final_answer" : null,
    content: [{ type: "output_text", text: content }] }] };
}

/** The text and refusal parts of the response's message items. Reasoning and other items are not content. */
function outputParts(output: unknown, phases?: ReadonlyMap<string, string>) {
  let text = "", refusal = false;
  const messages = (Array.isArray(output) ? output : []).filter(item => item?.type === "message");
  const phased = Boolean(phases?.size) || messages.some(item => item.phase != null);
  for (const item of messages) {
    if (!Array.isArray(item.content)) continue;
    const selected = !phased || (item.phase ?? phases?.get(item.id)) === "final_answer";
    for (const part of item.content) {
      if (part?.type === "output_text" && typeof part.text === "string" && selected) text += part.text;
      else if (part?.type === "refusal" && typeof part.refusal === "string" && part.refusal.trim()) refusal = true;
    }
  }
  return { text, refusal, phased };
}

export async function callOpenAiResponses(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const prepared = suppliedPreparedRequest(request) ?? (request.responseContract || request.canonicalBudgeting
    ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  if (request.preparedRequest && request.responseContract) {
    // Check the frozen bytes in place. Rebuilding the payload can change its dialect revision.
    const contract = preparedResponseContractV2Schema.parse(request.responseContract);
    const format = openAiResponseFormat(contract, profile.model);
    const payload = JSON.parse(prepared.body);
    if (contract.authority.kind !== "model_verified" || contract.authority.providerType !== "openai"
      || contract.authority.endpointIdentity !== providerEndpointIdentity(profile.baseUrl)
      || contract.authority.model !== profile.model || payload.model !== profile.model
      || (payload.stream ?? false) !== contract.streaming || Boolean(request.onChunk) !== contract.streaming
      || !payload.text?.format || stableJsonHash(payload.text.format) !== stableJsonHash(format)) {
      throw new Error("Prepared Responses request does not match the verified endpoint, model, schema or delivery mode.");
    }
  }
  try {
    return await sendOpenAiResponses(profile, request, transport, prepared);
  } catch (error) {
    if (!request.responseContract) throw error;
    // A contract failure carries the prepared request and what the provider reported, for durable recovery.
    const source = error && typeof error === "object" ? error as Record<string, any> : {};
    throw new PreparedResponseContractError(error, prepared, {
      responseId: safeResponseIdentity(source.responseId),
      returnedModel: safeObservedIdentity(source.returnedModel),
      partialContent: typeof source.partialContent === "string" ? source.partialContent : "",
      diagnosticCode: source.responseFormatDiagnosticCode ?? source.diagnosticCode ?? null,
      observedUsage: source.observedUsage ?? null, observedReportedCost: source.observedReportedCost ?? null
    });
  }
}

async function sendOpenAiResponses(
  profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport, prepared: PreparedProviderRequest
): Promise<ProviderResult> {
  const url = openAiResponsesWire.endpoint(profile);
  // For a streamed request the profile's request timeout is an idle limit; otherwise it limits the whole request.
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal, undefined, Boolean(request.onChunk));
  await reportResponseHeaders(request, response);
  if (!response.ok) throw await failure(response);
  const streamed = request.onChunk && response.headers.get("content-type")?.includes("event-stream");
  const data = streamed
    ? await streamedResponse(response, profile, request, url)
    : await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, true);
  const responseId = safeResponseIdentity(data.id) ?? "";
  const { reasoningTokens, counts, reportedCost } = usageOf(data.usage);
  const { text, refusal, phased } = outputParts(data.output);
  const status = typeof data.status === "string" ? data.status.slice(0, 100) : "";
  const incompleteReason = typeof data.incomplete_details?.reason === "string" ? data.incomplete_details.reason.slice(0, 100) : "";
  const returnedModel = safeObservedIdentity(data.model);
  const evidence = { providerRequestId: safeResponseIdentity(response.headers.get("x-request-id")), responseId, returnedModel, providerResponseId: responseId || null, partialContent: text,
    ...(reportedCost ? { observedReportedCost: reportedCost } : {}), ...counts };
  // The status says whether the content can be used, so it is read first.
  if (refusal || (status === "incomplete" && incompleteReason === "content_filter")) {
    throw Object.assign(new Error("The provider refused the request."), { ...evidence, code: "provider_refusal", routeFailureReason: "refusal", diagnosticCode: "provider_refusal" });
  }
  if (status === "failed") {
    const providerFailure = streamed ? captureProviderFailure({
      source: "sse_error", httpStatus: response.status, headers: response.headers, body: data, bodyStatus: "parsed",
      observedAt: new Date(), knownProviderNames: [], successfulResponseStarted: true, emittedOutput: Boolean(text)
    }) : undefined;
    const rejection = permanentProviderError(data);
    if (rejection) throw Object.assign(rejection, evidence, { providerFailure });
    const code = typeof data.error?.code === "string" ? data.error.code.slice(0, 100) : "";
    const message = typeof data.error?.message === "string" && data.error.message.trim()
      ? data.error.message.trim().slice(0, 2000) : "The provider reported an error.";
    const statusCode = failedResponseStatus(code);
    throw Object.assign(new ProviderHttpError(statusCode, null, `Provider response failed: ${message}${code ? ` (${code})` : ""}`),
      evidence, { providerFailure }, statusCode === 500 ? { routeFailureReason: "provider_unavailable" } : {});
  }
  const outputLimited = status === "incomplete" && incompleteReason === "max_output_tokens";
  if (status !== "completed" && !outputLimited) {
    const detail = status === "incomplete" ? `incomplete: ${incompleteReason || "no reason"}` : status;
    throw Object.assign(new ProviderHttpError(502, null,
      `Provider stopped before the response completed${detail ? ` (${detail})` : ""}.`), evidence);
  }
  const finishReason = outputLimited ? incompleteReason : status;
  let content = text.trim();
  // A response cut at the output limit is not complete JSON, so it is not decoded.
  if (!outputLimited) {
    if (phased && !content) throw Object.assign(new Error("The provider returned no final answer."), { ...evidence, code: "empty_output" });
    try { content = openAiContractContent(request.responseContract, content); } catch (error) { throw Object.assign(error as Error, evidence); }
  }
  return {
    content,
    responseId,
    finishReason,
    outputLimited,
    modelInstanceId: returnedModel ?? "",
    returnedModel,
    returnedProviderRoute: null,
    ...resultUsage(counts),
    reportedCost,
    rawMetadata: { model: returnedModel ?? "", status: finishReason, ...(reasoningTokens === null ? {} : { reasoningTokens }) },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
}
