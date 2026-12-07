import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(".github/workflows/ci.yml", "utf8").replaceAll("\r\n", "\n");
const jobs = new Map(
  workflow.slice(workflow.indexOf("\njobs:\n") + "\njobs:\n".length)
    .split(/^(?=  [a-z][a-z-]*:\n)/mu)
    .map((block) => [/^  ([a-z-]+):\n/u.exec(block)?.[1], block] as const)
    .filter((entry): entry is readonly [string, string] => entry[0] !== undefined)
);

function job(name: string): string {
  const block = jobs.get(name);
  if (!block) throw new Error(`The CI workflow has no ${name} job.`);
  return block;
}

describe("GitHub CI test workflow", () => {
  it.each([
    ["static-unit", ["pnpm check:data", "pnpm check", "pnpm test:unit"]],
    ["package", [
      "pnpm build",
      "pnpm check:web-bundle-budget",
      'POSTGRES_PASSWORD="$(openssl rand -hex 32)" docker compose config --quiet',
      "docker stack config -c deploy/swarm/stack.yaml >/dev/null",
      "docker build --tag infinitequest-nexus:ci ."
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
    const block = job("ci-passed");
    const needs = /needs: \[([^\]]+)\]/u.exec(block)?.[1]?.split(",").map((name) => name.trim()) ?? [];

    expect(needs.sort()).toEqual([...jobs.keys()].filter((name) => name !== "ci-passed").sort());
    expect(block).toContain("if: always()");
  });

  it("cancels outdated pull request runs but not runs on main", () => {
    expect(workflow).toContain("cancel-in-progress: ${{ github.event_name == 'pull_request' }}");
    expect(workflow).toContain("group: ci-${{ github.event.pull_request.number || github.sha }}");
  });

  it("provisions PostgreSQL through the test harness without fixed credentials", () => {
    expect(workflow).not.toMatch(/services:\n\s+postgres:/u);
    expect(workflow).not.toContain("TEST_DATABASE_URL:");
    expect(workflow).not.toMatch(/POSTGRES_PASSWORD:\s*\S/u);
  });
});
