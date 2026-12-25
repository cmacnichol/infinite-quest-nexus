import { manifestSchemaPolicyIssue } from "../../../packages/contracts/src/text-response-format.js";
import type {
  PromptCatalogKey,
  ProviderProfileInput,
  ProviderProfileUpdate,
  ProviderTextRequest
} from "../../../packages/contracts/src/index.js";
import {
  toSafeProviderConfiguration,
  assertProviderConfiguration,
  type ProviderApplication,
  type ProviderCandidate,
  type ProviderModelInventory,
  type ProviderPresetDetail,
  type ProviderPresetInventory,
  type ProviderProfileMutationResult,
  type ProviderProfileView,
  type ProviderRole,
  type PromptScope
} from "../../../packages/application/src/providers/index.js";
import { castFactPolicyOutputSchemaVersion, preferredCastVerification } from "../../../packages/contracts/src/campaign-cast-discovery.js";
import { TRACKING_PROVIDER_TYPES } from "../../../packages/contracts/src/campaign-character-settings.js";
import { normalizeTextSelection, selectionCompatibilityId } from "../../../packages/contracts/src/provider-selection.js";
import { isTextExecutionRole, isTextProviderRole } from "../../../packages/contracts/src/provider-roles.js";
import { modelAdvisories } from "../../../packages/contracts/src/provider-profile-view.js";
import { withCompatibleServer, type CompatibleServerChoice } from "../../../packages/contracts/src/compatible-server.js";
import { openAiProbeIdentity, providerBaseUrlSchema } from "../../../packages/contracts/src/provider-endpoint.js";
import type { ProviderRequest, ProviderResult } from "../../../packages/story-engine/src/index.js";
import { getProviderOutputSchema } from "../../../packages/story-engine/src/provider-output-schema.js";
import { originalProviderSchemaVersion, providerOutputSchemaVersionsV2, anthropicOutputSchemaVersions, getProviderOutputSchemaV2, openAiOutputSchemaVersions, selectProviderOutputSchemaV2 } from "../../../packages/contracts/src/provider-output-schema.js";
import type { ResponseFormatEligibilityV2Input } from "../../../packages/application/src/providers/response-format.js";
import { acceptsSchemasV1 } from "../../../packages/contracts/src/compatible-server.js";
import { capabilityRouteConfigHash, effectiveSchemaPolicy, providerEndpointIdentity, providerStreamingEnabled } from "../../../packages/contracts/src/provider-capability-identity.js";
import type { ModelParameterAdvertisement, ResponseSchemaOperation } from "../../../packages/contracts/src/text-response-format.js";
import { projectSafePresetDetail, projectSafePresetPage } from "../../../packages/contracts/src/provider-presets.js";
import { acceptsResponseContracts, acceptsResponseContractsV1 } from "../../../packages/contracts/src/text-provider-capabilities.js";
import { responseContractInvocationClosure, responseContractInvocationClosureV2 } from "../../../packages/domain/src/campaign-generation-policy.js";

type ApiRuntimeProviderAdapter = Readonly<{
  execution: Readonly<{
    text(
      scope: Readonly<{ ownerUserId: string }>,
      providerProfileId: string,
      providerRole: "text" | "intent" | "auxiliary",
      model?: string,
    ): Promise<Readonly<{
      model: string;
      execute(
        request: ProviderRequest,
        policy?: Readonly<{ maxOutputTokens?: number; temperature?: number }>,
      ): Promise<ProviderResult>;
    }>>;
  }>;
  storeCredential(ownerUserId: string, providerProfileId: string, credential: string | null): Promise<void>;
  discoverCandidateModelsWithCredential(
    candidate: ProviderCandidate,
    credential: string | null,
  ): Promise<ProviderModelInventory>;
  discoverCandidatePresetsWithCredential(candidate: ProviderCandidate, request: Readonly<{ offset: number; limit: number }>, credential: string | null): Promise<ProviderPresetInventory>;
  resolveCandidatePresetWithCredential(candidate: ProviderCandidate, slug: string, credential: string | null, signal?: AbortSignal): Promise<ProviderPresetDetail>;
  presetSaveAuthoritySnapshot(ownerUserId: string, providerProfileId: string, lock: boolean): Promise<Readonly<{ candidate: ProviderCandidate; hasCredential: boolean; readSavedCredential(): string | null; revision: string }> | null>;
}>;

type ProviderApiComposition = Readonly<{
  application: ProviderApplication;
  runtime: ApiRuntimeProviderAdapter;
  responseFormatCapabilities?: Readonly<{
    registryDigest: string;
    now?: () => string;
    nativeTextExecutionPlanAdmission?: boolean;
    eligibilityV2?(input: Omit<ResponseFormatEligibilityV2Input, "verifications">): Readonly<{
      status: string; reason: string; verification: Readonly<{ verifiedAt: string; expiresAt: string }> | null
    }>;
    eligibility(input: Readonly<{ advertisement: ModelParameterAdvertisement | null; providerType: "openrouter" | "openai_compatible" | "lmstudio"; endpointIdentity: string; apiRootIdentity?: string; model: string; routeConfigHash: string; adapterProtocol: "text-schema-adapter-v1"; operation: ResponseSchemaOperation; schemaHash: string; streaming: boolean; now: string; nativeOpenTrackerObjects: boolean }>): Readonly<{ status: string; reason: string; verification: Readonly<{ verifiedAt: string; expiresAt: string }> | null }>;
  }>;
  transaction<T>(work: (binding: Readonly<{
    application: ProviderApplication;
    runtime: ApiRuntimeProviderAdapter;
  }>) => Promise<T>): Promise<T>;
}>;

/** Diagnostic only. Never return another policy's evidence, status or expiry. */
function capabilityIdentity(
  profile: ProviderProfileView, model: string, advertisement: ModelParameterAdvertisement | null | undefined, now: string
) {
  return {
    endpointIdentity: providerEndpointIdentity(profile.baseUrl), ...openAiProbeIdentity(profile.providerType, profile.baseUrl),
    model, advertisement: advertisement ?? null, now, routeConfigHash: capabilityRouteConfigHash(profile.configuration)
  };
}

function explainVerificationPolicy(
  profile: ProviderProfileView,
  identity: ReturnType<typeof capabilityIdentity>,
  capabilities: NonNullable<ProviderApiComposition["responseFormatCapabilities"]>
) {
  const providerType = profile.providerType;
  const policy = effectiveSchemaPolicy(profile.configuration);
  if ((providerType !== "lmstudio" && providerType !== "openai_compatible") || policy === "legacy") {
    return (reason: string) => reason;
  }
  const routeConfigHash = capabilityRouteConfigHash({
    ...profile.configuration, textResponseFormatPolicy: policy === "auto" ? "required" : "auto"
  });
  const alternate = { ...identity, providerType, routeConfigHash } as const;
  return (reason: string, operation: ResponseFormatEligibilityV2Input["operation"], streaming: boolean) => {
    if (reason !== "missing_verification") return reason;
    const eligibilityV2 = capabilities.eligibilityV2;
    if (capabilities.nativeTextExecutionPlanAdmission && eligibilityV2) {
      const schema = selectProviderOutputSchemaV2(operation, candidate => eligibilityV2({
        ...alternate, operation, streaming, adapterProtocol: "text-schema-adapter-v2", schemaHash: candidate.schemaHash
      }).status === "verified");
      return schema ? "policy_mismatch" : reason;
    }
    if (operation !== "story" && operation !== "choices" && operation !== "continuity_review") return reason;
    const schema = getProviderOutputSchema(operation);
    return capabilities.eligibility({ ...alternate, operation, streaming, adapterProtocol: "text-schema-adapter-v1",
      schemaHash: schema.schemaHash, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
    }).status === "verified" ? "policy_mismatch" : reason;
  };
}

function responseFormatCapability(profile: ProviderProfileView, model: string, advertisement: ModelParameterAdvertisement | null | undefined, capabilities: ProviderApiComposition["responseFormatCapabilities"], textOutputUnsupported = false) {
  if (!isTextExecutionRole(profile.providerRole) || !capabilities) return undefined;
  const identity = capabilityIdentity(profile, model, advertisement, capabilities.now?.() ?? new Date().toISOString());
  const explain = explainVerificationPolicy(profile, identity, capabilities);
  const supportedProvider = acceptsResponseContractsV1(profile.providerType);
  const acceptsV1 = acceptsSchemasV1(profile.configuration);
  const streamingPrimary = providerStreamingEnabled(profile.configuration);
  const providerType = profile.providerType;
  const eligibilityV2 = capabilities.eligibilityV2;
  const useV2 = acceptsResponseContracts(providerType) && capabilities.nativeTextExecutionPlanAdmission && eligibilityV2
    && (providerType === "manifest" ? profile.configuration.textResponseFormatPolicy === "required"
      : effectiveSchemaPolicy(profile.configuration) === "required");
  const closure = useV2 ? responseContractInvocationClosureV2 : responseContractInvocationClosure;
  // Settings has no campaign. Show each Play Mode separately, with continuity review as optional evidence.
  const requirements = {
    game: closure({ streamingPrimary, storyOnly: false, continuityReview: "off" }),
    storyteller: closure({ streamingPrimary, storyOnly: true, continuityReview: "off" })
  };
  const operations = useV2 ? [...new Set([...requirements.game, ...requirements.storyteller, "continuity_review:nonstream"])].flatMap(key => {
    const [operation, mode] = key.split(":") as [ResponseFormatEligibilityV2Input["operation"], string];
    if (mode === "stream") return [];
    const eligible = (schemaHash: string, streaming: boolean) => eligibilityV2({
      ...identity, providerType, adapterProtocol: "text-schema-adapter-v2", operation, schemaHash, streaming
    });
    // A streamed Story must have a single schema that also works for whole-response recovery.
    // Preserve evidence for an unused delivery mode without letting it block an unstreamed profile.
    const modes = operation === "story" ? [false, true] : [false];
    const candidates = new Map<string, ReturnType<typeof eligible>[]>();
    const common = selectProviderOutputSchemaV2(operation, candidate => {
      const results = modes.map(stream => eligible(candidate.schemaHash, stream));
      candidates.set(candidate.schemaHash, results);
      return results.every(result => result.status === "verified" && result.verification);
    });
    const fallback = providerType === "anthropic" ? anthropicOutputSchemaVersions(operation)[0]!
      : providerType === "openai" ? openAiOutputSchemaVersions(operation)[0]! : getProviderOutputSchemaV2(operation);
    const selected = modes.map((stream, index) => {
      const find = (test: (result: ReturnType<typeof eligible>) => boolean) =>
        selectProviderOutputSchemaV2(operation, schema => {
          const result = candidates.get(schema.schemaHash)?.[index];
          return !!result && test(result);
        });
      return common && (streamingPrimary || operation !== "story") ? common
        : find(result => result.status === "verified" && !!result.verification)
          ?? find(result => result.reason === "expired")
          ?? fallback;
    });
    const split = streamingPrimary && !common && selected.length > 1 && selected.every(
      (schema, index) => candidates.get(schema.schemaHash)?.[index]?.status === "verified");
    return modes.map((stream, index) => {
      const schema = selected[index]!;
      const result = split ? { status: "unknown", reason: "no_common_version", verification: null }
        : candidates.get(schema.schemaHash)?.[index] ?? eligible(schema.schemaHash, stream);
      return capabilityOperation(operation, stream, schema, { ...result, reason: explain(result.reason, operation, stream) });
    });
  }) : ([
    ["story", true], ["story", false], ["choices", false], ["continuity_review", false]
  ] as const).map(([operation, streaming]) => {
    const schema = getProviderOutputSchema(operation);
    // Unknown and not unsupported: with Auto the operation works without a schema.
    const result = !acceptsV1 ? { status: "unknown", reason: "server_text_limits", verification: null }
      : supportedProvider ? capabilities.eligibility({
      ...identity, providerType: profile.providerType, adapterProtocol: "text-schema-adapter-v1",
      operation, schemaHash: schema.schemaHash, streaming, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
    }) : { status: "unknown", reason: "discovery_unavailable", verification: null };
    return capabilityOperation(operation, streaming, schema, { ...result, reason: explain(result.reason, operation, streaming) });
  });
  // Tracking always uses a nonstream V2 response contract, independently of the Story policy.
  // Prefer the newest fact policy just as scan preparation does. OpenRouter presets resolve only at admission.
  if (eligibilityV2 && acceptsResponseContracts(providerType) && TRACKING_PROVIDER_TYPES.includes(providerType)
    && profile.textSelection?.kind !== "openrouter_preset") {
    const operation = "cast_discovery";
    const candidates = (providerType === "openai" ? openAiOutputSchemaVersions(operation) : providerOutputSchemaVersionsV2(operation))
      .map(schema => ({ schema, result: eligibilityV2({
        ...identity, providerType, adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming: false
      }) }));
    const verified = candidates.filter(row => row.result.status === "verified" && row.result.verification);
    const preferred = preferredCastVerification(policy => verified.find(row =>
      originalProviderSchemaVersion(row.schema.version) === castFactPolicyOutputSchemaVersion[policy]));
    const { schema, result } = preferred ?? candidates.find(row => row.result.reason === "expired") ?? candidates[0]!;
    operations.push(capabilityOperation(operation, false, schema, { ...result, reason: explain(result.reason, operation, false) }));
  }
  return { version: 1 as const, model, expectedRegistryDigest: capabilities.registryDigest,
    advertisedAt: advertisement?.supportedParameters?.some(name => name === "response_format" || name === "structured_outputs")
      ? advertisement.discoveredAt : null, requirements,
    operations: textOutputUnsupported ? operations.map(row => ({ ...row, status: "unsupported",
      reason: "non_text_output", verifiedAt: null, expiresAt: null })) : operations };
}

function capabilityOperation(
  operation: ResponseFormatEligibilityV2Input["operation"],
  streaming: boolean,
  schema: Readonly<{ version: string; schemaHash: string }>,
  result: ReturnType<NonNullable<ProviderApiComposition["responseFormatCapabilities"]>["eligibility"]>
) {
  return { operation, streaming, status: result.status === "advertised" ? "unknown" : result.status,
    reason: result.reason, schemaVersion: schema.version, schemaHash: schema.schemaHash,
    verifiedAt: result.verification?.verifiedAt ?? null, expiresAt: result.verification?.expiresAt ?? null };
}

function profileResponse(
  profile: ProviderProfileView,
  mutation?: ProviderProfileMutationResult,
  capabilities?: ProviderApiComposition["responseFormatCapabilities"],
) {
  const configuration = mutation?.configurationProjection.kind === "same_request_echo"
    ? Object.freeze({ ...profile.configuration, ...mutation.configurationProjection.configuration })
    : profile.configuration;
  const baseUrl = providerBaseUrlSchema.safeParse(profile.baseUrl).data ?? "";
  return {
    id: profile.id,
    name: profile.name,
    providerType: profile.providerType,
    providerRole: profile.providerRole,
    baseUrl,
    defaultModel: profile.defaultModel,
    ...(profile.textSelection === undefined ? {} : { textSelection: profile.textSelection }),
    contextWindowTokens: profile.contextWindowTokens,
    maxOutputTokens: profile.maxOutputTokens,
    temperature: profile.temperature,
    requestTimeoutMs: profile.requestTimeoutMs,
    configuration,
    enabled: profile.enabled,
    isDefault: profile.isDefault,
    healthStatus: profile.health.status,
    consecutiveFailures: profile.health.consecutiveFailures,
    lastHealthCheckAt: profile.health.lastCheckedAt,
    lastHealthError: null,
    hasApiKey: profile.hasCredential,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    ...(baseUrl && isTextExecutionRole(profile.providerRole) && profile.defaultModel.trim().length > 0
      ? { responseFormatCapability: responseFormatCapability(profile, profile.defaultModel, null, capabilities) }
      : {})
  };
}

export type ProviderApiTransportAdapter = ReturnType<typeof createProviderApplicationAdapter>;

function assertTextSelectionRole(input: Readonly<{ providerRole: ProviderRole; textSelection?: unknown }>): void {
  if (input.textSelection !== undefined && !isTextProviderRole(input.providerRole)) {
    throw Object.assign(new Error("Text selections are available only for provider profiles that write text."), { statusCode: 400 });
  }
}

function candidateForPresetSave(ownerUserId: string, profile: ProviderProfileView | ProviderProfileInput | ProviderCandidate, selection: ReturnType<typeof normalizeTextSelection>, changes?: ProviderProfileUpdate): ProviderCandidate {
  return {
    ownerUserId, name: changes?.name ?? profile.name, providerType: profile.providerType, providerRole: profile.providerRole,
    baseUrl: changes?.baseUrl ?? profile.baseUrl, defaultModel: selectionCompatibilityId(selection), textSelection: selection,
    contextWindowTokens: changes?.contextWindowTokens ?? profile.contextWindowTokens,
    maxOutputTokens: changes?.maxOutputTokens ?? profile.maxOutputTokens,
    temperature: changes?.temperature ?? profile.temperature,
    requestTimeoutMs: changes?.requestTimeoutMs ?? profile.requestTimeoutMs,
    configuration: toSafeProviderConfiguration({ ...profile.configuration, ...changes?.configuration }),
    enabled: changes?.enabled ?? profile.enabled, isDefault: changes?.isDefault ?? profile.isDefault
  };
}

function updatedSelection(profile: Pick<ProviderCandidate, "providerType" | "providerRole" | "defaultModel" | "textSelection">, input: ProviderProfileUpdate) {
  if (!isTextProviderRole(profile.providerRole)) return undefined;
  return normalizeTextSelection({ providerType: profile.providerType, providerRole: profile.providerRole,
    defaultModel: input.defaultModel ?? (input.textSelection === undefined ? profile.defaultModel : selectionCompatibilityId(input.textSelection)),
    ...(input.textSelection === undefined && input.defaultModel !== undefined ? {} : { textSelection: input.textSelection ?? profile.textSelection }) });
}

function stalePresetSave(): never {
  throw Object.assign(new Error("Provider preset Save authority changed. Refresh the profile and try again."), { statusCode: 409, code: "preset_save_stale" });
}

export function createProviderApplicationAdapter(composition: ProviderApiComposition) {
  return Object.freeze({
    application: composition.application,
    async list(ownerUserId: string) {
      return (await composition.application.listProfiles({ ownerUserId })).map((profile) => profileResponse(profile, undefined, composition.responseFormatCapabilities));
    },

    async create(ownerUserId: string, input: ProviderProfileInput) {
      assertProviderConfiguration(input.configuration, input.providerRole, input.providerType);
      assertTextSelectionRole(input);
      const textSelection = isTextProviderRole(input.providerRole)
        ? normalizeTextSelection(input)
        : undefined;
      const defaultModel = textSelection ? selectionCompatibilityId(textSelection) : input.defaultModel;
      if (textSelection?.kind === "openrouter_preset") {
        await composition.runtime.resolveCandidatePresetWithCredential(candidateForPresetSave(ownerUserId, input, textSelection), textSelection.slug, input.apiKey ?? null);
      }
      return composition.transaction(async ({ application, runtime }) => {
        const mutation = await application.createProfile({
          ownerUserId,
          name: input.name,
          providerType: input.providerType,
          providerRole: input.providerRole,
          baseUrl: input.baseUrl,
          defaultModel,
          ...(textSelection === undefined ? {} : { textSelection }),
          contextWindowTokens: input.contextWindowTokens,
          maxOutputTokens: input.maxOutputTokens,
          temperature: input.temperature,
          requestTimeoutMs: input.requestTimeoutMs,
          configuration: toSafeProviderConfiguration(input.providerType === "openai_compatible" && isTextExecutionRole(input.providerRole)
            ? { textResponseFormatPolicy: "legacy", chatCompletions: { preset: "modern" }, ...input.configuration }
            : input.configuration),
          enabled: input.enabled,
          isDefault: input.isDefault
        });
        if (input.apiKey !== undefined) {
          await runtime.storeCredential(ownerUserId, mutation.profile.id, input.apiKey || null);
        }
        const profile = input.apiKey === undefined
          ? mutation.profile
          : { ...mutation.profile, hasCredential: Boolean(input.apiKey) };
        return profileResponse(profile, { ...mutation, profile }, composition.responseFormatCapabilities);
      });
    },

    async update(ownerUserId: string, providerProfileId: string, input: ProviderProfileUpdate) {
      assertProviderConfiguration(input.configuration);
      const textSelection = input.textSelection;
      const requiresAuthority = input.apiKey !== undefined || input.baseUrl !== undefined ||
        input.textSelection !== undefined || input.defaultModel !== undefined;
      const authority = requiresAuthority
        ? await composition.runtime.presetSaveAuthoritySnapshot(ownerUserId, providerProfileId, false)
        : null;
      const current = requiresAuthority ? authority?.candidate :
        (await composition.application.listProfiles({ownerUserId})).find(profile => profile.id === providerProfileId);
      if (!current) throw Object.assign(new Error("Provider profile not found."), {statusCode: 404});
      if (authority?.hasCredential && input.baseUrl !== undefined && input.baseUrl !== authority.candidate.baseUrl && !input.apiKey?.trim()) {
        throw Object.assign(new Error("A new API key is required when changing the endpoint of a credentialed provider."), {statusCode: 400});
      }
      assertProviderConfiguration(input.configuration, current.providerRole, current.providerType);
      const nextSelection = updatedSelection(current, input);
      if (current.providerType === "manifest" && isTextExecutionRole(current.providerRole)) {
        const issue = manifestSchemaPolicyIssue(nextSelection?.kind === "model" ? nextSelection.modelId : current.defaultModel,
          (input.configuration ?? current.configuration).textResponseFormatPolicy);
        if (issue) throw Object.assign(new Error(issue), { statusCode: 400 });
      }
      const selectionChanged = nextSelection && current.textSelection
        ? selectionCompatibilityId(nextSelection) !== selectionCompatibilityId(current.textSelection)
        : false;
      const needsPresetValidation = nextSelection?.kind === "openrouter_preset" &&
        (selectionChanged || input.baseUrl !== undefined && input.baseUrl !== current.baseUrl || input.apiKey !== undefined);
      if (needsPresetValidation) {
        if (!authority) stalePresetSave();
        const candidate = candidateForPresetSave(ownerUserId, authority.candidate, nextSelection, input);
        const credential = input.apiKey !== undefined ? input.apiKey || null : authority.readSavedCredential();
        await composition.runtime.resolveCandidatePresetWithCredential(candidate, nextSelection.slug, credential);
      }
      return composition.transaction(async ({ application, runtime }) => {
        if (authority && (await runtime.presetSaveAuthoritySnapshot(ownerUserId, providerProfileId, true))?.revision !== authority.revision) stalePresetSave();
        const mutation = await application.updateProfile({
          ownerUserId,
          providerProfileId,
          changes: {
            ...(input.name === undefined ? {} : { name: input.name }),
            ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
            ...(input.defaultModel === undefined && textSelection === undefined ? {} : {
              ...(input.defaultModel === undefined ? { defaultModel: selectionCompatibilityId(textSelection!) } : { defaultModel: input.defaultModel }),
              ...(textSelection === undefined ? {} : { textSelection })
            }),
            ...(input.contextWindowTokens === undefined ? {} : { contextWindowTokens: input.contextWindowTokens }),
            ...(input.maxOutputTokens === undefined ? {} : { maxOutputTokens: input.maxOutputTokens }),
            ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
            ...(input.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: input.requestTimeoutMs }),
            ...(input.configuration === undefined ? {} : {
              configuration: toSafeProviderConfiguration(input.configuration),
              ...(!Object.prototype.hasOwnProperty.call(input.configuration, "textExecutionOverrides") ? {} : {
                textExecutionOverrides: input.configuration.textExecutionOverrides === null
                  ? null
                  : toSafeProviderConfiguration(input.configuration).textExecutionOverrides
              })
            }),
            ...(input.enabled === undefined ? {} : { enabled: input.enabled }),
            ...(input.isDefault === undefined ? {} : { isDefault: input.isDefault })
          }
        });
        if (input.apiKey !== undefined) {
          await runtime.storeCredential(ownerUserId, providerProfileId, input.apiKey || null);
        }
        const profile = input.apiKey === undefined
          ? mutation.profile
          : { ...mutation.profile, hasCredential: Boolean(input.apiKey) };
        return profileResponse(profile, { ...mutation, profile }, composition.responseFormatCapabilities);
      });
    },

    async delete(ownerUserId: string, providerProfileId: string) {
      const deleted = await composition.application.deleteProfile({ ownerUserId, providerProfileId });
      return { deleted: true, id: deleted.id, name: deleted.name, provider_role: deleted.providerRole };
    },

    async setDefault(ownerUserId: string, providerProfileId: string) {
      const profile = (await composition.application.listProfiles({ ownerUserId }))
        .find((candidate) => candidate.id === providerProfileId);
      if (!profile) throw Object.assign(new Error("Enabled provider profile not found."), { statusCode: 404 });
      return profileResponse(await composition.application.setDefaultProfile({
        ownerUserId,
        providerProfileId,
        providerRole: profile.providerRole
      }), undefined, composition.responseFormatCapabilities);
    },

    /** `compatibleServer` is a choice that is not saved yet. The address and the credential stay those of the saved profile. */
    async models(ownerUserId: string, providerProfileId: string, requestedRole?: ProviderRole, refresh = false, compatibleServer?: CompatibleServerChoice) {
      const saved = (await composition.application.listProfiles({ ownerUserId }))
        .find((candidate) => candidate.id === providerProfileId);
      const profile = saved && compatibleServer !== undefined
        ? { ...saved, configuration: withCompatibleServer(saved.configuration, compatibleServer) } : saved;
      if (!profile) throw Object.assign(new Error("Provider profile not found."), { statusCode: 404 });
      const providerRole = requestedRole ?? profile.providerRole;
      if (profile.providerRole !== providerRole) {
        throw Object.assign(new Error("Provider profile role does not support the requested model inventory."), { statusCode: 400 });
      }
      if (compatibleServer) assertProviderConfiguration({ compatibleServer }, providerRole, profile.providerType);
      const inventory = await composition.application.listModels({
        ownerUserId,
        providerProfileId,
        providerRole,
        refresh,
        ...(compatibleServer === undefined ? {} : { compatibleServer })
      });
      const exposeTextResponseFormatMetadata = isTextExecutionRole(providerRole);
      return inventory.models.map((model) => ({
        id: model.id,
        displayName: model.name,
        loaded: model.loaded === true,
        instanceId: model.id,
        contextLength: model.contextWindowTokens ?? 0,
        ...(exposeTextResponseFormatMetadata ? modelAdvisories(model) : {}),
        ...(exposeTextResponseFormatMetadata && model.responseFormatAdvertisement ? { responseFormatAdvertisement: model.responseFormatAdvertisement } : {}),
        ...(exposeTextResponseFormatMetadata && composition.responseFormatCapabilities?.registryDigest ? { responseFormatRegistryDigest: composition.responseFormatCapabilities.registryDigest } : {}),
        ...(exposeTextResponseFormatMetadata ? { responseFormatCapability: responseFormatCapability(profile, model.id, model.responseFormatAdvertisement, composition.responseFormatCapabilities, model.textOutputUnsupported) } : {})
      }));
    },

    async presets(ownerUserId: string, providerProfileId: string, offset: number, limit: number, refresh = false, signal?: AbortSignal) {
      const profile = (await composition.application.listProfiles({ ownerUserId })).find((candidate) => candidate.id === providerProfileId);
      if (!profile) throw Object.assign(new Error("Provider profile not found."), { statusCode: 404 });
      if (!isTextProviderRole(profile.providerRole) || profile.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider profile is required."), { statusCode: 400 });
      return projectSafePresetPage((await composition.application.listPresets({ ownerUserId, providerProfileId, offset, limit, refresh, ...(signal ? { signal } : {}) })).page);
    },

    async preset(ownerUserId: string, providerProfileId: string, slug: string, signal?: AbortSignal) {
      const profile = (await composition.application.listProfiles({ ownerUserId })).find((candidate) => candidate.id === providerProfileId);
      if (!profile) throw Object.assign(new Error("Provider profile not found."), { statusCode: 404 });
      if (!isTextProviderRole(profile.providerRole) || profile.providerType !== "openrouter") throw Object.assign(new Error("OpenRouter text provider profile is required."), { statusCode: 400 });
      return projectSafePresetDetail((await composition.application.getPreset({ ownerUserId, providerProfileId, slug, ...(signal ? { signal } : {}) })).preset);
    },

    async discoverModels(ownerUserId: string, input: ProviderProfileInput) {
      assertProviderConfiguration(input.configuration, input.providerRole, input.providerType);
      assertTextSelectionRole(input);
      const textSelection = isTextProviderRole(input.providerRole)
        ? normalizeTextSelection(input)
        : undefined;
      const inventory = await composition.runtime.discoverCandidateModelsWithCredential({
        ownerUserId,
        name: input.name,
        providerType: input.providerType,
        providerRole: input.providerRole,
        baseUrl: input.baseUrl,
        defaultModel: textSelection ? selectionCompatibilityId(textSelection) : input.defaultModel,
        ...(textSelection === undefined ? {} : { textSelection }),
        contextWindowTokens: input.contextWindowTokens,
        maxOutputTokens: input.maxOutputTokens,
        temperature: input.temperature,
        requestTimeoutMs: input.requestTimeoutMs,
        configuration: toSafeProviderConfiguration(input.configuration),
        enabled: input.enabled,
        isDefault: input.isDefault
      }, input.apiKey ?? null);
      return inventory.models.map((model) => ({
        id: model.id,
        displayName: model.name,
        loaded: model.loaded === true,
        instanceId: model.id,
        contextLength: model.contextWindowTokens ?? 0,
        ...(isTextExecutionRole(input.providerRole) ? modelAdvisories(model) : {}),
        ...(isTextExecutionRole(input.providerRole) && model.responseFormatAdvertisement ? { responseFormatAdvertisement: model.responseFormatAdvertisement } : {}),
        ...(isTextExecutionRole(input.providerRole) && composition.responseFormatCapabilities?.registryDigest ? { responseFormatRegistryDigest: composition.responseFormatCapabilities.registryDigest } : {})
      }));
    },

    async discoverPresets(ownerUserId: string, input: ProviderProfileInput, offset: number, limit: number, signal?: AbortSignal) {
      assertProviderConfiguration(input.configuration, input.providerRole, input.providerType);
      assertTextSelectionRole(input);
      const textSelection = isTextProviderRole(input.providerRole) ? normalizeTextSelection(input) : undefined;
      const candidate: ProviderCandidate = { ownerUserId, name: input.name, providerType: input.providerType, providerRole: input.providerRole, baseUrl: input.baseUrl, defaultModel: textSelection ? selectionCompatibilityId(textSelection) : input.defaultModel, ...(textSelection ? { textSelection } : {}), contextWindowTokens: input.contextWindowTokens, maxOutputTokens: input.maxOutputTokens, temperature: input.temperature, requestTimeoutMs: input.requestTimeoutMs, configuration: toSafeProviderConfiguration(input.configuration), enabled: input.enabled, isDefault: input.isDefault };
      return projectSafePresetPage((await composition.runtime.discoverCandidatePresetsWithCredential(candidate, { offset, limit, ...(signal ? { signal } : {}) }, input.apiKey ?? null)).page);
    },

    async resolvePreset(ownerUserId: string, input: ProviderProfileInput, slug: string, signal?: AbortSignal) {
      assertProviderConfiguration(input.configuration, input.providerRole, input.providerType);
      assertTextSelectionRole(input);
      const textSelection = isTextProviderRole(input.providerRole) ? normalizeTextSelection(input) : undefined;
      const candidate: ProviderCandidate = { ownerUserId, name: input.name, providerType: input.providerType, providerRole: input.providerRole, baseUrl: input.baseUrl, defaultModel: textSelection ? selectionCompatibilityId(textSelection) : input.defaultModel, ...(textSelection ? { textSelection } : {}), contextWindowTokens: input.contextWindowTokens, maxOutputTokens: input.maxOutputTokens, temperature: input.temperature, requestTimeoutMs: input.requestTimeoutMs, configuration: toSafeProviderConfiguration(input.configuration), enabled: input.enabled, isDefault: input.isDefault };
      return projectSafePresetDetail((await composition.runtime.resolveCandidatePresetWithCredential(candidate, slug, input.apiKey ?? null, signal)).preset);
    },

    async generateText(ownerUserId: string, request: ProviderTextRequest) {
      const resolution = await composition.application.resolveDirect({
        ownerUserId,
        providerRole: "text",
        ...(request.providerProfileId === undefined ? {} : {
          selectedProviderProfileId: request.providerProfileId
        }),
        ...(request.model === undefined ? {} : { model: request.model })
      });
      if (resolution.status === "unconfigured") {
        throw Object.assign(new Error("Add a text provider or mark one as default in Provider Management."), { statusCode: 409 });
      }
      const selectedProfile = (await composition.application.listProfiles({ ownerUserId }))
        .find((profile) => profile.id === resolution.providerProfileId);
      if (!selectedProfile) throw Object.assign(new Error("Enabled text provider profile not found."), { statusCode: 400 });
      const selection = normalizeTextSelection({
        providerType: selectedProfile.providerType,
        providerRole: "text",
        defaultModel: resolution.model
      });
      if (selection.kind === "openrouter_preset" || selectedProfile.configuration.textResponseFormatPolicy === "required") {
        throw Object.assign(new Error("Generic text generation has no supported operation contract for this selection."), {
          code: "unsupported_operation", statusCode: 409
        });
      }
      const provider = await composition.runtime.execution.text(
        { ownerUserId },
        resolution.providerProfileId,
        "text",
        resolution.model
      );
      const systemPrompt = request.messages.filter((message) => message.role === "system")
        .map((message) => message.content).join("\n\n") || "Return only the requested result.";
      const input = request.messages.filter((message) => message.role !== "system")
        .map((message) => `${message.role}: ${message.content}`).join("\n\n");
      const result = await provider.execute({ systemPrompt, input });
      return {
        content: result.content,
        finishReason: result.finishReason,
        model: result.modelInstanceId || provider.model,
        ...(result.manifestRouting ? { manifestRouting: result.manifestRouting } : {}),
        usage: result.usage
      };
    },

    listPromptLibrary(ownerUserId: string, campaignId?: string) {
      const scope: PromptScope = campaignId
        ? { ownerUserId, scope: "campaign", campaignId }
        : { ownerUserId, scope: "application" };
      return composition.application.listPromptLibrary(scope);
    },

    previewPrompt(ownerUserId: string, input: Readonly<{ key: PromptCatalogKey; content: string; campaignId?: string }>) {
      return composition.application.previewPrompt({ ownerUserId, ...input });
    },

    savePromptOverride(ownerUserId: string, input: Readonly<{
      key: PromptCatalogKey;
      content: string;
      scope: "application" | "campaign";
      campaignId?: string;
      compatibilityAcknowledgement?: Readonly<{ requiredShapeVersion: string; protocolIdentity: string; contentHash: string }>;
    }>) {
      const scope = input.scope === "campaign"
        ? { ownerUserId, scope: "campaign" as const, campaignId: input.campaignId! }
        : { ownerUserId, scope: "application" as const };
      return composition.application.savePromptOverride({
        ...scope,
        key: input.key,
        content: input.content,
        ...(input.compatibilityAcknowledgement === undefined ? {} : { compatibilityAcknowledgement: input.compatibilityAcknowledgement })
      });
    },

    resetPromptOverride(ownerUserId: string, input: Readonly<{
      key: PromptCatalogKey;
      scope: "application" | "campaign";
      campaignId?: string;
      allCampaigns?: boolean;
    }>) {
      const scope = input.scope === "campaign"
        ? { ownerUserId, scope: "campaign" as const, campaignId: input.campaignId! }
        : { ownerUserId, scope: "application" as const };
      return composition.application.resetPromptOverride({ ...scope, key: input.key, ...(input.allCampaigns === undefined ? {} : { allCampaigns: input.allCampaigns }) });
    }
  });
}
