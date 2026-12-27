import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function readWorkflow(name: string) {
  const text = readFileSync(`.github/workflows/${name}.yml`, "utf8").replaceAll("\r\n", "\n");
  const jobs = new Map(
    text.slice(text.indexOf("\njobs:\n") + "\njobs:\n".length)
      .split(/^(?=  [a-z][a-z-]*:\n)/mu)
      .map((block) => [/^  ([a-z-]+):\n/u.exec(block)?.[1], block] as const)
      .filter((entry): entry is readonly [string, string] => entry[0] !== undefined)
  );
  const job = (jobName: string): string => {
    const block = jobs.get(jobName);
    if (!block) throw new Error(`The ${name} workflow has no ${jobName} job.`);
    return block;
  };
  return { text, jobs, job };
}

const ci = readWorkflow("ci");
const nightly = readWorkflow("nightly");
const suite = readWorkflow("test-suite");
const container = readWorkflow("container");
const job = suite.job;

describe("GitHub CI test workflow", () => {
  it.each([
    ["static-unit", ["pnpm check:data", "pnpm check", "pnpm test:unit"]],
    ["package", [
      "pnpm build",
      "pnpm check:web-bundle-budget",
      'POSTGRES_PASSWORD="$(openssl rand -hex 32)" docker compose config --quiet',
      "docker stack config -c deploy/swarm/stack.yaml >/dev/null",
      'docker build --build-arg "NEXUS_BUILD_COMMIT=$GITHUB_SHA" --tag infinitequest-nexus:ci .',
      'node scripts/check-container-image.mjs --image infinitequest-nexus:ci --commit "$GITHUB_SHA"',
      "node scripts/check-restore-drill.mjs --image infinitequest-nexus:ci"
    ]]
  ])("runs every %s command", (name, commands) => {
    const lines = job(name).split("\n").map((line) => line.trim());
    for (const command of commands) expect(lines).toContain(`run: ${command}`);
  });

  it.each([
    ["integration", "pnpm test:integration"],
    ["browser", "pnpm test:e2e"]
  ])("runs every %s shard to completion within a time limit", (name, command) => {
    const block = job(name);
    const shards = /shard: \[([\d, ]+)\]/u.exec(block)?.[1]?.split(",").map(Number) ?? [];
    const total = Number(block.split(`run: ${command} --shard=\${{ matrix.shard }}/`)[1]?.split("\n")[0]);

    expect(total).toBeGreaterThan(0);
    expect(shards).toEqual(Array.from({ length: total }, (_, index) => index + 1));
    expect(block).toContain("fail-fast: false");
    expect(block).toMatch(/timeout-minutes: \d+/u);
  });

  it("builds the web clients the served-runtime integration test loads", () => {
    const block = job("integration");

    expect(block.indexOf("pnpm build:web:legacy && pnpm build:web:next")).toBeGreaterThan(0);
    expect(block.indexOf("pnpm build:web:legacy")).toBeLessThan(block.indexOf("pnpm test:integration"));
  });

  it("makes the final check depend on every other job, even after a failure", () => {
    const block = ci.job("ci-passed");
    const needs = /needs: \[([^\]]+)\]/u.exec(block)?.[1]?.split(",").map((name) => name.trim()) ?? [];

    expect(needs.sort()).toEqual([...ci.jobs.keys()].filter((name) => name !== "ci-passed").sort());
    expect(block).toContain("if: always()");
  });

  it("cancels outdated pull request runs but not runs on main", () => {
    expect(ci.text).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(ci.text).toContain("group: ci-${{ github.event.pull_request.number || github.sha }}");
  });

  it("runs the same suite nightly in full, and lets only the failure report write issues", () => {
    expect(ci.job("tests")).toContain("uses: ./.github/workflows/test-suite.yml");
    expect(nightly.job("tests")).toContain("uses: ./.github/workflows/test-suite.yml");
    expect(nightly.job("tests")).toContain("scope: full");
    expect(suite.text).toContain("TEST_SCOPE: ${{ inputs.scope }}");
    expect(job("story-only")).toContain("run: pnpm test:e2e:story-only");
    expect([ci, nightly, suite].flatMap(({ text }) => text.match(/[a-z-]+: write/gu) ?? [])).toEqual(["issues: write"]);
    expect(nightly.job("report-failure")).toContain("issues: write");
  });

  it("restores backups only in the nightly run", () => {
    expect(job("package")).toContain("if: inputs.scope == 'full'\n        run: node scripts/check-restore-drill.mjs");
  });

  it("checks the running image before it publishes one", () => {
    const block = container.job("publish");
    const check = block.indexOf("node scripts/check-container-image.mjs");

    expect(check).toBeGreaterThan(block.indexOf("load: true"));
    expect(check).toBeLessThan(block.indexOf("push: true"));
  });

  it("tests with the Node.js major version of the image", () => {
    const image = [...readFileSync("Dockerfile", "utf8").matchAll(/^FROM node:(\d+)/gmu)].map((match) => match[1]);
    const localTests = /^FROM node:(\d+)/mu.exec(readFileSync("scripts/local-tests.Dockerfile", "utf8"))?.[1];
    const workflows = [suite, container, readWorkflow("docs")].flatMap(({ text }) => [...text.matchAll(/node-version: (\d+)/gu)].map((match) => match[1]));

    expect(workflows.length).toBeGreaterThan(0);
    expect(new Set([...image, localTests, ...workflows]).size).toBe(1);
  });

  it("provisions PostgreSQL through the test harness without fixed credentials", () => {
    for (const { text } of [ci, nightly, suite]) {
      expect(text).not.toMatch(/services:\n\s+postgres:/u);
      expect(text).not.toContain("TEST_DATABASE_URL:");
      expect(text).not.toMatch(/POSTGRES_PASSWORD:\s*\S/u);
    }
  });
});
