import { modelAdvisories } from "../../../../contracts/src/provider-profile-view.js";
import { checkedJson, headers, openAiRoot, providerFetch } from "../../provider-http.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "../../providers.js";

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
  const url = `${openAiRoot(profile.baseUrl)}/models`;
  const data = await checkedJson(
    await providerFetch(profile, "model discovery", url, { headers: headers(profile, url) }, transport),
    profile, "model discovery", url);
  return (Array.isArray(data.data) ? data.data : []).flatMap((model: any) => {
    const id = typeof model?.id === "string" ? model.id : "";
    return id ? [{ id, displayName: id, loaded: false, instanceId: id, contextLength: 0, ...textModelAdvisories(model) }] : [];
  });
}
