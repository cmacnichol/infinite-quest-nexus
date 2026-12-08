import { readFile, writeFile } from "node:fs/promises";
import { discoverIntegrationTestFiles } from "./run-isolated-integration.mjs";

// Usage: node scripts/merge-integration-timings.mjs <downloaded integration-timings.json> [...]
const target = "tests/integration/timings.json";
const inputs = process.argv.slice(2);
if (inputs.length === 0) throw new Error("Pass the integration-timings.json file from each CI shard.");

const merged = {};
for (const path of [target, ...inputs]) Object.assign(merged, JSON.parse(await readFile(path, "utf8")));
const files = (await discoverIntegrationTestFiles()).filter((file) => merged[file] > 0);
await writeFile(target, `${JSON.stringify(Object.fromEntries(files.map((file) => [file, merged[file]])), null, 2)}\n`, "utf8");
