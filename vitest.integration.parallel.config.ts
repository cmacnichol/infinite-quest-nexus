import { readFileSync } from "node:fs";
import { relative, sep } from "node:path";
import { defineConfig, mergeConfig } from "vitest/config";
import { BaseSequencer, type TestSpecification } from "vitest/node";
import { orderSlowestFirst } from "./scripts/run-isolated-integration.mjs";
import integrationConfig from "./vitest.integration.config.js";

const timings = JSON.parse(readFileSync("tests/integration/timings.json", "utf8")) as Record<string, number>;

/** Starts the longest files first, so that none of them is still running when the others are done. */
class SlowestFirstSequencer extends BaseSequencer {
  override async sort(specifications: TestSpecification[]): Promise<TestSpecification[]> {
    const byFile = new Map(specifications.map((specification) =>
      [relative("tests/integration", specification.moduleId).split(sep).join("/"), specification]));
    return orderSlowestFirst([...byFile.keys()], timings).map(({ file }) => byFile.get(file)!);
  }
}

/** For `pnpm test:local`. Each file still has its own process and its own database. */
export default mergeConfig(integrationConfig, defineConfig({
  test: {
    fileParallelism: true,
    sequence: { sequencer: SlowestFirstSequencer }
  }
}));
