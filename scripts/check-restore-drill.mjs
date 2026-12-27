// Proves the Restore Drill itself: it must accept good backups, and refuse each kind of bad one with a clear message.
// node scripts/check-restore-drill.mjs --image infinitequest-nexus:ci
import { randomBytes } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { docker, print, REPOSITORY, runProcess } from "./installation/installation.mjs";

const { values } = parseArgs({ options: { image: { type: "string" } } });
if (!values.image) throw new Error("Name the image: --image infinitequest-nexus:ci");
const folder = await mkdtemp(join(tmpdir(), "nexus-drill-check-"));
const occupied = `nexus-drill-occupied-${randomBytes(4).toString("hex")}`;
const environment = { ...process.env };
delete environment.CREDENTIAL_ENCRYPTION_KEY;
const program = (name, args) => runProcess(process.execPath, [join(REPOSITORY, "scripts", name), "--image", values.image, ...args], { env: environment, timeoutMs: 600_000 });
let failures = 0;

async function drill(title, { backup, key, args = [], expected, says = [] }) {
  const recordFile = join(folder, `${title.replaceAll(" ", "-")}.json`);
  const { code, output, errors } = await program("restore-drill.mjs", ["--backup", backup, ...(key ? ["--key-file", key] : []), "--record", recordFile, "--require-all", ...args]);
  const text = `${output}\n${errors}`;
  const record = await readFile(recordFile, "utf8").catch(() => "");
  const secrets = [key && await readFile(key, "utf8").catch(() => "")].filter(Boolean).map((secret) => secret.trim());
  const problems = [
    ...(expected.length === 0 && code !== 0 ? ["the drill failed"] : []),
    ...(expected.length > 0 && code === 0 ? ["the drill accepted a bad backup"] : []),
    ...[...expected, ...says].filter((message) => !text.includes(message)).map((message) => `this message is missing: ${message}`),
    ...(secrets.some((secret) => text.includes(secret) || record.includes(secret)) ? ["the key was printed"] : [])
  ];
  print(`${problems.length ? "FAILED" : "ok    "} ${title}`);
  if (problems.length) { failures += 1; print(`${problems.join("\n")}\n${text.slice(-20_000)}`); }
}

try {
  const good = join(folder, "current");
  const key = join(folder, "current-key.txt");
  const made = await program("make-check-backup.mjs", ["--output", good, "--key-file", key, "--saved-settings", "--old-picture-hash"]);
  if (made.code !== 0) throw new Error(`The backup could not be made.\n${made.output}\n${made.errors}`);
  const older = join(folder, "older");
  await mkdir(older);
  await copyFile(join(REPOSITORY, "tests/fixtures/restore-drill/schema-0166.tar.gz"), join(older, "backup.tar.gz"));
  const unpacked = await runProcess("tar", ["-xzf", "backup.tar.gz"], { cwd: older });
  if (unpacked.code !== 0) throw new Error(unpacked.errors);

  const damagedDump = join(folder, "damaged-dump");
  const cutDump = join(folder, "cut-dump");
  const missingPictures = join(folder, "missing-pictures");
  const emptyPictures = join(folder, "empty-pictures");
  const emptySums = join(folder, "empty-checksums");
  const cutSums = join(folder, "cut-checksums");
  for (const copy of [damagedDump, cutDump, missingPictures, emptyPictures, emptySums, cutSums]) await cp(good, copy, { recursive: true });
  const dump = await readFile(join(good, "infinitequest.dump"));
  await writeFile(join(damagedDump, "infinitequest.dump"), Buffer.concat([dump.subarray(0, -1), Buffer.from([dump.at(-1) ^ 1])]));
  await writeFile(join(cutDump, "infinitequest.dump"), dump.subarray(0, 1_000));
  await rm(join(cutDump, "SHA256SUMS"));
  await rm(join(missingPictures, "assets.tar"));
  // A readable archive without files, as a backup of the wrong volume would give.
  await writeFile(join(emptyPictures, "assets.tar"), Buffer.alloc(10_240));
  await rm(join(emptyPictures, "SHA256SUMS"));
  await writeFile(join(emptySums, "SHA256SUMS"), "");
  // The last line, for archives.tar, was cut in the middle.
  await writeFile(join(cutSums, "SHA256SUMS"), (await readFile(join(good, "SHA256SUMS"), "utf8")).trimEnd().slice(0, -30));
  const wrongKey = join(folder, "wrong-key.txt");
  await writeFile(wrongKey, randomBytes(32).toString("hex"));
  await docker(["volume", "create", "--label", `com.docker.compose.project=${occupied}`, `${occupied}_infinitequest-postgres`]);

  // These stop before a server starts.
  await Promise.all([
    drill("missing key", { backup: good, expected: ["The encryption key is missing."] }),
    drill("damaged dump", { backup: damagedDump, key, expected: ["The backup is damaged: infinitequest.dump does not have the checksum"] }),
    drill("cut dump without checksums", { backup: cutDump, key, expected: ["The backup is damaged: infinitequest.dump is not a readable database dump."] }),
    drill("empty checksum file", { backup: emptySums, key, expected: ["SHA256SUMS has no checksum for infinitequest.dump."] }),
    drill("cut checksum file", { backup: cutSums, key, expected: ["SHA256SUMS has no checksum for archives.tar."] }),
    drill("missing pictures", { backup: missingPictures, key, expected: ["The backup is incomplete: assets.tar (the pictures) is missing"] }),
    drill("target with data", { backup: good, key, args: ["--project", occupied], expected: ["already has data or containers"] })
  ]);
  await Promise.all([
    drill("backup of the current version with saved settings and an old picture hash", { backup: good, key, expected: [], says: ["The backup has saved installation settings (revision 1)."] }),
    drill("backup from migration 0166", { backup: older, key: join(older, "encryption-key.txt"), expected: [] }),
    drill("wrong key and pictures of another volume", { backup: emptyPictures, key: wrongKey, expected: [
      "The encryption key does not belong to this backup.", "assets.tar does not fit this database.", "Do not rely on this backup."
    ] })
  ]);
} finally {
  await docker(["volume", "rm", "--force", `${occupied}_infinitequest-postgres`]);
  await rm(folder, { recursive: true, force: true });
}
if (failures) process.exitCode = 1;
else print("The Restore Drill works.");
