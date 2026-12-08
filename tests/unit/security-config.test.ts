import { afterEach, describe, expect, it } from "vitest";
import { resolve } from "node:path";
import { loadRuntimeConfig } from "../../packages/database/src/config.js";

const originalEnvironment = { ...process.env };
const securitySettingNames = [
  "CORS_ALLOWED_ORIGINS",
  "PROVIDER_NETWORK_ALLOWLIST",
  "CSP_IMAGE_ALLOWED_ORIGINS",
  "API_DEFAULT_BODY_LIMIT_BYTES",
  "API_IMPORT_BODY_LIMIT_BYTES",
  "API_ASSET_BODY_LIMIT_BYTES",
  "API_RATE_LIMIT_WINDOW_SECONDS",
  "API_RATE_LIMIT_PROVIDER_REQUESTS",
  "API_RATE_LIMIT_GENERATION_REQUESTS",
  "API_RATE_LIMIT_IMPORT_REQUESTS",
  "API_CONCURRENCY_PROVIDER_REQUESTS",
  "API_CONCURRENCY_IMPORT_REQUESTS",
  "TRUST_PROXY_HOPS",
  "INSTANCE_SETTINGS_ACCESS_MODE",
  "COMPOSE_APP_BIND_ADDRESS",
  "LEGACY_WEB_ROOT",
  "NEXT_WEB_ROOT",
  "APP_ROLE",
  "DATABASE_MAX_CONNECTIONS",
  "WORKER_GENERATION_CONCURRENCY",
  "AI_AUTHORING_JOBS_ENABLED",
  "AI_STORY_SOURCE_AUTHORING_ENABLED",
  "NATIVE_TEXT_EXECUTION_PLAN_ADMISSION",
  "SYSTEM_ARCHIVE_ENABLED",
  "CAST_LIFECYCLE_ENABLED",
  "CAST_EDITING_ENABLED",
  "CAST_DISCOVERY_ENABLED",
  "CAST_AUTO_MATCH_ENABLED",
  "CAST_CONTEXT_ENABLED",
  "HISTORY_COVERAGE_ENABLED",
  "STABLE_PREFIX_CONTEXT_ENABLED",
  "CAST_BACKFILL_ENABLED",
  "TEXT_PROVIDER_CONCURRENCY",
  "SYSTEM_ARCHIVE_UPLOAD_TTL_SECONDS",
  "SYSTEM_ARCHIVE_CHUNK_BYTES",
  "SYSTEM_ARCHIVE_ALLOW_LIMIT_INCREASE",
  "SYSTEM_ARCHIVE_ALLOW_UNKNOWN_FREE_SPACE",
  "SYSTEM_ARCHIVE_MAX_COMPRESSED_BYTES",
  "STORY_MEMORY_CAPABILITY",
  "STORY_MEMORY_ENFORCE_ENABLED"
] as const;

afterEach(() => {
  process.env = { ...originalEnvironment };
});

function minimumEnvironment(): void {
  process.env.DATABASE_URL = "postgresql://test@localhost/test";
  for (const settingName of securitySettingNames) delete process.env[settingName];
}

describe("runtime security configuration", () => {
  it("requires loopback publishing for local single-user Compose deployments", () => {
    minimumEnvironment();
    process.env.APP_ROLE = "all";
    process.env.INSTANCE_SETTINGS_ACCESS_MODE = "local-single-user";
    process.env.COMPOSE_APP_BIND_ADDRESS = "0.0.0.0";
    expect(() => loadRuntimeConfig()).toThrow("local-single-user Compose deployments require APP_BIND_ADDRESS=127.0.0.1");
    process.env.COMPOSE_APP_BIND_ADDRESS = "127.0.0.1";
    expect(loadRuntimeConfig().instanceSettingsAccessMode).toBe("local-single-user");
    process.env.INSTANCE_SETTINGS_ACCESS_MODE = "protected";
    process.env.COMPOSE_APP_BIND_ADDRESS = "0.0.0.0";
    expect(loadRuntimeConfig().instanceSettingsAccessMode).toBe("protected");
  });
  it("defaults cast editing, discovery, context and presets on and history scan off", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig()).toMatchObject({
      castEditingEnabled: true,
      castDiscoveryEnabled: true,
      castContextEnabled: true,
      castPresetsEnabled: true,
      castBackfillEnabled: false,
      historyCoverageEnabled: true
    });
  });
  it.each([
    ["unset", {}, true], ["empty", { CAST_AUTO_MATCH_ENABLED: "" }, true],
    ["explicitly off", { CAST_AUTO_MATCH_ENABLED: "false" }, false],
    ["unset with discovery off", { CAST_DISCOVERY_ENABLED: "false" }, false],
    ["on with discovery off", { CAST_AUTO_MATCH_ENABLED: "true", CAST_DISCOVERY_ENABLED: "false" }, false]
  ] as const)("resolves automatic matching when it is %s", (_name, environment, expected) => {
    minimumEnvironment();
    Object.assign(process.env, environment);
    expect(loadRuntimeConfig().castAutoMatchEnabled).toBe(expected);
  });
  it("an explicit CAST_DISCOVERY_ENABLED=false still turns discovery and dependent context off", () => {
    minimumEnvironment();
    process.env.CAST_DISCOVERY_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castEditingEnabled: true, castDiscoveryEnabled: false, castContextEnabled: false });
  });
  it("requires discovery and editing before opting into cast context and history scans", () => {
    minimumEnvironment();
    process.env.CAST_EDITING_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castContextEnabled: false, castBackfillEnabled: false, historyCoverageEnabled: true });
    process.env.CAST_CONTEXT_ENABLED = "true";
    process.env.CAST_AUTO_MATCH_ENABLED = "true";
    process.env.CAST_BACKFILL_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ castContextEnabled: false, castAutoMatchEnabled: false, castBackfillEnabled: false });
    process.env.CAST_EDITING_ENABLED = "true";
    process.env.CAST_DISCOVERY_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castContextEnabled: false });
    process.env.CAST_DISCOVERY_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ castContextEnabled: true, castAutoMatchEnabled: true, castBackfillEnabled: true });
    process.env.CAST_CONTEXT_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castContextEnabled: false, castDiscoveryEnabled: true });
    process.env.HISTORY_COVERAGE_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ historyCoverageEnabled: false });
  });
  it("STABLE_PREFIX_CONTEXT_ENABLED is off by default and can be turned on", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig()).toMatchObject({ stablePrefixContextEnabled: false });
    process.env.STABLE_PREFIX_CONTEXT_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ stablePrefixContextEnabled: true });
  });
  it("bounds shared text provider capacity", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig()).toMatchObject({ textProviderConcurrency: 2 });
    process.env.TEXT_PROVIDER_CONCURRENCY = "3";
    expect(loadRuntimeConfig()).toMatchObject({ textProviderConcurrency: 3 });
    process.env.TEXT_PROVIDER_CONCURRENCY = "0";
    expect(() => loadRuntimeConfig()).toThrow();
  });
  it("requires editing capability before enabling automatic cast discovery", () => {
    minimumEnvironment();
    process.env.CAST_EDITING_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castDiscoveryEnabled: false });
    process.env.CAST_DISCOVERY_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ castDiscoveryEnabled: false, castEditingEnabled: false });
    process.env.CAST_EDITING_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ castDiscoveryEnabled: true, castEditingEnabled: true });
    process.env.CAST_DISCOVERY_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castDiscoveryEnabled: false, castEditingEnabled: true });
  });
  it("keeps the lifecycle deployment cutoff independent of managed cast editing", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig().castLifecycleEnabled).toBe(false);
    process.env.CAST_LIFECYCLE_ENABLED = "true";
    process.env.CAST_EDITING_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castLifecycleEnabled: true, castEditingEnabled: false });
    process.env.CAST_EDITING_ENABLED = "true";
    process.env.CAST_LIFECYCLE_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castLifecycleEnabled: false, castEditingEnabled: true });
  });
  it("lets the operator turn cast editing off explicitly", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig()).toMatchObject({ castEditingEnabled: true });
    process.env.CAST_EDITING_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ castEditingEnabled: false });
    process.env.CAST_EDITING_ENABLED = "true";
    expect(loadRuntimeConfig()).toMatchObject({ castEditingEnabled: true });
  });
  it("defaults Story Memory to Max and preserves explicit operator restrictions", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig()).toMatchObject({ storyMemoryCapability: "r3", storyMemoryEnforceEnabled: true });
    process.env.STORY_MEMORY_CAPABILITY = "off";
    process.env.STORY_MEMORY_ENFORCE_ENABLED = "false";
    expect(loadRuntimeConfig()).toMatchObject({ storyMemoryCapability: null, storyMemoryEnforceEnabled: false });
    process.env.STORY_MEMORY_CAPABILITY = "r2";
    expect(loadRuntimeConfig().storyMemoryCapability).toBe("r2");
    process.env.STORY_MEMORY_CAPABILITY = "r4";
    expect(() => loadRuntimeConfig()).toThrow("STORY_MEMORY_CAPABILITY");
  });
  it("defaults browser access to same-origin and provider access to localhost", () => {
    minimumEnvironment();
    const config = loadRuntimeConfig();

    expect(config.security.corsAllowedOrigins).toEqual([]);
    expect(config.security.providerNetworkAllowlist).toEqual([
      "localhost",
      "127.0.0.0/8",
      "::1/128"
    ]);
    expect(config.security.cspImageAllowedOrigins).toEqual([]);
    expect(config.security.apiDefaultBodyLimitBytes).toBe(1_048_576);
    expect(config.security.apiImportBodyLimitBytes).toBe(2_147_483_648);
    expect(config.security.trustProxyHops).toBe(0);
    expect(config.legacyWebRoot).toBe(resolve("apps/web/dist"));
    expect(config.nextWebRoot).toBe(resolve("apps/web-next/dist"));
  });

  it("resolves explicit legacy and replacement web roots", () => {
    minimumEnvironment();
    process.env.LEGACY_WEB_ROOT = "tmp/legacy-web";
    process.env.NEXT_WEB_ROOT = "tmp/next-web";

    const config = loadRuntimeConfig();

    expect(config.legacyWebRoot).toBe(resolve("tmp/legacy-web"));
    expect(config.nextWebRoot).toBe(resolve("tmp/next-web"));
  });

  it("rejects wildcard and path-bearing origins", () => {
    minimumEnvironment();
    process.env.CORS_ALLOWED_ORIGINS = "*";
    expect(() => loadRuntimeConfig()).toThrow("CORS_ALLOWED_ORIGINS");
    process.env.CORS_ALLOWED_ORIGINS = "https://nexus.example/path";
    expect(() => loadRuntimeConfig()).toThrow("CORS_ALLOWED_ORIGINS");
  });

  it("extends localhost with configured provider destinations", () => {
    minimumEnvironment();
    process.env.PROVIDER_NETWORK_ALLOWLIST = "host.docker.internal,10.20.0.0/16";

    expect(loadRuntimeConfig().security.providerNetworkAllowlist).toEqual([
      "localhost",
      "127.0.0.0/8",
      "::1/128",
      "host.docker.internal",
      "10.20.0.0/16"
    ]);
  });

  it("rejects provider CIDR entries with multiple slashes", () => {
    minimumEnvironment();
    process.env.PROVIDER_NETWORK_ALLOWLIST = "10.20.0.0/16/extra";

    expect(() => loadRuntimeConfig()).toThrow("PROVIDER_NETWORK_ALLOWLIST");
  });

  it("fails instead of clamping invalid security limits", () => {
    minimumEnvironment();
    process.env.API_CONCURRENCY_IMPORT_REQUESTS = "0";
    expect(() => loadRuntimeConfig()).toThrow("API_CONCURRENCY_IMPORT_REQUESTS");
  });
});

describe("worker concurrency configuration", () => {
  it("keeps native text execution admission off unless the same operator flag enables it", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig().nativeTextExecutionPlanAdmission).toBe(false);
    process.env.NATIVE_TEXT_EXECUTION_PLAN_ADMISSION = "true";
    expect(loadRuntimeConfig().nativeTextExecutionPlanAdmission).toBe(true);
    process.env.NATIVE_TEXT_EXECUTION_PLAN_ADMISSION = "maybe";
    expect(() => loadRuntimeConfig()).toThrow("NATIVE_TEXT_EXECUTION_PLAN_ADMISSION must be true or false.");
  });

  it("keeps durable authoring jobs disabled until an operator enables them", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig().aiAuthoringJobsEnabled).toBe(false);
    process.env.AI_AUTHORING_JOBS_ENABLED = "true";
    expect(loadRuntimeConfig().aiAuthoringJobsEnabled).toBe(true);
    process.env.AI_AUTHORING_JOBS_ENABLED = "maybe";
    expect(() => loadRuntimeConfig()).toThrow("AI_AUTHORING_JOBS_ENABLED must be true or false.");
  });

  it("keeps story-source execution independently enabled unless explicitly paused", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig().aiStorySourceAuthoringEnabled).toBe(true);
    process.env.AI_STORY_SOURCE_AUTHORING_ENABLED = "false";
    expect(loadRuntimeConfig().aiStorySourceAuthoringEnabled).toBe(false);
    process.env.AI_STORY_SOURCE_AUTHORING_ENABLED = "maybe";
    expect(() => loadRuntimeConfig()).toThrow("AI_STORY_SOURCE_AUTHORING_ENABLED must be true or false.");
  });
  it("defaults generation concurrency to one with role-safe pool capacities", () => {
    minimumEnvironment();
    process.env.APP_ROLE = "worker";

    const worker = loadRuntimeConfig();
    expect(worker.workerGenerationConcurrency).toBe(1);
    expect(worker.databaseMaxConnections).toBe(8);

    process.env.APP_ROLE = "all";
    const all = loadRuntimeConfig();
    expect(all.workerGenerationConcurrency).toBe(1);
    expect(all.databaseMaxConnections).toBe(12);
  });

  it.each([1, 4])("accepts generation concurrency boundary %i", (concurrency) => {
    minimumEnvironment();
    process.env.APP_ROLE = "worker";
    process.env.WORKER_GENERATION_CONCURRENCY = String(concurrency);

    expect(loadRuntimeConfig().workerGenerationConcurrency).toBe(concurrency);
  });

  it.each(["0", "5", "1.5", "workers", " "])(
    "rejects invalid generation concurrency %j instead of clamping",
    (concurrency) => {
      minimumEnvironment();
      process.env.APP_ROLE = "worker";
      process.env.WORKER_GENERATION_CONCURRENCY = concurrency;

      expect(() => loadRuntimeConfig()).toThrow("WORKER_GENERATION_CONCURRENCY");
    }
  );

  it.each([
    { role: "worker", concurrency: 4, connections: 7, minimum: 8 },
    { role: "all", concurrency: 4, connections: 11, minimum: 12 }
  ] as const)(
    "rejects $role pool capacity below $minimum and names both settings",
    ({ role, concurrency, connections }) => {
      minimumEnvironment();
      process.env.APP_ROLE = role;
      process.env.WORKER_GENERATION_CONCURRENCY = String(concurrency);
      process.env.DATABASE_MAX_CONNECTIONS = String(connections);

      expect(() => loadRuntimeConfig()).toThrow(
        /DATABASE_MAX_CONNECTIONS.*WORKER_GENERATION_CONCURRENCY/u
      );
    }
  );

  it.each([
    { role: "worker", concurrency: 4, connections: 8 },
    { role: "all", concurrency: 4, connections: 12 }
  ] as const)(
    "accepts the exact $role pool-capacity boundary",
    ({ role, concurrency, connections }) => {
      minimumEnvironment();
      process.env.APP_ROLE = role;
      process.env.WORKER_GENERATION_CONCURRENCY = String(concurrency);
      process.env.DATABASE_MAX_CONNECTIONS = String(connections);

      const config = loadRuntimeConfig();
      expect(config.workerGenerationConcurrency).toBe(concurrency);
      expect(config.databaseMaxConnections).toBe(connections);
    }
  );
});

describe("System Archive configuration", () => {
  it("defaults the released capability on while keeping operator exception gates off", () => {
    minimumEnvironment();

    const config = loadRuntimeConfig();

    expect(config.systemArchiveEnabled).toBe(true);
    expect(config.systemArchiveUploadTtlSeconds).toBe(86_400);
    expect(config.systemArchiveChunkBytes).toBe(16_777_216);
    expect(config.systemArchiveAllowLimitIncrease).toBe(false);
    expect(config.systemArchiveAllowUnknownFreeSpace).toBe(false);
  });

  it.each([
    "SYSTEM_ARCHIVE_ENABLED",
    "SYSTEM_ARCHIVE_ALLOW_LIMIT_INCREASE",
    "SYSTEM_ARCHIVE_ALLOW_UNKNOWN_FREE_SPACE"
  ] as const)("rejects malformed %s instead of weakening startup", (settingName) => {
    minimumEnvironment();
    process.env[settingName] = "sometimes";

    expect(() => loadRuntimeConfig()).toThrow(`${settingName} must be true or false.`);
  });

  it("keeps approved System Archive maxima hard unless the operator explicitly enables increases", () => {
    minimumEnvironment();
    process.env.SYSTEM_ARCHIVE_MAX_COMPRESSED_BYTES = "53687091201";
    expect(loadRuntimeConfig().systemArchiveLimits.maxCompressedBytes).toBe(53_687_091_200);

    process.env.SYSTEM_ARCHIVE_ALLOW_LIMIT_INCREASE = "true";
    expect(loadRuntimeConfig().systemArchiveLimits.maxCompressedBytes).toBe(53_687_091_201);
  });

  it("reserves a bounded 16 MiB manifest allowance for System Archive asset inventories", () => {
    minimumEnvironment();
    expect(loadRuntimeConfig().systemArchiveLimits.maxManifestBytes).toBe(16_777_216);

    process.env.SYSTEM_ARCHIVE_MAX_MANIFEST_BYTES = "16777217";
    expect(loadRuntimeConfig().systemArchiveLimits.maxManifestBytes).toBe(16_777_216);
  });

  it.each([
    ["SYSTEM_ARCHIVE_UPLOAD_TTL_SECONDS", "299"],
    ["SYSTEM_ARCHIVE_UPLOAD_TTL_SECONDS", "604801"],
    ["SYSTEM_ARCHIVE_CHUNK_BYTES", "1048575"],
    ["SYSTEM_ARCHIVE_CHUNK_BYTES", "67108865"]
  ] as const)("clamps %s to its approved operational range", (settingName, value) => {
    minimumEnvironment();
    process.env[settingName] = value;

    const config = loadRuntimeConfig();
    if (settingName === "SYSTEM_ARCHIVE_UPLOAD_TTL_SECONDS") {
      expect(config.systemArchiveUploadTtlSeconds).toBe(value === "299" ? 300 : 604_800);
    } else {
      expect(config.systemArchiveChunkBytes).toBe(value === "1048575" ? 1_048_576 : 67_108_864);
    }
  });
});

it("keeps management deployment-only, disabled by default, and key-file-only", () => {
  delete process.env.SETTINGS_MANAGEMENT_ENABLED;
  delete process.env.SETTINGS_MANAGEMENT_KEY_FILE;
  process.env.DATABASE_URL = "postgresql://fixture@localhost/fixture";
  process.env.SETTINGS_MANAGEMENT_KEY = "never-load-direct-key";
  expect(loadRuntimeConfig()).toMatchObject({settingsManagementEnabled:false,settingsManagementKeyFile:undefined});
  process.env.SETTINGS_MANAGEMENT_ENABLED = "true";
  process.env.SETTINGS_MANAGEMENT_KEY_FILE = "/run/secrets/settings-management";
  expect(loadRuntimeConfig()).toMatchObject({settingsManagementEnabled:true,settingsManagementKeyFile:"/run/secrets/settings-management"});
  expect(JSON.stringify(loadRuntimeConfig())).not.toContain("never-load-direct-key");
});

// These remain deployment ceilings after migrating preferences to the database.
it.each([
  ["AI_AUTHORING_JOBS_ENABLED", "aiAuthoringJobsEnabled"],
  ["AI_STORY_SOURCE_AUTHORING_ENABLED", "aiStorySourceAuthoringEnabled"],
  ["CAST_EDITING_ENABLED", "castEditingEnabled"], ["CAST_DISCOVERY_ENABLED", "castDiscoveryEnabled"],
  ["CAST_AUTO_MATCH_ENABLED", "castAutoMatchEnabled"], ["CAST_CONTEXT_ENABLED", "castContextEnabled"],
  ["CAST_BACKFILL_ENABLED", "castBackfillEnabled"], ["WORLD_SHARING_ENABLED", "worldSharingEnabled"],
  ["SYSTEM_ARCHIVE_ENABLED", "systemArchiveEnabled"]
] as const)("retains explicit deployment disable %s", (environmentName, field) => {
  minimumEnvironment();
  process.env[environmentName] = "false";
  expect(loadRuntimeConfig()[field]).toBe(false);
});
