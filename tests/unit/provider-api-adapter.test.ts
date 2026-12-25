import { describe, expect, it, vi } from "vitest";
import { createProviderApplicationAdapter } from "../../services/api/src/provider-application-adapter.js";
import { providerEndpointIdentity } from "../../services/runtime/src/provider-capability-cache.js";
import { getProviderOutputSchemaV2, openAiOutputSchemaVersions, lmStudioOutputSchemaVersions } from "../../packages/contracts/src/provider-output-schema.js";
import { capabilityRouteConfigHash } from "../../packages/contracts/src/provider-capability-identity.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";

const owner = "00000000-0000-4000-8000-000000000001";
const id = "00000000-0000-4000-8000-000000000002";
const input = {
  name: "Text", providerType: "openrouter", providerRole: "text", baseUrl: "https://openrouter.example/api/v1",
  defaultModel: "model", contextWindowTokens: 8192, maxOutputTokens: 1024, temperature: 0.5, requestTimeoutMs: 60_000,
  configuration: {}, enabled: true, isDefault: false
};

function adapter(responseFormatCapabilities?: object) {
  const application = {
    createProfile: vi.fn(), updateProfile: vi.fn(), listProfiles: vi.fn(), listModels: vi.fn()
  };
  const runtime = { storeCredential: vi.fn(), discoverCandidateModelsWithCredential: vi.fn(),
    resolveCandidatePresetWithCredential: vi.fn(async (_candidate: { baseUrl: string }, _slug: string, _credential: string | null) => ({ preset: {} })),
    presetSaveAuthoritySnapshot: vi.fn(async (_ownerUserId: string, _providerProfileId: string, _lock: boolean): Promise<Readonly<{ candidate: unknown; hasCredential: boolean; readSavedCredential(): string | null; revision: string }> | null> => null) };
  return { application, runtime, adapter: createProviderApplicationAdapter({ application, runtime, responseFormatCapabilities, transaction: async (work: (binding: never) => Promise<unknown>) => work({ application, runtime } as never) } as never) };
}

describe("provider API configuration boundary", () => {
  it("starts a new compatible text server with Modern Chat and Legacy JSON until verified", async () => {
    const value = adapter();
    const profile = { ...input, providerType: "openai_compatible" };
    value.application.createProfile.mockResolvedValue({ profile: { ...profile, id, hasCredential: false, health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now" }, configurationProjection: { kind: "same_request_echo", configuration: {} } });
    await value.adapter.create(owner, profile as never);
    expect(value.application.createProfile.mock.calls[0]?.[0].configuration).toEqual({
      textResponseFormatPolicy: "legacy", chatCompletions: { preset: "modern" }
    });
  });

  it("hides unsafe historical URLs and their capability state until the endpoint is repaired", async () => {
    const value = adapter({ registryDigest: "a".repeat(64), eligibility: vi.fn() });
    value.application.listProfiles.mockResolvedValue([{ ...input, id, providerType: "openai",
      baseUrl: "https://user:private@gateway.test/v1?key=private", health: {
        status: "unknown", consecutiveFailures: 0, lastCheckedAt: null
      } }]);
    const [saved] = await value.adapter.list(owner);
    expect(saved?.baseUrl).toBe("");
    expect(saved?.responseFormatCapability).toBeUndefined();
    expect(JSON.stringify(saved)).not.toContain("private");
  });

  it("shows verified LM Studio v2 coverage from the operator registry without model advertising", async () => {
    const story = lmStudioOutputSchemaVersions("story")[0]!;
    const value = adapter({
      registryDigest: "a".repeat(64), nativeTextExecutionPlanAdmission: true,
      eligibilityV2: ({ schemaHash }: { schemaHash: string }) => schemaHash === story.schemaHash
        ? { status: "verified", reason: "verified", verification: { verifiedAt: "2026-12-02T00:00:00Z", expiresAt: "2026-12-03T00:00:00Z" } }
        : { status: "unknown", reason: "missing_verification", verification: null }
    });
    value.application.listProfiles.mockResolvedValue([{ ...input, id, providerType: "lmstudio",
      configuration: { textResponseFormatPolicy: "required" }, health: {
        status: "healthy", consecutiveFailures: 0, lastCheckedAt: null
      } }]);
    const [profile] = await value.adapter.list(owner);
    expect(profile?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({
      operation: "story", streaming: true, status: "verified", schemaHash: story.schemaHash, schemaVersion: story.version
    }));
  });

  it.each(["openai", "openai_compatible", "openrouter"] as const)("reports independent %s tracking coverage without extending Story requirements", async providerType => {
    const schemas = providerType === "openai" ? openAiOutputSchemaVersions("cast_discovery")
      : ["cast-discovery-v1", "cast-discovery-v2", "cast-discovery-v3"].map(version => getProviderOutputSchemaV2("cast_discovery", version));
    const records = schemas.map(schema => ({
      version: 2 as const, providerType, endpointIdentity: providerEndpointIdentity(input.baseUrl), model: input.defaultModel,
      routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2" as const, operation: "cast_discovery" as const,
      schemaHash: schema.schemaHash, streaming: false, verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
      providerRoutingSlugs: providerType === "openrouter" ? ["fixture"] : [], visibleAnswer: true as const, castEvidence: true as const, nativeOpenTrackerObjects: false
    }));
    const value = adapter(createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-12-15T00:00:00.000Z") }));
    const profile = { ...input, id, providerType, health: { status: "healthy", consecutiveFailures: 0, lastCheckedAt: null } };
    value.application.listProfiles.mockResolvedValue([profile, { ...profile, defaultModel: "different" }]);
    const [saved, changed] = await value.adapter.list(owner);
    const expected = providerType === "openrouter" ? { status: "unknown", reason: "missing_metadata" }
      : { status: "verified", schemaVersion: schemas.at(-1)!.version };
    expect(saved?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({ operation: "cast_discovery", streaming: false, ...expected }));
    expect(changed?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({ operation: "cast_discovery", status: "unknown" }));
    expect(saved?.responseFormatCapability?.requirements?.game).not.toContain("cast_discovery:nonstream");
    if (providerType !== "openrouter") {
      const older = adapter(createProviderResponseFormatCapabilities({ records: records.slice(0, 1), now: () => Date.parse("2026-12-15T00:00:00.000Z") }));
      older.application.listProfiles.mockResolvedValue([profile]);
      const [v1] = await older.adapter.list(owner);
      expect(v1?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({
        operation: "cast_discovery", status: "verified", schemaVersion: schemas[0]!.version
      }));
    }
  });

  it("explains a policy mismatch without granting or borrowing the other profile's evidence", async () => {
    const story = lmStudioOutputSchemaVersions("story")[0]!;
    const records = (["required", "auto"] as const).map((policy, index) => ({
      version: 2 as const, providerType: "openai_compatible" as const, endpointIdentity: providerEndpointIdentity(input.baseUrl),
      model: `model-${index}`, routeConfigHash: capabilityRouteConfigHash({ textResponseFormatPolicy: policy }),
      adapterProtocol: "text-schema-adapter-v2" as const, operation: "story" as const, schemaHash: story.schemaHash, streaming: false,
      verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z", providerRoutingSlugs: [],
      visibleAnswer: true as const, nativeOpenTrackerObjects: story.requiresOpenTrackerObjects
    }));
    const capabilities = createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-12-15T00:00:00.000Z") });
    const value = adapter({ ...capabilities, nativeTextExecutionPlanAdmission: true });
    const profile = { ...input, id, providerType: "openai_compatible", defaultModel: "model-0",
      health: { status: "healthy", consecutiveFailures: 0, lastCheckedAt: null } };
    value.application.listProfiles.mockResolvedValue([
      { ...profile, configuration: { textResponseFormatPolicy: "auto" } },
      { ...profile, defaultModel: "model-1" },
      { ...profile, configuration: { streamingSupport: true, textResponseFormatPolicy: "auto" } },
      { ...profile, baseUrl: "https://other.test", configuration: { textResponseFormatPolicy: "auto" } },
      { ...profile, defaultModel: "wrong", configuration: { textResponseFormatPolicy: "auto" } }
    ]);
    const summaries = (await value.adapter.list(owner)).map(item => item.responseFormatCapability?.operations
      .find(operation => operation.operation === "story" && !operation.streaming));
    expect(summaries.map(summary => summary?.reason)).toEqual([
      "policy_mismatch", "policy_mismatch", "missing_verification", "missing_verification", "missing_verification"
    ]);
    for (const summary of summaries) expect(summary).toMatchObject({ status: "unknown", verifiedAt: null, expiresAt: null });
  });

  it("shows no version 1 schema as verified for oMLX, even with a matching record, and keeps version 2 records", async () => {
    const configuration = { textResponseFormatPolicy: "auto", compatibleServer: "omlx" };
    const story = getProviderOutputSchema("story"), cast = getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v2");
    const shared = { providerType: "openai_compatible" as const, endpointIdentity: providerEndpointIdentity(input.baseUrl), model: "model",
      routeConfigHash: capabilityRouteConfigHash(configuration), streaming: false, verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
      providerRoutingSlugs: [], visibleAnswer: true as const };
    const records = [
      { ...shared, version: 1 as const, adapterProtocol: "text-schema-adapter-v1" as const, operation: "story" as const, schemaHash: story.schemaHash, nativeOpenTrackerObjects: story.requiresOpenTrackerObjects },
      { ...shared, version: 2 as const, adapterProtocol: "text-schema-adapter-v2" as const, operation: "cast_discovery" as const, schemaHash: cast.schemaHash, nativeOpenTrackerObjects: cast.requiresOpenTrackerObjects, castEvidence: true as const }
    ];
    const value = adapter(createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-12-15T00:00:00.000Z") }));
    value.application.listProfiles.mockResolvedValue([{ ...input, id, providerType: "openai_compatible", configuration,
      health: { status: "healthy", consecutiveFailures: 0, lastCheckedAt: null } }]);
    const operations = (await value.adapter.list(owner))[0]!.responseFormatCapability!.operations;
    for (const operation of ["story", "choices", "continuity_review"]) {
      for (const row of operations.filter(item => item.operation === operation)) expect(row).toMatchObject({ status: "unknown", reason: "server_text_limits", verifiedAt: null });
    }
    expect(operations.find(row => row.operation === "cast_discovery")).toMatchObject({ status: "verified", schemaHash: cast.schemaHash });
  });

  it("shows a verified schema on an OpenAI-compatible profile whose server lists no parameters, and leaves OpenRouter unknown", async () => {
    const story = lmStudioOutputSchemaVersions("story")[0]!;
    const baseUrl = "http://server.test:1234/v1";
    const configuration = { textResponseFormatPolicy: "required" };
    const records = [false, true].map((streaming) => ({
      version: 2 as const, providerType: "openai_compatible" as const, endpointIdentity: providerEndpointIdentity(baseUrl), model: "model",
      routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v2" as const, operation: "story" as const,
      schemaHash: story.schemaHash, streaming, verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
      providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: story.requiresOpenTrackerObjects
    }));
    const capabilities = createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-12-15T00:00:00.000Z") });
    const value = adapter({ ...capabilities, nativeTextExecutionPlanAdmission: true });
    const health = { status: "healthy", consecutiveFailures: 0, lastCheckedAt: null };
    value.application.listProfiles.mockResolvedValue([
      { ...input, id, providerType: "openai_compatible", baseUrl, configuration, health },
      { ...input, id, configuration, health },
      { ...input, id, providerType: "openai_compatible", baseUrl: "http://server.test:1234/", configuration, health },
      { ...input, id, providerType: "openai_compatible", baseUrl: "http://server.test:1234/other", configuration, health }
    ]);
    const [compatible, openRouter, implicitV1, otherGateway] = await value.adapter.list(owner);
    expect(implicitV1?.responseFormatCapability).toEqual(compatible?.responseFormatCapability);
    expect(otherGateway?.responseFormatCapability?.operations.some((op) => op.status === "verified")).toBe(false);
    expect(compatible?.responseFormatCapability?.requirements).toEqual({
      game: ["story:nonstream", "rpg_assessment:nonstream", "event_trigger_before:nonstream",
        "event_trigger_after:nonstream", "scene_coverage:nonstream", "event_coverage:nonstream"],
      storyteller: ["story:nonstream", "choices:nonstream"]
    });
    expect(compatible?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({
      operation: "event_coverage", streaming: false, status: "unknown", reason: "missing_verification"
    }));
    for (const streaming of [false, true]) {
      expect(compatible?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({
        operation: "story", streaming, status: "verified", schemaVersion: story.version, schemaHash: story.schemaHash
      }));
    }
    expect(openRouter?.responseFormatCapability?.operations).toContainEqual(expect.objectContaining({
      operation: "story", streaming: false, status: "unknown", reason: "missing_metadata"
    }));
  });

  it("projects a common verified Story schema for streaming and recovery, or explains the gap", async () => {
    const [first, second] = lmStudioOutputSchemaVersions("story");
    const modelProfile = { ...input, id, providerType: "openai_compatible",
      configuration: { streaming: true }, health: { status: "healthy", consecutiveFailures: 0, lastCheckedAt: null } };
    const records = [false, true].map((streaming) => ({
      version: 2 as const, providerType: "openai_compatible" as const, endpointIdentity: providerEndpointIdentity(input.baseUrl),
      model: "model", routeConfigHash: capabilityRouteConfigHash(modelProfile.configuration),
      adapterProtocol: "text-schema-adapter-v2" as const, operation: "story" as const,
      schemaHash: streaming ? first!.schemaHash : second!.schemaHash, streaming,
      verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
      providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: true
    }));
    const coverage = async (evidence: typeof records, now = "2026-12-15T00:00:00.000Z") => {
      const capabilities = createProviderResponseFormatCapabilities({ records: evidence, now: () => Date.parse(now) });
      const value = adapter({ ...capabilities, nativeTextExecutionPlanAdmission: true });
      value.application.listProfiles.mockResolvedValue([modelProfile]);
      const [profile] = await value.adapter.list(owner);
      return profile!.responseFormatCapability!.operations.filter(row => row.operation === "story");
    };
    expect(await coverage(records)).toEqual([
      expect.objectContaining({ status: "unknown", reason: "no_common_version" }),
      expect.objectContaining({ status: "unknown", reason: "no_common_version" })
    ]);
    const complete = [...records, { ...records[1]!, schemaHash: second!.schemaHash }];
    expect(await coverage(complete)).toEqual([false, true].map(streaming =>
      expect.objectContaining({ streaming, status: "verified", schemaHash: second!.schemaHash })));
    expect(await coverage(complete, "2027-01-14T00:00:00.000Z")).toEqual([false, true].map(streaming =>
      expect.objectContaining({ streaming, status: "unknown", reason: "expired" })));
  });

  it.each([
    [{ kind: "openrouter_preset", slug: "night-shift" }, "legacy"],
    [{ kind: "model", modelId: "model" }, "required"]
  ] as const)("rejects generic text generation without an operation contract for %j", async (selection, policy) => {
    const value = adapter();
    const execute = vi.fn();
    (value.application as never as { resolveDirect: ReturnType<typeof vi.fn> }).resolveDirect = vi.fn(async () => ({
      status: "resolved", providerProfileId: id, model: selection.kind === "model" ? selection.modelId : `@preset/${selection.slug}`
    }));
    value.application.listProfiles.mockResolvedValue([{ ...input, id, textSelection: selection,
      configuration: { textResponseFormatPolicy: policy } }]);
    (value.runtime as never as { execution: unknown }).execution = { text: vi.fn(async () => ({ model: "model", execute })) };
    await expect(value.adapter.generateText(owner, { messages: [{ role: "user", content: "Hello" }] } as never))
      .rejects.toMatchObject({ code: "unsupported_operation", statusCode: 409 });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["create", "update", "candidate"] as const)("rejects an invalid raw response format policy for %s before safe projection", async (operation) => {
    const value = adapter();
    const invalid = { ...input, configuration: { textResponseFormatPolicy: "schema", ignoredClaim: true } };
    const call = operation === "create" ? () => value.adapter.create(owner, invalid as never)
      : operation === "update" ? () => value.adapter.update(owner, id, { configuration: invalid.configuration } as never)
        : () => value.adapter.discoverModels(owner, invalid as never);
    await expect(call()).rejects.toMatchObject({ statusCode: 400 });
    expect(value.application.createProfile).not.toHaveBeenCalled();
    expect(value.application.updateProfile).not.toHaveBeenCalled();
    expect(value.runtime.discoverCandidateModelsWithCredential).not.toHaveBeenCalled();
  });

  it("allows closed policy values while ignoring unknown raw configuration claims", async () => {
    const value = adapter();
    value.application.createProfile.mockResolvedValue({ profile: { ...input, id, hasCredential: false, health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now" }, configurationProjection: { kind: "same_request_echo", configuration: { textResponseFormatPolicy: "auto" } } });
    await value.adapter.create(owner, { ...input, configuration: { textResponseFormatPolicy: "auto", browserProof: true } } as never);
    expect(value.application.createProfile.mock.calls[0]?.[0].configuration).toEqual({ textResponseFormatPolicy: "auto" });
  });

  it.each(["create", "update", "candidate"] as const)("rejects malformed text execution overrides for %s before safe projection", async (operation) => {
    const value = adapter();
    const invalid = { ...input, configuration: { textExecutionOverrides: { parameters: { temperature: 99 } }, ignoredClaim: true } };
    const call = operation === "create" ? () => value.adapter.create(owner, invalid as never)
      : operation === "update" ? () => value.adapter.update(owner, id, { configuration: invalid.configuration } as never)
        : () => value.adapter.discoverModels(owner, invalid as never);
    await expect(call()).rejects.toMatchObject({ statusCode: 400 });
    expect(value.application.createProfile).not.toHaveBeenCalled();
    expect(value.application.updateProfile).not.toHaveBeenCalled();
    expect(value.runtime.discoverCandidateModelsWithCredential).not.toHaveBeenCalled();
  });

  it.each(["image", "embedding"] as const)("rejects text execution overrides for a %s profile", async (providerRole) => {
    const value = adapter();
    await expect(value.adapter.create(owner, {
      ...input,
      providerRole,
      configuration: { textExecutionOverrides: { parameters: { temperature: 0.4 } } }
    } as never)).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/text execution overrides/i) });
    expect(value.application.createProfile).not.toHaveBeenCalled();
  });

  it("returns the repository Required default on create while retaining safe same-request fields", async () => {
    const value = adapter();
    value.application.createProfile.mockResolvedValue({
      profile: {
        ...input, id,
        configuration: {
          textResponseFormatPolicy: "required",
          textExecutionOverrides: { parameters: { temperature: 0.2 } }
        },
        hasCredential: false,
        health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null },
        createdAt: "now", updatedAt: "now"
      },
      configurationProjection: {
        kind: "same_request_echo",
        configuration: { textExecutionOverrides: { parameters: { temperature: 0.2 } } }
      }
    });

    const result = await value.adapter.create(owner, {
      ...input,
      configuration: { textExecutionOverrides: { parameters: { temperature: 0.2 } } }
    } as never);

    expect(result.configuration).toEqual({
      textResponseFormatPolicy: "required",
      textExecutionOverrides: { parameters: { temperature: 0.2 } }
    });
  });

  it("accepts a native OpenRouter preset and derives its legacy default model", async () => {
    const value = adapter();
    const textSelection = { kind: "openrouter_preset" as const, slug: "nexus-nsfw" };
    value.application.createProfile.mockResolvedValue({
      profile: {
        ...input, id, defaultModel: "@preset/nexus-nsfw", textSelection,
        configuration: { textResponseFormatPolicy: "required" }, hasCredential: false,
        health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now"
      },
      configurationProjection: { kind: "same_request_echo", configuration: { textResponseFormatPolicy: "required" } }
    });

    const result = await value.adapter.create(owner, { ...input, defaultModel: "", textSelection } as never);

    expect(value.application.createProfile).toHaveBeenCalledWith(expect.objectContaining({
      defaultModel: "@preset/nexus-nsfw", textSelection
    }));
    expect(result).toMatchObject({ defaultModel: "@preset/nexus-nsfw", textSelection });
  });

  it.each(["create", "candidate"] as const)("rejects a supplied text selection for an image profile at %s", async (operation) => {
    const value = adapter();
    const image = {
      ...input, providerRole: "image", textSelection: { kind: "openrouter_preset", slug: "nexus-nsfw" }
    };
    const call = operation === "create"
      ? () => value.adapter.create(owner, image as never)
      : () => value.adapter.discoverModels(owner, image as never);
    await expect(call()).rejects.toMatchObject({ statusCode: 400, message: expect.stringMatching(/text selection/i) });
    expect(value.application.createProfile).not.toHaveBeenCalled();
    expect(value.runtime.discoverCandidateModelsWithCredential).not.toHaveBeenCalled();
  });

  it("preserves an explicit compatibility policy when a rename-only patch omits it", async () => {
    const value = adapter();
    value.application.listProfiles.mockResolvedValue([{ ...input, id, configuration: { textResponseFormatPolicy: "legacy" },
      textSelection: { kind: "model", modelId: "model" } }]);
    value.application.updateProfile.mockResolvedValue({
      profile: {
        ...input, id, name: "Renamed", configuration: { textResponseFormatPolicy: "legacy" },
        textSelection: { kind: "model", modelId: "model" }, hasCredential: false,
        health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now"
      }, configurationProjection: { kind: "sanitized_read" }
    });
    const result = await value.adapter.update(owner, id, { name: "Renamed" } as never);
    expect(value.application.updateProfile).toHaveBeenCalledWith(expect.objectContaining({ changes: { name: "Renamed" } }));
    expect(result.configuration).toEqual({ textResponseFormatPolicy: "legacy" });
  });

  it("validates a preset PATCH from one authority snapshot without an earlier profile list lookup", async () => {
    const value = adapter();
    const staleProfile = { ...input, id, baseUrl: "https://endpoint-a.example/v1", textSelection: { kind: "model" as const, modelId: "model" } };
    const authorityProfile = {
      ...input, id, baseUrl: "https://endpoint-b.example/v1", textSelection: { kind: "model" as const, modelId: "model" },
      hasCredential: true, health: { status: "unknown" as const, consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "later"
    };
    const readSavedCredential = vi.fn(() => "rotated-secret");
    value.application.listProfiles.mockResolvedValue([staleProfile]);
    value.runtime.presetSaveAuthoritySnapshot.mockResolvedValue({
      candidate: authorityProfile, hasCredential: true, readSavedCredential, revision: "authority-b"
    });
    value.runtime.resolveCandidatePresetWithCredential.mockImplementation(async (candidate, _slug, credential) => {
      if (candidate.baseUrl !== authorityProfile.baseUrl || credential !== "rotated-secret") {
        throw new Error("preset validation mixed endpoint and credential authority");
      }
      return { preset: {} };
    });
    value.application.updateProfile.mockResolvedValue({
      profile: { ...authorityProfile, defaultModel: "@preset/night-shift", textSelection: { kind: "openrouter_preset" as const, slug: "night-shift" } },
      configurationProjection: { kind: "sanitized_read" }
    });

    const result = await value.adapter.update(owner, id, {
      defaultModel: "@preset/night-shift", textSelection: { kind: "openrouter_preset", slug: "night-shift" }
    } as never);

    expect(result).toMatchObject({ baseUrl: authorityProfile.baseUrl, textSelection: { kind: "openrouter_preset", slug: "night-shift" } });
    expect(value.application.listProfiles).not.toHaveBeenCalled();
    expect(readSavedCredential).toHaveBeenCalledOnce();
  });

  it("does not expose text response-format metadata through image or embedding inventory", async () => {
    const value = adapter();
    const metadata = { supportedParameters: ["response_format"], discoveredAt: "2026-09-18T00:00:00.000Z" };
    const profile = { ...input, id, hasCredential: false, health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now" };
    value.application.listModels.mockResolvedValue({ models: [{ id: "model", name: "Model", contextWindowTokens: 8192, contextLimits: { maximumTokens: 8192, source: "model_list" }, responseFormatAdvertisement: { supportedParameters: ["response_format"], discoveredAt: "2026-09-18T00:00:00.000Z" } }] });
    value.application.listProfiles.mockResolvedValue([{ ...profile, providerRole: "image" }]);
    const image = await value.adapter.models(owner, id, "image");
    expect(image[0]).not.toHaveProperty("responseFormatAdvertisement");
    expect(image[0]).not.toHaveProperty("responseFormatRegistryDigest");

    value.application.listProfiles.mockResolvedValue([profile]);
    await expect(value.adapter.models(owner, id, "embedding")).rejects.toMatchObject({ statusCode: 400 });
    value.application.listProfiles.mockResolvedValue([{ ...profile, providerRole: "embedding" }]);
    const embedding = await value.adapter.models(owner, id, "embedding");
    expect(embedding[0]).not.toHaveProperty("responseFormatAdvertisement");
    expect(embedding[0]).not.toHaveProperty("responseFormatRegistryDigest");
    for (const row of [image[0], embedding[0]]) expect(row).not.toHaveProperty("contextLimits");
    // An Auxiliary model writes text, so its models show what a story model's do.
    value.application.listProfiles.mockResolvedValue([{ ...profile, providerRole: "auxiliary" }]);
    expect((await value.adapter.models(owner, id, "auxiliary"))[0]).toMatchObject({ responseFormatAdvertisement: metadata });
  });

  it("creates an Auxiliary profile with a preset and text execution overrides", async () => {
    const value = adapter();
    const textSelection = { kind: "openrouter_preset", slug: "small-tasks" } as const, configuration = { textExecutionOverrides: { parameters: { temperature: 0.4 } } };
    const auxiliary = { ...input, providerRole: "auxiliary", defaultModel: "@preset/small-tasks", textSelection, configuration };
    value.application.createProfile.mockImplementation(async (command: object) => ({ profile: { ...command, id, hasCredential: false,
      health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now" }, configurationProjection: { kind: "sanitized_read" } }));
    expect(await value.adapter.create(owner, auxiliary as never)).toMatchObject({ providerRole: "auxiliary", textSelection, configuration });
    expect(value.application.createProfile).toHaveBeenCalledWith(expect.objectContaining({ providerRole: "auxiliary", textSelection }));
  });

  it("keeps bounded text advisories on saved and candidate inventory without treating them as schema evidence", async () => {
    const value = adapter();
    const listing = { inputUsdPerMillion: "0", outputUsdPerMillion: "2.5", features: ["stream"] };
    const models = [{ id: "custom", name: "Custom", manifest: { ...listing, extra: "private" }, shutdownDate: "2027-01-01", textOutputUnsupported: true,
      contextWindowTokens: 8192, contextLimits: { maximumTokens: 131072, loadedTokens: 8192, source: "lmstudio_model_list", path: "private" } },
      { id: "another", name: "Another", shutdownDate: "invalid", contextLimits: { source: "model_list" } }];
    value.application.listProfiles.mockResolvedValue([{ ...input, id }]);
    value.application.listModels.mockResolvedValue({ models });
    value.runtime.discoverCandidateModelsWithCredential.mockResolvedValue({ models });
    for (const rows of [await value.adapter.models(owner, id, "text"), await value.adapter.discoverModels(owner, input as never)]) {
      expect(rows[0]).toMatchObject({ id: "custom", shutdownDate: "2027-01-01", textOutputUnsupported: true });
      expect(rows[0]?.manifest).toEqual(listing);
      expect(rows[0]).toMatchObject({ contextLength: 8192 });
      expect(rows[0]?.contextLimits).toEqual({ maximumTokens: 131072, loadedTokens: 8192, source: "lmstudio_model_list" });
      expect(rows[1]).not.toHaveProperty("contextLimits");
      expect(rows[0]).not.toHaveProperty("responseFormatCapability", expect.anything());
      expect(rows[1]).not.toHaveProperty("shutdownDate");
    }
  });

  it("lets explicit non-text output evidence override a verified response on refresh", async () => {
    const value = adapter({ registryDigest: "a".repeat(64), eligibility: () => ({
      status: "verified", reason: "verified", verification: { verifiedAt: "2026-09-18T00:00:00Z", expiresAt: "2026-09-19T00:00:00Z" }
    }) });
    value.application.listProfiles.mockResolvedValue([{ ...input, id }]);
    value.application.listModels.mockResolvedValue({ models: [{ id: "model", name: "Model", textOutputUnsupported: true }] });
    const [row] = await value.adapter.models(owner, id, "text");
    expect(row!.responseFormatCapability!.operations).toContainEqual(expect.objectContaining({
      operation: "story", status: "unsupported", reason: "non_text_output", verifiedAt: null, expiresAt: null
    }));
  });

  it("projects text-model capability only from server inventory and verification state", async () => {
    const capabilities = { registryDigest: "a".repeat(64), now: () => "2026-09-18T12:00:00.000Z", eligibility: vi.fn(() => ({ status: "verified", reason: "verified", verification: { verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-09-19T00:00:00.000Z" } })) };
    const value = adapter(capabilities);
    const profile = { ...input, id, configuration: { textResponseFormatPolicy: "auto" }, hasCredential: false, health: { status: "unknown", consecutiveFailures: 0, lastCheckedAt: null }, createdAt: "now", updatedAt: "now" };
    value.application.listProfiles.mockResolvedValue([profile]);
    value.application.listModels.mockResolvedValue({ models: [{ id: "model", name: "Model", responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-18T00:00:00.000Z" } }] });
    const [model] = await value.adapter.models(owner, id, "text");
    expect(model).toBeDefined();
    expect(model!.responseFormatCapability).toMatchObject({ model: "model", expectedRegistryDigest: "a".repeat(64), advertisedAt: "2026-09-18T00:00:00.000Z" });
    const capability = model!.responseFormatCapability!;
    expect(capability.operations).toEqual(expect.arrayContaining([expect.objectContaining({ operation: "story", streaming: true, status: "verified" })]));
    expect(capabilities.eligibility).toHaveBeenCalledWith(expect.objectContaining({ now: "2026-09-18T12:00:00.000Z", endpointIdentity: providerEndpointIdentity(input.baseUrl) }));
    expect(JSON.stringify(model!.responseFormatCapability)).not.toContain("browserProof");
    value.application.listModels.mockResolvedValue({ models: [{ id: "model", name: "Model",
      responseFormatAdvertisement: { supportedParameters: null, discoveredAt: "2026-09-18T00:00:00.000Z" } }] });
    const [plain] = await value.adapter.models(owner, id, "text");
    expect(plain!.responseFormatCapability?.advertisedAt).toBeNull();
  });
});
