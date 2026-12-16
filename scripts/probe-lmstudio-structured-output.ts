import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import { endpointSchemaPolicy, probeEndpointSchemas } from "./lib/endpoint-smoke.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";

const [, , baseUrl, model, ...filter] = process.argv;
if (!baseUrl || !model) throw new Error("Usage: tsx scripts/probe-lmstudio-structured-output.ts BASE_URL MODEL [OPERATION ...]");
const url = new URL(baseUrl);
if (url.username || url.password || url.search || url.hash || !["http:", "https:"].includes(url.protocol)) {
  throw new Error("Use an HTTP(S) LM Studio base URL without credentials, query or fragment.");
}
const operations = filter.length ? filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation))
  : providerOutputSchemaOperationV2Schema.options;
const policy = endpointSchemaPolicy(process.env.LM_STUDIO_SCHEMA_POLICY);
const apiKey = process.env.LM_STUDIO_API_KEY;
const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [url.hostname] }) });
try {
  const result = await probeEndpointSchemas({
    providerType: "lmstudio", baseUrl, model, operations,
    profileStreaming: process.env.LM_STUDIO_STREAMING !== "false",
    ...(apiKey ? { apiKey } : {}), requestTimeoutMs: 90_000, transport,
    report: step => process.stderr.write(`${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.status} ${step.detail}\n`)
  }, policy, process.env.LM_STUDIO_INCLUDE_LEGACY_SCHEMA === "true");
  process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
  if (result.steps.some(step => step.status !== "passed")) process.exitCode = 1;
} finally {
  await transport.close();
}
