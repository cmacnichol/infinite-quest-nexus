import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";
import { parseExactOriginList } from "../../security/src/exact-origins.js";

export type RuntimeSecurityConfig = {
  corsAllowedOrigins: string[];
  providerNetworkAllowlist: string[];
  cspImageAllowedOrigins: string[];
  apiDefaultBodyLimitBytes: number;
  apiImportBodyLimitBytes: number;
  apiAssetBodyLimitBytes: number;
  apiRateLimitWindowSeconds: number;
  apiRateLimitProviderRequests: number;
  apiRateLimitGenerationRequests: number;
  apiRateLimitImportRequests: number;
  apiConcurrencyProviderRequests: number;
  apiConcurrencyImportRequests: number;
  trustProxyHops: number;
};

export type ArchiveLimits = {
  maxCompressedBytes: number;
  maxUncompressedBytes: number;
  maxEntries: number;
  maxExpansionRatio: number;
  maxManifestBytes: number;
  maxJsonEntryBytes: number;
  maxOriginalImageBytes: number;
};

export type RuntimeConfig = {
  /** Active installation revision; internal transfer provenance, never portable. */
  instanceSettingsRevision?: string;
  logLevel?: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  instanceSettingsAccessMode?: "protected" | "local-single-user";
  settingsManagementEnabled?: boolean;
  settingsManagementKeyFile?: string | undefined;
  instanceSettingsPolicyFile?: string | undefined;
  role: "all" | "api" | "worker" | "migrate";
  host: string;
  port: number;
  databaseUrl: string;
  databaseMaxConnections: number;
  migrationDirectory: string;
  migrationWaitSeconds: number;
  allowMaintenanceMigrations: boolean;
  workerPollIntervalMs: number;
  workerLeaseSeconds: number;
  workerGenerationConcurrency: number;
  aiAuthoringJobsEnabled?: boolean;
  /** Source intake/execution can pause independently while durable P2 jobs remain available. */
  aiStorySourceAuthoringEnabled?: boolean;
  /** Enables v2/v3 prepared text plans consistently across API enqueue and workers. */
  nativeTextExecutionPlanAdmission?: boolean;
  legacyWebRoot: string;
  nextWebRoot: string;
  assetStorageDriver: "filesystem";
  assetStorageRoot: string;
  archiveStorageRoot: string;
  archivePreviewTtlSeconds: number;
  systemArchiveArtifactTtlSeconds: number;
  systemArchiveEnabled?: boolean;
  systemArchiveUploadTtlSeconds?: number;
  systemArchiveChunkBytes?: number;
  systemArchiveAllowLimitIncrease?: boolean;
  systemArchiveAllowUnknownFreeSpace?: boolean;
  campaignArchiveLimits: ArchiveLimits;
  systemArchiveLimits: ArchiveLimits;
  credentialEncryptionKey: string;
  worldSharingEnabled?: boolean;
  castEditingEnabled?: boolean;
  castDiscoveryEnabled?: boolean;
  castLifecycleEnabled?: boolean;
  castPresetsEnabled?: boolean;
  castContextWithoutDiscoveryEnabled?: boolean;
  castAutoMatchEnabled?: boolean;
  castContextEnabled?: boolean;
  /** New eligible jobs use v5 unless an operator performs a compatible-reader rollback. */
  historyCoverageEnabled?: boolean;
  /** New jobs with history coverage freeze the stable-prefix context order. Frozen jobs keep their own order. */
  stablePrefixContextEnabled?: boolean;
  castBackfillEnabled?: boolean;
  textProviderConcurrency?: number;
  /** Operator capability ceiling; defaults to R3 for Max campaign memory. */
  storyMemoryCapability?: "r1" | "r2" | "r3" | null;
  /** Enables R3 enforce enrollments; enabled by default for Max. */
  storyMemoryEnforceEnabled?: boolean;
  security: RuntimeSecurityConfig;
};

function secretSetting(name: string): string {
  const direct = process.env[name]?.trim();
  if (direct) return direct;
  const file = process.env[`${name}_FILE`]?.trim();
  if (!file) return "";
  return readFileSync(file, "utf8").trim();
}

function integerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
  const parsed = Number.parseInt(process.env[name] ?? "", 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(minimum, Math.min(maximum, parsed));
}

function boundedArchiveIntegerSetting(
  name: string,
  fallback: number,
  minimum: number,
  maximum: number
): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const normalized = raw.trim();
  if (!/^-?\d+$/.test(normalized)) {
    throw new Error(`${name} must be a whole safe integer.`);
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${name} must be a whole safe integer.`);
  }
  return Math.max(minimum, Math.min(maximum, parsed));
}

function archiveLimitsSetting(
  scope: "CAMPAIGN" | "SYSTEM",
  approved: Pick<ArchiveLimits, "maxCompressedBytes" | "maxUncompressedBytes" | "maxEntries"> &
    Partial<Pick<ArchiveLimits, "maxManifestBytes">>,
  allowIncrease = false
): ArchiveLimits {
  const prefix = `${scope}_ARCHIVE`;
  const approvedManifestBytes = approved.maxManifestBytes ?? 5_242_880;
  const maximum = (approvedMaximum: number): number => allowIncrease
    ? Number.MAX_SAFE_INTEGER
    : approvedMaximum;
  return {
    maxCompressedBytes: boundedArchiveIntegerSetting(`${prefix}_MAX_COMPRESSED_BYTES`, approved.maxCompressedBytes, 1, maximum(approved.maxCompressedBytes)),
    maxUncompressedBytes: boundedArchiveIntegerSetting(`${prefix}_MAX_UNCOMPRESSED_BYTES`, approved.maxUncompressedBytes, 1, maximum(approved.maxUncompressedBytes)),
    maxEntries: boundedArchiveIntegerSetting(`${prefix}_MAX_ENTRIES`, approved.maxEntries, 1, maximum(approved.maxEntries)),
    maxExpansionRatio: boundedArchiveIntegerSetting(`${prefix}_MAX_EXPANSION_RATIO`, 100, 1, maximum(100)),
    maxManifestBytes: boundedArchiveIntegerSetting(
      `${prefix}_MAX_MANIFEST_BYTES`,
      approvedManifestBytes,
      1,
      maximum(approvedManifestBytes),
    ),
    maxJsonEntryBytes: boundedArchiveIntegerSetting(`${prefix}_MAX_JSON_ENTRY_BYTES`, 1_073_741_824, 1, maximum(1_073_741_824)),
    maxOriginalImageBytes: boundedArchiveIntegerSetting(`${prefix}_MAX_ORIGINAL_IMAGE_BYTES`, 26_214_400, 1, maximum(26_214_400))
  };
}

function requiredIntegerSetting(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

function workerGenerationConcurrencySetting(): number {
  const raw = process.env.WORKER_GENERATION_CONCURRENCY;
  if (raw === undefined) return 1;
  const normalized = raw.trim();
  if (!/^\d+$/u.test(normalized)) {
    throw new Error("WORKER_GENERATION_CONCURRENCY must be an integer between 1 and 4.");
  }
  const parsed = Number(normalized);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 4) {
    throw new Error("WORKER_GENERATION_CONCURRENCY must be an integer between 1 and 4.");
  }
  return parsed;
}

const BUILT_IN_PROVIDER_ALLOWLIST = ["localhost", "127.0.0.0/8", "::1/128"] as const;

function normalizeProviderAllowlistEntry(value: string): string {
  const entry = value.trim().toLowerCase();
  const cidrParts = entry.split("/");
  if (cidrParts.length > 2) {
    throw new Error(`PROVIDER_NETWORK_ALLOWLIST contains an invalid CIDR '${value}'.`);
  }
  const [address = "", prefixText] = cidrParts;
  if (prefixText !== undefined) {
    const family = isIP(address);
    const prefix = /^\d+$/.test(prefixText) ? Number(prefixText) : Number.NaN;
    const maximum = family === 4 ? 32 : family === 6 ? 128 : -1;
    if (!Number.isInteger(prefix) || prefix < 0 || prefix > maximum) {
      throw new Error(`PROVIDER_NETWORK_ALLOWLIST contains an invalid CIDR '${value}'.`);
    }
    return `${address}/${prefix}`;
  }
  if (isIP(entry)) return entry;
  if (!/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(entry)) {
    throw new Error(`PROVIDER_NETWORK_ALLOWLIST contains an invalid hostname '${value}'.`);
  }
  return entry;
}

export function parseProviderAllowlist(value: string | undefined): string[] {
  const configured = value?.split(",").map((entry) => entry.trim()).filter(Boolean) ?? [];
  return [...new Set([...BUILT_IN_PROVIDER_ALLOWLIST, ...configured.map(normalizeProviderAllowlistEntry)])];
}

function booleanSetting(name: string, fallback: boolean): boolean {
  const value = process.env[name]?.trim().toLowerCase();
  if (!value) return fallback;
  if (["1", "true", "yes", "on"].includes(value)) return true;
  if (["0", "false", "no", "off"].includes(value)) return false;
  throw new Error(`${name} must be true or false.`);
}

function storyMemoryCapabilitySetting(): "r1" | "r2" | "r3" | null {
  const raw = process.env.STORY_MEMORY_CAPABILITY?.trim().toLowerCase();
  if (!raw) return "r3";
  if (raw === "off") return null;
  if (raw === "r1" || raw === "r2" || raw === "r3") return raw;
  throw new Error("STORY_MEMORY_CAPABILITY must be off, r1, r2, or r3.");
}

export function loadRuntimeConfig(): RuntimeConfig {
  const roleValue = process.env.APP_ROLE ?? process.argv[2] ?? "all";
  if (!(["all", "api", "worker", "migrate"] as const).includes(roleValue as RuntimeConfig["role"])) {
    throw new Error(`Unsupported APP_ROLE '${roleValue}'. Expected all, api, worker, or migrate.`);
  }
  const accessMode = process.env.INSTANCE_SETTINGS_ACCESS_MODE?.trim() || "protected";
  if (accessMode !== "protected" && accessMode !== "local-single-user") throw new Error("INSTANCE_SETTINGS_ACCESS_MODE must be protected or local-single-user.");
  if (accessMode === "local-single-user" && roleValue !== "all") throw new Error("local-single-user requires APP_ROLE=all.");
  if (accessMode === "local-single-user" && process.env.COMPOSE_APP_BIND_ADDRESS !== undefined && process.env.COMPOSE_APP_BIND_ADDRESS !== "127.0.0.1") throw new Error("local-single-user Compose deployments require APP_BIND_ADDRESS=127.0.0.1.");
  if (accessMode === "local-single-user" && requiredIntegerSetting("TRUST_PROXY_HOPS", 0, 0, 16) !== 0) throw new Error("local-single-user requires TRUST_PROXY_HOPS=0.");
  const databaseUrl = secretSetting("DATABASE_URL");
  if (!databaseUrl) throw new Error("DATABASE_URL is required.");
  const workerGenerationConcurrency = workerGenerationConcurrencySetting();
  const databaseMaxConnections = integerSetting(
    "DATABASE_MAX_CONNECTIONS",
    roleValue === "worker" ? 8 : 12,
    2,
    100
  );
  const requiredWorkerConnections = roleValue === "worker"
    ? workerGenerationConcurrency + 4
    : roleValue === "all"
      ? workerGenerationConcurrency + 8
      : 0;
  if (databaseMaxConnections < requiredWorkerConnections) {
    throw new Error(
      `DATABASE_MAX_CONNECTIONS must be at least ${requiredWorkerConnections} for APP_ROLE=${roleValue} `
      + `when WORKER_GENERATION_CONCURRENCY=${workerGenerationConcurrency}.`
    );
  }
  const systemArchiveAllowLimitIncrease = booleanSetting("SYSTEM_ARCHIVE_ALLOW_LIMIT_INCREASE", false);
  const castEditingEnabled = booleanSetting("CAST_EDITING_ENABLED", true);
  const castPresetsEnabled = booleanSetting("CAST_PRESETS_ENABLED", true) && castEditingEnabled;
  const castContextWithoutDiscoveryEnabled = booleanSetting("CAST_CONTEXT_WITHOUT_DISCOVERY_ENABLED", false) && castEditingEnabled;
  const castDiscoveryEnabled = booleanSetting("CAST_DISCOVERY_ENABLED", true) && castEditingEnabled;

  return {
    logLevel: (process.env.LOG_LEVEL || "info") as NonNullable<RuntimeConfig["logLevel"]>,
    instanceSettingsAccessMode: accessMode,
    settingsManagementEnabled: process.env.SETTINGS_MANAGEMENT_ENABLED === "true",
    settingsManagementKeyFile: process.env.SETTINGS_MANAGEMENT_KEY_FILE?.trim() || undefined,
    instanceSettingsPolicyFile: process.env.INSTANCE_SETTINGS_POLICY_FILE?.trim() || undefined,
    role: roleValue as RuntimeConfig["role"],
    host: process.env.APP_HOST?.trim() || "0.0.0.0",
    port: integerSetting("APP_PORT", 8080, 1, 65535),
    databaseUrl,
    databaseMaxConnections,
    migrationDirectory: resolve(process.env.MIGRATION_DIRECTORY?.trim() || "database/migrations"),
    migrationWaitSeconds: integerSetting("MIGRATION_WAIT_SECONDS", 120, 10, 3600),
    allowMaintenanceMigrations: booleanSetting("ALLOW_MAINTENANCE_MIGRATIONS", false),
    workerPollIntervalMs: integerSetting("WORKER_POLL_INTERVAL_MS", 2000, 250, 60000),
    workerLeaseSeconds: integerSetting("WORKER_LEASE_SECONDS", 60, 15, 3600),
    workerGenerationConcurrency,
    aiAuthoringJobsEnabled: booleanSetting("AI_AUTHORING_JOBS_ENABLED", false),
    aiStorySourceAuthoringEnabled: booleanSetting("AI_STORY_SOURCE_AUTHORING_ENABLED", true),
    nativeTextExecutionPlanAdmission: booleanSetting("NATIVE_TEXT_EXECUTION_PLAN_ADMISSION", false),
    legacyWebRoot: resolve(process.env.LEGACY_WEB_ROOT?.trim() || "apps/web/dist"),
    nextWebRoot: resolve(process.env.NEXT_WEB_ROOT?.trim() || "apps/web-next/dist"),
    assetStorageDriver: "filesystem",
    assetStorageRoot: resolve(process.env.ASSET_STORAGE_ROOT?.trim() || "local-data/assets"),
    archiveStorageRoot: resolve(process.env.ARCHIVE_STORAGE_ROOT?.trim() || "local-data/archives"),
    archivePreviewTtlSeconds: boundedArchiveIntegerSetting("ARCHIVE_PREVIEW_TTL_SECONDS", 1800, 60, 86400),
    systemArchiveArtifactTtlSeconds: boundedArchiveIntegerSetting("SYSTEM_ARCHIVE_ARTIFACT_TTL_SECONDS", 86400, 300, 604800),
    systemArchiveEnabled: booleanSetting("SYSTEM_ARCHIVE_ENABLED", true),
    systemArchiveUploadTtlSeconds: boundedArchiveIntegerSetting("SYSTEM_ARCHIVE_UPLOAD_TTL_SECONDS", 86_400, 300, 604_800),
    systemArchiveChunkBytes: boundedArchiveIntegerSetting("SYSTEM_ARCHIVE_CHUNK_BYTES", 16_777_216, 1_048_576, 67_108_864),
    systemArchiveAllowLimitIncrease,
    systemArchiveAllowUnknownFreeSpace: booleanSetting("SYSTEM_ARCHIVE_ALLOW_UNKNOWN_FREE_SPACE", false),
    campaignArchiveLimits: archiveLimitsSetting("CAMPAIGN", {
      maxCompressedBytes: 2_147_483_648,
      maxUncompressedBytes: 21_474_836_480,
      maxEntries: 100_000
    }),
    systemArchiveLimits: archiveLimitsSetting("SYSTEM", {
      maxCompressedBytes: 53_687_091_200,
      maxUncompressedBytes: 214_748_364_800,
      maxEntries: 1_000_000,
      // A System Archive manifest carries the complete image inventory so a
      // restore can validate bindings before it touches destination state.
      maxManifestBytes: 16_777_216,
    }, systemArchiveAllowLimitIncrease),
    credentialEncryptionKey: secretSetting("CREDENTIAL_ENCRYPTION_KEY"),
    worldSharingEnabled: booleanSetting("WORLD_SHARING_ENABLED", false),
    castEditingEnabled,
    castDiscoveryEnabled,
    // Cast editing may be enabled by managed settings after environment bootstrap.
    // Writers check both the deployment gate and effective cast editing.
    castLifecycleEnabled: booleanSetting("CAST_LIFECYCLE_ENABLED", false),
    castPresetsEnabled,
    castContextWithoutDiscoveryEnabled,
    castAutoMatchEnabled: booleanSetting("CAST_AUTO_MATCH_ENABLED", true) && castDiscoveryEnabled,
    castContextEnabled: booleanSetting("CAST_CONTEXT_ENABLED", true) && castEditingEnabled && (castDiscoveryEnabled || castContextWithoutDiscoveryEnabled),
    historyCoverageEnabled: booleanSetting("HISTORY_COVERAGE_ENABLED", true),
    stablePrefixContextEnabled: booleanSetting("STABLE_PREFIX_CONTEXT_ENABLED", false),
    castBackfillEnabled: booleanSetting("CAST_BACKFILL_ENABLED", false) && castDiscoveryEnabled,
    textProviderConcurrency: requiredIntegerSetting("TEXT_PROVIDER_CONCURRENCY", 2, 1, 1000),
    storyMemoryCapability: storyMemoryCapabilitySetting(),
    storyMemoryEnforceEnabled: booleanSetting("STORY_MEMORY_ENFORCE_ENABLED", true),
    security: {
      corsAllowedOrigins: parseExactOriginList(process.env.CORS_ALLOWED_ORIGINS, "CORS_ALLOWED_ORIGINS"),
      providerNetworkAllowlist: parseProviderAllowlist(process.env.PROVIDER_NETWORK_ALLOWLIST),
      cspImageAllowedOrigins: parseExactOriginList(process.env.CSP_IMAGE_ALLOWED_ORIGINS, "CSP_IMAGE_ALLOWED_ORIGINS"),
      apiDefaultBodyLimitBytes: requiredIntegerSetting("API_DEFAULT_BODY_LIMIT_BYTES", 1_048_576, 65_536, 67_108_864),
      apiImportBodyLimitBytes: requiredIntegerSetting("API_IMPORT_BODY_LIMIT_BYTES", 2_147_483_648, 1_048_576, 2_147_483_648),
      apiAssetBodyLimitBytes: requiredIntegerSetting("API_ASSET_BODY_LIMIT_BYTES", 33_554_432, 1_048_576, 67_108_864),
      apiRateLimitWindowSeconds: requiredIntegerSetting("API_RATE_LIMIT_WINDOW_SECONDS", 60, 1, 3_600),
      apiRateLimitProviderRequests: requiredIntegerSetting("API_RATE_LIMIT_PROVIDER_REQUESTS", 10, 1, 10_000),
      apiRateLimitGenerationRequests: requiredIntegerSetting("API_RATE_LIMIT_GENERATION_REQUESTS", 12, 1, 10_000),
      apiRateLimitImportRequests: requiredIntegerSetting("API_RATE_LIMIT_IMPORT_REQUESTS", 4, 1, 10_000),
      apiConcurrencyProviderRequests: requiredIntegerSetting("API_CONCURRENCY_PROVIDER_REQUESTS", 2, 1, 1_000),
      apiConcurrencyImportRequests: requiredIntegerSetting("API_CONCURRENCY_IMPORT_REQUESTS", 1, 1, 1_000),
      trustProxyHops: requiredIntegerSetting("TRUST_PROXY_HOPS", 0, 0, 16)
    }
  };
}
