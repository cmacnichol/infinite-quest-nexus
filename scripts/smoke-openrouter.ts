import { castFactPolicySchema } from "../packages/contracts/src/campaign-cast-discovery.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { runOpenRouterSmoke } from "./lib/openrouter-smoke.js";

const [, , model, route, markerModel, automaticModel, ...extra] = process.argv;
const apiKey = process.env.OPENROUTER_API_KEY;
const policy = castFactPolicySchema.safeParse(process.env.OPENROUTER_CAST_POLICY ?? "strict");
if (!apiKey || !model || !route || !markerModel || !automaticModel || extra.length || !policy.success) {
  process.stderr.write("Set OPENROUTER_API_KEY and optionally OPENROUTER_CAST_POLICY (strict, sentence_v2 or outfit_v3).\n"
    + "Usage: tsx scripts/smoke-openrouter.ts MODEL ROUTE MARKER_MODEL AUTOMATIC_MODEL\n");
  process.exitCode = 1;
} else {
  const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: ["openrouter.ai"] }) });
  const label = { passed: "ok  ", failed: "FAIL", not_run: "skip" } as const;
  try {
    const result = await runOpenRouterSmoke({
      apiKey, model, route, markerModel, automaticModel, transport, castPolicy: policy.data,
      report: step => process.stderr.write(`${label[step.status]} ${step.name} ${step.streaming ? "stream" : "nonstream"}: ${step.detail}\n`)
    });
    process.stdout.write(`${JSON.stringify(result.records, null, 2)}\n`);
    if (result.steps.some(step => step.status !== "passed")) process.exitCode = 1;
  } catch {
    process.stderr.write("OpenRouter smoke run failed. Check the model IDs, provider route and environment settings.\n");
    process.exitCode = 1;
  } finally {
    await transport.close();
  }
}
