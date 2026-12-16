import { modelAdvisories } from "../../../../contracts/src/provider-profile-view.js";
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

function inventoryId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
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
  if (!rows) throw new ProviderModelInventoryError("invalid_model_list");
  const valid: Record<string, any>[] = [];
  for (const item of rows) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const model = item as Record<string, any>;
    const id = inventoryId(model.id);
    if (!compatible) {
      if (id) valid.push(model);
      continue;
    }
    const key = inventoryId(model.key);
    const loaded = Array.isArray(model.loaded_instances) ? model.loaded_instances : [];
    const instances = loaded.flatMap((instance: unknown) => {
      if (!instance || typeof instance !== "object" || Array.isArray(instance)) return [];
      const instanceId = inventoryId("id" in instance ? instance.id : undefined) ?? key ?? id;
      return instanceId ? [{ ...instance, id: instanceId }] : [];
    });
    if (id || key || instances.length) {
      valid.push({ ...model, id, key, instance_id: inventoryId(model.instance_id), loaded_instances: instances });
    }
  }
  if (rows.length && !valid.length) throw new ProviderModelInventoryError("invalid_model_list");
  return valid;
}

const NON_TEXT_OUTPUTS = new Set(["image", "audio", "video", "embedding", "embeddings"]);

/** Gateways sometimes advertise output modalities. An unknown or conflicting list is inconclusive. */
export function textModelAdvisories(model: Record<string, unknown>) {
  const outputs = [model, model.architecture, model.capabilities]
    .map(item => item && typeof item === "object" && "output_modalities" in item ? item.output_modalities : undefined)
    .filter(value => value !== undefined);
  const nonText = outputs.length > 0 && outputs.every(value => Array.isArray(value) && value.length > 0
    && value.length <= 16 && value.every(mode => typeof mode === "string" && NON_TEXT_OUTPUTS.has(mode)));
  return modelAdvisories({ ...(typeof model.shutdown_date === "string" ? { shutdownDate: model.shutdown_date } : {}), ...(nonText ? { textOutputUnsupported: true } : {}) });
}

/** The OpenAI list can announce retirement. Context and operation support need separate evidence. */
export async function discoverOpenAiModels(profile: TextProviderProfile, transport: ProviderTransport): Promise<ModelInventoryItem[]> {
  return (await openAiModelRows(profile, transport)).map(model => ({
    id: model.id, displayName: model.id, loaded: false, instanceId: model.id, contextLength: 0, ...textModelAdvisories(model)
  }));
}
