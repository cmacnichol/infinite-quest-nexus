import { responseFailureEvidence } from "../../provider-failure-diagnostics.js";
import { checkedJson } from "../../provider-http.js";
import { ensureLmStudioModelLoaded } from "../../provider-inventory.js";
import { serializeLegacyProviderRequest } from "../../provider-request.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { limitReason } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { lmStudioNativeWire } from "./lmstudio-native-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import { incompleteStreamError, isStreamFailure, readSseStream, safeObservedIdentity, streamFailureError } from "./stream.js";

/** LM Studio's native chat API (`/api/v1/chat`). */

export async function callLmStudio(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const prepared = (request.responseContract ? suppliedPreparedRequest(request) : null) ?? (request.responseContract || request.canonicalBudgeting
    ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  if (prepared.lmStudioChatCompletions) throw new Error("The prepared request does not select native LM Studio chat.");
  await ensureLmStudioModelLoaded(profile, "story generation model loading", transport);
  const url = lmStudioNativeWire.endpoint(profile);
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal, undefined, Boolean(request.onChunk));
  await reportResponseHeaders(request, response);
  if (response.ok && request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    const { content, finalData, allData, terminalSignal } = await readSseStream(response, request.onChunk, lmStudioNativeWire.interpretStream, profile, "story generation", url);
    // LM Studio reports a failure after the response began as an `error` event, and closes every stream with `chat.end`.
    const streamFailure = allData.find(isStreamFailure);
    if (streamFailure || !terminalSignal) {
      const failure = streamFailure ? streamFailureError(streamFailure,
        responseFailureEvidence(response, streamFailure, "parsed", "sse_error", Boolean(content))) : incompleteStreamError();
      throw Object.assign(failure, { partialContent: content });
    }
    const stats = allData.findLast((item) => item.stats)?.stats || finalData.stats || {};
    const outputTokens = Number(stats.total_output_tokens || 0);
    const finishValues = [
      finalData.status, finalData.finish_reason, finalData.stop_reason, finalData.incomplete_details?.reason,
      ...allData.flatMap((item: any) => [
        item.status, item.finish_reason, item.stop_reason, item.incomplete_details?.reason,
        ...(Array.isArray(item.output) ? item.output.flatMap((out: any) => [out?.status, out?.finish_reason, out?.stop_reason, out?.incomplete_details?.reason]) : [])
      ])
    ];
    const responseId = String(allData.map((item) => item.response_id).find(Boolean) || finalData.response_id || "");
    return {
      content: content.trim(),
      responseId,
      finishReason: String(finishValues.find(Boolean) || ""),
      outputLimited: limitReason(finishValues) || (outputTokens > 0 && outputTokens >= profile.maxOutputTokens),
      modelInstanceId: String(finalData.model_instance_id || profile.model),
      returnedModel: safeObservedIdentity(finalData.model_instance_id),
      returnedProviderRoute: safeObservedIdentity(finalData.provider),
      usage: { inputTokens: Number(stats.input_tokens || 0), outputTokens, totalTokens: Number(stats.input_tokens || 0) + outputTokens },
      reportedCost: null,
      rawMetadata: { status: finalData.status || "", modelInstanceId: finalData.model_instance_id || "" },
      preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
    };
  }
  const data = await checkedJson(response, profile, "story generation", url);
  const messages = (Array.isArray(data.output) ? data.output : []).filter((item: any) => item?.type === "message");
  const content = String(messages.at(-1)?.content ?? "").trim();
  const outputTokens = Number(data.stats?.total_output_tokens || 0);
  const finishValues = [data.status, data.finish_reason, data.stop_reason, data.incomplete_details?.reason,
    ...(Array.isArray(data.output) ? data.output.flatMap((item: any) => [item?.status, item?.finish_reason, item?.stop_reason, item?.incomplete_details?.reason]) : [])];
  return {
    content,
    responseId: String(data.response_id || ""),
    finishReason: String(finishValues.find(Boolean) || ""),
    outputLimited: limitReason(finishValues) || (outputTokens > 0 && outputTokens >= profile.maxOutputTokens),
    modelInstanceId: String(data.model_instance_id || profile.model),
    returnedModel: safeObservedIdentity(data.model_instance_id),
    returnedProviderRoute: safeObservedIdentity(data.provider),
    usage: { inputTokens: Number(data.stats?.input_tokens || 0), outputTokens, totalTokens: Number(data.stats?.input_tokens || 0) + outputTokens },
    reportedCost: null,
    rawMetadata: { status: data.status || "", modelInstanceId: data.model_instance_id || "" },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
}
