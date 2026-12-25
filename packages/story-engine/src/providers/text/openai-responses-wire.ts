import { openAiReasoningEffort } from "../../../../contracts/src/openai-reasoning.js";
import { isOpenAiWireSchemaVersion, openAiSchemaIssues, originalProviderSchemaVersion } from "../../../../contracts/src/provider-output-schema.js";
import { modelAcceptsSampling } from "../../../../contracts/src/text-provider-capabilities.js";
import { crossTurnInputPrefix } from "../../prompt.js";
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

/** Pin the supported IDs to this revision. Do not infer support from a gateway alias. */
const EXPLICIT_CACHE_MODEL = /^gpt-(?:5\.6(?:-sol|-luna)?|6-(?:astra|sol|luna)|6\.1-(?:sol|terra)|6\.2-(?:astra|sol)|6\.3-astra)(?:-\d{4}-\d{2}-\d{2})?$/;

/** Only application instructions have developer authority. World content remains in the user role. */
function nativeInput(model: string, systemPrompt: string, messages: readonly InputMessage[]) {
  const instructions = systemPrompt ? [{ role: "developer", content: systemPrompt }] : [];
  const [turn, ...repair] = messages;
  const prefix = turn && crossTurnInputPrefix(turn.content);
  if (!turn || !prefix) return { input: [...instructions, ...messages] };
  const explicit = EXPLICIT_CACHE_MODEL.test(model);
  return {
    input: [...instructions,
      { role: "user", content: explicit
        ? [{ type: "input_text", text: prefix, prompt_cache_breakpoint: { mode: "explicit" } }] : prefix },
      { role: "user", content: turn.content.slice(prefix.length) },
      ...repair],
    ...(explicit ? { prompt_cache_options: { mode: "explicit" } } : {})
  };
}

function body(revision: TextWirePayloadInput["revision"], profile: TextWirePayloadInput["profile"], systemPrompt: string, input: readonly InputMessage[],
  temperature: number | undefined, streaming: boolean, promptCacheKey: string | undefined,
  format?: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { model, maxOutputTokens } = profile;
  const effort = revision >= 6 ? openAiReasoningEffort(model, profile.configuration) : undefined;
  return {
    model,
    ...(revision >= 6 ? nativeInput(model, systemPrompt, input)
      : { ...(systemPrompt ? { instructions: systemPrompt } : {}), input }),
    ...(format ? { text: { format } } : {}),
    max_output_tokens: maxOutputTokens,
    ...(effort ? { reasoning: { effort } } : {}),
    // Sent only to the models known to take it; any other model uses its default.
    ...(temperature !== undefined && modelAcceptsSampling("openai", model) ? { temperature } : {}),
    store: false,
    ...(streaming ? { stream: true } : {}),
    // A campaign key separates cache accounting. Prefix reuse still depends on the model and matching input.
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
  const frozen = ["cast-discovery-v1", "cast-discovery-v2", "cast-discovery-v3", "continuity-review-v2-openai-wire"].includes(contract.schemaVersion);
  const issues = openAiSchemaIssues(contract.schema, { model, frozen });
  if (issues.length) throw new Error(`The ${contract.operation} response schema uses features OpenAI does not accept: ${issues.slice(0, 5).join("; ")}.`);
  return { type: "json_schema", name: contract.schemaName, schema: contract.schema, strict: true };
}

export const openAiResponsesWire: TextWire = Object.freeze({
  dialect: "openai_responses",
  interpretStream: interpretOpenAiResponsesStream,

  buildPayload({ revision, profile, systemPrompt, input, recoveryInput, rejectedResponse, temperature, streaming, promptCacheKey, responseContract }) {
    return body(revision, profile, systemPrompt, [
      { role: "user", content: input },
      ...(recoveryInput && rejectedResponse ? [{ role: "assistant" as const, content: rejectedResponse }] : []),
      ...(recoveryInput ? [{ role: "user" as const, content: recoveryInput }] : [])
    ], temperature, streaming, promptCacheKey, openAiResponseFormat(responseContract, profile.model));
  },

  buildLegacyPayload({ revision, profile, request, rejectedResponse }) {
    return body(revision, profile, request.systemPrompt, [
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
