import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { discoverIntegrationTestFiles } from "../../scripts/run-isolated-integration.mjs";
import {
  RUN_APART,
  TEST_DATABASE_IMAGE,
  UNPACK_COMMAND,
  copyArchive,
  imageVersions,
  parseLocalTestArguments,
  planLocalTestSuites,
  snapshotWorkingTree,
} from "../../scripts/run-local-tests.mjs";

const integrationFiles = ["a.integration.test.ts", "nested/b.integration.test.ts", ...RUN_APART];

describe("local test arguments", () => {
  it("runs everything by default and limits the workers to what the machine can take", () => {
    expect(parseLocalTestArguments([], 16)).toEqual({ paths: [], workers: 6 });
    expect(parseLocalTestArguments([], 8)).toEqual({ paths: [], workers: 3 });
    expect(parseLocalTestArguments([], 1)).toEqual({ paths: [], workers: 1 });
  });

  it("accepts test paths as Windows and POSIX shells complete them", () => {
    expect(parseLocalTestArguments([".\\tests\\unit\\a.test.ts", "./tests/integration", "--workers=3"], 16))
      .toEqual({ paths: ["tests/unit/a.test.ts", "tests/integration"], workers: 3 });
  });

  it("rejects anything it would otherwise ignore", () => {
    for (const value of ["--workers=0", "--workers=x", "--shard=1/4", "tests/e2e", "generation", "tests/unittest"]) {
      expect(() => parseLocalTestArguments([value], 16), value).toThrow("Usage: pnpm test:local");
    }
  });
});

describe("local test suites", () => {
  it("runs the unit suite, then the integration files together, then those that must run apart", () => {
    const suites = planLocalTestSuites({ paths: [], workers: 6 }, integrationFiles);

    expect(suites.map(({ name }) => name)).toEqual(["unit", "integration", "integration, run apart"]);
    expect(suites[0]!.arguments).toEqual(expect.arrayContaining(["--maxWorkers=12", "tests/unit"]));
    expect(suites[1]!.arguments).toContain("--maxWorkers=6");
    for (const file of RUN_APART) {
      expect(suites[1]!.arguments).toContain(`--exclude=tests/integration/${file}`);
      expect(suites[2]!.arguments).toContain(`tests/integration/${file}`);
    }
  });

  it("runs only the suites that the given paths select", () => {
    const names = (...paths: string[]) => planLocalTestSuites({ paths, workers: 6 }, integrationFiles).map(({ name }) => name);

    expect(names("tests/unit/a.test.ts")).toEqual(["unit"]);
    expect(names("tests/integration/a.integration.test.ts")).toEqual(["integration"]);
    expect(names(`tests/integration/${RUN_APART[0]}`)).toEqual(["integration, run apart"]);
    expect(names("tests/integration")).toEqual(["integration", "integration, run apart"]);
  });

  it("reports an integration path that matches no file", () => {
    expect(() => planLocalTestSuites({ paths: ["tests/integration/a", "tests/integration/typo"], workers: 6 }, integrationFiles))
      .toThrow("No integration test file matches tests/integration/typo");
  });

  it("names existing files to run apart", async () => {
    expect(await discoverIntegrationTestFiles()).toEqual(expect.arrayContaining([...RUN_APART]));
  });
});

describe("local test environment", () => {
  it("uses the PostgreSQL image of the integration suite", async () => {
    const service = (await readFile("compose.test.yaml", "utf8")).split("integration-postgres:")[1];

    expect(service).toContain(`image: ${TEST_DATABASE_IMAGE}`);
  });

  it("reads the pnpm and Playwright versions that the repository pins", () => {
    expect(imageVersions(
      JSON.stringify({ packageManager: "pnpm@12.4.1+sha512.abc" }),
      "packages:\n\n  playwright-core@1.60.0:\n    x: y\n\n  playwright@1.62.1:\n    x: y\n",
    )).toEqual({ pnpm: "12.4.1", playwright: "1.62.1" });
    expect(() => imageVersions(JSON.stringify({ packageManager: "npm@1.0.0" }), "")).toThrow("package.json");
  });

  it("snapshots uncommitted, new and deleted files without touching the index", async () => {
    const root = await mkdtemp(join(tmpdir(), "iq-local-tests-unit-"));
    const git = (...argumentsList: string[]) => execFileSync("git", argumentsList, { cwd: root, encoding: "utf8" });
    try {
      git("init", "--quiet");
      await Promise.all([
        writeFile(join(root, ".gitignore"), "secret.env\n"),
        writeFile(join(root, "changed.txt"), "old\n"),
        writeFile(join(root, "deleted.txt"), "old\n"),
      ]);
      git("add", "--all");
      await Promise.all([
        writeFile(join(root, "changed.txt"), "new\n"),
        writeFile(join(root, "untracked.txt"), "new\n"),
        writeFile(join(root, "secret.env"), "secret\n"),
        unlink(join(root, "deleted.txt")),
      ]);
      const status = git("status", "--porcelain");

      const tree = await snapshotWorkingTree(root);

      expect(git("ls-tree", "--name-only", tree).trim().split("\n")).toEqual([".gitignore", "changed.txt", "untracked.txt"]);
      expect(git("show", `${tree}:changed.txt`)).toBe("new\n");
      expect(git("status", "--porcelain")).toBe(status);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

// The unpack command runs in the Linux test container, so it needs a POSIX shell and tar.
describe.skipIf(process.platform === "win32")("copying the working tree", () => {
  /** Runs the producer script on an archive of one file, and unpacks its output as the test container does. */
  async function copy(producer: string) {
    const root = await mkdtemp(join(tmpdir(), "iq-local-tests-unit-"));
    const closed: Promise<unknown>[] = [];
    try {
      await writeFile(join(root, "file.txt"), "content\n");
      execFileSync("tar", ["--create", "--file=archive.tar", "file.txt"], { cwd: root });
      await unlink(join(root, "file.txt"));
      const archive = spawn("sh", ["-c", producer], { cwd: root, stdio: ["ignore", "pipe", "ignore"] });
      const [command, ...commandArguments] = UNPACK_COMMAND;
      const unpack = spawn(command!, commandArguments, { cwd: root, stdio: ["pipe", "ignore", "ignore"] });
      closed.push(once(archive, "close"), once(unpack, "close"));
      await copyArchive(archive, unpack);
      return await readFile(join(root, "file.txt"), "utf8");
    } finally {
      // A failed copy rejects while the other process may still be writing into the directory.
      await Promise.all(closed);
      await rm(root, { recursive: true, force: true });
    }
  }

  it("succeeds when the input closes after tar has read the whole archive", async () => {
    await expect(copy("cat archive.tar; sleep 0.5")).resolves.toBe("content\n");
  });

  it("fails when the archive cannot be read", async () => {
    await expect(copy("cat archive.tar; exit 1")).rejects.toThrow("Reading the working tree failed");
  });

  it("fails when tar cannot unpack the input", async () => {
    await expect(copy("echo not an archive")).rejects.toThrow();
  });
});
