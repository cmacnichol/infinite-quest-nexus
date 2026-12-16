import { openAiReasoningEffort } from "../../packages/contracts/src/openai-reasoning.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { openAiApiRoot } from "../../packages/contracts/src/provider-endpoint.js";
import { callTextProvider, type ProviderTransport, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import {
  getProviderOutputSchemaV2,
  openAiOutputSchemaVersions,
  openAiSchemaIssues,
  originalProviderSchemaVersion,
  type ProviderOutputSchemaOperationV2
} from "../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { matchesOpenAiModel } from "../../packages/story-engine/src/providers/text/openai-model.js";
import { failureDetail, usageDetail } from "./anthropic-smoke.js";
import { syntheticRequestInput, validateResponse } from "./structured-output-probe.js";

export type OpenAiSmokeStep = Readonly<{
  /** `turn` is a plain turn, `cache write` and `cache read` share the same prefix. Any other name is the schema version that was sent. */
  name: string;
  streaming: boolean;
  /** `not_run` means no request was sent, because a step it depends on failed. */
  status: "passed" | "failed" | "not_run";
  /** What the provider reported, or why the step failed or was not run. Never the prompt or the response text. */
  detail: string;
}>;

export type OpenAiSmokeResult = Readonly<{ steps: readonly OpenAiSmokeStep[]; records: readonly SchemaVerificationV2[] }>;

export type OpenAiSmokeInput = Readonly<{
  baseUrl: string;
  model: string;
  apiKey: string;
  operations: readonly ProviderOutputSchemaOperationV2[];
  /** The streaming setting of the profile the records are for. It is part of the route configuration a record binds. */
  profileStreaming: boolean;
  reasoningEffort?: string;
  schemaPolicy?: "required" | "legacy";
  /** Routes both cache checks to one prompt cache. A new key for each run keeps an earlier run's cache out of the first turn. */
  promptCacheKey: string;
  transport: ProviderTransport;
  now?: () => Date;
  report?: (step: OpenAiSmokeStep) => void;
}>;

const PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const SYSTEM_PROMPT = "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.";
const THIRTY_DAYS_MS = 30 * 86_400_000;

/**
 * A prompt start well above the 1,024 tokens OpenAI needs before it caches one
 * (`docs/review/provider-api-sources/openai.md`, prompt caching). Only the final question changes between the two turns.
 */
const CACHE_PREFIX = [
  "You answer questions about a synthetic gazetteer. Answer in one short sentence.",
  ...Array.from({ length: 240 }, (_, index) =>
    `Entry ${index + 1}: synthetic waypoint ${index + 1} lies ${index * 3 + 2} leagues past marker ${(index * 7) % 41}, and its keeper records ${(index * 13) % 29} lanterns each evening.`)
].join("\n");

/**
 * Sends real requests to an OpenAI account: a plain turn in each delivery mode, two different actions sharing the same context to see the second
 * read the prompt cache, then one schema-bound request for each operation and delivery mode. A schema-bound request
 * that completes and passes the checks Nexus applies gives a verification record for that model, operation and
 * delivery mode. If the first plain turn fails, nothing else is sent.
 */
export async function runOpenAiSmoke(input: OpenAiSmokeInput): Promise<OpenAiSmokeResult> {
  const now = input.now ?? (() => new Date());
  const configuration = {
    streaming: input.profileStreaming, textResponseFormatPolicy: input.schemaPolicy ?? "required",
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort })
  };
  if (input.reasoningEffort !== undefined && !openAiReasoningEffort(input.model, configuration)) {
    throw new Error("Unsupported reasoning effort for the selected OpenAI model.");
  }
  const profile: TextProviderProfile = {
    configuration,
    providerType: "openai", baseUrl: openAiApiRoot(input.baseUrl), model: input.model, apiKey: input.apiKey,
    // The output limit also covers a reasoning model's hidden reasoning, so it is well above what the answers need.
    dialectRevision: CURRENT_TEXT_DIALECT_REVISION, contextWindowTokens: 128_000, maxOutputTokens: 8_192, temperature: 0, requestTimeoutMs: 180_000
  };
  const endpointIdentity = providerEndpointIdentity(profile.baseUrl);
  const routeConfigHash = capabilityRouteConfigHash(configuration);
  const steps: OpenAiSmokeStep[] = [];
  const records: SchemaVerificationV2[] = [];
  const record = (name: string, streaming: boolean, status: OpenAiSmokeStep["status"], detail: string) => {
    // A provider's error message can repeat the key it was sent.
    if (name === "turn") detail += `, output cap ${profile.maxOutputTokens}, timeout ${profile.requestTimeoutMs! / 1000}s${streaming ? " idle" : " total"}`;
    const step = { name, streaming, status, detail: detail.replaceAll(input.apiKey, "[key removed]") };
    steps.push(step);
    input.report?.(step);
  };
  const outcome = (ok: boolean) => ok ? "passed" as const : "failed" as const;
  const sameModel = (returned: string | null | undefined) => matchesOpenAiModel(endpointIdentity, input.model, returned);
  const modelDetail = (returned: string | null | undefined) => returned === input.model ? "" : `, returned model ${String(returned)}`;
  // Set when the first request fails, by an error or by its checks: later requests would be billed for a run that cannot pass.
  let unreachable = false;
  const skipped = "not sent, because the first plain turn failed";

  for (const streaming of [false, true]) {
    if (unreachable) { record("turn", streaming, "not_run", skipped); continue; }
    try {
      let chunks = 0;
      const result = await callTextProvider(profile, {
        systemPrompt: "Answer in one short sentence.", input: "Say that the smoke test reached you.",
        ...(streaming ? { onChunk: () => { chunks += 1; } } : {})
      }, input.transport);
      const ok = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel) && (!streaming || chunks > 0);
      record("turn", streaming, outcome(ok), `${usageDetail(result)}${streaming ? `, ${chunks} chunks` : ""}${modelDetail(result.returnedModel)}`);
      // An empty or cut answer, or one from another model, fails the turn without an error and stops the run the same way.
      if (!streaming && !ok) unreachable = true;
    } catch (error) {
      record("turn", streaming, "failed", failureDetail(error));
      if (!streaming) unreachable = true;
    }
  }

  let written = false;
  for (const name of ["cache write", "cache read"]) {
    if (unreachable) { record(name, false, "not_run", skipped); continue; }
    if (name === "cache read" && !written) { record(name, false, "not_run", "not sent, because the first of the two turns failed"); continue; }
    try {
      const result = await callTextProvider(profile, {
        systemPrompt: "Answer the current question in one short sentence.",
        input: JSON.stringify({
          authoritative_context: { worldCanon: CACHE_PREFIX },
          current_turn_input: `How many lanterns does the keeper of waypoint ${name === "cache write" ? 12 : 13} record?`
        }),
        canonicalBudgeting: true, promptCacheKey: input.promptCacheKey
      }, input.transport);
      const completed = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel);
      const cached = result.usage.cachedInputTokens ?? 0;
      const cache = `cache read ${result.usage.cachedInputTokens ?? "unreported"}, cache write ${result.usage.cacheWriteInputTokens ?? "unreported"}`;
      if (name === "cache write") {
        written = completed;
        record(name, false, outcome(completed), `${usageDetail(result)}, ${cache}${modelDetail(result.returnedModel)}`);
      } else {
        // The repeat passes only when OpenAI reports that it read part of the prompt from the cache.
        record(name, false, outcome(completed && cached > 0),
          `${cached > 0 ? "" : "no cached tokens reported, "}${usageDetail(result)}, ${cache}${modelDetail(result.returnedModel)}`);
      }
    } catch (error) {
      record(name, false, "failed", failureDetail(error));
    }
  }

  const schemas = input.operations.flatMap(operation => {
    const versions = openAiOutputSchemaVersions(operation);
    return operation === "cast_discovery" ? versions : versions.slice(0, 1);
  });
  for (const schema of schemas) {
    const operation = schema.operation;
    const issues = openAiSchemaIssues(schema.schema, { model: input.model });
    if (issues.length) {
      record(schema.version, false, "failed", operation + " — " + issues.slice(0, 5).join(", "));
      continue;
    }
    // The adapter returns output in the shape of the original schema, so that is the schema it is checked against.
    const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schema.version)).schema;
    for (const streaming of operation === "story" ? [false, true] : [false]) {
      if (unreachable) { record(schema.version, streaming, "not_run", skipped); continue; }
      const verifiedAt = now().toISOString();
      const evidence: SchemaVerificationV2 = {
        version: 2, providerType: "openai", endpointIdentity, model: input.model, routeConfigHash,
        adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming, verifiedAt,
        expiresAt: new Date(Date.parse(verifiedAt) + THIRTY_DAYS_MS).toISOString(),
        providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
      };
      try {
        const result = await callTextProvider(profile, {
          systemPrompt: SYSTEM_PROMPT, input: syntheticRequestInput(operation, schema.version),
          ...(streaming ? { onChunk: () => undefined } : {}),
          responseContract: {
            version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
            schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
            admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
            authority: { kind: "model_verified", providerProfileId: PROFILE_ID, providerType: "openai", endpointIdentity, model: input.model,
              providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
          }
        }, input.transport);
        let validation: ReturnType<typeof validateResponse>;
        try {
          validation = validateResponse(operation, JSON.parse(result.content), original);
        } catch { validation = { ok: false, reason: "not_json" }; }
        const ok = validation.ok && !result.outputLimited && sameModel(result.returnedModel);
        if (ok) records.push(operation === "cast_discovery" ? { ...evidence, castEvidence: true } : evidence);
        record(schema.version, streaming, outcome(ok), `${validation.ok ? "" : `${validation.reason}, `}${usageDetail(result)}${modelDetail(result.returnedModel)}`);
      } catch (error) {
        record(schema.version, streaming, "failed", failureDetail(error));
      }
    }
  }
  return { steps, records };
}
