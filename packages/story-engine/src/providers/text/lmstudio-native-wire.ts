import { FIRST_TEXT_DIALECT_REVISION } from "../../../../contracts/src/text-provider-capabilities.js";
import { headers, lmStudioRoot } from "../../provider-http.js";
import { interpretLmStudioNativeStream } from "./lmstudio-native-stream.js";
import type { TextWire } from "./wire.js";

/** LM Studio's native chat request shape (`/api/v1/chat`): one input field and a separate system prompt. */
export const lmStudioNativeWire: TextWire = Object.freeze({
  dialect: "lmstudio_native",
  interpretStream: interpretLmStudioNativeStream,

  buildPayload({ revision, profile, systemPrompt, foldedInput, streaming, temperature }) {
    return {
      model: profile.model,
      input: foldedInput,
      // A story turn is self-contained and never continues a stored chat. Revision 1 still asked LM Studio to store it.
      store: revision === FIRST_TEXT_DIALECT_REVISION,
      stream: streaming,
      ...(temperature === undefined ? {} : { temperature }),
      max_output_tokens: profile.maxOutputTokens,
      system_prompt: systemPrompt
    };
  },

  // World authoring continues stored chats with `previous_response_id`, so it stays stateful in every revision.
  buildLegacyPayload({ profile, request, rejectedResponse }) {
    const payload: Record<string, unknown> = {
      model: profile.model,
      input: request.previousResponseId && request.recoveryInput
        ? request.recoveryInput
        : request.recoveryInput
          ? `${request.input}${rejectedResponse ? `\n\nREJECTED RESPONSE TO REWRITE:\n${rejectedResponse}` : ""}\n\nRECOVERY REQUIREMENT:\n${request.recoveryInput}`
          : request.input,
      store: true,
      stream: Boolean(request.onChunk),
      temperature: request.recoveryInput ? 0.2 : profile.temperature,
      max_output_tokens: profile.maxOutputTokens
    };
    if (request.previousResponseId) payload.previous_response_id = request.previousResponseId;
    else payload.system_prompt = request.systemPrompt;
    return payload;
  },

  endpoint(profile) {
    return `${lmStudioRoot(profile.baseUrl)}/api/v1/chat`;
  },

  dispatchHeaders(profile, _prepared, url) {
    return headers(profile, url);
  }
});
