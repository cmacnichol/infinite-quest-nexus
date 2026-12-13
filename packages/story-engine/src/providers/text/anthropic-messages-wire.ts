import { rootUrl } from "../../provider-http.js";
import type { TextProviderProfile } from "../../providers.js";
import { interpretAnthropicMessagesStream } from "./anthropic-messages-stream.js";
import type { TextWire } from "./wire.js";

/**
 * Anthropic Messages request shape. Source: `docs/review/provider-api-sources/anthropic.md`; decisions:
 * `docs/architecture/0053-native-wire-dialects.md`.
 */

/** The API version every request states. It rejects `temperature`, `top_p` and `top_k`, so the dialect writes none. */
export const ANTHROPIC_API_VERSION = "2026-10-21";

/** The API root, whether the profile's base URL names the host or the host with `/v1`. */
export function anthropicRoot(baseUrl: string): string {
  return rootUrl(baseUrl).replace(/\/v1$/i, "");
}

/** Headers for any Anthropic call. The key goes only to the profile's own origin. */
export function anthropicHeaders(profile: Pick<TextProviderProfile, "apiKey" | "baseUrl">, endpoint: string): Record<string, string> {
  let sameOrigin = false;
  try { sameOrigin = new URL(endpoint).origin === new URL(profile.baseUrl).origin; } catch { /* An invalid URL receives no key. */ }
  return {
    "content-type": "application/json",
    "anthropic-version": ANTHROPIC_API_VERSION,
    ...(profile.apiKey && sameOrigin ? { "x-api-key": profile.apiKey } : {})
  };
}

type Message = Readonly<{ role: "user" | "assistant"; content: string }>;

/** The system prompt is a top-level field. A recovery ends with a user message, because current models refuse prefill. */
function body(model: string, maxOutputTokens: number, systemPrompt: string, messages: readonly Message[], streaming: boolean): Record<string, unknown> {
  return {
    model,
    max_tokens: maxOutputTokens,
    ...(systemPrompt ? { system: systemPrompt } : {}),
    messages,
    ...(streaming ? { stream: true } : {})
  };
}

export const anthropicMessagesWire: TextWire = Object.freeze({
  dialect: "anthropic_messages",
  interpretStream: interpretAnthropicMessagesStream,

  buildPayload({ profile, systemPrompt, input, recoveryInput, rejectedResponse, streaming }) {
    return body(profile.model, profile.maxOutputTokens, systemPrompt, [
      { role: "user", content: input },
      ...(recoveryInput && rejectedResponse ? [{ role: "assistant" as const, content: rejectedResponse }] : []),
      ...(recoveryInput ? [{ role: "user" as const, content: recoveryInput }] : [])
    ], streaming);
  },

  buildLegacyPayload({ profile, request, rejectedResponse }) {
    return body(profile.model, profile.maxOutputTokens, request.systemPrompt, [
      { role: "user", content: request.input },
      ...(request.recoveryInput ? [
        { role: "assistant" as const, content: rejectedResponse || "The previous response was incomplete or invalid." },
        { role: "user" as const, content: request.recoveryInput }
      ] : [])
    ], Boolean(request.onChunk));
  },

  endpoint(profile) {
    return `${anthropicRoot(profile.baseUrl)}/v1/messages`;
  },

  dispatchHeaders(profile, _prepared, url) {
    return anthropicHeaders(profile, url);
  }
});
