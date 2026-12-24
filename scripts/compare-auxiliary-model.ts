import { mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { adoptRuntimeLoggerSettings } from "../packages/logger/src/index.js";
import { createProviderNetworkPolicy } from "../packages/security/src/provider-network-policy.js";
import { createProviderTransport } from "../packages/story-engine/src/providers.js";
import { COMPARISON_USAGE, createDirectTransport, createNexusTransport, formatReport, parseComparisonOptions, runComparison, type ComparisonOptions } from "./lib/auxiliary-comparison.js";

// Compares a small model with the story model on made-up requests. It reads and changes no campaign. See docs/installation/provider-configuration.md.
const log = (line: string) => process.stderr.write(`${new Date().toTimeString().slice(0, 8)} ${line}\n`);

function connect({ connection, timeoutMs }: ComparisonOptions) {
  if (connection.kind === "nexus") return createNexusTransport({ url: connection.url, profileId: connection.profileId, timeoutMs, onWait: (seconds) => log(`Nexus accepts no more requests for ${seconds} s. Waiting.`) });
  // The person names the server, so its address is allowed even when it is a private one.
  const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [new URL(connection.baseUrl).hostname] }) });
  return { ...createDirectTransport({ ...connection, timeoutMs, transport }), close: () => transport.close() };
}

async function main(args: readonly string[]): Promise<void> {
  if (args.includes("--help")) { process.stdout.write(`${COMPARISON_USAGE}\n`); return; }
  const options = parseComparisonOptions(args, process.env), output = options.output ? resolve(options.output) : null, connection = connect(options);
  // The application's own log lines would mix with the table.
  adoptRuntimeLoggerSettings({ logLevel: "silent" });
  if (output) await mkdir(dirname(output), { recursive: true });
  try {
    const report = await runComparison({ options, transport: connection, log, save: async (partial) => { if (output) await writeFile(output, `${JSON.stringify(partial, null, 2)}\n`, "utf8"); } });
    process.stdout.write(`${formatReport(report)}\n`);
    if (report.samples.every((sample) => sample.outcome === "failed") && !report.cache.some((row) => row.outcome !== "failed")) process.exitCode = 1;
  } finally { await connection.close(); }
}

main(process.argv.slice(2)).catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n\n${COMPARISON_USAGE}\n`);
  process.exitCode = 1;
});
