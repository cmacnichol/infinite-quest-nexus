import { checkedJson, providerFetch } from "../../provider-http.js";
import type { ProviderTransport } from "../../provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "../../providers.js";
import { anthropicHeaders, anthropicRoot } from "./anthropic-messages-wire.js";

/** The most pages of the model list that are read. One page holds up to 1,000 models. */
const MAX_MODEL_PAGES = 10;

/**
 * Anthropic's model list (`GET /v1/models`). It gives each model's context window, and no prices. Without a
 * lifecycle filter the list holds the active and the deprecated models.
 */
export async function discoverAnthropicModels(profile: TextProviderProfile, transport: ProviderTransport): Promise<ModelInventoryItem[]> {
  const models: ModelInventoryItem[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_MODEL_PAGES; page += 1) {
    const url = `${anthropicRoot(profile.baseUrl)}/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ""}`;
    const data = await checkedJson(
      await providerFetch(profile, "model discovery", url, { headers: anthropicHeaders(profile, url) }, transport),
      profile, "model discovery", url);
    for (const model of Array.isArray(data.data) ? data.data : []) {
      const id = String(model?.id || "");
      if (!id) continue;
      models.push({
        id,
        displayName: String(model.display_name || id),
        loaded: false,
        instanceId: id,
        contextLength: Number(model.max_input_tokens || 0)
      });
    }
    after = data.has_more === true && typeof data.last_id === "string" && data.last_id ? data.last_id : null;
    if (!after) break;
  }
  return models;
}
