import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
// @ts-expect-error The check programs are plain ESM without declarations.
import { createInstallation } from "../../scripts/installation/installation.mjs";

function topLevelBlock(source: string, key: string): string | undefined {
  const match = new RegExp(`^${key}:\\n((?:[ \\t]+.*\\n?|\\n)*)`, "m").exec(source);
  return match?.[1];
}

/** A Compose file as Compose reads it, with only these settings in `.env`. */
function composeWith(file: string, environment: Readonly<Record<string, string>> = {}): string {
  return readFileSync(file, "utf8").replace(/\$\{(\w+)(?::-([^}]*))?[^}]*\}/gu, (_match, name: string, fallback = "") => environment[name] || fallback);
}

/** Every port that the services of a Compose file publish. */
function publishedPorts(compose: string): string[] {
  return [...compose.matchAll(/^    ports:.*\n((?:      .*\n?)+)/gmu)]
    .flatMap(([, lines]) => lines!.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")));
}

describe("Compose backend network stability", () => {
  // Switching between `compose.yaml` and `compose.yaml + compose.local-single-user.yaml`
  // must not rename the backend network: Compose destroys the old network on the switch
  // and leaves the unchanged postgres container pointing at it ("network ... not found").
  it("lets Compose scope the base backend network to the project instead of a global name", () => {
    const networks = topLevelBlock(readFileSync("compose.yaml", "utf8"), "networks");
    expect(networks, "compose.yaml networks block").toBeDefined();
    expect(networks).toMatch(/^  infinitequest-backend:/m);
    expect(networks).not.toMatch(/^\s+name:/m);
  });

  // A database initialized in local-single-user mode refuses to boot without that mode
  // (settings_policy_required), so `-f compose.yaml` alone must still honor it from .env.
  it("forwards the settings access mode from .env in the base file", () => {
    expect(composeWith("compose.yaml", { INSTANCE_SETTINGS_ACCESS_MODE: "local-single-user" })).toContain("INSTANCE_SETTINGS_ACCESS_MODE: local-single-user\n");
  });

  it("keeps the local single-user overlay from redefining networks", () => {
    const overlay = readFileSync("compose.local-single-user.yaml", "utf8");
    expect(topLevelBlock(overlay, "networks")).toBeUndefined();
  });
});

// Nexus has no login. Whoever reaches the port can read and change everything.
describe("Compose published address", () => {
  it("is this computer only, unless one setting opens it", () => {
    for (const [environment, address] of [[{}, "127.0.0.1"], [{ APP_BIND_ADDRESS: "0.0.0.0" }, "0.0.0.0"]] as const) {
      const compose = composeWith("compose.yaml", environment);
      expect(publishedPorts(compose)).toEqual([`- "${address}:8080:8080"`]);
      // The application refuses local-single-user mode by this value, so it must be the published address.
      expect(compose).toContain(`COMPOSE_APP_BIND_ADDRESS: ${address}\n`);
    }
  });

  it("stays on this computer in the local single-user overlay and the development example", () => {
    const overlay = composeWith("compose.local-single-user.yaml", { APP_BIND_ADDRESS: "0.0.0.0" });
    expect(publishedPorts(overlay)).toEqual(['- "127.0.0.1:8080:8080"']);
    expect(overlay).toContain("COMPOSE_APP_BIND_ADDRESS: 127.0.0.1\n");
    expect(publishedPorts(composeWith("compose.override.example.yaml"))).toEqual(['- "127.0.0.1:5432:5432"']);
  });
});

// The check programs choose their own range, because Docker's choice can hide a LAN server. See scripts/installation.
describe("Check installation network range", () => {
  const taken = "failed to create network: Error response from daemon: invalid pool request: Pool overlaps with other one on this address space";

  /** An installation whose `up` answers with these errors, in order, and then succeeds. Other commands succeed. */
  async function starting(...errors: string[]) {
    const ranges: string[] = [];
    const run = async (_command: string, args: string[], { env }: { env: Record<string, string> }) => {
      ranges.push(env.INSTALLATION_SUBNET!);
      const error = args.includes("up") ? errors[ranges.length - 1] : undefined;
      return { code: error ? 1 : 0, output: "", errors: error ?? "" };
    };
    const installation = await createInstallation({ project: "nexus-unit-test", image: "unused", run });
    const failure: string | null = await installation.compose(["up"]).then(() => null, (error: Error) => error.message);
    const commands = ranges.length;
    await installation.remove();
    for (const range of ranges) expect(range).toMatch(/^10\.213\.\d{1,3}\.0\/28$/u);
    return { failure, ranges: ranges.slice(0, commands), later: ranges[commands] };
  }

  it("tries another range when the chosen one is taken, and keeps the one that works", async () => {
    const { failure, ranges, later } = await starting(taken);
    expect(failure).toBeNull();
    expect(ranges).toHaveLength(2);
    expect(ranges[1]).not.toBe(ranges[0]);
    expect(later).toBe(ranges[1]);
  });

  it("gives up after ten different ranges and reports what Docker said", async () => {
    const { failure, ranges } = await starting(...Array<string>(20).fill(taken));
    expect(failure).toContain("Pool overlaps");
    expect(ranges).toHaveLength(10);
    expect(new Set(ranges).size).toBe(10);
  });

  it("reports another Docker error at once", async () => {
    const { failure, ranges } = await starting("No such image: unused");
    expect(failure).toBe("docker compose up failed: No such image: unused");
    expect(ranges).toHaveLength(1);
  });
});

// Somebody who did not clone the repository installs from these files.
describe("Published image examples", () => {
  const image = "ghcr.io/cmacnichol/infinite-quest-nexus:1.0.0-rc.1";
  const read = (file: string) => readFileSync(file, "utf8").replace(/\r\n/gu, "\n");
  /** The application service and everything after it, without comments. */
  const application = (compose: string) => compose.slice(compose.indexOf("  infinitequest-app:\n")).replace(/^\s*#.*\n/gmu, "");

  it("runs the published image and otherwise matches compose.yaml", () => {
    const source = application(read("compose.yaml")).replace(/    build:\n[\s\S]*?    image: .*\n/u, `    image: \${NEXUS_IMAGE:-${image}}\n`);
    expect(application(read("deploy/compose/compose.yaml"))).toBe(source);
  });

  it("names one version everywhere", () => {
    for (const file of ["deploy/compose/compose.yaml", "deploy/compose/.env.example", "deploy/swarm/stack.yaml", "deploy/swarm/nexus.env.example"]) {
      const named = read(file).match(/ghcr\.io\/cmacnichol\/infinite-quest-nexus:[\w.-]+/gu);
      expect(named, file).not.toBeNull();
      expect(new Set(named), file).toEqual(new Set([image]));
    }
  });
});
