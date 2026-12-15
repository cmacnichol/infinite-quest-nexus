import { providerEndpointIdentity } from "../../../../contracts/src/provider-capability-identity.js";
import { enteredModelPrice, enteredPriceCost, type ModelPrice } from "../../../../contracts/src/model-prices.js";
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
  const price = enteredModelPrice(profile.providerType, profile.configuration, profile.model);
  if (!price) return textProviderAdapterFor(profile, request).execute(profile, request, transport);
  const priceApplies = (returned: unknown) => profile.providerType !== "openai"
    || matchesOpenAiModel(providerEndpointIdentity(profile.baseUrl), profile.model, returned);
  try {
    const result = await textProviderAdapterFor(profile, request).execute(profile, request, transport);
    return result.reportedCost || result.usageReported === false || !priceApplies(result.returnedModel)
      ? result : { ...result, reportedCost: enteredPriceCost(price, result.usage) };
  } catch (error) {
    if (!priceApplies((error as { returnedModel?: unknown } | null)?.returnedModel)) throw error;
    throw withEnteredPriceCost(error, price);
  }
}

/**
 * A provider type whose capability declaration says `prices: "entered"` sends no cost, so the cost of a call is
 * computed from the price the user entered for the model and the usage the provider reported. It is recorded in the
 * same place as a reported cost. A failed call that reported its usage gets the cost of that usage, as a failed call
 * that reported a cost keeps it.
 */
function withEnteredPriceCost(error: unknown, price: ModelPrice): unknown {
  if (!error || typeof error !== "object") return error;
  const source = error as { observedUsage?: unknown; observedReportedCost?: unknown };
  const usage = source.observedUsage as { inputTokens?: unknown; outputTokens?: unknown } | null | undefined;
  if (source.observedReportedCost || !usage || typeof usage.inputTokens !== "number" || typeof usage.outputTokens !== "number") return error;
  const cost = enteredPriceCost(price, usage as Parameters<typeof enteredPriceCost>[1]);
  return cost ? Object.assign(error, { observedReportedCost: cost }) : error;
}
