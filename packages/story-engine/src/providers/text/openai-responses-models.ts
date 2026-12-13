import { checkedJson, headers, openAiRoot, providerFetch } from "../../provider-http.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "../../providers.js";

/**
 * OpenAI's model list (`GET /v1/models`), one page with no paging. Each model has only `id`, `object`, `created` and
 * `owned_by`: no context window, output limit or price, so the profile states the context window itself.
 */
export async function discoverOpenAiModels(profile: TextProviderProfile, transport: ProviderTransport): Promise<ModelInventoryItem[]> {
  const url = `${openAiRoot(profile.baseUrl)}/models`;
  const data = await checkedJson(
    await providerFetch(profile, "model discovery", url, { headers: headers(profile, url) }, transport),
    profile, "model discovery", url);
  return (Array.isArray(data.data) ? data.data : []).flatMap((model: any) => {
    const id = typeof model?.id === "string" ? model.id : "";
    return id ? [{ id, displayName: id, loaded: false, instanceId: id, contextLength: 0 }] : [];
  });
}
