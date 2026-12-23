import { describe, expect, test, vi } from "vitest";
import { toSafeProviderConfiguration } from "../../packages/application/src/providers/index.js";
import {
  createProviderCostRepository,
  createProviderCostTransactionContext
} from "../../packages/database/src/cost-repository.js";
import { PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import {
  createPostgresProviderRepositories,
  validateProviderConfiguration
} from "../../packages/database/src/provider-repository.js";
import { createPromptRepository } from "../../packages/database/src/prompt-repository.js";
import { encryptCredential } from "../../packages/story-engine/src/credentials.js";
import { ProviderDestinationNotAllowedError } from "../../packages/security/src/provider-network-policy.js";
import { buildRpgAssessmentPrompt } from "../../packages/story-engine/src/mechanics.js";
import { reportedProviderCost } from "../../packages/story-engine/src/providers.js";
import { createRuntimeProviderAdapter } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";

describe("provider PostgreSQL adapter boundaries", () => {
  function inventoryRow(providerType = "openrouter") {
    return {
      id: "00000000-0000-4000-8000-000000000010", name: "Cached text", provider_type: providerType, provider_role: "text",
      base_url: "https://openrouter.example/api/v1", default_model: "story-model", context_window_tokens: 16_384,
      max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration: { streaming: true },
      encrypted_api_key: null, credential_nonce: null, credential_auth_tag: null, credential_key_version: null,
      enabled: true, is_default: true, health_status: "unknown", consecutive_failures: 0, last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z")
    };
  }

  test.each(["openai", "openai_compatible"])("limits %s inventory fallback to direct execution with listing restrictions", async providerType => {
    const row = inventoryRow(providerType);
    const fetch = vi.fn<() => Promise<Response>>();
    const recordHealth = vi.fn();
    const { inventory } = createRuntimeProviderAdapter({
      database: { query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 }) } as never,
      credentialSecret: "credential-encryption-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() },
      health: { recordHealth }, responseFormatCapabilities: createProviderResponseFormatCapabilities()
    });
    const request = { ownerUserId: "owner", providerProfileId: row.id, providerRole: "text" as const };
    const direct = { ...request, directModel: "story-model" };
    for (const status of [403, 404]) {
      fetch.mockImplementation(async () => new Response("private", { status }));
      await expect(inventory.listModels(request)).rejects.toMatchObject({ statusCode: 502, message: expect.stringContaining(`HTTP ${status}`) });
      await expect(inventory.listModels(direct)).resolves.toMatchObject({ models: [] });
      await expect(inventory.listModels({ ...direct, refresh: true })).rejects.toThrow(/model list/i);
    }
    for (const directModel of ["", "auto", "default", "@preset/narrator"]) {
      await expect(inventory.listModels({ ...direct, directModel })).rejects.toThrow(/model list/i);
    }
    expect(recordHealth).not.toHaveBeenCalled();
    fetch.mockRejectedValueOnce(new ProviderDestinationNotAllowedError("dns"))
      .mockResolvedValueOnce(new Response("private", { status: 401 }))
      .mockResolvedValueOnce(Response.json({ error: { code: "invalid_api_key" } }, { status: 403 }))
      .mockResolvedValueOnce(new Response("<html>login</html>"))
      .mockResolvedValueOnce(Response.json({ data: [] }));
    for (const diagnosticCode of ["network_policy_denied", "authentication_failed", "authentication_failed", "invalid_response"]) {
      await expect(inventory.listModels(direct)).rejects.toMatchObject({ statusCode: 502 });
      expect(recordHealth).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "failed", diagnosticCode }));
    }
    await expect(inventory.listModels(request)).resolves.toMatchObject({ models: [] });
    await expect(inventory.listModels(request)).resolves.toMatchObject({ models: [] });
    expect(recordHealth).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "healthy" }));
    expect(fetch).toHaveBeenCalledTimes(15);
    row.provider_type = "openrouter";
    await expect(inventory.listModels(direct)).rejects.toThrow("Provider model inventory is unavailable.");
  });

  test("shares cached text inventory metadata while leaving embedding discovery independent", async () => {
    const row = inventoryRow();
    const fetch = vi.fn(async (_profile: unknown, operation: string) => new Response(JSON.stringify({ data: [{
      id: operation === "embedding model discovery" ? "embedding-model" : "story-model", name: "Model", context_length: 16_384,
      supported_parameters: ["response_format", "structured_outputs"]
    }] }), { status: 200, headers: { "content-type": "application/json" } }));
    const adapter = createRuntimeProviderAdapter({
      database: { query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 }) } as never,
      credentialSecret: "credential-encryption-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() },
      health: { recordHealth: vi.fn() }, responseFormatCapabilities: createProviderResponseFormatCapabilities()
    });

    await adapter.inventory.listModels({ ownerUserId: "owner", providerProfileId: row.id, providerRole: "text" });
    await adapter.inventory.listModels({ ownerUserId: "owner", providerProfileId: row.id, providerRole: "text" });
    row.provider_role = "embedding";
    await adapter.inventory.listModels({ ownerUserId: "owner", providerProfileId: row.id, providerRole: "embedding" });

    expect(fetch).toHaveBeenCalledTimes(2);
  });
  test.each(["modern", "legacy"])("compares the effective %s Chat settings in queued profile revisions", async preset => {
    const row = inventoryRow("openai_compatible");
    const revision = async (chatCompletions?: Record<string, unknown>) => {
      const configuration = chatCompletions ? { streaming: true, chatCompletions } : { streaming: true };
      const adapter = createRuntimeProviderAdapter({
        database: { query: vi.fn().mockResolvedValue({ rows: [{ ...row, configuration }], rowCount: 1 }) } as never,
        credentialSecret: "credential-encryption-secret", transport: { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() },
        health: { recordHealth: vi.fn() }
      });
      return (await adapter.execution.text({ ownerUserId: "owner" }, row.id, "text", row.default_model)).executionRevision;
    };
    const modern = preset === "modern";
    const expanded = { preset, streamUsageOption: true, jsonObject: true, sampling: !modern,
      instructionRole: modern ? "developer" : "system", tokenLimitField: modern ? "max_completion_tokens" : "max_tokens" };
    const shorthand = await revision({ preset, streamUsageOption: true });
    expect(shorthand).toBe(await revision(expanded));
    expect(shorthand).not.toBe(await revision({ ...expanded, sampling: modern }));
    expect(shorthand).not.toBe(await revision({ ...expanded, streamUsageOption: false }));
    if (!modern) expect(shorthand).toBe(await revision());
  });

  test("costs a call at entered prices without making prices part of the execution identity", async () => {
    // Test prices in US dollars per token.
    const modelPrices = { "story-model": { input: "0.000003", output: "0.000015" } };
    const row = (configuration: Record<string, unknown>) => ({
      id: "00000000-0000-4000-8000-000000000011", name: "Priced text", provider_type: "anthropic", provider_role: "text",
      base_url: "https://anthropic.example", default_model: "story-model", text_selection: null, context_window_tokens: 16_384,
      max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration,
      encrypted_api_key: null, credential_nonce: null, credential_auth_tag: null, credential_key_version: null,
      enabled: true, is_default: true, health_status: "unknown", consecutive_failures: 0, last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z")
    });
    const fetch = vi.fn(async () => Response.json({
      id: "msg_01", type: "message", model: "story-model", content: [{ type: "text", text: "{}" }], stop_reason: "end_turn",
      usage: { input_tokens: 12, output_tokens: 7 }
    }));
    const execution = async (configuration: Record<string, unknown>) => createRuntimeProviderAdapter({
      database: { query: vi.fn().mockResolvedValue({ rows: [row(configuration)], rowCount: 1 }) } as never,
      credentialSecret: "credential-encryption-secret", transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() },
      health: { recordHealth: vi.fn() }
    }).execution.text({ ownerUserId: "owner" }, row({}).id, "text", "story-model");

    const priced = await execution({ streaming: false, modelPrices });
    const unpriced = await execution({ streaming: false });
    expect(priced.configuration).toEqual(unpriced.configuration);
    expect(priced.executionRevision).toBe(unpriced.executionRevision);
    await expect(priced.execute({ systemPrompt: "system", input: "input" })).resolves.toMatchObject({ reportedCost: { amount: "0.000141", currency: "USD" } });
    await expect(unpriced.execute({ systemPrompt: "system", input: "input" })).resolves.toMatchObject({ reportedCost: null });
  });
  test("validates provider-specific configuration before projecting its safe fields", () => {
    expect(() => validateProviderConfiguration("sogni", {
      pollIntervalMs: 4_000,
      maximumPollIntervalMs: 2_000,
      apiKey: "must-never-be-projected"
    })).toThrow(/maximum poll interval/i);

    const configuration = validateProviderConfiguration("sogni_sdk", {
      defaultWidth: 1_024,
      defaultHeight: 1_024,
      contentFilter: "enabled",
      apiKey: "must-never-be-projected",
      encryptionKey: "must-never-be-projected"
    });

    expect(configuration).toMatchObject({
      defaultWidth: 1_024,
      defaultHeight: 1_024,
      contentFilter: "enabled"
    });
    expect(configuration).not.toHaveProperty("apiKey");
    expect(configuration).not.toHaveProperty("encryptionKey");
  });

  test("accepts only transaction contexts created from a caller-owned database client", async () => {
    const writer = { query: vi.fn().mockResolvedValue({ rows: [{ id: "cost-id" }] }) };
    const reader = { query: vi.fn() };
    const repository = createProviderCostRepository(reader as never);
    const command = {
      ownerUserId: "00000000-0000-4000-8000-000000000001",
      campaignId: "00000000-0000-4000-8000-000000000002",
      providerProfileId: "00000000-0000-4000-8000-000000000003",
      providerType: "openai_compatible" as const,
      requestedModel: "story-model",
      category: "story" as const,
      operation: "story.generate",
      usage: { inputTokens: 10, outputTokens: 5 },
      reportedCost: { amount: "0.125", currency: "USD" },
      localCallId: "00000000-0000-4000-8000-000000000004"
    };

    await expect(repository.recordCost({}, command)).rejects.toThrow(/transaction context/i);
    await expect(repository.recordCost(
      createProviderCostTransactionContext(writer as never),
      command
    )).resolves.toBe("cost-id");

    expect(writer.query).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(writer.query.mock.calls)).not.toContain("must-never");
  });

  test("records tiny provider costs in the database decimal contract", async () => {
    const writer = { query: vi.fn().mockResolvedValue({ rows: [{ id: "cost-id" }] }) };
    const repository = createProviderCostRepository({ query: vi.fn() } as never);
    const reportedCost = reportedProviderCost({ cost: 1.2e-7, currency: "USD" });
    expect(reportedCost).toEqual({ amount: "0.00000012", currency: "USD" });
    if (!reportedCost) throw new Error("Expected a normalized provider cost.");

    await expect(repository.recordCost(
      createProviderCostTransactionContext(writer as never),
      {
        ownerUserId: "00000000-0000-4000-8000-000000000001",
        campaignId: "00000000-0000-4000-8000-000000000002",
        providerProfileId: "00000000-0000-4000-8000-000000000003",
        providerType: "openrouter",
        requestedModel: "qwen/qwen3-embedding-8b",
        category: "memory",
        operation: "memory_embedding",
        usage: { inputTokens: 10, totalTokens: 10 },
        reportedCost,
        localCallId: "00000000-0000-4000-8000-000000000004"
      }
    )).resolves.toBe("cost-id");

    expect(writer.query.mock.calls[0]?.[1]).toContain("0.00000012");
    expect(JSON.stringify(writer.query.mock.calls)).not.toContain("1.2e-7");
  });

  test("keeps credentials runtime-private while reusing the injected pinned transport", async () => {
    const plaintext = "test-secret-never-public";
    const encrypted = encryptCredential(plaintext, "credential-encryption-secret");
    const row = {
      id: "00000000-0000-4000-8000-000000000011",
      name: "Pinned provider",
      provider_type: "openai_compatible",
      provider_role: "text",
      base_url: "https://provider.test/v1",
      default_model: "story-model",
      context_window_tokens: 16_384,
      max_output_tokens: 2_048,
      temperature: 0.5,
      request_timeout_ms: 60_000,
      configuration: { streaming: true, apiKey: "stored-config-secret" },
      encrypted_api_key: encrypted.ciphertext,
      credential_nonce: encrypted.nonce,
      credential_auth_tag: encrypted.authTag,
      credential_key_version: encrypted.keyVersion,
      enabled: true,
      is_default: true,
      health_status: "unknown",
      consecutive_failures: 0,
      last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"),
      updated_at: new Date("2026-01-01T00:00:00Z")
    };
    const database = {
      query: vi.fn(async (statement: string) => statement.startsWith("SELECT")
        ? { rows: [row], rowCount: 1 }
        : { rows: [], rowCount: 1 })
    };
    const fetch = vi.fn(async (profile: { apiKey?: string }) => {
      expect(profile.apiKey).toBe(plaintext);
      return new Response(JSON.stringify({ data: [{ id: "story-model", name: "Story Model", context_length: 16_384, shutdown_date: "2026-12-31" }] }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    });
    const transport = {
      fetch,
      validateSdkEndpoint: vi.fn(),
      close: vi.fn()
    };
    const health = { recordHealth: vi.fn() };
    const adapter = createRuntimeProviderAdapter({
      database: database as never,
      credentialSecret: "credential-encryption-secret",
      transport,
      health
    });

    const lease = await adapter.leases.leaseResolved(
      { ownerUserId: "00000000-0000-4000-8000-000000000012" },
      row.id,
      "text",
      "story-model"
    );
    const inventory = await adapter.inventory.listModels({
      ownerUserId: "00000000-0000-4000-8000-000000000012",
      providerProfileId: row.id,
      providerRole: "text"
    });
    const execution = await adapter.execution.text(
      { ownerUserId: "00000000-0000-4000-8000-000000000012" },
      row.id,
      "text",
      "alternate-model"
    );
    await adapter.storeCredential("00000000-0000-4000-8000-000000000012", row.id, plaintext);

    expect(inventory.models).toEqual([expect.objectContaining({ id: "story-model", name: "Story Model", contextWindowTokens: 16_384, shutdownDate: "2026-12-31", responseFormatAdvertisement: expect.objectContaining({ supportedParameters: null, discoveredAt: expect.any(String) }) })]);
    expect(execution).toMatchObject({
      id: row.id,
      name: row.name,
      model: "alternate-model"
    });
    row.base_url = "https://changed-provider.example/v1";
    const changedEndpointExecution = await adapter.execution.text(
      { ownerUserId: "00000000-0000-4000-8000-000000000012" },
      row.id,
      "text",
      "alternate-model"
    );
    expect(changedEndpointExecution.endpointIdentity).not.toBe(execution.endpointIdentity);
    expect(changedEndpointExecution.authorityRevision).not.toBe(execution.authorityRevision);
    row.temperature = 0.9;
    const ordinaryEditExecution = await adapter.execution.text(
      { ownerUserId: "00000000-0000-4000-8000-000000000012" }, row.id, "text", "alternate-model"
    );
    expect(ordinaryEditExecution.authorityRevision).toBe(changedEndpointExecution.authorityRevision);
    row.encrypted_api_key = `${encrypted.ciphertext}changed`;
    const credentialChangedExecution = await adapter.execution.text(
      { ownerUserId: "00000000-0000-4000-8000-000000000012" }, row.id, "text", "alternate-model"
    );
    expect(credentialChangedExecution.authorityRevision).not.toBe(ordinaryEditExecution.authorityRevision);
    expect(JSON.stringify(changedEndpointExecution)).not.toContain(row.base_url);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(health.recordHealth).toHaveBeenCalledWith(expect.objectContaining({ outcome: "healthy" }));
    const publicValues = JSON.stringify({ lease, inventory, execution });
    expect(publicValues).not.toContain(plaintext);
    expect(publicValues).not.toContain(encrypted.ciphertext);
    expect(publicValues).not.toContain("stored-config-secret");
    expect(JSON.stringify(database.query.mock.calls)).not.toContain(plaintext);
  });

  test("requires an independently configured embedding profile for OpenRouter inventory and execution", async () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000013",
      name: "OpenRouter text fallback",
      provider_type: "openrouter",
      provider_role: "text",
      base_url: "https://openrouter.ai/api/v1",
      default_model: "openai/gpt-4o-mini",
      context_window_tokens: 128_000,
      max_output_tokens: 4_096,
      temperature: 0.5,
      request_timeout_ms: 60_000,
      configuration: {},
      encrypted_api_key: null,
      credential_nonce: null,
      credential_auth_tag: null,
      credential_key_version: null,
      enabled: true,
      is_default: true,
      health_status: "unknown",
      consecutive_failures: 0,
      last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"),
      updated_at: new Date("2026-01-01T00:00:00Z")
    };
    const database = {
      query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 })
    };
    const fetch = vi.fn(async (_profile, operation: string, url: string) => {
      expect(operation).toBe("embedding model discovery");
      expect(url).toBe("https://openrouter.ai/api/v1/embeddings/models");
      return new Response(JSON.stringify({
        data: [{
          id: "openai/text-embedding-3-small",
          name: "Text Embedding 3 Small",
          context_length: 8_192
        }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    });
    const health = { recordHealth: vi.fn() };
    const adapter = createRuntimeProviderAdapter({
      database: database as never,
      credentialSecret: "credential-encryption-secret",
      transport: { fetch, validateSdkEndpoint: vi.fn(), close: vi.fn() },
      health
    });

    const scope = { ownerUserId: "00000000-0000-4000-8000-000000000012" };
    await expect(adapter.inventory.listModels({ ...scope, providerProfileId: row.id, providerRole: "embedding" }))
      .rejects.toMatchObject({ statusCode: 404 });
    await expect(adapter.execution.embedding(scope, row.id, "embedding", "embed-model")).rejects.toMatchObject({ statusCode: 404 });
    expect(fetch).not.toHaveBeenCalled();
    expect(health.recordHealth).not.toHaveBeenCalled();

    row.provider_role = "embedding";
    const inventory = await adapter.inventory.listModels({ ...scope, providerProfileId: row.id, providerRole: "embedding" });

    expect(inventory).toEqual({
      providerProfileId: row.id,
      providerRole: "embedding",
      models: [{
        id: "openai/text-embedding-3-small",
        name: "Text Embedding 3 Small",
        loaded: true,
        contextWindowTokens: 8_192
      }]
    });
    expect(health.recordHealth).toHaveBeenCalledWith(expect.objectContaining({ outcome: "healthy" }));
  });

  test("says why the server did not reach a provider, for every role and without the address", async () => {
    const transport = { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() };
    const adapter = createRuntimeProviderAdapter({ database: { query: vi.fn() } as never, credentialSecret: "credential-encryption-secret", transport, health: { recordHealth: vi.fn() } });
    const candidate = {
      ownerUserId: "00000000-0000-4000-8000-000000000021", name: "Pictures", providerType: "openai_compatible" as const, baseUrl: "http://private-provider.test:8080/v1", defaultModel: "",
      contextWindowTokens: 16_384, maxOutputTokens: 2_048, temperature: 0.5, requestTimeoutMs: 60_000, configuration: toSafeProviderConfiguration({}), enabled: true, isDefault: false
    };
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect ECONNREFUSED 10.1.2.3:8080"), { code: "ECONNREFUSED" }) });
    const cases = [
      [() => { throw new ProviderDestinationNotAllowedError("address"); }, "provider_address_not_allowed", /PROVIDER_NETWORK_ALLOWLIST/],
      [() => { throw new ProviderDestinationNotAllowedError("dns"); }, "provider_host_not_found", /host name/],
      [() => { throw new ProviderDestinationNotAllowedError("redirect"); }, "provider_redirected", /final address/],
      [() => { throw new ProviderDestinationNotAllowedError("url"); }, undefined, /^Provider model inventory is unavailable\.$/],
      [() => { throw refused; }, "provider_unreachable", /could not connect/],
      [() => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); }, "provider_no_answer", /raise the request timeout/],
      [() => new Response("private", { status: 403 }), "model_list_forbidden", /API key/],
      [() => new Response("private", { status: 404 }), "model_list_not_found", /base URL and the provider type/],
      // LM Studio answers an address that it does not know with HTTP 200 and an error text.
      [() => Response.json({ error: "Unexpected endpoint. private" }), "invalid_model_list", /base URL and the provider type/],
      [() => new Response("<html>private</html>"), "invalid_model_list", /Custom model ID/],
      [() => Response.json({}), "invalid_model_list", /Custom model ID/]
    ] as const;
    for (const providerType of ["openai_compatible", "lmstudio"] as const) {
      for (const providerRole of ["image", "embedding", "text"] as const) {
        const discover = () => adapter.inventory.discoverCandidateModels({ ...candidate, providerType, providerRole });
        for (const [answer, code, message] of cases) {
          transport.fetch.mockImplementation(async () => answer());
          const failure = await discover().catch((error: unknown) => error) as Error & { code?: string };
          expect(failure).toMatchObject({ statusCode: 502, message: expect.stringMatching(message) });
          expect(failure.code).toBe(code);
          expect(String(failure)).not.toMatch(/private|10\.1\.2\.3/);
        }
        transport.fetch.mockImplementation(async () => Response.json({ error: { code: "invalid_api_key" } }, { status: 401 }));
        await expect(discover()).rejects.toMatchObject({ statusCode: 502, providerFailure: { rejection: { reason: "authentication" } } });
        transport.fetch.mockImplementation(async () => Response.json({ models: [] }));
        await expect(discover()).resolves.toMatchObject({ models: [] });
      }
    }
  });

  test("records a refused or broken LM Studio list as a failed check of the profile", async () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000041", name: "Local", provider_type: "lmstudio", provider_role: "text", base_url: "http://lmstudio.test:1234/v1", default_model: "story-model",
      context_window_tokens: 16_384, max_output_tokens: 2_048, temperature: 0.5, request_timeout_ms: 60_000, configuration: {}, enabled: true, is_default: false,
      health_status: "unknown", consecutive_failures: 0, created_at: new Date(), updated_at: new Date()
    };
    const transport = { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() };
    const health = { recordHealth: vi.fn() };
    const adapter = createRuntimeProviderAdapter({ database: { query: vi.fn().mockResolvedValue({ rows: [row], rowCount: 1 }) } as never, credentialSecret: "credential-encryption-secret", transport, health });
    for (const [status, body, code, diagnosticCode] of [
      [403, "", "model_list_forbidden", "authentication_failed"],
      [404, "", "model_list_not_found", "invalid_response"],
      [200, '{"error":"Unexpected endpoint"}', "invalid_model_list", "invalid_response"]
    ] as const) {
      transport.fetch.mockImplementation(async () => new Response(body, { status }));
      await expect(adapter.inventory.listModels({ ownerUserId: "00000000-0000-4000-8000-000000000042", providerProfileId: row.id, providerRole: "text", refresh: true })).rejects.toMatchObject({ code });
      expect(health.recordHealth).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: "failed", diagnosticCode }));
    }
  });

  test("normalizes candidate inventory failures without exposing provider details", async () => {
    const transport = {
      fetch: vi.fn(async () => {
        throw new Error("upstream secret: bearer-token at https://private-provider.test/models");
      }),
      validateSdkEndpoint: vi.fn(),
      close: vi.fn()
    };
    const adapter = createRuntimeProviderAdapter({
      database: { query: vi.fn() } as never,
      credentialSecret: "credential-encryption-secret",
      transport,
      health: { recordHealth: vi.fn() }
    });
    const candidate = {
      ownerUserId: "00000000-0000-4000-8000-000000000021",
      name: "Candidate",
      providerType: "openai_compatible" as const,
      providerRole: "text" as const,
      baseUrl: "https://private-provider.test/v1",
      defaultModel: "story-model",
      contextWindowTokens: 16_384,
      maxOutputTokens: 2_048,
      temperature: 0.5,
      requestTimeoutMs: 60_000,
      configuration: toSafeProviderConfiguration({}),
      enabled: true,
      isDefault: false
    };

    for (const inventoryCall of [
      () => adapter.inventory.discoverCandidateModels(candidate),
      () => adapter.discoverCandidateModelsWithCredential(candidate, "bearer-token")
    ]) {
      await expect(inventoryCall()).rejects.toMatchObject({
        message: expect.not.stringMatching(/secret|private-provider|bearer/),
        code: "provider_unreachable",
        statusCode: 502
      });
    }
  });

  test("acquires the role advisory lock before row locks when an update selects a default", async () => {
    const row = {
      id: "00000000-0000-4000-8000-000000000031",
      name: "Default candidate",
      provider_type: "openai_compatible",
      provider_role: "text",
      base_url: "https://provider.test/v1",
      default_model: "story-model",
      context_window_tokens: 16_384,
      max_output_tokens: 2_048,
      temperature: 0.5,
      request_timeout_ms: 60_000,
      configuration: {},
      encrypted_api_key: null,
      credential_nonce: null,
      credential_auth_tag: null,
      credential_key_version: null,
      enabled: true,
      is_default: false,
      health_status: "unknown",
      consecutive_failures: 0,
      last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"),
      updated_at: new Date("2026-01-01T00:00:00Z")
    };
    const statements: string[] = [];
    const database = {
      query: vi.fn(async (statement: string) => {
        statements.push(statement.replace(/\s+/g, " ").trim());
        if (/^SELECT provider_role /.test(statements.at(-1)!)) return { rows: [{ provider_role: "text" }] };
        if (/^SELECT id, name, provider_type/.test(statements.at(-1)!)) return { rows: [row] };
        if (/RETURNING id, name, provider_type/.test(statements.at(-1)!)) return { rows: [{ ...row, is_default: true }] };
        return { rows: [] };
      })
    };

    await createPostgresProviderRepositories(database as never).profiles.updateProfile({
      ownerUserId: "00000000-0000-4000-8000-000000000032",
      providerProfileId: row.id,
      changes: { isDefault: true }
    });

    expect(statements[0]).toMatch(/^SELECT provider_role .*WHERE id=\$1 AND owner_user_id=\$2$/);
    expect(statements[0]).not.toContain("FOR UPDATE");
    expect(statements[1]).toContain("pg_advisory_xact_lock");
    expect(statements[2]).toContain("FOR UPDATE");
  });

  test("preserves structured prompt examples and recalculates their token estimate", async () => {
    const prompts = createPromptRepository({ query: vi.fn() } as never);
    const preview = await prompts.previewPrompt({
      ownerUserId: "00000000-0000-4000-8000-000000000041",
      key: "rpg_assessment",
      content: PROMPT_TEMPLATE_CATALOG.rpg_assessment.defaultContent
    });
    const expectedInput = buildRpgAssessmentPrompt(
      {
        authoritativeRules: ["Moonlit gates open only for a spoken promise."],
        campaignState: { location: "Rainbridge", openThreads: ["Who sealed the eastern gate?"] }
      },
      "Mira attempts to open the sealed gate.",
      [{ id: "resolve", name: "Resolve", value: 63, note: "Courage under pressure." }]
    );

    expect(preview.sections.find((section) => section.role === "input")?.content).toBe(expectedInput);
    expect(preview.estimatedTokens).toBe(Math.max(
      1,
      Math.ceil(preview.sections.reduce((total, section) => total + section.content.length, 0) / 4)
    ));
  });
});
