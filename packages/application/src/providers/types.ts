import type {
  ModelAdvisories,
  PromptTemplateKey,
  PromptCatalogKey,
  ProviderType
} from "@infinite-quest/contracts";
import type { TextExecutionOverrides, TextModelSelection } from "@infinite-quest/contracts";
import type { ContinuityReviewExecutionPolicy, ModelPrices } from "@infinite-quest/contracts";
import type { OwnerScope } from "../generation/types.js";
import type { ModelParameterAdvertisement, TextResponseFormatPolicy } from "@infinite-quest/contracts";
import type { PresetPage, ResolvedPreset } from "@infinite-quest/contracts";

/** Resolved by Fastify or loaded from a claimed job; never accepted from a browser as authority. */
export type ProviderRole = "text" | "image" | "embedding" | "intent" | "auxiliary";
export type DirectProviderRole = Exclude<ProviderRole, "embedding">;
export type ProviderHealthStatus = "unknown" | "healthy" | "degraded" | "unavailable";

/**
 * Exhaustive public/runtime-safe provider settings. Adapters must reject or
 * discard every other stored key before constructing an application value.
 * Keeping this closed makes credential, encryption, and raw-error keys
 * unrepresentable rather than relying on a caller to remember redaction.
 */
export type SafeProviderConfigurationFields = Readonly<{
  streaming?: boolean;
  streamingSupport?: boolean;
  httpReferer?: string;
  modelDiscoveryEnabled?: boolean;
  network?: "fast" | "relaxed";
  tokenType?: "auto" | "sogni" | "spark";
  contentFilter?: "enabled" | "disabled";
  defaultWidth?: number;
  defaultHeight?: number;
  defaultAspectRatio?: string;
  defaultSizePreset?: string;
  defaultOutputFormat?: "png" | "jpeg" | "webp";
  defaultQuality?: "auto" | "low" | "medium" | "high";
  defaultImageCount?: number;
  defaultSteps?: number;
  defaultGuidance?: number;
  defaultSeed?: number;
  defaultSampler?: string;
  defaultScheduler?: string;
  defaultPreviewCount?: number;
  pollIntervalMs?: number;
  maximumPollIntervalMs?: number;
  generationTimeoutMs?: number;
  maximumAttempts?: number;
  retryLimit?: number;
  allowPrivateArtifactHosts?: boolean;
  embeddingMaxInputTokens?: number;
  embeddingMaxBatchItems?: number;
  embeddingMaxBatchTokens?: number;
  embeddingDimensions?: number;
  embeddingMaxRetries?: number;
  textResponseFormatPolicy?: TextResponseFormatPolicy;
  textExecutionOverrides?: TextExecutionOverrides;
  continuityReviewExecutionPolicy?: ContinuityReviewExecutionPolicy | null;
  reasoningEffort?: import("@infinite-quest/contracts").OpenAiReasoningEffort;
  chatCompletions?: import("@infinite-quest/contracts").ChatCompletions;
  /** OpenAI-compatible text profiles: the server software, when the person knows it. */
  compatibleServer?: import("@infinite-quest/contracts").CompatibleServer;
  /** Anthropic profiles: how long a cached prompt start lives. Absent: one hour. */
  promptCacheLifetime?: "5m" | "1h";
  /** Entered prices by model id, in US dollars per token, for a provider type that publishes none. */
  modelPrices?: ModelPrices;
}>;

declare const safeProviderConfigurationBrand: unique symbol;

/** Construct only with `toSafeProviderConfiguration` after crossing an untrusted boundary. */
export type SafeProviderConfiguration = SafeProviderConfigurationFields & Readonly<{
  [safeProviderConfigurationBrand]: true;
}>;

/** Stable diagnostic categories only; never substitute a raw provider error. */
export type ProviderHealthDiagnosticCode =
  | "authentication_failed"
  | "invalid_response"
  | "model_unavailable"
  | "network_policy_denied"
  | "provider_unavailable"
  | "rate_limited"
  | "request_timeout"
  | "transport_failure"
  | "unknown_failure";

export type ProviderHealthView = Readonly<{
  status: ProviderHealthStatus;
  consecutiveFailures: number;
  lastCheckedAt: string | null;
}>;

type ProviderProfileViewBase = Readonly<{
  id: string;
  name: string;
  providerType: ProviderType;
  baseUrl: string;
  defaultModel: string;
  textSelection?: TextModelSelection;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  configuration: SafeProviderConfiguration;
  enabled: boolean;
  isDefault: boolean;
  /** Presence only. Credential material and references are runtime-private. */
  hasCredential: boolean;
  health: ProviderHealthView;
  createdAt: string;
  updatedAt: string;
}>;

export type TextProviderProfileView = ProviderProfileViewBase & Readonly<{
  providerRole: "text";
  capability: "text_generation";
}>;

export type ImageProviderProfileView = ProviderProfileViewBase & Readonly<{
  providerRole: "image";
  capability: "image_generation";
}>;

export type EmbeddingProviderProfileView = ProviderProfileViewBase & Readonly<{
  providerRole: "embedding";
  capability: "embedding_generation";
}>;

export type IntentProviderProfileView = ProviderProfileViewBase & Readonly<{
  providerRole: "intent";
  capability: "intent_classification";
}>;

export type AuxiliaryProviderProfileView = ProviderProfileViewBase & Readonly<{
  providerRole: "auxiliary";
  capability: "auxiliary_text_generation";
}>;

/** Role is a required discriminator so text/image settings cannot be reused implicitly. */
export type ProviderProfileView =
  | TextProviderProfileView
  | ImageProviderProfileView
  | EmbeddingProviderProfileView
  | IntentProviderProfileView
  | AuxiliaryProviderProfileView;

export type ProviderProfileWriteFields<R extends ProviderRole = ProviderRole> = Readonly<{
  name: string;
  providerType: ProviderType;
  providerRole: R;
  baseUrl: string;
  defaultModel: string;
  textSelection?: TextModelSelection;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  configuration: SafeProviderConfiguration;
  enabled: boolean;
  isDefault: boolean;
}>;

/** Credential input is deliberately absent; runtime credential handling is a separate port. */
export type CreateProviderProfileCommand<R extends ProviderRole = ProviderRole> =
  OwnerScope & ProviderProfileWriteFields<R>;

export type ProviderProfileChanges = Readonly<{
  name?: string;
  baseUrl?: string;
  defaultModel?: string;
  textSelection?: TextModelSelection;
  contextWindowTokens?: number;
  maxOutputTokens?: number;
  temperature?: number;
  requestTimeoutMs?: number;
  configuration?: SafeProviderConfiguration;
  /** Separate patch intent preserves omission versus explicit clear after safe projection. */
  textExecutionOverrides?: TextExecutionOverrides | null;
  enabled?: boolean;
  isDefault?: boolean;
}>;

export type UpdateProviderProfileCommand = OwnerScope & Readonly<{
  providerProfileId: string;
  changes: ProviderProfileChanges;
}>;

export type DeleteProviderProfileCommand = OwnerScope & Readonly<{
  providerProfileId: string;
}>;

export type SetDefaultProviderCommand = OwnerScope & Readonly<{
  providerProfileId: string;
  providerRole: ProviderRole;
}>;

export type DeleteProviderProfileResult = Readonly<{
  id: string;
  name: string;
  providerRole: ProviderRole;
  deleted: true;
}>;

/**
 * A transport adapter may echo a sanitized configuration supplied in this
 * exact request. Persisted reads and omitted-update fields always stay on the
 * sanitized-read branch.
 */
export type ProviderConfigurationProjection =
  | Readonly<{ kind: "same_request_echo"; configuration: SafeProviderConfiguration }>
  | Readonly<{ kind: "sanitized_read" }>;

export type ProviderProfileMutationResult = Readonly<{
  profile: ProviderProfileView;
  configurationProjection: ProviderConfigurationProjection;
}>;

export type ProviderModel = ModelAdvisories & Readonly<{
  id: string;
  name: string;
  /** The server says that the model is in memory now. */
  loaded?: true;
  contextWindowTokens?: number;
  responseFormatAdvertisement?: ModelParameterAdvertisement;
  /** OpenRouter: the listing gives the model a cache-write price, so it caches only when the request asks. */
  promptCacheWritePriced?: boolean;
}>;

export type ProviderModelInventory = Readonly<{
  providerProfileId: string | null;
  providerRole: ProviderRole;
  models: readonly ProviderModel[];
}>;

export type ProviderModelInventoryRequest = OwnerScope & Readonly<{
  providerProfileId: string;
  providerRole: ProviderRole;
  /** Explicit operator/API discovery may replace cached metadata. */
  refresh?: boolean;
  /** An operator's choice of server software that is not saved yet. The list is read for it once and not kept. */
  compatibleServer?: import("@infinite-quest/contracts").CompatibleServerChoice;
  /** Internal execution only. A direct model can use the profile budget when the model list is restricted. */
  directModel?: string;
}>;

/** Minimal cancellation shape without coupling the framework-free application package to DOM or Node types. */
export type ProviderRequestAbortSignal = Readonly<{
  aborted: boolean;
  reason?: unknown;
  addEventListener(type: "abort", listener: () => void, options?: Readonly<{ once?: boolean }>): void;
  removeEventListener(type: "abort", listener: () => void): void;
}>;

export type ProviderPresetPageRequest = OwnerScope & Readonly<{ providerProfileId: string; offset: number; limit: number; refresh?: boolean; signal?: ProviderRequestAbortSignal }>;
export type ProviderPresetDetailRequest = OwnerScope & Readonly<{ providerProfileId: string; slug: string; signal?: ProviderRequestAbortSignal }>;
export type ProviderPresetInventory = Readonly<{ providerProfileId: string | null; page: PresetPage }>;
export type ProviderPresetDetail = Readonly<{ providerProfileId: string | null; preset: ResolvedPreset }>;

/** Safe, unsaved provider metadata; transient credentials remain outside the application call. */
export type ProviderCandidate = OwnerScope & ProviderProfileWriteFields;

export type ProviderResolutionRequest<R extends DirectProviderRole = DirectProviderRole> = OwnerScope & Readonly<{
  providerRole: R;
  selectedProviderProfileId?: string | null;
  model?: string;
}>;

export type EmbeddingResolutionRequest = OwnerScope & Readonly<{
  selectedProviderProfileId?: string | null;
  model?: string;
}>;

export type DirectProviderResolution<R extends DirectProviderRole = DirectProviderRole> =
  | Readonly<{
      status: "resolved";
      requestedRole: R;
      resolvedRole: R;
      providerProfileId: string;
      providerType: ProviderType;
      model: string;
    }>
  | Readonly<{
      status: "unconfigured";
      requestedRole: R;
      resolvedRole: null;
    }>;

/** Chronicle requires an explicit embedding-role profile and model. */
export type EmbeddingProviderResolution =
  | Readonly<{
      status: "resolved";
      requestedRole: "embedding";
      resolvedRole: "embedding";
      source: "dedicated_embedding";
      providerProfileId: string;
      providerType: ProviderType;
      model: string;
    }>
  | Readonly<{
      status: "unconfigured";
      requestedRole: "embedding";
      resolvedRole: null;
      source: "none";
    }>;

export type ProviderHealthRecord = OwnerScope & Readonly<{
  providerProfileId: string;
  outcome: "healthy" | "failed";
  /** Stable private diagnostic category, never a raw provider error or endpoint. */
  diagnosticCode?: ProviderHealthDiagnosticCode;
}>;

export type ApplicationPromptScope = OwnerScope & Readonly<{
  scope: "application";
}>;

export type CampaignPromptScope = OwnerScope & Readonly<{
  scope: "campaign";
  campaignId: string;
}>;

export type PromptScope = ApplicationPromptScope | CampaignPromptScope;

export type PromptSnapshotEntry = Readonly<{
  content: string;
  hash: string;
  source: "shipped" | "application" | "campaign";
}>;

export type ImmutablePromptSnapshot = Readonly<Record<PromptTemplateKey, PromptSnapshotEntry>>;

export type PromptSnapshotVersion = Readonly<{
  catalogVersion: string;
  /** Included in model-chain compatibility keys. */
  protocolVersion: string;
  snapshot: ImmutablePromptSnapshot;
}>;

export type PromptTemplateView = Readonly<{
  key: PromptCatalogKey;
  title: string;
  category: "Story Engine" | "World authoring" | "Imports" | "Illustrations";
  description: string;
  campaignOverrideAllowed: boolean;
  maxLength: number;
  variables: readonly string[];
  sampleValues: Readonly<Record<string, string | number>>;
  defaultContent: string;
  effectiveContent: string;
  effectiveSource: "shipped" | "application" | "campaign";
  contentHash: string;
  compatibility: Readonly<{
    requiredShapeVersion: string;
    protocolIdentity: string;
    requiredShapePreview: string;
    acknowledged: boolean;
  }> | null;
}>;

export type PromptLibraryView = Readonly<{
  catalogVersion: string;
  campaignId: string | null;
  templates: readonly PromptTemplateView[];
}>;

export type PromptPreviewRequest = OwnerScope & Readonly<{
  key: PromptCatalogKey;
  content: string;
  campaignId?: string;
}>;

export type PromptPreviewView = Readonly<{
  sections: readonly Readonly<{
    label: string;
    role: "system" | "input" | "recovery" | "image";
    content: string;
  }>[];
  estimatedTokens: number;
  unresolvedVariables: readonly string[];
}>;

export type SavePromptOverrideCommand = PromptScope & Readonly<{
  key: PromptCatalogKey;
  content: string;
  compatibilityAcknowledgement?: Readonly<{
    requiredShapeVersion: string;
    protocolIdentity: string;
    contentHash: string;
  }>;
}>;

export type ResetPromptOverrideCommand = PromptScope & Readonly<{
  key: PromptCatalogKey;
  allCampaigns?: boolean;
}>;

export type CostCategory = "story" | "image" | "memory";

export type ReportedProviderCost = Readonly<{
  amount: string;
  currency: string;
}>;

export type ProviderUsage = Readonly<{
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  /** Part of `inputTokens`, which is the whole prompt for every provider type: tokens read from the prompt cache. */
  cachedInputTokens?: number;
  /** Part of `inputTokens`: tokens written to the prompt cache. */
  cacheWriteInputTokens?: number;
  images?: number;
}>;

export type ProviderCostRecordCommand = OwnerScope & Readonly<{
  campaignId: string;
  turnId?: string | null;
  providerProfileId: string;
  providerType: ProviderType;
  requestedModel: string;
  resolvedModel?: string;
  providerResponseId?: string;
  generationJobId?: string | null;
  imageJobId?: string | null;
  chronicleJobId?: string | null;
  category: CostCategory;
  operation: string;
  usage: ProviderUsage;
  reportedCost: ReportedProviderCost | null;
  localCallId?: string;
}>;

export type ReportedCostView = Readonly<{
  amount: string;
  currency: string;
  byCategory: Readonly<Record<CostCategory, string>>;
}>;

export type CampaignCostSummaryView = Readonly<{
  campaignId: string;
  hasReportedCosts: boolean;
  totals: readonly Readonly<{
    currency: string;
    amount: string;
    turnAttributed: string;
    historicalAndUnattributedOperations: string;
    otherCampaignOperations: string;
    byCategory: Readonly<Record<CostCategory, string>>;
    lastReportedAt: string;
  }>[];
}>;

export type CampaignCostScope = OwnerScope & Readonly<{ campaignId: string }>;
export type TurnCostScope = OwnerScope & Readonly<{
  campaignId: string;
  turnIds: readonly string[];
}>;
export type GenerationCostAttributionScope = OwnerScope & Readonly<{
  campaignId: string;
  generationJobId: string;
  turnId: string;
}>;

/** Opaque transaction carrier for cost writes owned by a surrounding domain. */
export type ProviderCostTransactionContext = object;
