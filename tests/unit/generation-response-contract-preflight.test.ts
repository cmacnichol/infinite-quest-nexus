import { describe, expect, it, vi } from "vitest";
import { effectiveProviderConfigurationFingerprint } from "../../packages/contracts/src/story-memory-policy.js";
import { createQueuedResponsePolicyResolver } from "../../services/runtime/src/generation-api-composition.js";
import { createGenerationExecutionCollaborators } from "../../services/runtime/src/generation-worker-composition.js";
import { responseContractInvocationClosure, responseContractInvocationClosureV2 } from "../../services/runtime/src/generation-response-contract.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { createApiProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import type { WorkerGenerationProviderCollaborators } from "../../services/runtime/src/provider-application-composition.js";
import { readFrozenResponseContracts, readQueuedResponsePolicy, readQueuedResponsePolicyV2 } from "../../packages/contracts/src/generation-response-contract.js";
import { getProviderOutputSchemaV2, lmStudioOutputSchemaVersions } from "../../packages/contracts/src/provider-output-schema.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { resolveChatCompletions } from "../../packages/contracts/src/chat-completions.js";

const profile = {
  id: "11111111-1111-4111-8111-111111111111", providerType: "openrouter", model: "model-a",
  endpointIdentity: "endpoint-a", contextWindowTokens: 16_384, maxOutputTokens: 1_024,
  temperature: 0.5, requestTimeoutMs: 30_000, configuration: { textResponseFormatPolicy: "auto" }
};
const registryDigest = "b".repeat(64);

function queuedPolicy(contextWindowTokens = profile.contextWindowTokens) {
  return {
    version: 1 as const, policy: "auto" as const, providerProfileId: profile.id, model: profile.model,
    endpointIdentity: profile.endpointIdentity,
    providerConfigurationHash: effectiveProviderConfigurationFingerprint({
      providerId: profile.id, providerType: profile.providerType, model: profile.model,
      endpointIdentity: profile.endpointIdentity, contextWindowTokens: profile.contextWindowTokens,
      maxOutputTokens: profile.maxOutputTokens, temperature: profile.temperature,
      requestTimeoutMs: profile.requestTimeoutMs, configuration: profile.configuration,
      effectiveContextWindowTokens: contextWindowTokens, inputSafetyPolicy: "estimated_20_percent_plus_1024"
    }),
    verificationRegistryHash: registryDigest, operationClosureVersion: 1 as const,
    invocationKeys: [...responseContractInvocationClosure({ streamingPrimary: false, storyOnly: false, continuityReview: "off" })]
  };
}

function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((next) => { resolve = next; }), resolve };
}

function collaborators(input: Readonly<{ inventory?: () => Promise<unknown>; registryDigest?: string }> = {}) {
  const listModels = vi.fn(async () => input.inventory ? input.inventory() : { models: [] });
  const providers = {
    execution: { text: vi.fn(async () => profile) },
    responseFormatInventory: { listModels },
    responseFormatCapabilities: {
      registryDigest: input.registryDigest ?? registryDigest,
      eligibility: vi.fn(() => ({ status: "unknown", reason: "discovery_unavailable", verification: null }))
    },
    promptTools: { content: vi.fn() }, costs: { recordGenerationCost: vi.fn() },
    costContext: vi.fn(), attributeCosts: { attributeGenerationCostsToTurn: vi.fn() }
  } as unknown as WorkerGenerationProviderCollaborators;
  return { result: createGenerationExecutionCollaborators({} as never, {} as never, { generation: {} } as never, providers), providers, listModels };
}

describe("generation response-contract production preflight collaborators", () => {
  it("queues a required v2 direct-model policy without a preset route basis", async () => {
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => ({
        ...profile,
        textSelection: { kind: "model" as const, modelId: profile.model },
        executionRevision: "execution",
        authorityRevision: "authority",
        configuration: {}
      })),
      responseFormatCapabilities: {
        registryDigest,
        now: () => "2026-09-19T00:00:00.000Z",
        eligibilityV2: vi.fn((input) => ({
          status: "verified",
          verification: {
            version: 2, providerType: "openrouter", endpointIdentity: profile.endpointIdentity,
            model: profile.model, routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2",
            operation: input.operation, schemaHash: getProviderOutputSchemaV2(input.operation).schemaHash, streaming: input.streaming,
            verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-09-20T00:00:00.000Z",
            providerRoutingSlugs: [], nativeOpenTrackerObjects: true
          }
        }))
      }
    } as never;

    const queued = await createQueuedResponsePolicyResolver(apiProviders, true)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: profile.model },
        executionRevision: "execution", authorityRevision: "authority", endpointIdentity: profile.endpointIdentity,
        advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-19T00:00:00.000Z" }
      }
    } as never);

    expect(readQueuedResponsePolicyV2(queued)).toMatchObject({
      version: 2,
      policy: "required",
      providerProfileId: profile.id,
      admission: { basis: "model_verified" },
      authority: { kind: "model_verified", model: profile.model },
      invocationKeys: expect.arrayContaining([
        "story:nonstream", "rpg_assessment:nonstream", "event_trigger_before:nonstream",
        "event_trigger_after:nonstream", "scene_coverage:nonstream", "event_coverage:nonstream"
      ])
    });
  });

  it("falls back to a story-native-v2 admission when only the legacy schema verifies", async () => {
    const legacyStorySchema = getProviderOutputSchemaV2("story", "story-native-v2");
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => ({
        ...profile,
        textSelection: { kind: "model" as const, modelId: profile.model },
        executionRevision: "execution",
        authorityRevision: "authority",
        configuration: {}
      })),
      responseFormatCapabilities: {
        registryDigest,
        now: () => "2026-09-19T00:00:00.000Z",
        // The preferred story-native-v3 schema hash is deliberately never satisfied here;
        // every other candidate (including story-native-v2) verifies.
        eligibilityV2: vi.fn((input) => (input.operation === "story" && input.schemaHash !== legacyStorySchema.schemaHash)
          ? { status: "unsupported", reason: "schema_incompatible", verification: null }
          : {
            status: "verified",
            verification: {
              version: 2, providerType: "openrouter", endpointIdentity: profile.endpointIdentity,
              model: profile.model, routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2",
              operation: input.operation, schemaHash: input.schemaHash, streaming: input.streaming,
              verifiedAt: "2026-09-18T00:00:00.000Z", expiresAt: "2026-09-20T00:00:00.000Z",
              providerRoutingSlugs: [], nativeOpenTrackerObjects: true
            }
          })
      }
    } as never;

    const queued = await createQueuedResponsePolicyResolver(apiProviders, true)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: profile.model },
        executionRevision: "execution", authorityRevision: "authority", endpointIdentity: profile.endpointIdentity,
        advertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-19T00:00:00.000Z" }
      }
    } as never);

    const policy = readQueuedResponsePolicyV2(queued);
    expect(policy).toMatchObject({ version: 2, policy: "required", admission: { basis: "model_verified" } });
    expect(policy.admission.basis === "model_verified" && policy.admission.verification.schemaHash).toBe(legacyStorySchema.schemaHash);
    expect(policy.admission.basis === "model_verified" && policy.admission.verification.operation).toBe("story");
  });

  it.each([
    { parameters: ["response_format", "structured_outputs"], authority: "authority", reason: "required_response_schema_unverified" },
    { parameters: ["response_format"], authority: "authority", reason: "required_response_schema_unsupported" },
    { parameters: null, authority: "authority", reason: "required_response_schema_inventory_unavailable" },
    { parameters: ["response_format", "structured_outputs"], authority: "rotated", reason: "provider_profile_changed_refresh_required" }
  ])("diagnoses direct OpenRouter admission with implicit Required as $reason", async ({ parameters, authority, reason }) => {
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => ({
        ...profile,
        textSelection: { kind: "model" as const, modelId: profile.model },
        executionRevision: "execution",
        authorityRevision: "authority",
        configuration: {}
      })),
      responseFormatCapabilities: createProviderResponseFormatCapabilities()
    } as never;

    await expect(createQueuedResponsePolicyResolver(apiProviders, true)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: profile.model },
        executionRevision: "execution", authorityRevision: authority, endpointIdentity: profile.endpointIdentity,
        advertisement: parameters && { supportedParameters: parameters, discoveredAt: "2026-09-19T00:00:00.000Z" }
      }
    } as never)).rejects.toMatchObject({ kind: "conflict", details: authority === "authority" ? { reason, operation: "story" } : { reason } });
  });

  it("checks only current owner-scoped authority for a resumed frozen route", async () => {
    const { result, providers } = collaborators();
    const basis = {
      authorityRevision: "frozen-authority", credentialReference: profile.id, endpointReference: profile.endpointIdentity,
      candidates: [{ modelId: "frozen-model" }]
    };
    (providers.execution.text as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...profile, providerRole: "text", model: "ordinary-profile-edit", temperature: 1.2, requestTimeoutMs: 5_000,
      configuration: { textResponseFormatPolicy: "legacy" }, authorityRevision: "frozen-authority"
    });

    await expect(result.verifyTextExecutionRouteAuthority!("owner", basis as never)).resolves.toBe(true);
    expect(providers.execution.text).toHaveBeenCalledWith({ ownerUserId: "owner" }, profile.id, "text", "frozen-model");

    (providers.execution.text as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...profile, providerRole: "text", authorityRevision: "rotated-authority"
    });
    await expect(result.verifyTextExecutionRouteAuthority!("owner", basis as never)).resolves.toBe(false);
  });

  it.each([
    ["append action non-streaming without review", "append", "legacy", false, "off", ["story:nonstream"]],
    ["replacement action streaming with observe review", "replacement", "legacy", true, "observe", ["story:nonstream", "story:stream", "continuity_review:nonstream"]],
    ["append story-only non-streaming without review", "append", "story_only", false, "off", ["story:nonstream", "choices:nonstream"]],
    ["replacement story-only streaming with enforce review", "replacement", "story_only", true, "enforce", ["story:nonstream", "story:stream", "choices:nonstream", "continuity_review:nonstream"]],
    ["append story-only non-streaming with observe review", "append", "story_only", false, "observe", ["story:nonstream", "choices:nonstream", "continuity_review:nonstream"]],
    ["replacement action non-streaming with enforce review", "replacement", "legacy", false, "enforce", ["story:nonstream", "continuity_review:nonstream"]]
  ] as const)("round-trips exact queue and frozen closures for %s", async (_name, operationKind, playMode, streaming, continuityReview, expectedKeys) => {
    const queueProfile = { ...profile, configuration: { textResponseFormatPolicy: "auto", ...(streaming ? { streaming: true } : {}) } };
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => queueProfile), responseFormatCapabilities: { registryDigest }
    } as never;
    const queued = await createQueuedResponsePolicyResolver(apiProviders)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind, generationPolicy: { playMode }, storyMemoryPolicy: continuityReview === "off" ? null : { policy: { continuityReview } }
    } as never);
    const policy = readQueuedResponsePolicy(JSON.parse(JSON.stringify(queued)));
    expect(policy?.invocationKeys).toEqual(expectedKeys);
    const workerProviders = {
      execution: { text: vi.fn(async () => queueProfile) }, responseFormatInventory: { listModels: vi.fn(async () => ({ models: [] })) },
      responseFormatCapabilities: { registryDigest, eligibility: vi.fn(() => ({ status: "unknown", reason: "discovery_unavailable", verification: null })) },
      promptTools: { content: vi.fn() }, costs: { recordGenerationCost: vi.fn() }, costContext: vi.fn(), attributeCosts: { attributeGenerationCostsToTurn: vi.fn() }
    } as unknown as WorkerGenerationProviderCollaborators;
    const worker = createGenerationExecutionCollaborators({} as never, {} as never, { generation: {} } as never, workerProviders);
    const frozen = await worker.resolveResponseContracts!("owner", queueProfile as never, policy!, {
      id: policy!.providerProfileId, providerType: queueProfile.providerType, model: policy!.model,
      endpointIdentity: queueProfile.endpointIdentity, configurationHash: policy!.providerConfigurationHash
    });
    const parsed = readFrozenResponseContracts(JSON.parse(JSON.stringify(frozen)));
    expect(Object.keys(parsed!.contracts)).toEqual(expectedKeys);
    expect(parsed!.queuedPolicy.invocationKeys).toEqual(expectedKeys);
  });

  it.each([[undefined, "json_schema"], ["lmstudio", "json_schema"], ["omlx", "json_object"]] as const)("sends a verified version 1 Story schema unless the named server cannot use it (%s)", async (compatibleServer, mode) => {
    const named = { ...profile, providerType: "openai_compatible", configuration: { textResponseFormatPolicy: "auto", ...(compatibleServer ? { compatibleServer } : {}) } };
    const eligibility = vi.fn((input: { operation: "story"; streaming: boolean; schemaHash: string; routeConfigHash: string }) => ({ status: "verified", reason: "verified", verification: {
      version: 1, providerType: "openai_compatible", endpointIdentity: named.endpointIdentity, model: named.model, routeConfigHash: input.routeConfigHash,
      adapterProtocol: "text-schema-adapter-v1", operation: input.operation, schemaHash: input.schemaHash, streaming: input.streaming,
      verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true
    } }));
    const responseFormatCapabilities = { registryDigest, eligibility };
    const queued = readQueuedResponsePolicy(await createQueuedResponsePolicyResolver({ loadQueuedTextProfile: vi.fn(async () => named), responseFormatCapabilities } as never)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null
    } as never))!;
    const worker = createGenerationExecutionCollaborators({} as never, {} as never, { generation: {} } as never, {
      execution: { text: vi.fn(async () => named) }, responseFormatInventory: { listModels: vi.fn(async () => ({ models: [] })) }, responseFormatCapabilities,
      promptTools: { content: vi.fn() }, costs: { recordGenerationCost: vi.fn() }, costContext: vi.fn(), attributeCosts: { attributeGenerationCostsToTurn: vi.fn() }
    } as unknown as WorkerGenerationProviderCollaborators);
    const frozen = await worker.resolveResponseContracts!("owner", named as never, queued, {
      id: queued.providerProfileId, providerType: named.providerType, model: queued.model, endpointIdentity: named.endpointIdentity, configurationHash: queued.providerConfigurationHash
    });
    expect(frozen.contracts["story:nonstream"]).toMatchObject({ version: 1, mode });
    expect(eligibility).toHaveBeenCalledTimes(mode === "json_schema" ? 1 : 0);
  });

  /** Every version 1 schema has a record, as `eligibility` reports it. */
  const verified = {
    registryDigest, now: () => "2026-12-20T00:00:00.000Z",
    eligibility: vi.fn((input: { streaming: boolean }) => ({ status: "verified", reason: "verified", verification: { streaming: input.streaming } }))
  };

  it("asks for version 2 when a schema is required on a server that gets no version 1 schema", async () => {
    const queue = (compatibleServer?: string) => createQueuedResponsePolicyResolver({
      loadQueuedTextProfile: vi.fn(async () => ({ ...profile, providerType: "openai_compatible",
        configuration: { textResponseFormatPolicy: "required", ...(compatibleServer ? { compatibleServer } : {}) } })),
      responseFormatCapabilities: verified
    } as never)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null
    } as never);
    await expect(queue()).resolves.toMatchObject({ version: 1, policy: "required" });
    await expect(queue("omlx")).rejects.toMatchObject({ details: { reason: "response_schema_v2_required" } });
  });

  it("keeps legacy policy physically absent across the queue callback", async () => {
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => ({ ...profile, configuration: { textResponseFormatPolicy: "legacy" } })),
      responseFormatCapabilities: { registryDigest }
    } as never;
    await expect(createQueuedResponsePolicyResolver(apiProviders)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null
    } as never)).resolves.toBeUndefined();
  });

  it("rejects newly queued presets while native admission is disabled, then captures its trusted v2 closure when enabled", async () => {
    const presetProfile = {
      ...profile,
      model: "@preset/keep",
      textSelection: { kind: "openrouter_preset" as const, slug: "keep" },
      executionRevision: "preset-execution",
      authorityRevision: "preset-authority",
      configuration: { textResponseFormatPolicy: "legacy" as const }
    };
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => presetProfile),
      responseFormatCapabilities: { registryDigest, now: () => "2026-09-19T00:00:00.000Z" }
    } as never;
    const scope = {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: "@preset/keep",
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: presetProfile.textSelection,
        executionRevision: "preset-execution", authorityRevision: "preset-authority", endpointIdentity: profile.endpointIdentity,
        advertisement: null,
        routeBasis: {
          routeBasisHash: "a".repeat(64), selection: presetProfile.textSelection,
          authorityRevision: "preset-authority", profileRevision: "preset-execution",
          endpointReference: profile.endpointIdentity, credentialReference: profile.id
        }
      }
    } as never;

    await expect(createQueuedResponsePolicyResolver(apiProviders)({} as never, scope)).rejects.toMatchObject({
      kind: "conflict", details: { reason: "native_text_execution_unavailable" }
    });
    await expect(createQueuedResponsePolicyResolver(apiProviders, true)({} as never, scope)).resolves.toMatchObject({
      version: 2,
      policy: "required",
      admission: { basis: "preset_trusted" },
      authority: { kind: "preset_trusted", selection: presetProfile.textSelection }
    });
    const policy = await createQueuedResponsePolicyResolver(apiProviders, true)({} as never, scope);
    const worker = collaborators().result;
    for (const [routeProtocolVersion, schemaVersion] of [
      ["story-openrouter-preset-v1", "story-native-v2"],
      ["story-openrouter-preset-v2", "story-native-v3"]
    ] as const) {
      const frozen = await worker.resolveResponseContracts!("owner", presetProfile as never, policy!, {
        id: profile.id, providerType: profile.providerType, model: "@preset/keep",
        endpointIdentity: profile.endpointIdentity, configurationHash: "a".repeat(64)
      }, routeProtocolVersion);
      expect(frozen.contracts["story:nonstream"]).toMatchObject({ schemaVersion });
    }
  });

  it("captures a required policy when every schema of the turn has a record", async () => {
    const apiProviders = {
      loadQueuedTextProfile: vi.fn(async () => ({ ...profile, configuration: { textResponseFormatPolicy: "required" } })),
      responseFormatCapabilities: verified
    } as never;
    const queued = await createQueuedResponsePolicyResolver(apiProviders)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null
    } as never);
    expect(readQueuedResponsePolicy(queued)?.policy).toBe("required");
    expect(verified.eligibility.mock.lastCall?.[0]).toMatchObject({ operation: "story", streaming: false, model: profile.model });
  });

  it.each(["openai", "anthropic"] as const)("requires explicit Legacy JSON for %s without V2 admission", async (providerType) => {
    const resolve = (policy?: string) => createQueuedResponsePolicyResolver({
      loadQueuedTextProfile: async () => ({ ...profile, providerType, configuration: { textResponseFormatPolicy: policy } }),
      responseFormatCapabilities: { registryDigest }
    } as never)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "replace_latest", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null
    } as never);
    for (const policy of ["required", "auto", undefined]) {
      await expect(resolve(policy)).rejects.toMatchObject({ kind: "conflict", details: { reason: "response_schema_v2_required" } });
    }
    await expect(resolve("legacy")).resolves.toBeUndefined();
  });

  it.each(["lmstudio", "openai_compatible", "openai", "anthropic"] as const)("reports missing %s schema evidence separately from a profile edit", async (providerType) => {
    const localProfile = { ...profile, providerType, authorityRevision: "local-authority", configuration: { textResponseFormatPolicy: "required" } };
    const eligibilityV2 = vi.fn(() => ({ status: "unknown", reason: "missing_verification", verification: null }));
    const apiProviders = { loadQueuedTextProfile: vi.fn(async () => localProfile), responseFormatCapabilities: {
      registryDigest, now: () => "2026-12-02T00:00:00.000Z", eligibilityV2
    } } as never;
    const scope = { ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null, preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: profile.model },
        authorityRevision: localProfile.authorityRevision, endpointIdentity: profile.endpointIdentity, advertisement: null
      } } as never;
    await expect(createQueuedResponsePolicyResolver(apiProviders, true)({} as never, scope)).rejects.toMatchObject({
      kind: "conflict", details: { reason: "required_response_schema_unverified" }
    });
    expect(eligibilityV2).toHaveBeenCalledWith(expect.objectContaining({ providerType }));
  });

  it("names the strict operation a fine-tuned OpenAI model cannot perform before enqueue", async () => {
    const model = "ft:gpt-4.1-mini:example:test";
    const resolve = createQueuedResponsePolicyResolver({
      loadQueuedTextProfile: async () => ({ ...profile, providerType: "openai", model, authorityRevision: "authority",
        configuration: { textResponseFormatPolicy: "required" } }),
      responseFormatCapabilities: createProviderResponseFormatCapabilities()
    } as never, true);
    await expect(resolve({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: model,
      operationKind: "append", generationPolicy: { playMode: "story_only" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: model }, authorityRevision: "authority",
        endpointIdentity: profile.endpointIdentity, advertisement: null
      }
    } as never)).rejects.toMatchObject({
      kind: "conflict", details: { reason: "required_response_schema_incompatible", operation: "story" }
    });
  });

  it.each(["openrouter", "openai_compatible"] as const)("requires only reachable Storyteller operations for %s, including whole repairs and enabled continuity review", async providerType => {
    const configuration = { textResponseFormatPolicy: "required" as const, streaming: true };
    const expected = ["story:nonstream", "story:stream", "choices:nonstream", "continuity_review:nonstream"] as const;
    const records = expected.map(key => {
      const [operation, mode] = key.split(":") as ["story" | "choices" | "continuity_review", string];
      const schema = lmStudioOutputSchemaVersions(operation)[0]!;
      return { version: 2 as const, providerType, endpointIdentity: profile.endpointIdentity, model: profile.model,
        routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v2" as const, operation,
        schemaHash: schema.schemaHash, streaming: mode === "stream", verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
        providerRoutingSlugs: providerType === "openrouter" ? ["verified-route"] : [], visibleAnswer: true as const, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects };
    });
    const resolve = (playMode: "legacy" | "story_only", evidence = records, separateReviewer = false) => createQueuedResponsePolicyResolver({
      loadQueuedTextProfile: async () => ({ ...profile, providerType, configuration, authorityRevision: "authority" }),
      responseFormatCapabilities: createProviderResponseFormatCapabilities({ records: evidence, now: () => Date.parse("2026-12-15T00:00:00.000Z") })
    } as never, true)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode }, storyMemoryPolicy: { policy: { continuityReview: "enforce" } },
      preparedTextExecution: {
        providerProfileId: profile.id, selection: { kind: "model", modelId: profile.model }, authorityRevision: "authority",
        endpointIdentity: profile.endpointIdentity, advertisement: providerType === "openrouter"
          ? { supportedParameters: ["response_format", "structured_outputs"] } : null,
        ...(separateReviewer ? { continuityReviewExecution: { enabled: true, primary: { responseContracts: {
          contracts: { "continuity_review:nonstream": { operation: "continuity_review" } }
        } } } } : {})
      }
    } as never);
    expect(readQueuedResponsePolicyV2(await resolve("story_only")).invocationKeys).toEqual(expected);
    const missing = { kind: "conflict", details: { reason: "required_response_schema_unverified" } };
    await expect(resolve("legacy")).rejects.toMatchObject(missing);
    const writerOnly = records.filter(record => record.operation !== "continuity_review");
    expect(readQueuedResponsePolicyV2(await resolve("story_only", writerOnly, true)).invocationKeys).toEqual(expected.slice(0, 3));
    for (const absent of records) {
      await expect(resolve("story_only", records.filter(record => record !== absent))).rejects.toMatchObject({
        ...missing, details: { ...missing.details, operation: absent.operation }
      });
    }
    await expect(resolve("story_only", records.map(record => ({ ...record, expiresAt: "2026-12-14T12:00:00.000Z" }))))
      .rejects.toMatchObject({ details: { reason: "required_response_schema_unverified", operation: "story" } });
  });

  it("admits an OpenAI-compatible model on its records when the model list states no parameters, and sends the recorded schema form", async () => {
    const configuration = { textResponseFormatPolicy: "required" as const };
    const compatibleProfile = { ...profile, providerType: "openai_compatible", textSelection: { kind: "model" as const, modelId: profile.model },
      executionRevision: "execution", authorityRevision: "authority", configuration };
    const keys = responseContractInvocationClosureV2({ streamingPrimary: false, storyOnly: false, continuityReview: "off" });
    // The smoke script records the LM Studio form of a schema when a server refuses the registered one.
    const records = keys.map((key) => {
      const [operation] = key.split(":") as [Parameters<typeof lmStudioOutputSchemaVersions>[0]];
      const schema = lmStudioOutputSchemaVersions(operation)[0]!;
      return { version: 2 as const, providerType: "openai_compatible" as const, endpointIdentity: profile.endpointIdentity, model: profile.model,
        routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v2" as const, operation,
        schemaHash: schema.schemaHash, streaming: false, verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z",
        providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects };
    });
    const capabilities = createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-12-15T00:00:00.000Z") });
    const resolve = (supportedParameters: readonly string[] | null) => createQueuedResponsePolicyResolver({
      loadQueuedTextProfile: vi.fn(async () => compatibleProfile), responseFormatCapabilities: capabilities
    } as never, true)({} as never, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      operationKind: "append", generationPolicy: { playMode: "legacy" }, storyMemoryPolicy: null,
      preparedTextExecution: {
        providerProfileId: profile.id, selection: compatibleProfile.textSelection, executionRevision: "execution", authorityRevision: "authority",
        endpointIdentity: profile.endpointIdentity, advertisement: { supportedParameters, discoveredAt: "2026-12-15T00:00:00.000Z" }
      }
    } as never);
    const policy = await resolve(null);
    expect(readQueuedResponsePolicyV2(policy)).toMatchObject({ admission: { basis: "model_verified" }, authority: { kind: "model_verified", providerType: "openai_compatible" } });
    // A list that states parameters and leaves out the format still blocks.
    await expect(resolve(["temperature"])).rejects.toMatchObject({ kind: "conflict", details: { reason: "required_response_schema_unverified" } });

    // The worker reads the model list again; a model listed without parameters is sent the recorded form.
    const refresh = (supportedParameters: unknown) => {
      const worker = createGenerationExecutionCollaborators({} as never, {} as never, { generation: {} } as never, {
        ...collaborators().providers, responseFormatCapabilities: capabilities,
        responseFormatInventory: { listModels: async () => ({ models: [{ id: profile.model, responseFormatAdvertisement: {
          supportedParameters, discoveredAt: "2026-12-15T00:00:00.000Z"
        } }] }) }
      } as never);
      return worker.resolveResponseContracts!("owner", compatibleProfile as never, policy!, {
        id: profile.id, providerType: "openai_compatible", model: profile.model, endpointIdentity: profile.endpointIdentity, configurationHash: "a".repeat(64)
      });
    };
    const names = (count: number) => Array.from({ length: count }, (_, index) => `name${index}`);
    for (const parameters of [null, [123], names(129), [...names(127), "response_format"]]) {
      const frozen = await refresh(parameters);
      expect(frozen.contracts["story:nonstream"]).toMatchObject({ schemaVersion: lmStudioOutputSchemaVersions("story")[0]!.version });
    }
    for (const count of [0, 64, 65, 128]) {
      await expect(resolve(names(count))).rejects.toMatchObject({ details: { reason: "required_response_schema_unverified" } });
      await expect(refresh(names(count))).rejects.toMatchObject({ code: "response_contract_unavailable" });
    }
  });

  it("uses the supplied composition client for queue-time profile loading without borrowing from the pool", async () => {
    const row = {
      id: profile.id, name: "Text", provider_type: "openrouter", provider_role: "text", base_url: "https://provider.example/v1",
      default_model: profile.model, context_window_tokens: profile.contextWindowTokens, max_output_tokens: profile.maxOutputTokens,
      temperature: profile.temperature, request_timeout_ms: profile.requestTimeoutMs, configuration: profile.configuration,
      encrypted_api_key: null, credential_nonce: null, credential_auth_tag: null, credential_key_version: null,
      enabled: true, is_default: true, health_status: "unknown", consecutive_failures: 0, last_health_check_at: null,
      created_at: new Date("2026-01-01T00:00:00Z"), updated_at: new Date("2026-01-01T00:00:00Z")
    };
    const client = { query: vi.fn(async (sql: string) => {
      if (sql.includes("FROM provider_profiles")) return { rows: [row], rowCount: 1 };
      throw new Error(`unexpected query: ${sql}`);
    }) };
    const pool = { connect: vi.fn(async () => { throw new Error("unexpected pool borrow"); }), query: vi.fn() };
    const composition = createApiProviderApplicationComposition(pool as never, {
      credentialSecret: "test-secret", transport: { fetch: vi.fn(), validateSdkEndpoint: vi.fn(), close: vi.fn() }
    });
    await expect(composition.generation.loadQueuedTextProfile(client as never, "owner", profile.id, profile.model))
      .resolves.toMatchObject({ id: profile.id, model: profile.model, contextWindowTokens: profile.contextWindowTokens });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(client.query).toHaveBeenCalled();
  });

  it("reads the queue-time profile through the provided transaction client without using the pool-bound execution", async () => {
    const transactionClient = {} as never;
    const localProfile = vi.fn(async () => profile);
    const executionText = vi.fn();
    const providers = {
      execution: { text: executionText }, loadQueuedTextProfile: localProfile,
      responseFormatCapabilities: { registryDigest }
    } as never;
    const resolve = createQueuedResponsePolicyResolver(providers);
    const result = await resolve(transactionClient, {
      ownerUserId: "owner", campaignId: "campaign", providerProfileId: profile.id, requestedModel: profile.model,
      modelContextWindowTokens: 4_096, operationKind: "append", generationPolicy: { playMode: "rpg" }, storyMemoryPolicy: null
    } as never);
    expect(localProfile).toHaveBeenCalledWith(transactionClient, "owner", profile.id, profile.model);
    expect(executionText).not.toHaveBeenCalled();
    expect(result?.version).toBe(1);
    expect(result?.version === 1 && result.providerConfigurationHash).toBe(queuedPolicy(4_096).providerConfigurationHash);
  });

  it("does not discover inventory before rejecting a queued registry mismatch", async () => {
    const { result, listModels } = collaborators({ registryDigest: "c".repeat(64) });
    await expect(result.resolveResponseContracts!("owner", profile as never, queuedPolicy(), {
      id: profile.id, providerType: profile.providerType, model: profile.model, endpointIdentity: profile.endpointIdentity,
      configurationHash: queuedPolicy().providerConfigurationHash
    })).rejects.toMatchObject({ code: "response_contract_identity_mismatch" });
    expect(listModels).not.toHaveBeenCalled();
  });

  it.each(["manifest", "openai", "anthropic"])("rejects a historical V1 job on %s before inventory discovery", async (providerType) => {
    const { result, listModels } = collaborators();
    await expect(result.resolveResponseContracts!("owner", { ...profile, providerType } as never, { ...queuedPolicy(), policy: "required" }, {
      id: profile.id, providerType, model: profile.model, endpointIdentity: profile.endpointIdentity,
      configurationHash: queuedPolicy().providerConfigurationHash
    })).rejects.toMatchObject({ code: "response_contract_unsupported_adapter" });
    expect(listModels).not.toHaveBeenCalled();
  });

  it("turns malformed required inventory into a finite unavailable preflight error", async () => {
    const { result, listModels } = collaborators({ inventory: async () => ({ models: { hostile: true } }) });
    await expect(result.resolveResponseContracts!("owner", profile as never, { ...queuedPolicy(), policy: "required" }, {
      id: profile.id, providerType: profile.providerType, model: profile.model, endpointIdentity: profile.endpointIdentity,
      configurationHash: queuedPolicy().providerConfigurationHash
    })).rejects.toMatchObject({ code: "response_contract_unavailable" });
    expect(listModels).toHaveBeenCalledOnce();
  });

  it("falls back to json-object for auto when inventory discovery fails and records non-registry evidence", async () => {
    const { result, listModels } = collaborators({ inventory: async () => { throw new Error("offline"); } });
    const selection = await result.resolveResponseContracts!("owner", profile as never, queuedPolicy(), {
      id: profile.id, providerType: profile.providerType, model: profile.model, endpointIdentity: profile.endpointIdentity,
      configurationHash: queuedPolicy().providerConfigurationHash
    });
    expect(listModels).toHaveBeenCalledOnce();
    expect(selection.contracts["story:nonstream"]).toMatchObject({ mode: "json_object" });
    expect(selection.capabilityEvidenceHash).not.toBe(registryDigest);
  });

  it("rejects a Chat override changed during discovery even when the preset name matches", async () => {
    const { result, providers, listModels } = collaborators();
    const configuration = { ...profile.configuration, chatCompletions: { preset: "modern" } };
    const captured = { ...profile, providerType: "openai_compatible",
      configuration: { ...configuration, chatCompletions: resolveChatCompletions(configuration) } };
    (providers.execution.text as ReturnType<typeof vi.fn>).mockResolvedValue({
      ...captured, configuration: { ...configuration, chatCompletions: { preset: "modern", sampling: true } }
    });
    const policy = queuedPolicy();
    await expect(result.resolveResponseContracts!("owner", captured as never, policy, {
      id: captured.id, providerType: captured.providerType, model: captured.model, endpointIdentity: captured.endpointIdentity,
      configurationHash: policy.providerConfigurationHash
    })).rejects.toMatchObject({ code: "response_contract_identity_mismatch" });
    expect(listModels).toHaveBeenCalledOnce();
  });

  it("rejects a captured provider execution when the profile changes during discovery", async () => {
    const started = deferred();
    const release = deferred();
    let changed = false;
    const providers = {
      execution: { text: vi.fn(async () => changed ? { ...profile, configuration: { textResponseFormatPolicy: "required" } } : profile) },
      responseFormatInventory: { listModels: vi.fn(async () => { started.resolve(); await release.promise; return { models: [] }; }) },
      responseFormatCapabilities: { registryDigest, eligibility: vi.fn(() => ({ status: "unknown", reason: "discovery_unavailable", verification: null })) },
      promptTools: { content: vi.fn() }, costs: { recordGenerationCost: vi.fn() }, costContext: vi.fn(), attributeCosts: { attributeGenerationCostsToTurn: vi.fn() }
    } as unknown as WorkerGenerationProviderCollaborators;
    const result = createGenerationExecutionCollaborators({} as never, {} as never, { generation: {} } as never, providers);
    const resolving = result.resolveResponseContracts!("owner", profile as never, queuedPolicy(), {
      id: profile.id, providerType: profile.providerType, model: profile.model, endpointIdentity: profile.endpointIdentity,
      configurationHash: queuedPolicy().providerConfigurationHash
    });
    await started.promise;
    changed = true;
    release.resolve();
    await expect(resolving).rejects.toMatchObject({ code: "response_contract_identity_mismatch" });
  });
});
