import { callTextProvider, createProviderTransport, type TextProviderProfile } from "../packages/story-engine/src/providers.js";
import { getProviderOutputSchema } from "../packages/story-engine/src/provider-output-schema.js";
import { lmStudioOutputSchemaVersions, providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationRecord } from "../services/runtime/src/provider-schema-verification.js";
import type { SchemaVerificationV2 } from "../packages/contracts/src/text-response-format.js";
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
const providerProfileId = "00000000-0000-4000-8000-000000000001";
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
    const schemas = lmStudioOutputSchemaVersions(operation);
    const deliveryModes = operation === "story" ? [true, false] : [false];
    let qualified = false;
    for (const schema of schemas) {
      let qualifiedModes = 0;
      for (const streaming of deliveryModes) {
        const verifiedAt = new Date().toISOString();
        const evidence: SchemaVerificationV2 = { version: 2, providerType: "lmstudio", endpointIdentity, model, routeConfigHash,
          adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming, verifiedAt,
          expiresAt: new Date(Date.parse(verifiedAt) + 30 * 86_400_000).toISOString(),
          providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects };
        try {
          const result = await callTextProvider(profile, {
            systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.",
            input: syntheticRequestInput(operation, schema.version),
            ...(streaming ? { onChunk: () => undefined } : {}),
            responseContract: {
              version: 2, mode: "json_schema", operation, streaming, forbidFormatFallback: true,
              schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
              admission: { mode: "json_schema", basis: "model_verified", verification: { ...evidence, providerRoutingSlugs: [] } },
              authority: { kind: "model_verified", providerProfileId, providerType: "lmstudio", endpointIdentity, model,
                providerConfigurationHash: routeConfigHash, routeConfigHash, verificationRegistryHash: "0".repeat(64) }
            }
          }, transport);
          const validation = validateResponse(operation, JSON.parse(result.content), schema.schema);
          if (!validation.ok || result.finishReason !== "stop" || result.returnedModel !== model) {
            process.stderr.write(`${schema.version} ${streaming ? "stream" : "nonstream"}: ${validation.ok ? "unexpected_completion" : validation.reason}\n`);
            continue;
          }
          qualifiedModes += 1;
          records.push(evidence);
          // An identical schema hash also qualifies the v1 invocation contract.
          if (legacy && legacy.schemaHash === schema.schemaHash && legacy.operation === operation) {
            records.push({ ...evidence, version: 1, operation: legacy.operation, adapterProtocol: "text-schema-adapter-v1" });
          }
          process.stderr.write(`${schema.version} ${streaming ? "stream" : "nonstream"}: verified\n`);
        } catch (error) {
          const code = typeof error === "object" && error && "diagnosticCode" in error && error.diagnosticCode
            ? error.diagnosticCode : "schema_request_or_response_failed";
          process.stderr.write(`${schema.version} ${streaming ? "stream" : "nonstream"}: ${code}\n`);
        }
      }
      if (qualifiedModes === deliveryModes.length) {
        qualified = true;
        break;
      }
    }
    if (!qualified) failures += 1;
    for (const streaming of deliveryModes) {
      if (legacy && !records.some(record => record.version === 1 && record.operation === operation && record.streaming === streaming)) {
        const verifiedAt = new Date().toISOString();
        try {
          const result = await callTextProvider(profile, {
            systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.",
            input: syntheticRequestInput(operation, legacy.version),
            ...(streaming ? { onChunk: () => undefined } : {}),
            responseContract: { version: 1, mode: "json_schema", operation: legacy.operation, streaming, forbidFormatFallback: true,
              schemaVersion: legacy.version, schemaHash: legacy.schemaHash, schemaName: legacy.name, schema: legacy.schema,
              routeConfigHash, adapterProtocol: "text-schema-adapter-v1", providerRoutingSlugs: [] }
          }, transport);
          if (result.finishReason !== "stop" || result.returnedModel !== model || !validateResponse(operation, JSON.parse(result.content), legacy.schema).ok) {
            throw new Error("The v1 response did not qualify.");
          }
          records.push({ version: 1, providerType: "lmstudio", endpointIdentity, model, routeConfigHash,
            adapterProtocol: "text-schema-adapter-v1", operation: legacy.operation, schemaHash: legacy.schemaHash,
            streaming, verifiedAt, expiresAt: new Date(Date.parse(verifiedAt) + 30 * 86_400_000).toISOString(),
            providerRoutingSlugs: [], nativeOpenTrackerObjects: legacy.requiresOpenTrackerObjects });
          process.stderr.write(`${legacy.version} ${streaming ? "stream" : "nonstream"}: verified\n`);
        } catch {
          process.stderr.write(`${legacy.version} ${streaming ? "stream" : "nonstream"}: verification_failed\n`);
          failures += 1;
        }
      }
    }
  }
} finally {
  await transport.close();
}
process.stdout.write(`${JSON.stringify(records, null, 2)}\n`);
if (failures) process.exitCode = 1;
