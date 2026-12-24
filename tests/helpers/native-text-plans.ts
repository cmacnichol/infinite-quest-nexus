import { vi } from "vitest";
import { getProviderOutputSchemaV2, type ResponseContractProviderType, type SchemaVerificationV2 } from "@infinite-quest/contracts";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import type { DirectAuthoringTextPlanOptions } from "../../services/runtime/src/authoring-text-execution-preparation.js";

export type StructuredOutput = "legacy" | "auto" | "required" | undefined;
type SchemaOperation = Parameters<typeof getProviderOutputSchemaV2>[0];
const now = "2026-12-24T00:00:00.000Z", endpointIdentity = "endpoint-identity", authorityRevision = "authority-revision";

/** A text profile as native plans need it. `structuredOutput` is the profile's **Structured output**; undefined was never saved. */
export function nativeTextProfile(structuredOutput: StructuredOutput, extra: Readonly<Record<string, unknown>> = {}) {
  return {
    id: "a1000000-0000-4000-8000-000000000001", name: "Text", providerRole: "text" as const, providerType: "openai_compatible" as ResponseContractProviderType, model: "test-model",
    contextWindowTokens: 100_000, maxOutputTokens: 4096, temperature: 0.4, requestTimeoutMs: 30_000, endpointIdentity,
    configuration: structuredOutput === undefined ? {} : { textResponseFormatPolicy: structuredOutput },
    executionRevision: "profile-revision", authorityRevision, ...extra
  };
}

/**
 * Native text plans turned on, as `NATIVE_TEXT_EXECUTION_PLAN_ADMISSION=true` does. `verified` lists the operations that have a
 * verification record for `profile`. `execute` receives the requests that carry a schema.
 */
export function nativeTextPlans(profile: ReturnType<typeof nativeTextProfile>, verified: readonly SchemaOperation[] = [], supportedParameters: readonly string[] | null = null) {
  const execute = vi.fn(), discoverModels = vi.fn(async ({ modelIds }: { modelIds: readonly string[] }) => modelIds.map(id => ({
    id, contextWindowTokens: profile.contextWindowTokens, maxOutputTokens: profile.maxOutputTokens,
    ...(supportedParameters ? { responseFormatAdvertisement: { supportedParameters, discoveredAt: now } } : {})
  })));
  const records = verified.map((operation): SchemaVerificationV2 => ({
    version: 2, providerType: profile.providerType, endpointIdentity, model: profile.model, routeConfigHash: capabilityRouteConfigHash(profile.configuration),
    adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: getProviderOutputSchemaV2(operation).schemaHash, streaming: false,
    verifiedAt: "2026-12-23T00:00:00.000Z", expiresAt: "2027-12-23T00:00:00.000Z", nativeOpenTrackerObjects: true, visibleAnswer: true,
    providerRoutingSlugs: profile.providerType === "openrouter" ? ["openai"] : []
  }));
  const options = {
    nativePresetPlansEnabled: true, preparedExecutor: { execute },
    loadAuthority: async ({ providerProfileId }: { providerProfileId: string }) => ({ id: providerProfileId, providerRole: "text", authorityRevision, endpointIdentity }),
    ports: { resolvePreset: async () => { throw new Error("No preset here."); }, discoverModels },
    responseFormatCapabilities: createProviderResponseFormatCapabilities({ records, now: () => Date.parse(now) })
  } as unknown as DirectAuthoringTextPlanOptions;
  return { execute, discoverModels, options };
}
