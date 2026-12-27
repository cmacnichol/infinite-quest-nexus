import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { dockerCommandForPlatform } from "./ensure-test-database.mjs";
import { discoverIntegrationTestFiles } from "./run-isolated-integration.mjs";

const execute = promisify(execFile);
const USAGE = "Usage: pnpm test:local [--workers=<number>] [tests/unit/... | tests/integration/...]";
const PROJECT_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DOCKER = dockerCommandForPlatform();
const DATABASE_NAME = "infinitequest_test";
const DATABASE_READY_ATTEMPTS = 120;
/** Containers stop, and Docker removes them, after this time even if this process was killed. */
const CONTAINER_LIFETIME = "3h";

/** The same image as `integration-postgres` in compose.test.yaml. */
export const TEST_DATABASE_IMAGE = "pgvector/pgvector:0.8.6-pg18-trixie";

/**
 * Unpacks the working tree from standard input. `tar` stops at the archive's end marker, which can be before the input
 * is closed. Node then fails the copy with "Premature close", so the rest of the input is read too.
 */
export const UNPACK_COMMAND = Object.freeze(["sh", "-c", "tar --extract --touch --file=- && cat >/dev/null"]);

/**
 * Integration files that cannot share the machine with the others: the first rebuilds `dist` while it runs, and the
 * others limit how long one step may take.
 */
export const RUN_APART = Object.freeze([
  "system-archive-e2e.integration.test.ts",
  "history-coverage-context.integration.test.ts",
  "history-protected-facts.integration.test.ts",
]);

/**
 * Integration workers. Each also keeps PostgreSQL busy, so more than six saturate a 16-thread machine, and tests then
 * miss their time limits.
 */
function defaultWorkers(threads) {
  return Math.max(1, Math.min(6, Math.floor(threads * 3 / 8)));
}

export function parseLocalTestArguments(argumentsList, threads = availableParallelism()) {
  const paths = [];
  let workers = defaultWorkers(threads);
  for (const argument of argumentsList) {
    const count = /^--workers=([1-9]\d*)$/u.exec(argument)?.[1];
    const path = argument.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (count) workers = Number(count);
    else if (/^tests\/(?:unit|integration)(?:\/|$)/u.test(path)) paths.push(path);
    else throw new Error(`${USAGE}\nReceived "${argument}".`);
  }
  return { paths, workers };
}

/** Chooses the Vitest runs for the given paths. Without paths, everything runs. */
export function planLocalTestSuites({ paths, workers }, integrationFiles) {
  const suites = [];
  const unitPaths = paths.length === 0 ? ["tests/unit"] : paths.filter((path) => path.startsWith("tests/unit"));
  if (unitPaths.length > 0) {
    // Without a database, twice as many workers fit. The longer timeout only finds hung tests on a busy computer.
    suites.push({ name: "unit", arguments: ["run", `--maxWorkers=${workers * 2}`, "--testTimeout=20000", ...unitPaths] });
  }

  const integrationPaths = paths.length === 0 ? ["tests/integration"] : paths.filter((path) => path.startsWith("tests/integration"));
  const files = integrationFiles.map((file) => `tests/integration/${file}`);
  for (const path of integrationPaths) {
    if (!files.some((file) => file.includes(path))) throw new Error(`No integration test file matches ${path}.`);
  }
  const selected = files.filter((file) => integrationPaths.some((path) => file.includes(path)));
  const apart = RUN_APART.map((file) => `tests/integration/${file}`);
  if (selected.some((file) => !apart.includes(file))) {
    suites.push({
      name: "integration",
      arguments: [
        "run", "--config", "vitest.integration.parallel.config.ts", `--maxWorkers=${workers}`,
        ...apart.map((file) => `--exclude=${file}`), ...integrationPaths,
      ],
    });
  }
  const selectedApart = selected.filter((file) => apart.includes(file));
  if (selectedApart.length > 0) {
    suites.push({
      name: "integration, run apart",
      arguments: ["run", "--config", "vitest.integration.parallel.config.ts", `--maxWorkers=${Math.min(2, workers)}`, ...selectedApart],
    });
  }
  return suites;
}

export function imageVersions(packageJson, lockfile) {
  const pnpm = /^pnpm@([^+]+)/u.exec(JSON.parse(packageJson).packageManager)?.[1];
  const playwright = /^ {2}playwright@(\d[^:]*):/mu.exec(lockfile)?.[1];
  if (!pnpm || !playwright) throw new Error("package.json must pin pnpm, and pnpm-lock.yaml must contain Playwright.");
  return { pnpm, playwright };
}

/** Writes the working tree, with uncommitted and new files, to a Git tree. A temporary index keeps the real one as it is. */
export async function snapshotWorkingTree(root) {
  const directory = await mkdtemp(join(tmpdir(), "iq-local-tests-"));
  try {
    const index = join(directory, "index");
    const git = async (argumentsList, environment = {}) => (await execute("git", argumentsList, {
      cwd: root,
      env: { ...process.env, ...environment },
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    })).stdout.trim();
    // Starting from the real index lets Git skip unchanged files.
    await copyFile(resolve(root, await git(["rev-parse", "--git-path", "index"])), index);
    await git(["add", "--all"], { GIT_INDEX_FILE: index });
    return await git(["write-tree"], { GIT_INDEX_FILE: index });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function finished(child, description) {
  const [code, signal] = await once(child, "close");
  if (code !== 0) throw new Error(`${description} failed (${signal ?? `exit ${code}`}).`);
}

/** Pipes the archive from one process into the other. Fails if either process or the pipe fails. */
export async function copyArchive(archive, unpack) {
  await Promise.all([
    finished(archive, "Reading the working tree"),
    finished(unpack, "Copying the working tree"),
    pipeline(archive.stdout, unpack.stdin),
  ]);
}

export async function runLocalTests(argumentsList = []) {
  const suites = planLocalTestSuites(parseLocalTestArguments(argumentsList), await discoverIntegrationTestFiles(join(PROJECT_ROOT, "tests/integration")));
  const id = randomBytes(4).toString("hex");
  const database = `infinitequest-local-tests-db-${id}`;
  const runner = `infinitequest-local-tests-${id}`;
  const password = randomBytes(16).toString("hex");
  const interrupted = new AbortController();
  const interrupt = () => interrupted.abort(new Error("Interrupted."));
  process.once("SIGINT", interrupt).once("SIGTERM", interrupt);

  const start = (command, commandArguments, stdio) =>
    spawn(command, commandArguments, { cwd: PROJECT_ROOT, stdio, windowsHide: true, signal: interrupted.signal });
  const docker = (description, commandArguments, stdio = ["ignore", "ignore", "inherit"]) =>
    finished(start(DOCKER, commandArguments, stdio), description);
  const say = (message) => process.stdout.write(`[local tests] ${message}\n`);

  const directory = await mkdtemp(join(tmpdir(), "iq-local-tests-"));
  const results = [];
  try {
    say("Preparing the Linux image (the first time takes a few minutes)");
    const versions = imageVersions(
      await readFile(join(PROJECT_ROOT, "package.json"), "utf8"),
      await readFile(join(PROJECT_ROOT, "pnpm-lock.yaml"), "utf8"),
    );
    const imageFile = join(directory, "image");
    // The image needs no files from the repository, so the empty temporary directory is its context.
    await docker("Building the image", [
      "build", "--iidfile", imageFile, "--tag", "infinitequest-local-tests",
      "--build-arg", `PNPM_VERSION=${versions.pnpm}`, "--build-arg", `PLAYWRIGHT_VERSION=${versions.playwright}`,
      "--file", join(PROJECT_ROOT, "scripts/local-tests.Dockerfile"), directory,
    ], ["ignore", "inherit", "inherit"]);
    const image = (await readFile(imageFile, "utf8")).trim();

    say("Starting PostgreSQL");
    // The data is thrown away, so flushing it to disk only costs time. No port is published: runs cannot collide.
    await docker("Starting PostgreSQL", [
      "run", "--detach", "--rm", "--name", database, "--shm-size", "1g",
      "--env", `POSTGRES_DB=${DATABASE_NAME}`, "--env", `POSTGRES_USER=${DATABASE_NAME}`, "--env", `POSTGRES_PASSWORD=${password}`,
      "--entrypoint", "timeout", TEST_DATABASE_IMAGE, CONTAINER_LIFETIME, "docker-entrypoint.sh", "postgres",
      "-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off", "-c", "max_connections=300",
    ]);
    await docker("Starting the test container", [
      "run", "--detach", "--rm", "--init", "--name", runner, "--network", `container:${database}`, image, "sleep", CONTAINER_LIFETIME,
    ]);

    say("Copying the working tree");
    const tree = await snapshotWorkingTree(PROJECT_ROOT);
    const archive = start("git", ["-c", "core.autocrlf=false", "archive", "--format=tar", tree], ["ignore", "pipe", "inherit"]);
    const unpack = start(DOCKER, ["exec", "--interactive", runner, ...UNPACK_COMMAND], ["pipe", "inherit", "inherit"]);
    await copyArchive(archive, unpack);

    say("Installing dependencies and building the web clients");
    await docker("Preparing the code", [
      "exec", runner, "sh", "-c",
      "{ git init --quiet && pnpm install --frozen-lockfile && pnpm build:web:legacy && pnpm build:web:next; } >/tmp/prepare.log 2>&1 || { cat /tmp/prepare.log >&2; exit 1; }",
    ]);
    for (let attempt = 1; ; attempt += 1) {
      // Over TCP, this fails until the image has finished its setup and restarted the server.
      const ready = await docker("Checking PostgreSQL", ["exec", database, "pg_isready", "--quiet", "--host", "127.0.0.1"], "ignore")
        .then(() => true, () => false);
      if (ready) break;
      interrupted.signal.throwIfAborted();
      if (attempt === DATABASE_READY_ATTEMPTS) throw new Error("PostgreSQL did not become ready.");
      await delay(500);
    }

    for (const suite of suites) {
      say(`Running: ${suite.name}`);
      const startedAt = performance.now();
      const failure = await docker(suite.name, [
        "exec",
        "--env", `INFINITEQUEST_TEST_DATABASE_URL=postgresql://${DATABASE_NAME}:${password}@127.0.0.1:5432/${DATABASE_NAME}`,
        "--env", `LOG_LEVEL=${process.env.LOG_LEVEL || "warn"}`,
        "--env", `TEST_SCOPE=${process.env.TEST_SCOPE ?? ""}`,
        runner, "node_modules/.bin/vitest", ...suite.arguments,
      ], ["ignore", "inherit", "inherit"]).then(() => undefined, (error) => error);
      interrupted.signal.throwIfAborted();
      results.push({ name: suite.name, passed: !failure, seconds: Math.round((performance.now() - startedAt) / 1000) });
    }
  } finally {
    process.off("SIGINT", interrupt).off("SIGTERM", interrupt);
    // Not started through `start`, so that an interrupted run still cleans up.
    await execute(DOCKER, ["rm", "--force", "--volumes", runner, database], { windowsHide: true }).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
  for (const { name, passed, seconds } of results) say(`${passed ? "passed" : "FAILED"}  ${name} (${seconds}s)`);
  return results.every(({ passed }) => passed);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    if (!await runLocalTests(process.argv.slice(2))) process.exitCode = 1;
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exitCode = 1;
  }
}
