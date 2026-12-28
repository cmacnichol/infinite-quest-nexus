// Starts, uses and removes a separate Compose installation. Only for checks: see check-container-image.mjs and restore-drill.mjs.
import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPOSITORY = resolve(fileURLToPath(new URL("../..", import.meta.url)));
export const POSTGRES_IMAGE = "pgvector/pgvector:0.8.6-pg18-trixie";
const COMPOSE_FILES = [join(REPOSITORY, "compose.yaml"), join(REPOSITORY, "scripts/installation/compose.yaml")];

/** A problem that the message explains. The programs print it without a stack trace. */
export class CheckError extends Error {}

export const print = (text) => { process.stdout.write(`${text}\n`); };
const printError = (text) => { process.stderr.write(`${text}\n`); };

export function runProcess(command, args, { cwd, env = process.env, input, timeoutMs = 300_000 } = {}) {
  return new Promise((done, reject) => {
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    let errors = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.setEncoding("utf8").on("data", (text) => { output += text; });
    child.stderr.setEncoding("utf8").on("data", (text) => { errors += text; });
    child.once("error", (error) => { clearTimeout(timer); reject(new CheckError(`${command} could not be started: ${error.message}`)); });
    child.once("close", (code) => { clearTimeout(timer); done({ code: code ?? 1, output, errors }); });
    child.stdin.on("error", () => {});
    child.stdin.end(input ?? "");
  });
}

export async function docker(args, options) {
  const result = await runProcess("docker", args, options);
  if (result.code !== 0) throw new CheckError(`docker ${args[0]} failed: ${(result.errors || result.output).trim().slice(-2_000)}`);
  return result.output.trim();
}

/** Compose reads these names. Values in the caller's shell or .env must never reach a check. */
export async function composeVariableNames() {
  const text = (await Promise.all(COMPOSE_FILES.map((file) => readFile(file, "utf8")))).join("\n");
  return new Set([...text.matchAll(/\$\{([A-Z0-9_]+)/gu)].map((match) => match[1]));
}

async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => server.once("error", reject).listen(0, "127.0.0.1", done));
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  return port;
}

/** A range for one installation. It is always set explicitly: a range that Docker chooses can hide a LAN server from containers. */
const randomSubnet = () => `10.213.${randomInt(1, 255)}.0/28`;
const SUBNET_ATTEMPTS = 10;

/**
 * Runs a Compose command, and again with another range while Docker says that the chosen one is in use. Docker then created no
 * network, so the range can still change. The range that works stays in env for the later commands of the installation.
 */
async function runWithFreeSubnet(run, args, options) {
  const tried = new Set([options.env.INSTALLATION_SUBNET]);
  let result = await run("docker", args, options);
  while (result.code !== 0 && result.errors.includes("Pool overlaps") && tried.size < SUBNET_ATTEMPTS) {
    let subnet = randomSubnet();
    while (tried.has(subnet)) subnet = randomSubnet();
    tried.add(subnet);
    options.env.INSTALLATION_SUBNET = subnet;
    result = await run("docker", args, options);
  }
  return result;
}

export async function createInstallation({ project, image, credentialKey = randomBytes(32).toString("hex"), role = "all", isolated = false, savedSettings = false, run = runProcess }) {
  const folder = await mkdtemp(join(tmpdir(), "nexus-installation-"));
  const emptyEnvFile = join(folder, "empty.env");
  await writeFile(emptyEnvFile, "");
  const password = randomBytes(24).toString("hex");
  const port = await freePort();
  const hidden = await composeVariableNames();
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !hidden.has(name) && !name.startsWith("COMPOSE_"))),
    POSTGRES_PASSWORD: password,
    CREDENTIAL_ENCRYPTION_KEY: credentialKey,
    APP_PORT: String(port),
    PROVIDER_NETWORK_ALLOWLIST: "stand-in-provider",
    // With this mode, the first start saves the installation settings in the database and uses them from there.
    ...(savedSettings ? { INSTANCE_SETTINGS_ACCESS_MODE: "local-single-user" } : {}),
    INSTALLATION_IMAGE: image,
    INSTALLATION_ROLE: role,
    INSTALLATION_ISOLATED: String(isolated),
    INSTALLATION_SUBNET: randomSubnet()
  };
  const secrets = [password, credentialKey];
  const redact = (text) => secrets.reduce((result, secret) => secret ? result.replaceAll(secret, "[hidden]") : result, text);
  const composeArguments = ["compose", "-p", project, "--project-directory", REPOSITORY, "--env-file", emptyEnvFile, ...COMPOSE_FILES.flatMap((file) => ["-f", file])];

  async function tryCompose(args, options = {}) {
    const result = await runWithFreeSubnet(run, [...composeArguments, ...args], { ...options, env });
    return { ...result, output: redact(result.output), errors: redact(result.errors) };
  }
  async function compose(args, options) {
    const result = await tryCompose(args, options);
    if (result.code !== 0) throw new CheckError(`docker compose ${args[0]} failed: ${(result.errors || result.output).trim().slice(-2_000)}`);
    return result.output.trim();
  }

  return {
    project, compose, tryCompose, redact,
    baseUrl: `http://127.0.0.1:${port}`,
    addSecret: (secret) => { secrets.push(secret); },
    volume: (name) => `${project}_${name}`,
    sql: (statement) => compose(["exec", "-T", "postgres", "psql", "-U", "infinitequest", "-d", "infinitequest", "-v", "ON_ERROR_STOP=1", "-AtX"], { input: statement }),
    logs: async () => {
      const { output, errors } = await tryCompose(["--profile", "stand-in", "logs", "--no-color", "--tail", "300"], { timeoutMs: 60_000 });
      return `${output}\n${errors}`;
    },
    remove: async () => {
      await compose(["--profile", "stand-in", "down", "--volumes", "--remove-orphans", "--timeout", "20"]);
      await rm(folder, { recursive: true, force: true });
    }
  };
}

export async function request(baseUrl, path, { method = "GET", body } = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000)
  });
  const text = await response.text();
  if (!response.ok) throw new CheckError(`${method} ${path} answered ${response.status}: ${text.slice(0, 500)}`);
  return JSON.parse(text);
}

async function waitFor(what, attempt, timeoutMs = 90_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const value = await attempt();
    if (value) return value;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new CheckError(`${what} took longer than ${timeoutMs / 1000} seconds.`);
}

/** The invented world, action and turn. */
const readStory = async () => JSON.parse(await readFile(join(REPOSITORY, "tests/fixtures/installation/story.json"), "utf8"));

/** Creates a provider, a world and a campaign, and plays one turn through the worker. */
export async function playFirstTurn(baseUrl, { apiKey } = {}) {
  const story = await readStory();
  const provider = await request(baseUrl, "/api/v1/providers", { method: "POST", body: {
    name: "Stand-in story model", providerType: "openai_compatible", providerRole: "text", baseUrl: "http://stand-in-provider:8081/v1",
    defaultModel: "stand-in", isDefault: true, configuration: { textResponseFormatPolicy: "legacy" }, ...(apiKey ? { apiKey } : {})
  } });
  const world = await request(baseUrl, "/api/v1/worlds", { method: "POST", body: story.world });
  const version = await request(baseUrl, `/api/v1/worlds/${world.id}/publish`, { method: "POST", body: { expectedRevision: 1 } });
  const campaign = await request(baseUrl, "/api/v1/campaigns", { method: "POST", body: { worldVersionId: version.worldVersionId ?? version.id, title: story.campaignTitle, characterTracking: "off" } });
  const job = await request(baseUrl, `/api/v1/campaigns/${campaign.id}/generations`, { method: "POST", body: {
    action: story.action, idempotencyKey: `check-${randomBytes(8).toString("hex")}`, providerProfileId: provider.id
  } });
  await waitFor("The turn", async () => {
    const state = await request(baseUrl, `/api/v1/generation-jobs/${job.id}`);
    if (["failed", "cancelled", "recoverable"].includes(state.status)) throw new CheckError(`The turn ended as ${state.status}: ${state.errorMessage ?? "no message"}`);
    return state.status === "completed";
  });
  return { worldId: world.id, campaignId: campaign.id };
}

/** Lets the worker make one cover picture, so that asset storage holds a file. */
export async function makeCover(baseUrl, worldId) {
  const story = await readStory();
  await request(baseUrl, "/api/v1/providers", { method: "POST", body: {
    name: "Stand-in picture model", providerType: "openai_compatible", providerRole: "image", baseUrl: "http://stand-in-provider:8081/v1", defaultModel: "stand-in", isDefault: true
  } });
  await request(baseUrl, `/api/v1/worlds/${worldId}/cover`, { method: "POST", body: { prompt: story.coverPrompt } });
  await waitFor("The picture", async () => {
    const { status, errorMessage } = await request(baseUrl, `/api/v1/worlds/${worldId}/cover-job`);
    if (status === "failed" || status === "cancelled") throw new CheckError(`The picture ended as ${status}: ${errorMessage ?? "no message"}`);
    return status === "completed";
  });
}

export async function readTurns(baseUrl, campaignId) {
  return (await request(baseUrl, `/api/v1/campaigns/${campaignId}/turns?limit=50`)).turns;
}

/** Prints a problem for people, and the server logs without secrets. */
export async function reportFailure(error, installation) {
  printError(`\nFAILED: ${installation ? installation.redact(error.message) : error.message}`);
  if (!(error instanceof CheckError)) printError(installation ? installation.redact(error.stack ?? "") : error.stack);
  if (installation) printError(`\nServer logs:\n${await installation.logs().catch(() => "The logs could not be read.")}`);
  process.exitCode = 1;
}
