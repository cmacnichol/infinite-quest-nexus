import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

function serviceEnvironment(source: string, service: string): string {
  const serviceStart = source.indexOf(`  ${service}:`);
  expect(serviceStart, `${service} service`).toBeGreaterThanOrEqual(0);
  const remainder = source.slice(serviceStart + service.length + 3);
  const nextService = /\n  [a-zA-Z0-9_-]+:\n/.exec(remainder)?.index;
  return source.slice(serviceStart, nextService === undefined
    ? undefined
    : serviceStart + service.length + 3 + nextService);
}

describe("deployment security configuration", () => {
  it.each([
    ["compose.yaml", "infinitequest-app"],
    ["deploy/swarm/stack.yaml", "infinitequest-api"],
    ["deploy/swarm/stack.yaml", "infinitequest-worker"]
  ])("shares the runtime cast defaults and text capacity across %s %s", (path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);
    // Mirrors packages/database/src/config.ts: editing, discovery, automatic matching, presets, context and reading earlier turns on; the rest off.
    for (const name of ["CAST_EDITING_ENABLED", "CAST_DISCOVERY_ENABLED", "CAST_AUTO_MATCH_ENABLED", "CAST_PRESETS_ENABLED", "CAST_CONTEXT_ENABLED", "CAST_BACKFILL_ENABLED"]) {
      expect(environment).toContain(`${name}: \${${name}:-true}`);
    }
    for (const name of ["CAST_LIFECYCLE_ENABLED", "CAST_CONTEXT_WITHOUT_DISCOVERY_ENABLED"]) {
      expect(environment).toContain(`${name}: \${${name}:-false}`);
    }
    expect(environment).toContain("TEXT_PROVIDER_CONCURRENCY: ${TEXT_PROVIDER_CONCURRENCY:-2}");
  });
  it.each([
    ["compose.yaml", "infinitequest-app"],
    ["deploy/swarm/stack.yaml", "infinitequest-api"],
    ["deploy/swarm/stack.yaml", "infinitequest-worker"]
  ])("defaults %s %s to Max while forwarding explicit operator overrides", (path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);
    expect(environment).toContain("STORY_MEMORY_CAPABILITY: ${STORY_MEMORY_CAPABILITY:-r3}");
    expect(environment).toContain("STORY_MEMORY_ENFORCE_ENABLED: ${STORY_MEMORY_ENFORCE_ENABLED:-true}");
  });
  it.each(["Dockerfile", "tests/helpers/story-only-runtime.Dockerfile"])("installs the package-manager-pinned pnpm in %s without relying on bundled Corepack", (path) => {
    const packageManifest = JSON.parse(readFileSync("package.json", "utf8")) as { packageManager?: string };
    const dockerfile = readFileSync(path, "utf8");

    expect(packageManifest.packageManager).toMatch(/^pnpm@\d+\.\d+\.\d+(?:\+sha\d+\.[a-f0-9]+)?$/);
    const installCommand = 'RUN npm install --global "$(node -p "require(\'./package.json\').packageManager.split(\'+\')[0]")"';
    expect(dockerfile).toContain(installCommand);
    expect(dockerfile.indexOf("COPY package.json ./")).toBeGreaterThanOrEqual(0);
    expect(dockerfile.indexOf("COPY package.json ./")).toBeLessThan(dockerfile.indexOf(installCommand));
    expect(dockerfile).not.toContain("corepack enable");
  });

  it.each([".github/workflows/test-suite.yml", ".github/workflows/docs.yml"])("lets %s resolve pnpm from the package manifest", (path) => {
    const workflow = readFileSync(path, "utf8");
    const installStep = workflow.match(/- name: Install pnpm\r?\n[\s\S]*?(?=\r?\n      - name:|$)/)?.[0];
    expect(installStep).toContain("uses: pnpm/action-setup@");
    expect(installStep).not.toMatch(/\r?\n\s+version:/);
  });

  it.each([
    ["Compose combined app", "compose.yaml", "infinitequest-app"],
    ["Swarm API", "deploy/swarm/stack.yaml", "infinitequest-api"]
  ])("forwards browser and provider network controls to the %s service", (_name, path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);

    expect(environment).toContain("CORS_ALLOWED_ORIGINS: ${CORS_ALLOWED_ORIGINS:-}");
    expect(environment).toContain("PROVIDER_NETWORK_ALLOWLIST: ${PROVIDER_NETWORK_ALLOWLIST:-}");
    expect(environment).toContain("CSP_IMAGE_ALLOWED_ORIGINS: ${CSP_IMAGE_ALLOWED_ORIGINS:-}");
  });

  it.each([
    ["compose.yaml", "infinitequest-app"],
    ["deploy/swarm/stack.yaml", "infinitequest-api"],
    ["deploy/swarm/stack.yaml", "infinitequest-worker"]
  ])("forwards the default-off native preset admission gate to %s %s", (path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);
    expect(environment).toContain("NATIVE_TEXT_EXECUTION_PLAN_ADMISSION: ${NATIVE_TEXT_EXECUTION_PLAN_ADMISSION:-false}");
  });

  it("forwards the provider network allowlist to Swarm workers", () => {
    const environment = serviceEnvironment(readFileSync("deploy/swarm/stack.yaml", "utf8"), "infinitequest-worker");

    expect(environment).toContain("PROVIDER_NETWORK_ALLOWLIST: ${PROVIDER_NETWORK_ALLOWLIST:-}");
  });

  it.each([
    ["Compose combined app", "compose.yaml", "infinitequest-app"],
    ["Swarm API", "deploy/swarm/stack.yaml", "infinitequest-api"],
    ["Swarm worker", "deploy/swarm/stack.yaml", "infinitequest-worker"]
  ])("forwards the default-off durable authoring gate to %s", (_name, path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);
    expect(environment).toContain("AI_AUTHORING_JOBS_ENABLED: ${AI_AUTHORING_JOBS_ENABLED:-false}");
  });

  it.each([
    ["Compose combined app", "compose.yaml", "infinitequest-app"],
    ["Swarm API", "deploy/swarm/stack.yaml", "infinitequest-api"]
  ])("uses the built legacy and replacement web roots in the %s service", (_name, path, service) => {
    const environment = serviceEnvironment(readFileSync(path, "utf8"), service);

    expect(environment).toContain("LEGACY_WEB_ROOT: /app/apps/web/dist");
    expect(environment).toContain("NEXT_WEB_ROOT: /app/apps/web-next/dist");
  });

  it("copies both built web roots into the runtime image", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");

    expect(dockerfile).toContain("COPY scripts ./scripts");
    expect(dockerfile).toContain("RUN CI=true pnpm prune --prod");
    expect(dockerfile).toContain("LEGACY_WEB_ROOT=/app/apps/web/dist");
    expect(dockerfile).toContain("NEXT_WEB_ROOT=/app/apps/web-next/dist");
    expect(dockerfile).toContain("/app/apps/web/dist ./apps/web/dist");
    expect(dockerfile).toContain("/app/apps/web-next/dist ./apps/web-next/dist");
  });

  it("retains the compiled contracts workspace package after production pruning", () => {
    const rootPackage = JSON.parse(readFileSync("package.json", "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const contractsPackage = JSON.parse(readFileSync("packages/contracts/package.json", "utf8")) as {
      exports?: Record<string, { default?: string; types?: string }>;
    };
    const dockerfile = readFileSync("Dockerfile", "utf8");

    expect(rootPackage.dependencies?.["@infinite-quest/contracts"]).toBe("workspace:*");
    expect(rootPackage.devDependencies?.["@infinite-quest/contracts"]).toBeUndefined();
    expect(contractsPackage.exports?.["."]).toEqual({
      types: "./src/index.ts",
      default: "./src/index.js"
    });
    expect(dockerfile).toContain("/app/packages/contracts/package.json ./packages/contracts/package.json");
    expect(dockerfile).toContain("/app/dist/packages/contracts/src ./packages/contracts/src");
  });

  it("provides durable asset and archive roots to every filesystem-consuming runtime role", () => {
    const dockerfile = readFileSync("Dockerfile", "utf8");
    const compose = serviceEnvironment(readFileSync("compose.yaml", "utf8"), "infinitequest-app");
    const stack = readFileSync("deploy/swarm/stack.yaml", "utf8");
    const api = serviceEnvironment(stack, "infinitequest-api");
    const worker = serviceEnvironment(stack, "infinitequest-worker");

    expect(dockerfile).toContain("ARCHIVE_STORAGE_ROOT=/var/lib/infinitequest/archives");
    expect(dockerfile).toContain("/var/lib/infinitequest/assets /var/lib/infinitequest/archives");
    for (const service of [compose, api, worker]) {
      expect(service).toContain("ASSET_STORAGE_ROOT: /var/lib/infinitequest/assets");
      expect(service).toContain("ARCHIVE_STORAGE_ROOT: /var/lib/infinitequest/archives");
      expect(service).toContain("target: /var/lib/infinitequest/archives");
    }
  });

  it("lists only the required Compose inputs in the local environment example", () => {
    const example = readFileSync(".env.example", "utf8");
    const compose = readFileSync("compose.yaml", "utf8");
    const assignments = [...example.matchAll(/^([A-Z_][A-Z_0-9]*)=/gmu)].map(match => match[1]);
    const required = [...compose.matchAll(/\$\{([A-Z_][A-Z_0-9]*):\?/gu)].map(match => match[1]);
    expect(assignments.sort()).toEqual([...new Set(required)].sort());
    expect(example).toMatch(/^POSTGRES_PASSWORD=$/mu);
  });

  it.each([
    ["Compose combined app", "compose.yaml", "infinitequest-app", "12"],
    ["Swarm worker", "deploy/swarm/stack.yaml", "infinitequest-worker", "8"]
  ])("configures bounded generation concurrency and pool capacity for %s", (
    _name,
    path,
    service,
    defaultConnections
  ) => {
    const source = readFileSync(path, "utf8");
    const environment = serviceEnvironment(source, service);

    expect(environment).toContain("WORKER_GENERATION_CONCURRENCY: ${WORKER_GENERATION_CONCURRENCY:-1}");
    expect(environment).toContain(`DATABASE_MAX_CONNECTIONS: \${DATABASE_MAX_CONNECTIONS:-${defaultConnections}}`);
    expect(environment).toContain("stop_grace_period: 10m");
  });

  it("bootstraps a persistent local credential key without changing the Swarm secret contract", () => {
    const compose = serviceEnvironment(readFileSync("compose.yaml", "utf8"), "infinitequest-app");
    const stack = readFileSync("deploy/swarm/stack.yaml", "utf8");
    const dockerfile = readFileSync("Dockerfile", "utf8");

    expect(compose).toContain("CREDENTIAL_ENCRYPTION_KEY_FILE: /var/lib/infinitequest/secrets/credential-encryption-key");
    expect(compose).toContain("node /app/scripts/ensure-local-credential-encryption-key.mjs");
    expect(compose).toContain("infinitequest-secrets:/var/lib/infinitequest/secrets");
    expect(dockerfile).toContain("/var/lib/infinitequest/secrets");
    expect(dockerfile).toContain("/app/scripts ./scripts");
    expect(stack).toContain("CREDENTIAL_ENCRYPTION_KEY_FILE: /run/secrets/infinitequest_credential_encryption_key");
    expect(stack).not.toContain("ensure-local-credential-encryption-key");
  });

  it("documents that local Compose generates the key once while production requires an operator secret", () => {
    const readme = readFileSync("README.md", "utf8");
    const composeGuide = readFileSync("docs/installation/docker-compose.md", "utf8");

    expect(readme).toContain("Docker Compose generates and persists a local credential-encryption key on its first start.");
    expect(composeGuide).toContain("Docker Compose generates and persists a local credential-encryption key on first start.");
  });
});

describe("Swarm deployment inputs", () => {
  const stack = readFileSync("deploy/swarm/stack.yaml", "utf8");
  const override = readFileSync("deploy/swarm/instance-settings.override.yaml", "utf8");

  it.each([
    ["infinitequest_database_url", "DATABASE_URL_SWARM_SECRET"],
    ["infinitequest_credential_encryption_key", "CREDENTIAL_ENCRYPTION_KEY_SWARM_SECRET"]
  ])("lets an operator choose a versioned Swarm name for %s and keeps the old name as default", (secret, variable) => {
    const secrets = stack.slice(stack.lastIndexOf("\nsecrets:\n"));
    expect(secrets).toContain(`  ${secret}:\n    external: true\n    name: \${${variable}:-${secret}}`);
    // The path in the container must not change with the version.
    expect(stack).toContain(`_FILE: /run/secrets/${secret}\n`);
  });

  it("lets the Swarm API trust its HTTPS proxy, which Operator Unlock needs", () => {
    expect(serviceEnvironment(stack, "infinitequest-api")).toContain("TRUST_PROXY_HOPS: ${TRUST_PROXY_HOPS:-0}");
  });

  it("lists every value of the stack in the example, and no secret value", () => {
    const example = readFileSync("deploy/swarm/nexus.env.example", "utf8");
    const listed = [...example.matchAll(/^#? ?([A-Z][A-Z_0-9]*)=(.*)$/gmu)];
    const used = [...`${stack}\n${override}`.matchAll(/\$\{([A-Z_][A-Z_0-9]*)[:}]/gu)].map(match => match[1]);
    expect(listed.map(match => match[1]).sort()).toEqual([...new Set(used)].sort());
    for (const match of listed) expect(match[1]).not.toMatch(/^(DATABASE_URL|POSTGRES_PASSWORD|CREDENTIAL_ENCRYPTION_KEY)$/u);
  });
});
