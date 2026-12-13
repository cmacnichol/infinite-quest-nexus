import { textProviderCapabilities } from "@infinite-quest/contracts";

export { pricePerMillionTokens, pricePerToken, takesEnteredPrices } from "@infinite-quest/contracts";

/** Sampling settings a provider profile of this type may set. A type that does not generate text offers none. */
export function providerSamplingSettings(providerType: string): Readonly<{ temperature: boolean }> {
  return textProviderCapabilities(providerType)?.sampling ?? { temperature: false };
}
