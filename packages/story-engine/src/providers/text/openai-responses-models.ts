import { checkedJson, ProviderHttpError, headers, openAiRoot, providerFetch } from "../../provider-http.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "../../providers.js";

const listingMessages = {
  invalid_model_list: "Provider returned an invalid model list.",
  model_list_forbidden: "Access to the model list is forbidden (HTTP 403).",
  model_list_not_found: "The model list endpoint was not found (HTTP 404)."
} as const;

export class ProviderModelInventoryError extends Error {
  readonly statusCode = 502;
  constructor(readonly code: keyof typeof listingMessages) {
    super(listingMessages[code]);
    this.name = "ProviderModelInventoryError";
  }
}

/** Compatible gateways also return a bare array or LM Studio style model records. */
export async function openAiModelRows(profile: TextProviderProfile, transport: ProviderTransport): Promise<Record<string, any>[]> {
  const compatible = profile.providerType === "openai_compatible";
  const url = `${openAiRoot(profile.baseUrl)}/models`;
  const response = await providerFetch(profile, "model discovery", url, { headers: headers(profile, url) }, transport);
  // Only an HTTP response from the listing endpoint can indicate a restricted list.
  // Network policy, transport and credential failures must propagate.
  const data = await checkedJson(response, profile, "model discovery", url).catch(error => {
    if (error instanceof ProviderHttpError && !error.authenticationRejected) {
      if (response.status === 403) throw new ProviderModelInventoryError("model_list_forbidden");
      if (response.status === 404) throw new ProviderModelInventoryError("model_list_not_found");
    }
    throw error;
  });
  if (data?.error != null || (data?.object !== undefined && data.object !== "list")) {
    throw new ProviderModelInventoryError("invalid_model_list");
  }
  const rows: unknown[] | undefined = compatible && Array.isArray(data) ? data
    : compatible && Array.isArray(data?.models) ? data.models
    : Array.isArray(data?.data) ? data.data : undefined;
  const valid = rows?.filter((item): item is Record<string, any> => {
    if (!item || typeof item !== "object") return false;
    const model = item as Record<string, any>;
    if (compatible && Array.isArray(model.loaded_instances)
      && model.loaded_instances.some((instance: unknown) => !instance || typeof instance !== "object")) return false;
    const id = compatible ? model.id || model.key || model.loaded_instances?.[0]?.id : model.id;
    return typeof id === "string" && Boolean(id.trim());
  });
  if (!valid || (rows?.length && !valid.length)) throw new ProviderModelInventoryError("invalid_model_list");
  return valid;
}

/**
 * OpenAI's model list (`GET /v1/models`), one page with no paging. Each model has only `id`, `object`, `created` and
 * `owned_by`: no context window, output limit or price, so the profile states the context window itself.
 */
export async function discoverOpenAiModels(profile: TextProviderProfile, transport: ProviderTransport): Promise<ModelInventoryItem[]> {
  return (await openAiModelRows(profile, transport)).map(({ id }) => ({ id, displayName: id, loaded: false, instanceId: id, contextLength: 0 }));
}
