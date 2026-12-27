// Fails when a shipped package has a high or critical advisory that is not on the reviewed list.
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const acceptedPath = "docs/security/accepted-advisories.json";
const blocking = new Set(["high", "critical"]);

/** Compares pnpm's report with the reviewed list. Returns the problems, one line each. */
export function advisoryProblems(report, accepted) {
  if (!report?.advisories || !report.metadata?.vulnerabilities) throw new Error("The audit returned no usable report.");
  const problems = [];
  const reviewed = new Map();
  for (const entry of accepted) {
    if (!entry.id || !entry.package || !entry.reason?.trim() || !entry.impact?.trim()) {
      problems.push(`${entry.id ?? "An entry"} in ${acceptedPath} needs id, package, reason and impact.`);
    }
    reviewed.set(`${entry.id} ${entry.package}`, entry);
  }
  const found = new Set();
  for (const advisory of Object.values(report.advisories)) {
    if (!blocking.has(advisory.severity)) continue;
    const key = `${advisory.github_advisory_id} ${advisory.module_name}`;
    if (found.has(key)) continue;
    found.add(key);
    if (!reviewed.has(key)) {
      const path = advisory.findings?.[0]?.paths?.[0] ?? "unknown path";
      problems.push(`${advisory.severity}: ${advisory.module_name} ${advisory.github_advisory_id}, fixed in ${advisory.patched_versions}. ${advisory.title} (${path})`);
    }
  }
  for (const key of reviewed.keys()) {
    if (!found.has(key)) problems.push(`${key} is on the list in ${acceptedPath}, but the audit does not report it any more. Remove it.`);
  }
  return problems;
}

function audit() {
  return new Promise((resolve, reject) => {
    // pnpm ends with an error code when it finds something, so only its output counts.
    execFile("pnpm audit --prod --json", { cwd: root, shell: true, maxBuffer: 64 * 1024 * 1024 }, (_error, stdout, stderr) => {
      try {
        const report = JSON.parse(stdout);
        if (!report.advisories) throw new Error(stdout.slice(0, 300));
        resolve(report);
      } catch {
        reject(new Error(`pnpm audit gave no report. ${(stderr || stdout).slice(0, 300)}`));
      }
    });
  });
}

async function auditWithRetry(attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await audit();
    } catch (error) {
      if (attempt === attempts) throw error;
      await new Promise((resolve) => setTimeout(resolve, attempt * 5000));
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const accepted = JSON.parse(await readFile(new URL(`../${acceptedPath}`, import.meta.url), "utf8"));
  const report = await auditWithRetry();
  const problems = advisoryProblems(report, accepted);
  if (problems.length) {
    process.stderr.write("Package advisory check failed. See docs/security/package-advisories.md.\n");
    for (const problem of problems) process.stderr.write(`- ${problem}\n`);
    process.exitCode = 1;
  } else {
    const { moderate, low } = report.metadata.vulnerabilities;
    process.stdout.write(`Package advisory check passed. Not blocking: ${moderate} moderate, ${low} low.\n`);
  }
}
