/**
 * What each text provider type supports. Code that needs to know reads this declaration, so a new provider type is
 * described in one place and is not found by comparing provider type names.
 */

/** The published API standard a request is written in. */
export type TextWireDialect = "openai_chat" | "lmstudio_native" | "anthropic_messages" | "openai_responses";

export type TextResponseContractMode = "json_object" | "json_schema";

export type TextProviderCapabilities = Readonly<{
  /** The dialect for ordinary requests, and the one for a request bound to a strict JSON Schema. */
  dialects: Readonly<{ standard: TextWireDialect; strictSchema: TextWireDialect }>;
  /**
   * Sampling settings a profile of this type may set. `models` narrows them to the models a rule names; a request
   * for any other model carries none (see `modelAcceptsSampling`).
   */
  sampling: Readonly<{ temperature: boolean; models?: "openai_sampling_families" }>;
  /** Prepared response contracts. `null` means the provider type accepts none. */
  responseContracts: Readonly<{
    /** Modes the provider enforces while it decodes. Any other mode is a request in the prompt only. */
    enforcedModes: readonly TextResponseContractMode[];
    /**
     * What shows that one model accepts a schema. `advertised_parameters`: the model list must advertise parameters,
     * and a list that states none leaves support unknown. `probe`: a verification record written by a probe of the
     * model is enough when the list states no parameters; a list that does state them must still name
     * `requiredAdvertisedParameters`.
     */
    modelEvidence: "advertised_parameters" | "probe";
    /** Parameters a model must advertise, when it advertises any, before a schema may be sent. */
    requiredAdvertisedParameters: readonly string[];
    /** Whether a schema verification is bound to named upstream routes. */
    routedBySlug: boolean;
  }> | null;
  /**
   * How the provider reuses a repeated prompt start: `automatic` needs nothing in the request, `explicit` needs
   * markers, `none` has no reuse.
   */
  promptCache: "automatic" | "explicit" | "none";
  /**
   * Whether reported input tokens already include the tokens read from and written to the cache. The adapter adds
   * them when they do not, so recorded input tokens are the whole prompt for every provider type.
   */
  usage: Readonly<{ inputIncludesCachedTokens: boolean }>;
  /**
   * Where the cost of a call comes from. `reported`: the cost the provider sends with a response, recorded only when
   * it sends one. `entered`: the provider publishes no prices, so the user enters prices per model on the profile
   * (`configuration.modelPrices`) and the cost is computed from them and the reported usage. `none`: no cost.
   * `listed`: prefer a reported charge, otherwise use the serving model's published prices and reported usage.
   */
  prices: "reported" | "entered" | "listed" | "none";
  /**
   * How this type writes a Chat Completions request from dialect revision 2 on: the field that limits output tokens,
   * and whether a streamed request asks for usage with `stream_options.include_usage`. Revision 1 writes `max_tokens`
   * and asks for usage on every type. `null` when the type never writes Chat Completions.
   */
  chatCompletions: Readonly<{ tokenLimitField: "max_tokens" | "max_completion_tokens"; streamUsageOption: boolean }> | null;
}>;

const chatCompletions = { standard: "openai_chat", strictSchema: "openai_chat" } as const;

/** The Chat Completions fields every type wrote before revision 2. */
const chatCompletionsUnchanged = { tokenLimitField: "max_tokens", streamUsageOption: true } as const;

const TEXT_PROVIDER_CAPABILITIES = {
  lmstudio: {
    dialects: { standard: "lmstudio_native", strictSchema: "openai_chat" },
    sampling: { temperature: true },
    responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: ["response_format"], routedBySlug: false },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true },
    prices: "none",
    chatCompletions: chatCompletionsUnchanged
  },
  openrouter: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    responseContracts: {
      enforcedModes: ["json_object", "json_schema"], modelEvidence: "advertised_parameters",
      requiredAdvertisedParameters: ["response_format", "structured_outputs"], routedBySlug: true
    },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true },
    prices: "reported",
    // `max_tokens` is deprecated in favour of `max_completion_tokens`, and usage arrives in every response, so
    // `stream_options.include_usage` has no effect (docs/review/provider-api-sources/openrouter.md).
    chatCompletions: { tokenLimitField: "max_completion_tokens", streamUsageOption: false }
  },
  openai_compatible: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    // `supported_parameters` is an OpenRouter field, not part of OpenAI's model list, so a server that follows the
    // standard states no parameters and a verification record is the evidence (issue 334, 2026-12-15). A server whose
    // list does state parameters and leaves out `response_format` is still refused.
    responseContracts: {
      enforcedModes: ["json_object", "json_schema"], modelEvidence: "probe",
      requiredAdvertisedParameters: ["response_format"], routedBySlug: false
    },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true },
    prices: "reported",
    // A compatible server may implement an older Chat Completions, which knows only `max_tokens`.
    chatCompletions: chatCompletionsUnchanged
  },
  manifest: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: [], routedBySlug: false },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true },
    prices: "listed",
    chatCompletions: chatCompletionsUnchanged
  },
  anthropic: {
    dialects: { standard: "anthropic_messages", strictSchema: "anthropic_messages" },
    // The current API version rejects temperature, top_p and top_k on every model.
    sampling: { temperature: false },
    // Only a JSON Schema is enforced; there is no JSON-object mode. The model list does not say which models
    // accept a schema, so a verification record is the evidence.
    responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: [], routedBySlug: false },
    promptCache: "explicit",
    // `input_tokens` counts only the tokens after the last cache breakpoint.
    usage: { inputIncludesCachedTokens: false },
    // The model list has no prices.
    prices: "entered",
    chatCompletions: null
  },
  openai: {
    dialects: { standard: "openai_responses", strictSchema: "openai_responses" },
    // OpenAI does not say which models reject temperature and top_p, so only the families named in
    // `OPENAI_SAMPLING_MODEL` receive a temperature.
    sampling: { temperature: true, models: "openai_sampling_families" },
    // A strict JSON Schema in `text.format`. The model list says nothing about structured output, so a verification
    // record is the evidence. The JSON-object mode is not offered: a version 2 contract is a JSON Schema contract.
    responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: [], routedBySlug: false },
    promptCache: "automatic",
    // `input_tokens` is the whole prompt; `cached_tokens` and `cache_write_tokens` are parts of it.
    usage: { inputIncludesCachedTokens: true },
    chatCompletions: null,
    // The model list has no prices.
    prices: "entered"
  }
} as const satisfies Record<string, TextProviderCapabilities>;

export type TextProviderType = keyof typeof TEXT_PROVIDER_CAPABILITIES;

/** Provider types that accept prepared response contracts. */
export type ResponseContractProviderType = {
  [Type in TextProviderType]: (typeof TEXT_PROVIDER_CAPABILITIES)[Type]["responseContracts"] extends null ? never : Type
}[TextProviderType];

/** Provider types that accept a version 1 response contract. Later provider types accept only version 2. */
export type ResponseContractV1ProviderType = Exclude<ResponseContractProviderType, "anthropic" | "openai" | "manifest">;

export const TEXT_PROVIDER_TYPES = Object.freeze(Object.keys(TEXT_PROVIDER_CAPABILITIES)) as readonly TextProviderType[];

/** The declaration for a provider type, or `null` when the type does not generate text (an image provider). */
export function textProviderCapabilities(providerType: string): TextProviderCapabilities | null {
  return Object.hasOwn(TEXT_PROVIDER_CAPABILITIES, providerType) ? TEXT_PROVIDER_CAPABILITIES[providerType as TextProviderType] : null;
}

/**
 * The OpenAI model families that take a temperature: GPT-3.5 and GPT-4 (`gpt-4`, `gpt-4o`, `gpt-4.1`, `gpt-4.5`),
 * `chatgpt-4o`, and fine-tunes of them. OpenAI does not document which models reject sampling parameters, so this is
 * a conservative rule of Nexus: the families above came before the reasoning models, and every other model (the
 * o-series, GPT-5 and later, and any name not recognised) receives none. Leaving the parameter out cannot fail a
 * request, because it is optional and has a default; sending it to a model that rejects it can.
 */
const OPENAI_SAMPLING_MODEL = /^(?:ft:)?(?:gpt-3\.5|gpt-4|chatgpt-4o)(?![0-9])/i;

/** Whether a request for this model may carry the profile's temperature. */
export function modelAcceptsSampling(providerType: string, model: string): boolean {
  const sampling = textProviderCapabilities(providerType)?.sampling;
  if (!sampling?.temperature) return false;
  return sampling.models === undefined || OPENAI_SAMPLING_MODEL.test(model.trim());
}

/** Whether the provider type accepts prepared response contracts. */
export function acceptsResponseContracts(providerType: string): providerType is ResponseContractProviderType {
  return textProviderCapabilities(providerType)?.responseContracts != null;
}

/** The original adapters also accept version 1 response contracts. */
export function acceptsResponseContractsV1(providerType: string): providerType is ResponseContractV1ProviderType {
  return providerType === "openrouter" || providerType === "openai_compatible" || providerType === "lmstudio";
}

/**
 * A dialect revision names the exact bytes the wire dialects write. A validated draft is bound to the hash of the
 * request that produced it, so a change to those bytes is a new revision, and a job keeps the revision it was
 * prepared with (frozen job input `context_options.dialectRevision`, written by the server only).
 */
export const TEXT_DIALECT_REVISIONS = [1, 2, 3, 4, 5, 6] as const;
export type TextDialectRevision = (typeof TEXT_DIALECT_REVISIONS)[number];

/** The bytes written before revisions were recorded. Applies when both a revision and compatible Chat settings are absent. */
export const FIRST_TEXT_DIALECT_REVISION: TextDialectRevision = 1;

/** Unversioned direct plans with explicit Chat settings must replay as originally prepared. */
export const COMPATIBLE_CHAT_DIALECT_REVISION: TextDialectRevision = 5;

/**
 * The revision frozen on a new job. Revision 2 writes the Chat Completions fields each type declares in
 * `chatCompletions`, and sends `store: false` on an LM Studio native request that is not on the legacy stateful path.
 * Revision 3 adds one cache breakpoint to an Anthropic Messages request, with the profile's cache lifetime.
 * Revision 4 adds one cache marker to an OpenRouter request for a model whose listing has a cache-write price.
 * Revision 5 freezes a compatible profile's Chat fields, including instruction role and sampling.
 * Revision 6 places native Responses instructions and reusable context before the changing turn.
 */
export const CURRENT_TEXT_DIALECT_REVISION: TextDialectRevision = 6;

export function isTextDialectRevision(value: unknown): value is TextDialectRevision {
  return (TEXT_DIALECT_REVISIONS as readonly unknown[]).includes(value);
}
