import { captureOpenRouterErrorType, captureProviderFailure } from "./provider-failure-diagnostics.js";
import type { OpenRouterErrorType, ProviderFailureEvidenceV1 } from "../../contracts/src/provider-failure.js";
import { createHash } from "node:crypto";
import type { ProviderType } from "../../contracts/src/generation.js";
import type { PreparedResponseContract, PreparedResponseContractV2 } from "../../contracts/src/text-response-format.js";
import { originalProviderSchemaVersion, validLmStudioOutputStrings } from "../../contracts/src/provider-output-schema.js";
import { PreparedResponseContractError, classifyResponseFormatFailure } from "./provider-response-format.js";
import { logger } from "../../logger/src/index.js";
import { ProviderDestinationNotAllowedError } from "../../security/src/provider-network-policy.js";
import { effectiveRequestOutputTokens, estimatedInputSafetyAllowanceTokens, serializeCheckedProviderRequest, serializeLegacyProviderRequest, serializeProviderRequest, validateCompleteRejectedDraft } from "./provider-request.js";
import { resolveEffectiveContextWindowTokens } from "./context-budget.js";
import { estimateStoryTokens } from "./token-estimate.js";
import type { CanonicalProviderRequest, PreparedProviderRequest, ProviderOutputBudget } from "./provider-request.js";
import {
  MAX_IMAGE_PROVIDER_RESPONSE_BYTES,
  MAX_PROVIDER_JSON_RESPONSE_BYTES,
  MAX_PROVIDER_SSE_RESPONSE_BYTES,
  ProviderResponseTooLargeError,
  readBoundedResponseText
} from "./provider-response.js";
import {
  configureDefaultProviderTransport,
  createProviderTransport,
  defaultProviderTransport,
  type ProviderTransport
} from "./provider-transport.js";
import {
  cancelSogniGeneration,
  pollSogniGeneration,
  submitSogniGeneration,
  type NormalizedProviderError as SogniNormalizedProviderError
} from "./providers/illustration/sogni/index.js";
import {
  cancelSogniSdkGeneration,
  pollSogniSdkGeneration,
  submitSogniSdkGeneration
} from "./providers/illustration/sogni-sdk/index.js";

export {
  configureDefaultProviderTransport,
  createProviderTransport,
  defaultProviderTransport,
  type ProviderTransport
};

export type TextProviderProfile = {
  providerType: ProviderType;
  baseUrl: string;
  model: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs?: number;
  apiKey?: string;
  configuration?: Record<string, unknown>;
};

export type ProviderRequest = {
  /** Corroborated invocation inventory, never inferred from failure metadata. */
  knownProviderNames?: readonly string[];
  systemPrompt: string;
  input: string;
  previousResponseId?: string;
  recoveryInput?: string;
  rejectedResponse?: string;
  /** Metadata-only observer; does not enable streaming or change the request body. */
  onResponseHeaders?: (headers: { statusCode: number; providerResponseId?: string }) => void | Promise<void>;
  onChunk?: (delta: string, accumulated: string) => void | Promise<void>;
  canonicalBudgeting?: boolean;
  /** Snapshotted job/provider ceiling; canonical generation must not exceed it. */
  effectiveContextWindowTokens?: number;
  budgetOutput?: ProviderOutputBudget;
  /** Optional narrower ceiling for a bounded authoring response. */
  maxOutputTokens?: number;
  /** Authoring calls account for every generation request themselves. */
  responseFormatFallback?: "allow" | "forbid";
  responseContract?: PreparedResponseContract | PreparedResponseContractV2;
  /** Exact private body produced by the checked route executor. */
  preparedRequest?: PreparedProviderRequest;
  /** Caller cancellation/whole-route deadline, composed with the provider timeout. */
  abortSignal?: AbortSignal;
  /** Opaque conversation key for OpenRouter's provider routing. Header-only: it never enters the hashed body. */
  sessionKey?: string;
};

export type ProviderResult = {
  content: string;
  responseId: string;
  finishReason: string;
  outputLimited: boolean;
  modelInstanceId: string;
  /** Provider-observed identity, never substituted from the requested model. */
  returnedModel?: string | null;
  returnedProviderRoute?: string | null;
  /** `cachedInputTokens` is absent when the provider did not report it. Zero means a reported miss. */
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens?: number };
  /** False when the upstream omitted accounting; zero values then remain compatibility placeholders only. */
  usageReported?: boolean;
  /** Only fields actually reported by the provider; used by the physical-attempt ledger. */
  observedUsage?: import("./preset-route-execution.js").PhysicalAttemptUsage;
  reportedCost: ReportedProviderCost | null;
  rawMetadata: Record<string, unknown>;
  /** Private immutable wire evidence for the request that produced this result. */
  preparedRequest?: Readonly<{
    body: string;
    payloadHash: string;
  }>;
  /** Private stable cost/idempotency identity for the successful wire attempt. */
  physicalAttemptId?: string;
  /** Owner-scoped durable accounting for every physical route attempt in this logical invocation. */
  physicalAccounting?: import("./preset-route-execution.js").PhysicalAttemptAccountingSummary;
};

export type ReportedProviderCost = {
  amount: string;
  currency: string;
};

export type ModelInventoryItem = {
  id: string;
  displayName: string;
  loaded: boolean;
  instanceId: string;
  contextLength: number;
  responseFormatAdvertisement?: { supportedParameters: readonly string[] | null; discoveredAt: string };
  workerCount?: number;
  workerAvailability?: Array<{
    type: string;
    displayName: string;
    workerCount: number;
    description: string;
  }>;
  media?: "image" | "video" | "audio";
  imageOptions?: {
    sizePresets: Array<{ id: string; label: string; width: number; height: number; ratio: string }>;
    steps?: { min: number; max: number; step: number; default: number };
    guidance?: { min: number; max: number; step: number; default: number };
    samplers: string[];
    defaultSampler?: string;
    schedulers: string[];
    defaultScheduler?: string;
    outputFormats: Array<"png" | "jpeg" | "webp">;
    maximumPreviews: number;
  };
  pricing?: {
    category: "text" | "image";
    entries: Array<{ billable: string; unit: string; costUsd: number; provider?: string }>;
  };
};

export type EmbeddingResult = {
  embeddings: number[][];
  model: string;
  responseId: string;
  usage: { inputTokens: number; totalTokens: number };
  reportedCost: ReportedProviderCost | null;
};

export type ImageProviderRequest = {
  prompt: string;
  size: string;
  aspectRatio: string;
  quality: "auto" | "low" | "medium" | "high";
  outputFormat: "png" | "jpeg" | "webp";
  idempotencyKey?: string;
  imageCount?: 1 | 2;
  negativePrompt?: string;
  width?: number;
  height?: number;
  seed?: number;
  steps?: number;
  guidance?: number;
  scheduler?: string;
};

export type ImageProviderResult = {
  base64: string;
  mimeType: "image/png" | "image/jpeg" | "image/webp";
  artifacts: ImageProviderArtifact[];
  responseId: string;
  usage: Record<string, unknown>;
  reportedCost: ReportedProviderCost | null;
  rawMetadata: Record<string, unknown>;
};

export type NormalizedProviderError = SogniNormalizedProviderError;

export type ImageProviderArtifact =
  | { source: "base64"; base64: string; mimeType: ImageProviderResult["mimeType"] }
  | { source: "url"; url: string; mimeType?: ImageProviderResult["mimeType"] };

export type ImageProviderSubmissionResult =
  | {
      mode: "completed";
      artifacts: ImageProviderArtifact[];
      usage: Record<string, unknown>;
      reportedCost: ReportedProviderCost | null;
      providerMetadata: Record<string, unknown>;
    }
  | {
      mode: "pending";
      remoteJobId: string;
      progress?: number;
      queuePosition?: number;
      etaSeconds?: number;
      pollAfterMs?: number;
      providerMetadata: Record<string, unknown>;
    };

export type ImageProviderPollResult =
  | { status: "pending"; progress?: number; queuePosition?: number; etaSeconds?: number; pollAfterMs?: number; providerMetadata: Record<string, unknown> }
  | {
      status: "completed";
      artifacts: ImageProviderArtifact[];
      usage: Record<string, unknown>;
      reportedCost: ReportedProviderCost | null;
      providerMetadata: Record<string, unknown>;
    }
  | { status: "failed"; error: NormalizedProviderError; providerMetadata: Record<string, unknown> };

export type ProviderTransportDetails = {
  providerType: ProviderType;
  operation: string;
  endpoint: string;
  model: string;
  timeoutMs: number;
  durationMs: number;
  timedOut: boolean;
  transportCode: string;
  causeCategory: "timeout" | "network" | "transport";
  causeMessage: string;
};

export class ProviderTransportError extends Error {
  readonly code: "provider_request_timeout" | "provider_transport_error";
  readonly statusCode: 502 | 504;
  readonly expose = true;
  readonly transport: ProviderTransportDetails;

  constructor(message: string, details: ProviderTransportDetails) {
    super(message);
    this.name = details.timedOut ? "ProviderTimeoutError" : "ProviderTransportError";
    this.code = details.timedOut ? "provider_request_timeout" : "provider_transport_error";
    this.statusCode = details.timedOut ? 504 : 502;
    this.transport = details;
  }
}

/** A provider HTTP failure with only the status and bounded retry hint retained. */
export class ProviderHttpError extends Error {
  readonly providerFailure?: ProviderFailureEvidenceV1;
  readonly statusCode: number;
  readonly retryAfterMs: number | null;

  constructor(statusCode: number, retryAfterMs: number | null, message: string, providerFailure?: ProviderFailureEvidenceV1) {
    super(message);
    this.name = "ProviderHttpError";
    this.statusCode = statusCode;
    if (providerFailure) this.providerFailure = providerFailure;
    this.retryAfterMs = retryAfterMs;
  }
}

const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
const responseStartTimes = new WeakMap<Response, number>();

function retryAfterMilliseconds(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const milliseconds = Math.round(seconds * 1_000);
  if (Number.isSafeInteger(milliseconds) && milliseconds >= 0) return milliseconds;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const delay = Math.max(0, time - Date.now());
  return Number.isSafeInteger(delay) ? delay : null;
}

function providerHttpError(response: Response, message: string): ProviderHttpError {
  return new ProviderHttpError(response.status, retryAfterMilliseconds(response.headers.get("retry-after")), message);
}

function requestTimeoutMs(profile: TextProviderProfile): number {
  const value = Number(profile.requestTimeoutMs);
  return Number.isInteger(value) && value >= 1_000 ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}

function safeEndpoint(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-provider-url";
  }
}

function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current = error;
  for (let index = 0; index < 6 && typeof current === "object" && current !== null; index += 1) {
    chain.push(current as Record<string, unknown>);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

const recognizedTransportCodes = new Set([
  "ABORT_ERR",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET"
]);

function controlledTransportCode(codes: string[], timedOut: boolean): string {
  const recognized = codes
    .map((code) => code.toUpperCase())
    .find((code) => recognizedTransportCodes.has(code));
  return recognized || (timedOut ? "REQUEST_TIMEOUT" : "TRANSPORT_FAILURE");
}

function safeTransportDiagnostic(details: ProviderTransportDetails) {
  return {
    diagnosticCode: details.timedOut ? "provider_request_timeout" : "provider_transport_error",
    providerCategory: details.causeCategory,
    durationMs: details.durationMs
  } as const;
}

function transportFailure(
  profile: TextProviderProfile,
  operation: string,
  url: string,
  cause: unknown,
  startedAt: number
): Error {
  if (cause instanceof ProviderTransportError
    || cause instanceof ProviderDestinationNotAllowedError
    || cause instanceof ProviderResponseTooLargeError) return cause;
  const chain = errorChain(cause);
  const messages = chain.map((item) => String(item.message || ""));
  const names = chain.map((item) => String(item.name || ""));
  const codes = chain.map((item) => String(item.code || "")).filter(Boolean);
  const timedOut = codes.some((code) => /TIMEOUT/i.test(code))
    || names.some((name) => /^(?:TimeoutError|AbortError)$/i.test(name))
    || messages.some((message) => /timed?\s*out|headers timeout|body timeout/i.test(message));
  const timeoutMs = requestTimeoutMs(profile);
  const providerName = profile.providerType === "lmstudio" ? "LM Studio"
    : profile.providerType === "openrouter" ? "OpenRouter"
      : profile.providerType === "openai_compatible" ? "OpenAI-compatible provider"
        : profile.providerType === "sogni" ? "Sogni" : "Manifest provider";
  const transportCode = controlledTransportCode(codes, timedOut);
  const causeCategory = timedOut
    ? "timeout"
    : transportCode === "TRANSPORT_FAILURE" ? "transport" : "network";
  const causeMessage = timedOut
    ? "The provider request timed out."
    : causeCategory === "network"
      ? "The provider connection failed."
      : "The provider transport failed.";
  const durationMs = Math.max(0, Date.now() - startedAt);
  const details: ProviderTransportDetails = {
    providerType: profile.providerType,
    operation,
    endpoint: safeEndpoint(url),
    model: profile.model,
    timeoutMs,
    durationMs,
    timedOut,
    transportCode,
    causeCategory,
    causeMessage
  };
  const message = timedOut
    ? `${providerName} ${operation} timed out after ${Math.round(timeoutMs / 60_000 * 10) / 10} minutes before a complete response was received. Nexus closed the provider request; increase Request timeout in the provider's Advanced settings or reduce the request workload.`
    : `${providerName} ${operation} could not complete because the provider connection failed (${transportCode}). Check the endpoint and Docker host logs for transport diagnostics.`;
  const error = new ProviderTransportError(message, details);
  logger.error({ event: "provider_transport_error", ...safeTransportDiagnostic(details) });
  return error;
}

export function providerTransportErrorDetails(error: unknown): ProviderTransportDetails | null {
  const transportError = errorChain(error).find((item) => item instanceof ProviderTransportError);
  return transportError instanceof ProviderTransportError ? transportError.transport : null;
}

export function logProviderTransportError(error: unknown, context: Record<string, unknown>): void {
  const transport = providerTransportErrorDetails(error);
  if (!transport) return;
  logger.error({
    event: "provider_transport_error_correlated",
    ...context,
    ...safeTransportDiagnostic(transport)
  });
}

function safeProviderStatusCode(error: unknown): number | null {
  for (const item of errorChain(error)) {
    const statusCode = Number(item.statusCode);
    if (Number.isSafeInteger(statusCode) && statusCode >= 100 && statusCode <= 599) {
      return statusCode;
    }
  }
  return null;
}

type ProviderExecutionDiagnostic = Readonly<{
  diagnosticCode:
    | "provider_http_error"
    | "provider_response_invalid"
    | "provider_response_too_large"
    | "provider_destination_not_allowed"
    | "provider_execution_failed";
  failureReason: string;
}>;

const PROVIDER_RESPONSE_FAILURE_REASONS: readonly Readonly<{
  pattern: RegExp;
  failureReason: string;
}>[] = [
  { pattern: /^Embedding provider returned \d+ vectors for \d+ inputs\.$/, failureReason: "embedding_vector_count_mismatch" },
  { pattern: /^Embedding result \d+ did not contain a vector\.$/, failureReason: "embedding_vector_missing" },
  { pattern: /^Embedding result \d+ contained a non-finite value\.$/, failureReason: "embedding_vector_non_finite" },
  { pattern: /^Embedding result \d+ exceeded the supported dimensionality\.$/, failureReason: "embedding_vector_too_large" },
  { pattern: /^Embedding provider returned vectors with inconsistent dimensions\.$/, failureReason: "embedding_vector_dimensions_inconsistent" },
  { pattern: /^Embedding response did not include every requested document\.$/, failureReason: "embedding_batch_incomplete" },
  { pattern: /^Embedding provider returned an incomplete Chronicle batch\.$/, failureReason: "embedding_chronicle_batch_incomplete" },
  { pattern: /^Embedding response dimensions are inconsistent\.$/, failureReason: "embedding_batch_dimensions_inconsistent" },
  { pattern: /^Embedding response dimensions do not match the configured capability\.$/, failureReason: "embedding_capability_dimension_mismatch" }
];

const CHRONICLE_EXECUTION_FAILURE_REASONS = new Map<string, string>([
  ["Embedding provider context window cannot provide a positive input capacity.", "embedding_input_capacity_invalid"],
  ["Chronicle chunk parent total changed during resumed work.", "chunk_parent_total_changed_on_resume"],
  ["Chronicle chunk indexing is no longer enabled for this campaign.", "chunk_indexing_disabled"],
  ["Chronicle chunk embedding provider capability is unavailable.", "embedding_capability_unavailable"],
  ["Chronicle chunk work version changed before execution.", "chunk_work_version_changed"],
  ["Chronicle chunk job lease was lost during parent commit.", "chunk_parent_commit_lease_lost"],
  ["Chronicle chunk parent total changed during work.", "chunk_parent_total_changed"],
  ["Chronicle chunk job lease was lost before completion could be recorded.", "chunk_job_completion_lease_lost"],
  ["Chronicle chunk lease was lost before batch commit.", "chunk_batch_commit_lease_lost"],
  ["Chronicle job lease heartbeat was lost.", "chronicle_heartbeat_lease_lost"],
  ["Chronicle job lease was lost before completion could be recorded.", "chronicle_job_completion_lease_lost"],
  ["Chronicle claim execution ended without progress.", "chronicle_execution_no_progress"],
  ["Chronicle retrieval returned an invalid embedding row.", "chronicle_embedding_row_invalid"],
  ["Chronicle job lease was lost during embedding batch commit.", "chronicle_embedding_commit_lease_lost"],
  ["Chronicle retrieval total regressed during a claim.", "chronicle_retrieval_total_regressed"],
  ["Chronicle embedding lease was lost before the batch could be committed.", "chronicle_embedding_batch_commit_lease_lost"],
  ["Accepted turn fiction memory was unexpectedly excluded.", "accepted_turn_memory_excluded"]
]);

const SAFE_PROVIDER_ERROR_TYPES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "AggregateError",
  "ProviderResponseTooLargeError",
  "ProviderDestinationNotAllowedError",
  "ProviderTimeoutError",
  "ProviderTransportError",
  "error"
]);

function safeProviderErrorType(error: unknown): string {
  const name = error instanceof Error ? error.name : "NonError";
  return SAFE_PROVIDER_ERROR_TYPES.has(name) ? name : error instanceof Error ? "Error" : "NonError";
}

function safeProviderErrorCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return /^(?:[0-9A-Z]{5}|E[A-Z0-9_]{1,47}|UND_ERR_[A-Z0-9_]{1,47}|provider_[a-z0-9_]{1,47}|PROVIDER_[A-Z0-9_]{1,47})$/.test(value)
    ? value
    : null;
}

function safeDatabaseIdentifier(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_.-]{0,126}$/.test(value)
    ? value
    : null;
}

function firstBoolean(chain: readonly Record<string, unknown>[], key: string): boolean | null {
  const value = chain.find((item) => typeof item[key] === "boolean")?.[key];
  return typeof value === "boolean" ? value : null;
}

function vectorDimensionDiagnostic(chain: readonly Record<string, unknown>[]) {
  for (const item of chain) {
    const message = typeof item.message === "string" ? item.message : "";
    const match = /^expected (\d{1,6}) dimensions, not (\d{1,6})(?:[.;]|$)/i.exec(message)
      ?? /^different vector dimensions (\d{1,6}) and (\d{1,6})(?:[.;]|$)/i.exec(message);
    if (!match) continue;
    const expectedEmbeddingDimensions = Number(match[1]);
    const actualEmbeddingDimensions = Number(match[2]);
    if (expectedEmbeddingDimensions > 0 && actualEmbeddingDimensions > 0) {
      return { expectedEmbeddingDimensions, actualEmbeddingDimensions };
    }
  }
  return null;
}

const SAFE_PROVIDER_EXECUTION_STAGES = new Set([
  "parent_load",
  "provider_capability",
  "provider_load",
  "provider_fingerprint",
  "claim_prepare",
  "chunk_prepare",
  "embedding_batch",
  "parent_commit",
  "next_parent_load",
  "provider_health_record"
]);

const SAFE_CHRONICLE_COMMIT_STAGES = new Set([
  "input_validation",
  "transaction_lock",
  "progress_validation",
  "dimension_validation",
  "stale_chunk_cleanup",
  "chunk_upsert",
  "cost_recording",
  "progress_update",
  "transaction_finalize"
]);

const SAFE_REPORTED_COST_NOTATIONS = new Set(["decimal", "scientific", "invalid"]);

const CHRONICLE_COMMIT_FAILURE_REASONS = new Map<string, string>([
  ["input_validation", "chunk_commit_input_invalid"],
  ["transaction_lock", "chunk_commit_lock_failed"],
  ["progress_validation", "chunk_commit_progress_invalid"],
  ["dimension_validation", "chunk_commit_dimension_validation_failed"],
  ["stale_chunk_cleanup", "chunk_commit_cleanup_failed"],
  ["chunk_upsert", "chunk_commit_upsert_failed"],
  ["cost_recording", "chunk_cost_recording_failed"],
  ["progress_update", "chunk_commit_progress_update_failed"],
  ["transaction_finalize", "chunk_commit_transaction_failed"]
]);

function safeExecutionCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1_000_000
    ? Number(value)
    : null;
}

function safeExecutionUuid(value: unknown): string | null {
  return typeof value === "string"
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value
    : null;
}

function providerExecutionStageMetadata(chain: readonly Record<string, unknown>[]) {
  const context = chain
    .map((item) => item.providerExecutionContext)
    .find((value): value is Record<string, unknown> => typeof value === "object" && value !== null);
  if (!context || typeof context.executionStage !== "string"
    || !SAFE_PROVIDER_EXECUTION_STAGES.has(context.executionStage)) return {};
  const parentMemoryId = safeExecutionUuid(context.parentMemoryId);
  const commitStage = typeof context.commitStage === "string" && SAFE_CHRONICLE_COMMIT_STAGES.has(context.commitStage)
    ? context.commitStage
    : null;
  const reportedCostNotation = typeof context.reportedCostNotation === "string"
    && SAFE_REPORTED_COST_NOTATIONS.has(context.reportedCostNotation)
    ? context.reportedCostNotation
    : null;
  return {
    executionStage: context.executionStage,
    ...(parentMemoryId === null ? {} : { parentMemoryId }),
    ...(commitStage === null ? {} : { commitStage }),
    ...(reportedCostNotation === null ? {} : { reportedCostNotation }),
    ...(typeof context.reportedCostPresent === "boolean"
      ? { reportedCostPresent: context.reportedCostPresent }
      : {}),
    ...(typeof context.reportedCostCurrencyValid === "boolean"
      ? { reportedCostCurrencyValid: context.reportedCostCurrencyValid }
      : {}),
    ...Object.fromEntries([
      "parentOrdinal",
      "attemptedBatchSize",
      "chunkCount",
      "embeddedChunkCount",
      "processedParents",
      "reportedCostCount"
    ].flatMap((key) => {
      const value = safeExecutionCount(context[key]);
      return value === null ? [] : [[key, value]];
    }))
  };
}

function providerExecutionMetadata(error: unknown): Readonly<Record<string, unknown>> {
  const chain = errorChain(error);
  const errorCodes = [...new Set(chain
    .map((item) => safeProviderErrorCode(item.code))
    .filter((code): code is string => code !== null))];
  const databaseError = chain.find((item) => /^[0-9A-Z]{5}$/.test(safeProviderErrorCode(item.code) ?? ""));
  const responseTooLarge = chain.find((item) => item instanceof ProviderResponseTooLargeError);
  const destinationRejected = chain.find((item) => item instanceof ProviderDestinationNotAllowedError);
  const retryable = firstBoolean(chain, "retryable");
  const permanent = firstBoolean(chain, "permanent");
  return {
    errorType: safeProviderErrorType(error),
    errorCauseDepth: chain.length,
    errorCauseTypes: chain.map((item) => safeProviderErrorType(item)),
    ...(errorCodes.length ? { errorCodes } : {}),
    ...(retryable === null ? {} : { retryable }),
    ...(permanent === null ? {} : { permanent }),
    ...(responseTooLarge instanceof ProviderResponseTooLargeError
      ? { providerResponseLimitBytes: responseTooLarge.limitBytes }
      : {}),
    ...(destinationRejected instanceof ProviderDestinationNotAllowedError
      ? { providerDestinationStage: destinationRejected.stage }
      : {}),
    ...(databaseError ? {
      databaseErrorCode: safeProviderErrorCode(databaseError.code),
      ...(safeDatabaseIdentifier(databaseError.schema) ? { databaseSchema: databaseError.schema } : {}),
      ...(safeDatabaseIdentifier(databaseError.table) ? { databaseTable: databaseError.table } : {}),
      ...(safeDatabaseIdentifier(databaseError.column) ? { databaseColumn: databaseError.column } : {}),
      ...(safeDatabaseIdentifier(databaseError.constraint) ? { databaseConstraint: databaseError.constraint } : {}),
      ...(safeDatabaseIdentifier(databaseError.routine) ? { databaseRoutine: databaseError.routine } : {})
    } : {}),
    ...(vectorDimensionDiagnostic(chain) ?? {}),
    ...providerExecutionStageMetadata(chain)
  };
}

function providerHttpFailureReason(statusCode: number): string {
  if (statusCode === 401) return "provider_authentication_failed";
  if (statusCode === 403) return "provider_authorization_failed";
  if (statusCode === 404) return "provider_endpoint_or_model_not_found";
  if (statusCode === 408) return "provider_request_timeout";
  if (statusCode === 413) return "provider_request_too_large";
  if (statusCode === 429) return "provider_rate_limited";
  if (statusCode >= 500) return "provider_upstream_error";
  if (statusCode >= 400) return "provider_request_rejected";
  return "provider_http_error";
}

function providerExecutionDiagnostic(
  error: unknown,
  providerStatusCode: number | null,
): ProviderExecutionDiagnostic {
  const chain = errorChain(error);
  if (chain.some((item) => item instanceof ProviderResponseTooLargeError)) {
    return {
      diagnosticCode: "provider_response_too_large",
      failureReason: "provider_response_size_limit_exceeded"
    };
  }
  if (chain.some((item) => item instanceof ProviderDestinationNotAllowedError)) {
    return {
      diagnosticCode: "provider_destination_not_allowed",
      failureReason: "provider_network_policy_rejected"
    };
  }
  if (providerStatusCode !== null) {
    return {
      diagnosticCode: "provider_http_error",
      failureReason: providerHttpFailureReason(providerStatusCode)
    };
  }
  const messages = chain.map((item) => typeof item.message === "string" ? item.message : "");
  const responseFailure = PROVIDER_RESPONSE_FAILURE_REASONS.find(({ pattern }) =>
    messages.some((message) => pattern.test(message))
  );
  if (responseFailure) {
    return {
      diagnosticCode: "provider_response_invalid",
      failureReason: responseFailure.failureReason
    };
  }
  if (vectorDimensionDiagnostic(chain)) {
    return {
      diagnosticCode: "provider_execution_failed",
      failureReason: "embedding_vector_dimension_mismatch_on_persist"
    };
  }
  const chronicleFailureReason = messages
    .map((message) => CHRONICLE_EXECUTION_FAILURE_REASONS.get(message))
    .find((failureReason) => failureReason !== undefined);
  const commitFailureReason = chain
    .map((item) => item.providerExecutionContext)
    .filter((context): context is Record<string, unknown> => typeof context === "object" && context !== null)
    .map((context) => typeof context.commitStage === "string"
      ? CHRONICLE_COMMIT_FAILURE_REASONS.get(context.commitStage)
      : undefined)
    .find((failureReason) => failureReason !== undefined);
  return {
    diagnosticCode: "provider_execution_failed",
    failureReason: chronicleFailureReason ?? commitFailureReason ?? (errorChain(error).some((item) =>
      /^[0-9A-Z]{5}$/.test(safeProviderErrorCode(item.code) ?? "")
    ) ? "database_error" : "unclassified")
  };
}

/** Logs correlated provider failures without serializing the error or upstream response body. */
export function logProviderExecutionError(error: unknown, context: Record<string, unknown>): void {
  const transport = providerTransportErrorDetails(error);
  if (transport) {
    logProviderTransportError(error, context);
    return;
  }
  const providerStatusCode = safeProviderStatusCode(error);
  const diagnostic = providerExecutionDiagnostic(error, providerStatusCode);
  logger.error({
    event: "provider_execution_error_correlated",
    ...context,
    ...diagnostic,
    ...providerExecutionMetadata(error),
    ...(providerStatusCode === null ? {} : { providerStatusCode })
  });
}

async function providerFetch(
  profile: TextProviderProfile,
  operation: string,
  url: string,
  init: RequestInit,
  transport: ProviderTransport,
  signal?: AbortSignal
): Promise<Response> {
  const timeoutMs = requestTimeoutMs(profile);
  const startedAt = Date.now();
  try {
    const response = await transport.fetch(profile, operation, url, {
      ...init,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    });
    responseStartTimes.set(response, startedAt);
    return response;
  } catch (error) {
    throw transportFailure(profile, operation, url, error, startedAt);
  }
}

function rootUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function lmStudioRoot(baseUrl: string): string {
  return rootUrl(baseUrl).replace(/\/(?:api\/v1|v1)$/i, "");
}

function openAiRoot(baseUrl: string): string {
  const root = rootUrl(baseUrl);
  return /\/v1$/i.test(root) ? root : `${root}/v1`;
}

function chatCompletionsUrl(profile: TextProviderProfile): string {
  const baseUrl = profile.providerType === "lmstudio" ? lmStudioRoot(profile.baseUrl) : profile.baseUrl;
  return `${openAiRoot(baseUrl)}/chat/completions`;
}

/** Sends an already measured payload exactly as prepared, without rebuilding it. */
export async function sendPreparedProviderRequest(
  profile: TextProviderProfile,
  prepared: PreparedProviderRequest,
  transport: ProviderTransport = defaultProviderTransport(),
  signal?: AbortSignal,
  sessionKey?: string
): Promise<Response> {
  const url = profile.providerType === "lmstudio" && !prepared.lmStudioChatCompletions
    ? `${lmStudioRoot(profile.baseUrl)}/api/v1/chat`
    : chatCompletionsUrl(profile);
  return providerFetch(
    profile,
    prepared.operation,
    url,
    { method: "POST", headers: {
      ...headers(profile, url),
      ...(profile.providerType === "openrouter" && prepared.responseCache?.enabled !== undefined
        ? { "X-OpenRouter-Cache": String(prepared.responseCache.enabled) } : {}),
      ...(profile.providerType === "openrouter" && prepared.responseCache?.ttlSeconds !== undefined
        ? { "X-OpenRouter-Cache-TTL": String(prepared.responseCache.ttlSeconds) } : {}),
      // The key links a campaign's turns, so only OpenRouter itself may receive it.
      ...(sessionKey && profile.providerType === "openrouter" && new URL(url).origin === "https://openrouter.ai"
        ? { "x-session-id": sessionKey } : {})
    }, body: prepared.body },
    transport,
    signal
  );
}

function suppliedPreparedRequest(request: ProviderRequest): PreparedProviderRequest | null {
  const prepared = request.preparedRequest;
  if (!prepared) return null;
  if (prepared.payloadHash !== createHash("sha256").update(prepared.body).digest("hex")) {
    throw new Error("The supplied prepared provider request hash is invalid.");
  }
  const payload = JSON.parse(prepared.body) as { model?: unknown };
  if (typeof payload.model !== "string" || !payload.model) throw new Error("The supplied prepared provider request has no model.");
  return prepared;
}

function headers(profile: TextProviderProfile, endpoint?: string): Record<string, string> {
  let forwardAuthorization = Boolean(profile.apiKey);
  if (endpoint) {
    try {
      forwardAuthorization = forwardAuthorization
        && new URL(endpoint).origin === new URL(profile.baseUrl).origin;
    } catch {
      forwardAuthorization = false;
    }
  }
  return {
    "content-type": "application/json",
    ...(forwardAuthorization ? { authorization: `Bearer ${profile.apiKey}` } : {}),
    ...(profile.providerType === "openrouter" ? {
      "HTTP-Referer": String(profile.configuration?.httpReferer || "https://github.com/cmacnichol/infinite-quest-nexus"),
      "X-Title": "Infinite Quest Nexus"
    } : {})
  };
}

async function checkedJson(
  response: Response,
  profile?: TextProviderProfile,
  operation = "request",
  url = response.url,
  limitBytes = MAX_PROVIDER_JSON_RESPONSE_BYTES,
  requireJson = false
): Promise<Record<string, any>> {
  let text = "";
  try {
    text = await readBoundedResponseText(response, limitBytes);
  } catch (error) {
    if (!profile
      || error instanceof ProviderDestinationNotAllowedError
      || error instanceof ProviderResponseTooLargeError) throw error;
    throw transportFailure(profile, operation, url, error, responseStartTimes.get(response) ?? Date.now());
  }
  let data: Record<string, any> = {};
  let malformed = false;
  try { data = text ? JSON.parse(text) as Record<string, any> : {}; } catch { malformed = true; }
  if (!response.ok) {
    const message = String(data.error?.message || data.error || text || response.statusText).slice(0, 2000);
    throw providerHttpError(response, `Provider request failed (${response.status}): ${message}`);
  }
  if (requireJson && malformed) throw new Error("Provider returned malformed JSON for the prepared response contract.");
  return data;
}

function limitReason(values: unknown[]): boolean {
  return values.some((value) => /(?:length|max(?:imum)?[_ -]?(?:output[_ -]?)?tokens?|token[_ -]?limit|context[_ -]?(?:length|limit)|incomplete|truncated)/i.test(String(value ?? "")));
}

function providerCostAmount(rawCost: number | string): string | null {
  const source = String(rawCost).trim().toLowerCase().replace(/^\+/, "");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/.test(source)) return null;
  const numericCost = Number(source);
  if (!Number.isFinite(numericCost) || numericCost < 0) return null;

  const [coefficient, exponentSource] = source.split("e");
  const exponent = exponentSource === undefined ? 0 : Number(exponentSource);
  const decimalOffset = coefficient!.indexOf(".");
  const digits = coefficient!.replace(".", "");
  const decimalIndex = (decimalOffset === -1 ? digits.length : decimalOffset) + exponent;
  const expanded = decimalIndex <= 0
    ? `0.${"0".repeat(-decimalIndex)}${digits}`
    : decimalIndex >= digits.length
      ? `${digits}${"0".repeat(decimalIndex - digits.length)}`
      : `${digits.slice(0, decimalIndex)}.${digits.slice(decimalIndex)}`;
  const [integerPart, fractionalPart] = expanded.split(".");
  const normalizedInteger = integerPart!.replace(/^0+(?=\d)/, "") || "0";
  return fractionalPart === undefined || fractionalPart === ""
    ? normalizedInteger
    : `${normalizedInteger}.${fractionalPart}`;
}

export function reportedProviderCost(usage: unknown): ReportedProviderCost | null {
  if (!usage || typeof usage !== "object" || !("cost" in usage)) return null;
  const rawCost = (usage as { cost?: unknown }).cost;
  if ((typeof rawCost !== "number" && typeof rawCost !== "string") || String(rawCost).trim() === "") return null;
  const amount = providerCostAmount(rawCost);
  if (amount === null) return null;
  const currency = String((usage as { currency?: unknown }).currency || "USD").trim().toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  return { amount, currency };
}

function reportedCachedInputTokens(usage: unknown): { cachedInputTokens?: number } {
  const tokens = (usage as { prompt_tokens_details?: { cached_tokens?: unknown } | null } | null | undefined)?.prompt_tokens_details?.cached_tokens;
  return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? { cachedInputTokens: Number(tokens) } : {};
}

function observedProviderUsage(value: unknown): import("./preset-route-execution.js").PhysicalAttemptUsage {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const fields = { ...Object.fromEntries(([ ["prompt_tokens", "inputTokens"], ["completion_tokens", "outputTokens"], ["total_tokens", "totalTokens"] ] as const).flatMap(([remote, local]) => {
    const tokens = source[remote];
    return Number.isSafeInteger(tokens) && Number(tokens) >= 0 ? [[local, tokens]] : [];
  })), ...reportedCachedInputTokens(source) };
  return Object.keys(fields).length ? fields : null;
}

export async function ensureLmStudioModelLoaded(
  profile: TextProviderProfile,
  operation: string,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<void> {
  if (profile.providerType !== "lmstudio" || !profile.model.trim()) return;
  try {
    const models = await discoverModels(profile, transport);
    const requested = profile.model.trim().toLowerCase();
    const matches = models.filter((item) => item.id.trim().toLowerCase() === requested || item.instanceId.trim().toLowerCase() === requested);
    if (!matches.length) return;
    if (matches.some((item) => item.loaded)) return;
    const targetModelId = matches[0]?.id || profile.model.trim();
    const url = `${lmStudioRoot(profile.baseUrl)}/api/v1/models/load`;
    const response = await providerFetch(profile, operation, url, {
      method: "POST",
      headers: headers(profile, url),
      body: JSON.stringify({ model: targetModelId })
    }, transport);
    if (!response.ok) return;
    await checkedJson(response, profile, operation, url);
  } catch {
    // If discovery or loading fails, allow the actual request to execute or report its own error.
  }
}

async function readSseStream(
  response: Response,
  onChunk: (delta: string, accumulated: string) => void | Promise<void>,
  profile: TextProviderProfile,
  operation: string,
  url: string,
  strictResponseContract = false,
  onStructuredError?: (frame: unknown) => void
): Promise<{ content: string; finalData: Record<string, any>; allData: Record<string, any>[]; terminalSignal: boolean }> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Response body stream is not readable.");
  const decoder = new TextDecoder();
  let buffer = "";
  let accumulated = "";
  let finalData: Record<string, any> = {};
  const allData: Record<string, any>[] = [];
  let receivedBytes = 0;
  let sawDone = false;
  const nativeLmStudio = profile.providerType === "lmstudio" && new URL(url).pathname.endsWith("/api/v1/chat");

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > MAX_PROVIDER_SSE_RESPONSE_BYTES) {
        await reader.cancel();
        throw new ProviderResponseTooLargeError(MAX_PROVIDER_SSE_RESPONSE_BYTES);
      }
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split(/\r?\n\r?\n/);
      buffer = lines.pop() || "";
      for (const block of lines) {
        const dataLines = block
          .split(/\r?\n/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).trim());
        for (const dataStr of dataLines) {
          if (!dataStr) continue;
          if (dataStr === "[DONE]") {
            sawDone = true;
            continue;
          }
          try {
            const event = JSON.parse(dataStr);
            if (nativeLmStudio && typeof event.type === "string" && event.type.startsWith("reasoning.")) continue;
            const parsed = nativeLmStudio && event.type === "chat.end" && event.result && typeof event.result === "object"
              ? { ...event.result, type: event.type } : event;
            allData.push(parsed);
            finalData = { ...finalData, ...parsed };
            if (onStructuredError && isStructuredSseError(parsed)) onStructuredError(parsed);
            let delta = "";
            if (typeof parsed.content === "string" && parsed.type?.includes("delta")) {
              delta = parsed.content;
            } else if (parsed.choices?.[0]?.delta?.content !== undefined) {
              delta = String(parsed.choices[0].delta.content || "");
            } else if (typeof parsed.choices?.[0]?.text === "string") {
              delta = parsed.choices[0].text;
            } else if (Array.isArray(parsed.output)) {
              const lastMsg = parsed.output.findLast?.((item: any) => item?.type === "message" || item?.type === "message.delta");
              if (lastMsg?.content && typeof lastMsg.content === "string") {
                if (lastMsg.content.startsWith(accumulated)) {
                  delta = lastMsg.content.slice(accumulated.length);
                } else if (!accumulated.startsWith(lastMsg.content)) {
                  delta = lastMsg.content;
                }
              }
            }
            if (delta) {
              accumulated += delta;
              await onChunk(delta, accumulated);
            }
          } catch {
            if (strictResponseContract) throw new Error("Provider returned malformed SSE data for the prepared response contract.");
            // Legacy streams tolerate malformed or non-json SSE event data.
          }
        }
      }
    }
  } catch (error) {
    const failure = transportFailure(profile, operation, url, error, responseStartTimes.get(response) ?? Date.now());
    Object.assign(failure, {
      ...responseContractStreamEvidence(response, allData, finalData, accumulated),
      partialContent: accumulated,
      observedUsage: observedProviderUsage(allData.findLast((item) => item.usage)?.usage ?? finalData.usage),
      observedReportedCost: reportedProviderCost(allData.findLast((item) => item.usage)?.usage ?? finalData.usage)
    });
    throw failure;
  } finally {
    reader.releaseLock();
  }
  return { content: accumulated, finalData, allData, terminalSignal: sawDone || streamHasTerminalFinishReason(allData, finalData) };
}

type ResponseContractEvidence = {
  responseId: string | null;
  returnedModel: string | null;
  returnedProviderRoute: string | null;
  partialContent: string;
  diagnosticCode: ReturnType<typeof classifyResponseFormatFailure>;
};

function safeResponseIdentity(value: unknown): string | null {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : null;
}

function safeObservedIdentity(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256
    && !/[\u0000-\u001F\u007F-\u009F]/.test(value) ? value : null;
}

function responseContractEvidence(response?: Response, data?: Record<string, any>, partialContent = ""): ResponseContractEvidence {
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

function responseContractStreamEvidence(response: Response, data: Record<string, any>[], finalData: Record<string, any>, partialContent: string): ResponseContractEvidence {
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

function responseRefusal(data: Record<string, any> | undefined, allData: Record<string, any>[] = []): boolean {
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

function isStructuredSseError(item: Record<string, any>): boolean {
  return item?.type === "error" || (item?.error != null && typeof item.error === "object");
}

function streamHasTerminalFinishReason(allData: Record<string, any>[], finalData: Record<string, any>): boolean {
  return [finalData, ...allData].some((item) => item?.finish_reason !== null && item?.finish_reason !== undefined
    || (Array.isArray(item?.choices) && item.choices.some((choice: any) => choice?.finish_reason !== null && choice?.finish_reason !== undefined)));
}

function canonicalRequest(request: ProviderRequest): CanonicalProviderRequest {
  const completeRejectedDraft = validateCompleteRejectedDraft(request.rejectedResponse);
  return {
    systemPrompt: request.systemPrompt,
    input: request.input,
    ...(request.budgetOutput ? { budgetOutput: request.budgetOutput } : {}),
    ...(request.recoveryInput ? { recoveryInput: request.recoveryInput } : {}),
    ...(completeRejectedDraft ? { completeRejectedDraft } : {}),
    ...(request.onChunk ? { onChunk: request.onChunk } : {})
  };
}

function checkedStoryRequest(profile: TextProviderProfile, request: ProviderRequest, responseFormat?: boolean): PreparedProviderRequest {
  const effectiveContextWindowTokens = resolveEffectiveContextWindowTokens(
    profile.contextWindowTokens,
    request.effectiveContextWindowTokens
  );
  return serializeCheckedProviderRequest(profile, canonicalRequest(request), {
    inputLimit: effectiveContextWindowTokens - effectiveRequestOutputTokens(profile.maxOutputTokens, request),
    count: estimateStoryTokens,
    countMode: "estimated",
    safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
    contextWindowTokens: effectiveContextWindowTokens,
    output: request.budgetOutput ?? { kind: "story_append" },
    ...(request.responseContract ? { responseContract: request.responseContract } : responseFormat === undefined ? {} : { responseFormat })
  });
}

async function reportResponseHeaders(request: ProviderRequest, response: Response): Promise<void> {
  const id = response.headers.get("x-generation-id");
  try {
    await request.onResponseHeaders?.({ statusCode: response.status, ...(id && /^[a-zA-Z0-9_-]{1,200}$/.test(id) ? { providerResponseId: id } : {}) });
  } catch { /* Diagnostic observers must not interrupt provider execution. */ }
}

async function callLmStudio(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  const prepared = (request.responseContract ? suppliedPreparedRequest(request) : null) ?? (request.responseContract || request.canonicalBudgeting
    ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  if (prepared.lmStudioChatCompletions) throw new Error("The prepared request does not select native LM Studio chat.");
  await ensureLmStudioModelLoaded(profile, "story generation model loading", transport);
  const url = `${lmStudioRoot(profile.baseUrl)}/api/v1/chat`;
  const response = await sendPreparedProviderRequest(profile, prepared, transport, request.abortSignal);
  await reportResponseHeaders(request, response);
  if (response.ok && request.onChunk && response.headers.get("content-type")?.includes("event-stream")) {
    const { content, finalData, allData } = await readSseStream(response, request.onChunk, profile, "story generation", url);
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

async function callOpenAiCompatible(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult> {
  let prepared = suppliedPreparedRequest(request) ?? (request.responseContract
    ? checkedStoryRequest(profile, request)
    : request.canonicalBudgeting ? checkedStoryRequest(profile, request) : serializeLegacyProviderRequest(profile, request));
  if (profile.providerType === "lmstudio" && !prepared.lmStudioChatCompletions) {
    throw new Error("The prepared request does not select LM Studio Chat Completions.");
  }
  const url = chatCompletionsUrl(profile);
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
    const response = await sendPreparedProviderRequest(profile, preparedRequest, transport, request.abortSignal, request.sessionKey);
    await reportResponseHeaders(request, response);
    evidence = responseContractEvidence(response);
    return response;
  };
  try {
  response = await send(prepared);
  if (!response.ok) {
    const clone = response.clone();
    const originalCancellation = response.body?.cancel();
    let text = "";
    try {
      text = await readBoundedResponseText(clone, MAX_PROVIDER_JSON_RESPONSE_BYTES);
    } catch (error) {
      providerFailure = capture("http_error", null, error instanceof ProviderResponseTooLargeError ? "oversized" : "malformed");
      const failure = transportFailure(profile, "story generation", url, error, responseStartTimes.get(response) ?? Date.now());
      Object.assign(failure, { providerFailure, ...evidence });
      throw failure;
    } finally {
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
    }, profile, "story generation", url, Boolean(request.responseContract), observeStructuredError);
    const { content, finalData, allData } = streamed;
    evidence = responseContractStreamEvidence(response, allData, finalData, content);
    const streamUsage = allData.findLast((item) => item.usage)?.usage ?? finalData.usage;
    const sseError = request.responseContract ? allData.find(isStructuredSseError) : null;
    if (sseError) {
      providerFailure = capture("sse_error", sseError, "parsed");
      const error = new Error("Provider returned an SSE error event for the prepared response contract.");
      Object.assign(error, {
        ...evidence, providerFailure,
        responseFormatDiagnosticCode: classifyResponseFormatFailure(200, sseError),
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
    if (request.responseContract && !streamed.terminalSignal) {
      const error = new Error("Provider stream ended before the prepared response contract completed.");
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

export async function callTextProvider(
  profile: TextProviderProfile,
  request: ProviderRequest,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ProviderResult> {
  profile = { ...profile, maxOutputTokens: effectiveRequestOutputTokens(profile.maxOutputTokens, request) };
  return profile.providerType === "lmstudio" && request.responseContract?.mode !== "json_schema"
    ? callLmStudio(profile, request, transport)
    : callOpenAiCompatible(profile, request, transport);
}

export async function callEmbeddingProvider(
  profile: TextProviderProfile,
  inputs: string[],
  transport: ProviderTransport = defaultProviderTransport()
): Promise<EmbeddingResult> {
  if (!inputs.length) return {
    embeddings: [], model: profile.model, responseId: "", usage: { inputTokens: 0, totalTokens: 0 }, reportedCost: null
  };
  await ensureLmStudioModelLoaded(profile, "embedding model loading", transport);
  const url = `${openAiRoot(profile.baseUrl)}/embeddings`;
  const response = await providerFetch(profile, "embedding generation", url, {
    method: "POST",
    headers: headers(profile, url),
    body: JSON.stringify({ model: profile.model, input: inputs })
  }, transport);
  const data = await checkedJson(response, profile, "embedding generation", url);
  const rows = Array.isArray(data.data) ? [...data.data].sort((left: any, right: any) => Number(left?.index || 0) - Number(right?.index || 0)) : [];
  if (rows.length !== inputs.length) throw new Error(`Embedding provider returned ${rows.length} vectors for ${inputs.length} inputs.`);
  const embeddings = rows.map((row: any, index: number) => {
    if (!Array.isArray(row?.embedding) || !row.embedding.length) throw new Error(`Embedding result ${index} did not contain a vector.`);
    const vector = row.embedding.map(Number);
    if (vector.some((value: number) => !Number.isFinite(value))) throw new Error(`Embedding result ${index} contained a non-finite value.`);
    if (vector.length > 16_000) throw new Error(`Embedding result ${index} exceeded the supported dimensionality.`);
    return vector;
  });
  const dimensions = embeddings[0]?.length || 0;
  if (embeddings.some((embedding) => embedding.length !== dimensions)) throw new Error("Embedding provider returned vectors with inconsistent dimensions.");
  return {
    embeddings,
    model: String(data.model || profile.model),
    responseId: String(data.id || ""),
    usage: { inputTokens: Number(data.usage?.prompt_tokens || 0), totalTokens: Number(data.usage?.total_tokens || 0) },
    reportedCost: reportedProviderCost(data.usage)
  };
}

export async function callImageProvider(
  profile: TextProviderProfile,
  request: ImageProviderRequest,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ImageProviderResult> {
  await ensureLmStudioModelLoaded(profile, "image model loading", transport);
  const base = profile.providerType === "openrouter" ? rootUrl(profile.baseUrl) : openAiRoot(profile.baseUrl);
  const url = profile.providerType === "openrouter" ? `${base}/images` : `${base}/images/generations`;
  // These endpoints have no negative-prompt field; their models follow a
  // plain-language exclusion, unlike diffusion models that draw what is named.
  const negativePrompt = request.negativePrompt?.trim().replace(/[.\s]+$/u, "");
  const payload: Record<string, unknown> = {
    model: profile.model,
    prompt: negativePrompt ? `${request.prompt}\n\nAvoid: ${negativePrompt}.` : request.prompt,
    n: request.imageCount ?? 1,
    size: request.size,
    quality: request.quality,
    output_format: request.outputFormat,
    ...(profile.providerType === "openrouter" ? { aspect_ratio: request.aspectRatio } : { response_format: "b64_json" })
  };
  const data = await checkedJson(await providerFetch(profile, "image generation", url, {
    method: "POST",
    headers: headers(profile, url),
    body: JSON.stringify(payload)
  }, transport), profile, "image generation", url, MAX_IMAGE_PROVIDER_RESPONSE_BYTES);
  const images = Array.isArray(data.data) ? data.data : [];
  const artifacts = images.map((image): ImageProviderArtifact => {
    const base64 = String(image?.b64_json || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
    if (!base64) {
      if (image?.url) throw new Error("The image provider returned only a temporary URL. Configure it to return base64 image data so Nexus can persist the asset safely.");
      throw new Error("The image provider response did not contain base64 image data.");
    }
    const mediaType = String(image?.media_type || `image/${request.outputFormat === "jpeg" ? "jpeg" : request.outputFormat}`).toLowerCase();
    if (!(["image/png", "image/jpeg", "image/webp"] as const).includes(mediaType as "image/png" | "image/jpeg" | "image/webp")) {
      throw new Error(`The image provider returned unsupported media type '${mediaType}'.`);
    }
    return { source: "base64", base64, mimeType: mediaType as ImageProviderResult["mimeType"] };
  });
  const first = artifacts[0];
  if (!first || first.source !== "base64") throw new Error("The image provider response did not contain image data.");
  return {
    base64: first.base64,
    mimeType: first.mimeType,
    artifacts,
    responseId: String(data.id || images[0]?.id || ""),
    usage: typeof data.usage === "object" && data.usage ? data.usage : {},
    reportedCost: reportedProviderCost(data.usage),
    rawMetadata: { created: data.created || null, provider: data.provider || "" }
  };
}

type AsyncImageProviderAdapter = {
  submit(profile: TextProviderProfile, request: ImageProviderRequest, transport: ProviderTransport): Promise<ImageProviderSubmissionResult>;
  poll?(profile: TextProviderProfile, remoteJobId: string, transport: ProviderTransport): Promise<ImageProviderPollResult>;
  cancel?(profile: TextProviderProfile, remoteJobId: string, transport: ProviderTransport): Promise<void>;
};

const compatibleImageProviderAdapter: AsyncImageProviderAdapter = {
  async submit(profile, request, transport) {
    const result = await callImageProvider(profile, request, transport);
    return {
      mode: "completed",
      artifacts: result.artifacts,
      usage: result.usage,
      reportedCost: result.reportedCost,
      providerMetadata: { responseId: result.responseId, ...result.rawMetadata }
    };
  }
};

const sogniImageProviderAdapter: AsyncImageProviderAdapter = {
  async submit(profile, request, transport) {
    const dimensions = /^(\d{2,5})x(\d{2,5})$/.exec(request.size);
    const imageCount = request.imageCount ?? 1;
    if (imageCount !== 1 && imageCount !== 2) throw new Error("Image count must be one or two.");
    const submitted = await submitSogniGeneration(profile, {
      prompt: request.prompt,
      idempotencyKey: String(request.idempotencyKey || ""),
      imageCount,
      outputFormat: request.outputFormat,
      ...(request.negativePrompt !== undefined ? { negativePrompt: request.negativePrompt } : {}),
      ...((request.width !== undefined || dimensions) ? { width: request.width ?? Number(dimensions?.[1]) } : {}),
      ...((request.height !== undefined || dimensions) ? { height: request.height ?? Number(dimensions?.[2]) } : {}),
      ...(request.aspectRatio !== undefined ? { aspectRatio: request.aspectRatio } : {}),
      ...(request.seed !== undefined ? { seed: request.seed } : {}),
      ...(request.steps !== undefined ? { steps: request.steps } : {}),
      ...(request.guidance !== undefined ? { guidance: request.guidance } : {}),
      ...(request.scheduler !== undefined ? { scheduler: request.scheduler } : {})
    }, (url, init) => transport.fetch(profile, "image generation submission", String(url), init || {}));
    return { mode: "pending", ...submitted };
  },
  async poll(profile, remoteJobId, transport) {
    const result = await pollSogniGeneration(
      profile,
      remoteJobId,
      (url, init) => transport.fetch(profile, "image generation polling", String(url), init || {})
    );
    if (result.status === "completed") return {
      ...result,
      reportedCost: reportedProviderCost(result.usage)
    };
    return result;
  },
  async cancel(profile, remoteJobId, transport) {
    await cancelSogniGeneration(
      profile,
      remoteJobId,
      (url, init) => transport.fetch(profile, "image generation cancellation", String(url), init || {})
    );
  }
};

const sogniSdkImageProviderAdapter: AsyncImageProviderAdapter = {
  async submit(profile, request) {
    return { mode: "pending", ...await submitSogniSdkGeneration(profile, request) };
  },
  async poll(profile, remoteJobId) {
    return pollSogniSdkGeneration(profile, remoteJobId);
  },
  cancel: cancelSogniSdkGeneration
};

export const imageProviderRegistry: Readonly<Partial<Record<ProviderType, AsyncImageProviderAdapter>>> = Object.freeze({
  lmstudio: compatibleImageProviderAdapter,
  openrouter: compatibleImageProviderAdapter,
  openai_compatible: compatibleImageProviderAdapter,
  manifest: compatibleImageProviderAdapter,
  sogni: sogniImageProviderAdapter,
  sogni_sdk: sogniSdkImageProviderAdapter
});

function imageProviderAdapter(profile: TextProviderProfile): AsyncImageProviderAdapter {
  const adapter = imageProviderRegistry[profile.providerType];
  if (!adapter) throw new Error(`No image provider adapter is registered for '${profile.providerType}'.`);
  return adapter;
}

export async function submitImageProvider(
  profile: TextProviderProfile,
  request: ImageProviderRequest,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ImageProviderSubmissionResult> {
  if (profile.providerType === "sogni_sdk") await transport.validateSdkEndpoint(profile);
  return imageProviderAdapter(profile).submit(profile, request, transport);
}

export async function pollImageProvider(
  profile: TextProviderProfile,
  request: { remoteJobId: string },
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ImageProviderPollResult> {
  if (profile.providerType === "sogni_sdk") await transport.validateSdkEndpoint(profile);
  const adapter = imageProviderAdapter(profile);
  if (!adapter.poll) throw new Error(`Image provider '${profile.providerType}' does not use asynchronous polling.`);
  return adapter.poll(profile, request.remoteJobId, transport);
}

export async function cancelImageProvider(
  profile: TextProviderProfile,
  request: { remoteJobId: string },
  transport: ProviderTransport = defaultProviderTransport()
): Promise<void> {
  if (profile.providerType === "sogni_sdk") await transport.validateSdkEndpoint(profile);
  const adapter = imageProviderAdapter(profile);
  if (!adapter.cancel) throw new Error(`Image provider '${profile.providerType}' does not support cancellation.`);
  await adapter.cancel(profile, request.remoteJobId, transport);
}

function inventoryRows(data: Record<string, any> | any[]): any[] {
  return Array.isArray(data) ? data : Array.isArray(data.models) ? data.models : Array.isArray(data.data) ? data.data : [];
}

function inventoryItems(models: any[], advertiseResponseFormat = false): ModelInventoryItem[] {
  return models.flatMap((model: any) => {
    const instances = Array.isArray(model.loaded_instances) ? model.loaded_instances : [];
    const parameterValues = model?.supported_parameters;
    const supportedParameters = Array.isArray(parameterValues)
      && parameterValues.length <= 128
      && parameterValues.every((value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 128)
      ? [...new Set(parameterValues)]
      : null;
    // A successful text inventory always records what was observed. Null is
    // unknown (absent/malformed); [] is the provider's explicit negative.
    const responseFormatAdvertisement = { supportedParameters, discoveredAt: new Date().toISOString() };
    if (instances.length) return instances.map((instance: any) => ({
      id: String(model.key || model.id || instance.id || ""),
      displayName: String(model.display_name || model.name || model.key || model.id || ""),
      loaded: true,
      instanceId: String(instance.id || model.key || model.id || ""),
      contextLength: Number(instance.config?.context_length || instance.context_length || model.max_context_length || 0), ...(advertiseResponseFormat ? { responseFormatAdvertisement } : {})
    }));
    return [{
      id: String(model.id || model.key || ""),
      displayName: String(model.name || model.display_name || model.id || model.key || ""),
      loaded: Boolean(model.loaded),
      instanceId: String(model.instance_id || model.id || model.key || ""),
      contextLength: Number(model.context_length || model.max_context_length || model.loaded_context_length || 0), ...(advertiseResponseFormat ? { responseFormatAdvertisement } : {})
    }];
  }).filter((model: ModelInventoryItem) => model.id);
}

const SOGNI_SAMPLER_ALIASES: Readonly<Record<string, string>> = {
  Euler: "euler",
  "Euler a": "euler_a",
  "Euler Ancestral": "euler_ancestral",
  Heun: "heun",
  "DPM++ 2M": "dpmpp_2m",
  "DPM++ 2M SDE": "dpmpp_2m_sde",
  "DPM++ SDE": "dpmpp_sde",
  "DPM++ 3M SDE": "dpmpp_3m_sde",
  UniPC: "uni_pc",
  "LCM (Latent Consistency Model)": "lcm",
  LMS: "lms",
  "DPM 2": "dpm_2",
  "DPM 2 Ancestral": "dpm_2_ancestral",
  "DPM Fast": "dpm_fast",
  "DPM Adaptive": "dpm_adaptive",
  "DPM++ 2S Ancestral": "dpmpp_2s_ancestral",
  DDPM: "ddpm",
  "Discrete Flow Sampler (SD3)": "dfs_sd3",
  "Discrete Flow Scheduler (SD3)": "dfs_sd3",
  "DPM Solver Multistep (DPM-Solver++)": "dpm_pp",
  "PNDM (Pseudo-linear multi-step)": "pndm_plms"
};
const SOGNI_SCHEDULER_ALIASES: Readonly<Record<string, string>> = {
  Simple: "simple",
  Normal: "normal",
  Karras: "karras",
  Exponential: "exponential",
  "SGM Uniform": "sgm_uniform",
  "DDIM Uniform": "ddim_uniform",
  Beta: "beta",
  "Linear Quadratic": "linear_quadratic",
  "KL Optimal": "kl_optimal",
  DDIM: "ddim",
  Leading: "leading",
  Linear: "linear"
};

function sogniRange(value: any): { min: number; max: number; step: number; default: number } | undefined {
  const min = Number(value?.min);
  const max = Number(value?.max);
  const fallback = Number(value?.default);
  if (![min, max, fallback].every(Number.isFinite)) return undefined;
  const decimals = Number(value?.decimals);
  const step = Number.isFinite(decimals) && decimals > 0
    ? 10 ** -decimals
    : Number.isFinite(Number(value?.step)) ? Number(value.step) : 1;
  return { min, max, step, default: fallback };
}

function sogniOptions(value: any, aliases: Readonly<Record<string, string>>) {
  const allowed = Array.isArray(value?.allowed)
    ? value.allowed.map((item: unknown) => aliases[String(item)] || String(item))
    : [];
  const defaultValue = value?.default === null || value?.default === undefined
    ? undefined
    : aliases[String(value.default)] || String(value.default);
  return { allowed, defaultValue };
}

function sogniImageOptions(tier: any, presets: any[]): ModelInventoryItem["imageOptions"] | undefined {
  if (!tier || typeof tier !== "object" || ("type" in tier && tier.type !== "image")) return undefined;
  const sampler = sogniOptions(tier.sampler || tier.comfySampler, SOGNI_SAMPLER_ALIASES);
  const scheduler = sogniOptions(tier.scheduler || tier.comfyScheduler, SOGNI_SCHEDULER_ALIASES);
  return {
    sizePresets: presets.map((preset) => ({
      id: String(preset?.id || ""),
      label: String(preset?.label || preset?.id || ""),
      width: Number(preset?.width || 0),
      height: Number(preset?.height || 0),
      ratio: String(preset?.ratio || "")
    })).filter((preset) => preset.id),
    ...(sogniRange(tier.steps) ? { steps: sogniRange(tier.steps)! } : {}),
    ...(sogniRange(tier.guidance) ? { guidance: sogniRange(tier.guidance)! } : {}),
    samplers: sampler.allowed,
    ...(sampler.defaultValue ? { defaultSampler: sampler.defaultValue } : {}),
    schedulers: scheduler.allowed,
    ...(scheduler.defaultValue ? { defaultScheduler: scheduler.defaultValue } : {}),
    outputFormats: ["png", "jpeg", "webp"],
    maximumPreviews: 10
  };
}

async function optionalSogniInventory(
  profile: TextProviderProfile,
  transport: ProviderTransport,
  operation: string,
  url: string,
): Promise<Record<string, any> | any[] | null> {
  try {
    return await checkedJson(await providerFetch(profile, operation, url, { headers: headers(profile, url) }, transport), profile, operation, url);
  } catch {
    return null;
  }
}

async function discoverPinnedSogniSdkModels(
  profile: TextProviderProfile,
  transport: ProviderTransport,
): Promise<ModelInventoryItem[]> {
  const catalogUrl = "https://socket.sogni.ai/api/v1/models/list";
  const catalog = await checkedJson(await providerFetch(profile, "image model discovery", catalogUrl, { headers: headers(profile, catalogUrl) }, transport), profile, "image model discovery", catalogUrl);
  const models = inventoryRows(catalog).filter((model: any) => String(model?.media || "").toLowerCase() === "image");
  const [fastStatus, relaxedStatus, tiers] = await Promise.all([
    optionalSogniInventory(profile, transport, "image model availability discovery", "https://socket.sogni.ai/api/v1/status/network/fast/models"),
    optionalSogniInventory(profile, transport, "image model availability discovery", "https://socket.sogni.ai/api/v1/status/network/relaxed/models"),
    optionalSogniInventory(profile, transport, "image model options discovery", "https://socket.sogni.ai/api/v2/models/tiers")
  ]);
  const workerCounts = {
    fast: fastStatus && !Array.isArray(fastStatus) ? fastStatus : {},
    relaxed: relaxedStatus && !Array.isArray(relaxedStatus) ? relaxedStatus : {}
  };
  const selectedNetwork = profile.configuration?.network === "relaxed" ? "relaxed" : "fast";
  return Promise.all(models.map(async (model: any): Promise<ModelInventoryItem> => {
    const fastWorkers = Number(workerCounts.fast[String(model.SID)] || 0);
    const relaxedWorkers = Number(workerCounts.relaxed[String(model.SID)] || 0);
    const selectedWorkers = selectedNetwork === "relaxed" ? relaxedWorkers : fastWorkers;
    const presetsUrl = `https://socket.sogni.ai/api/v1/size-presets/network/${selectedNetwork}/model/${encodeURIComponent(String(model.id || ""))}`;
    const presetsResponse = await optionalSogniInventory(profile, transport, "image model preset discovery", presetsUrl);
    const presets = Array.isArray(presetsResponse) ? presetsResponse : [];
    const tier = tiers && !Array.isArray(tiers) ? tiers[String(model.tier || "")] : undefined;
    const imageOptions = sogniImageOptions(tier, presets);
    return {
      id: String(model.id || ""),
      displayName: String(model.name || model.id || ""),
      loaded: selectedWorkers > 0,
      instanceId: String(model.id || ""),
      contextLength: 0,
      workerCount: selectedWorkers,
      workerAvailability: [
        { type: "fast", displayName: "Fast GPU workers", workerCount: fastWorkers, description: "High-end GPU workers that generate images faster at a higher cost." },
        { type: "relaxed", displayName: "Relaxed Mac workers", workerCount: relaxedWorkers, description: "Mac workers that generate images more slowly at a lower cost." }
      ],
      media: "image",
      ...(imageOptions ? { imageOptions } : {})
    };
  })).then((items) => items.filter((item) => item.id));
}

function pricingEntries(value: unknown, provider?: string): Array<{ billable: string; unit: string; costUsd: number; provider?: string }> {
  const rows = Array.isArray(value) ? value : [];
  return rows.flatMap((row: any) => {
    const costUsd = Number(row?.cost_usd ?? row?.costUsd);
    if (!Number.isFinite(costUsd) || costUsd < 0) return [];
    return [{
      billable: String(row?.billable || "usage"),
      unit: String(row?.unit || "unit"),
      costUsd,
      ...(provider ? { provider } : {})
    }];
  });
}

function textPricing(model: any): ModelInventoryItem["pricing"] | undefined {
  const pricing = model?.pricing && typeof model.pricing === "object" ? model.pricing : {};
  const entries = [
    ["input_token", "token", pricing.prompt],
    ["output_token", "token", pricing.completion]
  ].flatMap(([billable, unit, raw]) => {
    const costUsd = Number(raw);
    return Number.isFinite(costUsd) && costUsd >= 0 ? [{ billable: String(billable), unit: String(unit), costUsd }] : [];
  });
  return entries.length ? { category: "text", entries } : undefined;
}

const IMAGE_GENERATION_PATTERN = /(?:^|[^a-z])(?:image(?:[-_ ]generation)?|text[-_ ]to[-_ ]image|diffusion|stable[-_ ]diffusion|sdxl|flux|dall[-_ ]?e|gpt[-_ ]image|imagen|ideogram|seedream|qwen[-_ ]image|recraft|hidream)(?:$|[^a-z])/i;
const NON_IMAGE_OUTPUT_PATTERN = /(?:^|[^a-z])(?:text|chat|completion|llm|language|embedding|rerank|audio|speech)(?:$|[^a-z])/i;

function stringValues(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(stringValues);
  if (typeof value === "string") return [value];
  return [];
}

function explicitImageCapability(model: any): boolean | null {
  const architecture = model?.architecture && typeof model.architecture === "object" ? model.architecture : {};
  const capabilities = model?.capabilities && typeof model.capabilities === "object" && !Array.isArray(model.capabilities)
    ? model.capabilities
    : {};
  const outputFields = [
    model?.output_modalities,
    model?.outputModalities,
    model?.supported_output_modalities,
    architecture.output_modalities,
    architecture.outputModalities,
    capabilities.output_modalities,
    capabilities.outputModalities,
    capabilities.outputs
  ];
  const advertisedOutputs = outputFields.filter((value) => value !== undefined && value !== null);
  if (advertisedOutputs.length) {
    const values = advertisedOutputs.flatMap(stringValues);
    return values.some((value) => /(?:^|[^a-z])image(?:$|[^a-z])/i.test(value));
  }

  const imageFlags = [
    model?.image_generation,
    model?.imageGeneration,
    model?.supports_image_generation,
    model?.supportsImageGeneration,
    capabilities.image_generation,
    capabilities.imageGeneration,
    capabilities.text_to_image,
    capabilities.textToImage
  ].filter((value) => typeof value === "boolean");
  if (imageFlags.length) return imageFlags.some(Boolean);

  const roleFields = [model?.type, model?.kind, model?.task, model?.pipeline_tag, model?.pipelineTag, architecture.modality, model?.capabilities];
  const advertisedRoles = roleFields.flatMap(stringValues);
  if (advertisedRoles.some((value) => IMAGE_GENERATION_PATTERN.test(value))) return true;
  if (advertisedRoles.some((value) => NON_IMAGE_OUTPUT_PATTERN.test(value))) return false;
  return null;
}

function imageInventoryRows(models: any[]): any[] {
  const assessed = models.map((model) => {
    const capability = explicitImageCapability(model);
    const identity = String(model?.id || model?.key || model?.name || model?.display_name || "");
    return { model, capability, nameMatch: capability === null && IMAGE_GENERATION_PATTERN.test(identity) };
  });
  const hasUsableSignal = assessed.some(({ capability, nameMatch }) => capability !== null || nameMatch);
  if (!hasUsableSignal) return models;
  return assessed.filter(({ capability, nameMatch }) => capability === true || (capability === null && nameMatch)).map(({ model }) => model);
}

export async function discoverModels(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ModelInventoryItem[]> {
  const url = profile.providerType === "lmstudio"
    ? `${lmStudioRoot(profile.baseUrl)}/api/v1/models`
    : `${openAiRoot(profile.baseUrl)}/models`;
  const data = await checkedJson(await providerFetch(profile, "model discovery", url, { headers: headers(profile, url) }, transport), profile, "model discovery", url);
  const rows = inventoryRows(data);
  const items = inventoryItems(rows, true);
  if (profile.providerType !== "openrouter") return items;
  const byId = new Map(rows.map((row: any) => [String(row.id || row.key || ""), row]));
  return items.map((item) => {
    const pricing = textPricing(byId.get(item.id));
    return { ...item, ...(pricing ? { pricing } : {}) };
  });
}

export async function discoverEmbeddingModels(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ModelInventoryItem[]> {
  if (profile.providerType !== "openrouter") return discoverModels(profile, transport);
  const url = `${rootUrl(profile.baseUrl)}/embeddings/models`;
  const data = await checkedJson(await providerFetch(profile, "embedding model discovery", url, { headers: headers(profile, url) }, transport), profile, "embedding model discovery", url);
  return inventoryRows(data).map((model: any) => ({
    id: String(model.id || model.canonical_slug || model.key || ""),
    displayName: String(model.name || model.display_name || model.id || model.canonical_slug || model.key || ""),
    loaded: true,
    instanceId: String(model.id || model.canonical_slug || model.key || ""),
    contextLength: Number(model.context_length || model.top_provider?.context_length || 0)
  })).filter((model: ModelInventoryItem) => model.id);
}

export async function discoverImageModels(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ModelInventoryItem[]> {
  if (profile.providerType === "sogni_sdk") {
    if (profile.configuration?.modelDiscoveryEnabled === false) return [];
    await transport.validateSdkEndpoint(profile);
    return discoverPinnedSogniSdkModels(profile, transport);
  }
  if (profile.providerType === "sogni") {
    if (profile.configuration?.modelDiscoveryEnabled === false) return [];
    const url = "https://socket.sogni.ai/api/v1/models/list";
    const data = await checkedJson(await providerFetch(profile, "image model discovery", url, { headers: headers(profile, url) }, transport), profile, "image model discovery", url);
    return inventoryItems(inventoryRows(data).filter((model: any) => String(model?.media || "").toLowerCase() === "image"));
  }
  if (profile.providerType !== "openrouter") {
    const url = profile.providerType === "lmstudio"
      ? `${lmStudioRoot(profile.baseUrl)}/api/v1/models`
      : `${openAiRoot(profile.baseUrl)}/models`;
    const data = await checkedJson(await providerFetch(profile, "image model discovery", url, { headers: headers(profile, url) }, transport), profile, "image model discovery", url);
    return inventoryItems(imageInventoryRows(inventoryRows(data)));
  }
  const url = `${rootUrl(profile.baseUrl)}/images/models`;
  const data = await checkedJson(await providerFetch(profile, "image model discovery", url, { headers: headers(profile, url) }, transport), profile, "image model discovery", url);
  const rows = imageInventoryRows(inventoryRows(data)).filter((model: any) => explicitImageCapability(model) !== false);
  return Promise.all(rows.map(async (model: any): Promise<ModelInventoryItem> => {
    const id = String(model.id || model.key || "");
    let entries = pricingEntries(model.pricing);
    const endpointPath = String(model.endpoints || "");
    if (!entries.length && endpointPath) {
      try {
        const endpointUrl = new URL(endpointPath, `${rootUrl(profile.baseUrl)}/`).toString();
        const endpointData = await checkedJson(await providerFetch(profile, "image model pricing discovery", endpointUrl, { headers: headers(profile, endpointUrl) }, transport), profile, "image model pricing discovery", endpointUrl);
        entries = (Array.isArray(endpointData.endpoints) ? endpointData.endpoints : []).flatMap((endpoint: any) =>
          pricingEntries(endpoint.pricing, String(endpoint.provider_name || endpoint.provider_slug || ""))
        );
      } catch {
        // Model discovery remains useful when optional endpoint-level pricing is unavailable.
      }
    }
    return {
      id,
      displayName: String(model.name || model.display_name || model.id || model.key || ""),
      loaded: true,
      instanceId: id,
      contextLength: 0,
      ...(entries.length ? { pricing: { category: "image" as const, entries } } : {})
    };
  })).then((models) => models.filter((model) => model.id));
}
