import type { ProviderType } from "../../../../contracts/src/generation.js";
import { textProviderCapabilities } from "../../../../contracts/src/text-provider-capabilities.js";
import type { PreparedProviderRequest } from "../../provider-request.js";
import { anthropicMessagesWire } from "./anthropic-messages-wire.js";
import { lmStudioNativeWire } from "./lmstudio-native-wire.js";
import { openAiChatWire } from "./openai-chat-wire.js";
import { openAiResponsesWire } from "./openai-responses-wire.js";
import type { TextWire, TextWireDialect } from "./wire.js";

export const textWires: Readonly<Record<TextWireDialect, TextWire>> = Object.freeze({
  openai_chat: openAiChatWire,
  lmstudio_native: lmStudioNativeWire,
  anthropic_messages: anthropicMessagesWire,
  openai_responses: openAiResponsesWire
});

/**
 * The dialect a provider type speaks, as its capability declaration states. A provider type may use another dialect
 * for a strict schema: LM Studio accepts one only on its Chat Completions endpoint.
 */
export function textWireDialect(providerType: ProviderType, strictSchema: boolean): TextWireDialect {
  const dialects = textProviderCapabilities(providerType)?.dialects;
  return dialects ? (strictSchema ? dialects.strictSchema : dialects.standard) : "openai_chat";
}

export function textWireFor(providerType: ProviderType, strictSchema: boolean): TextWire {
  return textWires[textWireDialect(providerType, strictSchema)];
}

/** A prepared request carries the dialect it was serialized for. */
export function textWireForPrepared(providerType: ProviderType, prepared: Pick<PreparedProviderRequest, "lmStudioChatCompletions">): TextWire {
  return textWireFor(providerType, prepared.lmStudioChatCompletions === true);
}
