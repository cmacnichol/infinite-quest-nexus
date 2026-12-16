import type { PreparedResponseContract, PreparedResponseContractV2 } from "../../../../contracts/src/text-response-format.js";
import type { TextDialectRevision, TextWireDialect } from "../../../../contracts/src/text-provider-capabilities.js";
import type { TextRouteCandidate } from "../../../../contracts/src/text-execution-plan.js";
import type { LegacyProviderRequestProfile, PreparedProviderRequest } from "../../provider-request.js";
import type { ProviderRequest, TextProviderProfile } from "../../providers.js";

/**
 * A text wire dialect: one HTTP API shape for story text. A provider type selects a dialect; the dialect owns the
 * request body, the endpoint and the dispatch headers.
 *
 * A validated draft is bound to the hash of the request body that produced it. A change to the bytes a dialect
 * writes therefore needs a marker frozen on the job, as `contextLayout` has.
 */
export type { TextWireDialect } from "../../../../contracts/src/text-provider-capabilities.js";

/** Everything a dialect may write into a canonical request body. The serializer resolves it; the dialect only lays it out. */
export type TextWirePayloadInput = Readonly<{
  /** The dialect revision whose bytes to write. */
  revision: TextDialectRevision;
  /** The job froze this model as one that caches only when the request carries a marker. */
  cacheMarker: boolean;
  profile: Readonly<Pick<TextProviderProfile, "providerType" | "model" | "maxOutputTokens" | "configuration">>;
  systemPrompt: string;
  input: string;
  /** Present when this request repairs an earlier response. */
  recoveryInput?: string;
  /** The complete rejected draft, already validated, or null. */
  rejectedResponse: string | null;
  /** `input` with the recovery text folded in, for a dialect that has one input field. */
  foldedInput: string;
  streaming: boolean;
  /** Undefined omits the field, so that the provider default applies. */
  temperature: number | undefined;
  responseContract: PreparedResponseContract | PreparedResponseContractV2 | null;
  /** Legacy option for requests without a contract: false sends no response format. */
  responseFormat?: boolean;
  /** Frozen generation parameters of a bound preset, without temperature and the output limits. */
  frozenParameters: Readonly<Record<string, unknown>>;
  boundPreset?: Readonly<{ candidate: TextRouteCandidate; remoteRouting: boolean }>;
  /** The campaign's opaque prompt cache key, absent without a campaign. Only a dialect with a body field for it writes it. */
  promptCacheKey?: string;
}>;

/** The pre-canonical framing, kept only for callers that still send it. */
export type TextWireLegacyPayloadInput = Readonly<{
  /** The dialect revision whose bytes to write. */
  revision: TextDialectRevision;
  /** The job froze this model as one that caches only when the request carries a marker. */
  cacheMarker: boolean;
  profile: LegacyProviderRequestProfile;
  request: ProviderRequest;
  /** Trimmed and bounded rejected response; may be empty. */
  rejectedResponse: string;
  responseFormat?: boolean;
}>;

/** A progress event can identify a model without the reader retaining its full payload. */
export type TextStreamEvent = Readonly<{
  /** A terminal event can confirm previously ambiguous deltas. Deliver each in its original order. */
  deferredDeltas?: readonly string[];
  responseMessage?: Readonly<{ itemId: string; outputIndex: number; phase: unknown }>;
  answerPart?: Readonly<{ outputIndex: number; contentIndex: number; itemId: string }>;
  refused?: boolean;
  record?: Record<string, any>; observedModel?: unknown; delta?: string; terminal?: boolean;
}>;

/**
 * Reads one event document of a dialect's stream. It returns null for an event the dialect ignores and throws on
 * data it cannot parse. `eventName` is the event's `event:` field, when the dialect names its events.
 */
export type TextStreamInterpreter = (
  data: string,
  state: Readonly<{ accumulated: string }>,
  eventName: string | null
) => TextStreamEvent | null;

export type TextWire = Readonly<{
  dialect: TextWireDialect;
  /** Reads this dialect's streamed response events. */
  interpretStream: TextStreamInterpreter;
  buildPayload(input: TextWirePayloadInput): Record<string, unknown>;
  buildLegacyPayload(input: TextWireLegacyPayloadInput): Record<string, unknown>;
  /** The URL a prepared request is posted to. */
  endpoint(profile: Readonly<Pick<TextProviderProfile, "providerType" | "baseUrl">>): string;
  /** Headers for one dispatch. `sessionKey` links the turns of a campaign and never enters the hashed body. */
  dispatchHeaders(
    profile: TextProviderProfile,
    prepared: PreparedProviderRequest,
    url: string,
    sessionKey?: string
  ): Record<string, string>;
}>;
