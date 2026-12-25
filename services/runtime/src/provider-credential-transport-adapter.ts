import type { TextDialectRevision } from "../../../packages/contracts/src/text-provider-capabilities.js";
import { openAiProbeIdentity, providerBaseUrlSchema } from "../../../packages/contracts/src/provider-endpoint.js";
import { createHash, randomUUID } from "node:crypto";
import type {
  ProviderHealthDiagnosticCode,
  ProviderHealthPort,
  ProviderCandidate,
  ProviderModelInventory,
  ProviderModelInventoryPort,
  ProviderPresetDetail,
  ProviderPresetInventory,
  ProviderRole,
  ProviderRuntimeLeasePort
} from "../../../packages/application/src/providers/index.js";
import { isExplicitResponseModel } from "../../../packages/application/src/providers/response-format.js";
import { contextLimitSource, modelAdvisories, normalizeTextSelection, projectProviderFailureEvidence, withoutModelPrices, type ProviderListingProblem, type TextModelSelection, withCompatibleServer } from "@infinite-quest/contracts";
import { isTextExecutionRole, isTextProviderRole } from "../../../packages/contracts/src/provider-roles.js";
import type { DatabaseClient } from "../../../packages/database/src/pool.js";
import {
  loadPrivateProviderCredentialRow,
  validateProviderConfiguration,
  writeEncryptedProviderCredential
} from "../../../packages/database/src/provider-repository.js";
import {
  callEmbeddingProvider,
  callTextProvider,
  decryptCredential,
  discoverEmbeddingModels,
  discoverImageModels,
  discoverModels,
  discoverOpenRouterPreset,
  discoverOpenRouterPresets,
  encryptCredential,
  imageReferenceLimit,
  pollImageProvider,
  ProviderHttpError,
  ProviderModelInventoryError,
  ProviderTransportError,
  submitImageProvider,
  type EmbeddingResult,
  type ImageProviderPollResult,
  type ImageProviderRequest,
  type ImageProviderSubmissionResult,
  type ProviderRequest,
  type ProviderResult,
  type ProviderTransport,
  type TextProviderProfile
} from "../../../packages/story-engine/src/index.js";
import { ProviderDestinationNotAllowedError } from "../../../packages/security/src/provider-network-policy.js";
import { resolveAuthoringContextWindowTokens } from "./source-authoring-budget.js";
import type { ProviderResponseFormatCapabilities } from "./provider-response-format-capabilities.js";
import { capabilityRouteConfigHash, providerEndpointIdentity, type ProviderCapabilityCacheKey } from "./provider-capability-cache.js";

export type RuntimeProviderDescriptor<R extends ProviderRole = ProviderRole> = Readonly<{
  id: string;
  name: string;
  providerRole: R;
  providerType: TextProviderProfile["providerType"];
  model: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  /** Opaque hash of the effective non-secret provider destination. */
  endpointIdentity?: string;
  apiRootIdentity?: string;
  configuration: Readonly<Record<string, unknown>>;
  /** The dialect revision frozen on the job this provider serves; set by the job's executor, never stored on a profile. */
  dialectRevision?: TextDialectRevision;
  /** The model the job froze as one whose listing has a cache-write price; set by the job's executor only. */
  cacheMarkerModel?: string;
  /** Opaque execution revision; it changes when any route/credential input changes. */
  executionRevision?: string;
  /** Same profile inputs hashed using the original unexpanded Chat settings. */
  historicalExecutionRevision?: string;
  /** Opaque authority revision for endpoint, owner-scoped role, enabled row, and credential material only. */
  authorityRevision?: string;
  textSelection?: TextModelSelection;
}>;

type RuntimeTextExecutionPolicy = Readonly<{
  maxOutputTokens?: number;
  temperature?: number;
  requestTimeoutMs?: number;
  /** Null preserves the model default even if the profile has since changed. */
  frozenReasoningEffort?: import("@infinite-quest/contracts").OpenAiReasoningEffort | null;
  /** An explicit null restores the original Chat wire on a pre-preset job. */
  frozenChatCompletions?: import("@infinite-quest/contracts").ChatCompletions | null;
}>;

export type RuntimeTextRole = "text" | "intent" | "auxiliary";

export type RuntimeTextExecution = RuntimeProviderDescriptor<RuntimeTextRole> & Readonly<{
  execute(
    request: ProviderRequest,
    policy?: RuntimeTextExecutionPolicy,
  ): Promise<ProviderResult>;
}>;

export type RuntimeEmbeddingExecution = RuntimeProviderDescriptor<"embedding"> & Readonly<{
  embed(documents: readonly string[]): Promise<EmbeddingResult>;
}>;

export type RuntimeImageExecution = RuntimeProviderDescriptor<"image"> & Readonly<{
  submit(request: ImageProviderRequest): Promise<ImageProviderSubmissionResult>;
  poll(remoteJobId: string): Promise<ImageProviderPollResult>;
  /** How many reference photos the model takes. Null when only an attempt can tell. */
  referenceLimit(): Promise<number | null>;
}>;

export type RuntimeProviderExecutionPort = Readonly<{
  text(
    scope: Readonly<{ ownerUserId: string }>,
    providerProfileId: string,
    /** A list accepts a profile of any of these roles; the returned execution names the stored one. */
    providerRole: RuntimeTextRole | readonly RuntimeTextRole[],
    model?: string,
    /** A caller-supplied selected-model cap may narrow, never enlarge, the profile cap. */
    verifiedModelContextWindowTokens?: number,
  ): Promise<RuntimeTextExecution>;
  embedding(
    scope: Readonly<{ ownerUserId: string }>,
    providerProfileId: string,
    providerRole: "embedding",
    model: string,
  ): Promise<RuntimeEmbeddingExecution>;
  image(
    scope: Readonly<{ ownerUserId: string }>,
    providerProfileId: string,
    model?: string,
  ): Promise<RuntimeImageExecution>;
}>;

export type RuntimeProviderAdapter = Readonly<{
  leases: ProviderRuntimeLeasePort;
  inventory: ProviderModelInventoryPort;
  execution: RuntimeProviderExecutionPort;
  storeCredential(ownerUserId: string, providerProfileId: string, credential: string | null): Promise<void>;
  discoverCandidateModelsWithCredential(
    candidate: ProviderCandidate,
    credential: string | null,
  ): Promise<ProviderModelInventory>;
  discoverCandidatePresetsWithCredential(candidate: ProviderCandidate, request: Readonly<{ offset: number; limit: number; signal?: AbortSignal }>, credential: string | null): Promise<ProviderPresetInventory>;
  resolveCandidatePresetWithCredential(candidate: ProviderCandidate, slug: string, credential: string | null, signal?: AbortSignal): Promise<ProviderPresetDetail>;
  presetSaveAuthoritySnapshot(ownerUserId: string, providerProfileId: string, lock: boolean): Promise<Readonly<{ candidate: ProviderCandidate; hasCredential: boolean; readSavedCredential(): string | null; revision: string }> | null>;
}>;

/** Says why the server did not reach the provider at all. The address itself stays out of it. */
function connectionProblem(error: unknown): ProviderListingProblem | null {
  // An address that is wrong in itself ("url") gets the general advice: no list of allowed addresses would help.
  if (error instanceof ProviderDestinationNotAllowedError) return ({ url: null, dns: "provider_host_not_found", address: "provider_address_not_allowed", redirect: "provider_redirected" } as const)[error.stage];
  if (!(error instanceof ProviderTransportError)) return null;
  return error.transport.timedOut ? "provider_no_answer" : "provider_unreachable";
}

function inventoryFailure(error: unknown): Error {
  if (error instanceof ProviderModelInventoryError) return error;
  const problem = connectionProblem(error);
  if (problem) return new ProviderModelInventoryError(problem);
  const message = "Provider model inventory is unavailable.";
  // Keep the gateway status and generic message for other callers. Only editor checks
  // project the validated rejection and original HTTP status from this fresh error.
  if (error instanceof ProviderHttpError) {
    const evidence = projectProviderFailureEvidence(error.providerFailure);
    if (evidence?.rejection) return new ProviderHttpError(502, null, message, evidence);
  }
  return Object.assign(new Error(message), { statusCode: 502 });
}

const LOADED_SIZES_MAX_AGE_MS = 60_000;

/**
 * A model that is loaded again can hold less than before, and LM Studio loads models by itself. A list that states loaded
 * sizes, or that can state them, is therefore read again soon. It is asked at every use, so a profile that has just been
 * named LM Studio does not keep the list from before that in any process.
 */
function inventoryMaxAgeMs(row: Readonly<{ providerType: string; configuration: Readonly<Record<string, unknown>> }>, stored: ProviderModelInventory): number {
  return row.providerType === "lmstudio" || contextLimitSource(row.configuration) === "lmstudio_model_list"
    || stored.models.some((model) => model.contextLimits?.loadedTokens !== undefined) ? LOADED_SIZES_MAX_AGE_MS : Number.POSITIVE_INFINITY;
}

function diagnostic(error: unknown): ProviderHealthDiagnosticCode {
  if (error instanceof ProviderModelInventoryError) return error.code === "model_list_forbidden" ? "authentication_failed" : "invalid_response";
  const message = error instanceof Error ? `${error.name} ${error.message}`.toLowerCase() : "";
  if (/401|403|auth|credential|token/.test(message)) return "authentication_failed";
  if (/429|rate.?limit/.test(message)) return "rate_limited";
  if (/timeout|abort/.test(message)) return "request_timeout";
  if (/network policy|destination.*allowed|private.*host/.test(message)) return "network_policy_denied";
  if (/model.*(missing|unavailable|not found)/.test(message)) return "model_unavailable";
  if (/response|json|parse|schema/.test(message)) return "invalid_response";
  if (/fetch|socket|connect|dns|transport/.test(message)) return "transport_failure";
  return "provider_unavailable";
}

export function createRuntimeProviderAdapter(options: Readonly<{
  capacity?: import("./text-provider-capacity.js").TextProviderCapacity;
  database: DatabaseClient;
  credentialSecret: string;
  transport: ProviderTransport;
  health: ProviderHealthPort;
  responseFormatCapabilities?: ProviderResponseFormatCapabilities;
  leaseDurationMs?: number;
}>): RuntimeProviderAdapter {
  const leaseDurationMs = options.leaseDurationMs ?? 60_000;
  const presetSummaryCache = new Map<string, Readonly<{ expiresAt: number; value: ProviderPresetInventory }>>();
  const presetSummaryCacheVersions = new Map<string, number>();

  async function load(ownerUserId: string, providerProfileId: string) {
    const row = await loadPrivateProviderCredentialRow(options.database, ownerUserId, providerProfileId);
    if (!row) throw Object.assign(new Error("Enabled provider profile not found."), { statusCode: 404 });
    if (!providerBaseUrlSchema.safeParse(row.baseUrl).success) {
      throw Object.assign(new Error("Replace the invalid provider base URL before using this profile."), { statusCode: 400 });
    }
    return row;
  }

  function opaqueReference(providerProfileId: string, hasCredential: boolean) {
    return hasCredential ? Object.freeze({
      kind: "provider_credential_reference" as const,
      referenceId: providerProfileId
    }) : null;
  }

  function transportProfile(row: Awaited<ReturnType<typeof load>>, model = row.defaultModel): TextProviderProfile {
    const apiKey = row.encryptedCredential
      ? decryptCredential(row.encryptedCredential, options.credentialSecret)
      : undefined;
    return {
      providerType: row.providerType,
      baseUrl: row.baseUrl,
      model,
      contextWindowTokens: row.contextWindowTokens,
      maxOutputTokens: row.maxOutputTokens,
      temperature: row.temperature,
      requestTimeoutMs: row.requestTimeoutMs,
      configuration: row.configuration,
      ...(apiKey ? { apiKey } : {})
    };
  }

  function descriptor<R extends ProviderRole>(
    row: Awaited<ReturnType<typeof load>>,
    providerRole: R,
    model = row.defaultModel,
    contextWindowTokens = row.contextWindowTokens,
  ): RuntimeProviderDescriptor<R> {
    return Object.freeze({
      id: row.providerProfileId,
      name: row.name,
      providerRole,
      providerType: row.providerType,
      model,
      contextWindowTokens,
      maxOutputTokens: row.maxOutputTokens,
      temperature: row.temperature,
      requestTimeoutMs: row.requestTimeoutMs,
      endpointIdentity: providerEndpointIdentity(row.baseUrl),
      ...openAiProbeIdentity(row.providerType, row.baseUrl),
      // Prices are read from the profile when a call is made (`transportProfile`); they are no part of a job's identity.
      configuration: Object.freeze({ ...withoutModelPrices(row.configuration) }),
      executionRevision: row.executionRevision,
      ...(row.historicalExecutionRevision ? { historicalExecutionRevision: row.historicalExecutionRevision } : {}),
      authorityRevision: row.authorityRevision,
      ...(row.textSelection === undefined ? {} : { textSelection: row.textSelection })
    });
  }

  function capabilityKey(row: Awaited<ReturnType<typeof load>>, ownerUserId: string, model = row.defaultModel): ProviderCapabilityCacheKey {
    return {
      ownerUserId,
      providerProfileId: row.providerProfileId,
      providerType: row.providerType,
      endpointIdentity: providerEndpointIdentity(row.baseUrl),
      model,
      routeConfigHash: capabilityRouteConfigHash(row.configuration),
      adapterProtocol: "text-schema-adapter-v1"
    };
  }

  const leases: ProviderRuntimeLeasePort = {
    async credentialReference(scope, providerProfileId) {
      const row = await load(scope.ownerUserId, providerProfileId);
      return {
        ownerUserId: scope.ownerUserId,
        providerProfileId,
        providerRole: row.providerRole,
        credential: opaqueReference(providerProfileId, Boolean(row.encryptedCredential))
      };
    },
    async leaseResolved(scope, providerProfileId, providerRole, model) {
      const row = await load(scope.ownerUserId, providerProfileId);
      if (row.providerRole !== providerRole) {
        throw Object.assign(new Error(`Enabled ${providerRole} provider profile not found.`), { statusCode: 404 });
      }
      if (providerRole === "embedding" && (!model?.trim() || model.trim().startsWith("@preset/"))) {
        throw Object.assign(new Error("Select an embedding model."), { statusCode: 400 });
      }
      const selectedModel = model.trim() || row.defaultModel.trim();
      if (!selectedModel) throw Object.assign(new Error("Select a model for this provider profile."), { statusCode: 400 });
      return {
        ownerUserId: scope.ownerUserId,
        leaseId: randomUUID(),
        providerProfileId,
        providerRole,
        baseUrl: row.baseUrl,
        model: selectedModel,
        requestTimeoutMs: row.requestTimeoutMs,
        configuration: row.configuration,
        credential: opaqueReference(providerProfileId, Boolean(row.encryptedCredential)),
        expiresAt: new Date(Date.now() + leaseDurationMs).toISOString()
      };
    }
  };

  const inventory: ProviderModelInventoryPort = {
    async listModels(request) {
      const saved = await load(request.ownerUserId, request.providerProfileId);
      const row = request.compatibleServer === undefined ? saved
        : { ...saved, configuration: withCompatibleServer(saved.configuration, request.compatibleServer) };
      if (row.providerRole !== request.providerRole) {
        throw Object.assign(new Error(`Enabled ${request.providerRole} provider profile not found.`), { statusCode: 404 });
      }
      try {
        const profile = transportProfile(row);
        // Jobs read the kept list, and they run with the saved choice. A list for another choice is not put there.
        const models = isTextExecutionRole(request.providerRole) && options.responseFormatCapabilities && request.compatibleServer === undefined
          ? (await options.responseFormatCapabilities.discoverInventory(
            capabilityKey(row, request.ownerUserId),
            async () => ({
              providerProfileId: request.providerProfileId,
              providerRole: request.providerRole,
              models: (await discoverModels(profile, options.transport)).map((value) => ({
                id: value.id,
                name: value.displayName,
                ...(value.loaded ? { loaded: true as const } : {}),
                ...(value.contextLength > 0 ? { contextWindowTokens: value.contextLength } : {}),
                ...modelAdvisories(value),
                ...(value.responseFormatAdvertisement ? { responseFormatAdvertisement: value.responseFormatAdvertisement } : {}),
                ...(value.promptCacheWritePriced ? { promptCacheWritePriced: true } : {})
              }))
            }), request.refresh === true, (stored) => inventoryMaxAgeMs(row, stored)
          )).models
          : (await (request.providerRole === "image"
          ? discoverImageModels(profile, options.transport)
          : request.providerRole === "embedding"
            ? discoverEmbeddingModels(profile, options.transport)
            : discoverModels(profile, options.transport)));
        await options.health.recordHealth({ ownerUserId: request.ownerUserId, providerProfileId: request.providerProfileId, outcome: "healthy" });
        return {
          providerProfileId: request.providerProfileId,
          providerRole: request.providerRole,
          models: models.map((value) => ({
            id: value.id,
            name: "displayName" in value ? value.displayName : value.name,
            ...(value.loaded ? { loaded: true as const } : {}),
            ...(() => { const contextWindowTokens = "contextLength" in value ? value.contextLength : value.contextWindowTokens; return contextWindowTokens !== undefined && contextWindowTokens > 0 ? { contextWindowTokens } : {}; })(),
            ...(isTextExecutionRole(request.providerRole) ? modelAdvisories(value) : {}),
            ...(isTextExecutionRole(request.providerRole) && value.responseFormatAdvertisement ? { responseFormatAdvertisement: value.responseFormatAdvertisement } : {}),
            ...(isTextExecutionRole(request.providerRole) && "promptCacheWritePriced" in value && value.promptCacheWritePriced ? { promptCacheWritePriced: true } : {})
          }))
        };
      } catch (error) {
        // LM Studio lists and generates through the same interface, so there it does say something about generation.
        if (error instanceof ProviderModelInventoryError && error.code !== "invalid_model_list" && row.providerType !== "lmstudio") {
          // A restricted list says nothing about generation health. Do not cache
          // this result, or report a successful inventory to a refresh caller.
          if (!request.refresh && isTextExecutionRole(request.providerRole) && isExplicitResponseModel(request.directModel ?? "")
            && (row.providerType === "openai" || row.providerType === "openai_compatible")
            && row.contextWindowTokens > 0 && row.maxOutputTokens > 0) {
            return { providerProfileId: request.providerProfileId, providerRole: request.providerRole, models: [] };
          }
          throw error;
        }
        await options.health.recordHealth({
          ownerUserId: request.ownerUserId,
          providerProfileId: request.providerProfileId,
          outcome: "failed",
          diagnosticCode: diagnostic(error)
        });
        throw inventoryFailure(error);
      }
    },
    discoverCandidateModels: (candidate) => discoverCandidateModels(candidate, null),
    async listPresets(request) {
      const row = await load(request.ownerUserId, request.providerProfileId);
      if (!isTextProviderRole(row.providerRole) || row.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider profile not found."), { statusCode: 404 });
      const credentialRevision = row.encryptedCredential
        ? `${row.encryptedCredential.keyVersion}|${row.encryptedCredential.nonce}|${row.encryptedCredential.authTag}|${row.encryptedCredential.ciphertext}`
        : "";
      const identity = createHash("sha256").update(`${request.ownerUserId}|${row.providerProfileId}|${row.baseUrl}|${credentialRevision}|${request.offset}|${request.limit}`).digest("hex");
      if (request.refresh) presetSummaryCache.delete(identity);
      const cached = presetSummaryCache.get(identity);
      if (cached && cached.expiresAt > Date.now()) return cached.value;
      const version = (presetSummaryCacheVersions.get(identity) ?? 0) + 1;
      presetSummaryCacheVersions.set(identity, version);
      const value = Object.freeze({ providerProfileId: request.providerProfileId, page: await discoverOpenRouterPresets(transportProfile(row), request, options.transport) });
      if (presetSummaryCacheVersions.get(identity) === version) presetSummaryCache.set(identity, Object.freeze({ expiresAt: Date.now() + 60_000, value }));
      return value;
    },
    async getPreset(request) {
      const row = await load(request.ownerUserId, request.providerProfileId);
      if (!isTextProviderRole(row.providerRole) || row.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider profile not found."), { statusCode: 404 });
      return Object.freeze({ providerProfileId: request.providerProfileId, preset: await discoverOpenRouterPreset(transportProfile(row), request.slug, options.transport, request.signal) });
    },
    async discoverCandidatePresets(candidate, request) {
      if (!isTextProviderRole(candidate.providerRole) || candidate.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider candidate is required."), { statusCode: 400 });
      const profile: TextProviderProfile = { providerType: candidate.providerType, baseUrl: candidate.baseUrl.replace(/\/+$/, ""), model: candidate.defaultModel, contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens, temperature: candidate.temperature, requestTimeoutMs: candidate.requestTimeoutMs, configuration: validateProviderConfiguration(candidate.providerType, candidate.configuration, candidate.providerRole) };
      return Object.freeze({ providerProfileId: null, page: await discoverOpenRouterPresets(profile, request, options.transport) });
    },
    async resolveCandidatePreset(candidate, slug, signal) {
      if (!isTextProviderRole(candidate.providerRole) || candidate.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider candidate is required."), { statusCode: 400 });
      const profile: TextProviderProfile = { providerType: candidate.providerType, baseUrl: candidate.baseUrl.replace(/\/+$/, ""), model: candidate.defaultModel, contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens, temperature: candidate.temperature, requestTimeoutMs: candidate.requestTimeoutMs, configuration: validateProviderConfiguration(candidate.providerType, candidate.configuration, candidate.providerRole) };
      return Object.freeze({ providerProfileId: null, preset: await discoverOpenRouterPreset(profile, slug, options.transport, signal) });
    }
  };

  async function discoverCandidateModels(
    candidate: ProviderCandidate,
    credential: string | null,
  ): Promise<ProviderModelInventory> {
    const configuration = validateProviderConfiguration(candidate.providerType, candidate.configuration, candidate.providerRole);
    const profile: TextProviderProfile = {
      providerType: candidate.providerType,
      baseUrl: candidate.baseUrl.replace(/\/+$/, ""),
      model: candidate.defaultModel,
      contextWindowTokens: candidate.contextWindowTokens,
      maxOutputTokens: candidate.maxOutputTokens,
      temperature: candidate.temperature,
      requestTimeoutMs: candidate.requestTimeoutMs,
      configuration,
      ...(credential?.trim() ? { apiKey: credential.trim() } : {})
    };
    try {
      const models = await (candidate.providerRole === "image"
        ? discoverImageModels(profile, options.transport)
        : candidate.providerRole === "embedding"
          ? discoverEmbeddingModels(profile, options.transport)
          : discoverModels(profile, options.transport));
      return {
        providerProfileId: null,
        providerRole: candidate.providerRole,
        models: models.map((value) => ({
          id: value.id,
          name: value.displayName,
          ...(value.loaded ? { loaded: true as const } : {}),
          ...(value.contextLength > 0 ? { contextWindowTokens: value.contextLength } : {}),
          ...(isTextExecutionRole(candidate.providerRole) ? modelAdvisories(value) : {}),
          ...(isTextExecutionRole(candidate.providerRole) && value.responseFormatAdvertisement ? { responseFormatAdvertisement: value.responseFormatAdvertisement } : {})
        }))
      };
    } catch (error) {
      throw inventoryFailure(error);
    }
  }

  const execution: RuntimeProviderExecutionPort = {
    async text(scope, providerProfileId, providerRole, model, verifiedModelContextWindowTokens) {
      const row = await load(scope.ownerUserId, providerProfileId);
      const roles = typeof providerRole === "string" ? [providerRole] : providerRole;
      const storedRole = roles.find((role) => role === row.providerRole);
      if (!storedRole) {
        throw Object.assign(new Error(`Enabled ${roles.join(" or ")} provider profile not found.`), { statusCode: 404 });
      }
      const selectedModel = model?.trim() || row.defaultModel;
      const contextWindowTokens = resolveAuthoringContextWindowTokens(row.contextWindowTokens, verifiedModelContextWindowTokens);
      return Object.freeze({
        ...descriptor(row, storedRole, selectedModel, contextWindowTokens),
        execute: (
          request: ProviderRequest,
          policy?: RuntimeTextExecutionPolicy,
        ) => {
          const { frozenChatCompletions, frozenReasoningEffort, ...limits } = policy ?? {};
          const profile = { ...transportProfile(row, selectedModel), ...limits };
          if (profile.providerType === "openai" && frozenReasoningEffort !== undefined) {
            profile.configuration = { ...profile.configuration, reasoningEffort: frozenReasoningEffort ?? undefined };
          }
          if (profile.providerType === "openai_compatible" && frozenChatCompletions !== undefined) {
            profile.configuration = { ...profile.configuration, chatCompletions: frozenChatCompletions ?? undefined };
          }
          return options.capacity ? options.capacity.execute({
            timeoutMs: profile.requestTimeoutMs ?? 300_000,
            streamed: Boolean(request.onChunk),
            ...(request.abortSignal ? { signal: request.abortSignal } : {})
          }, (signal) => callTextProvider(profile, { ...request, abortSignal: signal }, options.transport))
            : callTextProvider(profile, request, options.transport);
        }
      });
    },
    async embedding(scope, providerProfileId, providerRole, model) {
      const row = await load(scope.ownerUserId, providerProfileId);
      if (providerRole !== "embedding" || row.providerRole !== "embedding") {
        throw Object.assign(new Error("Enabled embedding provider profile not found."), { statusCode: 404 });
      }
      const selectedModel = model?.trim();
      if (!selectedModel || selectedModel.startsWith("@preset/")) {
        throw Object.assign(new Error("Select an embedding model."), { statusCode: 400 });
      }
      return Object.freeze({
        ...descriptor(row, providerRole, selectedModel),
        embed: (documents: readonly string[]) => callEmbeddingProvider(
          transportProfile(row, selectedModel),
          [...documents],
          options.transport
        )
      });
    },
    async image(scope, providerProfileId, model) {
      const row = await load(scope.ownerUserId, providerProfileId);
      if (row.providerRole !== "image") {
        throw Object.assign(new Error("Enabled image provider profile not found."), { statusCode: 404 });
      }
      const selectedModel = model?.trim() || row.defaultModel;
      return Object.freeze({
        ...descriptor(row, "image", selectedModel),
        submit: (request: ImageProviderRequest) => submitImageProvider(
          transportProfile(row, selectedModel),
          request,
          options.transport
        ),
        poll: (remoteJobId: string) => pollImageProvider(
          transportProfile(row, selectedModel),
          { remoteJobId },
          options.transport
        ),
        referenceLimit: () => imageReferenceLimit(transportProfile(row, selectedModel), options.transport)
      });
    }
  };

  return {
    leases,
    inventory,
    execution,
    discoverCandidateModelsWithCredential: discoverCandidateModels,
    async discoverCandidatePresetsWithCredential(candidate, request, credential) {
      if (!isTextProviderRole(candidate.providerRole) || candidate.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider candidate is required."), { statusCode: 400 });
      const profile: TextProviderProfile = { providerType: candidate.providerType, baseUrl: candidate.baseUrl.replace(/\/+$/, ""), model: candidate.defaultModel, contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens, temperature: candidate.temperature, requestTimeoutMs: candidate.requestTimeoutMs, configuration: validateProviderConfiguration(candidate.providerType, candidate.configuration, candidate.providerRole), ...(credential?.trim() ? { apiKey: credential.trim() } : {}) };
      return Object.freeze({ providerProfileId: null, page: await discoverOpenRouterPresets(profile, request, options.transport) });
    },
    async resolveCandidatePresetWithCredential(candidate, slug, credential, signal) {
      if (!isTextProviderRole(candidate.providerRole) || candidate.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider candidate is required."), { statusCode: 400 });
      const profile: TextProviderProfile = { providerType: candidate.providerType, baseUrl: candidate.baseUrl.replace(/\/+$/, ""), model: candidate.defaultModel, contextWindowTokens: candidate.contextWindowTokens, maxOutputTokens: candidate.maxOutputTokens, temperature: candidate.temperature, requestTimeoutMs: candidate.requestTimeoutMs, configuration: validateProviderConfiguration(candidate.providerType, candidate.configuration, candidate.providerRole), ...(credential?.trim() ? { apiKey: credential.trim() } : {}) };
      return Object.freeze({ providerProfileId: null, preset: await discoverOpenRouterPreset(profile, slug, options.transport, signal) });
    },
    async presetSaveAuthoritySnapshot(ownerUserId, providerProfileId, lock) {
      const result = await options.database.query<{
        name: string; provider_type: ProviderCandidate["providerType"]; provider_role: ProviderRole; base_url: string; default_model: string;
        text_selection: unknown; context_window_tokens: number; max_output_tokens: number; temperature: number; request_timeout_ms: number;
        configuration: unknown; enabled: boolean; is_default: boolean; encrypted_api_key: string | null; credential_nonce: string | null;
        credential_auth_tag: string | null; credential_key_version: number | null;
      }>(
        `SELECT name,provider_type,provider_role,base_url,default_model,text_selection,context_window_tokens,max_output_tokens,temperature,
                request_timeout_ms,configuration,enabled,is_default,encrypted_api_key,credential_nonce,credential_auth_tag,credential_key_version
           FROM provider_profiles WHERE id=$1 AND owner_user_id=$2${lock ? " FOR UPDATE" : ""}`,
        [providerProfileId, ownerUserId]
      );
      const row = result.rows[0];
      if (!row) return null;
      const textSelection = isTextProviderRole(row.provider_role)
        ? normalizeTextSelection({ providerType: row.provider_type, providerRole: row.provider_role, defaultModel: row.default_model,
          ...(row.text_selection === null || row.text_selection === undefined ? {} : { textSelection: row.text_selection as TextModelSelection }) })
        : undefined;
      const candidate = Object.freeze({
        ownerUserId, name: row.name, providerType: row.provider_type, providerRole: row.provider_role, baseUrl: row.base_url,
        defaultModel: row.default_model, ...(textSelection === undefined ? {} : { textSelection }),
        contextWindowTokens: row.context_window_tokens, maxOutputTokens: row.max_output_tokens, temperature: row.temperature,
        requestTimeoutMs: row.request_timeout_ms, configuration: validateProviderConfiguration(row.provider_type, row.configuration, row.provider_role),
        enabled: row.enabled, isDefault: row.is_default
      } as ProviderCandidate);
      const capturedCredential = row.encrypted_api_key && row.credential_nonce && row.credential_auth_tag && row.credential_key_version
        ? Object.freeze({ ciphertext: row.encrypted_api_key, nonce: row.credential_nonce, authTag: row.credential_auth_tag, keyVersion: row.credential_key_version })
        : null;
      const readSavedCredential = () => capturedCredential
        ? decryptCredential(capturedCredential, options.credentialSecret)
        : null;
      return Object.freeze({ candidate, hasCredential: Boolean(capturedCredential), readSavedCredential, revision: createHash("sha256").update(JSON.stringify(row)).digest("hex") });
    },
    async storeCredential(ownerUserId, providerProfileId, credential) {
      const encrypted = credential?.trim()
        ? encryptCredential(credential.trim(), options.credentialSecret)
        : null;
      await writeEncryptedProviderCredential(options.database, ownerUserId, providerProfileId, encrypted);
    }
  };
}
