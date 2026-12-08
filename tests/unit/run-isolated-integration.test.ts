import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  discoverIntegrationTestFiles,
  integrationTestCommand,
  parseShardArgument,
  runIntegrationFiles,
  selectShard,
} from "../../scripts/run-isolated-integration.mjs";

describe("isolated integration runner", () => {
  it("discovers every integration test deterministically without setup modules", async () => {
    const root = await mkdtemp(join(tmpdir(), "iqn-integration-runner-"));
    try {
      await mkdir(join(root, "nested"));
      await Promise.all([
        writeFile(join(root, "z.integration.test.ts"), ""),
        writeFile(join(root, "a.integration.test.ts"), ""),
        writeFile(join(root, "nested", "b.integration.test.ts"), ""),
        writeFile(join(root, "setup-isolated-database.ts"), ""),
      ]);

      await expect(discoverIntegrationTestFiles(root)).resolves.toEqual([
        "a.integration.test.ts",
        "nested/b.integration.test.ts",
        "z.integration.test.ts",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs one shell-free Vitest process for exactly one integration file", () => {
    const command = integrationTestCommand("tests/integration/example.integration.test.ts");
    const vitestCli = command.arguments[0];

    expect(command.executable).toBe(process.execPath);
    expect(vitestCli).toMatch(/[\\/]vitest[\\/]vitest\.mjs$/u);
    expect(command.arguments.slice(1)).toEqual([
      "run",
      "--config",
      "vitest.integration.config.ts",
      "tests/integration/example.integration.test.ts",
    ]);
    if (!vitestCli) throw new Error("The Vitest JS CLI was not resolved.");
    expect(execFileSync(command.executable, [vitestCli, "--version"], {
      encoding: "utf8",
    })).toMatch(/^vitest\/4\./u);
  });

  it("assigns every file to exactly one shard, deterministically", () => {
    const files = Array.from({ length: 23 }, (_, index) => `file-${index}.integration.test.ts`);
    const timings = Object.fromEntries(files.slice(0, 15).map((file, index) => [file, (index * 7) % 11 + 1]));
    const shards = [1, 2, 3, 4].map((index) => selectShard(files, timings, { index, total: 4 }));

    expect(shards.flat().sort()).toEqual([...files].sort());
    expect([1, 2, 3, 4].map((index) => selectShard([...files].reverse(), timings, { index, total: 4 }))).toEqual(shards);
  });

  it("balances by duration and weights unknown files at the median", () => {
    const timings = { "slow.ts": 10, "a.ts": 5, "b.ts": 5, "deleted.ts": 999 };

    expect(selectShard(["a.ts", "b.ts", "slow.ts"], timings, { index: 1, total: 2 })).toEqual(["slow.ts"]);
    expect(selectShard(["a.ts", "b.ts", "slow.ts"], timings, { index: 2, total: 2 })).toEqual(["a.ts", "b.ts"]);
    expect(selectShard(["a.ts", "new.ts", "slow.ts"], { "slow.ts": 10, "a.ts": 5 }, { index: 2, total: 2 })).toEqual(["a.ts", "new.ts"]);
    expect(selectShard(["a.ts", "b.ts"], {}, { index: 1, total: 2 })).toEqual(["a.ts"]);
  });

  it("parses shard arguments and rejects invalid ones", () => {
    expect(parseShardArgument([])).toEqual({ index: 1, total: 1 });
    expect(parseShardArgument(["--shard=2/4"])).toEqual({ index: 2, total: 4 });
    for (const value of ["--shard=0/4", "--shard=5/4", "--shard=abc", "--shard=1/0", "--shards=1/4", "1/4"]) {
      expect(() => parseShardArgument([value]), value).toThrow("--shard=<index>/<total>");
    }
  });

  it("runs the remaining files after a failure and reports every failed file", async () => {
    const started: string[] = [];
    const result = await runIntegrationFiles(["a.ts", "b.ts", "c.ts"], async (file) => {
      started.push(file);
      if (file !== "b.ts") throw new Error(`${file} failed`);
    });

    expect(started).toEqual(["a.ts", "b.ts", "c.ts"]);
    expect(result.failures.map(({ file }) => file)).toEqual(["a.ts", "c.ts"]);
    expect(Object.keys(result.timings)).toEqual(["a.ts", "b.ts", "c.ts"]);
  });

  it("keeps the timing file limited to existing integration tests", async () => {
    const timings = JSON.parse(await readFile("tests/integration/timings.json", "utf8")) as Record<string, number>;
    const files = new Set(await discoverIntegrationTestFiles());

    expect(Object.keys(timings).filter((file) => !files.has(file))).toEqual([]);
    expect(Object.values(timings).every((seconds) => seconds > 0)).toBe(true);
  });
});
