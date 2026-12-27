import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { buildServer } from "../../services/api/src/server.js";
import { inertStorageServerOptions as serverOptions, testWorldCampaignApplication } from "../helpers/build-server-options.js";
import { createRuntimeProviderAdapter } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { createProviderApplicationAdapter } from "../../services/api/src/provider-application-adapter.js";
import { ProviderHttpError } from "../../packages/story-engine/src/providers.js";
import { responseFailureEvidence } from "../../packages/story-engine/src/provider-failure-diagnostics.js";
import { ProviderModelInventoryError } from "../../packages/story-engine/src/providers/text/openai-responses-models.js";
import type { RuntimeConfig } from "../../packages/database/src/config.js";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { logger } from "../../packages/logger/src/index.js";
import { parseCompleteGeneratedWorld } from "../../packages/domain/src/generated-world.js";
import { createProviderNetworkPolicy, ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import { createProviderTransport } from "../../packages/story-engine/src/provider-transport.js";
import { ProviderResponseTooLargeError } from "../../packages/story-engine/src/provider-response.js";
import { ProviderTransportError } from "../../packages/story-engine/src/providers.js";
import { createPostgresCampaignAuthorityAdapters } from "../../packages/database/src/campaign-state-repository.js";
import { runPostgresWorldCampaignCommandWithClient } from "../../packages/database/src/world-campaign-transaction.js";
import { generationStreamSnapshotSchema } from "../../packages/contracts/src/generation.js";
import {
  generatedWorldProviderError,
  incompleteGeneratedWorldError
} from "../../services/runtime/src/provider-world-generation-adapter.js";
import { AuthoringResponseError } from "../../services/runtime/src/authoring-response-adapter.js";

function makeConfig(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return {
    role: "all",
    host: "127.0.0.1",
    port: 8080,
    databaseUrl: "postgresql://mock@localhost:5432/mock",
    databaseMaxConnections: 2,
    migrationDirectory: resolve("database/migrations"),
    migrationWaitSeconds: 10,
    allowMaintenanceMigrations: false,
    workerPollIntervalMs: 1000,
    workerLeaseSeconds: 60,
    workerGenerationConcurrency: 1,
    legacyWebRoot: resolve("apps/web/public"),
    nextWebRoot: resolve("apps/web-next"),
    assetStorageDriver: "filesystem",
    assetStorageRoot: resolve("local-data/assets"),
    archiveStorageRoot: resolve("local-data/archives"),
    archivePreviewTtlSeconds: 1_800,
    systemArchiveArtifactTtlSeconds: 86_400,
    systemArchiveUploadTtlSeconds: 86_400,
    systemArchiveChunkBytes: 16_777_216,
    campaignArchiveLimits: {
      maxCompressedBytes: 2_147_483_648,
      maxUncompressedBytes: 21_474_836_480,
      maxEntries: 100_000,
      maxExpansionRatio: 100,
      maxManifestBytes: 5_242_880,
      maxJsonEntryBytes: 1_073_741_824,
      maxOriginalImageBytes: 26_214_400
    },
    systemArchiveLimits: {
      maxCompressedBytes: 53_687_091_200,
      maxUncompressedBytes: 214_748_364_800,
      maxEntries: 1_000_000,
      maxExpansionRatio: 100,
      maxManifestBytes: 5_242_880,
      maxJsonEntryBytes: 1_073_741_824,
      maxOriginalImageBytes: 26_214_400
    },
    credentialEncryptionKey: "",
    security: {
      corsAllowedOrigins: [],
      providerNetworkAllowlist: ["localhost", "127.0.0.0/8", "::1/128"],
      cspImageAllowedOrigins: [],
      apiDefaultBodyLimitBytes: 1_048_576,
      apiImportBodyLimitBytes: 16_777_216,
      apiAssetBodyLimitBytes: 33_554_432,
      apiRateLimitWindowSeconds: 60,
      apiRateLimitProviderRequests: 10,
      apiRateLimitGenerationRequests: 12,
      apiRateLimitImportRequests: 4,
      apiConcurrencyProviderRequests: 2,
      apiConcurrencyImportRequests: 1,
      trustProxyHops: 0
    },
    ...overrides
  };
}

async function staticRootFixture() {
  const root = await mkdtemp(join(tmpdir(), "infinitequest-static-"));
  const legacyWebRoot = join(root, "legacy");
  const nextWebRoot = join(root, "next");
  await mkdir(join(nextWebRoot, "assets"), { recursive: true });
  await mkdir(legacyWebRoot, { recursive: true });
  await writeFile(join(legacyWebRoot, "index.html"), "<!doctype html><p>legacy nexus shell</p>");
  await writeFile(join(legacyWebRoot, "story.html"), "<!doctype html><p>legacy story shell</p>");
  await writeFile(join(legacyWebRoot, "story-generation-cancellation.js"), "export const stable = true;");
  await writeFile(join(legacyWebRoot, "image-library-browser.js"), "export const stable = true;");
  await writeFile(join(nextWebRoot, "index.html"), "<!doctype html><p>replacement app shell</p>");
  await writeFile(join(nextWebRoot, "assets/app-AbCd1234.js"), "export const built = true;");
  await writeFile(join(nextWebRoot, "assets/shell-AbCd1234.html"), "<!doctype html><title>asset</title>");
  await writeFile(join(nextWebRoot, "bootstrap.js"), "export const preview = true;");
  await writeFile(join(root, "secret.txt"), "must not be served");
  return {
    config: makeConfig({ legacyWebRoot, nextWebRoot }),
    cleanup: () => rm(root, { force: true, recursive: true })
  };
}

function multipartArchiveUpload(file: Buffer, destination: Record<string, unknown>) {
  const boundary = "----infinitequest-archive-error";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="broken.zip"\r\nContent-Type: application/zip\r\n\r\n`, "utf8"),
      file,
      Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="destination"\r\n\r\n${JSON.stringify(destination)}\r\n--${boundary}--\r\n`, "utf8")
    ])
  };
}

function multipartFieldUpload(fieldName: string, value: string) {
  const boundary = "----infinitequest-archive-field-limit";
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    payload: Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${fieldName}"\r\n\r\n${value}\r\n--${boundary}--\r\n`,
      "utf8"
    )
  };
}

describe("API server security and CORS headers", () => {
  const mockPool = {
    query: async (sql: string) => ({
      rows: sql.includes("system_key = 'initial-owner'")
        ? [{ id: "11111111-1111-4111-8111-111111111111" }]
        : [],
    }),
  } as unknown as DatabasePool;

  it("uses the active log level for the API logger while retaining environment bootstrap fallback", async () => {
    const previous = process.env.LOG_LEVEL;
    process.env.LOG_LEVEL = "error";
    try {
      const active = await buildServer(serverOptions({ config: makeConfig({ logLevel: "trace" }), pool: mockPool }));
      try { expect(active.log.level).toBe("trace"); } finally { await active.close(); }
      const bootstrap = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
      try { expect(bootstrap.log.level).toBe("error"); } finally { await bootstrap.close(); }
    } finally {
      if (previous === undefined) delete process.env.LOG_LEVEL;
      else process.env.LOG_LEVEL = previous;
    }
  });
  it("fails readiness while the settings runtime is incompatible", async () => {
    const mockPool = { query: async () => ({ rows: [{ database_version: "18", vector_version: "0.8.6" }] }) } as unknown as DatabasePool;
    const app = await buildServer({ ...serverOptions({ config: makeConfig(), pool: mockPool }), settingsReadiness: async () => false });
    try {
      expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
      expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    } finally { await app.close(); }
  });
  it("keeps readiness available while System Import rejects domain mutations", async () => {
    const gateClient = {
      query: vi.fn(async (sql: string) => sql.includes("pg_try_advisory_lock_shared")
        ? { rows: [{ acquired: false }] }
        : { rows: [] }),
      release: vi.fn(),
    };
    const pool = {
      connect: vi.fn(async () => gateClient),
      query: vi.fn(async (sql: string) => sql.includes("current_setting('server_version')")
        ? { rows: [{ database_version: "17.2", vector_version: "0.8.0" }] }
        : { rows: [] }),
    } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({
      config: makeConfig({ systemArchiveEnabled: true }),
      pool,
    }));

    const mutation = await app.inject({
      method: "POST",
      url: "/api/v1/worlds",
      payload: { title: "Blocked while importing" },
    });
    const readiness = await app.inject({ method: "GET", url: "/health/ready" });

    expect(mutation.statusCode).toBe(503);
    expect(mutation.json()).toMatchObject({ code: "system-import-in-progress" });
    expect(readiness.statusCode).toBe(200);
    expect(readiness.json()).toMatchObject({ status: "ready" });
    await app.close();
  });

  it("constructs System Archive routes only when the capability is enabled", async () => {
    const jobId = "22222222-2222-4222-8222-222222222222";
    const getJob = vi.fn(async () => ({
      id: jobId,
      kind: "export" as const,
      status: "queued" as const,
      createdAt: "2026-08-25T12:00:00.000Z",
      updatedAt: "2026-08-25T12:00:00.000Z",
      report: null,
    }));
    const createApiSystemArchive = vi.fn(() => ({
      application: {
        enqueueExport: vi.fn(),
        getJob,
        cancelJob: vi.fn(),
        createUpload: vi.fn(),
        getUpload: vi.fn(),
        cancelUpload: vi.fn(),
        putChunk: vi.fn(),
        completeUpload: vi.fn(),
        previewImport: vi.fn(),
        commitImport: vi.fn(),
      },
      downloads: { metadata: vi.fn(), open: vi.fn() },
    } as never));

    const disabled = await buildServer({
      ...serverOptions({ config: makeConfig({ systemArchiveEnabled: false }), pool: mockPool }),
      createApiSystemArchive,
    });
    expect((await disabled.inject({
      method: "GET",
      url: `/api/v1/system-exports/${jobId}`,
    })).statusCode).toBe(404);
    expect((await disabled.inject({ method: "GET", url: "/api/v1/meta" })).json())
      .toMatchObject({ capabilities: { systemArchive: false, nativeTextExecutionPlans: false } });
    expect(createApiSystemArchive).not.toHaveBeenCalled();
    await disabled.close();

    const enabled = await buildServer({
      ...serverOptions({ config: makeConfig({ systemArchiveEnabled: true }), pool: mockPool }),
      createApiSystemArchive,
    });
    const response = await enabled.inject({
      method: "GET",
      url: `/api/v1/system-exports/${jobId}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect((await enabled.inject({ method: "GET", url: "/api/v1/meta" })).json())
      .toMatchObject({ capabilities: { systemArchive: true, nativeTextExecutionPlans: false } });
    expect(createApiSystemArchive).toHaveBeenCalledOnce();
    expect(getJob).toHaveBeenCalledWith({
      ownerUserId: "11111111-1111-4111-8111-111111111111",
      jobId,
    });
    await enabled.close();
  });

  it("advertises native text execution only from the shared runtime admission flag", async () => {
    const app = await buildServer(serverOptions({
      config: makeConfig({ nativeTextExecutionPlanAdmission: true }), pool: mockPool
    }));
    expect((await app.inject({ method: "GET", url: "/api/v1/meta" })).json())
      .toMatchObject({ capabilities: { nativeTextExecutionPlans: true } });
    await app.close();
  });

  it("exposes only sanitized System Archive server errors through the production envelope", async () => {
    const operationJobId = "22222222-2222-4222-8222-222222222222";
    const projectionJobId = "33333333-3333-4333-8333-333333333333";
    const marker = "C:\\private\\story-secret-token.txt";
    const getJob = vi.fn(async ({ jobId }: { jobId: string }) => {
      if (jobId === operationJobId) {
        throw Object.assign(new Error(marker), {
          statusCode: 500,
          code: "story-secret-token",
          details: { rawPath: marker },
        });
      }
      return {
        id: marker,
        kind: "export" as const,
        status: "queued" as const,
        createdAt: "2026-08-25T12:00:00.000Z",
        updatedAt: "2026-08-25T12:00:00.000Z",
        report: null,
      };
    });
    const app = await buildServer({
      ...serverOptions({
        config: makeConfig({ systemArchiveEnabled: true }),
        pool: mockPool,
      }),
      createApiSystemArchive: () => ({
        application: {
          enqueueExport: vi.fn(),
          getJob,
          cancelJob: vi.fn(),
          createUpload: vi.fn(),
          getUpload: vi.fn(),
          cancelUpload: vi.fn(),
          putChunk: vi.fn(),
          completeUpload: vi.fn(),
          previewImport: vi.fn(),
          commitImport: vi.fn(),
        },
        downloads: { metadata: vi.fn(), open: vi.fn() },
      } as never),
    });

    for (const expected of [
      {
        jobId: operationJobId,
        code: "system-archive-operation-failed",
        message: "System Archive operation failed.",
      },
      {
        jobId: projectionJobId,
        code: "system-archive-response-invalid",
        message: "System Archive response failed validation.",
      },
    ]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1/system-exports/${expected.jobId}`,
      });
      const body = response.json();

      expect(response.statusCode).toBe(500);
      expect(body).toMatchObject({
        error: "SystemArchiveError",
        code: expected.code,
        details: {},
      });
      expect(body.message).toBe(`${expected.message} Correlation ID: ${body.correlationId}.`);
      expect(JSON.stringify(body)).not.toContain(marker);
      expect(JSON.stringify(body)).not.toContain("story-secret-token");
    }

    await app.close();
  });

  it("exposes public application metadata without querying the database", async () => {
    const config = makeConfig();
    const mockPool = { query: async () => { throw new Error("Metadata must not query the database."); } } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config, pool: mockPool }));

    const response = await app.inject({ method: "GET", url: "/api/v1/meta" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      application: { name: "Infinite Quest Nexus", version: expect.any(String) }
    });
    expect(response.headers["cache-control"]).toBe("no-store");

    await app.close();
  });

  it("exposes only typed upstream model listing failures", async () => {
    const id = "66666666-6666-4666-8666-666666666666";
    const failure = new ProviderModelInventoryError("model_list_forbidden");
    const evidence = responseFailureEvidence(new Response(null, { status: 503 }),
      { error: { type: "overloaded_error", message: "Private prompt" } }, "parsed");
    const rejected = Object.assign(new ProviderHttpError(503, null, "Private prompt", evidence), { providerRequestId: "private-id" });
    const listModels = vi.fn().mockRejectedValueOnce(failure)
      .mockRejectedValueOnce(rejected)
      .mockRejectedValueOnce(Object.assign(new Error("private"), { name: failure.name, statusCode: 502, expose: true }));
    const providers = createProviderApplicationAdapter({
      application: { listProfiles: vi.fn().mockResolvedValue([{ id, providerRole: "text" }]), listModels },
      runtime: {}, transaction: vi.fn()
    } as never);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool, providers }));
    try {
      const options = { method: "GET" as const, url: `/api/v1/providers/${id}/models?refresh=true` };
      const response = await app.inject(options);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: failure.code, message: expect.stringContaining("HTTP 403") });
      const unavailable = await app.inject(options);
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json()).toMatchObject({
        code: "provider_request_rejected", message: expect.stringContaining("temporarily unavailable"),
        details: { rejection: { reason: "unavailable", type: "overloaded_error" }, httpStatus: 503 }
      });
      expect(unavailable.body).not.toMatch(/private|observedAt/i);
      expect((await app.inject(options)).body).not.toContain("private");
    } finally { await app.close(); }
  });

  it.each(["saved", "candidate"])("reports safe %s model rejections through runtime inventory", async kind => {
    const id = "66666666-6666-4666-8666-666666666666";
    const profile = { name: "Text", providerRole: "text", providerType: "openai_compatible",
      baseUrl: "https://gateway.example/v1", defaultModel: "story-model" };
    const row = {
      id, name: profile.name, provider_type: profile.providerType, provider_role: profile.providerRole,
      base_url: profile.baseUrl, default_model: profile.defaultModel, context_window_tokens: 16_384,
      max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration: {},
      enabled: true, is_default: false, health_status: "unknown", consecutive_failures: 0,
      created_at: new Date(), updated_at: new Date()
    };
    const recordHealth = vi.fn();
    const fetch = vi.fn(async () => Response.json({ error: {
      code: "rate_limit_exceeded", message: "Private prompt. Authorization: Bearer private-key"
    } }, { status: 429, headers: { "x-request-id": "private-id" } }));
    const runtime = createRuntimeProviderAdapter({
      database: { query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 }) } as never,
      credentialSecret: "fixture-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() },
      health: { recordHealth }, responseFormatCapabilities: createProviderResponseFormatCapabilities()
    });
    const providers = createProviderApplicationAdapter({
      application: { listProfiles: async () => [{ id, ...profile }], listModels: runtime.inventory.listModels },
      runtime, transaction: vi.fn()
    } as never);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool, providers }));
    try {
      const response = kind === "saved"
        ? await app.inject({ method: "GET", url: `/api/v1/providers/${id}/models?refresh=true` })
        : await app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { ...profile, apiKey: "private-key" } });
      expect(fetch).toHaveBeenCalledOnce();
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({
        code: "provider_request_rejected", message: expect.stringContaining("rate limit"),
        details: { rejection: { reason: "rate", code: "rate_limit_exceeded" }, httpStatus: 429 }
      });
      expect(response.body).not.toMatch(/private|observedAt|Authorization/i);
      if (kind === "saved") expect(recordHealth).toHaveBeenCalledWith(expect.objectContaining({ diagnosticCode: "rate_limited" }));
      else expect(recordHealth).not.toHaveBeenCalled();
    } finally { await app.close(); }
  });

  it.each([
    ["saved", "lmstudio"], ["candidate", "lmstudio"], ["saved", "openai_compatible"], ["candidate", "openai_compatible"]
  ] as const)("says why a %s %s profile gets no models from a real server, and lists them when the address is right", async (kind, providerType) => {
    const path = providerType === "lmstudio" ? "/api/v1/models" : "/v1/models";
    const answers: Record<string, RequestListener> = {
      "models.test": (_request, response) => { response.end(JSON.stringify(providerType === "lmstudio" ? { models: [{ type: "llm", key: "story-model" }] } : { data: [{ id: "story-model" }] })); },
      "locked.test": (_request, response) => { response.writeHead(401).end("private-answer"); },
      "forbidden.test": (_request, response) => { response.writeHead(403).end("private-answer"); },
      "missing.test": (_request, response) => { response.writeHead(404).end("private-answer"); },
      "page.test": (_request, response) => { response.end("<html>private-answer</html>"); },
      "broken.test": (_request, response) => { response.writeHead(500).end("private-answer"); },
      "moved.test": (_request, response) => { response.writeHead(301, { location: "https://moved.test/private-answer" }).end(); }
    };
    const seen: string[] = [];
    const upstream = createServer((request, response) => {
      const host = String(request.headers.host).split(":")[0]!;
      seen.push(host + request.url);
      answers[host]!(request, response);
    });
    await new Promise<void>(done => upstream.listen(0, "127.0.0.1", done));
    const { port } = upstream.address() as AddressInfo;
    // The names are allowed and the address behind all of them is not.
    const transport = createProviderTransport({
      policy: createProviderNetworkPolicy({
        allowlist: [...Object.keys(answers), "stopped.test", "slow.test"],
        resolver: async hostname => hostname === "unknown.test" ? [] : [{ address: "127.0.0.1", family: 4 }]
      }),
      fetcher: async (input, init) => {
        if (String(input).includes("slow.test")) throw new DOMException("private-answer", "TimeoutError");
        return fetch(input, init);
      }
    });
    const id = "66666666-6666-4666-8666-666666666666";
    const profile = { name: "Text", providerRole: "text", providerType, defaultModel: "story-model" };
    const row = {
      id, name: profile.name, provider_type: providerType, provider_role: "text", base_url: "", default_model: profile.defaultModel, context_window_tokens: 16_384,
      max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration: {}, enabled: true, is_default: false,
      health_status: "unknown", consecutive_failures: 0, created_at: new Date(), updated_at: new Date()
    };
    const runtime = createRuntimeProviderAdapter({
      database: { query: vi.fn(async () => ({ rows: [{ ...row }], rowCount: 1 })) } as never, credentialSecret: "fixture-secret", transport,
      health: { recordHealth: vi.fn() }, responseFormatCapabilities: createProviderResponseFormatCapabilities()
    });
    const providers = createProviderApplicationAdapter({
      application: { listProfiles: async () => [{ id, ...profile }], listModels: runtime.inventory.listModels }, runtime, transaction: vi.fn()
    } as never);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool, providers }));
    const refresh = (baseUrl: string) => {
      row.base_url = baseUrl;
      return kind === "saved" ? app.inject({ method: "GET", url: `/api/v1/providers/${id}/models?refresh=true` })
        : app.inject({ method: "POST", url: "/api/v1/providers/discover-models", payload: { ...profile, baseUrl, apiKey: "private-key" } });
    };
    try {
      for (const [address, code, advice] of [
        [`127.0.0.1:${port}`, "provider_address_not_allowed", "PROVIDER_NETWORK_ALLOWLIST"],
        [`unknown.test:${port}`, "provider_host_not_found", "Check it, or use the IP address."],
        ["stopped.test:1", "provider_unreachable", "Check the address and the port"],
        [`slow.test:${port}`, "provider_no_answer", "raise the request timeout"],
        [`moved.test:${port}`, "provider_redirected", "Enter the final address"],
        [`locked.test:${port}`, "provider_request_rejected", "Check the provider credentials and permissions."],
        [`forbidden.test:${port}`, "model_list_forbidden", "Check what the API key may do"],
        [`missing.test:${port}`, "model_list_not_found", "Check the base URL and the provider type"],
        [`page.test:${port}`, "invalid_model_list", "Check the base URL and the provider type"],
        [`broken.test:${port}`, "provider_request_rejected", "temporarily unavailable"]
      ] as const) {
        const response = await refresh(`http://${address}/v1`);
        expect(response.statusCode, address).toBe(502);
        expect(response.json(), address).toMatchObject({ code, message: expect.stringContaining(advice) });
        // Neither the address, nor the allowed names, nor the key, nor the provider's own words.
        expect(response.body).not.toMatch(/private|127\.0\.0\.1|\.test/);
      }
      expect(seen).not.toContain("127.0.0.1" + path);
      const listed = await refresh(`http://models.test:${port}/v1`);
      expect(listed.statusCode, listed.body).toBe(200);
      expect(listed.json().models).toMatchObject([{ id: "story-model" }]);
      expect(seen.at(-1)).toBe("models.test" + path);
    } finally {
      await app.close();
      await transport.close();
      await new Promise(done => upstream.close(done));
    }
  });

  it("rejects embedding inventory through a text profile, including refresh requests", async () => {
    const providerProfileId = "66666666-6666-4666-8666-666666666666";
    const listModels = vi.fn().mockResolvedValue({
      providerProfileId,
      providerRole: "embedding",
      models: []
    });
    const providers = createProviderApplicationAdapter({
      application: {
        listProfiles: vi.fn().mockResolvedValue([{ id: providerProfileId, providerRole: "text" }]),
        listModels
      },
      runtime: {},
      transaction: vi.fn()
    } as never);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool, providers }));

    const response = await app.inject({
      method: "GET",
      url: `/api/v1/providers/${providerProfileId}/models?providerRole=embedding`
    });

    expect(response.statusCode).toBe(400);
    const refreshed = await app.inject({
      method: "GET",
      url: `/api/v1/providers/${providerProfileId}/models?providerRole=embedding&refresh=true`
    });
    expect(refreshed.statusCode).toBe(400);
    expect(listModels).not.toHaveBeenCalled();
    const invalidRefresh = await app.inject({ method: "GET", url: `/api/v1/providers/${providerProfileId}/models?refresh=invalid` });
    expect(invalidRefresh.statusCode).toBe(400);
    await app.close();
  });

  it("reads a model list for a server choice that is not saved, and refuses one that the profile cannot have", async () => {
    const providerProfileId = "66666666-6666-4666-8666-666666666666";
    const profile = { id: providerProfileId, providerRole: "text", providerType: "openai_compatible", baseUrl: "https://studio.invalid/v1", configuration: {} };
    const listModels = vi.fn().mockResolvedValue({ providerProfileId, providerRole: "text", models: [] });
    const listProfiles = vi.fn().mockResolvedValue([profile]);
    const providers = createProviderApplicationAdapter({ application: { listProfiles, listModels }, runtime: {}, transaction: vi.fn() } as never);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool, providers }));
    const status = async (query: string) => (await app.inject({ method: "GET", url: `/api/v1/providers/${providerProfileId}/models?refresh=true${query}` })).statusCode;

    expect(await status("")).toBe(200);
    expect(listModels.mock.lastCall?.[0]).not.toHaveProperty("compatibleServer");
    expect(await status("&compatibleServer=lmstudio")).toBe(200);
    expect(listModels.mock.lastCall?.[0]).toMatchObject({ providerProfileId, refresh: true, compatibleServer: "lmstudio" });
    expect(await status("&compatibleServer=")).toBe(200);
    expect(listModels.mock.lastCall?.[0]).toMatchObject({ compatibleServer: "" });
    expect(await status("&compatibleServer=unknown")).toBe(400);
    listProfiles.mockResolvedValue([{ ...profile, providerType: "openai" }]);
    expect(await status("&compatibleServer=lmstudio")).toBe(400);
    expect(listModels).toHaveBeenCalledTimes(3);
    await app.close();
  });

  it("echoes a correlation ID on adopted API routes", async () => {
    const ownerId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const pool = {
      query: async (text: string) => text.includes("system_key = 'initial-owner'")
        ? { rows: [{ id: ownerId }] }
        : { rows: [] }
    } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config: makeConfig(), pool }));

    const generated = await app.inject({ method: "GET", url: "/api/v1/worlds" });
    const echoed = await app.inject({
      method: "GET",
      url: "/api/v1/worlds",
      headers: { "x-correlation-id": "support-correlation-123" }
    });

    expect(generated.statusCode).toBe(200);
    expect(generated.headers["x-correlation-id"]).toEqual(expect.any(String));
    expect(generated.headers["x-correlation-id"]).not.toBe("");
    expect(echoed.statusCode).toBe(200);
    expect(echoed.headers["x-correlation-id"]).toBe("support-correlation-123");
    await app.close();
  });

  const campaign = "22222222-2222-4222-8222-222222222222";
  it.each([
    ["/", "/app/"],
    ["/index.html", "/app/"],
    ["/nexus", "/app/"],
    ["/nexus/", "/app/"],
    ["/nexus/index.html", "/app/"],
    ["/story", "/app/story"],
    [`/story/${campaign}`, `/app/story/${campaign}`],
    [`/story/${campaign}?turn=12`, `/app/story/${campaign}?turn=12`],
    [`/story/${campaign}?turn=x`, `/app/story/${campaign}`],
    [`/story/${campaign}?character=abc`, `/app/story/${campaign}#characters`],
    ["/story/%2F%2Fexample.com", "/app/story/%2F%2Fexample.com"]
  ])("forwards %s to %s for now", async (url, target) => {
    const config = makeConfig();
    const mockPool = { query: async () => ({ rows: [] }) } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config, pool: mockPool }));

    const response = await app.inject({ method: "GET", url });

    expect(response.statusCode).toBe(302);
    expect(response.headers.location).toBe(target);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["content-type"] ?? "").not.toContain("text/html");
    expect(response.payload).not.toContain("<!DOCTYPE html>");

    await app.close();
  });

  it("serves the replacement app root and extensionless deep links with HTML no-cache", async () => {
    const fixture = await staticRootFixture();
    const app = await buildServer(serverOptions({ config: fixture.config, pool: mockPool }));

    try {
      const redirect = await app.inject({ method: "GET", url: "/app" });
      expect(redirect.statusCode).toBe(308);
      expect(redirect.headers.location).toBe("/app/");

      for (const url of ["/app/", "/app/campaigns/example/play"]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode).toBe(200);
        expect(response.payload).toContain("replacement app shell");
        expect(response.headers["cache-control"]).toBe("no-cache");
        expect(response.headers["content-security-policy"]).toContain("script-src 'self'");
        expect(response.headers["content-security-policy"]).toContain("style-src 'self'");
        expect(response.headers["content-security-policy"]).toContain("connect-src 'self'");
        expect(response.headers["content-security-policy"]).not.toContain("unsafe-inline");
      }
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  it("caches only generated content-hashed replacement assets as immutable", async () => {
    const fixture = await staticRootFixture();
    const app = await buildServer(serverOptions({ config: fixture.config, pool: mockPool }));

    try {
      const hashed = await app.inject({ method: "GET", url: "/app/assets/app-AbCd1234.js" });
      const hashShapedHtml = await app.inject({
        method: "GET",
        url: "/app/assets/shell-AbCd1234.html"
      });
      const stable = await app.inject({ method: "GET", url: "/app/bootstrap.js" });
      const legacyStableAssets = await Promise.all([
        app.inject({ method: "GET", url: "/nexus/story-generation-cancellation.js" }),
        app.inject({ method: "GET", url: "/nexus/image-library-browser.js" })
      ]);

      expect(hashed.statusCode).toBe(200);
      expect(hashed.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(hashShapedHtml.statusCode).toBe(200);
      expect(hashShapedHtml.headers["cache-control"]).toBe("no-cache");
      expect(stable.statusCode).toBe(200);
      expect(stable.headers["cache-control"]).toBe("no-cache");
      for (const response of legacyStableAssets) {
        expect(response.statusCode).toBe(200);
        expect(response.headers["cache-control"]).toBe("no-cache");
      }
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  it("keeps missing assets, reserved routes, and traversal attempts out of app fallback", async () => {
    const fixture = await staticRootFixture();
    const app = await buildServer(serverOptions({ config: fixture.config, pool: mockPool }));

    try {
      for (const url of [
        "/app/assets/missing.js",
        "/app/assets/missing",
        "/app/assets/missing/",
        "/app/missing.svg",
        "/app/%2e%2e/secret.txt",
        "/app/..%2fsecret.txt",
        "/api/v1/not-real",
        "/health/not-real",
        "/nexus/not-real.js",
        "/vendor/not-real.js"
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.statusCode, url).toBe(404);
        expect(response.payload, url).not.toContain("replacement app shell");
        expect(response.payload, url).not.toContain("must not be served");
      }

      for (const url of [
        "/api/v1/not-real",
        "/health/not-real",
        "/nexus/not-real.js",
        "/vendor/not-real.js"
      ]) {
        const response = await app.inject({ method: "GET", url });
        expect(response.json()).toEqual({
          message: `Route GET:${url} not found`,
          error: "Not Found",
          statusCode: 404
        });
      }

      const story = await app.inject({ method: "GET", url: "/old/story/not-real" });
      expect(story.statusCode).toBe(200);
      expect(story.payload).toContain("legacy story shell");
      expect(story.payload).not.toContain("replacement app shell");

      const api = await app.inject({ method: "GET", url: "/api/v1/not-real" });
      expect(api.headers["cache-control"]).toBe("no-store");
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  it("keeps the old interface under /old/", async () => {
    const fixture = await staticRootFixture();
    const app = await buildServer(serverOptions({ config: fixture.config, pool: mockPool }));

    try {
      const nexus = await app.inject({ method: "GET", url: "/old/" });
      const story = await app.inject({ method: "GET", url: "/old/story" });

      expect(nexus.statusCode).toBe(200);
      expect(nexus.payload).toContain("legacy nexus shell");
      expect(nexus.headers["cache-control"]).toBe("no-cache");
      expect(story.statusCode).toBe(200);
      expect(story.payload).toContain("legacy story shell");
      expect(story.headers["cache-control"]).toBe("no-cache");
    } finally {
      await app.close();
      await fixture.cleanup();
    }
  });

  it("allows origin-less and exact same-origin requests", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
    const sameOrigin = await app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "localhost:8080", origin: "http://localhost:8080" }
    });
    expect(sameOrigin.statusCode).toBe(200);
    expect(sameOrigin.headers["access-control-allow-origin"]).toBe("http://localhost:8080");
    expect(sameOrigin.headers["access-control-allow-credentials"]).toBeUndefined();
    await app.close();
  });

  it("rejects hostile origins and hostile preflights", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    for (const method of ["GET", "OPTIONS"] as const) {
      const response = await app.inject({
        method,
        url: "/health/live",
        headers: { host: "nexus.test", origin: "https://evil.test" }
      });
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({
        error: "ORIGIN_NOT_ALLOWED"
      });
    }
    await app.close();
  });

  it("rejects DNS-rebinding requests whose hostile Origin matches a hostile Host", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/providers/discover-models",
      headers: { host: "evil.test", origin: "http://evil.test", "content-type": "application/json" },
      payload: {}
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: "ORIGIN_NOT_ALLOWED" });
    await app.close();
  });

  it("rejects malformed Host headers with the typed origin error", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    const response = await app.inject({
      method: "GET",
      url: "/health/live",
      headers: { host: "localhost:not-a-port" }
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({
      error: "ORIGIN_NOT_ALLOWED"
    });
    await app.close();
  });

  it("sends the enforced CSP without unsafe-inline", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    const response = await app.inject({ method: "GET", url: "/health/live" });
    expect(response.headers["content-security-policy"]).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src 'self'; font-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
    );
    expect(response.headers["strict-transport-security"]).toBeUndefined();
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    await app.close();
  });

  it("accepts forwarded HTTPS only with the configured trusted proxy hops", async () => {
    const directHttp = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    expect((await directHttp.inject({ method: "GET", url: "/health/live" })).headers["strict-transport-security"]).toBeUndefined();
    expect((await directHttp.inject({
      method: "GET", url: "/health/live",
      headers: { "x-forwarded-proto": "https", host: "localhost:8080" }
    })).headers["strict-transport-security"]).toBeUndefined();
    await directHttp.close();

    const proxied = await buildServer(serverOptions({
      config: makeConfig({ security: { ...makeConfig().security, trustProxyHops: 1 } }),
      pool: mockPool
    }));
    const response = await proxied.inject({
      method: "GET",
      url: "/health/live",
      headers: { "x-forwarded-proto": "https", host: "localhost:8080" }
    });
    expect(response.headers["strict-transport-security"]).toBe("max-age=31536000; includeSubDomains");
    await proxied.close();
  });

  it("returns 400 InvalidUuidError when PostgreSQL throws 22P02 invalid uuid syntax", async () => {
    const config = makeConfig();
    const mockPool = {
      query: async () => {
        const error = Object.assign(new Error('invalid input syntax for type uuid: "not-a-uuid"'), { code: "22P02" });
        throw error;
      }
    } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config, pool: mockPool }));

    const response = await app.inject({
      method: "GET",
      url: "/api/v1/session"
    });

    expect(response.statusCode).toBe(400);
    const body = JSON.parse(response.payload);
    expect(body.error).toBe("InvalidUuidError");
    expect(body.message).toContain("The provided ID is not a valid UUID.");

    await app.close();
  });

  it("exposes typed safe archive errors without filesystem paths or raw payloads", async () => {
    const root = await mkdtemp(join(tmpdir(), "infinitequest-archive-error-"));
    const upload = multipartArchiveUpload(Buffer.from("not a zip archive", "utf8"), { kind: "embedded" });
    const app = await buildServer(serverOptions({
      config: makeConfig({ assetStorageRoot: join(root, "assets"), archiveStorageRoot: join(root, "archives") }),
      pool: mockPool
    }));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/imports/campaign-archive/preview",
        headers: { "content-type": upload.contentType },
        payload: upload.payload
      });

      expect(response.statusCode).toBe(400);
      expect(response.json()).toMatchObject({ error: "archive-format-unrecognized", details: {} });
      expect(response.payload).not.toContain(root);
      expect(response.payload).not.toContain("not a zip archive");
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("caps Campaign Archive multipart uploads at the API import body limit", async () => {
    const baseConfig = makeConfig();
    const root = await mkdtemp(join(tmpdir(), "infinitequest-archive-limit-"));
    const config = makeConfig({
      assetStorageRoot: join(root, "assets"),
      archiveStorageRoot: join(root, "archives"),
      campaignArchiveLimits: {
        ...baseConfig.campaignArchiveLimits,
        maxCompressedBytes: 4_096,
        maxJsonEntryBytes: 4_096
      },
      security: {
        ...baseConfig.security,
        apiDefaultBodyLimitBytes: 4_096,
        apiImportBodyLimitBytes: 256
      }
    });
    const upload = multipartArchiveUpload(Buffer.alloc(512, 0x61), { kind: "embedded" });
    const app = await buildServer(serverOptions({ config, pool: mockPool }));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/imports/campaign-archive/preview",
        headers: { "content-type": upload.contentType },
        payload: upload.payload
      });

      expect(response.statusCode).toBe(413);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("caps legacy import override fields at the API import body limit", async () => {
    const baseConfig = makeConfig();
    const root = await mkdtemp(join(tmpdir(), "infinitequest-legacy-import-limit-"));
    const config = makeConfig({
      assetStorageRoot: join(root, "assets"),
      archiveStorageRoot: join(root, "archives"),
      campaignArchiveLimits: {
        ...baseConfig.campaignArchiveLimits,
        maxCompressedBytes: 4_096,
        maxJsonEntryBytes: 4_096
      },
      security: {
        ...baseConfig.security,
        apiDefaultBodyLimitBytes: 4_096,
        apiImportBodyLimitBytes: 256
      }
    });
    const upload = multipartFieldUpload(
      "requestOverrides",
      JSON.stringify({ sourceName: "oversized", padding: "x".repeat(512) })
    );
    const app = await buildServer(serverOptions({ config, pool: mockPool }));
    try {
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/imports/legacy-story",
        headers: { "content-type": upload.contentType },
        payload: upload.payload
      });

      expect(response.statusCode).toBe(413);
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  });

  it("exposes only safe structured generated-world validation details", async () => {
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generated-world-error", async () => {
      try {
        parseCompleteGeneratedWorld({
          world: { title: "PRIVATE_PROVIDER_WORLD" },
          playableCharacters: []
        });
      } catch (error) {
        throw incompleteGeneratedWorldError(error);
      }
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/generated-world-error",
      headers: { "x-correlation-id": "generated-world-test" }
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      message: expect.stringContaining("Correlation ID: generated-world-test."),
      correlationId: "generated-world-test",
      details: {
        code: "incomplete_generated_world",
        issues: expect.arrayContaining([
          expect.objectContaining({ path: "world.genre" })
        ])
      }
    });
    expect(response.payload).not.toContain("PRIVATE_PROVIDER_WORLD");

    await app.close();
  });

  it("projects only the closed authoring failure and safe log fields", async () => {
    const marker = "PRIVATE_AUTHORING_PROVIDER_RESPONSE";
    const errorLogs: unknown[] = [];
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/authoring-error", async (request) => {
      (request.log as unknown as { error: (...args: unknown[]) => void }).error = (...args) => errorLogs.push(args);
      const error = new AuthoringResponseError({
        code: "invalid_authoring_output", stage: "character", retryable: true,
        issues: [{ path: "profile.story.background", code: "missing", message: "Character background is required." }]
      });
      Object.assign(error, { details: { raw: marker }, issues: [{ message: marker }], cause: new Error(marker) });
      throw error;
    });
    const response = await app.inject({ method: "GET", url: "/test/authoring-error", headers: { "x-correlation-id": "authoring-test" } });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      code: "invalid_authoring_output", correlationId: "authoring-test",
      details: { code: "invalid_authoring_output", stage: "character", correlationId: "authoring-test",
        issues: [{ path: "profile.story.background", code: "missing" }] }
    });
    expect(`${response.payload}${JSON.stringify(errorLogs)}`).not.toContain(marker);
    await app.close();
  });

  it("projects schema-valid provider authoring issues before returning or logging them", async () => {
    const marker = "PRIVATE_PROVIDER_URL=https://provider.example/v1?key=secret";
    const errorLogs: unknown[] = [];
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/schema-valid-authoring-error", async (request) => {
      (request.log as unknown as { error: (...args: unknown[]) => void }).error = (...args) => errorLogs.push(args);
      throw new AuthoringResponseError({
        code: "invalid_authoring_output", stage: "character", retryable: true,
        issues: [{ path: `profile.story.background.${marker}`, code: marker, message: marker }]
      });
    });

    const response = await app.inject({ method: "GET", url: "/test/schema-valid-authoring-error" });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      details: {
        code: "invalid_authoring_output",
        issues: [{
          path: "profile",
          code: "custom",
          message: "Generated character profile is incomplete or contains mechanics language."
        }]
      }
    });
    expect(`${response.payload}${JSON.stringify(errorLogs)}`).not.toContain(marker);
    await app.close();
  });

  it("does not expose arbitrary 5xx details or issues", async () => {
    const marker = "PRIVATE_GENERIC_5XX_DETAIL";
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generic-error", async () => {
      throw Object.assign(new Error(marker), { statusCode: 500, expose: true, details: { marker }, issues: [{ marker }] });
    });
    const response = await app.inject({ method: "GET", url: "/test/generic-error" });
    expect(response.json()).toMatchObject({ error: "Internal server error", details: {} });
    expect(response.payload).not.toContain(marker);
    await app.close();
  });

  it("exposes an actionable malformed-JSON issue without the parser body", async () => {
    const marker = "PRIVATE_MALFORMED_PROVIDER_BODY";
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generated-world-json-error", async () => {
      throw incompleteGeneratedWorldError(
        new SyntaxError(`Unexpected token in ${marker}`)
      );
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/generated-world-json-error"
    });

    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({
      details: {
        code: "incomplete_generated_world",
        issues: [{
          path: "generatedWorld",
          code: "invalid_json",
          message: "Generated world JSON is malformed."
        }]
      }
    });
    expect(response.payload).not.toContain(marker);

    await app.close();
  });

  it("bounds generated-world issue fields before exposing the API envelope", async () => {
    const marker = "PRIVATE_OVERSIZED_API_ISSUE";
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generated-world-oversized-error", async () => {
      throw incompleteGeneratedWorldError(new z.ZodError([{
        path: [`world.${"p".repeat(500)}${marker}`],
        code: `${"c".repeat(100)}${marker}` as "custom",
        message: `${"m".repeat(500)}${marker}`
      }]));
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/generated-world-oversized-error"
    });
    const issue = response.json().details.issues[0] as {
      path: string;
      code: string;
      message: string;
    };

    expect(response.statusCode).toBe(502);
    expect(issue.path.length).toBeLessThanOrEqual(500);
    expect(issue.code.length).toBeLessThanOrEqual(100);
    expect(issue.message.length).toBeLessThanOrEqual(500);
    expect(response.payload).not.toContain(marker);

    await app.close();
  });

  it("exposes and logs only controlled generated-world provider 429 details", async () => {
    const marker = "SECRET_AT_START_OF_PROVIDER_429_BODY";
    const rawProviderError = Object.assign(
      new Error(`Provider request failed (429): ${marker}`),
      {
        statusCode: 429,
        providerMessage: `${marker}${"x".repeat(2_000)}`
      }
    );
    const safeProviderError = generatedWorldProviderError(rawProviderError);
    const errorLogs: unknown[] = [];
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generated-world-provider-error", async (request) => {
      (request.log as unknown as { error: (...args: unknown[]) => void }).error = (...args) => {
        errorLogs.push(args);
      };
      throw safeProviderError;
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/generated-world-provider-error",
      headers: { "x-correlation-id": "provider-429-test" }
    });

    expect(response.statusCode).toBe(429);
    expect(response.json()).toMatchObject({
      error: "WorldGenerationProviderError",
      message: "The text provider request failed with HTTP 429. Correlation ID: provider-429-test.",
      correlationId: "provider-429-test",
      code: "provider_http_error",
      details: {
        code: "provider_http_error",
        category: "http",
        providerStatus: 429
      }
    });
    expect(response.payload).not.toContain(marker);
    expect(JSON.stringify(errorLogs)).not.toContain(marker);

    await app.close();
  });

  it("exposes and logs only safe provider transport diagnostics with correlation", async () => {
    const internalMarkers = [
      "private-provider-host.test",
      "private-provider-model",
      "UND_ERR_HEADERS_TIMEOUT",
      "420000",
      "OpenAI-compatible provider",
      "7 minutes"
    ];
    const providerError = new ProviderTransportError(
      "OpenAI-compatible provider timed out after 7 minutes at private-provider-host.test.",
      {
        providerType: "openai_compatible",
        operation: "private provider operation",
        endpoint: "https://private-provider-host.test/v1/models",
        model: "private-provider-model",
        timeoutMs: 420_000,
        durationMs: 19,
        timedOut: true,
        transportCode: "UND_ERR_HEADERS_TIMEOUT",
        causeCategory: "timeout",
        causeMessage: "The provider request timed out."
      }
    );
    const errorLogs: unknown[] = [];
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/provider-transport-error", async (request) => {
      (request.log as unknown as { error: (...args: unknown[]) => void }).error = (...args) => {
        errorLogs.push(args);
      };
      throw providerError;
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/provider-transport-error",
      headers: { "x-correlation-id": "provider-transport-test" }
    });

    expect(response.statusCode).toBe(504);
    expect(response.json()).toMatchObject({
      error: "ProviderTimeoutError",
      correlationId: "provider-transport-test",
      code: "provider_request_timeout",
      details: {
        code: "provider_request_timeout",
        category: "timeout",
        retryable: true
      }
    });
    expect(errorLogs).toEqual([[
      expect.objectContaining({
        correlationId: "provider-transport-test",
        errorName: "ProviderTimeoutError",
        errorCode: "provider_request_timeout",
        providerCategory: "timeout",
        durationMs: 19
      }),
      "request_failed"
    ]]);
    const exposed = `${response.payload}\n${JSON.stringify(errorLogs)}`;
    for (const marker of internalMarkers) expect(exposed).not.toContain(marker);

    await app.close();
  });

  it.each([
    {
      label: "destination policy",
      rawError: () => new ProviderDestinationNotAllowedError("dns"),
      expectedStatus: 422,
      expectedName: "ProviderDestinationNotAllowedError",
      expectedCode: "PROVIDER_DESTINATION_NOT_ALLOWED",
      expectedCategory: "destination",
      expectedMessage: "The provider destination is not allowed by the server network policy."
    },
    {
      label: "response size",
      rawError: () => new ProviderResponseTooLargeError(4 * 1024 * 1024),
      expectedStatus: 502,
      expectedName: "ProviderResponseTooLargeError",
      expectedCode: "provider_response_too_large",
      expectedCategory: "response_limit",
      expectedMessage: "The provider response exceeded the server's safe size limit."
    }
  ])("exposes and logs only controlled generated-world $label details", async ({
    rawError,
    expectedStatus,
    expectedName,
    expectedCode,
    expectedCategory,
    expectedMessage
  }) => {
    const marker = "SECRET_AT_START_OF_TYPED_PROVIDER_API_FAILURE";
    const safeProviderError = generatedWorldProviderError(Object.assign(rawError(), {
      cause: new Error(`${marker}: private cause`),
      providerMessage: `${marker}: private provider body`,
      prompt: `${marker}: private lore`,
      credentials: `${marker}: private credentials`
    }));
    const errorLogs: unknown[] = [];
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.get("/test/generated-world-typed-provider-error", async (request) => {
      (request.log as unknown as { error: (...args: unknown[]) => void }).error = (...args) => {
        errorLogs.push(args);
      };
      throw safeProviderError;
    });

    const response = await app.inject({
      method: "GET",
      url: "/test/generated-world-typed-provider-error",
      headers: { "x-correlation-id": "typed-provider-test" }
    });

    expect(response.statusCode).toBe(expectedStatus);
    expect(response.json()).toMatchObject({
      error: expectedName,
      message: `${expectedMessage} Correlation ID: typed-provider-test.`,
      correlationId: "typed-provider-test",
      code: expectedCode,
      details: {
        code: expectedCode,
        category: expectedCategory,
        permanent: true,
        retryable: false
      }
    });
    expect(response.payload).not.toContain(marker);
    expect(JSON.stringify(errorLogs)).not.toContain(marker);

    await app.close();
  });

  it("respects the import body limit for large request payloads", async () => {
    const baseConfig = makeConfig();
    const config = makeConfig({
      security: { ...baseConfig.security, apiImportBodyLimitBytes: 10 * 1024 * 1024 }
    });
    const mockPool = {} as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config, pool: mockPool }));

    // Payload larger than 10MB limit (11MB string)
    const oversizedPayload = "a".repeat(11 * 1024 * 1024);
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/imports/world",
      headers: { "content-type": "application/json" },
      payload: JSON.stringify({ sourceName: "test", worldExport: { title: oversizedPayload } })
    });

    expect(response.statusCode).toBe(413);
    const body = JSON.parse(response.payload);
    expect(body.correlationId).toBeDefined();
    expect(body.message).toContain("Correlation ID");

    await app.close();
  });

  it("reads world-generation progress through the owner-scoped application", async () => {
    const ownerUserId = "00000000-0000-0000-0000-000000000001";
    const progressKey = "world-gen-test";
    const mockPool = {
      query: async (query: string) => {
        if (query.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
        if (query.startsWith("DELETE FROM world_generation_progress")) return { rowCount: 0, rows: [] };
        if (query.startsWith("SELECT status, phase, progress_percent")) {
          return {
            rows: [{
              status: "processing",
              phase: "generating_world",
              progress_percent: 30,
              message: "Synthesizing world overview and characters via LLM…",
              error_message: null
            }]
          };
        }
        throw new Error(`Unexpected query: ${query}`);
      }
    } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({
      config: makeConfig(),
      pool: mockPool,
      worldCampaign: testWorldCampaignApplication({
        getWorldGenerationProgress: async () => ({
          status: "processing",
          phase: "generating_world",
          progressPercent: 30,
          message: "Synthesizing world overview and characters via LLM…"
        })
      })
    }));

    const response = await app.inject({
      method: "GET",
      url: `/api/v1/worlds/generate-progress?key=${progressKey}`
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      status: "processing",
      phase: "generating_world",
      progressPercent: 30
    });

    await app.close();
  });

  it("cancels an active generation", async () => {
    const ownerUserId = "00000000-0000-4000-8000-000000000001";
    const jobId = "99999999-9999-4999-8999-999999999999";
    const cancelledJob = {
      id: jobId,
      status: "cancelled" as const,
      campaignId: "88888888-8888-4888-8888-888888888888",
      operationKind: "append" as const,
      replacementTurnId: null
    };
    const transactionControls: string[] = [];
    const mockClient = {
      query: async (queryInput: string, params: unknown[] = []) => {
        const query = queryInput.replaceAll(/\s+/g, " ").trim();
        if (query === "BEGIN" || query === "COMMIT" || query === "ROLLBACK") {
          transactionControls.push(query);
          return { rows: [] };
        }
        if (query.startsWith("UPDATE generation_jobs SET status = 'cancelled'")) return { rows: [cancelledJob] };
        if (query.startsWith("UPDATE generation_jobs SET activity_revision = activity_revision + 1")) {
          expect(params).toEqual([jobId, ownerUserId]);
          return { rows: [{ campaign_id: cancelledJob.campaignId, status: "cancelled", activity_revision: "1",
            attempts: 1, expected_turn_number: 3, result_turn_id: null, error_code: null, occurred_at: new Date() }] };
        }
        if (query.startsWith("INSERT INTO activity_event_outbox(")) {
          expect(params.slice(1, 3)).toEqual([ownerUserId, cancelledJob.campaignId]);
          expect(JSON.parse(String(params[8]))).toMatchObject({ kind: "generation.cancelled", status: "cancelled", jobId });
          return { rows: [{ event_id: params[0] }] };
        }
        if (query.startsWith("INSERT INTO campaign_activity_history(owner_user_id,campaign_id,captured_since)")) {
          expect(params.slice(0, 2)).toEqual([ownerUserId, cancelledJob.campaignId]);
          return { rows: [] };
        }
        if (query.includes("UPDATE image_jobs")) return { rows: [] };
        if (query.includes("DELETE FROM asset_references")) return { rows: [] };
        if (query.includes("DELETE FROM turn_illustration_segment_assets")) return { rows: [] };
        if (query.includes("UPDATE turn_illustration_segments")) return { rows: [] };
        if (query.includes("UPDATE illustration_prompt_jobs")) return { rows: [] };
        if (query.includes("UPDATE illustration_resolution_jobs")) return { rows: [] };
        if (query.includes("UPDATE turn_illustration_sets")) return { rows: [] };
        throw new Error(`Unexpected transaction query: ${query}`);
      },
      release: () => undefined
    };
    const mockPool = {
      query: async (query: string) => {
        if (query.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
        if (query.startsWith("SELECT id AS \"generationJobId\", campaign_id AS \"campaignId\"")) return { rows: [{
          generationJobId: jobId,
          campaignId: cancelledJob.campaignId,
          providerProfileId: "77777777-7777-4777-8777-777777777777",
          expectedTurnNumber: 3,
          operationKind: "append",
          jobAttempt: 1
        }] };
        throw new Error(`Unexpected query: ${query}`);
      },
      connect: async () => mockClient
    } as unknown as DatabasePool;
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));

    try {
      const response = await app.inject({ method: "POST", url: `/api/v1/generation-jobs/${jobId}/cancel` });

      expect(response.statusCode).toBe(202);
      expect(response.json()).toMatchObject({
        id: jobId,
        status: "cancelled",
        operationKind: "append",
        replacementTurnId: null
      });
      expect(transactionControls).toEqual(["BEGIN", "COMMIT"]);
    } finally {
      await app.close();
    }
  });

  it.each([1, 2, "malformed"])("publishes identical safe provider evidence across GET, SSE, and reload (version %s)", async (version) => {
    const ownerUserId = "00000000-0000-0000-0000-000000000001";
    const jobId = "11111111-1111-4111-8111-111111111111";
    const campaignId = "22222222-2222-4222-8222-222222222222";
    const foreignId = "33333333-3333-4333-8333-333333333333";
    const canaries = ["PRIVATE_PROVIDER_CANARY", "PRIVATE_COUNTER_CANARY", "PRIVATE_BODY_CANARY", "PRIVATE_CREDENTIAL_CANARY"];
    const providerFailure = { version, source: "http_error", observedAt: "2026-10-03T15:00:00.000Z",
      httpStatus: 429, upstreamStatus: 429, reason: "rate_limit", limitSource: "upstream_provider",
      retryAfterMs: 15000, retryAt: "2026-10-03T15:00:15.000Z", upstreamCode: "rate_limit_exceeded",
      providerName: canaries[0], rateLimit: { limit: 10, remaining: 0, resetAt: null },
      successfulResponseStarted: false, emittedOutput: false, metadataStatus: "recognized",
      raw: canaries[2], credentials: canaries[3], privateCounters: canaries[1] };
    const failureDiagnostic = { version: 1, category: "provider_rejection", code: "provider_rate_limited",
      phase: "story_generation", attemptNumber: 1, occurredAt: "2026-10-03T15:00:00.000Z", providerFailure };
    const job = { id: jobId, campaignId, providerProfileId: null, expectedTurnNumber: 2,
      action: "Open the gate", status: "failed", attempts: 1, requestedInputMode: "action", resolvedInputMode: "action",
      inputModeSource: "explicit", operationKind: "append", replacementTurnId: null, baseTurnNumber: null,
      requestedModel: "fixture-model", providerResponseId: null, providerFinishReason: null, resultTurnId: null,
      errorCode: "provider_rate_limited", errorMessage: canaries[2], recoveryMetadata: {}, failureDiagnostic,
      createdAt: new Date(), updatedAt: new Date(), completedAt: new Date(), partialOutput: null };
    const campaignRow = { id: campaignId, title: "Campaign", activeTurnNumber: 1,
      worldVersionId: "44444444-4444-4444-8444-444444444444", storyLengthProfile: "standard",
      storyContextBudgetTokens: 32000, turnControlStyle: "flexible_action", characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false, updatedAt: new Date(),
      selectedCharacterId: null, characterSnapshot: null, characterProfile: null, characterProfileRevision: 0,
      status: "active", worldId: "55555555-5555-4555-8555-555555555555", worldTitle: "World", worldVersionNumber: 1,
      worldContent: {}, legacySettings: {}, trackers: [], rpgStats: [], eventTriggers: [],
      recoveryId: jobId, recoveryStatus: "failed", recoveryExpectedTurnNumber: 2, recoveryAttempts: 1,
      recoveryOperationKind: "append", recoveryReplacementTurnId: null, recoveryResultTurnId: null,
      recoveryResultIsRecent: false, recoveryErrorCode: "provider_rate_limited", recoveryMetadata: {}, recoveryFailureDiagnostic: failureDiagnostic };
    const query = async (sql: string, params?: unknown[]) => {
      if (sql.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
      expect(params?.[1]).toBe(ownerUserId);
      if (sql.includes('SELECT id, campaign_id AS "campaignId"')) {
        expect(sql).toContain("WHERE id = $1 AND owner_user_id = $2");
        return { rows: params?.[0] === jobId ? [job] : [] };
      }
      if (sql.includes("FROM campaigns c")) {
        expect(sql).toContain("WHERE c.id = $1 AND c.owner_user_id = $2");
        return { rows: params?.[0] === campaignId ? [campaignRow] : [] };
      }
      throw new Error("Unexpected provider evidence test query");
    };
    const pool = { query } as unknown as DatabasePool;
    const adapters = createPostgresCampaignAuthorityAdapters(pool, { memory: {} as never, turnPages: {} as never });
    const worldCampaign = testWorldCampaignApplication({
      getCampaignSyncStatus: async (scope) => {
        const source = await runPostgresWorldCampaignCommandWithClient({ query, release: () => undefined } as never,
          (transaction) => adapters.sync.readCampaignSyncSnapshot(transaction, scope));
        return { ...JSON.parse(JSON.stringify(source.projection)), syncToken: source.syncToken, turnWindowMode: "replace", turns: { campaignId: scope.campaignId, turns: [], nextCursor: null } };
      }
    });
    const app = await buildServer(serverOptions({ config: makeConfig(), pool, worldCampaign }));
    try {
      const get = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}` });
      const stream = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}/stream` });
      const reload = await app.inject({ method: "GET", url: `/api/v1/campaigns/${campaignId}/sync-status` });
      for (const response of [get, stream, reload]) {
        expect(response.statusCode).toBe(200);
        for (const canary of canaries) expect(response.body).not.toContain(canary);
        expect(response.body).not.toContain("rateLimit");
        expect(response.body).not.toContain("upstreamCode");
      }
      const live = JSON.parse(stream.body.trim().replace(/^data: /, ""));
      expect(live.failureDiagnostic).toEqual(get.json().failureDiagnostic);
      expect(reload.json().generationRecovery.failureDiagnostic).toEqual(get.json().failureDiagnostic);
      expect(get.json().failureDiagnostic.message).toBe("The provider rate limit was reached. Wait before retrying.");
      if (version === 1) expect(get.json().failureDiagnostic.providerFailure).toEqual({
        version: 1, source: "http_error", httpStatus: 429, upstreamStatus: 429, reason: "rate_limit", limitSource: "upstream_provider",
        retryAfterMs: 15000, retryAt: "2026-10-03T15:00:15.000Z"
      });
      else expect(get.json().failureDiagnostic).not.toHaveProperty("providerFailure");
      for (const path of [`generation-jobs/${foreignId}`, `generation-jobs/${foreignId}/stream`, `campaigns/${foreignId}/sync-status`]) {
        const denied = await app.inject({ method: "GET", url: `/api/v1/${path}` });
        expect(denied.statusCode).toBe(404);
        for (const canary of canaries) expect(denied.body).not.toContain(canary);
      }
    } finally { await app.close(); }
  });

  it("closes a generation stream after cancelled status", async () => {
    const ownerUserId = "00000000-0000-0000-0000-000000000001";
    const jobId = "11111111-1111-4111-8111-111111111111";
    const fixtureAction = "fixture action that must not appear in lifecycle logs";
    const fixturePartialNarration = "fixture partial narration that must not appear in lifecycle logs";
    const fixturePartialOutput = `{"narration":"${fixturePartialNarration}","choices":[]}`;
    const rawFailure = "MODEL_SECRET=distinctive-raw-provider-detail";
    const mockPool = {
      query: async (query: string) => {
        if (query.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
        if (query.includes("SELECT id, campaign_id AS \"campaignId\"")) {
          return {
            rows: [{
              id: jobId,
              campaignId: "22222222-2222-4222-8222-222222222222",
              providerProfileId: null,
              expectedTurnNumber: 1,
              action: fixtureAction,
              status: "cancelled",
              attempts: 1,
              requestedInputMode: "action",
              resolvedInputMode: "action",
              inputModeSource: "explicit",
              operationKind: "append",
              replacementTurnId: null,
              baseTurnNumber: null,
              requestedModel: "fixture-model",
              providerResponseId: null,
              providerFinishReason: null,
              resultTurnId: null,
              errorCode: "provider_transport_error",
              errorMessage: rawFailure,
              recoveryMetadata: {},
              failureDiagnostic: {
                version: 1, category: "provider_timeout", code: "provider_request_timeout", phase: "story_generation",
                attemptNumber: 1, occurredAt: "2026-09-18T00:00:00.000Z", privateMessage: rawFailure
              },
              createdAt: new Date(),
              updatedAt: new Date(),
              completedAt: new Date(),
              partialOutput: fixturePartialOutput
            }]
          };
        }
        throw new Error(`Unexpected query: ${query}`);
      }
    } as unknown as DatabasePool;
    const loggerInfo = vi.spyOn(logger, "info").mockImplementation(() => logger);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));

    try {
      const snapshot = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}` });
      expect(snapshot.statusCode).toBe(200);
      expect(snapshot.json()).toMatchObject({
        failureDiagnostic: { code: "provider_request_timeout", message: "The provider request timed out." }
      });
      expect(snapshot.body).not.toContain(rawFailure);

      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}/stream` });

      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(response.headers["cache-control"]).toBe("no-cache");
      expect(response.body.match(/^data: /gm)).toHaveLength(1);
      expect(response.body).toContain('"status":"cancelled"');
      const snapshotPayload = JSON.parse(response.body.trim().replace(/^data: /, ""));
      expect(generationStreamSnapshotSchema.parse(snapshotPayload)).toMatchObject({
        id: jobId,
        status: "cancelled",
        partialNarration: fixturePartialNarration,
        errorCode: "generation_failed",
        errorMessage: "Generation could not be completed.",
        failureDiagnostic: { code: "provider_request_timeout", message: "The provider request timed out." }
      });
      expect(snapshotPayload).not.toHaveProperty("partialOutput");
      expect(response.body).not.toContain(rawFailure);

      const lifecycleLogs = loggerInfo.mock.calls
        .map(([fields]) => fields as Record<string, unknown>)
        .filter((fields) => String(fields.event || "").startsWith("turn_generation_stream_"));

      expect(lifecycleLogs).toEqual([
        expect.objectContaining({
          event: "turn_generation_stream_connected",
          generationJobId: jobId,
          correlationId: expect.any(String)
        }),
        expect.objectContaining({
          event: "turn_generation_stream_closed",
          generationJobId: jobId,
          correlationId: lifecycleLogs[0]?.correlationId,
          finalStatus: "cancelled",
          snapshotsSent: 1
        })
      ]);

      const serializedLogs = JSON.stringify(loggerInfo.mock.calls);
      expect(serializedLogs).not.toContain(fixtureAction);
      expect(serializedLogs).not.toContain(fixturePartialOutput);
      expect(serializedLogs).not.toContain(fixturePartialNarration);
    } finally {
      loggerInfo.mockRestore();
      await app.close();
    }
  });

  it("logs one safe lifecycle when generation stream polling fails", async () => {
    const ownerUserId = "00000000-0000-0000-0000-000000000001";
    const jobId = "33333333-3333-4333-8333-333333333333";
    const unsafeCode = "REMOTE FAILURE: sensitive detail";
    const sensitiveMessage = "sensitive polling error must not appear in logs";
    const mockPool = {
      query: async (query: string) => {
        if (query.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
        if (query.includes("SELECT id, campaign_id AS \"campaignId\"")) {
          throw Object.assign(new Error(sensitiveMessage), { code: unsafeCode });
        }
        throw new Error(`Unexpected query: ${query}`);
      }
    } as unknown as DatabasePool;
    const loggerInfo = vi.spyOn(logger, "info").mockImplementation(() => logger);
    const loggerWarn = vi.spyOn(logger, "warn").mockImplementation(() => logger);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));

    try {
      const response = await app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}/stream` });
      const lifecycleLogs = loggerInfo.mock.calls
        .map(([fields]) => fields as Record<string, unknown>)
        .filter((fields) => String(fields.event || "").startsWith("turn_generation_stream_"));
      const warningLogs = loggerWarn.mock.calls.map(([fields]) => fields as Record<string, unknown>);

      expect(response.statusCode).toBe(500);
      expect(response.headers["content-type"]).toContain("application/json");
      expect(response.json()).toMatchObject({
        error: "Internal server error",
        correlationId: expect.any(String),
        details: {}
      });
      expect(lifecycleLogs).toEqual([]);
      expect(warningLogs).toEqual([]);
      const serializedLogs = JSON.stringify([...loggerInfo.mock.calls, ...loggerWarn.mock.calls]);
      expect(serializedLogs).not.toContain(sensitiveMessage);
      expect(serializedLogs).not.toContain(unsafeCode);
    } finally {
      loggerInfo.mockRestore();
      loggerWarn.mockRestore();
      await app.close();
    }
  });

  it("closes a generation stream once without writing after client disconnect", async () => {
    const ownerUserId = "00000000-0000-0000-0000-000000000001";
    const jobId = "44444444-4444-4444-8444-444444444444";
    let closeStream: (() => void) | undefined;
    let endStream: (() => void) | undefined;
    const writes: string[] = [];
    const mockPool = {
      query: async (query: string) => {
        if (query.startsWith("SELECT id FROM users")) return { rows: [{ id: ownerUserId }] };
        if (query.includes("SELECT id, campaign_id AS \"campaignId\"")) {
          closeStream?.();
          return {
            rows: [{
              id: jobId,
              campaignId: "55555555-5555-4555-8555-555555555555",
              providerProfileId: null,
              expectedTurnNumber: 1,
              action: "action after close",
              status: "completed",
              attempts: 1,
              requestedInputMode: "action",
              resolvedInputMode: "action",
              inputModeSource: "explicit",
              operationKind: "append",
              replacementTurnId: null,
              baseTurnNumber: null,
              requestedModel: "fixture-model",
              providerResponseId: null,
              providerFinishReason: null,
              resultTurnId: null,
              errorCode: null,
              errorMessage: null,
              recoveryMetadata: {},
              createdAt: new Date(),
              updatedAt: new Date(),
              completedAt: new Date(),
              partialOutput: null
            }]
          };
        }
        throw new Error(`Unexpected query: ${query}`);
      }
    } as unknown as DatabasePool;
    const loggerInfo = vi.spyOn(logger, "info").mockImplementation(() => logger);
    const app = await buildServer(serverOptions({ config: makeConfig(), pool: mockPool }));
    app.addHook("onRequest", async (request, reply) => {
      if (request.url.endsWith(`/generation-jobs/${jobId}/stream`)) {
        closeStream = () => { request.raw.emit("close"); };
        endStream = () => { reply.raw.end(); };
        const originalWrite = reply.raw.write.bind(reply.raw);
        reply.raw.write = ((chunk: string) => {
          writes.push(chunk);
          return originalWrite(chunk);
        }) as typeof reply.raw.write;
      }
    });

    try {
      const responsePromise = app.inject({ method: "GET", url: `/api/v1/generation-jobs/${jobId}/stream` });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const lifecycleLogs = loggerInfo.mock.calls
        .map(([fields]) => fields as Record<string, unknown>)
        .filter((fields) => String(fields.event || "").startsWith("turn_generation_stream_"));

      expect(writes).toEqual([]);
      expect(lifecycleLogs).toEqual([
        expect.objectContaining({ event: "turn_generation_stream_connected", generationJobId: jobId, correlationId: expect.any(String) }),
        expect.objectContaining({
          event: "turn_generation_stream_closed",
          generationJobId: jobId,
          correlationId: lifecycleLogs[0]?.correlationId,
          finalStatus: "client_closed",
          snapshotsSent: 0
        })
      ]);
      endStream?.();
      await responsePromise;
    } finally {
      endStream?.();
      loggerInfo.mockRestore();
      await app.close();
    }
  });
});
