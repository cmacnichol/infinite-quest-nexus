import { spawn } from "node:child_process";
import { vitestCommand } from "./node-tool-command.mjs";

// Each focused matrix intentionally uses stable initial-owner and lease fixture
// values. Run one Vitest invocation per file so its setup-isolated-database
// lifecycle cannot be shared with another file, even when Vitest reuses a
// serial worker for the normal integration command.
const E8_MATRIX_FILES = Object.freeze([
  "tests/integration/normalized-publication-repository.integration.test.ts",
  "tests/integration/normalized-publication-composition.integration.test.ts",
  "tests/integration/illustration-publication.integration.test.ts",
  "tests/integration/illustration-publication-matrix.integration.test.ts",
  "tests/integration/portable-asset-publication.integration.test.ts",
  "tests/integration/asset-metadata-backfill.integration.test.ts",
  "tests/integration/filesystem-recovery.integration.test.ts",
  "tests/integration/asset-maintenance-scheduler.integration.test.ts",
  "tests/integration/private-composition-parity.integration.test.ts",
]);

for (const testFile of E8_MATRIX_FILES) {
  await new Promise((resolve, reject) => {
    const command = vitestCommand(["run", "--config", "vitest.integration.config.ts", testFile]);
    const child = spawn(command.executable, command.arguments, {
      stdio: "inherit",
      env: process.env,
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (code === 0) resolve(undefined);
      else reject(new Error(`e8 isolated matrix failed for ${testFile} (${signal ?? `exit ${code ?? "unknown"}`})`));
    });
  });
}
