import { z } from "zod";

/** Operator-only types from OpenRouter Chat Completions SSE error metadata. */
export const openRouterErrorTypeSchema = z.enum([
  "context_length_exceeded", "max_tokens_exceeded", "token_limit_exceeded", "string_too_long",
  "authentication", "permission_denied", "payment_required",
  "rate_limit_exceeded", "provider_overloaded", "provider_unavailable",
  "invalid_request", "invalid_prompt", "not_found", "precondition_failed", "payload_too_large", "unprocessable",
  "content_policy_violation", "refusal",
  "server", "timeout", "unmapped"
]);
export type OpenRouterErrorType = z.infer<typeof openRouterErrorTypeSchema>;

/** Never retain a provider's free-form error message. Even a valid error can quote the prompt. */
export const providerRejectionSignal = z.enum([
  "invalid_request_error", "invalid_json_schema", "invalid_schema", "response_format_invalid", "unsupported_response_format", "invalid_request", "unsupported_parameter", "unsupported_value",
  "invalid_value", "missing_required_parameter", "invalid_prompt", "context_length_exceeded", "model_not_found", "invalid_api_key",
  "authentication_error", "permission_denied", "permission_error", "not_found_error", "insufficient_quota",
  "organization_spend_limit_exceeded", "project_spend_limit_exceeded", "api_key_spend_limit_exceeded",
  "organization_usage_limit_exceeded", "bio_policy", "misalignment_policy_violation",
  "credit_balance_exhausted", "rate_limit_error", "rate_limit_exceeded", "slow_down", "overloaded_error",
  "api_error", "timeout_error", "server_error", "server_is_overloaded", "service_unavailable_error",
  "content_filter", "content_policy_violation", "refusal"
]);
export const providerRejectionKeyword = z.enum([
  "uniqueItems", "pattern", "oneOf", "anyOf", "allOf", "additionalProperties", "patternProperties",
  "minItems", "maxItems", "minLength", "maxLength", "minimum", "maximum", "format", "$ref"
]);
const explanations = {
  schema: "The provider rejected the output schema.",
  format: "The provider does not support the requested response format.",
  context: "The request exceeds the model's context window.",
  model: "The requested model is unavailable.",
  authentication: "Check the provider credentials and permissions.",
  quota: "Check provider credit and spending limits.",
  rate: "The provider rate limit was reached.",
  unavailable: "The provider is temporarily unavailable.",
  policy: "The provider refused this request.",
  prompt: "The provider rejected the prompt.",
  parameter: "The provider rejected a request parameter.",
  invalid: "The provider rejected the request."
} as const;

export const manifestCodeSchema = z.enum([
  "M001", "M002", "M003", "M004", "M005", "M100", "M101", "M102", "M200", "M201", "M202", "M203", "M204",
  "M300", "M301", "M302", "M303", "M500", "manifest_auth", "PLAN_LIMIT_REQUESTS", "fallback_exhausted"
]);

export const providerRejectionSchema = z.strictObject({
  manifestCode: manifestCodeSchema.optional(),
  reason: z.enum(Object.keys(explanations) as (keyof typeof explanations)[]),
  keyword: providerRejectionKeyword.optional(),
  type: providerRejectionSignal.optional(),
  code: providerRejectionSignal.optional()
});
export type ProviderRejection = z.infer<typeof providerRejectionSchema>;

/** A closed vocabulary for the editor, smoke commands and correlated diagnostics. */
export function providerRejectionMessage(value: unknown): string | null {
  const detail = providerRejectionSchema.safeParse(value).data;
  if (!detail) return null;
  const label = [...new Set([detail.manifestCode, detail.type, detail.code])].filter(Boolean).join(", ");
  const reason = detail.keyword ? "Unsupported schema keyword: " + detail.keyword + "." : explanations[detail.reason];
  return (reason + (label ? " (" + label + ")" : "")).slice(0, 180);
}

const statusSchema = z.number().int().min(100).max(599).nullable();
const counterSchema = z.number().int().nonnegative().safe().nullable();
const publicFields = {
  version: z.literal(1),
  source: z.enum(["http_error", "sse_error", "transport_error"]),
  httpStatus: statusSchema,
  upstreamStatus: statusSchema,
  reason: z.enum(["rate_limit", "provider_unavailable", "model_unavailable", "authentication", "schema_invalid", "refusal", "cancelled", "deadline", "ambiguous_transport", "invalid_identity", "unknown"]),
  limitSource: z.enum(["openrouter_platform", "upstream_provider", "upstream_provider_shared_pool", "openrouter_in_flight_budget", "openrouter_key_limit", "openrouter_credits", "unknown"]),
  retryAfterMs: z.number().int().nonnegative().safe().max(86400000).nullable(),
  retryAt: z.iso.datetime().nullable()
};

/** Closed public vocabulary; provider identity and account counters stay private. */
export const providerFailureProjectionSchema = z.strictObject({ ...publicFields, manifestCode: manifestCodeSchema.optional() })
  .refine((value) => (value.retryAfterMs === null) === (value.retryAt === null), {
    message: "Retry delay and timestamp must both be present or both be null."
  })
  .refine((value) => utf8ByteLength(JSON.stringify(value)) <= 4096, {
    message: "Provider failure projection exceeds its byte limit."
  });
export type ProviderFailureProjectionV1 = z.infer<typeof providerFailureProjectionSchema>;

/** Bounded operator evidence, never a raw provider response. */
export const providerFailureEvidenceSchema = z.strictObject({
  ...publicFields,
  observedAt: z.iso.datetime(),
  rejection: providerRejectionSchema.optional(),
  upstreamCode: z.enum(["rate_limit_exceeded", "provider_overloaded", "provider_unavailable", "in_flight_budget_exhausted", "weight_exceeds_budget", "insufficient_credits", "invalid_api_key", "permission_denied"]).nullable(),
  // Identity must be corroborated by the invocation before constructing this record.
  providerName: z.string().trim().min(1).max(256).nullable(),
  rateLimit: z.strictObject({ limit: counterSchema, remaining: counterSchema, resetAt: z.iso.datetime().nullable() }).nullable(),
  successfulResponseStarted: z.boolean(),
  emittedOutput: z.boolean(),
  metadataStatus: z.enum(["recognized", "absent", "unrecognized", "malformed", "oversized"])
}).refine((value) => {
  if (value.retryAfterMs === null) return value.retryAt === null;
  if (value.retryAt === null) return false;
  const retryTime = Date.parse(value.observedAt) + value.retryAfterMs;
  return Number.isFinite(retryTime) && value.retryAt === new Date(retryTime).toISOString();
}, {
  message: "Retry timestamp must be derived from observed time and retry delay."
}).refine((value) => utf8ByteLength(JSON.stringify(value)) <= 4096, {
  message: "Provider failure evidence exceeds its byte limit."
});
export type ProviderFailureEvidenceV1 = z.infer<typeof providerFailureEvidenceSchema>;

/** The provider answered with an HTTP error status instead of a story, so sending the request again repeats no work. */
export function isClearRefusal(evidence: ProviderFailureEvidenceV1 | null | undefined): boolean {
  return evidence?.source === "http_error" && evidence.httpStatus !== null && evidence.httpStatus >= 400
    && !evidence.successfulResponseStarted && !evidence.emittedOutput;
}

// Keep contracts usable by the pure ES client-core compiler without Web/Node APIs.
function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const codePoint = character.codePointAt(0)!;
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function sharedFailureFields(source: Record<string, unknown>) {
  return {
    version: source.version, source: source.source, httpStatus: source.httpStatus, upstreamStatus: source.upstreamStatus,
    reason: source.reason, limitSource: source.limitSource, retryAfterMs: source.retryAfterMs, retryAt: source.retryAt
  };
}

/** Select named fields before validation, so unknown/private keys cannot propagate. */
export function projectProviderFailure(value: unknown): ProviderFailureProjectionV1 | null {
  const source = asRecord(value);
  const manifestCode = providerRejectionSchema.safeParse(source.rejection).data?.manifestCode;
  const parsed = providerFailureProjectionSchema.safeParse({
    ...sharedFailureFields(source), ...(manifestCode ? { manifestCode } : {})
  });
  return parsed.success ? parsed.data : null;
}

/** Selects only recognized evidence fields, including the nested counter object. */
export function projectProviderFailureEvidence(value: unknown): ProviderFailureEvidenceV1 | null {
  const source = asRecord(value);
  const publicValue = providerFailureProjectionSchema.safeParse(sharedFailureFields(source)).data;
  if (!publicValue) return null;
  const rateLimit = asRecord(source.rateLimit);
  const rejection = providerRejectionSchema.safeParse(source.rejection).data;
  const parsed = providerFailureEvidenceSchema.safeParse({
    ...(rejection ? { rejection } : {}),
    ...publicValue, observedAt: source.observedAt, upstreamCode: source.upstreamCode, providerName: source.providerName,
    rateLimit: source.rateLimit === null ? null : { limit: rateLimit.limit, remaining: rateLimit.remaining, resetAt: rateLimit.resetAt },
    successfulResponseStarted: source.successfulResponseStarted, emittedOutput: source.emittedOutput, metadataStatus: source.metadataStatus
  });
  return parsed.success ? parsed.data : null;
}
