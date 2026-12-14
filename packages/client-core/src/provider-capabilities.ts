import { modelAcceptsSampling, textProviderCapabilities } from "@infinite-quest/contracts";

export { pricePerMillionTokens, pricePerToken, takesEnteredPrices } from "@infinite-quest/contracts";

/**
 * Sampling settings a provider profile of this type may set. A type that does not generate text offers none. With a
 * model, the answer is for that model, since some provider types send a temperature only to the models known to take it.
 */
export function providerSamplingSettings(providerType: string, model?: string): Readonly<{ temperature: boolean }> {
  if (model !== undefined) return { temperature: modelAcceptsSampling(providerType, model) };
  return { temperature: textProviderCapabilities(providerType)?.sampling.temperature ?? false };
}
