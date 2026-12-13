import type { OpenRouterErrorType, ProviderFailureEvidenceV1 } from "../../../../contracts/src/provider-failure.js";
import { originalProviderSchemaVersion, validLmStudioOutputStrings } from "../../../../contracts/src/provider-output-schema.js";
import { captureOpenRouterErrorType, captureProviderFailure } from "../../provider-failure-diagnostics.js";
import { checkedJson, providerHttpError, responseIdleLimit, responseStartTimes, transportFailure } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError, classifyResponseFormatFailure } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, ProviderResponseTooLargeError, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { limitReason, observedProviderUsage, reportedCachedInputTokens, reportedProviderCost } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { openAiChatWire } from "./openai-chat-wire.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import {
  incompleteStreamError,
  isStreamFailure,
  streamFailureError,
  readSseStream,
  responseContractEvidence,
  responseContractStreamEvidence,
  responseRefusal,
  safeObservedIdentity,
  safeResponseIdentity
} from "./stream.js";

/** OpenAI Chat Completions (`/v1/chat/completions`), as spoken by OpenRouter, Manifest and compatible servers. */

export async function callOpenAiCompatible(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  let prepared = suppliedPreparedRequest(request) ?? (request.responseContract
    ? checkedStoryRequest(profile, request)
    : request.canonicalBudgeting ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  if (profile.providerType === "lmstudio" && !prepared.lmStudioChatCompletions) {
    throw new Error("The prepared request does not select LM Studio Chat Completions.");
  }
  const url = openAiChatWire.endpoint(profile);
  const validateStrings = (content: string) => {
    const contract = request.responseContract;
    if (profile.providerType !== "lmstudio" || contract?.version !== 2
      || originalProviderSchemaVersion(contract.schemaVersion) === contract.schemaVersion) return;
    let value: unknown;
    try { value = JSON.parse(content); } catch { return; }
    if (!validLmStudioOutputStrings(contract.operation, contract.schemaVersion, value)) {
      throw new Error("A completed LM Studio response violates a nonblank schema string constraint.");
    }
  };
  let response: Response | undefined;
  let evidence = responseContractEvidence();
  let emittedOutput = false;
  let providerFailure: ProviderFailureEvidenceV1 | undefined;
  let openRouterErrorType: OpenRouterErrorType | null | undefined;
  const capture = (source: ProviderFailureEvidenceV1["source"], body: unknown, bodyStatus: "parsed" | "absent" | "malformed" | "oversized") => captureProviderFailure({
    source, body, bodyStatus, observedAt: new Date(), httpStatus: response?.status ?? null, headers: response?.headers ?? null,
    knownProviderNames: request.knownProviderNames ?? [], successfulResponseStarted: response?.ok ?? false, emittedOutput,
    isOpenRouter: new URL(url).hostname === "openrouter.ai"
  });
  const send = async (preparedRequest: PreparedProviderRequest) => {
    const response = await sendPreparedProviderRequest(profile, preparedRequest, transport, request.abortSignal, request.sessionKey, Boolean(request.onChunk));
    await reportResponseHeaders(request, response);
    evidence = responseContractEvidence(response);
    return response;
  };
  try {
  response = await send(prepared);
  if (!response.ok) {
    const clone = response.clone();
    const originalCancellation = response.body?.cancel();
    // A streamed request refused with an error body: the body is read under the same idle limit, which then ends.
    const idle = responseIdleLimit(response);
    let text = "";
    try {
      text = await readBoundedResponseText(clone, MAX_PROVIDER_JSON_RESPONSE_BYTES, idle?.touch);
    } catch (error) {
      providerFailure = capture("http_error", null, error instanceof ProviderResponseTooLargeError ? "oversized" : "malformed");
      const failure = transportFailure(profile, "story generation", url, idle?.signal.aborted ? idle.signal.reason : error,
        responseStartTimes.get(response) ?? Date.now());
      Object.assign(failure, { providerFailure, ...evidence });
      throw failure;
    } finally {
      idle?.stop();
      await originalCancellation?.catch(() => undefined);
    }
    if (!request.responseContract && request.responseFormatFallback !== "forbid" && /response_format|json.?mode|structured.?output|grammar/i.test(text)) {
      prepared = request.canonicalBudgeting
        ? checkedStoryRequest(profile, request, false)
        : serializeLegacyProviderRequest(profile, request, { responseFormat: false });
      response = await send(prepared);
    } else {
      let bodyStatus: "parsed" | "absent" | "malformed" = text ? "parsed" : "absent";
      const parsed = text ? (() => { try { return JSON.parse(text); } catch { bodyStatus = "malformed"; return {}; } })() : {};
      providerFailure = capture("http_error", parsed, bodyStatus);
      evidence = { ...responseContractEvidence(response, parsed), diagnosticCode: classifyResponseFormatFailure(response.status, parsed) };
      if (request.responseContract) {
        const error = providerHttpError(response, `Provider request failed (${response.status}).`);
        Object.assign(error, { providerFailure, responseFormatDiagnosticCode: evidence.diagnosticCode, ...evidence });
        throw error;
      }
      const data = parsed as Record<string, any>;
      const message = String(data.error?.message || data.error || text || response.statusText).slice(0, 2000);
      const failure = providerHttpError(response, `Provider request failed (${response.status}): ${message}`);
      Object.assign(failure, { providerFailure });
      throw failure;
    }
  }
  if (response.ok && request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    const observeStructuredError = request.responseContract && new URL(url).origin === "https://openrouter.ai"
      ? (frame: unknown) => {
        // Once the first error frame is seen, keep its result even if the stream later disconnects.
        if (openRouterErrorType === undefined) openRouterErrorType = captureOpenRouterErrorType(frame);
      }
      : undefined;
    const streamed = await readSseStream(response, async (delta, accumulated) => {
      if (delta) emittedOutput = true;
      await request.onChunk!(delta, accumulated);
    }, openAiChatWire.interpretStream, profile, "story generation", url, Boolean(request.responseContract), observeStructuredError);
    const { content, finalData, allData } = streamed;
    evidence = responseContractStreamEvidence(response, allData, finalData, content);
    const streamUsage = allData.findLast((item) => item.usage)?.usage ?? finalData.usage;
    // A response can fail after it began: the error arrives inside the stream, under HTTP 200.
    const sseError = allData.find(isStreamFailure);
    if (sseError) {
      providerFailure = capture("sse_error", sseError, "parsed");
      const error = request.responseContract
        ? new Error("Provider returned an SSE error event for the prepared response contract.")
        : streamFailureError(sseError);
      Object.assign(error, {
        ...evidence, providerFailure,
        ...(request.responseContract ? { responseFormatDiagnosticCode: classifyResponseFormatFailure(200, sseError) } : {}),
        observedUsage: observedProviderUsage(streamUsage), observedReportedCost: reportedProviderCost(streamUsage)
      });
      throw error;
    }
    if (request.responseContract && responseRefusal(finalData, allData)) {
      const error = new Error("Provider refused the prepared response contract.");
      Object.assign(error, { ...evidence, responseFormatDiagnosticCode: "provider_refusal",
        observedUsage: observedProviderUsage(streamUsage), observedReportedCost: reportedProviderCost(streamUsage) });
      throw error;
    }
    if (!streamed.terminalSignal) {
      const error = request.responseContract
        ? new Error("Provider stream ended before the prepared response contract completed.")
        : incompleteStreamError();
      Object.assign(error, { ...evidence, observedUsage: observedProviderUsage(streamUsage), observedReportedCost: reportedProviderCost(streamUsage) });
      throw error;
    }
    const usageObj = allData.findLast((item) => item.usage)?.usage || finalData.usage || {};
    const finishReason = String(allData.map((item) => item.choices?.[0]?.finish_reason).find(Boolean) || finalData.finish_reason || "");
    if (!limitReason([finishReason])) validateStrings(content);
    const responseId = String(allData.map((item) => item.id).find(Boolean) || finalData.id || "");
    const modelInstanceId = String(allData.map((item) => item.model).find(Boolean) || finalData.model || profile.model);
    return {
      content: content.trim(),
      responseId,
      finishReason,
      outputLimited: limitReason([finishReason]),
      modelInstanceId,
      returnedModel: safeObservedIdentity(allData.map((item) => item.model).find(Boolean)) ?? safeObservedIdentity(finalData.model),
      returnedProviderRoute: safeObservedIdentity(allData.map((item) => item.provider).find(Boolean)) ?? safeObservedIdentity(finalData.provider),
      usage: {
        inputTokens: Number(usageObj.prompt_tokens || 0),
        outputTokens: Number(usageObj.completion_tokens || 0),
        totalTokens: Number(usageObj.total_tokens || 0),
        ...reportedCachedInputTokens(usageObj)
      },
      usageReported: allData.some((item) => item.usage && typeof item.usage === "object") || Boolean(finalData.usage && typeof finalData.usage === "object"),
      observedUsage: observedProviderUsage(usageObj),
      reportedCost: reportedProviderCost(usageObj),
      rawMetadata: { model: modelInstanceId, provider: finalData.provider || "" },
      preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
    };
  }
  const data = await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, Boolean(request.responseContract));
  evidence = responseContractEvidence(response, data);
  if (request.responseContract && responseRefusal(data)) {
    const error = new Error("Provider refused the prepared response contract.");
    Object.assign(error, { ...evidence, responseFormatDiagnosticCode: "provider_refusal",
      observedUsage: observedProviderUsage(data.usage), observedReportedCost: reportedProviderCost(data.usage) });
    throw error;
  }
  const choice = data.choices?.[0] || {};
  const contentValue = choice.message?.content;
  const content = typeof contentValue === "string" ? contentValue : Array.isArray(contentValue)
    ? contentValue.map((part: any) => part?.text || "").join("") : "";
  const finishReason = String(choice.finish_reason || "");
  if (!limitReason([finishReason])) validateStrings(content);
  return {
    content: content.trim(),
    responseId: String(data.id || ""),
    finishReason,
    outputLimited: limitReason([finishReason]),
    modelInstanceId: String(data.model || profile.model),
    returnedModel: safeObservedIdentity(data.model),
    returnedProviderRoute: safeObservedIdentity(data.provider),
    usage: {
      inputTokens: Number(data.usage?.prompt_tokens || 0),
      outputTokens: Number(data.usage?.completion_tokens || 0),
      totalTokens: Number(data.usage?.total_tokens || 0),
      ...reportedCachedInputTokens(data.usage)
    },
    usageReported: Boolean(data.usage && typeof data.usage === "object"),
    observedUsage: observedProviderUsage(data.usage),
    reportedCost: reportedProviderCost(data.usage),
    rawMetadata: { model: data.model || "", provider: data.provider || "" },
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
  } catch (error) {
    const source = error as Record<string, any>;
    providerFailure = source.providerFailure ?? providerFailure ?? (source.responseFormatDiagnosticCode ? undefined : capture("transport_error", null, "absent"));
    if (!request.responseContract) {
      Object.assign(error as object, { providerFailure });
      throw error;
    }
    throw new PreparedResponseContractError(error, prepared, {
      responseId: safeResponseIdentity(source.responseId) ?? evidence.responseId,
      returnedModel: safeObservedIdentity(source.returnedModel) ?? evidence.returnedModel,
      returnedProviderRoute: safeObservedIdentity(source.returnedProviderRoute) ?? evidence.returnedProviderRoute,
      partialContent: typeof source.partialContent === "string" ? source.partialContent : evidence.partialContent,
      diagnosticCode: source.responseFormatDiagnosticCode ?? source.diagnosticCode ?? evidence.diagnosticCode,
      openRouterErrorType: openRouterErrorType ?? null,
      observedUsage: source.observedUsage ?? null, observedReportedCost: source.observedReportedCost ?? null, ...(providerFailure ? { providerFailure } : {})
    });
  }
}
