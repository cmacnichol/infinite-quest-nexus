import { resolveChatCompletions } from "../../../../contracts/src/chat-completions.js";
import {
  COMPATIBLE_CHAT_DIALECT_REVISION, FIRST_TEXT_DIALECT_REVISION, textProviderCapabilities, type TextDialectRevision, type TextProviderCapabilities
} from "../../../../contracts/src/text-provider-capabilities.js";
import { headers, lmStudioRoot, openAiRoot } from "../../provider-http.js";
import { crossTurnInputPrefix } from "../../prompt.js";
import { interpretOpenAiChatStream } from "./openai-chat-stream.js";
import type { TextWire } from "./wire.js";

type ChatCompletionsFields = NonNullable<TextProviderCapabilities["chatCompletions"]>;

/** Revision 1 writes these fields on every type. */
const FIRST_REVISION_FIELDS: ChatCompletionsFields = { tokenLimitField: "max_tokens", streamUsageOption: true };

/** The token-limit field and the stream usage option a request of this type and revision writes. */
function chatCompletionsFields(profile: { providerType: string; configuration?: Record<string, unknown> }, revision: TextDialectRevision) {
  if (profile.providerType === "openai_compatible" && revision >= COMPATIBLE_CHAT_DIALECT_REVISION) return resolveChatCompletions(profile.configuration);
  const fields = revision === FIRST_TEXT_DIALECT_REVISION ? FIRST_REVISION_FIELDS
    : textProviderCapabilities(profile.providerType)?.chatCompletions ?? FIRST_REVISION_FIELDS;
  return { ...fields, instructionRole: "system", sampling: true, jsonObject: true };
}

function streamFields(fields: ChatCompletionsFields): Record<string, unknown> {
  return fields.streamUsageOption ? { stream: true, stream_options: { include_usage: true } } : { stream: true };
}

/** The dialect revision from which an OpenRouter request may carry a prompt cache marker. */
const CACHE_MARKER_REVISION = 4;

type ChatMessage = Readonly<{ role: string; content: string | ReadonlyArray<Record<string, unknown>> }>;

/**
 * OpenRouter's prompt cache marker, for a model the job froze as one whose listing has a cache-write price: such a
 * model caches only when asked, and a model that caches automatically gets no marker. The marker sits where the
 * Anthropic breakpoint does (ADR 0053): it ends the world's rules and canon, the start of the prompt that repeats on
 * every turn, so the first user message is split there into two text parts. A request whose input does not start
 * with them marks the end of the system prompt. No `ttl` is written, so the upstream's default lifetime applies; some
 * upstreams accept only that one (`docs/review/provider-api-sources/openrouter.md`, section 6). A bound preset routes
 * to models it names itself, so it carries no marker.
 */
function withCacheMarker(messages: readonly ChatMessage[]): ChatMessage[] {
  const control = { type: "ephemeral" };
  const userIndex = messages.findIndex((message) => message.role === "user");
  const user = messages[userIndex];
  const prefix = user && typeof user.content === "string" ? crossTurnInputPrefix(user.content) : null;
  if (user && typeof user.content === "string" && prefix) {
    return messages.map((message, index) => index !== userIndex ? message : { role: message.role, content: [
      { type: "text", text: prefix, cache_control: control },
      { type: "text", text: user.content.slice(prefix.length) }
    ] });
  }
  return messages.map((message, index) => index === 0 && message.role === "system" && typeof message.content === "string" && message.content
    ? { role: message.role, content: [{ type: "text", text: message.content, cache_control: control }] }
    : message);
}

function marked(messages: ChatMessage[], providerType: string, revision: TextDialectRevision, cacheMarker: boolean): ChatMessage[] {
  return providerType === "openrouter" && cacheMarker && revision >= CACHE_MARKER_REVISION ? withCacheMarker(messages) : messages;
}

/** OpenAI Chat Completions request shape. OpenRouter's routing and cache fields are part of this dialect. */
export const openAiChatWire: TextWire = Object.freeze({
  dialect: "openai_chat",
  interpretStream: interpretOpenAiChatStream,

  buildPayload({ revision, cacheMarker, profile, systemPrompt, input, recoveryInput, rejectedResponse, streaming, temperature, responseContract, responseFormat, frozenParameters, boundPreset }) {
    const isRecovery = Boolean(recoveryInput);
    const fields = chatCompletionsFields(profile, revision);
    return {
      model: profile.model,
      messages: marked([
        { role: fields.instructionRole, content: systemPrompt },
        { role: "user", content: input },
        ...(isRecovery && rejectedResponse
          ? [{ role: "assistant", content: rejectedResponse }]
          : []),
        ...(isRecovery ? [{ role: "user", content: recoveryInput! }] : [])
      ], profile.providerType, revision, cacheMarker && !boundPreset),
      ...(!fields.sampling || temperature === undefined ? {} : { temperature }),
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
      } : responseContract?.mode === "json_object" ? { response_format: { type: "json_object" } } : !fields.jsonObject || responseFormat === false ? {} : { response_format: { type: "json_object" } }),
      ...(streaming ? streamFields(fields) : {})
    };
  },

  buildLegacyPayload({ revision, cacheMarker, profile, request, rejectedResponse, responseFormat }) {
    const fields = chatCompletionsFields(profile, revision);
    return {
      model: profile.model,
      messages: marked([
        { role: fields.instructionRole, content: request.systemPrompt },
        { role: "user", content: request.input },
        ...(request.recoveryInput ? [
          { role: "assistant", content: rejectedResponse || "The previous response was incomplete or invalid." },
          { role: "user", content: request.recoveryInput }
        ] : [])
      ], profile.providerType, revision, cacheMarker),
      ...(fields.sampling ? { temperature: request.recoveryInput ? 0.2 : profile.temperature } : {}),
      [fields.tokenLimitField]: profile.maxOutputTokens,
      ...(!fields.jsonObject || responseFormat === false ? {} : { response_format: { type: "json_object" } }),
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
      // A Manifest session uses only a derived campaign digest, including on self-hosted gateways.
      ...(profile.providerType === "manifest" && sessionKey && /^[a-f0-9]{64}$/.test(sessionKey)
        && new URL(url).origin === new URL(profile.baseUrl).origin ? { "x-session-key": sessionKey } : {}),
      // Only OpenRouter itself may receive its session ID.
      ...(sessionKey && profile.providerType === "openrouter" && new URL(url).origin === "https://openrouter.ai"
        ? { "x-session-id": sessionKey } : {})
    };
  }
});
