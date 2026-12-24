import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { vitestCommand } from "./node-tool-command.mjs";

const INTEGRATION_ROOT = resolve("tests/integration");
const TIMINGS_FILE = resolve(INTEGRATION_ROOT, "timings.json");
const TIMINGS_OUTPUT = resolve("test-results/integration-timings.json");

export async function discoverIntegrationTestFiles(root = INTEGRATION_ROOT) {
  const files = [];

  async function visit(directory) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const path = resolve(directory, entry.name);
      if (entry.isDirectory()) {
        await visit(path);
      } else if (entry.isFile() && entry.name.endsWith(".integration.test.ts")) {
        files.push(relative(root, path).split(sep).join("/"));
      }
    }
  }

  await visit(root);
  return files.sort((left, right) => left.localeCompare(right, "en-US"));
}

export function integrationTestCommand(testFile) {
  return vitestCommand([
    "run",
    "--config",
    "vitest.integration.config.ts",
    testFile,
  ]);
}

export function parseShardArgument(argumentsList) {
  if (argumentsList.length === 0) return { index: 1, total: 1 };
  const match = /^--shard=(\d+)\/(\d+)$/u.exec(argumentsList[0]);
  const index = Number(match?.[1]);
  const total = Number(match?.[2]);
  if (argumentsList.length > 1 || !match || index < 1 || index > total) {
    throw new Error(`Expected --shard=<index>/<total> with 1 <= index <= total; received "${argumentsList.join(" ")}".`);
  }
  return { index, total };
}

const byName = (left, right) => left.localeCompare(right, "en-US");

/** Files without a timing get the median weight. */
export function orderSlowestFirst(files, timings) {
  const known = files.map((file) => timings[file]).filter((seconds) => seconds > 0).sort((left, right) => left - right);
  const fallback = known[Math.floor((known.length - 1) / 2)] ?? 1;
  return files
    .map((file) => ({ file, weight: timings[file] > 0 ? timings[file] : fallback }))
    .sort((left, right) => right.weight - left.weight || byName(left.file, right.file));
}

/** Assigns the slowest files first, each to the least-loaded shard. */
export function selectShard(files, timings, { index, total }) {
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] }));
  for (const { file, weight } of orderSlowestFirst(files, timings)) {
    const lightest = shards.reduce((best, shard) => (shard.load < best.load ? shard : best));
    lightest.load += weight;
    lightest.files.push(file);
  }
  return shards[index - 1].files.sort(byName);
}

/** Runs every file even after a failure, so one CI run reports all broken files. */
export async function runIntegrationFiles(files, runFile) {
  const timings = {};
  const failures = [];
  for (const [index, file] of files.entries()) {
    process.stdout.write(`[integration ${index + 1}/${files.length}] tests/integration/${file}\n`);
    const startedAt = performance.now();
    try {
      await runFile(file);
    } catch (error) {
      failures.push({ file, error });
    }
    timings[file] = Math.max(0.1, Math.round((performance.now() - startedAt) / 100) / 10);
  }
  return { failures, timings };
}

function run(command, argumentsList) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(command, argumentsList, {
      stdio: "inherit",
      env: process.env,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolvePromise();
      else reject(new Error(
        `isolated integration test failed for ${argumentsList.at(-1)} (${signal ?? `exit ${code ?? "unknown"}`})`,
      ));
    });
  });
}

export async function runIsolatedIntegrationSuite(argumentsList = []) {
  const shard = parseShardArgument(argumentsList);
  const discovered = await discoverIntegrationTestFiles();
  if (discovered.length === 0) {
    throw new Error("No integration test files were discovered.");
  }
  const files = selectShard(discovered, JSON.parse(await readFile(TIMINGS_FILE, "utf8")), shard);
  if (files.length === 0) {
    throw new Error(`Shard ${shard.index}/${shard.total} has no integration test files.`);
  }

  // Info-level job logs bury test output; set LOG_LEVEL to see them.
  process.env.LOG_LEVEL ||= "warn";
  const { failures, timings } = await runIntegrationFiles(files, (file) => {
    const command = integrationTestCommand(`tests/integration/${file}`);
    return run(command.executable, command.arguments);
  });

  await mkdir(dirname(TIMINGS_OUTPUT), { recursive: true });
  await writeFile(TIMINGS_OUTPUT, `${JSON.stringify(timings, null, 2)}\n`, "utf8");
  if (failures.length > 0) {
    throw new Error(`${failures.length} of ${files.length} integration files failed:\n${failures.map(({ error }) => `- ${error.message}`).join("\n")}`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runIsolatedIntegrationSuite(process.argv.slice(2));
}
