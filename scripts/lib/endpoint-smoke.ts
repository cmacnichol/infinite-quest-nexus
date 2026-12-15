import { callTextProvider, discoverModels, type ProviderTransport, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import {
  getProviderOutputSchemaV2,
  lmStudioOutputSchemaVersions,
  lmStudioSchemaFormOf,
  type ProviderOutputSchemaOperationV2,
  type ProviderOutputSchemaV2
} from "../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { matchesOpenAiModel } from "../../packages/story-engine/src/providers/text/openai-model.js";
import { failureDetail, usageDetail } from "./anthropic-smoke.js";
import { syntheticRequestInput, validateResponse } from "./structured-output-probe.js";

/** The provider types whose endpoint a person names: an LM Studio server, or any server that speaks Chat Completions. */
export type EndpointSmokeProviderType = "lmstudio" | "openai_compatible";

export type EndpointSmokeStep = Readonly<{
  /**
   * `models` lists the server's models. `story turn` is the request a story turn sends, `authoring turn` the one
   * world authoring sends. `repeat 1` and `repeat 2` are one long prompt sent twice. Any other name is the schema
   * version that was sent.
   */
  name: string;
  streaming: boolean;
  /** `not_run` means no request was sent, because a step it depends on failed. */
  status: "passed" | "failed" | "not_run";
  /** What the server reported, or why the step failed or was not run. Never the prompt or the response text. */
  detail: string;
}>;

export type EndpointSmokeResult = Readonly<{ steps: readonly EndpointSmokeStep[]; records: readonly SchemaVerificationV2[] }>;

export type EndpointSmokeInput = Readonly<{
  providerType: EndpointSmokeProviderType;
  baseUrl: string;
  model: string;
  /** Sent only when the server needs one. */
  apiKey?: string;
  operations: readonly ProviderOutputSchemaOperationV2[];
  /** The streaming setting of the profile the records are for. It is part of the route configuration a record binds. */
  profileStreaming: boolean;
  /** How long one request may take. A local server may load the model on the first request. */
  requestTimeoutMs?: number;
  transport: ProviderTransport;
  now?: () => Date;
  report?: (step: EndpointSmokeStep) => void;
}>;

const PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const SCHEMA_SYSTEM_PROMPT = "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.";
const JSON_SYSTEM_PROMPT = "Return only a JSON object, with no other text.";
const JSON_INPUT = "Return this JSON object exactly: {\"reached\": true}";
const THIRTY_DAYS_MS = 30 * 86_400_000;

/** A prompt start long enough that a server which reuses a repeated prompt has something to reuse. */
const REPEATED_PREFIX = [
  "You answer questions about a synthetic gazetteer. Return only a JSON object with one key, \"lanterns\", holding a number.",
  ...Array.from({ length: 240 }, (_, index) =>
    `Entry ${index + 1}: synthetic waypoint ${index + 1} lies ${index * 3 + 2} leagues past marker ${(index * 7) % 41}, and its keeper records ${(index * 13) % 29} lanterns each evening.`)
].join("\n");

function parsesAsJsonObject(content: string): boolean {
  try {
    const value: unknown = JSON.parse(content);
    return value !== null && typeof value === "object";
  } catch { return false; }
}

/**
 * The versions a schema-bound request tries for an operation, preferred first. An OpenAI-compatible server is sent
 * the registered schema, then its LM Studio form when it has one, because such a server may run the engine LM Studio
 * does and refuse a keyword of the registered schema.
 */
function schemaVersions(providerType: EndpointSmokeProviderType, operation: ProviderOutputSchemaOperationV2): readonly ProviderOutputSchemaV2[] {
  if (providerType === "lmstudio") return lmStudioOutputSchemaVersions(operation);
  const registered = getProviderOutputSchemaV2(operation);
  const fallback = lmStudioSchemaFormOf(registered);
  return fallback ? [registered, fallback] : [registered];
}

/**
 * Sends real requests to a server a person names: the model list, the request a story turn sends in each delivery
 * mode, the request world authoring sends, one long prompt twice, then one schema-bound request for each operation
 * and delivery mode. A schema-bound request that completes and passes the checks Nexus applies gives a verification
 * record for that model, operation and delivery mode. If the first story turn fails, no later request is sent.
 *
 * A story turn to an OpenAI-compatible server asks for a JSON object (`response_format`), as Legacy JSON does; to an
 * LM Studio server it uses the native API, which has no such field. The repeated prompt never fails for a missing
 * cache read, because such a server need not report one: the step reports what the server said.
 */
export async function runEndpointSmoke(input: EndpointSmokeInput): Promise<EndpointSmokeResult> {
  const now = input.now ?? (() => new Date());
  const profile: TextProviderProfile = {
    providerType: input.providerType, baseUrl: input.baseUrl, model: input.model,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    contextWindowTokens: 32_768, maxOutputTokens: 4_096, temperature: 0,
    requestTimeoutMs: input.requestTimeoutMs ?? 600_000,
    // The bytes a new job is written in.
    dialectRevision: CURRENT_TEXT_DIALECT_REVISION
  };
  const endpointIdentity = providerEndpointIdentity(input.baseUrl);
  const routeConfigHash = capabilityRouteConfigHash({ streaming: input.profileStreaming, textResponseFormatPolicy: "required" });
  const steps: EndpointSmokeStep[] = [];
  const records: SchemaVerificationV2[] = [];
  const record = (name: string, streaming: boolean, status: EndpointSmokeStep["status"], detail: string) => {
    // A server's error message can repeat the key it was sent.
    const step = { name, streaming, status, detail: input.apiKey ? detail.replaceAll(input.apiKey, "[key removed]") : detail };
    steps.push(step);
    input.report?.(step);
  };
  const outcome = (ok: boolean) => ok ? "passed" as const : "failed" as const;
  const sameModel = (returned: string | null | undefined) => input.providerType === "openai_compatible"
    ? matchesOpenAiModel(endpointIdentity, input.model, returned) : returned === input.model;
  const modelDetail = (returned: string | null | undefined) => returned === input.model ? "" : `, returned model ${String(returned)}`;
  const expectsJson = input.providerType === "openai_compatible";

  try {
    const models = await discoverModels(profile, input.transport);
    const listed = models.find(model => model.id === input.model || model.instanceId === input.model);
    record("models", false, outcome(Boolean(listed)), listed
      ? `${models.length} listed, model ${listed.loaded ? "loaded" : "not loaded"}, context length ${listed.contextLength || "not stated"}`
      : `${models.length} listed, the named model is not among them`);
  } catch (error) {
    record("models", false, "failed", failureDetail(error));
  }

  // Set when the first story turn fails, by an error or by its checks: no later request can pass.
  let stopped = false;
  const skipped = "not sent, because the first story turn failed";

  for (const streaming of [false, true]) {
    if (stopped) { record("story turn", streaming, "not_run", skipped); continue; }
    try {
      let chunks = 0;
      const result = await callTextProvider(profile, {
        systemPrompt: JSON_SYSTEM_PROMPT, input: JSON_INPUT, canonicalBudgeting: true,
        ...(streaming ? { onChunk: () => { chunks += 1; } } : {})
      }, input.transport);
      const json = parsesAsJsonObject(result.content);
      const ok = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel)
        && (!streaming || chunks > 0) && (!expectsJson || json);
      record("story turn", streaming, outcome(ok),
        `${json ? "JSON returned" : "no JSON returned"}, ${usageDetail(result)}${streaming ? `, ${chunks} chunks` : ""}${modelDetail(result.returnedModel)}`);
      if (!streaming && !ok) stopped = true;
    } catch (error) {
      record("story turn", streaming, "failed", failureDetail(error));
      if (!streaming) stopped = true;
    }
  }

  if (stopped) record("authoring turn", false, "not_run", skipped);
  else {
    try {
      const result = await callTextProvider(profile, { systemPrompt: JSON_SYSTEM_PROMPT, input: JSON_INPUT }, input.transport);
      const ok = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel);
      record("authoring turn", false, outcome(ok),
        `${parsesAsJsonObject(result.content) ? "JSON returned" : "no JSON returned"}, ${usageDetail(result)}${modelDetail(result.returnedModel)}`);
    } catch (error) {
      record("authoring turn", false, "failed", failureDetail(error));
    }
  }

  let first = false;
  for (const name of ["repeat 1", "repeat 2"]) {
    if (stopped) { record(name, false, "not_run", skipped); continue; }
    if (name === "repeat 2" && !first) { record(name, false, "not_run", "not sent, because the first of the two turns failed"); continue; }
    try {
      const result = await callTextProvider(profile, {
        systemPrompt: REPEATED_PREFIX, input: "How many lanterns does the keeper of waypoint 12 record?", canonicalBudgeting: true
      }, input.transport);
      const completed = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel);
      if (name === "repeat 1") first = completed;
      const cached = result.usage.cachedInputTokens;
      record(name, false, outcome(completed),
        `${cached === undefined ? "cached tokens not reported, " : ""}${usageDetail(result)}${modelDetail(result.returnedModel)}`);
    } catch (error) {
      record(name, false, "failed", failureDetail(error));
    }
  }

  for (const operation of input.operations) {
    const versions = schemaVersions(input.providerType, operation);
    for (const streaming of operation === "story" ? [false, true] : [false]) {
      if (stopped) { record(versions[0]?.version ?? operation, streaming, "not_run", skipped); continue; }
      // A later version is tried only when the one before it did not pass, as a profile falls back. The versions that
      // did not pass are named with the one that did; when none passes, each is reported as failed.
      const refused: { version: string; detail: string }[] = [];
      let passed = false;
      for (const schema of versions) {
        const verifiedAt = now().toISOString();
        const evidence: SchemaVerificationV2 = {
          version: 2, providerType: input.providerType, endpointIdentity, model: input.model, routeConfigHash,
          adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming, verifiedAt,
          expiresAt: new Date(Date.parse(verifiedAt) + THIRTY_DAYS_MS).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        };
        let detail: string;
        try {
          const result = await callTextProvider(profile, {
            systemPrompt: SCHEMA_SYSTEM_PROMPT, input: syntheticRequestInput(operation, schema.version),
            ...(streaming ? { onChunk: () => undefined } : {}),
            responseContract: {
              version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
              schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
              admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
              authority: { kind: "model_verified", providerProfileId: PROFILE_ID, providerType: input.providerType, endpointIdentity, model: input.model,
                providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
            }
          }, input.transport);
          let validation: ReturnType<typeof validateResponse>;
          try { validation = validateResponse(operation, JSON.parse(result.content), schema.schema); } catch { validation = { ok: false, reason: "not_json" }; }
          passed = validation.ok && !result.outputLimited && sameModel(result.returnedModel);
          detail = `${validation.ok ? "" : `${validation.reason}, `}${usageDetail(result)}${modelDetail(result.returnedModel)}`;
        } catch (error) {
          detail = failureDetail(error);
        }
        if (passed) {
          records.push(evidence);
          record(schema.version, streaming, "passed", detail + refused.map(attempt => `; the server did not pass ${attempt.version} (${attempt.detail})`).join(""));
          break;
        }
        refused.push({ version: schema.version, detail });
      }
      if (!passed) for (const attempt of refused) record(attempt.version, streaming, "failed", attempt.detail);
    }
  }
  return { steps, records };
}
