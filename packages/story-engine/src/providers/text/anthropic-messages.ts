import { enteredModelPrice, enteredPriceCost } from "../../../../contracts/src/model-prices.js";
import { parseProviderRejection, responseFailureEvidence, rejectionSummary } from "../../provider-failure-diagnostics.js";
import { decodeAnthropicWireOutput, validAnthropicOutputLimits } from "../../../../contracts/src/provider-output-schema.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import { ProviderHttpError, checkedJson, providerHttpError, responseIdleLimit } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { observedNativeUsage, reportedProviderCost, reportedTokenCount, resultUsage } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { anthropicMessagesWire } from "./anthropic-messages-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import { incompleteStreamError, readSseStream, safeObservedIdentity, safeResponseIdentity } from "./stream.js";

/** Anthropic's Messages API (`POST /v1/messages`), streamed or whole. */

const counting = textProviderCapabilities("anthropic")!.usage;

/** Read only actual cache controls. The live profile may have changed since the request was frozen. */
function sentWriteLifetime(body: string): "5m" | "1h" | null {
  const payload = JSON.parse(body);
  const lifetimes = new Set<string>();
  function inspect(block: { cache_control?: { type?: string; ttl?: string } } | null) {
    if (block?.cache_control === undefined) return;
    const control = block.cache_control;
    if (control?.type !== "ephemeral") lifetimes.add("unknown");
    else if (control.ttl === undefined || control.ttl === "5m") lifetimes.add("5m");
    else lifetimes.add(control.ttl === "1h" ? "1h" : "unknown");
  }
  inspect(payload);
  for (const blocks of [payload.system, payload.tools]) if (Array.isArray(blocks)) blocks.forEach(inspect);
  for (const message of payload.messages ?? []) if (Array.isArray(message.content)) message.content.forEach(inspect);
  if (lifetimes.size !== 1) return null;
  return lifetimes.has("5m") ? "5m" : lifetimes.has("1h") ? "1h" : null;
}

function cacheWrites(source: Record<string, unknown>, body: string) {
  const split = source.cache_creation;
  if (split != null) {
    if (typeof split !== "object" || Array.isArray(split)) return null;
    const fields = split as Record<string, unknown>;
    const fiveMinutes = reportedTokenCount(fields.ephemeral_5m_input_tokens);
    const oneHour = reportedTokenCount(fields.ephemeral_1h_input_tokens);
    if (fiveMinutes === null || oneHour === null || !Number.isSafeInteger(fiveMinutes + oneHour)
      || (source.cache_creation_input_tokens != null && source.cache_creation_input_tokens !== fiveMinutes + oneHour)) return null;
    return { fiveMinutes, oneHour };
  }
  const written = reportedTokenCount(source.cache_creation_input_tokens);
  if (!written) return { fiveMinutes: 0, oneHour: 0 };
  const lifetime = sentWriteLifetime(body);
  return lifetime === "5m" ? { fiveMinutes: written, oneHour: 0 }
    : lifetime === "1h" ? { fiveMinutes: 0, oneHour: written } : null;
}

function matchesModel(requested: string, returned: unknown): boolean {
  return returned === requested || (typeof returned === "string" && returned.startsWith(`${requested}-`)
    && /^\d{8}$/u.test(returned.slice(requested.length + 1)));
}

/**
 * Anthropic counts input in three parts: tokens read from cache (`cache_read_input_tokens`), tokens written to it
 * (`cache_creation_input_tokens`), and the tokens after the last cache breakpoint. `input_tokens` is only the last
 * part, as the capability declaration says, so the input total is their sum.
 */
function usageReader(profile: TextProviderProfile, prepared: PreparedProviderRequest) {
  const price = enteredModelPrice("anthropic", profile.configuration, profile.model);
  return (message: { usage?: unknown; model?: unknown }) => {
    const { usage } = message;
    const source = usage && typeof usage === "object" ? usage as Record<string, unknown> : {};
    const writes = cacheWrites(source, prepared.body);
    const written = source.cache_creation_input_tokens ?? (writes && source.cache_creation != null
      ? writes.fiveMinutes + writes.oneHour : source.cache_creation_input_tokens);
    const counts = observedNativeUsage(source, { read: source.cache_read_input_tokens, written }, counting);
    const reportedCost = reportedProviderCost(usage) ?? (price && matchesModel(profile.model, message.model)
      && counts.observedUsage && !counts.invalidPricingCounts && writes
      ? enteredPriceCost(price, counts.observedUsage, writes) : null);
    return { counts, reportedCost };
  };
}

/** An error response. Overload and server errors are a provider that is unavailable; `retry-after` is kept. */
async function failure(response: Response, usageOf: ReturnType<typeof usageReader>): Promise<Error> {
  let text = "";
  const idle = responseIdleLimit(response);
  try { text = await readBoundedResponseText(response, MAX_PROVIDER_JSON_RESPONSE_BYTES, idle?.touch); } catch { /* The status alone is reported. */ }
  finally { idle?.stop(); }
  const { data, providerFailure } = parseProviderRejection(response, text);
  const type = typeof data.error?.type === "string" ? data.error.type : "";
  const { counts, reportedCost } = usageOf(data);
  const message = String(data.error?.message || text || response.statusText).slice(0, 2000);
  const error = providerHttpError(response, rejectionSummary(providerFailure));
  const requestId = safeResponseIdentity(data.request_id) ?? safeResponseIdentity(response.headers.get("request-id"));
  return Object.assign(error, {
    providerFailure, providerRequestId: requestId,
    // Anthropic rejects a schema it cannot use with an invalid-request error that names the schema.
    ...(response.status === 400 && /schema|output_config|grammar|compil/i.test(message) ? { responseFormatDiagnosticCode: "provider_schema_unsupported" } : {}),
    ...(reportedCost ? { observedReportedCost: reportedCost } : {}), ...counts,
    ...(response.status === 529 || response.status === 500 || response.status === 504 || type === "overloaded_error"
      ? { routeFailureReason: "provider_unavailable" } : {})
  });
}

/** The status an error reported inside a stream would have had as a response of its own. */
const STREAM_ERROR_STATUS: Readonly<Record<string, number>> = {
  overloaded_error: 529, rate_limit_error: 429, api_error: 500, timeout_error: 504,
  authentication_error: 401, permission_error: 403, not_found_error: 404, invalid_request_error: 400
};

/** The failure an `error` event reports after the response began. */
function streamFailure(event: Record<string, any>, response: Response, emittedOutput: boolean): Error {
  const type = typeof event.error?.type === "string" ? event.error.type.slice(0, 100) : "";
  const status = Object.hasOwn(STREAM_ERROR_STATUS, type) ? STREAM_ERROR_STATUS[type]! : 502;
  const providerFailure = responseFailureEvidence(response, event, "parsed", "sse_error", emittedOutput);
  return Object.assign(new ProviderHttpError(status, null, rejectionSummary(providerFailure), providerFailure),
    status === 529 || status === 500 || status === 504 ? { routeFailureReason: "provider_unavailable" } : {});
}

/**
 * The message a stream describes. `message_start` gives the id, the model and the input usage. Each
 * `message_delta` gives cumulative usage, so the last value of each count is the total.
 */
function streamedMessage(records: readonly Record<string, any>[], content: string): Record<string, any> {
  const start = records.find((record) => record.type === "message_start")?.message ?? {};
  const deltas = records.filter((record) => record.type === "message_delta");
  return {
    id: start.id,
    model: start.model,
    stop_reason: deltas.findLast((record) => typeof record.delta?.stop_reason === "string")?.delta.stop_reason,
    usage: Object.assign({}, start.usage, ...deltas.map((record) => record.usage)),
    content: [{ type: "text", text: content }]
  };
}

/**
 * The content of a schema-bound response in the shape of the original schema: the key and value pairs of the
 * Anthropic wire version become objects again. Content that is not JSON is returned as it is, for the contract
 * check to reject.
 */
function contractContent(request: ProviderRequest, content: string): string {
  const contract = request.responseContract;
  if (contract?.version !== 2) return content;
  let value: unknown;
  try { value = JSON.parse(content); } catch { return content; }
  const decoded = decodeAnthropicWireOutput(contract.operation, contract.schemaVersion, value);
  // The schema Anthropic enforced leaves out limits it does not accept, so they are checked here.
  if (!validAnthropicOutputLimits(contract.operation, contract.schemaVersion, decoded)) {
    throw new Error("A completed Anthropic response breaks a limit of the original schema.");
  }
  return JSON.stringify(decoded);
}

export async function callAnthropicMessages(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const prepared = suppliedPreparedRequest(request) ?? (request.responseContract || request.canonicalBudgeting
    ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  try {
    return await sendAnthropicMessages(profile, request, transport, prepared);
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

async function sendAnthropicMessages(
  profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport, prepared: PreparedProviderRequest
): Promise<ProviderResult> {
  // For a streamed request the profile's request timeout is an idle limit; otherwise it limits the whole request.
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal, undefined, Boolean(request.onChunk));
  await reportResponseHeaders(request, response);
  const usageOf = usageReader(profile, prepared);
  if (!response.ok) throw await failure(response, usageOf);
  try {
    return await readAnthropicMessage(profile, request, response, prepared, usageOf);
  } catch (error) {
    // The request ID is available even when decoding fails before the message starts.
    const providerRequestId = safeResponseIdentity(response.headers.get("request-id"));
    if (providerRequestId && error instanceof Error) Object.assign(error, { providerRequestId });
    throw error;
  }
}

async function readAnthropicMessage(
  profile: TextProviderProfile, request: ProviderRequest, response: Response, prepared: PreparedProviderRequest,
  usageOf: ReturnType<typeof usageReader>
): Promise<ProviderResult> {
  const url = anthropicMessagesWire.endpoint(profile);
  let data: Record<string, any>;
  if (request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    // The events are also kept here, so a stream that breaks while it is read still reports its id and usage.
    const records: Record<string, any>[] = [];
    let content = "";
    const evidence = () => {
      const { counts, reportedCost } = usageOf(streamedMessage(records, content));
      const responseId = safeResponseIdentity(records.find((record) => record.type === "message_start")?.message?.id);
      return {
        partialContent: content,
        ...(responseId ? { responseId, providerResponseId: responseId } : {}),
        ...(reportedCost ? { observedReportedCost: reportedCost } : {}), ...counts
      };
    };
    let terminalSignal = false;
    try {
      ({ terminalSignal } = await readSseStream(response, async (delta, accumulated) => {
        content = accumulated;
        await request.onChunk!(delta, accumulated);
      }, (document, state, eventName) => {
        const event = anthropicMessagesWire.interpretStream(document, state, eventName);
        if (event?.record) records.push(event.record);
        return event;
      }, profile, "story generation", url));
    } catch (error) {
      throw error && typeof error === "object" ? Object.assign(error, evidence()) : error;
    }
    data = streamedMessage(records, content);
    const reportedError = records.find((record) => record.type === "error");
    if (reportedError || !terminalSignal) {
      throw Object.assign(reportedError ? streamFailure(reportedError, response, Boolean(content)) : incompleteStreamError(), evidence());
    }
  } else {
    data = await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, true);
  }
  const responseId = safeResponseIdentity(data.id) ?? "";
  const { counts, reportedCost } = usageOf(data);
  // The stop reason says whether the content can be used, so it is read first.
  const stopReason = typeof data.stop_reason === "string" ? data.stop_reason : "";
  const content = (Array.isArray(data.content) ? data.content : [])
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string).join("");
  const evidence = { responseId, providerResponseId: responseId || null, partialContent: content,
    ...(reportedCost ? { observedReportedCost: reportedCost } : {}), ...counts };
  if (stopReason === "refusal") {
    throw Object.assign(new Error("The provider refused the request."), { ...evidence, routeFailureReason: "refusal", diagnosticCode: "provider_refusal" });
  }
  if (stopReason !== "end_turn" && stopReason !== "stop_sequence" && stopReason !== "max_tokens" && stopReason !== "model_context_window_exceeded") {
    const detail = stopReason === "pause_turn" || stopReason === "tool_use" ? " (" + stopReason + ")" : "";
    throw Object.assign(new ProviderHttpError(502, null, "Provider stopped before the response completed" + detail + "."), evidence);
  }
  const returned = safeObservedIdentity(data.model);
  const outputLimited = stopReason === "max_tokens" || stopReason === "model_context_window_exceeded";
  let finalContent = content.trim();
  // A response cut at the token limit is not complete JSON, so it is not decoded.
  if (!outputLimited) {
    try { finalContent = contractContent(request, finalContent); } catch (error) { throw Object.assign(error as Error, evidence); }
  }
  return {
    content: finalContent,
    responseId,
    finishReason: stopReason,
    outputLimited,
    modelInstanceId: returned ?? profile.model,
    // An alias answers with the dated model it points at. That is the requested model, not another one.
    returnedModel: matchesModel(profile.model, returned) ? profile.model : returned,
    returnedProviderRoute: null,
    ...resultUsage(counts),
    reportedCost,
    rawMetadata: { model: returned ?? "", stopReason },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
}
