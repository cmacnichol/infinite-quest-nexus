import {
  FIRST_TEXT_DIALECT_REVISION, textProviderCapabilities, type TextDialectRevision, type TextProviderCapabilities
} from "../../../../contracts/src/text-provider-capabilities.js";
import { headers, lmStudioRoot, openAiRoot } from "../../provider-http.js";
import { interpretOpenAiChatStream } from "./openai-chat-stream.js";
import type { TextWire } from "./wire.js";

type ChatCompletionsFields = NonNullable<TextProviderCapabilities["chatCompletions"]>;

/** Revision 1 writes these fields on every type. */
const FIRST_REVISION_FIELDS: ChatCompletionsFields = { tokenLimitField: "max_tokens", streamUsageOption: true };

/** The token-limit field and the stream usage option a request of this type and revision writes. */
function chatCompletionsFields(providerType: string, revision: TextDialectRevision): ChatCompletionsFields {
  if (revision === FIRST_TEXT_DIALECT_REVISION) return FIRST_REVISION_FIELDS;
  return textProviderCapabilities(providerType)?.chatCompletions ?? FIRST_REVISION_FIELDS;
}

function streamFields(fields: ChatCompletionsFields): Record<string, unknown> {
  return fields.streamUsageOption ? { stream: true, stream_options: { include_usage: true } } : { stream: true };
}

/** OpenAI Chat Completions request shape. OpenRouter's routing and cache fields are part of this dialect. */
export const openAiChatWire: TextWire = Object.freeze({
  dialect: "openai_chat",
  interpretStream: interpretOpenAiChatStream,

  buildPayload({ revision, profile, systemPrompt, input, recoveryInput, rejectedResponse, streaming, temperature, responseContract, responseFormat, frozenParameters, boundPreset }) {
    const isRecovery = Boolean(recoveryInput);
    const fields = chatCompletionsFields(profile.providerType, revision);
    return {
      model: profile.model,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: input },
        ...(isRecovery && rejectedResponse
          ? [{ role: "assistant", content: rejectedResponse }]
          : []),
        ...(isRecovery ? [{ role: "user", content: recoveryInput! }] : [])
      ],
      ...(temperature === undefined ? {} : { temperature }),
      [fields.tokenLimitField]: profile.maxOutputTokens,
      ...frozenParameters,
      ...(responseContract?.mode === "json_schema" ? {
        response_format: { type: "json_schema", json_schema: { name: responseContract.schemaName, strict: true, schema: responseContract.schema } },
        ...(profile.providerType === "openrouter" && responseContract.version === 1 ? { provider: { require_parameters: true, only: responseContract.providerRoutingSlugs } }
          : profile.providerType === "openrouter" && responseContract.version === 2 && responseContract.admission.basis === "model_verified"
            ? { provider: { require_parameters: true, only: responseContract.admission.verification.providerRoutingSlugs } } : {}),
        ...(profile.providerType === "openrouter" && responseContract.version === 2 && responseContract.admission.basis === "preset_trusted"
          && boundPreset && !boundPreset.remoteRouting
          ? { provider: { ...boundPreset.candidate.providerPolicy, require_parameters: true } } : {})
      } : responseContract?.mode === "json_object" ? { response_format: { type: "json_object" } } : responseFormat === false ? {} : { response_format: { type: "json_object" } }),
      ...(streaming ? streamFields(fields) : {})
    };
  },

  buildLegacyPayload({ revision, profile, request, rejectedResponse, responseFormat }) {
    const fields = chatCompletionsFields(profile.providerType, revision);
    return {
      model: profile.model,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.input },
        ...(request.recoveryInput ? [
          { role: "assistant", content: rejectedResponse || "The previous response was incomplete or invalid." },
          { role: "user", content: request.recoveryInput }
        ] : [])
      ],
      temperature: request.recoveryInput ? 0.2 : profile.temperature,
      [fields.tokenLimitField]: profile.maxOutputTokens,
      ...(responseFormat === false ? {} : { response_format: { type: "json_object" } }),
      ...(request.onChunk ? streamFields(fields) : {})
    };
  },

  endpoint(profile) {
    // LM Studio serves this dialect beside its native API, under the same root.
    const baseUrl = profile.providerType === "lmstudio" ? lmStudioRoot(profile.baseUrl) : profile.baseUrl;
    return `${openAiRoot(baseUrl)}/chat/completions`;
  },

  dispatchHeaders(profile, prepared, url, sessionKey) {
    return {
      ...headers(profile, url),
      ...(profile.providerType === "openrouter" && prepared.responseCache?.enabled !== undefined
        ? { "X-OpenRouter-Cache": String(prepared.responseCache.enabled) } : {}),
      ...(profile.providerType === "openrouter" && prepared.responseCache?.ttlSeconds !== undefined
        ? { "X-OpenRouter-Cache-TTL": String(prepared.responseCache.ttlSeconds) } : {}),
      // The key links a campaign's turns, so only OpenRouter itself may receive it.
      ...(sessionKey && profile.providerType === "openrouter" && new URL(url).origin === "https://openrouter.ai"
        ? { "x-session-id": sessionKey } : {})
    };
  }
});
