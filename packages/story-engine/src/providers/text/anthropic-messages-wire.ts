import { anthropicSchemaIssues, isAnthropicWireSchemaVersion } from "../../../../contracts/src/provider-output-schema.js";
import type { TextDialectRevision } from "../../../../contracts/src/text-provider-capabilities.js";
import { crossTurnInputPrefix } from "../../prompt.js";
import { rootUrl } from "../../provider-http.js";
import type { TextProviderProfile } from "../../providers.js";
import { interpretAnthropicMessagesStream } from "./anthropic-messages-stream.js";
import type { TextWire, TextWirePayloadInput } from "./wire.js";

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

type TextBlock = Readonly<{ type: "text"; text: string; cache_control?: CacheControl }>;
type Message = Readonly<{ role: "user" | "assistant"; content: string | readonly TextBlock[] }>;
type CacheControl = Readonly<{ type: "ephemeral"; ttl?: "1h" }>;

/** The dialect revision from which a request carries a cache breakpoint. */
const CACHE_BREAKPOINT_REVISION = 3;

/**
 * The profile's cache lifetime. One hour unless the profile chose five minutes; five minutes is the provider default
 * and is written without `ttl`, as the documentation shows it.
 */
function cacheControl(configuration: Readonly<Record<string, unknown>> | undefined): CacheControl {
  return configuration?.promptCacheLifetime === "5m" ? { type: "ephemeral" } : { type: "ephemeral", ttl: "1h" };
}

/**
 * Places the one cache breakpoint at the end of the part of the prompt that repeats on every turn (ADR 0053). Anthropic
 * writes a cache entry only at a marked block and reads one only when the prompt up to that block is identical, so
 * the marker ends the world's rules and canon, the start of ADR 0052's stable prefix that does not change between
 * turns. The first user message is split there into two text blocks. A request without that start marks the end of
 * the system prompt instead.
 */
function withCacheBreakpoint(systemPrompt: string, messages: readonly Message[], control: CacheControl): {
  system: string | readonly TextBlock[]; messages: readonly Message[];
} {
  const [first, ...rest] = messages;
  const prefix = first && typeof first.content === "string" ? crossTurnInputPrefix(first.content) : null;
  if (first && typeof first.content === "string" && prefix) {
    return { system: systemPrompt, messages: [{ role: first.role, content: [
      { type: "text", text: prefix, cache_control: control },
      { type: "text", text: first.content.slice(prefix.length) }
    ] }, ...rest] };
  }
  return { system: systemPrompt ? [{ type: "text", text: systemPrompt, cache_control: control }] : systemPrompt, messages };
}

/** The system prompt is a top-level field. A recovery ends with a user message, because current models refuse prefill. */
function body(revision: TextDialectRevision, configuration: Readonly<Record<string, unknown>> | undefined, model: string,
  maxOutputTokens: number, systemPrompt: string, messages: readonly Message[], streaming: boolean,
  schema?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const prompt = revision >= CACHE_BREAKPOINT_REVISION
    ? withCacheBreakpoint(systemPrompt, messages, cacheControl(configuration))
    : { system: systemPrompt, messages };
  return {
    model,
    max_tokens: maxOutputTokens,
    ...(prompt.system.length ? { system: prompt.system } : {}),
    messages: prompt.messages,
    ...(schema ? { output_config: { format: { type: "json_schema", schema } } } : {}),
    ...(streaming ? { stream: true } : {})
  };
}

/**
 * The schema a response contract sends. Anthropic enforces a JSON Schema only, and rejects a request whose schema
 * uses a feature it does not accept, so the contract must name an Anthropic wire version and the schema is checked
 * here, before anything is sent.
 */
function contractSchema(contract: TextWirePayloadInput["responseContract"]): Readonly<Record<string, unknown>> | undefined {
  if (!contract) return undefined;
  if (contract.mode !== "json_schema" || contract.version !== 2) {
    throw new Error("An Anthropic profile accepts only a version 2 JSON Schema response contract.");
  }
  if (!isAnthropicWireSchemaVersion(contract.schemaVersion)) {
    throw new Error(`Schema version '${contract.schemaVersion}' is not an Anthropic wire version.`);
  }
  const issues = anthropicSchemaIssues(contract.schema);
  if (issues.length) throw new Error(`The response schema uses features Anthropic does not accept: ${issues.slice(0, 5).join("; ")}.`);
  return contract.schema;
}

export const anthropicMessagesWire: TextWire = Object.freeze({
  dialect: "anthropic_messages",
  interpretStream: interpretAnthropicMessagesStream,

  buildPayload({ revision, profile, systemPrompt, input, recoveryInput, rejectedResponse, streaming, responseContract }) {
    return body(revision, profile.configuration, profile.model, profile.maxOutputTokens, systemPrompt, [
      { role: "user", content: input },
      ...(recoveryInput && rejectedResponse ? [{ role: "assistant" as const, content: rejectedResponse }] : []),
      ...(recoveryInput ? [{ role: "user" as const, content: recoveryInput }] : [])
    ], streaming, contractSchema(responseContract));
  },

  buildLegacyPayload({ revision, profile, request, rejectedResponse }) {
    return body(revision, profile.configuration, profile.model, profile.maxOutputTokens, request.systemPrompt, [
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
