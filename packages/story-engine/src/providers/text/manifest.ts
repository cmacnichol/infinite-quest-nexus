import { manifestIdentifier, manifestRoutingSchema, type ManifestRouting } from "../../../../contracts/src/manifest-routing.js";
import { manifestCodeSchema } from "../../../../contracts/src/provider-failure.js";
import type { TextStreamEvent } from "./wire.js";
import { readSseFrames } from "./sse-framer.js";
import { manifestError, responseIdleLimit } from "../../provider-http.js";
import { observedProviderUsage, reportedProviderCost } from "../../provider-usage.js";
import { readBoundedResponseText } from "../../provider-response.js";

export function manifestHeaders(headers: Headers, apiKey?: string): ManifestRouting | undefined {
  const route: ManifestRouting = {};
  for (const [field, header] of [["model", "model"], ["provider", "provider"], ["tier", "tier"], ["fallbackFrom", "fallback-from"]] as const) {
    const value = manifestIdentifier.safeParse(headers.get("x-manifest-" + header)).data;
    if (value && (!apiKey || !value.includes(apiKey)) && (field !== "tier" || /^[a-z][a-z0-9_-]{0,63}$/i.test(value))) route[field] = value;
  }
  const index = headers.get("x-manifest-fallback-index");
  if (index && /^\d{1,4}$/.test(index)) route.fallbackIndex = Number(index);
  const exhausted = headers.get("x-manifest-fallback-exhausted");
  if (exhausted === "true" || exhausted === "false") route.fallbackExhausted = exhausted === "true";
  return manifestRoutingSchema.safeParse(route).data;
}

const MANIFEST_MARKERS = manifestCodeSchema.options.filter(code => code.startsWith("M")).map(code => "[🦚 Manifest " + code + "]");

/** Hold only an ambiguous prefix. The error text must never reach partial narration or the chunk callback. */
export function manifestStreamPrefix(response: Response) {
  const pending: string[] = [];
  let prefix = "";
  let failure: ReturnType<typeof manifestError> = null;
  return {
    get failure() { return failure; },
    read(event: TextStreamEvent): TextStreamEvent {
      if (event.delta) {
        pending.push(event.delta);
        prefix += prefix ? event.delta : event.delta.trimStart();
      }
      if (!event.terminal && MANIFEST_MARKERS.some(marker => marker.startsWith(prefix) && marker !== prefix)) {
        return { ...event, delta: "" };
      }
      failure = manifestError(response, prefix, "sse_error", false);
      return { ...event, delta: "", deferredDeltas: failure ? [] : pending };
    }
  };
}

/** Only a finite local explanation can leave this boundary, even for a malformed gateway reply. */
export class ManifestBlockError extends Error {
  readonly retryable = false;
  readonly code: "provider_account_limit" | "provider_refusal";
  readonly routeFailureReason: "authentication" | "refusal";

  constructor(readonly returnedProviderRoute: string, reason: string) {
    const limit = /spend(?:ing)?|budget|quota|credit|cost limit/i.test(reason.slice(0, 1024));
    super(limit ? "Manifest blocked the request because a spending limit was reached." : "Manifest blocked the request before sending it to a model.");
    this.code = limit ? "provider_account_limit" : "provider_refusal";
    this.routeFailureReason = limit ? "authentication" : "refusal";
  }
}

export async function rejectManifestBlock(response: Response, identityFailure?: Error): Promise<void> {
  const provider = response.headers.get("x-manifest-provider");
  const blocked = provider?.toLowerCase() === "manifest";
  if (!blocked && !identityFailure) return;
  const idle = responseIdleLimit(response);
  let reason = "";
  let gatewayError: unknown;
  let observedUsage: ReturnType<typeof observedProviderUsage> = null;
  let observedReportedCost: ReturnType<typeof reportedProviderCost> = null;
  try {
    const collect = (text: string) => {
      const data = JSON.parse(text);
      observedUsage = observedProviderUsage(data?.usage) ?? observedUsage;
      observedReportedCost = reportedProviderCost(data?.usage) ?? observedReportedCost;
      if (data?.error) gatewayError = data;
      const choice = data?.choices?.[0];
      const content = choice?.delta?.content ?? choice?.message?.content ?? data?.error?.message;
      if (typeof content === "string") reason += content;
    };
    if (response.headers.get("content-type")?.includes("event-stream")) {
      for await (const frame of readSseFrames(response, 16_384, idle)) {
        if (frame.data === "[DONE]") break;
        collect(frame.data);
      }
    } else collect(await readBoundedResponseText(response, 16_384, idle?.touch));
  } catch {
    // Never deliver an answer from a blocked or unverified route, even if its error is malformed.
  } finally {
    idle?.stop();
    void response.body?.cancel().catch(() => undefined);
  }
  const source = response.headers.get("content-type")?.includes("event-stream") ? "sse_error" : "http_error";
  throw Object.assign(manifestError(response, gatewayError ?? reason, source, false)
    ?? (blocked ? new ManifestBlockError(provider, reason) : identityFailure!),
    { observedUsage, observedReportedCost });
}
