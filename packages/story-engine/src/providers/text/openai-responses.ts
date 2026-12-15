import { decodeOpenAiWireOutput, validOpenAiOutputLimits } from "../../../../contracts/src/provider-output-schema.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import { ProviderHttpError, checkedJson, providerHttpError, responseIdleLimit } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { cacheTokenCounts, reportedTokenCount, totalInputTokens } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { openAiResponsesWire } from "./openai-responses-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import { incompleteStreamError, observedOpenAiStreamModel, readSseStream, safeObservedIdentity, safeResponseIdentity } from "./stream.js";

/** OpenAI's Responses API (`POST /v1/responses`), stateless, streamed or whole. */

const counting = textProviderCapabilities("openai")!.usage;

/**
 * `input_tokens` is the whole prompt. `input_tokens_details.cached_tokens` (read from the cache) and
 * `cache_write_tokens` (written to it) are parts of it. `output_tokens` includes the reasoning tokens, which are
 * billed as output; their count (`output_tokens_details.reasoning_tokens`) is kept beside the usage.
 */
function usageOf(usage: unknown) {
  const source = usage && typeof usage === "object" ? usage as Record<string, any> : {};
  const input = reportedTokenCount(source.input_tokens), output = reportedTokenCount(source.output_tokens);
  const cache = cacheTokenCounts(reportedTokenCount(source.input_tokens_details?.cached_tokens),
    reportedTokenCount(source.input_tokens_details?.cache_write_tokens));
  const reasoningTokens = reportedTokenCount(source.output_tokens_details?.reasoning_tokens);
  const reported = input !== null || output !== null;
  const inputTokens = totalInputTokens(input ?? 0, cache, counting), outputTokens = output ?? 0;
  return { reported, reasoningTokens, usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...cache } };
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
  try { data = text ? JSON.parse(text) as Record<string, any> : {}; } catch { /* A body that is not JSON is reported as text. */ }
  const type = typeof data.error?.type === "string" ? data.error.type.slice(0, 100) : "";
  const code = typeof data.error?.code === "string" ? data.error.code.slice(0, 100) : "";
  const message = String(data.error?.message || text || response.statusText).slice(0, 2000);
  const label = [type, code].filter(Boolean).join(", ");
  const error = providerHttpError(response, `Provider request failed (${response.status}): ${message}${label ? ` (${label})` : ""}`);
  const requestId = safeResponseIdentity(response.headers.get("x-request-id"));
  return Object.assign(error, {
    ...(requestId ? { providerResponseId: requestId } : {}),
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
  const terminal = () => records.findLast((record) => record.type !== "error" && record.type !== "response.created");
  const servedModel = () => {
    // A terminal response is a complete response and must identify the model itself.
    if (terminal() && !safeObservedIdentity(terminal()?.response?.model)) return null;
    return observedOpenAiStreamModel(profile, models);
  };
  const evidence = () => {
    const responseId = safeResponseIdentity(terminal()?.response?.id)
      ?? safeResponseIdentity(records.find((record) => record.type === "response.created")?.response?.id);
    const { reported, usage } = usageOf(terminal()?.response?.usage);
    return {
      partialContent: content,
      returnedModel: servedModel(),
      ...(responseId ? { responseId, providerResponseId: responseId } : {}),
      ...(reported ? { observedUsage: usage } : {})
    };
  };
  let terminalSignal = false;
  try {
    ({ terminalSignal } = await readSseStream(response, async (delta, accumulated) => {
      content = accumulated;
      await request.onChunk!(delta, accumulated);
    }, (document, state, eventName) => {
      const event = openAiResponsesWire.interpretStream(document, state, eventName);
      if (event?.observedModel !== undefined) models.push(event.observedModel);
      if (event?.record) records.push(event.record);
      return event;
    }, profile, "story generation", url));
  } catch (error) {
    throw error && typeof error === "object" ? Object.assign(error, evidence()) : error;
  }
  const reportedError = records.find((record) => record.type === "error");
  const closing = terminal()?.response;
  if (reportedError || !terminalSignal || !closing || typeof closing !== "object") {
    throw Object.assign(reportedError ? streamFailure(reportedError) : incompleteStreamError(), evidence());
  }
  // The streamed text is what was shown; a refusal is kept from the response's own output.
  const { refusal } = outputParts(closing.output);
  return {
    ...closing,
    model: servedModel(),
    output: [{ type: "message", content: [
      { type: "output_text", text: content },
      ...(refusal === null ? [] : [{ type: "refusal", refusal }])
    ] }]
  };
}

/** The text and refusal parts of the response's message items. Reasoning and other items are not content. */
function outputParts(output: unknown): { text: string; refusal: string | null } {
  let text = "", refusal: string | null = null;
  for (const item of Array.isArray(output) ? output : []) {
    if (item?.type !== "message" || !Array.isArray(item.content)) continue;
    for (const part of item.content) {
      if (part?.type === "output_text" && typeof part.text === "string") text += part.text;
      else if (part?.type === "refusal") refusal = `${refusal ?? ""}${typeof part.refusal === "string" ? part.refusal : ""}`;
    }
  }
  return { text, refusal };
}

/**
 * The content of a schema-bound response in the shape of the original schema: the key and value pairs of an OpenAI
 * wire version become objects again. Content that is not JSON is returned as it is, for the contract check to reject.
 */
function contractContent(request: ProviderRequest, content: string): string {
  const contract = request.responseContract;
  if (contract?.version !== 2) return content;
  let value: unknown;
  try { value = JSON.parse(content); } catch { return content; }
  const decoded = decodeOpenAiWireOutput(contract.operation, contract.schemaVersion, value);
  // The schema OpenAI enforced leaves out limits it does not accept, so they are checked here.
  if (!validOpenAiOutputLimits(contract.operation, contract.schemaVersion, decoded)) {
    throw new Error("A completed OpenAI response breaks a limit of the original schema.");
  }
  return decoded === value ? content : JSON.stringify(decoded);
}

export async function callOpenAiResponses(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const prepared = suppliedPreparedRequest(request) ?? (request.responseContract || request.canonicalBudgeting
    ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  try {
    return await sendOpenAiResponses(profile, request, transport, prepared);
  } catch (error) {
    if (!request.responseContract) throw error;
    // A contract failure carries the prepared request and what the provider reported, for durable recovery.
    const source = error && typeof error === "object" ? error as Record<string, any> : {};
    throw new PreparedResponseContractError(error, prepared, {
      responseId: safeResponseIdentity(source.responseId) ?? safeResponseIdentity(source.providerResponseId),
      returnedModel: safeObservedIdentity(source.returnedModel),
      partialContent: typeof source.partialContent === "string" ? source.partialContent : "",
      diagnosticCode: source.responseFormatDiagnosticCode ?? source.diagnosticCode ?? null,
      observedUsage: source.observedUsage ?? null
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
  const data = request.onChunk && response.headers.get("content-type")?.includes("event-stream")
    ? await streamedResponse(response, profile, request, url)
    : await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, true);
  const responseId = safeResponseIdentity(data.id) ?? "";
  const { reported, reasoningTokens, usage } = usageOf(data.usage);
  const { text, refusal } = outputParts(data.output);
  const status = typeof data.status === "string" ? data.status.slice(0, 100) : "";
  const incompleteReason = typeof data.incomplete_details?.reason === "string" ? data.incomplete_details.reason.slice(0, 100) : "";
  const returnedModel = safeObservedIdentity(data.model);
  const evidence = { responseId, returnedModel, providerResponseId: responseId || null, partialContent: text, ...(reported ? { observedUsage: usage } : {}) };
  // The status says whether the content can be used, so it is read first.
  if (refusal !== null || (status === "incomplete" && incompleteReason === "content_filter")) {
    throw Object.assign(new Error("The provider refused the request."), { ...evidence, routeFailureReason: "refusal", diagnosticCode: "provider_refusal" });
  }
  if (status === "failed") {
    const code = typeof data.error?.code === "string" ? data.error.code.slice(0, 100) : "";
    const message = typeof data.error?.message === "string" && data.error.message.trim()
      ? data.error.message.trim().slice(0, 2000) : "The provider reported an error.";
    const statusCode = failedResponseStatus(code);
    throw Object.assign(new ProviderHttpError(statusCode, null, `Provider response failed: ${message}${code ? ` (${code})` : ""}`),
      evidence, statusCode === 500 ? { routeFailureReason: "provider_unavailable" } : {});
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
    try { content = contractContent(request, content); } catch (error) { throw Object.assign(error as Error, evidence); }
  }
  return {
    content,
    responseId,
    finishReason,
    outputLimited,
    modelInstanceId: returnedModel ?? "",
    returnedModel,
    returnedProviderRoute: null,
    usage,
    usageReported: reported,
    ...(reported ? { observedUsage: usage } : {}),
    reportedCost: null,
    rawMetadata: { model: returnedModel ?? "", status: finishReason, ...(reasoningTokens === null ? {} : { reasoningTokens }) },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
}
