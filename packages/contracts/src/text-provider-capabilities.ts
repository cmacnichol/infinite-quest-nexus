/**
 * What each text provider type supports. Code that needs to know reads this declaration, so a new provider type is
 * described in one place and is not found by comparing provider type names.
 */

/** The published API standard a request is written in. */
export type TextWireDialect = "openai_chat" | "lmstudio_native" | "anthropic_messages";

export type TextResponseContractMode = "json_object" | "json_schema";

export type TextProviderCapabilities = Readonly<{
  /** The dialect for ordinary requests, and the one for a request bound to a strict JSON Schema. */
  dialects: Readonly<{ standard: TextWireDialect; strictSchema: TextWireDialect }>;
  /** Sampling settings a profile of this type may set. */
  sampling: Readonly<{ temperature: boolean }>;
  /** Prepared response contracts. `null` means the provider type accepts none. */
  responseContracts: Readonly<{
    /** Modes the provider enforces while it decodes. Any other mode is a request in the prompt only. */
    enforcedModes: readonly TextResponseContractMode[];
    /**
     * How support for a schema on one model is known before a verification record exists: the model list
     * advertises parameters, or only a probe of the loaded model can tell.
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
}>;

const chatCompletions = { standard: "openai_chat", strictSchema: "openai_chat" } as const;

const TEXT_PROVIDER_CAPABILITIES = {
  lmstudio: {
    dialects: { standard: "lmstudio_native", strictSchema: "openai_chat" },
    sampling: { temperature: true },
    responseContracts: { enforcedModes: ["json_schema"], modelEvidence: "probe", requiredAdvertisedParameters: ["response_format"], routedBySlug: false },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true }
  },
  openrouter: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    responseContracts: {
      enforcedModes: ["json_object", "json_schema"], modelEvidence: "advertised_parameters",
      requiredAdvertisedParameters: ["response_format", "structured_outputs"], routedBySlug: true
    },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true }
  },
  openai_compatible: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    responseContracts: {
      enforcedModes: ["json_object", "json_schema"], modelEvidence: "advertised_parameters",
      requiredAdvertisedParameters: ["response_format"], routedBySlug: false
    },
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true }
  },
  manifest: {
    dialects: chatCompletions,
    sampling: { temperature: true },
    responseContracts: null,
    promptCache: "automatic",
    usage: { inputIncludesCachedTokens: true }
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
    usage: { inputIncludesCachedTokens: false }
  }
} as const satisfies Record<string, TextProviderCapabilities>;

export type TextProviderType = keyof typeof TEXT_PROVIDER_CAPABILITIES;

/** Provider types that accept prepared response contracts. */
export type ResponseContractProviderType = {
  [Type in TextProviderType]: (typeof TEXT_PROVIDER_CAPABILITIES)[Type]["responseContracts"] extends null ? never : Type
}[TextProviderType];

/** Provider types that accept a version 1 response contract. Later provider types accept only version 2. */
export type ResponseContractV1ProviderType = Exclude<ResponseContractProviderType, "anthropic">;

export const TEXT_PROVIDER_TYPES = Object.freeze(Object.keys(TEXT_PROVIDER_CAPABILITIES)) as readonly TextProviderType[];

/** The declaration for a provider type, or `null` when the type does not generate text (an image provider). */
export function textProviderCapabilities(providerType: string): TextProviderCapabilities | null {
  return Object.hasOwn(TEXT_PROVIDER_CAPABILITIES, providerType) ? TEXT_PROVIDER_CAPABILITIES[providerType as TextProviderType] : null;
}

/** Whether the provider type accepts prepared response contracts. */
export function acceptsResponseContracts(providerType: string): providerType is ResponseContractProviderType {
  return textProviderCapabilities(providerType)?.responseContracts != null;
}

/**
 * A dialect revision names the exact bytes the wire dialects write. A validated draft is bound to the hash of the
 * request that produced it, so a change to those bytes is a new revision, and a job keeps the revision it was
 * prepared with (frozen job input `context_options.dialectRevision`, written by the server only).
 */
export const TEXT_DIALECT_REVISIONS = [1] as const;
export type TextDialectRevision = (typeof TEXT_DIALECT_REVISIONS)[number];

/** The bytes written before revisions were recorded. A job or caller that states no revision gets this one. */
export const FIRST_TEXT_DIALECT_REVISION: TextDialectRevision = 1;

/** The revision frozen on a new job. */
export const CURRENT_TEXT_DIALECT_REVISION: TextDialectRevision = 1;

export function isTextDialectRevision(value: unknown): value is TextDialectRevision {
  return (TEXT_DIALECT_REVISIONS as readonly unknown[]).includes(value);
}
