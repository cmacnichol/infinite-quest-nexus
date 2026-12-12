import { logger } from "../../logger/src/index.js";
import type { ProviderType } from "../../contracts/src/generation.js";
import type { ProviderFailureEvidenceV1 } from "../../contracts/src/provider-failure.js";
import { ProviderDestinationNotAllowedError } from "../../security/src/provider-network-policy.js";
import {
  MAX_PROVIDER_JSON_RESPONSE_BYTES,
  ProviderResponseTooLargeError,
  readBoundedResponseText
} from "./provider-response.js";
import type { ProviderTransport } from "./provider-transport.js";
import type { TextProviderProfile } from "./providers.js";

/** HTTP helpers shared by every provider role: deadlines, failures, base URLs and bounded JSON. */

export type ProviderTransportDetails = {
  providerType: ProviderType;
  operation: string;
  endpoint: string;
  model: string;
  timeoutMs: number;
  durationMs: number;
  timedOut: boolean;
  transportCode: string;
  causeCategory: "timeout" | "network" | "transport";
  causeMessage: string;
};

export class ProviderTransportError extends Error {
  readonly code: "provider_request_timeout" | "provider_transport_error";
  readonly statusCode: 502 | 504;
  readonly expose = true;
  readonly transport: ProviderTransportDetails;

  constructor(message: string, details: ProviderTransportDetails) {
    super(message);
    this.name = details.timedOut ? "ProviderTimeoutError" : "ProviderTransportError";
    this.code = details.timedOut ? "provider_request_timeout" : "provider_transport_error";
    this.statusCode = details.timedOut ? 504 : 502;
    this.transport = details;
  }
}

/** A provider HTTP failure with only the status and bounded retry hint retained. */
export class ProviderHttpError extends Error {
  readonly providerFailure?: ProviderFailureEvidenceV1;
  readonly statusCode: number;
  readonly retryAfterMs: number | null;

  constructor(statusCode: number, retryAfterMs: number | null, message: string, providerFailure?: ProviderFailureEvidenceV1) {
    super(message);
    this.name = "ProviderHttpError";
    this.statusCode = statusCode;
    if (providerFailure) this.providerFailure = providerFailure;
    this.retryAfterMs = retryAfterMs;
  }
}

export const DEFAULT_REQUEST_TIMEOUT_MS = 300_000;
export const responseStartTimes = new WeakMap<Response, number>();

export function retryAfterMilliseconds(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  const milliseconds = Math.round(seconds * 1_000);
  if (Number.isSafeInteger(milliseconds) && milliseconds >= 0) return milliseconds;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return null;
  const delay = Math.max(0, time - Date.now());
  return Number.isSafeInteger(delay) ? delay : null;
}

export function providerHttpError(response: Response, message: string): ProviderHttpError {
  return new ProviderHttpError(response.status, retryAfterMilliseconds(response.headers.get("retry-after")), message);
}

export function requestTimeoutMs(profile: TextProviderProfile): number {
  const value = Number(profile.requestTimeoutMs);
  return Number.isInteger(value) && value >= 1_000 ? value : DEFAULT_REQUEST_TIMEOUT_MS;
}

export function safeEndpoint(value: string): string {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "invalid-provider-url";
  }
}

export function errorChain(error: unknown): Array<Record<string, unknown>> {
  const chain: Array<Record<string, unknown>> = [];
  let current = error;
  for (let index = 0; index < 6 && typeof current === "object" && current !== null; index += 1) {
    chain.push(current as Record<string, unknown>);
    current = (current as { cause?: unknown }).cause;
  }
  return chain;
}

export const recognizedTransportCodes = new Set([
  "ABORT_ERR",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_SOCKET"
]);

export function controlledTransportCode(codes: string[], timedOut: boolean): string {
  const recognized = codes
    .map((code) => code.toUpperCase())
    .find((code) => recognizedTransportCodes.has(code));
  return recognized || (timedOut ? "REQUEST_TIMEOUT" : "TRANSPORT_FAILURE");
}

export function safeTransportDiagnostic(details: ProviderTransportDetails) {
  return {
    diagnosticCode: details.timedOut ? "provider_request_timeout" : "provider_transport_error",
    providerCategory: details.causeCategory,
    durationMs: details.durationMs
  } as const;
}

export function transportFailure(
  profile: TextProviderProfile,
  operation: string,
  url: string,
  cause: unknown,
  startedAt: number
): Error {
  if (cause instanceof ProviderTransportError
    || cause instanceof ProviderDestinationNotAllowedError
    || cause instanceof ProviderResponseTooLargeError) return cause;
  const chain = errorChain(cause);
  const messages = chain.map((item) => String(item.message || ""));
  const names = chain.map((item) => String(item.name || ""));
  const codes = chain.map((item) => String(item.code || "")).filter(Boolean);
  const timedOut = codes.some((code) => /TIMEOUT/i.test(code))
    || names.some((name) => /^(?:TimeoutError|AbortError)$/i.test(name))
    || messages.some((message) => /timed?\s*out|headers timeout|body timeout/i.test(message));
  const timeoutMs = requestTimeoutMs(profile);
  const providerName = profile.providerType === "lmstudio" ? "LM Studio"
    : profile.providerType === "openrouter" ? "OpenRouter"
      : profile.providerType === "openai_compatible" ? "OpenAI-compatible provider"
        : profile.providerType === "sogni" ? "Sogni" : "Manifest provider";
  const transportCode = controlledTransportCode(codes, timedOut);
  const causeCategory = timedOut
    ? "timeout"
    : transportCode === "TRANSPORT_FAILURE" ? "transport" : "network";
  const causeMessage = timedOut
    ? "The provider request timed out."
    : causeCategory === "network"
      ? "The provider connection failed."
      : "The provider transport failed.";
  const durationMs = Math.max(0, Date.now() - startedAt);
  const details: ProviderTransportDetails = {
    providerType: profile.providerType,
    operation,
    endpoint: safeEndpoint(url),
    model: profile.model,
    timeoutMs,
    durationMs,
    timedOut,
    transportCode,
    causeCategory,
    causeMessage
  };
  const message = timedOut
    ? `${providerName} ${operation} timed out after ${Math.round(timeoutMs / 60_000 * 10) / 10} minutes before a complete response was received. Nexus closed the provider request; increase Request timeout in the provider's Advanced settings or reduce the request workload.`
    : `${providerName} ${operation} could not complete because the provider connection failed (${transportCode}). Check the endpoint and Docker host logs for transport diagnostics.`;
  const error = new ProviderTransportError(message, details);
  logger.error({ event: "provider_transport_error", ...safeTransportDiagnostic(details) });
  return error;
}

export function providerTransportErrorDetails(error: unknown): ProviderTransportDetails | null {
  const transportError = errorChain(error).find((item) => item instanceof ProviderTransportError);
  return transportError instanceof ProviderTransportError ? transportError.transport : null;
}

export function logProviderTransportError(error: unknown, context: Record<string, unknown>): void {
  const transport = providerTransportErrorDetails(error);
  if (!transport) return;
  logger.error({
    event: "provider_transport_error_correlated",
    ...context,
    ...safeTransportDiagnostic(transport)
  });
}

export async function providerFetch(
  profile: TextProviderProfile,
  operation: string,
  url: string,
  init: RequestInit,
  transport: ProviderTransport,
  signal?: AbortSignal
): Promise<Response> {
  const timeoutMs = requestTimeoutMs(profile);
  const startedAt = Date.now();
  try {
    const response = await transport.fetch(profile, operation, url, {
      ...init,
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs)
    });
    responseStartTimes.set(response, startedAt);
    return response;
  } catch (error) {
    throw transportFailure(profile, operation, url, error, startedAt);
  }
}

export function rootUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

export function lmStudioRoot(baseUrl: string): string {
  return rootUrl(baseUrl).replace(/\/(?:api\/v1|v1)$/i, "");
}

export function openAiRoot(baseUrl: string): string {
  const root = rootUrl(baseUrl);
  return /\/v1$/i.test(root) ? root : `${root}/v1`;
}

export function headers(profile: TextProviderProfile, endpoint?: string): Record<string, string> {
  let forwardAuthorization = Boolean(profile.apiKey);
  if (endpoint) {
    try {
      forwardAuthorization = forwardAuthorization
        && new URL(endpoint).origin === new URL(profile.baseUrl).origin;
    } catch {
      forwardAuthorization = false;
    }
  }
  return {
    "content-type": "application/json",
    ...(forwardAuthorization ? { authorization: `Bearer ${profile.apiKey}` } : {}),
    ...(profile.providerType === "openrouter" ? {
      "HTTP-Referer": String(profile.configuration?.httpReferer || "https://github.com/cmacnichol/infinite-quest-nexus"),
      "X-Title": "Infinite Quest Nexus"
    } : {})
  };
}

export async function checkedJson(
  response: Response,
  profile?: TextProviderProfile,
  operation = "request",
  url = response.url,
  limitBytes = MAX_PROVIDER_JSON_RESPONSE_BYTES,
  requireJson = false
): Promise<Record<string, any>> {
  let text = "";
  try {
    text = await readBoundedResponseText(response, limitBytes);
  } catch (error) {
    if (!profile
      || error instanceof ProviderDestinationNotAllowedError
      || error instanceof ProviderResponseTooLargeError) throw error;
    throw transportFailure(profile, operation, url, error, responseStartTimes.get(response) ?? Date.now());
  }
  let data: Record<string, any> = {};
  let malformed = false;
  try { data = text ? JSON.parse(text) as Record<string, any> : {}; } catch { malformed = true; }
  if (!response.ok) {
    const message = String(data.error?.message || data.error || text || response.statusText).slice(0, 2000);
    throw providerHttpError(response, `Provider request failed (${response.status}): ${message}`);
  }
  if (requireJson && malformed) throw new Error("Provider returned malformed JSON for the prepared response contract.");
  return data;
}
