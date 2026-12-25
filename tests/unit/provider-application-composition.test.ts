import { describe, expect, it, vi } from "vitest";
import { createApiProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createQueuedResponsePolicyResolver } from "../../services/runtime/src/generation-api-composition.js";
import { resolveGenerationResponseContracts } from "../../services/runtime/src/generation-response-contract.js";
import { readFrozenResponseContracts, readQueuedResponsePolicy } from "../../packages/contracts/src/generation-response-contract.js";
import { createHash } from "node:crypto";
import { encryptCredential } from "../../packages/story-engine/src/credentials.js";
import { createRuntimeProviderAdapter } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { createSharedTextProviderCapacity } from "../../services/runtime/src/text-provider-capacity.js";

const ownerUserId = "00000000-0000-4000-8000-000000000001";
const providerProfileId = "00000000-0000-4000-8000-000000000002";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => { resolve = next; });
  return { promise, resolve };
}

function profile(model: string) {
  return {
    id: providerProfileId, name: "Text", provider_type: "openai_compatible", provider_role: "text",
    base_url: "https://provider.example/v1", default_model: model, context_window_tokens: 16_384,
    max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration: {},
    encrypted_api_key: null, credential_nonce: null, credential_auth_tag: null, credential_key_version: null,
    enabled: true, is_default: true, health_status: "unknown", consecutive_failures: 0,
    last_health_check_at: null, created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z")
  };
}

function controlledPool() {
  const model = "story-model";
  let inventoryVersion = "old";
  const updateStarted = deferred();
  const releaseUpdate = deferred();
  const deleteStarted = deferred();
  const releaseDelete = deferred();
  const commitStarted = deferred();
  const releaseCommit = deferred();
  const read = () => ({ rows: [profile(model)], rowCount: 1 });
  const client = {
    release: vi.fn(),
    query: vi.fn(async (sql: string) => {
      if (sql === "BEGIN" || sql === "ROLLBACK") return { rows: [], rowCount: 0 };
      if (sql === "COMMIT") { commitStarted.resolve(); await releaseCommit.promise; return { rows: [], rowCount: 0 }; }
      if (sql.startsWith("DELETE FROM provider_profiles")) {
        deleteStarted.resolve();
        await releaseDelete.promise;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("FROM provider_profiles")) return { rows: [profile(model)], rowCount: 1 };
      if (sql.startsWith("UPDATE provider_profiles SET health_status") || sql.startsWith("UPDATE provider_profiles SET consecutive_failures")) return { rows: [], rowCount: 1 };
      if (sql.startsWith("UPDATE provider_profiles SET name=")) {
        updateStarted.resolve();
        await releaseUpdate.promise;
        return { rows: [profile(model)], rowCount: 1 };
      }
      if (sql.startsWith("SELECT id,name,provider_role FROM provider_profiles")) return { rows: [{ id: providerProfileId, name: "Text", provider_role: "text" }], rowCount: 1 };
      if (sql.startsWith("UPDATE campaigns") || sql.startsWith("DELETE FROM model_chains") || sql.startsWith("DELETE FROM generation_jobs") || sql.startsWith("UPDATE campaign_memory_configs") || sql.startsWith("UPDATE chronicle_")) return { rows: [], rowCount: 1 };
      if (sql.includes("embedding_")) return { rows: [], rowCount: 0 };
      throw new Error(`Unexpected client query: ${sql}`);
    })
  };
  const pool = {
    connect: vi.fn(async () => client),
    query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM provider_profiles")) return read();
      if (sql.startsWith("UPDATE provider_profiles SET")) return { rows: [], rowCount: 1 };
      throw new Error(`Unexpected pool query: ${sql}`);
    })
  };
  return { pool, updateStarted, releaseUpdate, deleteStarted, releaseDelete, commitStarted, releaseCommit, inventoryVersion: () => inventoryVersion, setInventoryVersion: (version: string) => { inventoryVersion = version; } };
}

function listModels(composition: ReturnType<typeof createApiProviderApplicationComposition>) {
  return composition.application.listModels({ ownerUserId, providerProfileId, providerRole: "text" });
}

describe("provider application composition capability cache transactions", () => {
  it.each([
    { editing: true, discovery: false, autoMatch: false }, { editing: true, discovery: false, autoMatch: true },
    { editing: true, discovery: true, autoMatch: false }, { editing: true, discovery: true, autoMatch: true },
    { editing: false, discovery: false, autoMatch: false }
  ])("keeps discovery admission distinct and offers mentions with editing: $editing/$discovery/$autoMatch", ({ editing, discovery, autoMatch }) => {
    const { pool } = controlledPool();
    for (const create of [createApiProviderApplicationComposition, createWorkerProviderApplicationComposition]) {
      const graph = create(pool as never, { credentialSecret: "test-secret", transport: { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() },
        castEditingEnabled: editing, castDiscoveryEnabled: discovery, castAutoMatchEnabled: autoMatch });
      // Mentions are offered whenever editing is on; each campaign's Character tracking level decides at commit.
      expect(graph.generation.castLexicalMentionsEnabled).toBe(editing);
      expect(graph.generation.characterTracking).toEqual({ castEditingEnabled: editing, castDiscoveryEnabled: discovery,
        castAutoMatchEnabled: autoMatch, castContextEnabled: false });
      expect(typeof graph.generation.prepareCastDiscoveryExecution).toBe(discovery ? "function" : "undefined");
      expect(typeof graph.generation.resolveCastTrackingExecution).toBe(discovery ? "function" : "undefined");
      expect(typeof graph.generation.resolveCastTrackingAuxiliary).toBe(discovery ? "function" : "undefined");
      expect(pool.query).not.toHaveBeenCalled();
    }
  });
  it("refuses a discovery admission when the campaign's matching setting cannot be read", async () => {
    const campaignId = "00000000-0000-4000-8000-000000000003";
    for (const create of [createApiProviderApplicationComposition, createWorkerProviderApplicationComposition]) {
      const query = vi.fn(async (_sql: string, _values?: unknown[]) => ({ rows: [], rowCount: 0 }));
      const fetch = vi.fn();
      const graph = create({ query } as never, { credentialSecret: "test-secret", castDiscoveryEnabled: true, castAutoMatchEnabled: true,
        transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
      await expect(graph.generation.prepareCastDiscoveryExecution!({ ownerUserId, campaignId, execution: {} as never }))
        .rejects.toMatchObject({ code: "cast_not_found" });
      expect(query.mock.calls.map(([, values]) => values)).toEqual([[campaignId, ownerUserId]]);
      expect(fetch).not.toHaveBeenCalled();
    }
  });
  it.each([true, false])("uses current cast context setting %s in prompt previews despite older jobs", async (castContextEnabled) => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM campaigns")) return { rows: [{ turn_control_style: "flexible_action", text_provider_profile_id: null }] };
      if (sql.includes("FROM campaign_story_memory_enrollments")) return { rows: [{ exists: 1 }] };
      if (sql.includes("FROM generation_jobs")) return { rows: [{ contextOptions: { storyMemoryPolicy: {
        promptProtocol: castContextEnabled ? "story-v16-fact-wire-distinction" : "story-v17-campaign-cast"
      } } }] };
      return { rows: [] };
    });
    const composition = createApiProviderApplicationComposition({ query } as never, {
      credentialSecret: "test-secret", transport: {} as never, castContextEnabled, castEditingEnabled: true
    });
    const preview = await composition.application.previewPrompt({
      ownerUserId, campaignId: "00000000-0000-4000-8000-000000000003", key: "story_system", content: "WRITER"
    });
    const system = preview.sections.find((section) => section.label === "System prompt preview (output encoding pending)")!;
    expect(system.content.includes("Campaign cast authority:")).toBe(castContextEnabled);
    expect(system.content.includes("User corrections govern current portrayal from their effective turn, including intentional empty values; user state edits govern until later story evidence")).toBe(castContextEnabled);
  });

  it("uses the V2 preview contract when cast editing is unavailable", async () => {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("FROM campaigns")) return { rows: [{ turn_control_style: "flexible_action", text_provider_profile_id: null }] };
      if (sql.includes("FROM campaign_story_memory_enrollments")) return { rows: [{ exists: 1 }] };
      return { rows: [] };
    });
    const composition = createApiProviderApplicationComposition({ query } as never, { credentialSecret: "test-secret", transport: {} as never, castContextEnabled: true, castEditingEnabled: false });
    const preview = await composition.application.previewPrompt({ ownerUserId, campaignId: "00000000-0000-4000-8000-000000000003", key: "story_system", content: "WRITER" });
    const system = preview.sections.find(section => section.label === "System prompt preview (output encoding pending)")!;
    expect(system.content).toContain("User field overrides govern current portrayal");
    expect(system.content).not.toContain("User corrections govern current portrayal");
  });

  it("allows image and embedding execution while text capacity is exhausted", async () => {
    const leases = { tryAcquire: vi.fn(async () => null), renew: vi.fn(async () => true), release: vi.fn(async () => {}) };
    const capacity = createSharedTextProviderCapacity(leases, 1);
    const fetch = vi.fn(async (_profile: unknown, operation: string) => new Response(JSON.stringify({ data:
      operation === "embedding generation" ? [{ index: 0, embedding: [0.1, 0.2] }] : [{ b64_json: "aW1hZ2U=" }]
    }), { headers: { "content-type": "application/json" } }));
    let role = "embedding";
    const adapter = createRuntimeProviderAdapter({ capacity,
      database: { query: vi.fn(async () => ({ rows: [{ ...profile("model"), provider_role: role }], rowCount: 1 })) } as never,
      credentialSecret: "test-secret", health: { recordHealth: vi.fn() },
      transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
    await expect(adapter.execution.embedding({ ownerUserId }, providerProfileId, "embedding", " ")).rejects.toMatchObject({ statusCode: 400 });
    await expect(adapter.execution.embedding({ ownerUserId }, providerProfileId, "embedding", "@preset/story")).rejects.toMatchObject({ statusCode: 400 });
    const embedding = await adapter.execution.embedding({ ownerUserId }, providerProfileId, "embedding", "embed-model");
    expect((await embedding.embed(["A traveller arrives."])).embeddings).toHaveLength(1);
    role = "image";
    const image = await adapter.execution.image({ ownerUserId }, providerProfileId);
    await image.submit({ prompt: "A traveller arrives.", size: "1024x1024", aspectRatio: "1:1", quality: "auto", outputFormat: "png" });
    expect(fetch).toHaveBeenCalledTimes(2); expect(leases.tryAcquire).not.toHaveBeenCalled();
  });
  it("guards ordinary API and worker text dispatches when discovery is enabled", async () => {
    for (const create of [createApiProviderApplicationComposition, createWorkerProviderApplicationComposition]) {
      const live = new Set<string>();
      const query = vi.fn(async (sql: string, values?: unknown[]) => {
        if (sql.includes("FROM provider_profiles")) return { rows: [profile("story-model")], rowCount: 1 };
        if (sql.includes("count(*)")) return { rows: [{ count: live.size }] };
        if (sql.startsWith("INSERT INTO text_provider_capacity_leases")) live.add(String(values![0]));
        if (sql.startsWith("DELETE FROM text_provider_capacity_leases WHERE id")) live.delete(String(values![0]));
        return { rows: [], rowCount: 1 };
      });
      const pool = { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) };
      const fetch = vi.fn(async () => {
        expect(live.size).toBe(1);
        return new Response(JSON.stringify({ choices: [{ message: { content: "A traveller arrives." }, finish_reason: "stop" }] }),
          { headers: { "content-type": "application/json" } });
      });
      const graph = create(pool as never, { credentialSecret: "test-secret", castDiscoveryEnabled: true,
        transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
      const execution = await graph.generation.execution.text({ ownerUserId }, providerProfileId, "text");
      await execution.execute({ systemPrompt: "Tell a story.", input: "Continue." });
      expect(fetch).toHaveBeenCalledTimes(1); expect(live.size).toBe(0);
      expect(query.mock.calls.some(([sql]) => sql.startsWith("INSERT INTO text_provider_capacity_leases"))).toBe(true);
    }
  });
  it("does not apply shared text admission when discovery is disabled", async () => {
    for (const create of [createApiProviderApplicationComposition, createWorkerProviderApplicationComposition]) {
      const query = vi.fn(async (sql: string) => ({ rows: sql.includes("FROM provider_profiles") ? [profile("story-model")] : [], rowCount: 1 }));
      const pool = { query, connect: vi.fn(async () => ({ query, release: vi.fn() })) };
      const fetch = vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: "A traveller arrives." }, finish_reason: "stop" }] }), { headers: { "content-type": "application/json" } }));
      const graph = create(pool as never, { credentialSecret: "test-secret", castDiscoveryEnabled: false, textProviderConcurrency: 1,
        transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
      const execution = await graph.generation.execution.text({ ownerUserId }, providerProfileId, "text");
      await execution.execute({ systemPrompt: "Tell a story.", input: "Continue." });
      expect(fetch).toHaveBeenCalledOnce();
      expect(query.mock.calls.some(([sql]) => sql.includes("text_provider_capacity_leases"))).toBe(false);
    }
  });
  it("shares one default-off prepared executor across every API and worker text consumer graph", () => {
    const pool = { connect: vi.fn(), query: vi.fn() };
    const transport = { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() };
    const disabled = createApiProviderApplicationComposition(pool as never, { credentialSecret: "test-secret", transport });
    expect(disabled.worldGeneration.authoringTextPlans?.nativePresetPlansEnabled).toBe(false);

    const api = createApiProviderApplicationComposition(pool as never, {
      credentialSecret: "test-secret", transport, nativeTextExecutionPlanAdmission: true
    });
    expect(api.worldGeneration.authoringTextPlans?.preparedExecutor)
      .toBe(api.characterOrganization.authoringTextPlans?.preparedExecutor);
    expect(api.worldGeneration.authoringTextPlans?.preparedExecutor)
      .toBe(api.illustration.illustrationTextPlans?.preparedExecutor);

    const worker = createWorkerProviderApplicationComposition(pool as never, {
      credentialSecret: "test-secret", transport, nativeTextExecutionPlanAdmission: true
    });
    expect(worker.worldGeneration.authoringTextPlans?.preparedExecutor)
      .toBe(worker.illustration.illustrationTextPlans?.preparedExecutor);
    expect(worker.generation.preparedTextExecutor)
      .toBe(worker.worldGeneration.authoringTextPlans?.preparedExecutor);
    // The story worker prepares the picture prompts of a turn, and the picture worker sends them.
    expect(worker.generation.illustrationTextPlans).toBe(worker.illustration.illustrationTextPlans);
    expect(worker.generation.illustrationTextPlans.nativePresetPlansEnabled).toBe(true);
    expect(worker.generation.prepareCastDiscoveryExecution).toBeUndefined();
    const discoveryWorker = createWorkerProviderApplicationComposition(pool as never, {
      credentialSecret: "test-secret", transport, castDiscoveryEnabled: true
    });
    expect(discoveryWorker.generation.prepareCastDiscoveryExecution).toBeTypeOf("function");
    expect(discoveryWorker.generation.resolveCastTrackingExecution).toBeTypeOf("function");
    expect(worker.generation.resolveCastTrackingExecution).toBeUndefined();
  });

  it("uses the canonical empty registry digest through API queue and worker frozen-contract parsing", async () => {
    const row = { ...profile("story-model"), configuration: { textResponseFormatPolicy: "auto" } };
    const client = { query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM provider_profiles")) return { rows: [row], rowCount: 1 };
      throw new Error(`Unexpected client query: ${sql}`);
    }) };
    const pool = { connect: vi.fn(), query: vi.fn() };
    const options = { credentialSecret: "test-secret", transport: { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() } };
    const api = createApiProviderApplicationComposition(pool as never, options);
    const worker = createWorkerProviderApplicationComposition(pool as never, options);
    const digest = createHash("sha256").update("").digest("hex");
    expect(api.responseFormatCapabilities.registryDigest).toBe(digest);
    expect(worker.responseFormatCapabilities.registryDigest).toBe(digest);
    const queued = await createQueuedResponsePolicyResolver(api.generation)(client as never, {
      ownerUserId, campaignId: "campaign", providerProfileId, requestedModel: "story-model", operationKind: "append",
      generationPolicy: { version: 1, playMode: "legacy", turnControlStyle: "flexible_action" }, storyMemoryPolicy: null
    });
    const policy = readQueuedResponsePolicy(queued);
    expect(policy).toBeDefined();
    const frozen = resolveGenerationResponseContracts({
      queuedPolicy: policy!, profile: { id: policy!.providerProfileId, providerType: "openai_compatible", model: policy!.model,
        endpointIdentity: createHash("sha256").update("https://provider.example/v1").digest("hex"), configurationHash: policy!.providerConfigurationHash },
      registryDigest: worker.responseFormatCapabilities.registryDigest,
      eligible: () => ({ status: "unknown", reason: "discovery_unavailable", verification: null }), selectedAt: "2026-09-18T00:00:00.000Z"
    });
    expect(readFrozenResponseContracts(frozen)).toMatchObject({ queuedPolicy: { verificationRegistryHash: digest } });
  });

  it("reads loaded sizes again after a minute, and at once when the profile is named LM Studio in another process", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      let configuration: Record<string, unknown> = {}, loadedTokens = 8_192;
      const query = vi.fn(async (sql: string) => sql.includes("FROM provider_profiles")
        ? { rows: [{ ...profile("story"), configuration }], rowCount: 1 } : { rows: [], rowCount: 1 });
      const fetch = vi.fn(async (_profile: unknown, _operation: string, url: string) => Response.json(url.endsWith("/api/v1/models")
        ? { models: [{ key: "story", max_context_length: 131_072, loaded_instances: [{ id: "story", config: { context_length: loadedTokens } }] }] }
        : { data: [{ id: "story" }] }));
      const worker = createWorkerProviderApplicationComposition({ query } as never, {
        credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
      const story = async () => (await worker.generation.responseFormatInventory.listModels({ ownerUserId, providerProfileId, providerRole: "text" })).models[0];
      const later = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

      expect(await story()).not.toHaveProperty("contextWindowTokens");
      later(60);
      await story();
      expect(fetch).toHaveBeenCalledTimes(1);
      // The API process saved this. The worker still holds the list from before it.
      configuration = { compatibleServer: "lmstudio" };
      expect(await story()).toMatchObject({ contextWindowTokens: 8_192, contextLimits: { maximumTokens: 131_072, loadedTokens: 8_192, source: "lmstudio_model_list" } });
      expect(fetch).toHaveBeenCalledTimes(3);
      loadedTokens = 4_096;
      expect(await story()).toMatchObject({ contextWindowTokens: 8_192 });
      later(1);
      expect(await story()).toMatchObject({ contextWindowTokens: 4_096, contextLimits: { loadedTokens: 4_096 } });
      expect(fetch).toHaveBeenCalledTimes(5);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads the sizes once for a server choice that is not saved, and keeps the list of the saved profile", async () => {
    const key = encryptCredential("stored-key", "test-secret");
    const stored = { encrypted_api_key: key.ciphertext, credential_nonce: key.nonce, credential_auth_tag: key.authTag, credential_key_version: key.keyVersion };
    let configuration: Record<string, unknown> = {};
    const query = vi.fn(async (sql: string) => sql.includes("FROM provider_profiles")
      ? { rows: [{ ...profile("story"), ...stored, configuration }], rowCount: 1 } : { rows: [], rowCount: 1 });
    const fetch = vi.fn(async (_profile: Readonly<{ apiKey?: string }>, _operation: string, url: string) => Response.json(url.endsWith("/api/v1/models")
      ? { models: [{ key: "story", max_context_length: 131_072, loaded_instances: [{ id: "story", config: { context_length: 8_192 } }] }] }
      : { data: [{ id: "story" }] }));
    const worker = createWorkerProviderApplicationComposition({ query } as never, {
      credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() } });
    const story = async (choice: object = {}) => (await worker.generation.responseFormatInventory
      .listModels({ ownerUserId, providerProfileId, providerRole: "text", ...choice })).models[0];

    expect(await story()).not.toHaveProperty("contextLimits");
    expect(await story({ refresh: true, compatibleServer: "lmstudio" })).toMatchObject({ contextWindowTokens: 8_192, contextLimits: { source: "lmstudio_model_list" } });
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls.map(([sent]) => sent.apiKey)).toEqual(["stored-key", "stored-key", "stored-key"]);
    // A job of the saved profile does not see that list, and does not ask again.
    expect(await story()).not.toHaveProperty("contextLimits");
    expect(fetch).toHaveBeenCalledTimes(3);
    // Taking a saved name back is a choice as well.
    configuration = { compatibleServer: "lmstudio" };
    expect(await story({ refresh: true, compatibleServer: "" })).not.toHaveProperty("contextLimits");
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("keeps an exported application update's global inventory stale until commit then rediscovers", async () => {
    const control = controlledPool();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: control.inventoryVersion(), name: "Model", context_length: 16_384 }] }), { headers: { "content-type": "application/json" } }));
    const composition = createApiProviderApplicationComposition(control.pool as never, {
      credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() }
    });

    await listModels(composition);
    control.setInventoryVersion("new");
    const update = composition.application.updateProfile({ ownerUserId, providerProfileId, changes: { name: "Changed" } });
    await control.updateStarted.promise;
    await listModels(composition);
    expect(fetch).toHaveBeenCalledTimes(1);

    control.releaseUpdate.resolve();
    await control.commitStarted.promise;
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "old" }] });
    expect(fetch).toHaveBeenCalledTimes(1);
    control.releaseCommit.resolve();
    await update;
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "new" }] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps global inventory stable during a held direct delete and invalidates it after commit", async () => {
    const control = controlledPool();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: control.inventoryVersion(), name: "Model", context_length: 16_384 }] }), { headers: { "content-type": "application/json" } }));
    const composition = createApiProviderApplicationComposition(control.pool as never, {
      credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() }
    });

    await listModels(composition);
    control.setInventoryVersion("after-delete");
    const removal = composition.application.deleteProfile({ ownerUserId, providerProfileId });
    await control.deleteStarted.promise;
    await listModels(composition);
    expect(fetch).toHaveBeenCalledTimes(1);

    control.releaseDelete.resolve();
    await control.commitStarted.promise;
    await listModels(composition);
    expect(fetch).toHaveBeenCalledTimes(1);
    control.releaseCommit.resolve();
    await removal;
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "after-delete" }] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("keeps staged transaction discovery private, invalidates the global cache after commit, and preserves verification eligibility", async () => {
    const control = controlledPool();
    const verification = {
      version: 1 as const, providerType: "openai_compatible" as const, endpointIdentity: "endpoint", model: "model", routeConfigHash: "route",
      adapterProtocol: "text-schema-adapter-v1" as const, operation: "story" as const, schemaHash: "schema", streaming: false,
      verifiedAt: "2026-09-01T00:00:00.000Z", expiresAt: "2026-10-01T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true
    };
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: control.inventoryVersion(), name: "Model", context_length: 16_384 }] }), { headers: { "content-type": "application/json" } }));
    const composition = createApiProviderApplicationComposition(control.pool as never, {
      credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() }, schemaVerifications: [{ ...verification, visibleAnswer: true }], schemaVerificationDigest: "registry-v1"
    });

    expect(composition.responseFormatCapabilities.registryDigest).toBe("registry-v1");
    await listModels(composition);
    control.setInventoryVersion("new");
    const transaction = composition.transaction(async (binding) => {
      await binding.runtime.inventory.listModels({ ownerUserId, providerProfileId, providerRole: "text" });
      return binding.application.updateProfile({ ownerUserId, providerProfileId, changes: { name: "Changed" } });
    });
    await control.updateStarted.promise;
    await listModels(composition);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(composition.responseFormatCapabilities.eligibility({
      providerType: "openai_compatible", endpointIdentity: "endpoint", model: "model", routeConfigHash: "route", adapterProtocol: "text-schema-adapter-v1",
      operation: "story", schemaHash: "schema", streaming: false, advertisement: { supportedParameters: ["response_format"], discoveredAt: "2026-09-18T00:00:00.000Z" }, now: "2026-09-18T00:00:00.000Z", expectedRegistryDigest: "registry-v1"
    })).toMatchObject({ status: "verified", verification });

    control.releaseUpdate.resolve();
    await control.commitStarted.promise;
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "old" }] });
    expect(fetch).toHaveBeenCalledTimes(2);
    control.releaseCommit.resolve();
    await transaction;
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "new" }] });
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not publish discovery staged by a rolled-back composition transaction", async () => {
    const control = controlledPool();
    const fetch = vi.fn(async () => new Response(JSON.stringify({ data: [{ id: control.inventoryVersion(), name: "Model", context_length: 16_384 }] }), { headers: { "content-type": "application/json" } }));
    const composition = createApiProviderApplicationComposition(control.pool as never, {
      credentialSecret: "test-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() }
    });

    await listModels(composition);
    control.setInventoryVersion("new");
    await expect(composition.transaction(async (binding) => {
      await binding.runtime.inventory.listModels({ ownerUserId, providerProfileId, providerRole: "text" });
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    await expect(listModels(composition)).resolves.toMatchObject({ models: [{ id: "old" }] });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
