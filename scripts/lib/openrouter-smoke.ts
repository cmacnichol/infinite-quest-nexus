import { castFactPolicyOutputSchemaVersion, type CastFactPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { openRouterProbeContract, syntheticRequestInput, validateResponse } from "./structured-output-probe.js";
import { getProviderOutputSchemaV2, providerOutputSchemaOperationV2Schema } from "../../packages/contracts/src/provider-output-schema.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { callTextProvider, discoverModels, type ProviderResult, type ProviderTransport, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import { failureDetail } from "./anthropic-smoke.js";

type Step = Readonly<{ name: string; streaming: boolean; status: "passed" | "failed" | "not_run"; detail: string }>;
type SmokeInput = Readonly<{
  apiKey: string; model: string; route: string; markerModel: string; automaticModel: string;
  transport: ProviderTransport;
  castPolicy?: CastFactPolicy;
  report?: (step: Step) => void;
}>;

function usage(result: ProviderResult): string {
  const counts = result.observedUsage;
  const cost = result.reportedCost;
  return `input ${counts?.inputTokens ?? "unreported"}, output ${counts?.outputTokens ?? "unreported"}, `
    + `cache read ${result.usage.cachedInputTokens ?? "unreported"}, cache write ${result.usage.cacheWriteInputTokens ?? "unreported"}, `
    + `cost ${cost ? cost.amount + " " + cost.currency : "unreported"}`;
}

type Contract = ReturnType<typeof openRouterProbeContract>;

function schemaFailure(result: ProviderResult, contract: Contract): string {
  const [route] = contract.admission.verification.providerRoutingSlugs;
  if (!route || result.returnedProviderRoute?.toLowerCase() !== route.toLowerCase()) return "unconfirmed provider route";
  let value: unknown;
  try { value = JSON.parse(result.content); } catch { return "invalid JSON"; }
  const validation = validateResponse(contract.operation, value, contract.schema);
  return validation.ok ? "" : validation.reason;
}

function validateSettings(input: SmokeInput) {
  const models = [input.model, input.markerModel, input.automaticModel];
  const concrete = (id: string) => id.length <= 256 && /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i.test(id)
    && !/(^|[/:])(auto|default|preset)(?:$|[/:])/i.test(id);
  if (!input.apiKey.trim() || !models.every(concrete) || input.markerModel === input.automaticModel
    || !/^[a-z0-9][a-z0-9._:/-]{0,127}$/i.test(input.route)
    || [...models, input.route].some(value => value.includes(input.apiKey))) {
    throw new Error("Invalid OpenRouter smoke settings.");
  }
}

export async function runOpenRouterSmoke(input: SmokeInput) {
  validateSettings(input);
  const profile: TextProviderProfile = {
    providerType: "openrouter", baseUrl: "https://openrouter.ai/api/v1", model: input.model, apiKey: input.apiKey,
    contextWindowTokens: 128_000, maxOutputTokens: 2_048, temperature: 0, requestTimeoutMs: 180_000,
    dialectRevision: CURRENT_TEXT_DIALECT_REVISION
  };
  const steps: Step[] = [];
  const records: SchemaVerificationV2[] = [];
  const report = (name: string, streaming: boolean, status: Step["status"], detail: string) => {
    const step = { name, streaming, status, detail: detail.replaceAll(input.apiKey, "[redacted]") };
    steps.push(step);
    input.report?.(step);
    return status === "passed";
  };
  let stopped = false;
  async function turn(name: string, streaming: boolean, options: {
    model?: string; prompt?: string; marked?: boolean; expectRead?: boolean;
    contract?: Contract;
  } = {}) {
    if (stopped) return report(name, streaming, "not_run", "first turn failed");
    try {
      let chunks = 0;
      const model = options.model ?? profile.model;
      const contract = options.contract;
      const result = await callTextProvider({ ...profile, model }, {
        ...(options.marked ? { cacheMarkerModel: model } : {}),
        ...(contract ? { responseContract: contract } : {}),
        systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.",
        input: options.prompt ?? 'Return {"reached":true}.',
        canonicalBudgeting: true, responseFormatFallback: "forbid",
        ...(streaming ? { onChunk: () => { chunks++; } } : {})
      }, input.transport);
      const valid = result.returnedModel === model && result.finishReason === "stop" && !result.outputLimited
        && result.content.trim().length > 0 && (!streaming || chunks > 0);
      const reason = !valid ? "unexpected model or incomplete turn"
        : options.expectRead && !result.usage.cachedInputTokens ? "no cache hit reported"
        : contract ? schemaFailure(result, contract) : "";
      if (contract && !reason) {
        const evidence = contract.admission.verification;
        records.push(contract.operation === "cast_discovery" ? { ...evidence, castEvidence: true } : evidence);
      }
      return report(name, streaming, reason ? "failed" : "passed", (reason ? reason + ", " : "") + usage(result));
    } catch (error) {
      return report(name, streaming, "failed", failureDetail(error));
    }
  }

  stopped = !await turn("turn", false);
  await turn("turn", true);
  // Select the marker from the same model inventory signal as a queued turn.
  const inventory = stopped ? [] : await discoverModels(profile, input.transport).catch(() => []);
  const prompt = JSON.stringify({
    authoritative_context: { worldCanon: Array.from({ length: 240 }, (_, i) =>
      `Synthetic waypoint ${i} stands ${3 * i + 2} leagues beyond marker ${i % 41}. Its keeper counts ${i % 29} lanterns.`) },
    current_turn_input: "Return a JSON object with the lantern count at waypoint 12."
  });
  for (const [mode, model] of [["marked", input.markerModel], ["automatic", input.automaticModel]] as const) {
    const entry = inventory.find(item => item.id === model);
    const marked = Boolean(entry?.promptCacheWritePriced);
    const first = mode + " cache first";
    const repeat = mode + " cache repeat";
    if (!entry || marked !== (mode === "marked")) {
      report(first, false, stopped ? "not_run" : "failed", stopped ? "first turn failed" : "model listing missing or cache pricing mismatch");
      report(repeat, false, "not_run", "first cache request skipped");
    } else if (await turn(first, false, { model, prompt, marked })) {
      await turn(repeat, false, { model, prompt, marked, expectRead: true });
    } else {
      report(repeat, false, "not_run", "first cache request failed");
    }
  }
  const endpoint = providerEndpointIdentity(profile.baseUrl);
  const hash = capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "required" });
  for (const operation of providerOutputSchemaOperationV2Schema.options) {
    const schema = getProviderOutputSchemaV2(operation, operation === "cast_discovery"
      ? castFactPolicyOutputSchemaVersion[input.castPolicy ?? "strict"] : undefined);
    for (const streaming of operation === "story" ? [false, true] : [false]) {
      const contract = openRouterProbeContract(operation, schema.version, streaming, input, endpoint, hash, new Date().toISOString());
      await turn(schema.version, streaming, { prompt: syntheticRequestInput(operation, schema.version), contract });
    }
  }
  return { steps, records };
}
