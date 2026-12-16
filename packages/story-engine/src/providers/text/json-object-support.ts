import { stableJsonHash } from "../../../../contracts/src/provider-output-schema.js";
import { resolveDialectRevision } from "../../provider-request.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ProviderRequest, TextProviderProfile } from "../../providers.js";

// Transport lifetime bounds the cache. Keep only digests, never credentials, prompts or responses.
const rejected = new WeakMap<ProviderTransport, Set<string>>();
const MAX_REJECTIONS = 256;

export function jsonObjectPreference(profile: TextProviderProfile, request: ProviderRequest, transport: ProviderTransport) {
  if (request.responseContract || request.preparedRequest || request.responseFormatFallback === "forbid") return null;
  const key = stableJsonHash({
    providerType: profile.providerType, baseUrl: profile.baseUrl, model: profile.model,
    credential: profile.apiKey ?? null, configuration: profile.configuration ?? {},
    dialect: resolveDialectRevision(profile, request), streaming: !!request.onChunk
  });
  return {
    omit: rejected.get(transport)?.has(key) ?? false,
    remember() {
      const keys = rejected.get(transport) ?? new Set<string>();
      if (keys.size >= MAX_REJECTIONS) keys.delete(keys.values().next().value!);
      keys.add(key);
      rejected.set(transport, keys);
    }
  };
}

/** A bad prompt, quota or schema error cannot establish that JSON-object mode is unsupported. */
export function rejectsJsonObject(status: number, body: unknown): boolean {
  if (status !== 400 && status !== 422) return false;
  const error = body && typeof body === "object" && "error" in body ? body.error : body;
  const fields = error && typeof error === "object" ? error as Record<string, unknown> : {};
  if (fields.type != null && fields.type !== "invalid_request_error" && fields.type !== "invalid_request") return false;
  if (fields.param != null && fields.param !== "response_format" && fields.param !== "response_format.type") return false;
  if (fields.code === "unsupported_response_format" || fields.code === "response_format_unsupported") return true;
  if (fields.code != null && fields.code !== "unsupported_value" && fields.code !== "unsupported_parameter") return false;
  const message = typeof error === "string" ? error : fields.message;
  if (typeof message !== "string" || message.length > 512) return false;
  const reason = message.trim().replace(/['"]/g, "").replace(/\.$/, "");
  return /^response_format\.type must be json_schema or text$/i.test(reason)
    || /^(?:response_format(?:\.type)?(?: (?:of type )?json_object)?|json_object|json mode) (?:is )?(?:unsupported|not supported)(?: (?:by|for|with|on) this (?:model|server|endpoint))?$/i.test(reason)
    || /^unsupported (?:parameter: )?response_format(?:\.type)?(?:: json_object)?$/i.test(reason);
}
