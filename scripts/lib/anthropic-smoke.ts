import { projectProviderFailureEvidence, providerRejectionMessage } from "../../packages/contracts/src/provider-failure.js";
import { callTextProvider, type ProviderTransport, type TextProviderProfile } from "../../packages/story-engine/src/providers.js";
import {
  anthropicOutputSchemaVersions,
  getProviderOutputSchemaV2,
  originalProviderSchemaVersion,
  type ProviderOutputSchemaOperationV2
} from "../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { SCHEMA_NOT_ENFORCED_CODE } from "../../packages/story-engine/src/provider-response-format.js";
import { syntheticRequestInput, testedSchemaVersions, validateResponse } from "./structured-output-probe.js";

export type AnthropicSmokeStep = Readonly<{
  /** `turn` is a plain turn. Any other name is the schema version that was sent. */
  name: string;
  streaming: boolean;
  ok: boolean;
  /** What the provider reported, or why the step failed. Never the prompt or the response text. */
  detail: string;
}>;

export type AnthropicSmokeResult = Readonly<{ steps: readonly AnthropicSmokeStep[]; records: readonly SchemaVerificationV2[] }>;

export type AnthropicSmokeInput = Readonly<{
  baseUrl: string;
  model: string;
  apiKey: string;
  operations: readonly ProviderOutputSchemaOperationV2[];
  /** The streaming setting of the profile the records are for. It is part of the route configuration a record binds. */
  profileStreaming: boolean;
  transport: ProviderTransport;
  now?: () => Date;
  report?: (step: AnthropicSmokeStep) => void;
}>;

const PROFILE_ID = "00000000-0000-4000-8000-000000000001";
const SYSTEM_PROMPT = "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.";
const THIRTY_DAYS_MS = 30 * 86_400_000;

export function usageDetail(result: Awaited<ReturnType<typeof callTextProvider>>): string {
  const cached = result.usage.cachedInputTokens === undefined ? "" : `, ${result.usage.cachedInputTokens} cached`;
  return `stop reason ${result.finishReason || "missing"}, ${result.usage.inputTokens} input${cached}, ${result.usage.outputTokens} output tokens`
    + (result.usageReported === false ? " (usage not reported)" : "");
}

/** A bounded diagnostic. A provider message can echo input, credentials or private output. */
export function failureDetail(error: unknown): string {
  const source = error && typeof error === "object" ? error as Record<string, unknown> : {};
  const cause = source.cause && typeof source.cause === "object" ? source.cause as Record<string, unknown> : {};
  const failure = projectProviderFailureEvidence(source.providerFailure ?? cause.providerFailure);
  const status = failure?.httpStatus ?? source.statusCode ?? cause.statusCode;
  const code = source.code === SCHEMA_NOT_ENFORCED_CODE ? source.code : source.diagnosticCode ?? source.responseFormatDiagnosticCode ?? cause.diagnosticCode ?? source.code;
  const messages = new Map([
    ["provider_schema_unsupported", "provider_schema_unsupported"],
    ["provider_schema_invalid", "provider_schema_invalid"],
    [SCHEMA_NOT_ENFORCED_CODE, "The server answered without enforcing the schema"],
    ["provider_route_unavailable", "provider_route_unavailable"],
    ["provider_refusal", "provider_refusal"],
    ["provider_account_limit", "Check account credit and spending limits"],
    ["provider_invalid_prompt", "Review the rejected prompt"],
    ["empty_output", "No visible answer. Check the model and chat template"],
    ["provider_request_timeout", "Provider request timed out"],
    ["provider_transport_error", "Provider connection failed"]
  ]);
  const message = cause.message === "A completed Anthropic response breaks a limit of the original schema."
    ? "Answer breaks a limit of the original schema" : typeof code === "string" ? messages.get(code) : undefined;
  const http = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599 ? "HTTP " + status : "";
  const reason = providerRejectionMessage(failure?.rejection);
  const upstream = failure?.upstreamStatus ? "upstream " + failure.upstreamStatus : null;
  return [http, failure?.source === "sse_error" ? "stream error" : null, upstream,
    message ?? (reason ? null : "Provider request or response failed"), reason]
    .filter(Boolean).join(", ");
}

/**
 * Sends real requests to an Anthropic account: a plain turn in each delivery mode, then one schema-bound request for
 * each operation and delivery mode. A schema-bound request that completes and passes the checks Nexus applies gives a
 * verification record for that model, operation and delivery mode.
 */
export async function runAnthropicSmoke(input: AnthropicSmokeInput): Promise<AnthropicSmokeResult> {
  const now = input.now ?? (() => new Date());
  const profile: TextProviderProfile = {
    providerType: "anthropic", baseUrl: input.baseUrl, model: input.model, apiKey: input.apiKey,
    contextWindowTokens: 200_000, maxOutputTokens: 4_096, temperature: 0, requestTimeoutMs: 120_000
  };
  const endpointIdentity = providerEndpointIdentity(input.baseUrl);
  const routeConfigHash = capabilityRouteConfigHash({ streaming: input.profileStreaming, textResponseFormatPolicy: "required" });
  const steps: AnthropicSmokeStep[] = [];
  const records: SchemaVerificationV2[] = [];
  const record = (step: AnthropicSmokeStep) => { steps.push(step); input.report?.(step); };
  // The adapter reports a dated model name as the name that was asked for, so an exact match is expected.
  const sameModel = (returned: string | null | undefined) => returned === input.model;

  for (const streaming of [false, true]) {
    try {
      let chunks = 0;
      const result = await callTextProvider(profile, {
        systemPrompt: "Answer in one short sentence.", input: "Say that the smoke test reached you.",
        ...(streaming ? { onChunk: () => { chunks += 1; } } : {})
      }, input.transport);
      const ok = result.content.length > 0 && !result.outputLimited && sameModel(result.returnedModel) && (!streaming || chunks > 0);
      record({ name: "turn", streaming, ok, detail: `${usageDetail(result)}${streaming ? `, ${chunks} chunks` : ""}${sameModel(result.returnedModel) ? "" : `, returned model ${String(result.returnedModel)}`}` });
    } catch (error) {
      record({ name: "turn", streaming, ok: false, detail: failureDetail(error) });
    }
  }

  // Cast discovery needs its own evidence, which this test does not collect, so only its preferred version is tested.
  const checks = input.operations.flatMap(operation => {
    const versions = anthropicOutputSchemaVersions(operation);
    return (operation === "cast_discovery" ? versions.slice(0, 1) : testedSchemaVersions(operation, versions)).map(schema => ({ operation, schema }));
  });
  for (const { operation, schema } of checks) {
    // The adapter returns output in the shape of the original schema, so that is the schema it is checked against.
    const original = getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(schema.version)).schema;
    for (const streaming of operation === "story" ? [false, true] : [false]) {
      const verifiedAt = now().toISOString();
      const evidence: SchemaVerificationV2 = {
        version: 2, providerType: "anthropic", endpointIdentity, model: input.model, routeConfigHash,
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
            authority: { kind: "model_verified", providerProfileId: PROFILE_ID, providerType: "anthropic", endpointIdentity, model: input.model,
              providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
          }
        }, input.transport);
        let validation: ReturnType<typeof validateResponse>;
        try { validation = validateResponse(operation, JSON.parse(result.content), original, { stringTrackerValues: true }); } catch { validation = { ok: false, reason: "not_json" }; }
        const ok = validation.ok && !result.outputLimited && sameModel(result.returnedModel);
        if (ok) records.push(evidence);
        record({ name: schema.version, streaming, ok, detail: `${validation.ok ? "" : `${validation.reason}, `}${usageDetail(result)}` });
      } catch (error) {
        record({ name: schema.version, streaming, ok: false, detail: failureDetail(error) });
      }
    }
  }
  return { steps, records };
}
