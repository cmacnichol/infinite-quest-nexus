import { randomInt } from "node:crypto";
import type { TextDialectRevision } from "../../contracts/src/text-provider-capabilities.js";
import type { ProviderType } from "../../contracts/src/generation.js";
import type { PreparedResponseContract, PreparedResponseContractV2 } from "../../contracts/src/text-response-format.js";
import { logger } from "../../logger/src/index.js";
import { ProviderDestinationNotAllowedError } from "../../security/src/provider-network-policy.js";
import { imageSizeProblem, isGptImageModel } from "../../contracts/src/image-settings.js";
import type { PreparedProviderRequest, ProviderOutputBudget } from "./provider-request.js";
import {
  ProviderHttpError,
  ProviderTransportError,
  checkedJson,
  errorChain,
  headers,
  lmStudioRoot,
  logProviderTransportError,
  openAiRoot,
  providerFetch,
  providerTransportErrorDetails,
  rootUrl,
  type ProviderTransportDetails
} from "./provider-http.js";
import { discoverModels, ensureLmStudioModelLoaded, inventoryItems, inventoryRows, lmStudioModelRows } from "./provider-inventory.js";
import { advertisedOutput } from "./model-outputs.js";
import { openAiModelRows } from "./providers/text/openai-responses-models.js";
import { MAX_IMAGE_PROVIDER_RESPONSE_BYTES, ProviderResponseTooLargeError } from "./provider-response.js";
import {
  configureDefaultProviderTransport,
  createProviderTransport,
  defaultProviderTransport,
  type ProviderTransport
} from "./provider-transport.js";
import { combinedUsage, reportedProviderCost, reportedTokenCount } from "./provider-usage.js";
import { EmbeddingBatchError } from "../../domain/src/chronicle-embedding-capabilities.js";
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
import { callTextProvider } from "./providers/text/adapters.js";
import { isOpenAiEndpoint } from "./providers/text/openai-model.js";
import { sendPreparedProviderRequest } from "./providers/text/prepared.js";

export { ProviderModelInventoryError } from "./providers/text/openai-responses-models.js";
export {
  ProviderHttpError,
  ProviderTransportError,
  callTextProvider,
  configureDefaultProviderTransport,
  createProviderTransport,
  defaultProviderTransport,
  discoverModels,
  ensureLmStudioModelLoaded,
  logProviderTransportError,
  providerTransportErrorDetails,
  reportedProviderCost,
  sendPreparedProviderRequest,
  type ProviderTransport,
  type ProviderTransportDetails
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
  /** The dialect revision frozen on the job this profile serves. Absent means the first revision. */
  dialectRevision?: TextDialectRevision;
  /** The model whose listing had a cache-write price when the job was queued (frozen job input). */
  cacheMarkerModel?: string;
};

export type ProviderRequest = {
  /** The dialect revision frozen on the job this request belongs to. Absent means the profile's, then the first. */
  dialectRevision?: TextDialectRevision;
  /** The model whose listing had a cache-write price when the job was queued. Absent means the profile's, then none. */
  cacheMarkerModel?: string;
  /** Corroborated invocation inventory, never inferred from failure metadata. */
  knownProviderNames?: readonly string[];
  systemPrompt: string;
  input: string;
  previousResponseId?: string;
  recoveryInput?: string;
  rejectedResponse?: string;
  /** Wire probes use only the response and must not issue an extra inventory request. */
  skipPriceLookup?: boolean;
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
  /** Opaque provider-specific campaign key for OpenRouter or Manifest. It never enters the hashed body. */
  sessionKey?: string;
  /**
   * Opaque campaign key for OpenAI's `prompt_cache_key` field. On older models it also helps cache routing.
   * Unlike `sessionKey` it enters the hashed body, so every serializer of a campaign request must receive it.
   * Absent for a request without a campaign.
   */
  promptCacheKey?: string;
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
  manifestRouting?: import("../../contracts/src/manifest-routing.js").ManifestRouting;
  /**
   * `inputTokens` is the whole prompt for every provider type, cached tokens included. `cachedInputTokens` (read from
   * the cache) and `cacheWriteInputTokens` (written to it) are parts of it, absent when the provider did not report
   * them. Zero means a reported zero.
   */
  usage: { inputTokens: number; outputTokens: number; totalTokens: number; cachedInputTokens?: number; cacheWriteInputTokens?: number };
  /** False when the upstream omitted accounting; zero values then remain compatibility placeholders only. */
  usageReported?: boolean;
  /** The server says that it answered without enforcing the requested response schema. */
  schemaNotEnforced?: true;
  /** Valid observations remain useful even if conflicting or malformed details prevent pricing. */
  invalidPricingCounts?: true;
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

export type ModelInventoryItem = import("../../contracts/src/provider-profile-view.js").ModelAdvisories & {
  id: string;
  displayName: string;
  loaded: boolean;
  instanceId: string;
  contextLength: number;
  responseFormatAdvertisement?: { supportedParameters: readonly string[] | null; discoveredAt: string };
  /** True when an OpenRouter listing gives the model a cache-write price: the model caches only when asked. */
  promptCacheWritePriced?: boolean;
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
  /** Pictures that show who the people are, in the order in which the prompt numbers them. */
  referencePhotos?: ReadonlyArray<ImageReferencePhoto>;
};

export type ImageReferencePhoto = Readonly<{ bytes: Uint8Array; mimeType: "image/jpeg" }>;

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
  ["Embedding provider returned invalid result indices.", "embedding_result_indices_invalid"],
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
    const rejection = chain.find(item => item.code === "provider_invalid_prompt"
      || item.code === "provider_account_limit" || item.code === "provider_refusal");
    return {
      diagnosticCode: "provider_http_error",
      failureReason: rejection ? String(rejection.code) : providerHttpFailureReason(providerStatusCode)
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
  const billing = {
    responseId: typeof data?.id === "string" ? data.id : "",
    usage: {
      inputTokens: reportedTokenCount(data?.usage?.prompt_tokens) ?? 0,
      totalTokens: reportedTokenCount(data?.usage?.total_tokens) ?? 0
    },
    reportedCost: reportedProviderCost(data?.usage)
  };
  const rejected = (message: string) => new EmbeddingBatchError(message, billing);
  // All supported embedding endpoints use indexed results. Never guess positional association.
  const rows = Array.isArray(data?.data) ? data.data : [];
  if (rows.length !== inputs.length) throw rejected(`Embedding provider returned ${rows.length} vectors for ${inputs.length} inputs.`);
  const embeddings: number[][] = new Array(inputs.length);
  for (const row of rows) {
    const index = row?.index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= inputs.length || embeddings[index] !== undefined) {
      throw rejected("Embedding provider returned invalid result indices.");
    }
    const vector = row.embedding;
    if (!Array.isArray(vector) || !vector.length) throw rejected(`Embedding result ${index} did not contain a vector.`);
    if (vector.length > 16_000) throw rejected(`Embedding result ${index} exceeded the supported dimensionality.`);
    if (!vector.every(Number.isFinite)) throw rejected(`Embedding result ${index} contained a non-finite value.`);
    embeddings[index] = vector;
  }
  const dimensions = embeddings[0]?.length || 0;
  if (embeddings.some((embedding) => embedding.length !== dimensions)) throw rejected("Embedding provider returned vectors with inconsistent dimensions.");
  const configuredDimensions = profile.configuration?.embeddingDimensions;
  if (typeof configuredDimensions === "number" && dimensions !== configuredDimensions) {
    throw rejected("Embedding response dimensions do not match the configured capability.");
  }
  return { ...billing, embeddings, model: String(data.model || profile.model) };
}

function imageRequestOptions(profile: TextProviderProfile, request: ImageProviderRequest) {
  if (profile.providerType === "openrouter") return { aspect_ratio: request.aspectRatio };
  if (profile.providerType !== "openai_compatible" || !isGptImageModel(profile.model)) {
    // Some servers use the same seed whenever none is sent, and then draw the same picture for the same prompt.
    return { response_format: "b64_json", seed: randomInt(2 ** 31) };
  }
  const sizeProblem = imageSizeProblem(profile.model, request.size);
  if (sizeProblem) throw new Error(`Unsupported GPT Image size. ${sizeProblem}`);
  if (!["auto", "low", "medium", "high"].includes(request.quality)) throw new Error("Unsupported GPT Image quality.");
  if (!["png", "jpeg", "webp"].includes(request.outputFormat)) throw new Error("Unsupported GPT Image raster format.");
  // GPT Image always returns base64 and refuses the legacy response_format option.
  return {};
}

/** These image models read a prompt as an instruction, so they follow a written exclusion. Any other model tends to draw what a prompt names. */
const WRITTEN_EXCLUSION_MODEL = /^(?:[^/]+\/)*(?:(?:chat)?gpt-(?:\d[\w.]*-)?image|dall-e)(?:$|[-.:])/iu;

/** Where the exclusions go in a request to an images endpoint. */
function imageExclusions(profile: TextProviderProfile, request: ImageProviderRequest) {
  const exclusions = request.negativePrompt?.trim().replace(/[.\s]+$/u, "");
  if (!exclusions) return { prompt: request.prompt };
  // The endpoint of OpenAI refuses a field that it does not know.
  if (WRITTEN_EXCLUSION_MODEL.test(profile.model) || isOpenAiEndpoint(profile.baseUrl)) return { prompt: `${request.prompt}\n\nAvoid: ${exclusions}.` };
  // OpenRouter has no field for them.
  return { prompt: request.prompt, ...(profile.providerType === "openrouter" ? {} : { negative_prompt: exclusions }) };
}

const takesReferencePhotos = (providerType: ProviderType) => providerType === "openrouter" || providerType === "openai_compatible";

/**
 * How many pictures a model takes with a request. Null when only an attempt can tell, because the models list of a compatible
 * server does not say it.
 */
export async function imageReferenceLimit(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<number | null> {
  if (!takesReferencePhotos(profile.providerType)) return 0;
  if (profile.providerType === "openai_compatible") return isOpenAiEndpoint(profile.baseUrl) ? isGptImageModel(profile.model) ? 16 : 0 : null;
  const url = `${rootUrl(profile.baseUrl)}/images/models`;
  const data = await checkedJson(await providerFetch(profile, "image model discovery", url, { headers: headers(profile, url) }, transport), profile, "image model discovery", url);
  const limit = Number(inventoryRows(data).find((row: any) => row?.id === profile.model)?.supported_parameters?.input_references?.max);
  return Number.isInteger(limit) && limit > 0 ? limit : 0;
}

/** The edits endpoint is the one that takes pictures. It reads a form and not JSON. */
function imageEditForm(profile: TextProviderProfile, request: ImageProviderRequest, photos: readonly ImageReferencePhoto[], count: number): FormData {
  const form = new FormData();
  const fields = {
    model: profile.model,
    ...imageExclusions(profile, request),
    ...(request.size === "auto" ? {} : { size: request.size }),
    quality: request.quality,
    // Other servers make one picture for each request, and some refuse a number or a file format that they do not know.
    ...(isGptImageModel(profile.model) ? { n: count, output_format: request.outputFormat } : {}),
    ...imageRequestOptions(profile, request)
  };
  for (const [name, value] of Object.entries(fields)) form.append(name, String(value));
  for (const [index, photo] of photos.entries()) form.append("image[]", new Blob([new Uint8Array(photo.bytes)], { type: photo.mimeType }), `image-${index + 1}.jpg`);
  return form;
}

function signedMediaType(base64: string): ImageProviderResult["mimeType"] | null {
  const start = Buffer.from(base64.slice(0, 16), "base64").toString("latin1");
  if (start.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (start.startsWith("\xff\xd8\xff")) return "image/jpeg";
  return start.startsWith("RIFF") && start.endsWith("WEBP") ? "image/webp" : null;
}

function returnedImage(image: any, outputFormat: ImageProviderRequest["outputFormat"]): Extract<ImageProviderArtifact, { source: "base64" }> {
  const base64 = String(image?.b64_json || "").replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").trim();
  if (!base64) {
    if (image?.url) throw new Error("The image provider returned only a temporary URL. Configure it to return base64 image data so Nexus can persist the asset safely.");
    throw new Error("The image provider response did not contain base64 image data.");
  }
  // A server may return PNG whatever was asked for. The picture itself says so, when the response does not.
  const mediaType = String(image?.media_type || signedMediaType(base64) || `image/${outputFormat}`).toLowerCase();
  if (!(["image/png", "image/jpeg", "image/webp"] as const).includes(mediaType as "image/png" | "image/jpeg" | "image/webp")) {
    throw new Error(`The image provider returned unsupported media type '${mediaType}'.`);
  }
  return { source: "base64", base64, mimeType: mediaType as ImageProviderResult["mimeType"] };
}

export async function callImageProvider(
  profile: TextProviderProfile,
  request: ImageProviderRequest,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ImageProviderResult> {
  await ensureLmStudioModelLoaded(profile, "image model loading", transport);
  const base = profile.providerType === "openrouter" ? rootUrl(profile.baseUrl) : openAiRoot(profile.baseUrl);
  const photos = request.referencePhotos ?? [];
  const edits = photos.length > 0 && profile.providerType !== "openrouter";
  const url = profile.providerType === "openrouter" ? `${base}/images` : `${base}/images/${edits ? "edits" : "generations"}`;
  const { "content-type": json, ...formHeaders } = headers(profile, url);
  const send = async (count: number) => checkedJson(await providerFetch(profile, "image generation", url, {
    method: "POST",
    // The content type of a form has a boundary, which is only known when it is sent.
    headers: edits ? formHeaders : headers(profile, url),
    body: edits ? imageEditForm(profile, request, photos, count) : JSON.stringify({
      model: profile.model,
      ...imageExclusions(profile, request),
      n: count,
      // Without a size the provider chooses one. Not every compatible server knows the word "auto".
      ...(request.size === "auto" ? {} : { size: request.size }),
      quality: request.quality,
      output_format: request.outputFormat,
      ...imageRequestOptions(profile, request),
      ...(photos.length ? { input_references: photos.map((photo) => ({
        type: "image_url", image_url: { url: `data:${photo.mimeType};base64,${Buffer.from(photo.bytes).toString("base64")}` }
      })) } : {})
    })
  }, transport), profile, "image generation", url, MAX_IMAGE_PROVIDER_RESPONSE_BYTES);

  const wanted = request.imageCount ?? 1;
  const artifacts: Extract<ImageProviderArtifact, { source: "base64" }>[] = [];
  const responses: any[] = [];
  // Some servers make one picture for each request, whatever number was asked for. The missing ones are asked for again.
  while (artifacts.length < wanted) {
    const missing = wanted - artifacts.length;
    const data = await send(missing);
    const images: any[] = Array.isArray(data.data) ? data.data : [];
    if (!images.length) throw new Error("The image provider response did not contain image data.");
    for (const image of images) {
      const artifact = returnedImage(image, request.outputFormat);
      // Too many pictures are all handed on: the job that asked for them refuses them, because it cannot tell which one is meant.
      if (images.length <= missing && artifacts.some(({ base64 }) => base64 === artifact.base64)) {
        // It ignores the seed, so asking once more would change nothing.
        throw Object.assign(new Error("The image provider returned the same picture twice. Set \"Pictures per segment\" to 1 for this campaign."), { code: "image_repeated", permanent: true });
      }
      artifacts.push(artifact);
    }
    responses.push(data);
  }
  const [data] = responses, first = artifacts[0]!;
  return {
    base64: first.base64,
    mimeType: first.mimeType,
    artifacts,
    responseId: String(data.id || data.data[0]?.id || ""),
    ...combinedUsage(responses.map(({ usage }) => usage && typeof usage === "object" ? usage : {})),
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
  // Dropping them in silence would leave a prompt that speaks of pictures the model never saw.
  if (request.referencePhotos?.length && !takesReferencePhotos(profile.providerType)) throw new Error(`Image provider '${profile.providerType}' takes no reference photos.`);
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


const IMAGE_GENERATION_PATTERN = /(?:^|[^a-z])(?:image(?:[-_ ]generation)?|text[-_ ]to[-_ ]image|diffusion|stable[-_ ]diffusion|sdxl|flux|dall[-_ ]?e|gpt[-_ ]image|imagen|ideogram|seedream|qwen[-_ ]image|recraft|hidream|krea|kolors|pixart|kandinsky|omnigen|cogview|hunyuan[-_ ]?image|mage[-_ ]flow)(?:$|[^a-z])/i;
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
  const output = advertisedOutput(model, "image", imageFlags.length ? imageFlags.some(Boolean) : undefined);
  if (output !== null) return output;

  const roleFields = [model?.type, model?.kind, model?.task, model?.pipeline_tag, model?.pipelineTag, architecture.modality, model?.capabilities];
  const advertisedRoles = roleFields.flatMap(stringValues);
  if (advertisedRoles.some((value) => IMAGE_GENERATION_PATTERN.test(value))) return true;
  if (advertisedRoles.some((value) => NON_IMAGE_OUTPUT_PATTERN.test(value))) return false;
  return null;
}

function imageInventoryRows(models: any[]): any[] {
  const assessed = models.map((model) => {
    const capability = explicitImageCapability(model);
    // The ID can be a short name of the operator's own, and the readable name say which model it is.
    const identity = [model?.id, model?.key, model?.name, model?.display_name].flatMap(stringValues).join(" ");
    return { model, capability, nameMatch: capability === null && IMAGE_GENERATION_PATTERN.test(identity) };
  });
  const imageModels = assessed.filter(({ capability, nameMatch }) => capability === true || nameMatch);
  // Without a known image model, the ones that say nothing may be it. Only a model that says otherwise is left out.
  return (imageModels.length ? imageModels : assessed.filter(({ capability }) => capability !== false)).map(({ model }) => model);
}


export async function discoverEmbeddingModels(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ModelInventoryItem[]> {
  if (profile.providerType !== "openrouter") return discoverModels(profile, transport, undefined, "embedding");
  const url = `${rootUrl(profile.baseUrl)}/embeddings/models`;
  const data = await checkedJson(await providerFetch(profile, "embedding model discovery", url, { headers: headers(profile, url) }, transport), profile, "embedding model discovery", url);
  return inventoryRows(data).filter(model => advertisedOutput(model, "embedding") !== false).map((model: any) => ({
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
  if (profile.providerType === "openai_compatible") {
    return inventoryItems(imageInventoryRows(await openAiModelRows(profile, transport, "image model discovery")));
  }
  if (profile.providerType !== "openrouter") {
    if (profile.providerType === "lmstudio") return inventoryItems(imageInventoryRows(await lmStudioModelRows(profile, transport, "image model discovery")));
    const url = `${openAiRoot(profile.baseUrl)}/models`;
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
