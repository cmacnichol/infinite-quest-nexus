import { allowsOpenAiReasoning, openAiReasoningEffortSchema } from "./openai-reasoning.js";
import { chatCompletionsSchema } from "./chat-completions.js";
import { compatibleServerSchema, type CompatibleServer } from "./compatible-server.js";
import { modelContextLimitsSchema, type ModelContextLimits } from "./model-context-limits.js";
import { z } from "zod";
import { providerBaseUrlSchema } from "./provider-endpoint.js";
import { apiTimestampSchema } from "./http.js";
import { isTextExecutionRole } from "./provider-roles.js";
import { providerRoleSchema, providerTypeSchema } from "./generation.js";
import { textModelSelectionSchema } from "./provider-selection.js";
import { textExecutionOverridesSchema } from "./text-execution-plan.js";
import { continuityReviewExecutionPolicySchema } from "./continuity-review-execution.js";
import { modelPricesSchema } from "./model-prices.js";
import { responseInvocationKeyV2Schema } from "./text-response-format.js";

const listedPrice = z.string().regex(/^\d{1,12}(?:\.\d{1,12})?$/);
const modalities = z.array(z.enum(["text", "image", "audio", "video", "file", "embedding", "embeddings"])).max(16);
const manifestListing = z.object({
  inputUsdPerMillion: listedPrice.optional(),
  outputUsdPerMillion: listedPrice.optional(),
  features: z.array(z.enum(["stream", "tools"])).max(2).optional(),
  inputModalities: modalities.optional().catch(undefined),
  outputModalities: modalities.optional().catch(undefined)
});
export type ModelAdvisories = Readonly<{
  shutdownDate?: string;
  textOutputUnsupported?: true;
  manifest?: z.infer<typeof manifestListing>;
  /** The server software this row names. A suggestion only. */
  compatibleServer?: CompatibleServer;
  /** What the provider said about the context of this model. Absent: nothing usable. */
  contextLimits?: ModelContextLimits;
}>;
const shutdownDateSchema = z.iso.date();

/** Only public advisory fields can cross the inventory, cache and profile boundaries. */
export function modelAdvisories(model: ModelAdvisories): ModelAdvisories {
  const manifest = model.manifest && manifestListing.safeParse(model.manifest).data;
  const contextLimits = model.contextLimits && modelContextLimitsSchema.safeParse(model.contextLimits).data;
  return {
    ...(manifest && Object.keys(manifest).length ? { manifest } : {}),
    ...(typeof model.shutdownDate === "string" && model.shutdownDate.length === 10 && shutdownDateSchema.safeParse(model.shutdownDate).success
      ? { shutdownDate: model.shutdownDate } : {}),
    ...(model.textOutputUnsupported === true ? { textOutputUnsupported: true } : {}),
    ...(compatibleServerSchema.safeParse(model.compatibleServer).success ? { compatibleServer: model.compatibleServer } : {}),
    ...(contextLimits ? { contextLimits } : {})
  };
}

const CUSTOM_ID = "or enter the ID under Custom model ID.";

/** Why there is no list of models, and what can be done. The host is what the reader entered, and only the page that shows it to them passes it. */
const listingMessages = {
  provider_address_not_allowed: (host = "that address") => `This installation may not connect to ${host}. Enter a host name of the same server that is already allowed, or add ${host} to PROVIDER_NETWORK_ALLOWLIST and restart Nexus.`,
  provider_host_not_found: (host?: string) => `The server does not know ${host ? `the host name ${host}` : "that host name"}. Check it, or use the IP address.`,
  provider_unreachable: (host = "that address") => `The server could not connect to ${host}. Check the address and the port, and that the provider is running and accepts connections from other computers.`,
  provider_no_answer: (host = "The provider") => `${host} did not answer in time. Check the address and that the provider is running, or raise the request timeout.`,
  provider_redirected: (host = "That address") => `${host} sends the request on to another address, which Nexus does not follow. Enter the final address as the base URL, for example with https.`,
  model_list_forbidden: () => `Access to the model list is forbidden (HTTP 403). Check what the API key may do, ${CUSTOM_ID}`,
  model_list_not_found: () => `The model list endpoint was not found (HTTP 404). Check the base URL and the provider type, ${CUSTOM_ID}`,
  invalid_model_list: () => `The provider returned an invalid model list. Check the base URL and the provider type, ${CUSTOM_ID}`
};
export type ProviderListingProblem = keyof typeof listingMessages;

/** The parts of a `URL` that a message may name. The rest could hold a password. */
type NamedAddress = Readonly<{ host: string; hostname: string }>;
export function providerListingMessage(problem: ProviderListingProblem, address?: NamedAddress): string;
export function providerListingMessage(problem: unknown, address?: NamedAddress): string | null;
export function providerListingMessage(problem: unknown, address?: NamedAddress): string | null {
  if (typeof problem !== "string" || !Object.hasOwn(listingMessages, problem)) return null;
  // The list of allowed addresses has no ports and no brackets.
  const host = problem === "provider_unreachable" ? address?.host : address?.hostname.replace(/^\[|\]$/gu, "");
  return listingMessages[problem as ProviderListingProblem](host);
}

export const CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY = Object.freeze({
  schemaVersion: "story-native-v1",
  schemaHash: "10765575fa1c47721ba4f72f81d918edc2dbf6df288e952f84ae4f485bcc55d7"
});

export const LEGACY_RESPONSE_FORMAT_IDENTITIES = {
  story: CURRENT_STORY_RESPONSE_FORMAT_CAPABILITY_IDENTITY,
  choices: { schemaVersion: "choices-v1", schemaHash: "52c734ad617562bce2ee04cd1a9e741e90f5a5c89d20cfc23fe14abb6c4281af" },
  continuity_review: { schemaVersion: "continuity-review-v1", schemaHash: "04be7bbeb5a12747155231aa60728920ab16dd86892fb41ff3dcad1048501f7e" }
} as const;

/** Text profiles: how many character tracking requests this profile runs at once. Absent: they share the installation limit. */
export const trackingConcurrencySchema = z.number().int().min(1).max(1000);

export const safeProviderConfigurationSchema = z.object({
  streaming: z.boolean().optional(), streamingSupport: z.boolean().optional(), httpReferer: z.string().optional(),
  modelDiscoveryEnabled: z.boolean().optional(), network: z.enum(["fast", "relaxed"]).optional(),
  tokenType: z.enum(["auto", "sogni", "spark"]).optional(), contentFilter: z.enum(["enabled", "disabled"]).optional(),
  defaultWidth: z.number().finite().optional(), defaultHeight: z.number().finite().optional(), defaultAspectRatio: z.string().optional(),
  defaultSizePreset: z.string().optional(), defaultOutputFormat: z.enum(["png", "jpeg", "webp"]).optional(),
  defaultQuality: z.enum(["auto", "low", "medium", "high"]).optional(), defaultImageCount: z.number().finite().optional(),
  defaultSteps: z.number().finite().optional(), defaultGuidance: z.number().finite().optional(), defaultSeed: z.number().finite().optional(),
  defaultSampler: z.string().optional(), defaultScheduler: z.string().optional(), defaultPreviewCount: z.number().finite().optional(),
  pollIntervalMs: z.number().finite().optional(), maximumPollIntervalMs: z.number().finite().optional(), generationTimeoutMs: z.number().finite().optional(),
  maximumAttempts: z.number().finite().optional(), retryLimit: z.number().int().nonnegative().optional(),
  trackingConcurrency: trackingConcurrencySchema.optional(), allowPrivateArtifactHosts: z.boolean().optional(),
  embeddingMaxInputTokens: z.number().int().optional(), embeddingMaxBatchItems: z.number().int().optional(), embeddingMaxBatchTokens: z.number().int().optional(),
  embeddingDimensions: z.number().int().optional(), embeddingMaxRetries: z.number().int().optional(),
  textResponseFormatPolicy: z.enum(["legacy", "auto", "required"]).optional(), textExecutionOverrides: textExecutionOverridesSchema.optional(),
  continuityReviewExecutionPolicy: continuityReviewExecutionPolicySchema.nullable().optional(),
  reasoningEffort: openAiReasoningEffortSchema.optional(),
  chatCompletions: chatCompletionsSchema.optional(),
  /** OpenAI-compatible text profiles: the server software, when the person knows it. */
  compatibleServer: compatibleServerSchema.optional(),
  /** Anthropic profiles: how long a cached prompt start lives. Absent: one hour. */
  promptCacheLifetime: z.enum(["5m", "1h"]).optional(),
  /** Text profiles whose provider type takes entered prices: US dollars per token, by model id. */
  modelPrices: modelPricesSchema.optional()
}).strict();

export const responseFormatCapabilitySchema = z.object({
  version: z.literal(1), model: z.string().trim().min(1).max(500), expectedRegistryDigest: z.string().trim().min(1).max(500),
  requirements: z.object({
    game: z.array(responseInvocationKeyV2Schema).min(1),
    storyteller: z.array(responseInvocationKeyV2Schema).min(1)
  }).strict().optional(),
  advertisedAt: apiTimestampSchema.nullable(), operations: z.array(z.object({
    operation: z.enum(["story", "choices", "continuity_review", "rpg_assessment", "event_trigger_before",
      "event_trigger_after", "scene_coverage", "event_coverage", "cast_discovery"]), streaming: z.boolean(),
    status: z.enum(["verified", "unsupported", "unknown"]), reason: z.string().trim().min(1).max(200).nullable(),
    schemaVersion: z.string().trim().min(1).max(500), schemaHash: z.string().regex(/^[a-f0-9]{64}$/u),
    verifiedAt: apiTimestampSchema.nullable(), expiresAt: apiTimestampSchema.nullable()
  }).strict())
}).strict();

export const safeProviderProfileViewSchema = z.object({
  id: z.uuid(), name: z.string().trim().min(1).max(120), providerType: providerTypeSchema, providerRole: providerRoleSchema,
  // An unsafe historical URL is withheld until the operator replaces it.
  baseUrl: providerBaseUrlSchema.or(z.literal("")), defaultModel: z.string().max(500), textSelection: textModelSelectionSchema.optional(),
  contextWindowTokens: z.number().int().min(1024).max(4_000_000), maxOutputTokens: z.number().int().min(128).max(262_144),
  temperature: z.number().finite().min(0).max(2), requestTimeoutMs: z.number().int().min(5_000).max(3_600_000),
  configuration: safeProviderConfigurationSchema, enabled: z.boolean(), isDefault: z.boolean(),
  healthStatus: z.enum(["unknown", "healthy", "degraded", "unavailable"]), consecutiveFailures: z.number().int().nonnegative(),
  lastHealthCheckAt: apiTimestampSchema.nullable(), lastHealthError: z.null(), hasApiKey: z.boolean(),
  createdAt: apiTimestampSchema, updatedAt: apiTimestampSchema, responseFormatCapability: responseFormatCapabilitySchema.optional()
}).strict().superRefine((value, context) => {
  if (value.configuration.reasoningEffort && !allowsOpenAiReasoning(value.providerType, value.providerRole)) {
    context.addIssue({ code: "custom", path: ["configuration", "reasoningEffort"], message: "Reasoning effort requires a native OpenAI profile that writes text." });
  }
  if (value.configuration.chatCompletions && (value.providerType !== "openai_compatible" || !isTextExecutionRole(value.providerRole))) {
    context.addIssue({ code: "custom", path: ["configuration", "chatCompletions"], message: "Chat presets require a compatible text profile." });
  }
  if (value.configuration.compatibleServer && (value.providerType !== "openai_compatible" || !isTextExecutionRole(value.providerRole))) {
    context.addIssue({ code: "custom", path: ["configuration", "compatibleServer"], message: "A server can be named only on a compatible text profile." });
  }
  if (value.providerRole !== "text" && value.configuration.continuityReviewExecutionPolicy != null) {
    context.addIssue({ code: "custom", path: ["configuration", "continuityReviewExecutionPolicy"], message: "Continuity reviewer execution policy is available only on text provider profiles." });
  }
});

export type SafeProviderConfiguration = Readonly<z.infer<typeof safeProviderConfigurationSchema>>;
export type SafeProviderProfileView = Readonly<z.infer<typeof safeProviderProfileViewSchema>>;
