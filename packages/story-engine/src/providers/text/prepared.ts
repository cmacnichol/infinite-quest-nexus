import { createHash } from "node:crypto";
import { resolveEffectiveContextWindowTokens } from "../../context-budget.js";
import { providerFetch } from "../../provider-http.js";
import {
  effectiveRequestOutputTokens,
  estimatedInputSafetyAllowanceTokens,
  serializeCheckedProviderRequest,
  validateCompleteRejectedDraft,
  type CanonicalProviderRequest,
  type PreparedProviderRequest
} from "../../provider-request.js";
import { defaultProviderTransport, type ProviderTransport } from "../../provider-transport.js";
import { estimateStoryTokens } from "../../token-estimate.js";
import type { ProviderRequest, TextProviderProfile } from "../../providers.js";
import { textWireForPrepared } from "./wires.js";

/** Dispatch of an already prepared request, and the checks every dialect applies before sending. */

/**
 * Sends an already measured payload exactly as prepared, without rebuilding it. A request whose response is read as a
 * stream states `streamed`, so the profile's request timeout limits its silence and not its length.
 */
export async function sendPreparedProviderRequest(
  profile: TextProviderProfile,
  prepared: PreparedProviderRequest,
  transport: ProviderTransport = defaultProviderTransport(),
  signal?: AbortSignal,
  sessionKey?: string,
  streamed = false
): Promise<Response> {
  const wire = textWireForPrepared(profile.providerType, prepared);
  const url = wire.endpoint(profile);
  return providerFetch(
    profile,
    prepared.operation,
    url,
    { method: "POST", headers: wire.dispatchHeaders(profile, prepared, url, sessionKey), body: prepared.body },
    transport,
    signal,
    streamed ? "idle" : "total"
  );
}

export function suppliedPreparedRequest(request: ProviderRequest): PreparedProviderRequest | null {
  const prepared = request.preparedRequest;
  if (!prepared) return null;
  if (prepared.payloadHash !== createHash("sha256").update(prepared.body).digest("hex")) {
    throw new Error("The supplied prepared provider request hash is invalid.");
  }
  const payload = JSON.parse(prepared.body) as { model?: unknown };
  if (typeof payload.model !== "string" || !payload.model) throw new Error("The supplied prepared provider request has no model.");
  return prepared;
}

export function canonicalRequest(request: ProviderRequest): CanonicalProviderRequest {
  const completeRejectedDraft = validateCompleteRejectedDraft(request.rejectedResponse);
  return {
    systemPrompt: request.systemPrompt,
    input: request.input,
    ...(request.dialectRevision === undefined ? {} : { dialectRevision: request.dialectRevision }),
    ...(request.cacheMarkerModel === undefined ? {} : { cacheMarkerModel: request.cacheMarkerModel }),
    ...(request.budgetOutput ? { budgetOutput: request.budgetOutput } : {}),
    ...(request.recoveryInput ? { recoveryInput: request.recoveryInput } : {}),
    ...(completeRejectedDraft ? { completeRejectedDraft } : {}),
    ...(request.onChunk ? { onChunk: request.onChunk } : {}),
    ...(request.promptCacheKey ? { promptCacheKey: request.promptCacheKey } : {})
  };
}

export function checkedStoryRequest(profile: TextProviderProfile, request: ProviderRequest, responseFormat?: boolean): PreparedProviderRequest {
  const effectiveContextWindowTokens = resolveEffectiveContextWindowTokens(
    profile.contextWindowTokens,
    request.effectiveContextWindowTokens
  );
  return serializeCheckedProviderRequest(profile, canonicalRequest(request), {
    inputLimit: effectiveContextWindowTokens - effectiveRequestOutputTokens(profile.maxOutputTokens, request),
    count: estimateStoryTokens,
    countMode: "estimated",
    safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
    contextWindowTokens: effectiveContextWindowTokens,
    output: request.budgetOutput ?? { kind: "story_append" },
    ...(request.responseContract ? { responseContract: request.responseContract } : responseFormat === undefined ? {} : { responseFormat })
  });
}

export async function reportResponseHeaders(request: ProviderRequest, response: Response): Promise<void> {
  const id = response.headers.get("x-generation-id");
  try {
    await request.onResponseHeaders?.({ statusCode: response.status, ...(id && /^[a-zA-Z0-9_-]{1,200}$/.test(id) ? { providerResponseId: id } : {}) });
  } catch { /* Diagnostic observers must not interrupt provider execution. */ }
}
