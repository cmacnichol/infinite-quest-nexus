import { callTextProvider, createProviderTransport, type TextProviderProfile } from "../packages/story-engine/src/providers.js";
import { getProviderOutputSchema } from "../packages/story-engine/src/provider-output-schema.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationRecord } from "../services/runtime/src/provider-schema-verification.js";
import { probeEndpointSchemas } from "./lib/endpoint-smoke.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../packages/contracts/src/provider-capability-identity.js";
import { syntheticRequestInput, validateResponse } from "./lib/structured-output-probe.js";

const [, , baseUrl, model, ...filter] = process.argv;
if (!baseUrl || !model) throw new Error("Usage: tsx scripts/probe-lmstudio-structured-output.ts BASE_URL MODEL [OPERATION ...]");
const url = new URL(baseUrl);
if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) {
  throw new Error("Use an HTTP(S) LM Studio base URL without credentials, query or fragment.");
}
const operations = filter.length ? filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation))
  : providerOutputSchemaOperationV2Schema.options;
const profile: TextProviderProfile = {
  providerType: "lmstudio", baseUrl, model, contextWindowTokens: 32768, maxOutputTokens: 2048,
  temperature: 0, requestTimeoutMs: 90_000,
  ...(process.env.LM_STUDIO_API_KEY ? { apiKey: process.env.LM_STUDIO_API_KEY } : {})
};
const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [url.hostname] }) });
const endpointIdentity = providerEndpointIdentity(baseUrl);
const policy = process.env.LM_STUDIO_SCHEMA_POLICY ?? "required";
if (policy !== "required" && policy !== "auto") throw new Error("LM_STUDIO_SCHEMA_POLICY must be required or auto.");
const includeV1 = policy === "auto" || process.env.LM_STUDIO_INCLUDE_LEGACY_SCHEMA === "true";
const routeConfigHash = capabilityRouteConfigHash({ streaming: process.env.LM_STUDIO_STREAMING !== "false", textResponseFormatPolicy: policy });
const records: SchemaVerificationRecord[] = [];
let failures = 0;
try {
  for (const operation of operations) {
    const legacy = includeV1 && (operation === "story" || operation === "choices" || operation === "continuity_review")
      ? getProviderOutputSchema(operation) : null;
    const profileStreaming = process.env.LM_STUDIO_STREAMING !== "false";
    const deliveryModes = operation === "story" && profileStreaming ? [false, true] : [false];
    const result = await probeEndpointSchemas({
      providerType: "lmstudio", baseUrl, model, operations: [operation], profileStreaming,
      ...(profile.apiKey ? { apiKey: profile.apiKey } : {}), requestTimeoutMs: 90_000, transport
    }, policy);
    for (const step of result.steps) {
      process.stderr.write(`${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.status} ${step.detail}\n`);
    }
    if (!result.records.length) {
      failures += 1;
      continue;
    }
    for (const evidence of result.records) {
      records.push(evidence);
      if (legacy && legacy.schemaHash === evidence.schemaHash && legacy.operation === operation) {
        records.push({ ...evidence, version: 1, operation: legacy.operation, adapterProtocol: "text-schema-adapter-v1" });
      }
    }
    const legacyRecords: SchemaVerificationRecord[] = [];
    for (const streaming of deliveryModes) {
      if (legacy && !records.some(record => record.version === 1 && record.operation === operation && record.streaming === streaming)) {
        const verifiedAt = new Date().toISOString();
        try {
          let chunks = 0;
          const result = await callTextProvider(profile, {
            systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.",
            input: syntheticRequestInput(operation, legacy.version),
            ...(streaming ? { onChunk: () => { chunks += 1; } } : {}),
            responseContract: { version: 1, mode: "json_schema", operation: legacy.operation, streaming, forbidFormatFallback: true,
              schemaVersion: legacy.version, schemaHash: legacy.schemaHash, schemaName: legacy.name, schema: legacy.schema,
              routeConfigHash, adapterProtocol: "text-schema-adapter-v1", providerRoutingSlugs: [] }
          }, transport);
          if ((streaming && !chunks) || result.outputLimited || result.finishReason !== "stop" || result.returnedModel !== model || !validateResponse(operation, JSON.parse(result.content), legacy.schema).ok) {
            throw new Error("The v1 response did not qualify.");
          }
          legacyRecords.push({ version: 1, providerType: "lmstudio", endpointIdentity, model, routeConfigHash,
            adapterProtocol: "text-schema-adapter-v1", operation: legacy.operation, schemaHash: legacy.schemaHash,
            streaming, verifiedAt, expiresAt: new Date(Date.parse(verifiedAt) + 30 * 86_400_000).toISOString(),
            providerRoutingSlugs: [], nativeOpenTrackerObjects: legacy.requiresOpenTrackerObjects });
          process.stderr.write(`${legacy.version} ${streaming ? "stream" : "nonstream"}: verified\n`);
        } catch {
          process.stderr.write(`${legacy.version} ${streaming ? "stream" : "nonstream"}: verification_failed\n`);
          failures += 1;
          break;
        }
      }
    }
    if (legacyRecords.length === deliveryModes.length) records.push(...legacyRecords);
  }
} finally {
  await transport.close();
}
process.stdout.write(`${JSON.stringify(records.map(record => ({ ...record, visibleAnswer: true })), null, 2)}\n`);
if (failures) process.exitCode = 1;
