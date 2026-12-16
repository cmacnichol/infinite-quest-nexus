import { withoutModelPrices } from "../../contracts/src/model-prices.js";
import { effectiveProviderConfigurationFingerprint, frozenRouteConfiguration } from "../../contracts/src/story-memory-policy.js";
import type { TextExecutionRouteBasis } from "../../contracts/src/text-execution-plan.js";
import { resolveEffectiveContextWindowTokens } from "./context-budget.js";

type GenerationProviderSettings = Readonly<{
  id: string;
  providerType: string;
  model: string;
  endpointIdentity?: string;
  contextWindowTokens: number;
  maxOutputTokens: number;
  temperature: number;
  requestTimeoutMs: number;
  configuration: Readonly<Record<string, unknown>>;
}>;

/** Queue and worker must fingerprint the same request settings, including for Auto on a direct model. */
export function generationProviderFingerprint(
  provider: GenerationProviderSettings, route?: TextExecutionRouteBasis, requestedWindow?: unknown
): string {
  const candidate = route?.candidates[0];
  const window = route?.candidates.length
    ? Math.min(...route.candidates.map(item => item.contextWindowTokens)) : provider.contextWindowTokens;
  return effectiveProviderConfigurationFingerprint({
    providerId: provider.id, providerType: provider.providerType, model: candidate?.modelId ?? provider.model,
    endpointIdentity: route?.endpointReference ?? provider.endpointIdentity ?? "",
    contextWindowTokens: candidate?.contextWindowTokens ?? provider.contextWindowTokens,
    maxOutputTokens: candidate?.maxOutputTokens ?? provider.maxOutputTokens,
    // An omitted temperature on a saved route must stay independent of later profile defaults.
    temperature: route ? route.parameters.temperature ?? 0 : provider.temperature,
    requestTimeoutMs: route?.requestTimeoutMs ?? provider.requestTimeoutMs,
    configuration: frozenRouteConfiguration(route) ?? withoutModelPrices(provider.configuration),
    effectiveContextWindowTokens: resolveEffectiveContextWindowTokens(window, requestedWindow),
    inputSafetyPolicy: "estimated_20_percent_plus_1024"
  });
}
