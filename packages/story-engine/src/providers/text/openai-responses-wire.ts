import { modelAcceptsSampling } from "../../../../contracts/src/text-provider-capabilities.js";
import { headers, openAiRoot } from "../../provider-http.js";
import { interpretOpenAiResponsesStream } from "./openai-responses-stream.js";
import type { TextWire } from "./wire.js";

/**
 * OpenAI Responses request shape (`POST /v1/responses`). Source: `docs/review/provider-api-sources/openai.md`;
 * decisions: `docs/architecture/0053-native-wire-dialects.md`.
 *
 * Every request is stateless: it sends `store: false` and the whole conversation, never `previous_response_id`.
 */

type InputMessage = Readonly<{ role: "user" | "assistant"; content: string }>;

/** The system prompt is the top-level `instructions`; the turn is a list of input messages. */
function body(model: string, maxOutputTokens: number, systemPrompt: string, input: readonly InputMessage[],
  temperature: number | undefined, streaming: boolean, promptCacheKey: string | undefined): Record<string, unknown> {
  return {
    model,
    ...(systemPrompt ? { instructions: systemPrompt } : {}),
    input,
    max_output_tokens: maxOutputTokens,
    // Sent only to the models known to take it; any other model uses its default.
    ...(temperature !== undefined && modelAcceptsSampling("openai", model) ? { temperature } : {}),
    store: false,
    ...(streaming ? { stream: true } : {}),
    // One opaque key per campaign routes its turns to the same prompt cache; a request without a campaign sends none.
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {})
  };
}

export const openAiResponsesWire: TextWire = Object.freeze({
  dialect: "openai_responses",
  interpretStream: interpretOpenAiResponsesStream,

  buildPayload({ profile, systemPrompt, input, recoveryInput, rejectedResponse, temperature, streaming, promptCacheKey }) {
    return body(profile.model, profile.maxOutputTokens, systemPrompt, [
      { role: "user", content: input },
      ...(recoveryInput && rejectedResponse ? [{ role: "assistant" as const, content: rejectedResponse }] : []),
      ...(recoveryInput ? [{ role: "user" as const, content: recoveryInput }] : [])
    ], temperature, streaming, promptCacheKey);
  },

  buildLegacyPayload({ profile, request, rejectedResponse }) {
    return body(profile.model, profile.maxOutputTokens, request.systemPrompt, [
      { role: "user", content: request.input },
      ...(request.recoveryInput ? [
        { role: "assistant" as const, content: rejectedResponse || "The previous response was incomplete or invalid." },
        { role: "user" as const, content: request.recoveryInput }
      ] : [])
    ], request.recoveryInput ? 0.2 : profile.temperature, Boolean(request.onChunk), request.promptCacheKey);
  },

  endpoint(profile) {
    return `${openAiRoot(profile.baseUrl)}/responses`;
  },

  dispatchHeaders(profile, _prepared, url) {
    // The key goes only to the profile's own origin.
    return headers(profile, url);
  }
});
