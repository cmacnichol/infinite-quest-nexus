import { isOpenAiWireSchemaVersion, openAiSchemaIssues, originalProviderSchemaVersion } from "../../../../contracts/src/provider-output-schema.js";
import { modelAcceptsSampling } from "../../../../contracts/src/text-provider-capabilities.js";
import { headers, openAiRoot } from "../../provider-http.js";
import { interpretOpenAiResponsesStream } from "./openai-responses-stream.js";
import type { TextWire, TextWirePayloadInput } from "./wire.js";

/**
 * OpenAI Responses request shape (`POST /v1/responses`). Source: `docs/review/provider-api-sources/openai.md`;
 * decisions: `docs/architecture/0053-native-wire-dialects.md`.
 *
 * Every request is stateless: it sends `store: false` and the whole conversation, never `previous_response_id`.
 */

type InputMessage = Readonly<{ role: "user" | "assistant"; content: string }>;

/** The system prompt is the top-level `instructions`; the turn is a list of input messages. */
function body(model: string, maxOutputTokens: number, systemPrompt: string, input: readonly InputMessage[],
  temperature: number | undefined, streaming: boolean, promptCacheKey: string | undefined,
  format?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  return {
    model,
    ...(systemPrompt ? { instructions: systemPrompt } : {}),
    input,
    ...(format ? { text: { format } } : {}),
    max_output_tokens: maxOutputTokens,
    // Sent only to the models known to take it; any other model uses its default.
    ...(temperature !== undefined && modelAcceptsSampling("openai", model) ? { temperature } : {}),
    store: false,
    ...(streaming ? { stream: true } : {}),
    // One opaque key per campaign routes its turns to the same prompt cache; a request without a campaign sends none.
    ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {})
  };
}

/** A schema name OpenAI accepts: letters, digits, underscores and dashes, at most 64 characters. */
const SCHEMA_NAME = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The `text.format` a response contract sends: a strict JSON Schema. OpenAI rejects a strict request whose schema
 * uses a feature it does not accept, so the contract must name a registered version that OpenAI takes as it is or
 * an OpenAI wire version, and the schema is checked here, before anything is sent.
 */
export function openAiResponseFormat(contract: TextWirePayloadInput["responseContract"], model: string): Readonly<Record<string, unknown>> | undefined {
  if (!contract) return undefined;
  // A version 1 contract, or a JSON-object one, is refused as it was before this provider type accepted any.
  if (contract.mode !== "json_schema" || contract.version !== 2) {
    throw new Error("This provider adapter does not support prepared response contracts.");
  }
  if (!isOpenAiWireSchemaVersion(contract.schemaVersion) && originalProviderSchemaVersion(contract.schemaVersion) !== contract.schemaVersion) {
    throw new Error(`Schema version '${contract.schemaVersion}' is not a version OpenAI is sent.`);
  }
  if (!SCHEMA_NAME.test(contract.schemaName)) throw new Error(`Schema name '${contract.schemaName}' is not one OpenAI accepts.`);
  const frozen = ["cast-discovery-v1", "cast-discovery-v2", "continuity-review-v2-openai-wire"].includes(contract.schemaVersion);
  const issues = openAiSchemaIssues(contract.schema, { model, frozen });
  if (issues.length) throw new Error(`The ${contract.operation} response schema uses features OpenAI does not accept: ${issues.slice(0, 5).join("; ")}.`);
  return { type: "json_schema", name: contract.schemaName, schema: contract.schema, strict: true };
}

export const openAiResponsesWire: TextWire = Object.freeze({
  dialect: "openai_responses",
  interpretStream: interpretOpenAiResponsesStream,

  buildPayload({ profile, systemPrompt, input, recoveryInput, rejectedResponse, temperature, streaming, promptCacheKey, responseContract }) {
    return body(profile.model, profile.maxOutputTokens, systemPrompt, [
      { role: "user", content: input },
      ...(recoveryInput && rejectedResponse ? [{ role: "assistant" as const, content: rejectedResponse }] : []),
      ...(recoveryInput ? [{ role: "user" as const, content: recoveryInput }] : [])
    ], temperature, streaming, promptCacheKey, openAiResponseFormat(responseContract, profile.model));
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
