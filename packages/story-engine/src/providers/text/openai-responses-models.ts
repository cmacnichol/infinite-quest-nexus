import { modelAdvisories, providerListingMessage, type ProviderListingProblem } from "../../../../contracts/src/provider-profile-view.js";
import { checkedJson, ProviderHttpError, headers, openAiRoot, providerFetch } from "../../provider-http.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "../../providers.js";
import { advertisedOutput } from "../../model-outputs.js";

export class ProviderModelInventoryError extends Error {
  readonly statusCode = 502;
  constructor(readonly code: ProviderListingProblem) {
    super(providerListingMessage(code));
    this.name = "ProviderModelInventoryError";
  }
}

function inventoryId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Reads what a listing endpoint returned, and says so when that is not a list. */
export async function readModelList(profile: TextProviderProfile, url: string, transport: ProviderTransport, operation: string, signal?: AbortSignal): Promise<any> {
  const response = await providerFetch(profile, operation, url, { headers: headers(profile, url) }, transport, signal);
  // Only an HTTP response from the listing endpoint can indicate a restricted list.
  // Network policy, transport and credential failures must propagate.
  const data = await checkedJson(response, profile, operation, url).catch(error => {
    if (error instanceof ProviderHttpError && !error.authenticationRejected) {
      if (response.status === 403) throw new ProviderModelInventoryError("model_list_forbidden");
      if (response.status === 404) throw new ProviderModelInventoryError("model_list_not_found");
    }
    throw error;
  });
  if (data?.error != null || (data?.object !== undefined && data.object !== "list")) {
    throw new ProviderModelInventoryError("invalid_model_list");
  }
  if (![data, data?.data, data?.models].some(Array.isArray)) throw new ProviderModelInventoryError("invalid_model_list");
  return data;
}

/** Compatible gateways also return a bare array or LM Studio style model records. */
export async function openAiModelRows(profile: TextProviderProfile, transport: ProviderTransport, operation = "model discovery"): Promise<Record<string, any>[]> {
  const compatible = profile.providerType === "openai_compatible";
  const data = await readModelList(profile, `${openAiRoot(profile.baseUrl)}/models`, transport, operation);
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

export function textModelAdvisories(model: Record<string, unknown>) {
  const nonText = advertisedOutput(model, "text") === false;
  return modelAdvisories({ ...(typeof model.shutdown_date === "string" ? { shutdownDate: model.shutdown_date } : {}), ...(nonText ? { textOutputUnsupported: true } : {}) });
}

/** The OpenAI list can announce retirement. Context and operation support need separate evidence. */
export async function discoverOpenAiModels(profile: TextProviderProfile, transport: ProviderTransport): Promise<ModelInventoryItem[]> {
  return (await openAiModelRows(profile, transport)).map(model => ({
    id: model.id, displayName: model.id, loaded: false, instanceId: model.id, contextLength: 0, ...textModelAdvisories(model)
  }));
}
