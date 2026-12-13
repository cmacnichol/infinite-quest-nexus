import { effectiveRequestOutputTokens } from "../../provider-request.js";
import { defaultProviderTransport, type ProviderTransport } from "../../provider-transport.js";
import type { ProviderRequest, ProviderResult, TextProviderProfile } from "../../providers.js";
import { callAnthropicMessages } from "./anthropic-messages.js";
import { callLmStudio } from "./lmstudio-native.js";
import { callOpenAiCompatible } from "./openai-chat.js";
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
  return textProviderAdapterFor(profile, request).execute(profile, request, transport);
}
