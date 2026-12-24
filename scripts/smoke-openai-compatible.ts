import { openAiSmokePolicy } from "./lib/structured-output-probe.js";
import { providerBaseUrlSchema } from "../packages/contracts/src/provider-endpoint.js";
import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { endpointChatSettings, endpointSchemaPolicy, endpointServer, runEndpointSmoke } from "./lib/endpoint-smoke.js";

const [, , baseUrl, model, ...filter] = process.argv;
if (!baseUrl || !model) {
  throw new Error("Usage: tsx scripts/smoke-openai-compatible.ts BASE_URL MODEL [OPERATION ... | none]");
}
const url = new URL(providerBaseUrlSchema.parse(baseUrl));
// `none` sends no schema-bound request.
const operations = filter.length === 1 && filter[0] === "none" ? []
  : filter.length ? filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation))
  : providerOutputSchemaOperationV2Schema.options;
const policy = process.env.OPENAI_COMPATIBLE_SCHEMA_POLICY;
const schemaPolicy = policy === "legacy" ? openAiSmokePolicy(policy, operations) : endpointSchemaPolicy(policy);
const chatCompletions = endpointChatSettings(process.env.OPENAI_COMPATIBLE_CHAT_SETTINGS);
const compatibleServer = endpointServer(process.env.OPENAI_COMPATIBLE_SERVER);
const apiKey = process.env.OPENAI_COMPATIBLE_API_KEY;
// The person names the server, so its address is allowed even when it is a private one.
const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [url.hostname] }) });
const label = { passed: "ok  ", failed: "FAIL", not_run: "skip" } as const;
try {
  const result = await runEndpointSmoke({
    providerType: "openai_compatible", baseUrl, model, operations, transport, chatCompletions, compatibleServer,
    ...(apiKey ? { apiKey } : {}),
    // A record binds the streaming setting of the profile it is for.
    schemaPolicy,
    profileStreaming: process.env.OPENAI_COMPATIBLE_STREAMING !== "false",
    report: step => process.stderr.write(`${label[step.status]} ${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.detail}\n`)
  });
  process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
  if (result.steps.some(step => step.status !== "passed")) process.exitCode = 1;
} finally {
  await transport.close();
}
