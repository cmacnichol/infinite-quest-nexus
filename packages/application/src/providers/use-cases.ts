import type {
  ProviderApplication,
  ProviderApplicationDependencies
} from "./ports.js";
import type {
  ImmutablePromptSnapshot,
  PromptSnapshotEntry,
  PromptSnapshotVersion,
  SafeProviderConfiguration,
  SafeProviderConfigurationFields
} from "./types.js";
import { allowsOpenAiReasoning, isTextExecutionRole, isTextProviderRole, openAiReasoningEffortSchema, chatCompletionsSchema, compatibleServerSchema, continuityReviewExecutionPolicySchema, modelPricesSchema, textExecutionOverridesSchema } from "@infinite-quest/contracts";

function freezeConfiguration(configuration: SafeProviderConfiguration): SafeProviderConfiguration {
  return Object.freeze({ ...configuration }) as SafeProviderConfiguration;
}

const BOOLEAN_CONFIGURATION_KEYS = new Set([
  "streaming",
  "streamingSupport",
  "modelDiscoveryEnabled",
  "allowPrivateArtifactHosts"
]);
const NUMBER_CONFIGURATION_KEYS = new Set([
  "defaultWidth",
  "defaultHeight",
  "defaultImageCount",
  "defaultSteps",
  "defaultGuidance",
  "defaultSeed",
  "defaultPreviewCount",
  "pollIntervalMs",
  "maximumPollIntervalMs",
  "generationTimeoutMs",
  "maximumAttempts"
]);
const STRING_CONFIGURATION_KEYS = new Set([
  "httpReferer",
  "defaultAspectRatio",
  "defaultSizePreset",
  "defaultSampler",
  "defaultScheduler"
]);
const EMBEDDING_NUMBER_CONFIGURATION_RANGES = new Map<string, readonly [number, number]>([
  ["embeddingMaxInputTokens", [128, 1_000_000]],
  ["embeddingMaxBatchItems", [1, 128]],
  ["embeddingMaxBatchTokens", [128, 4_000_000]],
  ["embeddingDimensions", [1, 16_000]],
  ["embeddingMaxRetries", [0, 5]]
]);

function isSafeConfigurationEntry(key: string, value: unknown): boolean {
  const embeddingRange = EMBEDDING_NUMBER_CONFIGURATION_RANGES.get(key);
  if (embeddingRange) {
    return typeof value === "number" && Number.isSafeInteger(value)
      && value >= embeddingRange[0] && value <= embeddingRange[1];
  }
  if (key === "trackingConcurrency") {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= 1000;
  }
  if (key === "retryLimit") {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  }
  if (BOOLEAN_CONFIGURATION_KEYS.has(key)) return typeof value === "boolean";
  if (NUMBER_CONFIGURATION_KEYS.has(key)) return typeof value === "number" && Number.isFinite(value);
  if (STRING_CONFIGURATION_KEYS.has(key)) return typeof value === "string";
  if (key === "network") return value === "fast" || value === "relaxed";
  if (key === "tokenType") return value === "auto" || value === "sogni" || value === "spark";
  if (key === "contentFilter") return value === "enabled" || value === "disabled";
  if (key === "textResponseFormatPolicy") return value === "legacy" || value === "auto" || value === "required";
  if (key === "reasoningEffort") return openAiReasoningEffortSchema.safeParse(value).success;
  if (key === "chatCompletions") return chatCompletionsSchema.safeParse(value).success;
  if (key === "compatibleServer") return compatibleServerSchema.safeParse(value).success;
  if (key === "promptCacheLifetime") return value === "5m" || value === "1h";
  if (key === "textExecutionOverrides") return textExecutionOverridesSchema.safeParse(value).success;
  if (key === "continuityReviewExecutionPolicy") return value === null || continuityReviewExecutionPolicySchema.safeParse(value).success;
  if (key === "modelPrices") return modelPricesSchema.safeParse(value).success;
  if (key === "defaultOutputFormat") return value === "png" || value === "jpeg" || value === "webp";
  if (key === "defaultQuality") {
    return value === "auto" || value === "low" || value === "medium" || value === "high";
  }
  return false;
}

/** Projects untrusted or stored configuration onto the closed safe contract. */
export function toSafeProviderConfiguration(configuration: unknown): SafeProviderConfiguration {
  const source = configuration && typeof configuration === "object" && !Array.isArray(configuration)
    ? configuration as Readonly<Record<string, unknown>>
    : {};
  const safeFields = Object.fromEntries(
    Object.entries(source).filter(([key, value]) => isSafeConfigurationEntry(key, value)),
  ) as SafeProviderConfigurationFields;
  return Object.freeze(safeFields) as SafeProviderConfiguration;
}

/** Reject an explicitly supplied invalid policy before safe-field projection. */
export function assertResponseFormatPolicy(configuration: unknown): void {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) return;
  const value = (configuration as Record<string, unknown>).textResponseFormatPolicy;
  if (value !== undefined && value !== "legacy" && value !== "auto" && value !== "required") {
    throw Object.assign(new Error("textResponseFormatPolicy must be legacy, auto, or required."), { statusCode: 400 });
  }
}

/** Reject malformed explicit override intent before the safe allowlist can drop it. */
export function assertTextExecutionOverrides(configuration: unknown, providerRole?: string): void {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) return;
  const source = configuration as Record<string, unknown>;
  if (!("textExecutionOverrides" in source) || source.textExecutionOverrides === undefined) return;
  if (providerRole !== undefined && !isTextProviderRole(providerRole)) {
    throw Object.assign(new Error("Text execution overrides are available only for provider profiles that write text."), { statusCode: 400 });
  }
  if (source.textExecutionOverrides === null) return;
  if (!textExecutionOverridesSchema.safeParse(source.textExecutionOverrides).success) {
    throw Object.assign(new Error("textExecutionOverrides must match the strict text generation override contract."), { statusCode: 400 });
  }
}

export function assertContinuityReviewExecutionPolicy(configuration: unknown, providerRole?: string): void {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) return;
  const source = configuration as Record<string, unknown>;
  if (!("continuityReviewExecutionPolicy" in source) || source.continuityReviewExecutionPolicy === undefined || source.continuityReviewExecutionPolicy === null) return;
  if (providerRole !== undefined && providerRole !== "text") {
    throw Object.assign(new Error("Continuity reviewer execution policy is available only for text provider profiles."), { statusCode: 400 });
  }
  if (!continuityReviewExecutionPolicySchema.safeParse(source.continuityReviewExecutionPolicy).success) {
    throw Object.assign(new Error("continuityReviewExecutionPolicy must match the strict reviewer execution contract."), { statusCode: 400 });
  }
}

/** Reject an explicitly supplied cache lifetime the safe allowlist would otherwise drop. */
export function assertPromptCacheLifetime(configuration: unknown): void {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) return;
  const value = (configuration as Record<string, unknown>).promptCacheLifetime;
  if (value !== undefined && value !== "5m" && value !== "1h") {
    throw Object.assign(new Error("promptCacheLifetime must be 5m or 1h."), { statusCode: 400 });
  }
}

/** Reject explicitly supplied prices that are malformed, or that are set on a profile that generates no text. */
export function assertModelPrices(configuration: unknown, providerRole?: string): void {
  if (!configuration || typeof configuration !== "object" || Array.isArray(configuration)) return;
  const source = configuration as Record<string, unknown>;
  if (source.modelPrices === undefined) return;
  if (providerRole !== undefined && !isTextProviderRole(providerRole)) {
    throw Object.assign(new Error("Model prices are available only for provider profiles that write text."), { statusCode: 400 });
  }
  if (!modelPricesSchema.safeParse(source.modelPrices).success) {
    throw Object.assign(new Error("modelPrices must give an input and an output price per model, in US dollars per token."), { statusCode: 400 });
  }
}

export function assertProviderConfiguration(configuration: unknown, providerRole?: string, providerType?: string): void {
  if (configuration && typeof configuration === "object" && "reasoningEffort" in configuration
    && (!allowsOpenAiReasoning(providerType, providerRole)
      || !openAiReasoningEffortSchema.safeParse(configuration.reasoningEffort).success)) {
    throw Object.assign(new Error("Reasoning effort requires a native OpenAI profile that writes text, and a valid effort."), { statusCode: 400 });
  }
  if (configuration && typeof configuration === "object" && "chatCompletions" in configuration
    && ((providerRole !== undefined && !isTextExecutionRole(providerRole)) || (providerType !== undefined && providerType !== "openai_compatible")
      || !chatCompletionsSchema.safeParse(configuration.chatCompletions).success)) {
    throw Object.assign(new Error("Chat presets require a compatible text profile and valid Chat settings."), { statusCode: 400 });
  }
  if (configuration && typeof configuration === "object" && "compatibleServer" in configuration && configuration.compatibleServer !== undefined
    && ((providerRole !== undefined && !isTextExecutionRole(providerRole)) || (providerType !== undefined && providerType !== "openai_compatible")
      || !compatibleServerSchema.safeParse(configuration.compatibleServer).success)) {
    throw Object.assign(new Error("compatibleServer requires a compatible text profile and a known server."), { statusCode: 400 });
  }
  assertResponseFormatPolicy(configuration);
  assertPromptCacheLifetime(configuration);
  assertModelPrices(configuration, providerRole);
  assertTextExecutionOverrides(configuration, providerRole);
  assertContinuityReviewExecutionPolicy(configuration, providerRole);
}

function immutablePromptSnapshot(version: PromptSnapshotVersion): PromptSnapshotVersion {
  const snapshot = Object.fromEntries(Object.entries(version.snapshot).map(([key, entry]) => [
    key,
    Object.freeze({ ...(entry as PromptSnapshotEntry) })
  ])) as ImmutablePromptSnapshot;
  return Object.freeze({
    catalogVersion: version.catalogVersion,
    protocolVersion: version.protocolVersion,
    snapshot: Object.freeze(snapshot)
  });
}

/** Platform-free delegation surface; database and credential adapters arrive in 14d2. */
export function createProviderApplication(
  dependencies: ProviderApplicationDependencies,
): ProviderApplication {
  return {
    listProfiles: (scope) => dependencies.profiles.listProfiles(scope),
    createProfile: async (command) => {
      assertProviderConfiguration(command.configuration, command.providerRole, command.providerType);
      return ({ profile: await dependencies.profiles.createProfile(command),
      configurationProjection: {
        kind: "same_request_echo",
        configuration: freezeConfiguration(command.configuration)
      } });
    },
    updateProfile: async (command) => {
      assertProviderConfiguration(command.changes.configuration);
      const profile = await dependencies.profiles.updateProfile(command);
      return {
        profile,
        configurationProjection: command.changes.configuration === undefined
          ? { kind: "sanitized_read" }
          : {
              kind: "same_request_echo",
              configuration: freezeConfiguration(command.changes.configuration)
            }
      };
    },
    deleteProfile: (command) => dependencies.profiles.deleteProfile(command),
    setDefaultProfile: (command) => dependencies.profiles.setDefaultProfile(command),
    listModels: (request) => dependencies.inventory.listModels(request),
    discoverCandidateModels: (candidate) => { assertProviderConfiguration(candidate.configuration, candidate.providerRole, candidate.providerType); return dependencies.inventory.discoverCandidateModels(candidate); },
    listPresets: (request) => dependencies.inventory.listPresets(request),
    getPreset: (request) => dependencies.inventory.getPreset(request),
    discoverCandidatePresets: (candidate, request) => dependencies.inventory.discoverCandidatePresets(candidate, request),
    resolveCandidatePreset: (candidate, slug) => dependencies.inventory.resolveCandidatePreset(candidate, slug),
    recordHealth: (record) => dependencies.health.recordHealth(record),
    resolveDirect: (request) => dependencies.resolution.resolveDirect(request),
    resolveEmbedding: async (request) => {
      const model = request.model?.trim();
      if (!request.selectedProviderProfileId || !model || model.startsWith("@preset/")) {
        return { status: "unconfigured", requestedRole: "embedding", resolvedRole: null, source: "none" };
      }
      return dependencies.resolution.resolveEmbedding({ ...request, model });
    },
    listPromptLibrary: (scope) => dependencies.prompts.listPromptLibrary(scope),
    previewPrompt: (request) => dependencies.prompts.previewPrompt(request),
    savePromptOverride: (command) => dependencies.prompts.savePromptOverride(command),
    resetPromptOverride: (command) => dependencies.prompts.resetPromptOverride(command),
    loadPromptSnapshot: async (scope) =>
      immutablePromptSnapshot(await dependencies.prompts.loadPromptSnapshot(scope)),
    recordCost: (database, command) => dependencies.costs.recordCost(database, command),
    attributeGenerationCostsToTurn: (database, scope) =>
      dependencies.costs.attributeGenerationCostsToTurn(database, scope),
    getTurnCosts: (scope) => dependencies.costs.getTurnCosts(scope),
    getCampaignCostSummary: (scope) => dependencies.costs.getCampaignCostSummary(scope)
  };
}
