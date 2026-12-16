import { openAiSmokePolicy } from "./lib/structured-output-probe.js";
import { providerBaseUrlSchema } from "../packages/contracts/src/provider-endpoint.js";
import { randomBytes } from "node:crypto";
import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { runOpenAiSmoke } from "./lib/openai-smoke.js";

const [, , model, ...filter] = process.argv;
const apiKey = process.env.OPENAI_API_KEY;
if (!model || !apiKey) {
  throw new Error("Usage: OPENAI_API_KEY=... tsx scripts/smoke-openai.ts MODEL [OPERATION ...]");
}
const baseUrl = process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
const url = new URL(providerBaseUrlSchema.parse(baseUrl));
if (url.protocol !== "https:") {
  throw new Error("Use an HTTPS OpenAI base URL without credentials, query or fragment.");
}
const operations = filter.length ? filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation))
  : providerOutputSchemaOperationV2Schema.options;
const schemaPolicy = openAiSmokePolicy(process.env.OPENAI_SCHEMA_POLICY, operations);
const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [url.hostname] }) });
const label = { passed: "ok  ", failed: "FAIL", not_run: "skip" } as const;
try {
  const result = await runOpenAiSmoke({
    baseUrl, model, apiKey, operations, transport, schemaPolicy,
    ...(process.env.OPENAI_REASONING_EFFORT === undefined ? {} : { reasoningEffort: process.env.OPENAI_REASONING_EFFORT }),
    // A record binds the streaming setting of the profile it is for.
    profileStreaming: process.env.OPENAI_STREAMING !== "false",
    // The same 64 hexadecimal characters Nexus sends for a campaign, new for each run.
    promptCacheKey: randomBytes(32).toString("hex"),
    report: step => process.stderr.write(`${label[step.status]} ${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.detail}\n`)
  });
  process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
  if (result.steps.some(step => step.status !== "passed")) process.exitCode = 1;
} finally {
  await transport.close();
}
