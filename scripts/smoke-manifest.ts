import { providerBaseUrlSchema } from "../packages/contracts/src/provider-endpoint.js";
import { providerOutputSchemaOperationV2Schema } from "../packages/contracts/src/provider-output-schema.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { runManifestSmoke } from "./lib/manifest-smoke.js";
import { openAiSmokePolicy } from "./lib/structured-output-probe.js";

async function main() {
  const [, , model, ...filter] = process.argv;
  const apiKey = process.env.MANIFEST_API_KEY;
  const baseUrl = providerBaseUrlSchema.parse(process.env.MANIFEST_BASE_URL);
  const streaming = process.env.MANIFEST_STREAMING ?? "true";
  if (!model || !apiKey?.trim() || baseUrl.includes(apiKey) || !["true", "false"].includes(streaming)) {
    throw new Error("Invalid Manifest smoke settings.");
  }
  const operations = filter.length ? [...new Set(filter.map(operation => providerOutputSchemaOperationV2Schema.parse(operation)))]
    : providerOutputSchemaOperationV2Schema.options;
  const schemaPolicy = openAiSmokePolicy(process.env.MANIFEST_SCHEMA_POLICY, operations);
  const policy = createProviderNetworkPolicy({ allowlist: [new URL(baseUrl).hostname] });
  const transport = createProviderTransport({ policy });
  try {
    const result = await runManifestSmoke({
      model, baseUrl, apiKey, profileStreaming: streaming === "true", operations, schemaPolicy, transport,
      report: step => process.stderr.write([
        step.status === "not_run" ? "not run" : step.status, step.name, step.streaming ? "stream" : "whole", step.detail
      ].join(" | ") + "\n")
    });
    process.stdout.write(JSON.stringify(result.records, null, 2) + "\n");
    if (result.steps.some(step => step.status !== "passed")) process.exitCode = 1;
  } finally {
    await transport.close();
  }
}

try {
  await main();
} catch {
  // Validation and transport errors can include untrusted settings. Do not echo them.
  process.stderr.write("Manifest smoke could not run. Set MANIFEST_BASE_URL and MANIFEST_API_KEY, then run "
    + "tsx scripts/smoke-manifest.ts PROVIDER/MODEL [OPERATION ...]. Check MANIFEST_STREAMING and MANIFEST_SCHEMA_POLICY.\n");
  process.exitCode = 1;
}
