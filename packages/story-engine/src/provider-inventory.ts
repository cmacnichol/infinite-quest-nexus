import { modelAdvisories } from "../../contracts/src/provider-profile-view.js";
import { manifestIdentifier } from "../../contracts/src/manifest-routing.js";
import { pricePerToken } from "../../contracts/src/model-prices.js";
import { providerCostAmount } from "./provider-usage.js";
import { modelParameterNames } from "../../contracts/src/text-response-format.js";
import { checkedJson, headers, lmStudioRoot, openAiRoot, providerFetch } from "./provider-http.js";
import { abandonResponseBody } from "./provider-response.js";
import { defaultProviderTransport, type ProviderTransport } from "./provider-transport.js";
import type { ModelInventoryItem, TextProviderProfile } from "./providers.js";
import { discoverAnthropicModels } from "./providers/text/anthropic-messages-models.js";
import { advertisedCompatibleServer, contextLimitSource } from "../../contracts/src/compatible-server.js";
import { lowestContextTokens, type ContextLimitSource, type ModelContextLimits } from "../../contracts/src/model-context-limits.js";
import { discoverOpenAiModels, openAiModelRows, readModelList, textModelAdvisories } from "./providers/text/openai-responses-models.js";
import { textWireDialect } from "./providers/text/wires.js";
import { advertisedOutput } from "./model-outputs.js";

/** Model inventory and the LM Studio load step that depends on it. */

export function inventoryRows(data: Record<string, any> | any[]): any[] {
  const rows = Array.isArray(data) ? data : Array.isArray(data?.models) ? data.models : Array.isArray(data?.data) ? data.data : [];
  return rows.filter(row => row && typeof row === "object" && !Array.isArray(row));
}

/** LM Studio answers HTTP 200 with an error text for an address it does not know, so its answer is checked too. */
export async function lmStudioModelRows(profile: TextProviderProfile, transport: ProviderTransport, operation: string, signal?: AbortSignal): Promise<any[]> {
  return inventoryRows(await readModelList(profile, `${lmStudioRoot(profile.baseUrl)}/api/v1/models`, transport, operation, signal));
}

function firstLength(...values: unknown[]): number | undefined {
  return values.find((value): value is number => Number.isSafeInteger(value) && (value as number) > 0);
}

/** A loaded instance may have a smaller usable window than the model maximum, so the two are kept apart. */
function inventoryContextLimits(
  model: Record<string, unknown>, instance?: Record<string, any>, source: ContextLimitSource = "model_list"
): ModelContextLimits | undefined {
  const loadedTokens = firstLength(instance?.config?.context_length, instance?.context_length, instance?.max_model_len, model.loaded_context_length);
  const maximumTokens = firstLength(model.context_length, model.max_model_len, model.max_context_length);
  if (loadedTokens === undefined && maximumTokens === undefined) return undefined;
  return {
    ...(maximumTokens === undefined ? {} : { maximumTokens }),
    ...(loadedTokens === undefined ? {} : { loadedTokens }),
    source
  };
}

/** The sizes are extra. A list of models must not wait long for them. */
const CONTEXT_LIMIT_TIMEOUT_MS = 3_000;

/** LM Studio's own rows, or nothing when it does not answer. The server and the credential are those of the list itself: only the path differs. */
async function lmStudioContextRows(profile: TextProviderProfile, transport: ProviderTransport, signal?: AbortSignal): Promise<any[]> {
  const bounded = { ...profile, requestTimeoutMs: Math.min(profile.requestTimeoutMs ?? CONTEXT_LIMIT_TIMEOUT_MS, CONTEXT_LIMIT_TIMEOUT_MS) };
  return lmStudioModelRows(bounded, transport, "model context discovery", signal).catch(() => []);
}

/** Adds the sizes that LM Studio leaves out of its compatible list. A model that its own list does not name stays as it is. */
function withLmStudioContextLimits(items: ModelInventoryItem[], rows: any[]): ModelInventoryItem[] {
  // The compatible list names a loaded model by its instance, and a model that is not loaded by its key.
  const known = new Map(inventoryItems(rows, true, "lmstudio_model_list")
    .flatMap((item) => [[item.instanceId, item], [item.id, item]] as const));
  return items.map((item) => {
    const own = known.get(item.id);
    return own ? {
      ...item, loaded: item.loaded || own.loaded,
      ...(own.contextLimits ? { contextLength: own.contextLength, contextLimits: own.contextLimits } : {})
    } : item;
  });
}

/**
 * One row for every name a request can use. Instances of one model can be loaded with different sizes, so each has its
 * own row. If none of several has the name of the model, that name does not say which one answers: its row states the maximum only.
 */
function namedInstances(model: any): { id: string; instance?: any }[] {
  const instances: any[] = Array.isArray(model.loaded_instances) ? model.loaded_instances.filter(Boolean) : [];
  const key = String(model.key || model.id || "");
  if (instances.length < 2) return instances.map((instance) => ({ id: key || String(instance.id || ""), instance }));
  const names = instances.map((instance) => String(instance.id || ""));
  const distinct = instances.filter((_, index) => names[index] && names.indexOf(names[index]!) === names.lastIndexOf(names[index]!));
  return [
    ...distinct.map((instance) => ({ id: String(instance.id), instance })),
    ...(key && !distinct.some((instance) => String(instance.id) === key) ? [{ id: key }] : [])
  ];
}

export function inventoryItems(models: any[], advertiseResponseFormat = false, limitSource: ContextLimitSource = "model_list"): ModelInventoryItem[] {
  return models.flatMap((model: any) => {
    const instances = namedInstances(model);
    const supportedParameters = modelParameterNames(model?.supported_parameters);
    // A successful text inventory always records what was observed. Null is
    // unknown (absent/malformed); [] is the provider's explicit negative.
    const responseFormatAdvertisement = { supportedParameters, discoveredAt: new Date().toISOString() };
    const compatibleServer = advertisedCompatibleServer(model);
    const advisories = advertiseResponseFormat ? { ...textModelAdvisories(model), ...(compatibleServer ? { compatibleServer } : {}) } : {};
    const context = (instance?: any) => {
      const contextLimits = inventoryContextLimits(model, instance, limitSource);
      return { contextLength: lowestContextTokens(contextLimits) ?? 0, ...(advertiseResponseFormat && contextLimits ? { contextLimits } : {}) };
    };
    if (instances.length) return instances.map(({ id, instance }) => ({
      id,
      displayName: String(model.display_name || model.name || model.key || model.id || ""),
      loaded: true,
      instanceId: String(instance?.id || id),
      ...context(instance), ...advisories, ...(advertiseResponseFormat ? { responseFormatAdvertisement } : {})
    }));
    return [{
      id: String(model.id || model.key || ""),
      displayName: String(model.name || model.display_name || model.id || model.key || ""),
      // llama-swap and llama-server say it as a status.
      loaded: Boolean(model.loaded) || model.status?.value === "loaded",
      instanceId: String(model.instance_id || model.id || model.key || ""),
      ...context(), ...advisories, ...(advertiseResponseFormat ? { responseFormatAdvertisement } : {})
    }];
  }).filter((model: ModelInventoryItem) => model.id);
}

export function textPricing(model: any): ModelInventoryItem["pricing"] | undefined {
  const pricing = model?.pricing && typeof model.pricing === "object" ? model.pricing : {};
  const entries = [
    ["input_token", "token", pricing.prompt],
    ["output_token", "token", pricing.completion]
  ].flatMap(([billable, unit, raw]) => {
    const costUsd = Number(raw);
    return Number.isFinite(costUsd) && costUsd >= 0 ? [{ billable: String(billable), unit: String(unit), costUsd }] : [];
  });
  return entries.length ? { category: "text", entries } : undefined;
}

/**
 * Whether an OpenRouter listing gives the model a price for cache writes (`pricing.input_cache_write`, or the one-hour
 * `input_cache_write_1h`). OpenRouter reports cache writes only for models with explicit caching and a cache-write
 * price; the others cache automatically (`docs/review/provider-api-sources/openrouter.md`, sections 6 and 9). A zero
 * price is not a cache-write price.
 */
export function hasCacheWritePrice(model: any): boolean {
  const pricing = model?.pricing && typeof model.pricing === "object" ? model.pricing : {};
  return [pricing.input_cache_write, pricing.input_cache_write_1h].some((raw) => {
    if (raw === null || raw === undefined || raw === "") return false;
    const price = Number(raw);
    return Number.isFinite(price) && price > 0;
  });
}

function manifestModels(rows: unknown[], apiKey?: string): ModelInventoryItem[] {
  const price = (value: unknown) => {
    const amount = typeof value === "number" ? providerCostAmount(value) : null;
    return amount && pricePerToken(amount) !== null ? amount : undefined;
  };
  return rows.flatMap(row => {
    if (!row || typeof row !== "object" || !("id" in row)) return [];
    const id = manifestIdentifier.safeParse(row.id).data;
    if (!id || id === "auto" || (apiKey && id.includes(apiKey))) return [];
    const model = row as Record<string, any>;
    // Trust only safe display strings. Discovery may echo the submitted bearer credential.
    const label = (value: unknown) => typeof value === "string" && value.length <= 256
      && (!apiKey || !value.includes(apiKey)) ? value : undefined;
    const parameters = modelParameterNames(model.supported_parameters);
    const [item] = inventoryItems([{
      id, name: label(model.name) || label(model.display_name), loaded: model.loaded,
      context_length: lowestContextTokens(inventoryContextLimits(model)), capabilities: model.capabilities,
      supported_parameters: parameters?.every(label) ? parameters : undefined
    }], true);
    if (!item) return [];
    const input = price(model.cost?.input);
    const output = price(model.cost?.output);
    const features = model.capabilities?.features;
    const manifest = {
      ...(input ? { inputUsdPerMillion: input } : {}),
      ...(output ? { outputUsdPerMillion: output } : {}),
      ...(Array.isArray(features) ? { features: (["stream", "tools"] as const).filter(key => features.includes(key)) } : {}),
      ...(Array.isArray(model.capabilities?.input_modalities) ? { inputModalities: model.capabilities.input_modalities } : {}),
      ...(Array.isArray(model.capabilities?.output_modalities) ? { outputModalities: model.capabilities.output_modalities } : {})
    };
    return [{ ...item, ...textModelAdvisories(model), ...modelAdvisories({ manifest }) }];
  });
}

export async function discoverModels(
  profile: TextProviderProfile,
  transport: ProviderTransport = defaultProviderTransport(),
  signal?: AbortSignal,
  role: "text" | "embedding" = "text"
): Promise<ModelInventoryItem[]> {
  const dialect = textWireDialect(profile.providerType, false);
  if (dialect === "anthropic_messages") return discoverAnthropicModels(profile, transport);
  if (dialect === "openai_responses") return discoverOpenAiModels(profile, transport);
  const forRole = (rows: Record<string, unknown>[]) => role === "embedding"
    ? rows.filter(row => advertisedOutput(row, role) !== false) : rows;
  if (profile.providerType === "openai_compatible") {
    const withOwnLimits = role === "text" && contextLimitSource(profile.configuration) === "lmstudio_model_list";
    const [rows, contextRows] = await Promise.all([
      openAiModelRows(profile, transport), withOwnLimits ? lmStudioContextRows(profile, transport, signal) : []
    ]);
    return withLmStudioContextLimits(inventoryItems(forRole(rows), role === "text"), contextRows);
  }
  if (profile.providerType === "lmstudio") return inventoryItems(forRole(await lmStudioModelRows(profile, transport, "model discovery", signal)), role === "text", "lmstudio_model_list");
  const url = `${openAiRoot(profile.baseUrl)}/models${profile.providerType === "manifest" ? "?cost=true&capabilities=true" : ""}`;
  const data = await checkedJson(await providerFetch(profile, "model discovery", url, { headers: headers(profile, url) }, transport, signal), profile, "model discovery", url);
  const rows = forRole(inventoryRows(data));
  if (profile.providerType === "manifest") {
    if (role === "embedding") return manifestModels(rows, profile.apiKey);
    return [
      { id: "auto", displayName: "Automatic routing", loaded: false, instanceId: "auto", contextLength: 0 },
      ...manifestModels(rows, profile.apiKey)
    ];
  }
  const items = inventoryItems(rows, role === "text");
  if (profile.providerType !== "openrouter") return items;
  const byId = new Map(rows.map((row: any) => [String(row.id || row.key || ""), row]));
  return items.map((item) => {
    const row = byId.get(item.id);
    const pricing = textPricing(row);
    return { ...item, ...(pricing ? { pricing } : {}), ...(hasCacheWritePrice(row) ? { promptCacheWritePriced: true } : {}) };
  });
}

export async function ensureLmStudioModelLoaded(
  profile: TextProviderProfile,
  operation: string,
  transport: ProviderTransport = defaultProviderTransport()
): Promise<void> {
  if (profile.providerType !== "lmstudio" || !profile.model.trim()) return;
  try {
    const models = await discoverModels(profile, transport);
    const requested = profile.model.trim().toLowerCase();
    const matches = models.filter((item) => item.id.trim().toLowerCase() === requested || item.instanceId.trim().toLowerCase() === requested);
    if (!matches.length) return;
    if (matches.some((item) => item.loaded)) return;
    const targetModelId = matches[0]?.id || profile.model.trim();
    const url = `${lmStudioRoot(profile.baseUrl)}/api/v1/models/load`;
    const response = await providerFetch(profile, operation, url, {
      method: "POST",
      headers: headers(profile, url),
      body: JSON.stringify({ model: targetModelId })
    }, transport);
    if (!response.ok) {
      abandonResponseBody(response.body);
      return;
    }
    await checkedJson(response, profile, operation, url);
  } catch {
    // If discovery or loading fails, allow the actual request to execute or report its own error.
  }
}
