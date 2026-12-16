import { manifestCodeSchema, providerRejectionKeyword, providerRejectionMessage, providerRejectionSignal, type ProviderRejection, openRouterErrorTypeSchema, providerFailureEvidenceSchema, type OpenRouterErrorType, type ProviderFailureEvidenceV1 } from "../../contracts/src/provider-failure.js";

const codes = new Set(["rate_limit_exceeded", "provider_overloaded", "provider_unavailable", "in_flight_budget_exhausted", "weight_exceeds_budget", "insufficient_credits", "invalid_api_key", "permission_denied"]);
const sources = new Set(["openrouter_platform", "upstream_provider", "upstream_provider_shared_pool", "openrouter_in_flight_budget", "openrouter_key_limit", "openrouter_credits"]);
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const MANIFEST_AUTH = { reason: "authentication", route: "authentication", code: "provider_authentication_failed", status: 401 } as const;
const MANIFEST_QUOTA = { reason: "quota", route: "authentication", code: "provider_account_limit", status: 402 } as const;
const MANIFEST_RATE = { reason: "rate", route: "rate_limit", code: "provider_rate_limited", status: 429 } as const;
const MANIFEST_UNAVAILABLE = { reason: "unavailable", route: "provider_unavailable", code: "provider_route_unavailable", status: 503 } as const;
const MANIFEST_INVALID = { reason: "invalid", route: "unknown", code: "provider_invalid_prompt", status: 400 } as const;

const MANIFEST_FAILURES = {
  M001: MANIFEST_AUTH, M002: MANIFEST_AUTH, M003: MANIFEST_AUTH, M004: MANIFEST_AUTH, M005: MANIFEST_AUTH,
  M100: MANIFEST_AUTH, M101: MANIFEST_UNAVAILABLE, M102: MANIFEST_AUTH,
  M200: MANIFEST_QUOTA, M201: MANIFEST_RATE, M202: MANIFEST_RATE, M203: MANIFEST_RATE, M204: MANIFEST_QUOTA,
  M300: MANIFEST_INVALID, M301: MANIFEST_INVALID,
  M302: { reason: "model", route: "model_unavailable", code: "provider_model_unavailable", status: 404 },
  M303: MANIFEST_UNAVAILABLE, M500: MANIFEST_UNAVAILABLE,
  manifest_auth: MANIFEST_AUTH, PLAN_LIMIT_REQUESTS: MANIFEST_QUOTA, fallback_exhausted: MANIFEST_UNAVAILABLE
} as const;

/** Manifest can deliver a gateway rejection as an SDK error or as assistant text. */
export function manifestRejection(headers: Headers, payload: unknown) {
  const error = record(record(payload).error);
  const message = typeof payload === "string" ? payload : error.message;
  const marker = typeof message === "string" ? /^\[🦚 Manifest (M\d{3})\]/u.exec(message.trimStart())?.[1] : undefined;
  const exhausted = headers.get("x-manifest-fallback-exhausted") === "true";
  const manifestCode = exhausted ? "fallback_exhausted" : manifestCodeSchema.safeParse(marker ?? error.code).data;
  return manifestCode ? { ...MANIFEST_FAILURES[manifestCode], manifestCode } : null;
}

const ACCOUNT_LIMITS = new Set([
  "insufficient_quota", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded"
]);

const POLICY_DECISIONS = new Set(["bio_policy", "misalignment_policy_violation", "content_filter", "content_policy_violation", "refusal"]);

/** A structured rejection takes precedence over an ambiguous status or message. */
export function permanentProviderRejection(body: unknown) {
  const error = record(record(body).error ?? body);
  for (const signal of [error.code, error.type]) {
    if (typeof signal !== "string") continue;
    if (ACCOUNT_LIMITS.has(signal)) return {
      code: "provider_account_limit", routeFailureReason: "authentication", status: 402,
      message: "Check provider credit and spending limits before retrying."
    } as const;
    if (signal === "invalid_prompt") return {
      code: "provider_invalid_prompt", routeFailureReason: "unknown", status: 400,
      message: "The provider rejected the prompt. Review the input before retrying."
    } as const;
  }
  // OpenRouter identifies moderation and refusals in metadata even when the numeric code is ambiguous.
  const signals = [error.code, error.type, record(error.metadata).error_type];
  if (signals.some(signal => typeof signal === "string" && POLICY_DECISIONS.has(signal))) return {
    code: "provider_refusal", routeFailureReason: "refusal", status: 403,
    message: "The provider refused this request."
  } as const;
  return null;
}

/** Use untrusted prose only as a classifier. All retained text comes from the local vocabulary. */
function rejectionFor(raw: unknown, status: number | null, permanent: ReturnType<typeof permanentProviderRejection>): ProviderRejection | null {
  const error = record(raw);
  const code = providerRejectionSignal.safeParse(error.code).data;
  const type = providerRejectionSignal.safeParse(error.type).data;
  const signal = code ?? type ?? providerRejectionSignal.safeParse(record(error.metadata).error_type).data;
  const message = typeof raw === "string" ? raw : typeof error.message === "string" ? error.message : "";
  const text = message.slice(0, 1024);
  let reason: ProviderRejection["reason"] | undefined;
  let keyword: ProviderRejection["keyword"];
  if (permanent?.code === "provider_account_limit" || status === 402) reason = "quota";
  else if (permanent?.code === "provider_refusal") reason = "policy";
  else if (permanent?.code === "provider_invalid_prompt") reason = "prompt";
  else if (signal === "invalid_api_key" || signal === "authentication_error" || signal === "permission_denied"
    || signal === "permission_error" || status === 401 || status === 403) reason = "authentication";
  else if (signal === "rate_limit_error" || signal === "rate_limit_exceeded" || signal === "slow_down" || status === 429) reason = "rate";
  else if (signal === "model_not_found" || status === 404) reason = "model";
  else if (signal === "context_length_exceeded") reason = "context";
  else if (signal === "overloaded_error" || signal === "server_error" || signal === "server_is_overloaded"
    || signal === "service_unavailable_error" || (status ?? 0) >= 500) reason = "unavailable";
  else {
    const match = /(?:unimplemented keys?|unsupported (?:schema )?keyword)\s*:?\s*\[?\s*["'\x60]?([\w$]+)/i.exec(text);
    keyword = providerRejectionKeyword.safeParse(match?.[1]).data;
    if (keyword || signal === "invalid_json_schema" || signal === "invalid_schema" || signal === "response_format_invalid"
      || /invalid schema for response_format|output_config\.format\.schema|unsupported (?:json )?schema/i.test(text)) reason = "schema";
    else if (signal === "unsupported_response_format" || /response_format(?:\.type)?['"]? (?:must be|is (?:not supported|unsupported))|unsupported response_format/i.test(text)) reason = "format";
    else if (signal === "unsupported_parameter" || signal === "unsupported_value" || signal === "invalid_value" || signal === "missing_required_parameter") reason = "parameter";
    else if (signal || status === 400 || status === 422) reason = "invalid";
  }
  return reason ? { reason, ...(type ? { type } : {}), ...(code ? { code } : {}), ...(keyword ? { keyword } : {}) } : null;
}

/** Keep provider-specific classification local to the adapter and persist only bounded evidence. */
export function parseProviderRejection(response: Response, text: string) {
  let data: Record<string, any> = {};
  let bodyStatus: "absent" | "parsed" | "malformed" = text ? "parsed" : "absent";
  if (text) {
    try { data = JSON.parse(text) ?? {}; } catch { bodyStatus = "malformed"; }
  }
  return { data, providerFailure: responseFailureEvidence(response, bodyStatus === "malformed" ? text : data, bodyStatus) };
}

export function responseFailureEvidence(
  response: Response, body: unknown, bodyStatus: "parsed" | "absent" | "malformed",
  source: "http_error" | "sse_error" = "http_error", emittedOutput = false
): ProviderFailureEvidenceV1 {
  return captureProviderFailure({
    source, httpStatus: response.status, headers: response.headers, body, bodyStatus, observedAt: new Date(),
    knownProviderNames: [], successfulResponseStarted: response.ok, emittedOutput
  });
}

export function rejectionSummary(evidence: ProviderFailureEvidenceV1): string {
  const parts = [evidence.source === "sse_error" ? "Provider stream failed" : "Provider request failed"];
  if (evidence.httpStatus !== null) parts.push("HTTP " + evidence.httpStatus);
  if (evidence.upstreamStatus !== null) parts.push("upstream " + evidence.upstreamStatus);
  const summary = providerRejectionMessage(evidence.rejection);
  return parts.join(", ") + (summary ? ". " + summary : ".");
}

export function captureOpenRouterErrorType(frame: unknown): OpenRouterErrorType | null {
  const metadata = record(record(record(frame).error).metadata);
  return openRouterErrorTypeSchema.safeParse(metadata.error_type).data ?? null;
}

function status(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : null;
}
function counter(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}
export function captureProviderFailure(input: {
  source: ProviderFailureEvidenceV1["source"]; httpStatus: number | null; headers: Headers | null; body: unknown;
  bodyStatus: "parsed" | "absent" | "malformed" | "oversized"; observedAt: Date; knownProviderNames: readonly string[];
  successfulResponseStarted: boolean; emittedOutput: boolean; isOpenRouter?: boolean;
}): ProviderFailureEvidenceV1 {
  const rawError = record(input.body).error ?? input.body;
  const error = record(rawError);
  const malformedMetadata = (rawError !== null && typeof rawError !== "object") || Array.isArray(rawError)
    || (error.metadata !== undefined && (error.metadata === null || typeof error.metadata !== "object" || Array.isArray(error.metadata)));
  const metadata = record(error.metadata);
  const values = [error.code, error.type, metadata.error_type, metadata.reason, metadata.provider_code, metadata.provider_error_code];
  const rejection = permanentProviderRejection(input.body);
  const upstreamCode = rejection?.code === "provider_account_limit" ? "insufficient_credits" : values.find(value => typeof value === "string" && codes.has(value)) as ProviderFailureEvidenceV1["upstreamCode"] | undefined;
  const upstreamStatus = status(error.code);
  const effectiveStatus = upstreamStatus ?? status(input.httpStatus);
  const detail = input.source === "transport_error" ? null : rejectionFor(rawError, effectiveStatus, rejection);
  let reason: ProviderFailureEvidenceV1["reason"] = "unknown";
  if (rejection) reason = rejection.routeFailureReason;
  else if (effectiveStatus === 429 || ["rate_limit_exceeded", "in_flight_budget_exhausted", "weight_exceeds_budget"].includes(upstreamCode ?? "")) reason = "rate_limit";
  else if ([401, 402, 403].includes(effectiveStatus ?? 0) || ["invalid_api_key", "permission_denied", "insufficient_credits"].includes(upstreamCode ?? "")) reason = "authentication";
  else if (effectiveStatus === 404) reason = "model_unavailable";
  else if ((effectiveStatus ?? 0) >= 500 || ["provider_overloaded", "provider_unavailable"].includes(upstreamCode ?? "")) reason = "provider_unavailable";
  else if (detail?.reason === "schema") reason = "schema_invalid";
  else if (input.source === "transport_error") reason = "ambiguous_transport";
  const limit = counter(input.headers?.get("x-ratelimit-limit") ?? null);
  const remaining = counter(input.headers?.get("x-ratelimit-remaining") ?? null);
  let limitSource: ProviderFailureEvidenceV1["limitSource"] = typeof metadata.limit_source === "string" && sources.has(metadata.limit_source) ? metadata.limit_source as ProviderFailureEvidenceV1["limitSource"] : "unknown";
  if (limitSource === "unknown" && upstreamCode) {
    if (input.isOpenRouter && upstreamCode === "insufficient_credits") limitSource = "openrouter_credits";
    else if (input.isOpenRouter && ["in_flight_budget_exhausted", "weight_exceeds_budget"].includes(upstreamCode)) limitSource = "openrouter_in_flight_budget";
    else if ([metadata.provider_code, metadata.provider_error_code].includes(upstreamCode)) limitSource = "upstream_provider";
  }
  if (limitSource === "unknown" && input.isOpenRouter && upstreamCode && [metadata.provider_code, metadata.provider_error_code].some(value => typeof value === "string" && value.length > 0 && value.length <= 256)) limitSource = "upstream_provider";
  if (limitSource === "unknown" && input.isOpenRouter && reason === "rate_limit" && (limit !== null || remaining !== null)) limitSource = "openrouter_platform";
  const providerName = typeof metadata.provider_name === "string" && metadata.provider_name.length <= 256 && input.knownProviderNames.includes(metadata.provider_name) ? metadata.provider_name : null;
  const retry = rejection ? null : input.headers?.get("retry-after")?.trim();
  let retryAfterMs: number | null = null;
  if (retry) {
    const delay = /^\d+(?:\.\d+)?$/.test(retry) ? Number(retry) * 1000
      : /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(retry) ? Date.parse(retry) - input.observedAt.getTime() : NaN;
    if (Number.isSafeInteger(delay) && delay >= 0 && delay <= 86400000) retryAfterMs = delay;
  }
  const recognized = rejection || detail?.code || detail?.type || detail?.keyword || upstreamCode || upstreamStatus || providerName || limitSource !== "unknown";
  const hasMetadata = Object.keys(error).length > 0;
  const evidence: ProviderFailureEvidenceV1 = {
    version: 1, source: input.source, observedAt: input.observedAt.toISOString(), httpStatus: status(input.httpStatus), upstreamStatus,
    ...(detail ? { rejection: detail } : {}),
    reason, limitSource, upstreamCode: upstreamCode ?? null, providerName, retryAfterMs,
    retryAt: retryAfterMs === null ? null : new Date(input.observedAt.getTime() + retryAfterMs).toISOString(),
    // OpenRouter documents the reset header but not its units; never infer units from digit count.
    rateLimit: limit !== null || remaining !== null ? { limit, remaining, resetAt: null } : null,
    successfulResponseStarted: input.successfulResponseStarted, emittedOutput: input.emittedOutput,
    metadataStatus: input.bodyStatus === "parsed" ? malformedMetadata ? "malformed" : recognized ? "recognized" : hasMetadata ? "unrecognized" : "absent" : input.bodyStatus
  };
  const parsed = providerFailureEvidenceSchema.safeParse(evidence);
  if (parsed.success) return parsed.data;
  // Reconstruct and validate the minimal record; never spread rejected evidence.
  return providerFailureEvidenceSchema.parse({
    version: 1, source: input.source, observedAt: input.observedAt.toISOString(), httpStatus: status(input.httpStatus),
    upstreamStatus, reason, limitSource: "unknown", upstreamCode: null, providerName: null,
    rateLimit: null, retryAfterMs: null, retryAt: null, metadataStatus: "oversized",
    successfulResponseStarted: input.successfulResponseStarted, emittedOutput: input.emittedOutput
  });
}
