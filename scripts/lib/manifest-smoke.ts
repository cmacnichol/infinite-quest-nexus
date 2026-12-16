import { createHash, randomBytes } from "node:crypto";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { openAiApiRoot } from "../../packages/contracts/src/provider-endpoint.js";
import { manifestIdentifier, manifestModelMatches } from "../../packages/contracts/src/manifest-routing.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { isNamedManifestModel, manifestUpstreamHash, type SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import {
  getProviderOutputSchemaV2, openAiOutputSchemaVersions, originalProviderSchemaVersion, type ProviderOutputSchemaOperationV2
} from "../../packages/contracts/src/provider-output-schema.js";
import {
  callTextProvider, type ProviderRequest, type ProviderResult, type ProviderTransport, type TextProviderProfile
} from "../../packages/story-engine/src/providers.js";
import { serializeLegacyProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { manifestHeaders } from "../../packages/story-engine/src/providers/text/manifest.js";
import { failureDetail } from "./anthropic-smoke.js";
import { syntheticRequestInput, validateResponse } from "./structured-output-probe.js";

type Step = Readonly<{ name: string; streaming: boolean; status: "passed" | "failed" | "not_run"; detail: string }>;
type Input = Readonly<{
  baseUrl: string;
  model: string;
  apiKey: string;
  profileStreaming: boolean;
  operations: readonly ProviderOutputSchemaOperationV2[];
  schemaPolicy?: "required" | "legacy";
  transport: ProviderTransport;
  report?: (step: Step) => void;
}>;

function responseDetail(response: Response, apiKey: string) {
  const headers = response.headers;
  const route = manifestHeaders(headers, apiKey);
  // Never print arbitrary headers or free-form explanations, including on HTTP failures.
  const fields = [
    ["Provider", route?.provider], ["Model", route?.model], ["Tier", route?.tier],
    ["Fallback-From", route?.fallbackFrom], ["Fallback-Index", route?.fallbackIndex],
    ["Fallback-Exhausted", route?.fallbackExhausted], ["Reason"], ["Output-Modality"], ["Response-Mode"]
  ] as const;
  const observed = fields.flatMap(([name, value]) => headers.has("X-Manifest-" + name)
    ? ["X-Manifest-" + name + "=" + (value ?? "present")] : []);
  return "HTTP " + response.status + ", " + (observed.join(", ") || "no known X-Manifest-* headers");
}

function accounting(result: ProviderResult) {
  const usage = result.observedUsage;
  return "usage " + (usage ? "reported" : "unreported") + ", cached tokens " + (usage?.cachedInputTokens ?? "unreported")
    + ", cost " + (result.reportedCost ? "reported" : "unreported");
}

// Only the small, unverified controls need a format outside a prepared Nexus contract.
function controlRequest(profile: TextProviderProfile, request: ProviderRequest, format?: unknown) {
  const prepared = serializeLegacyProviderRequest(profile, request, { responseFormat: false });
  if (!format) return prepared;
  const body = JSON.stringify({ ...JSON.parse(prepared.body), response_format: format });
  return { ...prepared, body, payloadHash: createHash("sha256").update(body).digest("hex") };
}

function jsonObject(content: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
  } catch { /* A malformed answer is a failed check. */ }
  return;
}

export async function runManifestSmoke(input: Input) {
  if (!input.apiKey || !manifestIdentifier.safeParse(input.model).success || !isNamedManifestModel(input.model) || input.model.includes(input.apiKey)) {
    throw new Error("Supply a named Manifest provider/model and a separate gateway key.");
  }
  const configuration = { streaming: input.profileStreaming, textResponseFormatPolicy: input.schemaPolicy ?? "required" };
  const profile: TextProviderProfile = {
    providerType: "manifest", baseUrl: openAiApiRoot(input.baseUrl), model: input.model, apiKey: input.apiKey, configuration,
    dialectRevision: CURRENT_TEXT_DIALECT_REVISION, contextWindowTokens: 128_000, maxOutputTokens: 8_192, temperature: 0, requestTimeoutMs: 180_000
  };
  const steps: Step[] = [];
  const records: SchemaVerificationV2[] = [];
  const record = (name: string, streaming: boolean, status: Step["status"], detail: string) => {
    const step = { name, streaming, status, detail: detail.replaceAll(input.apiKey, "[key removed]") };
    steps.push(step);
    input.report?.(step);
  };
  let stopped = false;
  const check = async (
    name: string, streaming: boolean, target: TextProviderProfile, request: ProviderRequest,
    validate?: (result: ProviderResult) => string | undefined, format?: unknown
  ) => {
    if (stopped) {
      record(name, streaming, "not_run", "first turn failed");
      return;
    }
    let detail = "no response";
    let chunks = 0;
    const transport: ProviderTransport = {
      ...input.transport,
      async fetch(...args) {
        const response = await input.transport.fetch(...args);
        detail = responseDetail(response, input.apiKey);
        return response;
      }
    };
    try {
      const call: ProviderRequest = {
        ...request, responseFormatFallback: "forbid", ...(streaming ? { onChunk: () => { chunks++; } } : {})
      };
      if (!call.responseContract) call.preparedRequest = controlRequest(target, call, format);
      // Smoke checks observe only what the gateway supplied, without any model inventory calls.
      const probe = { ...call, skipPriceLookup: true };
      const result = await callTextProvider(target, probe, transport);
      detail += ", " + accounting(result) + (streaming ? ", chunks " + chunks : "");
      const failure = !result.content.trim() ? "no visible answer" : result.outputLimited ? "output limited"
        : result.finishReason !== "stop" ? "unexpected completion reason"
        : streaming && !chunks ? "no visible chunks"
        : !manifestModelMatches(target.model, result.returnedModel, result.manifestRouting) ? "model mismatch" : validate?.(result);
      record(name, streaming, failure ? "failed" : "passed", detail + (failure ? ", " + failure : ""));
      return failure ? undefined : result;
    } catch (error) {
      const reason = failureDetail(error).replace(/^HTTP \d{3}, /, "");
      record(name, streaming, "failed", detail + ", " + reason);
      return;
    }
  };

  const auto = { ...profile, model: "auto", configuration: { ...configuration, textResponseFormatPolicy: "legacy" } };
  const turn = { systemPrompt: "Answer in one short sentence.", input: "Say that the smoke test reached you." };
  for (const target of [profile, auto]) {
    for (const streaming of [false, true]) {
      const result = await check(target === profile ? "named turn" : "auto turn", streaming, target, turn);
      if (!streaming && target === profile && !result) stopped = true;
    }
  }
  await check("json_object", false, profile,
    { systemPrompt: "Answer in JSON.", input: "Return a JSON object with reached set to true." },
    result => jsonObject(result.content)?.reached === true ? undefined : "JSON object not honoured",
    { type: "json_object" });
  const marker = randomBytes(16).toString("hex");
  const control = await check("json_schema", false, profile,
    { systemPrompt: "Return only the JSON object required by the supplied schema.", input: "Use its only permitted value." },
    result => {
      const value = jsonObject(result.content);
      if (value?.marker !== marker || Object.keys(value).length !== 1) return "schema not honoured";
      const route = result.manifestRouting;
      if (!route?.provider || !route.model || route.fallbackFrom || route.fallbackIndex !== undefined || route.fallbackExhausted) {
        return "no direct upstream identity";
      }
      return;
    },
    { type: "json_schema", json_schema: { name: "manifest_probe", strict: true, schema: {
      type: "object", additionalProperties: false, required: ["marker"], properties: { marker: { type: "string", enum: [marker] } }
    } } });

  const repeat = {
    sessionKey: randomBytes(32).toString("hex"), systemPrompt: "Reply with just the number.",
    input: Array.from({ length: 240 }, (_, index) =>
      "Synthetic waypoint " + (index + 1) + " has " + (index % 29) + " lanterns.").join("\n") + "\nHow many lanterns are at waypoint 42?"
  };
  if (await check("cache write", false, profile, repeat)) await check("cache read", false, profile, repeat);
  else record("cache read", false, "not_run", "cache write did not complete");
  const upstream = control?.manifestRouting;
  const endpointIdentity = providerEndpointIdentity(profile.baseUrl);
  const routeConfigHash = capabilityRouteConfigHash(configuration);
  for (const operation of input.operations) {
    const versions = openAiOutputSchemaVersions(operation);
    for (const schema of operation === "cast_discovery" ? versions : versions.slice(0, 1)) {
      for (const streaming of operation === "story" ? [false, true] : [false]) {
        if (!upstream?.provider || !upstream.model) {
          record(schema.version, streaming, "not_run", stopped ? "first turn failed" : "schema control failed");
          continue;
        }
        const now = Date.now();
        // Pin the real operation to the control's physical upstream. Only a visible, locally valid
        // answer from this exact route can turn provisional admission into registry evidence.
        const evidence: SchemaVerificationV2 = {
          version: 2, providerType: "manifest", endpointIdentity, model: input.model, routeConfigHash,
          adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming,
          verifiedAt: new Date(now).toISOString(), expiresAt: new Date(now + 30 * 86_400_000).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects,
          manifestUpstreamHash: manifestUpstreamHash(upstream.provider, upstream.model)
        };
        const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schema.version)).schema;
        const result = await check(schema.version, streaming, profile, {
          systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.",
          input: syntheticRequestInput(operation, schema.version),
          responseContract: {
            version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
            schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
            admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
            authority: {
              kind: "model_verified", providerProfileId: "00000000-0000-4000-8000-000000000001", providerType: "manifest",
              endpointIdentity, model: input.model, providerConfigurationHash: routeConfigHash, routeConfigHash,
              verificationRegistryHash: "0".repeat(64)
            }
          }
        }, answer => {
          const value = jsonObject(answer.content);
          if (!value) return "invalid JSON object";
          const validation = validateResponse(operation, value, original);
          return validation.ok ? undefined : validation.reason;
        });
        if (result) records.push({ ...evidence, visibleAnswer: true, ...(operation === "cast_discovery" ? { castEvidence: true } : {}) });
      }
    }
  }
  return { steps, records };
}
