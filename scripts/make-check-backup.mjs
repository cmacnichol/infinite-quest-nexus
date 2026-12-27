// Fills a new installation with invented data and saves a backup of it with the commands of docs/operations/backup-restore.md.
// node scripts/make-check-backup.mjs --image infinitequest-nexus:ci --output ./check-backup --key-file ./check-key.txt [--saved-settings] [--old-picture-hash]
import { createHash, randomBytes } from "node:crypto";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInstallation, docker, makeCover, playFirstTurn, POSTGRES_IMAGE, print, reportFailure } from "./installation/installation.mjs";

const { values } = parseArgs({ options: { image: { type: "string" }, output: { type: "string" }, "key-file": { type: "string" }, "saved-settings": { type: "boolean", default: false }, "old-picture-hash": { type: "boolean", default: false } } });
if (!values.image || !values.output || !values["key-file"]) throw new Error("Usage: --image NAME --output FOLDER --key-file FILE");
const output = resolve(values.output);
const credentialKey = randomBytes(32).toString("hex");
const installation = await createInstallation({ project: `nexus-check-backup-${randomBytes(4).toString("hex")}`, image: values.image, credentialKey, savedSettings: values["saved-settings"] });

// Up to August 2026, a picture row had the hash of the Base64 text and no saved file operation.
async function useOldPictureHash() {
  const id = (await installation.sql("SELECT id FROM assets WHERE storage_driver = 'filesystem' LIMIT 1")).trim();
  const response = await fetch(`${installation.baseUrl}/api/v1/assets/${id}`);
  if (!response.ok) throw new Error(`The server answered ${response.status} for the picture.`);
  const oldHash = createHash("sha256").update(Buffer.from(await response.arrayBuffer()).toString("base64")).digest("hex");
  // The server never changes such a row, so its triggers must be off here.
  await installation.sql(`SET session_replication_role = replica; UPDATE assets SET content_hash = '${oldHash}', filesystem_operation_id = NULL WHERE id = '${id}'`);
}

try {
  await mkdir(output);
  await chmod(output, 0o777);
  await installation.compose(["--profile", "stand-in", "up", "-d", "--wait", "--wait-timeout", "180"]);
  const apiKey = `invented-${randomBytes(12).toString("hex")}`;
  installation.addSecret(apiKey);
  const { worldId } = await playFirstTurn(installation.baseUrl, { apiKey });
  await makeCover(installation.baseUrl, worldId);
  if (values["old-picture-hash"]) await useOldPictureHash();
  await installation.compose(["stop", "infinitequest-app"]);
  await installation.compose(["exec", "-T", "postgres", "pg_dump", "-U", "infinitequest", "-d", "infinitequest", "-Fc", "-f", "/tmp/infinitequest.dump"]);
  await installation.compose(["cp", "postgres:/tmp/infinitequest.dump", `${output}/infinitequest.dump`]);
  const run = (mounts, command) => docker(["run", "--rm", "--network", "none", ...mounts.flatMap((mount) => ["-v", mount]), POSTGRES_IMAGE, ...command]);
  for (const name of ["assets", "archives"]) {
    await run([`${installation.volume(`infinitequest-${name}`)}:/from:ro`, `${output}:/to`], ["tar", "--numeric-owner", "-C", "/from", "-cf", `/to/${name}.tar`, "."]);
  }
  await run([`${output}:/to`], ["sh", "-c", "cd /to && sha256sum infinitequest.dump assets.tar archives.tar > SHA256SUMS"]);
  await writeFile(resolve(values["key-file"]), `${credentialKey}\n`, { mode: 0o600 });
  print(`Backup with invented data: ${output}`);
} catch (error) {
  await reportFailure(error, installation);
} finally {
  await installation.remove();
}
