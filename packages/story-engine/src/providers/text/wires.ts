import type { ProviderType } from "../../../../contracts/src/generation.js";
import type { PreparedProviderRequest } from "../../provider-request.js";
import { lmStudioNativeWire } from "./lmstudio-native-wire.js";
import { openAiChatWire } from "./openai-chat-wire.js";
import type { TextWire, TextWireDialect } from "./wire.js";

export const textWires: Readonly<Record<TextWireDialect, TextWire>> = Object.freeze({
  openai_chat: openAiChatWire,
  lmstudio_native: lmStudioNativeWire
});

/**
 * The dialect a provider type speaks. LM Studio speaks its native dialect, except for a strict schema, which only its
 * Chat Completions endpoint accepts.
 */
export function textWireDialect(providerType: ProviderType, strictSchema: boolean): TextWireDialect {
  return providerType === "lmstudio" && !strictSchema ? "lmstudio_native" : "openai_chat";
}

export function textWireFor(providerType: ProviderType, strictSchema: boolean): TextWire {
  return textWires[textWireDialect(providerType, strictSchema)];
}

/** A prepared request carries the dialect it was serialized for. */
export function textWireForPrepared(providerType: ProviderType, prepared: Pick<PreparedProviderRequest, "lmStudioChatCompletions">): TextWire {
  return textWireFor(providerType, prepared.lmStudioChatCompletions === true);
}
