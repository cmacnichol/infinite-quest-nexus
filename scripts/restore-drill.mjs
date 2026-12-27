// Restores a backup into an own, empty installation, checks it, writes a record, and removes the installation again.
// node scripts/restore-drill.mjs --backup ./recovery --key-file ./encryption-key.txt [--image NAME] [--record FILE] [--project NAME]
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { CheckError, createInstallation, docker, POSTGRES_IMAGE, print, reportFailure, REPOSITORY } from "./installation/installation.mjs";

const LARGE_BACKUP_MS = 60 * 60_000;
const BACKUP_FILES = [["infinitequest.dump", "the database"], ["assets.tar", "the pictures"], ["archives.tar", "the stored archives"]];
const inPostgresImage = (mounts, command) => docker(["run", "--rm", "--network", "none", ...mounts.flatMap((mount) => ["-v", mount]), POSTGRES_IMAGE, ...command], { timeoutMs: LARGE_BACKUP_MS });

async function readKey(keyFile) {
  const key = (keyFile ? await readFile(keyFile, "utf8").catch(() => { throw new CheckError(`The key file cannot be read: ${keyFile}`); }) : process.env.CREDENTIAL_ENCRYPTION_KEY ?? "").trim();
  if (!key) throw new CheckError("The encryption key is missing. Name a file with --key-file, or set CREDENTIAL_ENCRYPTION_KEY. Without it, saved provider keys are lost.");
  return key;
}

async function sha256(file) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Reads the files only. A damaged or incomplete backup stops here, before anything is created. */
async function checkBackupFiles(folder) {
  for (const [name, meaning] of BACKUP_FILES) {
    const file = await stat(join(folder, name)).catch(() => null);
    if (!file?.isFile()) throw new CheckError(`The backup is incomplete: ${name} (${meaning}) is missing in ${folder}.`);
    if (file.size === 0) throw new CheckError(`The backup is damaged: ${name} is empty.`);
  }
  const sums = await readFile(join(folder, "SHA256SUMS"), "utf8").catch((error) => {
    if (error.code === "ENOENT") return null;
    throw new CheckError(`SHA256SUMS cannot be read: ${error.message}`);
  });
  if (sums !== null) {
    const expected = new Map([...sums.matchAll(/^([0-9a-f]{64}) [ *](?:\.\/)?(\S+)\s*$/gmu)].map(([, sum, name]) => [name, sum]));
    // All three first: a cut file must not look like a comparison.
    for (const [name] of BACKUP_FILES) if (!expected.has(name)) throw new CheckError(`The backup is damaged: SHA256SUMS has no checksum for ${name}.`);
    for (const [name] of BACKUP_FILES) if (await sha256(join(folder, name)) !== expected.get(name)) throw new CheckError(`The backup is damaged: ${name} does not have the checksum in SHA256SUMS.`);
  }
  const mount = [`${folder}:/from:ro`];
  await inPostgresImage(mount, ["pg_restore", "--list", "/from/infinitequest.dump"]).catch(() => { throw new CheckError("The backup is damaged: infinitequest.dump is not a readable database dump."); });
  for (const name of ["assets.tar", "archives.tar"]) {
    await inPostgresImage(mount, ["sh", "-c", `tar -tf /from/${name} > /dev/null`]).catch(() => { throw new CheckError(`The backup is damaged: ${name} is not a readable archive.`); });
  }
  return sums !== null;
}

async function requireEmptyTarget(project) {
  const label = `label=com.docker.compose.project=${project}`;
  const existing = await docker(["volume", "ls", "-q", "--filter", label]) || await docker(["ps", "-aq", "--filter", label]);
  if (existing) throw new CheckError(`The target "${project}" already has data or containers. The drill only restores into an empty installation. Choose another name with --project.`);
}

async function restore(installation, folder) {
  await installation.compose(["up", "-d", "--wait", "--wait-timeout", "180", "postgres"]);
  await installation.compose(["cp", join(folder, "infinitequest.dump"), "postgres:/tmp/infinitequest.dump"], { timeoutMs: LARGE_BACKUP_MS });
  await installation.compose(["exec", "-T", "postgres", "pg_restore", "-U", "infinitequest", "-d", "infinitequest", "--no-owner", "--exit-on-error", "--single-transaction", "/tmp/infinitequest.dump"], { timeoutMs: LARGE_BACKUP_MS })
    .catch((error) => { throw new CheckError(`The database could not be restored. ${error.message}`); });
  await installation.compose(["create", "infinitequest-app"]);
  for (const [archive, volume] of [["assets.tar", "infinitequest-assets"], ["archives.tar", "infinitequest-archives"]]) {
    await inPostgresImage([`${installation.volume(volume)}:/to`, `${folder}:/from:ro`], ["tar", "--numeric-owner", "-C", "/to", "-xf", `/from/${archive}`]);
  }
}

/**
 * An installation can keep its settings in the database. It then starts only with the access mode or the Settings policy of the
 * original, and the local access mode always starts a worker. So this copy goes back to the settings of its environment, as the
 * documented rollback of the Settings does. The saved settings stay in the database. Returns their revision, or null.
 */
async function startWithoutSavedSettings(installation) {
  const [revision] = (await installation.sql(`WITH saved AS (SELECT active_revision FROM instance_settings_state WHERE mode = 'database')
    UPDATE instance_settings_state SET mode = 'environment', active_revision = NULL, activation_epoch = activation_epoch + 1, updated_at = clock_timestamp()
    FROM saved RETURNING saved.active_revision`)).match(/^\d+/mu) ?? [];
  return revision ? Number(revision) : null;
}

async function versions(installation, image) {
  const [migration, postgres, vector] = (await installation.sql(`SELECT (SELECT name FROM schema_migrations ORDER BY name DESC LIMIT 1), current_setting('server_version'), (SELECT extversion FROM pg_extension WHERE extname = 'vector')`)).split("|");
  return { image, imageId: await docker(["image", "inspect", "--format", "{{.Id}}", image]), lastMigration: migration, postgres, vector };
}

const { values } = parseArgs({ options: {
  backup: { type: "string" }, "key-file": { type: "string" }, image: { type: "string", default: "infinitequest-nexus:local" },
  project: { type: "string", default: `nexus-restore-drill-${randomBytes(4).toString("hex")}` }, record: { type: "string" }, "require-all": { type: "boolean", default: false }
} });

const startedAt = new Date();
let installation;
let owned = false;
try {
  if (!values.backup) throw new CheckError("Name the folder with the backup: --backup ./recovery");
  const folder = resolve(values.backup);
  const recordFile = resolve(values.record ?? `restore-drill-${startedAt.toISOString().slice(0, 19).replaceAll(":", "-")}.json`);
  if (!relative(folder, recordFile).startsWith("..") && !/^[A-Z]:/iu.test(relative(folder, recordFile))) throw new CheckError("The record must not be written into the backup folder. Choose another place with --record.");
  const credentialKey = await readKey(values["key-file"]);
  const checksumsCompared = await checkBackupFiles(folder);
  print(`The backup files can be read${checksumsCompared ? " and have the right checksums" : ". There is no SHA256SUMS file to compare with"}.`);
  await requireEmptyTarget(values.project);

  // Role "api" starts no worker, and the network is closed: waiting jobs of the original cannot run here.
  installation = await createInstallation({ project: values.project, image: values.image, credentialKey, role: "api", isolated: true });
  owned = true;
  await restore(installation, folder);
  const before = await versions(installation, values.image);
  print(`Database, pictures and archives are restored. The backup was made with migration ${before.lastMigration}.`);
  await installation.compose(["run", "--rm", "--no-deps", "-T", "-e", "APP_ROLE=migrate", "infinitequest-app"], { timeoutMs: LARGE_BACKUP_MS })
    .catch((error) => { throw new CheckError(`This version cannot update the restored database. ${error.message}`); });
  const savedSettingsRevision = await startWithoutSavedSettings(installation);
  if (savedSettingsRevision !== null) print(`The backup has saved installation settings (revision ${savedSettingsRevision}). The test runs with standard settings instead.`);
  await installation.compose(["up", "-d", "--wait", "--wait-timeout", "300"]);
  const after = await versions(installation, values.image);
  print(`The server is ready with migration ${after.lastMigration}.\n`);

  const program = await readFile(join(REPOSITORY, "scripts/installation/restored-data-checks.mjs"), "utf8");
  const output = await installation.compose(["exec", "-T", "infinitequest-app", "node", "--input-type=module", "-"], { input: program, timeoutMs: LARGE_BACKUP_MS });
  const { checks, counts } = JSON.parse(output.split("\n").at(-1));
  for (const [name, check] of Object.entries(checks)) print(`${check.result.padEnd(12)}${name}: ${check.detail}`);
  const failed = Object.values(checks).some((check) => check.result === "failed" || (values["require-all"] && check.result !== "passed"));
  const record = {
    result: failed ? "failed" : "passed", date: startedAt.toISOString(), seconds: Math.round((Date.now() - startedAt) / 1000),
    versions: { ...after, migrationInBackup: before.lastMigration }, checksumsCompared, savedSettingsRevision, counts, checks
  };
  await writeFile(recordFile, `${JSON.stringify(record, null, 2)}\n`);
  print(`\nRecord: ${recordFile}`);
  if (failed) throw new CheckError("The restored installation does not pass every check. Do not rely on this backup.");
  print("The backup can be restored.");
} catch (error) {
  await reportFailure(error, installation);
} finally {
  if (owned) await installation.remove();
}
