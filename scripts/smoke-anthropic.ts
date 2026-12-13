import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { runAnthropicSmoke } from "./lib/anthropic-smoke.js";

const [, , model, ...filter] = process.argv;
const apiKey = process.env.ANTHROPIC_API_KEY;
if (!model || !apiKey) {
  throw new Error("Usage: ANTHROPIC_API_KEY=... tsx scripts/smoke-anthropic.ts MODEL [OPERATION ...]");
}
const baseUrl = process.env.ANTHROPIC_BASE_URL ?? "https://api.anthropic.com";
const url = new URL(baseUrl);
if (url.username || url.password || url.search || url.hash || url.protocol !== "https:") {
  throw new Error("Use an HTTPS Anthropic base URL without credentials, query or fragment.");
}
const operations = filter.length ? filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation))
  : providerOutputSchemaOperationV2Schema.options;
const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [url.hostname] }) });
try {
  const result = await runAnthropicSmoke({
    baseUrl, model, apiKey, operations, transport,
    // A record binds the streaming setting of the profile it is for.
    profileStreaming: process.env.ANTHROPIC_STREAMING !== "false",
    report: step => process.stderr.write(`${step.ok ? "ok  " : "FAIL"} ${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.detail}\n`)
  });
  process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
  if (result.steps.some(step => !step.ok)) process.exitCode = 1;
} finally {
  await transport.close();
}
