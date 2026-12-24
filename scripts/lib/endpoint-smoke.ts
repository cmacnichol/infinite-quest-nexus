import { chatCompletionsSchema, type ChatCompletions } from "../../packages/contracts/src/chat-completions.js";
import { acceptsSchemasV1, compatibleServerSchema, type CompatibleServer } from "../../packages/contracts/src/compatible-server.js";
import { openAiApiRoot } from "../../packages/contracts/src/provider-endpoint.js";
import { callTextProvider, discoverModels, ProviderHttpError, ProviderModelInventoryError, type ProviderTransport, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import {
  getProviderOutputSchemaV2,
  lmStudioOutputSchemaVersions,
  originalProviderSchemaVersion,
  type ProviderOutputSchemaOperationV2,
  type ProviderOutputSchemaV2
} from "../../packages/contracts/src/provider-output-schema.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import type { SchemaVerification, SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { SCHEMA_NOT_ENFORCED_CODE } from "../../packages/story-engine/src/provider-response-format.js";
import { matchesOpenAiModel } from "../../packages/story-engine/src/providers/text/openai-model.js";
import { failureDetail, usageDetail } from "./anthropic-smoke.js";
import { compatibleOutputSchemaVersions } from "../../services/runtime/src/cast-model-check.js";
import { NAMED_SCHEMA_VERSIONS, syntheticRequestInput, validateResponse } from "./structured-output-probe.js";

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

export type EndpointSmokeResult = Readonly<{ steps: readonly EndpointSmokeStep[]; records: readonly (SchemaVerificationV2 | SchemaVerification)[] }>;

export type EndpointSmokeInput = Readonly<{
  providerType: EndpointSmokeProviderType;
  baseUrl: string;
  model: string;
  /** Sent only when the server needs one. */
  apiKey?: string;
  operations: readonly ProviderOutputSchemaOperationV2[];
  /** The streaming setting of the profile the records are for. It is part of the route configuration a record binds. */
  profileStreaming: boolean;
  chatCompletions?: ChatCompletions;
  /** The server software the profile names. It is part of the route configuration a record binds. */
  compatibleServer?: CompatibleServer | undefined;
  schemaPolicy?: "required" | "auto" | "legacy";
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

/** The versions a schema-bound request tries for an operation, preferred first. */
function schemaVersions(providerType: EndpointSmokeProviderType, operation: ProviderOutputSchemaOperationV2, version?: string): readonly ProviderOutputSchemaV2[] {
  if (providerType === "lmstudio") {
    const preferred = lmStudioOutputSchemaVersions(operation).find(schema => !version || originalProviderSchemaVersion(schema.version) === version)!;
    const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(preferred.version));
    return preferred === original ? [preferred] : [preferred, original];
  }
  return compatibleOutputSchemaVersions(operation, version);
}

export function endpointChatSettings(value: string | undefined): ChatCompletions {
  if (value === undefined) return { preset: "modern" };
  try {
    return chatCompletionsSchema.parse(JSON.parse(value));
  } catch {
    throw new Error("OPENAI_COMPATIBLE_CHAT_SETTINGS must contain a valid Chat preset and optional overrides as JSON.");
  }
}

export function endpointServer(value: string | undefined): CompatibleServer | undefined {
  if (!value) return undefined;
  const server = compatibleServerSchema.safeParse(value);
  if (!server.success) throw new Error(`OPENAI_COMPATIBLE_SERVER must be ${compatibleServerSchema.options.join(" or ")}, or unset.`);
  return server.data;
}

export function endpointSchemaPolicy(value: string | undefined): "required" | "auto" {
  if (value === undefined || value === "required") return "required";
  if (value === "auto") return "auto";
  throw new Error("The endpoint schema policy must be required or auto.");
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
  return probeEndpoint(input);
}

/** The standalone LM Studio verifier shares selection, validation and atomic publication with smoke tests. */
export async function probeEndpointSchemas(input: EndpointSmokeInput, policy: "auto" | "required" | "legacy", includeLegacy = false): Promise<EndpointSmokeResult> {
  return probeEndpoint({ ...input, schemaPolicy: policy }, true, includeLegacy);
}

async function probeEndpoint(input: EndpointSmokeInput, schemaOnly = false, includeLegacy = false): Promise<EndpointSmokeResult> {
  const now = input.now ?? (() => new Date());
  if (input.providerType !== "openai_compatible" && input.chatCompletions) throw new Error("Chat settings require an OpenAI-compatible profile.");
  if (input.providerType !== "openai_compatible" && input.compatibleServer) throw new Error("A server can be named only for an OpenAI-compatible profile.");
  const configuration = {
    streaming: input.profileStreaming, textResponseFormatPolicy: input.schemaPolicy ?? "required",
    ...(input.chatCompletions ? { chatCompletions: chatCompletionsSchema.parse(input.chatCompletions) } : {}),
    ...(input.compatibleServer ? { compatibleServer: input.compatibleServer } : {})
  };
  const profile: TextProviderProfile = {
    configuration,
    providerType: input.providerType, model: input.model,
    baseUrl: input.providerType === "openai_compatible" ? openAiApiRoot(input.baseUrl) : input.baseUrl,
    ...(input.apiKey ? { apiKey: input.apiKey } : {}),
    contextWindowTokens: 32_768, maxOutputTokens: schemaOnly ? 2_048 : 4_096, temperature: 0,
    requestTimeoutMs: input.requestTimeoutMs ?? 600_000,
    // The bytes a new job is written in.
    dialectRevision: CURRENT_TEXT_DIALECT_REVISION
  };
  const endpointIdentity = providerEndpointIdentity(profile.baseUrl);
  const routeConfigHash = capabilityRouteConfigHash(configuration);
  const steps: EndpointSmokeStep[] = [];
  const records: (SchemaVerificationV2 | SchemaVerification)[] = [];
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

  // Automatic campaign work consumes V1 contracts. Authoring uses V2 even on the same profile.
  // Never label a different schema or a partial set of Story delivery modes as verified.
  async function probeV1(operation: SchemaVerification["operation"], modes: readonly boolean[]) {
    const schema = getProviderOutputSchema(operation);
    const successes: SchemaVerification[] = [];
    for (const streaming of modes) {
      const verifiedAt = now().toISOString();
      try {
        let chunks = 0;
        const result = await callTextProvider(profile, {
          systemPrompt: SCHEMA_SYSTEM_PROMPT,
          input: syntheticRequestInput(operation, schema.version),
          ...(streaming ? { onChunk: () => { chunks += 1; } } : {}),
          responseContract: { version: 1, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
            schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
            routeConfigHash, adapterProtocol: "text-schema-adapter-v1", providerRoutingSlugs: [] }
        }, input.transport);
        if (result.schemaNotEnforced || (streaming && !chunks) || result.outputLimited || result.finishReason !== "stop" || !sameModel(result.returnedModel)
          || !validateResponse(operation, JSON.parse(result.content), schema.schema).ok) {
          record(schema.version, streaming, "failed", "V1 response did not qualify");
          return;
        }
        successes.push({ version: 1, providerType: input.providerType, endpointIdentity, model: input.model, routeConfigHash,
          adapterProtocol: "text-schema-adapter-v1", operation, schemaHash: schema.schemaHash, visibleAnswer: true,
          streaming, verifiedAt, expiresAt: new Date(Date.parse(verifiedAt) + THIRTY_DAYS_MS).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects });
      } catch (error) {
        record(schema.version, streaming, "failed", "V1 verification failed. " + failureDetail(error));
        return;
      }
    }
    for (const evidence of successes) {
      records.push(evidence);
      record(schema.version, evidence.streaming, "passed", "verified");
    }
  }

  let stopped = false;
  const skipped = "not sent, because the first story turn failed";
  if (!schemaOnly) {
    try {
      const models = await discoverModels(profile, input.transport);
      const listed = models.find(model => model.id === input.model || model.instanceId === input.model);
      record("models", false, outcome(Boolean(listed)), listed
        ? `${models.length} listed, model ${listed.loaded ? "loaded" : "not loaded"}, context length ${listed.contextLength || "not stated"}`
          + (expectsJson && listed.compatibleServer && listed.compatibleServer !== input.compatibleServer
            ? `, the list names the server ${listed.compatibleServer}: set OPENAI_COMPATIBLE_SERVER=${listed.compatibleServer} if the profile names it` : "")
        : `${models.length} listed, the named model is not among them`);
    } catch (error) {
      record("models", false, "failed", error instanceof ProviderModelInventoryError ? error.message : failureDetail(error));
    }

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
  }

  // Each named version qualifies independently. Only a rejection of a wire form permits a fallback within that version.
  const checks = input.operations.flatMap(operation => (NAMED_SCHEMA_VERSIONS[operation] ?? [undefined]).map(version => ({
      operation, versions: schemaVersions(input.providerType, operation, version)
    })));
  for (const { operation, versions } of checks) {
    const modes = operation === "story" && input.profileStreaming ? [false, true] : [false];
    if (stopped) {
      for (const streaming of modes) record(versions[0]?.version ?? operation, streaming, "not_run", skipped);
      continue;
    }
    // Admission requires one common schema for every mode, including whole
    // repairs. A streamed schema rejection means rechecking the next form in both modes.
    const failures: { version: string; streaming: boolean; detail: string }[] = [];
    for (const schema of versions) {
      const successes: { evidence: SchemaVerificationV2; detail: string }[] = [];
      const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schema.version)).schema;
      let retry = false;
      for (const streaming of modes) {
        const verifiedAt = now().toISOString();
        const evidence: SchemaVerificationV2 = {
          version: 2, providerType: input.providerType, endpointIdentity, model: input.model, routeConfigHash,
          adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming, verifiedAt,
          expiresAt: new Date(Date.parse(verifiedAt) + THIRTY_DAYS_MS).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        };
        let detail: string;
        try {
          let chunks = 0;
          const result = await callTextProvider(profile, {
            systemPrompt: SCHEMA_SYSTEM_PROMPT, input: syntheticRequestInput(operation, schema.version),
            ...(streaming ? { onChunk: () => { chunks += 1; } } : {}),
            responseContract: {
              version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
              schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
              admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
              authority: { kind: "model_verified", providerProfileId: PROFILE_ID, providerType: input.providerType, endpointIdentity, model: input.model,
                providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
            }
          }, input.transport);
          let validation: ReturnType<typeof validateResponse>;
          try { validation = validateResponse(operation, JSON.parse(result.content), original); } catch { validation = { ok: false, reason: "not_json" }; }
          const reason = result.schemaNotEnforced ? "schema_not_enforced" : result.outputLimited ? "output_limit" : streaming && !chunks ? "missing_stream"
            : result.finishReason !== "stop" ? "unexpected_completion" : validation.ok ? "" : validation.reason;
          detail = `${reason ? `${reason}, ` : ""}${usageDetail(result)}${modelDetail(result.returnedModel)}`;
          if (!reason && sameModel(result.returnedModel)) {
            successes.push({ evidence, detail });
            continue;
          }
          // Such a server answers instead of rejecting the form, and may enforce the next one.
          retry = result.schemaNotEnforced === true;
        } catch (error) {
          detail = failureDetail(error);
          // A server may reject an unsupported schema as an invalid request.
          // A bad answer, transport error or rate limit cannot qualify another form.
          const cause = error instanceof Error ? error.cause : undefined;
          const rejected = cause instanceof ProviderHttpError && cause.schemaRejected === true;
          if (rejected) detail += ", schema rejected";
          retry = rejected || (error as { code?: unknown } | null)?.code === SCHEMA_NOT_ENFORCED_CODE;
        }
        failures.push({ version: schema.version, streaming, detail });
        break;
      }
      if (successes.length === modes.length) {
        const automatic = (input.schemaPolicy === "auto" || includeLegacy)
          && (operation === "story" || operation === "choices" || operation === "continuity_review");
        const withoutV1 = automatic && !acceptsSchemasV1(configuration) ? `; no version 1 record for ${input.compatibleServer}` : "";
        const history = failures.map(attempt => `; the server did not pass ${attempt.version} (${attempt.detail})`).join("");
        for (const { evidence, detail } of successes) {
          records.push({ ...evidence, visibleAnswer: true, ...(operation === "cast_discovery" ? { castEvidence: true as const } : {}) });
          record(schema.version, evidence.streaming, "passed", detail + history + withoutV1);
        }
        if (automatic && !withoutV1) {
          await probeV1(operation, modes);
        }
        failures.length = 0;
        break;
      }
      if (!retry) break;
    }
    for (const attempt of failures) record(attempt.version, attempt.streaming, "failed", attempt.detail);
  }
  return { steps, records };
}
