import { parseProviderRejection, responseFailureEvidence, rejectionSummary } from "../../provider-failure-diagnostics.js";
import { decodeAnthropicWireOutput, validAnthropicOutputLimits } from "../../../../contracts/src/provider-output-schema.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import { ProviderHttpError, checkedJson, providerHttpError, responseIdleLimit } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { cacheTokenCounts, reportedTokenCount, totalInputTokens } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { anthropicMessagesWire } from "./anthropic-messages-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import { incompleteStreamError, readSseStream, safeObservedIdentity, safeResponseIdentity } from "./stream.js";

/** Anthropic's Messages API (`POST /v1/messages`), streamed or whole. */

const counting = textProviderCapabilities("anthropic")!.usage;

/**
 * Anthropic counts input in three parts: tokens read from cache (`cache_read_input_tokens`), tokens written to it
 * (`cache_creation_input_tokens`), and the tokens after the last cache breakpoint. `input_tokens` is only the last
 * part, as the capability declaration says, so the input total is their sum.
 */
function usageOf(usage: unknown) {
  const source = usage && typeof usage === "object" ? usage as Record<string, unknown> : {};
  const fresh = reportedTokenCount(source.input_tokens), output = reportedTokenCount(source.output_tokens);
  const cache = cacheTokenCounts(reportedTokenCount(source.cache_read_input_tokens), reportedTokenCount(source.cache_creation_input_tokens));
  const reported = fresh !== null || output !== null;
  const inputTokens = totalInputTokens(fresh ?? 0, cache, counting), outputTokens = output ?? 0;
  return { reported, usage: { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...cache } };
}

/** An error response. Overload and server errors are a provider that is unavailable; `retry-after` is kept. */
async function failure(response: Response): Promise<Error> {
  let text = "";
  const idle = responseIdleLimit(response);
  try { text = await readBoundedResponseText(response, MAX_PROVIDER_JSON_RESPONSE_BYTES, idle?.touch); } catch { /* The status alone is reported. */ }
  finally { idle?.stop(); }
  const { data, providerFailure } = parseProviderRejection(response, text);
  const type = typeof data.error?.type === "string" ? data.error.type : "";
  const message = String(data.error?.message || text || response.statusText).slice(0, 2000);
  const error = providerHttpError(response, rejectionSummary(providerFailure));
  const requestId = safeResponseIdentity(data.request_id) ?? safeResponseIdentity(response.headers.get("request-id"));
  return Object.assign(error, {
    providerFailure, providerRequestId: requestId,
    // Anthropic rejects a schema it cannot use with an invalid-request error that names the schema.
    ...(response.status === 400 && /schema|output_config|grammar|compil/i.test(message) ? { responseFormatDiagnosticCode: "provider_schema_unsupported" } : {}),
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
      observedUsage: source.observedUsage ?? null
    });
  }
}

async function sendAnthropicMessages(
  profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport, prepared: PreparedProviderRequest
): Promise<ProviderResult> {
  // For a streamed request the profile's request timeout is an idle limit; otherwise it limits the whole request.
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal, undefined, Boolean(request.onChunk));
  await reportResponseHeaders(request, response);
  if (!response.ok) throw await failure(response);
  try {
    return await readAnthropicMessage(profile, request, response, prepared);
  } catch (error) {
    // The request ID is available even when decoding fails before the message starts.
    const providerRequestId = safeResponseIdentity(response.headers.get("request-id"));
    if (providerRequestId && error instanceof Error) Object.assign(error, { providerRequestId });
    throw error;
  }
}

async function readAnthropicMessage(
  profile: TextProviderProfile, request: ProviderRequest, response: Response, prepared: PreparedProviderRequest
): Promise<ProviderResult> {
  const url = anthropicMessagesWire.endpoint(profile);
  let data: Record<string, any>;
  if (request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    // The events are also kept here, so a stream that breaks while it is read still reports its id and usage.
    const records: Record<string, any>[] = [];
    let content = "";
    const evidence = () => {
      const { reported, usage } = usageOf(streamedMessage(records, content).usage);
      const responseId = safeResponseIdentity(records.find((record) => record.type === "message_start")?.message?.id);
      return {
        partialContent: content,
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
  const { reported, usage } = usageOf(data.usage);
  // The stop reason says whether the content can be used, so it is read first.
  const stopReason = typeof data.stop_reason === "string" ? data.stop_reason : "";
  const content = (Array.isArray(data.content) ? data.content : [])
    .filter((block: any) => block?.type === "text" && typeof block.text === "string")
    .map((block: any) => block.text as string).join("");
  const evidence = { responseId, providerResponseId: responseId || null, partialContent: content, ...(reported ? { observedUsage: usage } : {}) };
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
    returnedModel: returned && returned.startsWith(`${profile.model}-`) ? profile.model : returned,
    returnedProviderRoute: null,
    usage,
    usageReported: reported,
    ...(reported ? { observedUsage: usage } : {}),
    reportedCost: null,
    rawMetadata: { model: returned ?? "", stopReason },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
}
