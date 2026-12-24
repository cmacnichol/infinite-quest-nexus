import {
  serializeLegacyProviderRequest,
  type PreparedProviderRequest,
  type ProviderRequest,
  type ProviderResult,
  type LegacyProviderRequestProfile
} from "../../../packages/story-engine/src/index.js";
import type { AuthoringBudget } from "../../../packages/domain/src/source-authoring-budget.js";
import type { RuntimeTextExecution } from "./provider-credential-transport-adapter.js";
import type { RuntimeProviderExecutionPort } from "./provider-credential-transport-adapter.js";

import { logger } from "../../../packages/logger/src/index.js";
import { providerTransportErrorDetails, ProviderHttpError } from "../../../packages/story-engine/src/providers.js";
import type { AuthoringDiagnosticContext } from "./authoring-response-adapter.js";
import { ContextBudgetError, estimatedInputSafetyAllowanceTokens, estimateStoryTokens } from "../../../packages/story-engine/src/index.js";

const SOURCE_CONTEXT_FRACTION = 0.8;

export class RuntimeSourceAuthoringBudgetError extends Error {
  readonly code = "authoring_context_exceeded" as const;

  constructor(message: string) {
    super(message);
    this.name = "RuntimeSourceAuthoringBudgetError";
  }
}

function positiveLimit(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new RuntimeSourceAuthoringBudgetError(`A positive ${name} is required for source authoring.`);
  }
  return value;
}

/**
 * Inventory discovery is optional and never performed here. When a caller has
 * a verified selected-model limit, it can only narrow the saved profile cap.
 */
export function resolveAuthoringContextWindowTokens(
  configuredContextWindowTokens: number,
  verifiedModelContextWindowTokens?: number
): number {
  const configured = positiveLimit(configuredContextWindowTokens, "configured context limit");
  if (verifiedModelContextWindowTokens === undefined) return configured;
  return Math.min(configured, positiveLimit(verifiedModelContextWindowTokens, "verified model context limit"));
}

export type SourceAuthoringModelInventory = Readonly<{
  listModels(input: Readonly<{
    ownerUserId: string;
    providerProfileId: string;
    providerRole: "text";
  }>): Promise<Readonly<{
    models: readonly Readonly<{
      id: string;
      contextWindowTokens?: number;
    }>[];
  }>>;
}>;

/**
 * Source-only admission seam. It does not alter ordinary text execution or
 * cache inventory. A missing/failed inventory leaves a valid configured cap.
 */
export async function resolveSourceAuthoringTextExecution(input: Readonly<{
  execution: RuntimeProviderExecutionPort;
  inventory: SourceAuthoringModelInventory;
  scope: Readonly<{ ownerUserId: string }>;
  providerProfileId: string;
  model: string;
}>): Promise<Readonly<{
  execution: RuntimeTextExecution;
  verifiedModelContextWindowTokens?: number;
}>> {
  let verifiedModelContextWindowTokens: number | undefined;
  try {
    const inventory = await input.inventory.listModels({
      ownerUserId: input.scope.ownerUserId,
      providerProfileId: input.providerProfileId,
      providerRole: "text"
    });
    const selected = inventory.models.find((candidate) => candidate.id === input.model);
    if (selected?.contextWindowTokens !== undefined) {
      verifiedModelContextWindowTokens = positiveLimit(selected.contextWindowTokens, "verified model context limit");
    }
  } catch {
    // Inventory is advisory for this source-only opt-in. The configured cap is
    // still a valid bounded fallback and no ordinary provider caller is changed.
  }
  const execution = verifiedModelContextWindowTokens === undefined
    ? await input.execution.text(input.scope, input.providerProfileId, "text", input.model)
    : await input.execution.text(input.scope, input.providerProfileId, "text", input.model, verifiedModelContextWindowTokens);
  return Object.freeze({
    execution,
    ...(verifiedModelContextWindowTokens === undefined ? {} : { verifiedModelContextWindowTokens })
  });
}

function legacyProfile(execution: RuntimeTextExecution): LegacyProviderRequestProfile {
  return {
    providerType: execution.providerType,
    model: execution.model,
    maxOutputTokens: execution.maxOutputTokens,
    temperature: execution.temperature
  };
}

export type PreparedSourceAuthoringRequest = Readonly<{
  request: ProviderRequest;
  preparedRequest: PreparedProviderRequest;
  body: string;
  payloadHash: string;
  byteLength: number;
  droppedRejectedResponse: boolean;
}>;

export type RuntimeSourceAuthoringRequestBudget = Readonly<{
  budget: AuthoringBudget;
  inputLimit: number;
  /** Exact credential-free legacy envelope used for non-paid source planning probes. */
  render(request: ProviderRequest): string;
  prepareInitial(request: ProviderRequest): PreparedSourceAuthoringRequest;
  prepareRepair(request: ProviderRequest): PreparedSourceAuthoringRequest;
  executeInitial(request: ProviderRequest): Promise<ProviderResult>;
  executeRepair(request: ProviderRequest): Promise<ProviderResult>;
}>;

export type NativeSourceAuthoringRequestExecution = Readonly<{
  renderInitial(request: ProviderRequest): PreparedProviderRequest;
  renderRepair(request: ProviderRequest): PreparedProviderRequest;
  prepareInitial(request: ProviderRequest): PreparedProviderRequest;
  prepareRepair(request: ProviderRequest): PreparedProviderRequest;
  executeInitial(request: ProviderRequest, prepared: PreparedProviderRequest): Promise<ProviderResult>;
  executeRepair(request: ProviderRequest, prepared: PreparedProviderRequest): Promise<ProviderResult>;
}>;

function sourceInputLimit(contextWindowTokens: number, maxOutputTokens: number): number {
  const outputReserve = positiveLimit(maxOutputTokens, "output reservation");
  const limit = Math.floor(contextWindowTokens * SOURCE_CONTEXT_FRACTION) - outputReserve;
  if (limit <= 0) {
    throw new RuntimeSourceAuthoringBudgetError("The effective context limit does not leave room for source authoring output.");
  }
  return limit;
}

function toPrepared(
  request: ProviderRequest,
  prepared: PreparedProviderRequest,
  inputLimit: number,
  droppedRejectedResponse: boolean
): PreparedSourceAuthoringRequest {
  const byteLength = new TextEncoder().encode(prepared.body).length;
  if (byteLength > inputLimit) {
    throw new RuntimeSourceAuthoringBudgetError("The complete serialized source authoring request exceeds its effective input budget.");
  }
  return Object.freeze({
    request,
    preparedRequest: prepared,
    body: prepared.body,
    payloadHash: prepared.payloadHash,
    byteLength,
    droppedRejectedResponse
  });
}

/**
 * A native route measures a body against its own limit, and plain JSON against a context window that its profile asks for.
 * For a queued job that is a reason to store, as when the budget of a story import is exceeded, so all give the same error.
 * Direct requests keep the error of the route.
 */
export function queuedBudgetError(error: unknown): unknown {
  return error instanceof ContextBudgetError
    ? new RuntimeSourceAuthoringBudgetError("The complete authoring request exceeds the context budget of its route or its profile.") : error;
}

export function prepareNative(prepare: () => PreparedProviderRequest): PreparedProviderRequest {
  try {
    return prepare();
  } catch (error) {
    throw queuedBudgetError(error);
  }
}

/** Source requests always retain their complete selected text in the measured body. */
function assertMeasuredLegacySourceRequest(request: ProviderRequest): void {
  if (request.canonicalBudgeting === true) {
    throw new RuntimeSourceAuthoringBudgetError("Source authoring cannot switch to canonical transport serialization after budgeting.");
  }
  if (request.previousResponseId) {
    throw new RuntimeSourceAuthoringBudgetError("Source authoring repairs cannot use a previous response chain in place of selected source text.");
  }
}

export function createRuntimeSourceAuthoringRequestBudget(
  execution: RuntimeTextExecution,
  verifiedModelContextWindowTokens?: number,
  diagnosticContext?: AuthoringDiagnosticContext,
  nativeExecution?: NativeSourceAuthoringRequestExecution
): RuntimeSourceAuthoringRequestBudget {
  const contextWindowTokens = resolveAuthoringContextWindowTokens(execution.contextWindowTokens, verifiedModelContextWindowTokens);
  const inputLimit = sourceInputLimit(contextWindowTokens, execution.maxOutputTokens);
  const profile = legacyProfile(execution);
  const budget: AuthoringBudget = Object.freeze({
    contextWindowTokens,
    maxOutputTokens: execution.maxOutputTokens,
    countTokens: nativeExecution
      ? (body) => {
        const requestTokens = estimateStoryTokens(body);
        return requestTokens + estimatedInputSafetyAllowanceTokens(requestTokens);
      }
      : (body) => new TextEncoder().encode(body).length
  });
  const prepareInitial = (request: ProviderRequest) => {
    assertMeasuredLegacySourceRequest(request);
    const prepared = nativeExecution ? prepareNative(() => nativeExecution.prepareInitial(request)) : serializeLegacyProviderRequest(profile, request);
    const result = toPrepared(request, prepared, Number.MAX_SAFE_INTEGER, false);
    if (budget.countTokens(result.body) > inputLimit) throw new RuntimeSourceAuthoringBudgetError("The complete serialized source authoring request exceeds its effective input budget.");
    return result;
  };
  const serializeRepair = (request: ProviderRequest, dropped: boolean) => {
    if (!nativeExecution) return toPrepared(request, serializeLegacyProviderRequest(profile, request), inputLimit, dropped);
    const prepared = prepareNative(() => nativeExecution.prepareRepair(request));
    // Above its own limit, which is higher than the source limit, the route has already dropped the rejected answer.
    const droppedByRoute = request.rejectedResponse !== undefined && nativeExecution.renderRepair(request).body !== prepared.body;
    const result = toPrepared(request, prepared, Number.MAX_SAFE_INTEGER, dropped || droppedByRoute);
    if (budget.countTokens(result.body) > inputLimit) throw new RuntimeSourceAuthoringBudgetError("The complete serialized source authoring request exceeds its effective input budget.");
    return result;
  };
  const prepareRepair = (request: ProviderRequest) => {
    assertMeasuredLegacySourceRequest(request);
    try {
      return serializeRepair(request, false);
    } catch (error) {
      if (!(error instanceof RuntimeSourceAuthoringBudgetError) || !request.rejectedResponse) throw error;
      const { rejectedResponse: _rejectedResponse, ...withoutDiagnostic } = request;
      return serializeRepair(withoutDiagnostic, true);
    }
  };
  let requestAttempt = 0;
  const execute = async (prepared: PreparedSourceAuthoringRequest, repair: boolean): Promise<ProviderResult> => {
    if (!diagnosticContext) {
      return nativeExecution
        ? (repair
          ? nativeExecution.executeRepair(prepared.request, prepared.preparedRequest)
          : nativeExecution.executeInitial(prepared.request, prepared.preparedRequest))
        : execution.execute(prepared.request);
    }
    const startedAt = Date.now();
    const context = { ...diagnosticContext, providerProfileId: execution.id, model: execution.model, providerType: execution.providerType, requestAttempt: ++requestAttempt, repair };
    let headersReceived = false;
    let providerResponseId: string | undefined;
    logger.info({ event: "authoring_provider_started", ...context, streaming: Boolean(prepared.request.onChunk), requestBytes: prepared.byteLength, maxOutputTokens: execution.maxOutputTokens, contextWindowTokens, requestTimeoutMs: execution.requestTimeoutMs, droppedRejectedResponse: prepared.droppedRejectedResponse });
    try {
      const requestWithHeaders = { ...prepared.request, onResponseHeaders: (headers: Parameters<NonNullable<ProviderRequest["onResponseHeaders"]>>[0]) => {
        headersReceived = true;
        providerResponseId = headers.providerResponseId;
        logger.info({ event: "authoring_provider_headers", ...context, ...headers, durationMs: Date.now() - startedAt });
        prepared.request.onResponseHeaders?.(headers);
      } };
      const result = nativeExecution
        ? await (repair ? nativeExecution.executeRepair(requestWithHeaders, prepared.preparedRequest) : nativeExecution.executeInitial(requestWithHeaders, prepared.preparedRequest))
        : await execution.execute(requestWithHeaders);
      providerResponseId ??= /^[a-zA-Z0-9_-]{1,200}$/.test(result.responseId) ? result.responseId : undefined;
      logger.info({ event: "authoring_provider_completed", ...context, providerResponseId, durationMs: Date.now() - startedAt, finishReason: /^(stop|length|tool_calls|content_filter|max_tokens|end_turn)$/.test(result.finishReason) ? result.finishReason : "other", outputLimited: result.outputLimited, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens, totalTokens: result.usage.totalTokens, outputCharacters: result.content.length });
      return result;
    } catch (error) {
      const transport = providerTransportErrorDetails(error);
      logger.warn({ event: "authoring_provider_failed", ...context, providerResponseId, durationMs: Date.now() - startedAt, headersReceived, ...(transport ? { diagnosticCode: transport.timedOut ? "provider_request_timeout" : "provider_transport_error", transportCode: transport.transportCode, timeoutMs: transport.timeoutMs } : { diagnosticCode: error instanceof ProviderHttpError ? "provider_http_error" : "provider_error" }), ...(error instanceof ProviderHttpError ? { statusCode: error.statusCode } : {}) });
      throw error;
    }
  };
  return Object.freeze({
    budget,
    inputLimit,
    render: (request) => {
      assertMeasuredLegacySourceRequest(request);
      return (nativeExecution
        ? (request.recoveryInput === undefined ? nativeExecution.renderInitial(request) : nativeExecution.renderRepair(request))
        : serializeLegacyProviderRequest(profile, request)).body;
    },
    prepareInitial,
    prepareRepair,
    executeInitial: async (request) => {
      const prepared = prepareInitial(request);
      return execute(prepared, false);
    },
    executeRepair: async (request) => {
      const prepared = prepareRepair(request);
      return execute(prepared, true);
    }
  });
}
