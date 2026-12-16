import { providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import { discoverModels } from "../../provider-inventory.js";
import { enteredModelPrice, enteredPriceCost, pricePerToken, type ModelPrice } from "../../../../contracts/src/model-prices.js";
import { effectiveRequestOutputTokens } from "../../provider-request.js";
import { defaultProviderTransport, type ProviderTransport } from "../../provider-transport.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { callAnthropicMessages } from "./anthropic-messages.js";
import { callLmStudio } from "./lmstudio-native.js";
import { callOpenAiCompatible } from "./openai-chat.js";
import { matchesOpenAiModel } from "./openai-model.js";
import { callOpenAiResponses } from "./openai-responses.js";
import type { TextWire, TextWireDialect } from "./wire.js";
import { textWireDialect, textWires } from "./wires.js";

/**
 * A text provider adapter: a wire dialect and the call that sends a request through it and reads the answer.
 * To support another API, add a wire and a call in this folder, register them here, and map provider types to the
 * dialect in `textWireDialect`.
 */
export type TextProviderAdapter = Readonly<{
  wire: TextWire;
  execute(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport): Promise<ProviderResult>;
}>;

export const textProviderAdapters: Readonly<Record<TextWireDialect, TextProviderAdapter>> = Object.freeze({
  openai_chat: Object.freeze({ wire: textWires.openai_chat, execute: callOpenAiCompatible }),
  lmstudio_native: Object.freeze({ wire: textWires.lmstudio_native, execute: callLmStudio }),
  anthropic_messages: Object.freeze({ wire: textWires.anthropic_messages, execute: callAnthropicMessages }),
  openai_responses: Object.freeze({ wire: textWires.openai_responses, execute: callOpenAiResponses })
});

export function textProviderAdapterFor(profile: Pick<TextProviderProfile, "providerType">, request: Pick<ProviderRequest, "responseContract">): TextProviderAdapter {
  return textProviderAdapters[textWireDialect(profile.providerType, request.responseContract?.mode === "json_schema")];
}

export async function callTextProvider(
  profile: TextProviderProfile,
  request: ProviderRequest,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<ProviderResult> {
  profile = { ...profile, maxOutputTokens: effectiveRequestOutputTokens(profile.maxOutputTokens, request) };
  if (!request.skipPriceLookup && textProviderCapabilities(profile.providerType)?.prices === "listed") {
    const result = await textProviderAdapterFor(profile, request).execute(profile, request, transport);
    return withListedPrice(profile, result, transport, request.abortSignal);
  }
  // Anthropic prices the native usage while the per-lifetime counts and actual outbound markers are available.
  if (profile.providerType === "anthropic") return callAnthropicMessages(profile, request, transport);
  const price = enteredModelPrice(profile.providerType, profile.configuration, profile.model);
  if (!price) return textProviderAdapterFor(profile, request).execute(profile, request, transport);
  const priceApplies = (returned: unknown) => profile.providerType !== "openai"
    || matchesOpenAiModel(providerEndpointIdentity(profile.baseUrl), profile.model, returned);
  try {
    const result = await textProviderAdapterFor(profile, request).execute(profile, request, transport);
    return result.reportedCost || result.invalidPricingCounts || !result.observedUsage || !priceApplies(result.returnedModel)
      ? result : { ...result, reportedCost: enteredPriceCost(price, result.observedUsage) };
  } catch (error) {
    if (!priceApplies((error as { returnedModel?: unknown } | null)?.returnedModel)) throw error;
    throw withEnteredPriceCost(error, price);
  }
}

/** Only the gateway's serving ID can identify a listing, including after a fallback or a model rename. */
async function withListedPrice(profile: TextProviderProfile, result: ProviderResult, transport: ProviderTransport, signal?: AbortSignal) {
  const model = result.manifestRouting?.model;
  const usage = result.observedUsage;
  if (result.reportedCost || !model || model === "auto" || result.invalidPricingCounts
    || usage?.inputTokens === undefined || usage.outputTokens === undefined || signal?.aborted) return result;
  // Keep discovery on this call's endpoint and credential. A missing catalog must not fail a completed generation.
  const inventory = await discoverModels({ ...profile, requestTimeoutMs: Math.min(profile.requestTimeoutMs ?? 3000, 3000) },
    transport, signal).catch(() => []);
  const matches = inventory.filter(item => item.id === model);
  const listed = matches.length === 1 ? matches[0]?.manifest : undefined;
  const input = pricePerToken(listed?.inputUsdPerMillion ?? "");
  const output = pricePerToken(listed?.outputUsdPerMillion ?? "");
  const cost = input && output ? enteredPriceCost({ input, output }, usage) : null;
  return cost ? { ...result, reportedCost: cost } : result;
}

/**
 * A provider type whose capability declaration says `prices: "entered"` sends no cost, so the cost of a call is
 * computed from the price the user entered for the model and the usage the provider reported. It is recorded in the
 * same place as a reported cost. A failed call that reported its usage gets the cost of that usage, as a failed call
 * that reported a cost keeps it.
 */
function withEnteredPriceCost(error: unknown, price: ModelPrice): unknown {
  if (!error || typeof error !== "object") return error;
  const source = error as Pick<ProviderResult, "observedUsage" | "invalidPricingCounts"> & { observedReportedCost?: unknown };
  if (source.observedReportedCost || source.invalidPricingCounts || !source.observedUsage) return error;
  const cost = enteredPriceCost(price, source.observedUsage);
  return cost ? Object.assign(error, { observedReportedCost: cost }) : error;
}
