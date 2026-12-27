// Starts a finished image with the Compose file that users get, plays one turn, restarts it, and removes everything again.
// node scripts/check-container-image.mjs --image infinitequest-nexus:ci [--commit SHA] [--version 1.0.0]
import { randomBytes } from "node:crypto";
import { parseArgs } from "node:util";
import { CheckError, createInstallation, playFirstTurn, print, readTurns, reportFailure, request } from "./installation/installation.mjs";

const { values } = parseArgs({ options: { image: { type: "string" }, commit: { type: "string" }, version: { type: "string" } } });
if (!values.image) throw new Error("Name the image: --image infinitequest-nexus:ci");

async function checkStartPage(baseUrl) {
  const response = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(30_000) });
  const page = await response.text();
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) throw new CheckError(`The start page answered ${response.status}.`);
  const scripts = [...page.matchAll(/<script[^>]+src="([^"]+)"/gu)].map((match) => new URL(match[1], response.url).href);
  if (scripts.length === 0) throw new CheckError("The start page loads no script.");
  for (const script of scripts) {
    const answer = await fetch(script, { signal: AbortSignal.timeout(30_000) });
    if (!answer.ok || !answer.headers.get("content-type")?.includes("javascript")) throw new CheckError(`A script of the start page answered ${answer.status}.`);
  }
}

async function checkVersion(baseUrl) {
  const { application } = await request(baseUrl, "/api/v1/meta");
  if (values.version && application.version !== values.version) throw new CheckError(`The image says version ${application.version}, expected ${values.version}.`);
  if (values.commit && application.commit !== values.commit) throw new CheckError(`The image says commit ${application.commit}, expected ${values.commit}.`);
  return application;
}

const installation = await createInstallation({ project: `nexus-image-check-${randomBytes(4).toString("hex")}`, image: values.image });
try {
  await installation.compose(["--profile", "stand-in", "up", "-d", "--wait", "--wait-timeout", "180"]);
  print("Started with an empty database, and ready.");
  await checkStartPage(installation.baseUrl);
  const { version, commit } = await checkVersion(installation.baseUrl);
  print(`The start page opens. Version ${version}, commit ${commit ?? "unknown"}.`);
  const { campaignId } = await playFirstTurn(installation.baseUrl);
  const before = await readTurns(installation.baseUrl, campaignId);
  if (before.length !== 1 || !before[0].narration) throw new CheckError(`Expected one accepted turn, found ${before.length}.`);
  print("One turn was played and accepted.");
  await installation.compose(["stop", "infinitequest-app"]);
  await installation.compose(["up", "-d", "--wait", "--wait-timeout", "180"]);
  const after = await readTurns(installation.baseUrl, campaignId);
  if (JSON.stringify(after) !== JSON.stringify(before)) throw new CheckError("The accepted turn changed or is missing after a restart.");
  print("The accepted turn is still there after a restart.\nThe image works.");
} catch (error) {
  await reportFailure(error, installation);
} finally {
  await installation.remove();
}
