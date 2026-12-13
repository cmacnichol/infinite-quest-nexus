import { ProviderHttpError, checkedJson, providerHttpError, responseIdleLimit } from "../../provider-http.js";
import { serializeLegacyProviderRequest } from "../../provider-request.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { anthropicMessagesWire } from "./anthropic-messages-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest } from "./prepared.js";
import { safeObservedIdentity, safeResponseIdentity } from "./stream.js";

/** Anthropic's Messages API (`POST /v1/messages`), without streaming. */

const tokens = (value: unknown): number | null => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;

/**
 * Anthropic counts input in three parts: tokens read from cache, tokens written to it, and the tokens after the
 * last cache breakpoint. `input_tokens` is only the last part, so the input total is their sum.
 */
function usageOf(usage: unknown) {
  const source = usage && typeof usage === "object" ? usage as Record<string, unknown> : {};
  const fresh = tokens(source.input_tokens), read = tokens(source.cache_read_input_tokens), written = tokens(source.cache_creation_input_tokens);
  const output = tokens(source.output_tokens);
  const reported = fresh !== null || output !== null;
  const inputTokens = (fresh ?? 0) + (read ?? 0) + (written ?? 0), outputTokens = output ?? 0;
  const usageFields = { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, ...(read === null ? {} : { cachedInputTokens: read }) };
  return { reported, usage: usageFields };
}

/** An error response. Overload and server errors are a provider that is unavailable; `retry-after` is kept. */
async function failure(response: Response): Promise<Error> {
  let text = "";
  const idle = responseIdleLimit(response);
  try { text = await readBoundedResponseText(response, MAX_PROVIDER_JSON_RESPONSE_BYTES, idle?.touch); } catch { /* The status alone is reported. */ }
  finally { idle?.stop(); }
  let data: Record<string, any> = {};
  try { data = text ? JSON.parse(text) as Record<string, any> : {}; } catch { /* A body that is not JSON is reported as text. */ }
  const type = typeof data.error?.type === "string" ? data.error.type : "";
  const message = String(data.error?.message || text || response.statusText).slice(0, 2000);
  const error = providerHttpError(response, `Provider request failed (${response.status}): ${message}${type ? ` (${type})` : ""}`);
  const requestId = safeResponseIdentity(data.request_id) ?? safeResponseIdentity(response.headers.get("request-id"));
  return Object.assign(error, {
    ...(requestId ? { providerResponseId: requestId } : {}),
    ...(response.status === 529 || response.status === 500 || response.status === 504 || type === "overloaded_error"
      ? { routeFailureReason: "provider_unavailable" } : {})
  });
}

export async function callAnthropicMessages(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  if (request.responseContract) throw new Error("An Anthropic profile does not accept a prepared response contract.");
  const prepared = request.canonicalBudgeting ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request);
  const url = anthropicMessagesWire.endpoint(profile);
  // The request is not streamed, so the profile's request timeout limits the whole of it.
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal);
  await reportResponseHeaders(request, response);
  if (!response.ok) throw await failure(response);
  const data = await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, true);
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
    throw Object.assign(new ProviderHttpError(502, null,
      `Provider stopped before the response completed${stopReason ? ` (${stopReason.slice(0, 100)})` : ""}.`), evidence);
  }
  const returned = safeObservedIdentity(data.model);
  return {
    content: content.trim(),
    responseId,
    finishReason: stopReason,
    outputLimited: stopReason === "max_tokens" || stopReason === "model_context_window_exceeded",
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
