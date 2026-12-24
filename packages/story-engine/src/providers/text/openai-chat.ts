import type { OpenRouterErrorType, ProviderFailureEvidenceV1 } from "../../../../contracts/src/provider-failure.js";
import { effectiveSchemaPolicy, providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";
import { directManifestRoute } from "../../../../contracts/src/manifest-routing.js";
import { manifestUpstreamHash, preparedResponseContractV2Schema } from "../../../../contracts/src/text-response-format.js";
import { isLmStudioSchemaFormVersion, isOpenAiWireSchemaVersion, stableJsonHash, validLmStudioOutputLimits } from "../../../../contracts/src/provider-output-schema.js";
import { logger } from "../../../../logger/src/index.js";
import { captureOpenRouterErrorType, captureProviderFailure, permanentProviderRejection, rejectionSummary } from "../../provider-failure-diagnostics.js";
import { checkedJson, manifestError, permanentProviderError, providerHttpError, responseIdleLimit, responseStartTimes, transportFailure } from "../../provider-http.js";
import { serializeLegacyProviderRequest, type PreparedProviderRequest } from "../../provider-request.js";
import { PreparedResponseContractError, SCHEMA_NOT_ENFORCED_CODE, classifyResponseFormatFailure, openAiContractContent } from "../../provider-response-format.js";
import { MAX_PROVIDER_JSON_RESPONSE_BYTES, ProviderResponseTooLargeError, readBoundedResponseText } from "../../provider-response.js";
import type { ProviderTransport } from "../../provider-transport.js";
import { limitReason, observedProviderUsage, reportedProviderCost, resultUsage } from "../../provider-usage.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { ManifestBlockError, manifestHeaders, manifestStreamPrefix, rejectManifestBlock } from "./manifest.js";
import { openAiChatWire } from "./openai-chat-wire.js";
import { jsonObjectPreference, rejectsJsonObject } from "./json-object-support.js";
import { checkedStoryRequest, reportResponseHeaders, sendPreparedProviderRequest, suppliedPreparedRequest } from "./prepared.js";
import {
  incompleteStreamError,
  OutputCallbackError,
  isStreamFailure,
  observedOpenAiStreamModel,
  streamFailureError,
  readSseStream,
  responseContractEvidence,
  responseContractStreamEvidence,
  responseRefusal,
  safeObservedIdentity,
  safeResponseIdentity
} from "./stream.js";

/** A body checksum alone cannot bind a supplied Chat request to the schema its decoder expects. */
function assertStrictChatBinding(profile: TextProviderProfile, request: ProviderRequest): void {
  const contract = request.responseContract;
  const manifest = profile.providerType === "manifest";
  if (manifest && contract && (contract.version !== 2 || contract.admission.basis !== "model_verified")) {
    throw new Error("Manifest requires a verified named response contract.");
  }
  if (contract?.version !== 2 || (!manifest && !isOpenAiWireSchemaVersion(contract.schemaVersion))) return;
  if ((!manifest && profile.providerType !== "openai_compatible") || contract.authority.kind !== "model_verified"
    || contract.authority.providerType !== profile.providerType || contract.authority.model !== profile.model
    || contract.authority.endpointIdentity !== providerEndpointIdentity(profile.baseUrl)) {
    throw new Error("The strict Chat request does not match the verified endpoint and model.");
  }
  // Direct calls already checked the contract during serialization. For a
  // frozen call, check the supplied bytes without rebuilding the request.
  if (!request.preparedRequest) return;
  preparedResponseContractV2Schema.parse(contract);
  const payload = JSON.parse(request.preparedRequest.body);
  const format = payload.response_format;
  const schema = format?.json_schema;
  if (payload.model !== profile.model || (payload.stream ?? false) !== contract.streaming
    || Boolean(request.onChunk) !== contract.streaming || format?.type !== "json_schema"
    || schema?.strict !== true || schema.name !== contract.schemaName || !schema.schema
    || stableJsonHash(schema.schema) !== contract.schemaHash) {
    throw new Error("The prepared Chat request does not match the verified schema or delivery mode.");
  }
}

/**
 * oMLX answers HTTP 200 when it cannot enforce a schema, and says so in a header before the first token. The header
 * names its sender, so the check needs no saved server and holds for every compatible profile.
 */
function reportsUnenforcedSchema(headers: Headers): boolean {
  return /(?:^|,)\s*199 omlx "response_format [^"]*\bnot enforced\b/i.test(headers.get("warning") ?? "");
}

/** Bounded, positive schema rejection only. A generic bad request is ambiguous. */
function schemaRejected(status: number, body: Record<string, any>): boolean {
  if (status !== 400 && status !== 422) return false;
  const error = body?.error ?? body;
  if (error?.code === "invalid_json_schema" || error?.type === "invalid_json_schema") return true;
  if (error?.code || (error?.type && error.type !== "invalid_request_error")) return false;
  const message = typeof error === "string" ? error : error?.message;
  return typeof message === "string" && message.length <= 1024
    && /(?:unimplemented keys|unsupported (?:schema )?keyword).*\b(?:uniqueItems|pattern|oneOf|additionalProperties)\b|invalid schema for response_format/i.test(message);
}

/** OpenAI Chat Completions (`/v1/chat/completions`), as spoken by OpenRouter, Manifest and compatible servers. */

export async function callOpenAiCompatible(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const preference = jsonObjectPreference(profile, request, transport);
  const withoutFormat = () => request.canonicalBudgeting
    ? checkedStoryRequest(profile, request, false)
    : serializeLegacyProviderRequest(profile, request, { responseFormat: false });
  let prepared = suppliedPreparedRequest(request) ?? (preference?.omit ? withoutFormat()
    : request.responseContract || request.canonicalBudgeting ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  assertStrictChatBinding(profile, request);
  if (profile.providerType === "lmstudio" && !prepared.lmStudioChatCompletions) {
    throw new Error("The prepared request does not select LM Studio Chat Completions.");
  }
  const url = openAiChatWire.endpoint(profile);
  // The LM Studio form of a schema leaves limits out. Any profile can be sent that form: an OpenAI-compatible
  // profile falls back to it for a server that runs the same engine.
  const completedContent = (content: string, finishReason: string, usage: unknown) => {
    if (limitReason([finishReason])) return content;
    const contract = request.responseContract;
    if (contract && (profile.providerType === "openai_compatible" || profile.providerType === "manifest" || profile.providerType === "lmstudio") && !content.trim()) {
      throw Object.assign(new Error("No visible assistant answer. Check the model and chat template, then verify again."), {
        code: "empty_output", observedUsage: observedProviderUsage(usage), observedReportedCost: reportedProviderCost(usage)
      });
    }
    if (profile.providerType === "openai_compatible" || profile.providerType === "manifest") {
      try { content = openAiContractContent(contract, content); }
      catch (error) {
        throw Object.assign(error as Error, { observedUsage: observedProviderUsage(usage), observedReportedCost: reportedProviderCost(usage) });
      }
    }
    if (contract?.version !== 2 || !isLmStudioSchemaFormVersion(contract.schemaVersion)) return content;
    let value: unknown;
    try { value = JSON.parse(content); } catch { return content; }
    if (!validLmStudioOutputLimits(contract.operation, contract.schemaVersion, value)) {
      throw new Error("A completed LM Studio response breaks a limit that its schema form leaves out.");
    }
    return content;
  };
  let response: Response | undefined;
  let routing: ProviderResult["manifestRouting"];
  function served(model: string | null, provider: string | null) {
    if (!routing) return {};
    const returnedModel = routing.model ?? model;
    const returnedProviderRoute = routing.provider ?? provider;
    return {
      manifestRouting: routing, returnedModel, returnedProviderRoute, modelInstanceId: returnedModel ?? "",
      rawMetadata: { model: returnedModel ?? "", provider: returnedProviderRoute ?? "" }
    };
  }
  function chatUsage(usage: unknown) {
    const observedUsage = observedProviderUsage(usage);
    if (profile.providerType !== "manifest" || !observedUsage) return resultUsage({ observedUsage });
    const source = usage as { total_tokens?: unknown; prompt_tokens_details?: { cached_tokens?: unknown; cache_write_tokens?: unknown } };
    const details = source.prompt_tokens_details;
    const invalid = (source.total_tokens !== undefined && (observedUsage.totalTokens === undefined
      || (observedUsage.inputTokens !== undefined && observedUsage.outputTokens !== undefined
        && observedUsage.totalTokens !== observedUsage.inputTokens + observedUsage.outputTokens)))
      || (details?.cached_tokens !== undefined && observedUsage.cachedInputTokens === undefined)
      || (details?.cache_write_tokens !== undefined && observedUsage.cacheWriteInputTokens === undefined);
    return resultUsage({ observedUsage, ...(invalid ? { invalidPricingCounts: true } : {}) });
  }
  let rejectedUsage: unknown;
  let evidence = responseContractEvidence();
  let emittedOutput = false;
  let providerFailure: ProviderFailureEvidenceV1 | undefined;
  let openRouterErrorType: OpenRouterErrorType | null | undefined;
  const capture = (source: ProviderFailureEvidenceV1["source"], body: unknown, bodyStatus: "parsed" | "absent" | "malformed" | "oversized") => captureProviderFailure({
    source, body, bodyStatus, observedAt: new Date(), httpStatus: response?.status ?? null, headers: response?.headers ?? null,
    knownProviderNames: request.knownProviderNames ?? [], successfulResponseStarted: response?.ok ?? false, emittedOutput,
    isOpenRouter: new URL(url).hostname === "openrouter.ai"
  });
  /**
   * A refusal (`refusal` on the message or a stream delta) or an answer withheld by a content filter (finish reason
   * `content_filter`) fails every request, as the Responses adapter does: the content is not the answer, so it is not
   * read as malformed output and repaired.
   */
  const refusalError = (usage: unknown) => Object.assign(
    new Error(request.responseContract ? "Provider refused the prepared response contract." : "The provider refused the request."),
    { ...evidence, code: "provider_refusal", routeFailureReason: "refusal", diagnosticCode: "provider_refusal",
      ...(request.responseContract ? { responseFormatDiagnosticCode: "provider_refusal" } : {}),
      observedUsage: observedProviderUsage(usage), observedReportedCost: reportedProviderCost(usage) });
  const send = async (preparedRequest: PreparedProviderRequest) => {
    const response = await sendPreparedProviderRequest(profile, preparedRequest, transport, request.abortSignal, request.sessionKey, Boolean(request.onChunk));
    if (profile.providerType === "manifest") {
      routing = manifestHeaders(response.headers, profile.apiKey);
      if (response.ok) {
        const contract = request.responseContract;
        const verification = contract?.version === 2 && contract.admission.basis === "model_verified"
          ? contract.admission.verification : undefined;
        const mismatch = contract?.version === 2 && (!directManifestRoute(routing)
          || verification?.manifestUpstreamHash !== manifestUpstreamHash(routing.provider, routing.model));
        // A gateway rejection may have no routing headers. Check only for bounded errors before rejecting the identity.
        await rejectManifestBlock(response, mismatch ? Object.assign(new Error("Manifest returned an unverified upstream for this schema."), {
          code: "provider_schema_unsupported", routeFailureReason: "invalid_identity", retryable: false, manifestRouting: routing
        }) : undefined);
      }
    }
    await reportResponseHeaders(request, response);
    evidence = responseContractEvidence(response);
    return response;
  };
  try {
  response = await send(prepared);
  for (let retry = false; !response.ok; retry = true) {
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
    let bodyStatus: "parsed" | "absent" | "malformed" = text ? "parsed" : "absent";
    const parsed = text ? (() => { try { return JSON.parse(text) ?? {}; } catch { bodyStatus = "malformed"; return {}; } })() : {};
    rejectedUsage = parsed.usage;
    if (profile.providerType === "manifest") {
      const failure = manifestError(response, parsed, "http_error", false);
      if (failure) throw failure;
    }
    const rejection = permanentProviderError(parsed, response.status);
    if (rejection) throw Object.assign(rejection, {
      ...responseContractEvidence(response, parsed), diagnosticCode: rejection.code === "provider_refusal" ? "provider_refusal" : null,
      providerFailure: capture("http_error", parsed, bodyStatus),
      providerRequestId: safeResponseIdentity(response.headers.get("x-request-id"))
    });
    if (!retry && preference && rejectsJsonObject(response.status, bodyStatus === "malformed" ? text : parsed)
      && JSON.parse(prepared.body).response_format?.type === "json_object") {
      rejectedUsage = undefined;
      preference.remember();
      prepared = withoutFormat();
      response = await send(prepared);
    } else {
      providerFailure = capture("http_error", bodyStatus === "malformed" ? text : parsed, bodyStatus);
      evidence = { ...responseContractEvidence(response, parsed), diagnosticCode: classifyResponseFormatFailure(response.status, parsed) };
      if (request.responseContract) {
        const error = providerHttpError(response, rejectionSummary(providerFailure));
        Object.assign(error, { providerFailure, schemaRejected: schemaRejected(response.status, parsed), responseFormatDiagnosticCode: evidence.diagnosticCode, ...evidence });
        throw error;
      }
      const failure = providerHttpError(response, rejectionSummary(providerFailure));
      Object.assign(failure, { providerFailure });
      throw failure;
    }
  }
  const contract = request.responseContract;
  const schemaNotEnforced = contract?.mode === "json_schema" && profile.providerType === "openai_compatible"
    && reportsUnenforcedSchema(response.headers);
  if (schemaNotEnforced) {
    // Only a required schema stops the request. Otherwise the answer counts when it passes the checks of Nexus itself.
    const stops = effectiveSchemaPolicy(profile.configuration ?? {}) === "required";
    logger.warn({ event: "provider_schema_not_enforced", model: profile.model, operation: contract.operation,
      schemaVersion: contract.schemaVersion, streaming: contract.streaming, outcome: stops ? "stopped" : "kept" });
    if (stops) {
      responseIdleLimit(response)?.stop();
      await response.body?.cancel().catch(() => undefined);
      throw Object.assign(new Error("The server answered without enforcing the required response schema."), {
        code: SCHEMA_NOT_ENFORCED_CODE, responseFormatDiagnosticCode: "provider_schema_unsupported", retryable: false
      });
    }
  }
  if (response.ok && request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    const observeStructuredError = request.responseContract && new URL(url).origin === "https://openrouter.ai"
      ? (frame: unknown) => {
        // Once the first error frame is seen, keep its result even if the stream later disconnects.
        if (openRouterErrorType === undefined) openRouterErrorType = captureOpenRouterErrorType(frame);
      }
      : undefined;
    let refused = false;
    let rejectedFrame: Record<string, any> | undefined;
    const prefix = profile.providerType === "manifest" ? manifestStreamPrefix(response) : undefined;
    const stopped = () => refused || Boolean(rejectedFrame || prefix?.failure);
    const streamed = await readSseStream(response, async (delta, accumulated) => {
      if (delta) emittedOutput = true;
      await request.onChunk!(delta, accumulated);
    }, (document, state, name) => {
      const event = openAiChatWire.interpretStream(document, state, name);
      if (event?.record && !stopped()) {
        if (isStreamFailure(event.record)) {
          if (profile.providerType === "manifest" || permanentProviderRejection(event.record)) rejectedFrame = event.record;
        } else if (responseRefusal(event.record)) refused = true;
      }
      if (event && prefix && !stopped() && !emittedOutput) return prefix.read(event);
      return event && stopped() ? { ...event, delta: "" } : event;
    }, profile, "story generation", url, Boolean(request.responseContract), observeStructuredError,
    () => stopped() && !request.abortSignal?.aborted);
    const { finalData, allData } = streamed;
    let content = streamed.content;
    evidence = responseContractStreamEvidence(response, allData, finalData, content);
    const checkModels = profile.providerType === "openai_compatible" || profile.providerType === "lmstudio";
    if (checkModels) {
      evidence.returnedModel = observedOpenAiStreamModel(profile, allData.map(item => item.model));
    }
    // A gateway charge and the final token counts can arrive in different frames.
    const streamUsage = allData.findLast(item => profile.providerType === "manifest"
      ? observedProviderUsage(item.usage) : item.usage)?.usage ?? finalData.usage;
    const streamCost = profile.providerType === "manifest"
      ? reportedProviderCost(allData.findLast(item => reportedProviderCost(item.usage))?.usage)
      : reportedProviderCost(streamUsage);
    // A response can fail after it began: the error arrives inside the stream, under HTTP 200.
    if (prefix?.failure) throw Object.assign(prefix.failure, { observedUsage: observedProviderUsage(streamUsage), observedReportedCost: streamCost });
    if (refused) throw Object.assign(refusalError(streamUsage), { observedReportedCost: streamCost });
    const sseError = rejectedFrame ?? allData.find(isStreamFailure);
    if (sseError) {
      providerFailure = capture("sse_error", sseError, "parsed");
      const gateway = profile.providerType === "manifest" ? manifestError(response, sseError, "sse_error", emittedOutput) : null;
      const rejected = gateway ?? permanentProviderError(sseError);
      if (rejected) throw Object.assign(rejected, { ...evidence, providerFailure: rejected.providerFailure ?? providerFailure,
        diagnosticCode: rejected.code === "provider_refusal" ? "provider_refusal" : null,
        observedUsage: observedProviderUsage(streamUsage), observedReportedCost: streamCost });
      const error = request.responseContract
        ? new Error("Provider returned an SSE error event for the prepared response contract.")
        : streamFailureError(sseError, providerFailure);
      Object.assign(error, {
        ...evidence, providerFailure,
        ...(request.responseContract ? { responseFormatDiagnosticCode: classifyResponseFormatFailure(200, sseError) } : {}),
        observedUsage: observedProviderUsage(streamUsage), observedReportedCost: streamCost
      });
      throw error;
    }

    if (!streamed.terminalSignal) {
      const error = request.responseContract
        ? new Error("Provider stream ended before the prepared response contract completed.")
        : incompleteStreamError();
      Object.assign(error, { ...evidence, observedUsage: observedProviderUsage(streamUsage), observedReportedCost: streamCost });
      throw error;
    }
    const finishReason = String(allData.map((item) => item.choices?.[0]?.finish_reason).find(Boolean) || finalData.finish_reason || "");
    content = completedContent(content, finishReason, streamUsage);
    const responseId = String(allData.map((item) => item.id).find(Boolean) || finalData.id || "");
    if (profile.providerType === "openrouter") {
      // A role frame can echo the requested target before a different upstream supplies the answer.
      const modelChange = allData.find(item => item.model != null && item.model !== evidence.returnedModel);
      const routeChange = allData.find(item => item.provider != null
        && safeObservedIdentity(item.provider)?.toLowerCase() !== evidence.returnedProviderRoute?.toLowerCase());
      if (modelChange || routeChange) {
        throw Object.assign(new Error("OpenRouter changed the model or provider during the stream."), {
          ...evidence, routeFailureReason: "invalid_identity", retryable: false,
          returnedModel: safeObservedIdentity(modelChange?.model) ?? evidence.returnedModel,
          returnedProviderRoute: safeObservedIdentity(routeChange?.provider) ?? evidence.returnedProviderRoute,
          observedUsage: observedProviderUsage(streamUsage), observedReportedCost: streamCost
        });
      }
    }
    const modelInstanceId = checkModels ? evidence.returnedModel ?? ""
      : String(allData.map((item) => item.model).find(Boolean) || finalData.model || profile.model);
    return {
      content: content.trim(),
      responseId,
      finishReason,
      outputLimited: limitReason([finishReason]),
      modelInstanceId,
      returnedModel: checkModels ? evidence.returnedModel
        : safeObservedIdentity(allData.map((item) => item.model).find(Boolean)) ?? safeObservedIdentity(finalData.model),
      returnedProviderRoute: safeObservedIdentity(allData.map((item) => item.provider).find(Boolean)) ?? safeObservedIdentity(finalData.provider),
      ...chatUsage(streamUsage),
      ...(schemaNotEnforced ? { schemaNotEnforced } : {}),
      reportedCost: streamCost,
      rawMetadata: { model: modelInstanceId, provider: finalData.provider || "" },
      ...served(evidence.returnedModel, evidence.returnedProviderRoute),
      preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
    };
  }
  const data = await checkedJson(response, profile, "story generation", url, MAX_PROVIDER_JSON_RESPONSE_BYTES, Boolean(request.responseContract));
  evidence = responseContractEvidence(response, data);
  if (responseRefusal(data)) throw refusalError(data.usage);
  const choice = data.choices?.[0] || {};
  const contentValue = choice.message?.content;
  const content = typeof contentValue === "string" ? contentValue : Array.isArray(contentValue)
    ? contentValue.map((part: any) => {
      if (profile.providerType === "manifest" && (part?.type !== "text" || typeof part.text !== "string")) return "";
      return part?.text || "";
    }).join("") : "";
  if (profile.providerType === "manifest") {
    const failure = manifestError(response, data.error ? data : content, "http_error", false);
    if (failure) throw Object.assign(failure, { observedUsage: observedProviderUsage(data.usage), observedReportedCost: reportedProviderCost(data.usage) });
  }
  const finishReason = String(choice.finish_reason || "");
  return {
    content: completedContent(content, finishReason, data.usage).trim(),
    responseId: String(data.id || ""),
    finishReason,
    outputLimited: limitReason([finishReason]),
    modelInstanceId: profile.providerType === "openai_compatible" ? safeObservedIdentity(data.model) ?? "" : String(data.model || profile.model),
    returnedModel: safeObservedIdentity(data.model),
    returnedProviderRoute: safeObservedIdentity(data.provider),
    ...chatUsage(data.usage),
    ...(schemaNotEnforced ? { schemaNotEnforced } : {}),
    reportedCost: reportedProviderCost(data.usage),
    rawMetadata: { model: data.model || "", provider: data.provider || "" },
    ...served(evidence.returnedModel, evidence.returnedProviderRoute),
    preparedRequest: { body: prepared.body, payloadHash: prepared.payloadHash }
  };
  } catch (error) {
    const source = error as Record<string, any>;
    if (routing) Object.assign(source, served(source.returnedModel ?? evidence.returnedModel, source.returnedProviderRoute ?? evidence.returnedProviderRoute));
    if (rejectedUsage) {
      source.observedUsage = observedProviderUsage(rejectedUsage);
      source.observedReportedCost = reportedProviderCost(rejectedUsage);
    }
    if (response) source.providerRequestId = safeResponseIdentity(response.headers.get("x-request-id"));
    providerFailure = source.providerFailure ?? providerFailure ?? (source.responseFormatDiagnosticCode || source.diagnosticCode
      || error instanceof ManifestBlockError || source.code === "empty_output" || error instanceof OutputCallbackError ? undefined : capture("transport_error", null, "absent"));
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
