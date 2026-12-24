import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "../../packages/logger/src/index.js";
import { completeProfile } from "../helpers/complete-profile.js";
import { createHash } from "node:crypto";
import { buildSourceExtractionPrompt, buildSourceWorldPrompt, CHARACTER_AUTHORING_PROMPT_PROTOCOL_VERSION, SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, SOURCE_WORLD_PROMPT_PROTOCOL_VERSION, WORLD_AUTHORING_PROMPT_PROTOCOL_VERSION } from "../../packages/domain/src/authoring-prompts.js";
import { buildTemplateWorldPrompt } from "../../packages/domain/src/world-template.js";
import { normalizeSourceDocument } from "../../packages/domain/src/source-authoring.js";
import { planSourceChunks } from "../../packages/domain/src/source-authoring-budget.js";
import type { AuthoringClaim, AuthoringExecutionRepository } from "../../packages/application/src/authoring/ports.js";
import type { AuthoringExecutionSnapshot } from "../../packages/application/src/authoring/types.js";
import { authoringExecutionSnapshotSchema, authoringSubmitSchema } from "../../packages/contracts/src/authoring.js";
import { normalizeTextSelection } from "../../packages/contracts/src/provider-selection.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { createAuthoringExecutionSnapshot, createRuntimeAuthoringStageDispatcher, executeAuthoringStage } from "../../services/runtime/src/authoring-stage-adapter.js";
import { prepareAuthoringResponseContractExecution, prepareAuthoringTextExecution, prepareDirectAuthoringTextExecution, serializePreparedAuthoringRequest } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { withTextExecutionOverrides } from "../../services/runtime/src/text-execution-overrides.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { ContextBudgetError } from "../../packages/story-engine/src/context-budget.js";
import { ProviderHttpError, type ProviderRequest, type ProviderResult } from "../../packages/story-engine/src/providers.js";
import { PreparedRouteTerminalError, type PresetRouteFailureReason } from "../../packages/story-engine/src/preset-route-execution.js";
import { expandWorldCharacterSeed, generateStandalonePlayableCharacter, generateWorldOutline } from "../../services/runtime/src/provider-world-generation-adapter.js";
import { createSourceAuthoringAdapter, renderSourceExtractionProviderRequest } from "../../services/runtime/src/source-authoring-adapter.js";
import { createRuntimeSourceAuthoringRequestBudget } from "../../services/runtime/src/source-authoring-budget.js";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const descriptor = { id: "text-1", model: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024, requestTimeoutMs: 10_000, temperature: 0.7, configuration: {} };

const claim: AuthoringClaim = {
  jobId: "job-1", stageId: "stage-1", ownerUserId: "owner-1", jobGeneration: 0,
  stageGeneration: 1, leaseToken: "lease-1", leaseExpiresAt: "2026-09-06T00:00:00.000Z"
};

const snapshot: AuthoringExecutionSnapshot = {
  ...createAuthoringExecutionSnapshot(descriptor,
    { world_generation: "world prompt", world_generation_recovery: "world repair" },
    { world: WORLD_AUTHORING_PROMPT_PROTOCOL_VERSION, character: CHARACTER_AUTHORING_PROMPT_PROTOCOL_VERSION }, sha256)
};

function providerResult(content: string): ProviderResult {
  return { content, responseId: "response", finishReason: "stop", outputLimited: false, modelInstanceId: "test", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {} };
}

function characterContent(id = "durable-character") {
  return {
    id, name: "Iris", characterText: "Iris maps the shifting roads.",
    profile: completeProfile({ story: { role: "Cartographer", background: "Iris learned every lost road.", goals: "Find the vanished gate." } })
  };
}

function runtimeStage(overrides: Partial<Parameters<ReturnType<typeof createRuntimeAuthoringStageDispatcher>>[0]> = {}) {
  return {
    input: { kind: "character" as const, idempotencyKey: "character-key", target: { kind: "new_world" as const }, prompt: "Create a capable cartographer.", content: { schemaVersion: 5, world: { title: "Roads", genre: "fantasy", tone: "hopeful", backgroundStory: "Roads move.", premise: "Map them.", firstAction: "Walk.", rules: "" }, playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [], defaults: {} } },
    snapshot: { ...snapshot, prompts: { ...snapshot.prompts, character_generation: "Use {{protocol}} and return complete character JSON." } },
    stageKey: "character:durable-character", parentOutputs: [], ownerUserId: "owner-1",
    jobId: claim.jobId, stageId: claim.stageId, jobGeneration: claim.jobGeneration,
    stageGeneration: claim.stageGeneration, leaseToken: claim.leaseToken,
    ...overrides
  } as Parameters<ReturnType<typeof createRuntimeAuthoringStageDispatcher>>[0];
}

describe("executeAuthoringStage", () => {
  it.each([
    ["schema", "prepared_route_terminal", "schema_invalid"],
    ["refusal", "prepared_route_terminal", "refusal"],
    ["exhaustion", "prepared_route_exhausted", "provider_unavailable"],
    ["ambiguous", "prepared_route_unknown_outcome", "ambiguous_transport"],
    ["post-output", "prepared_route_terminal", "unknown"]
  ] as const)("contains prepared %s terminal errors in representative world, character, and source callers", async (_label, code, reason) => {
    const terminal = () => new PreparedRouteTerminalError(
      code, reason as PresetRouteFailureReason, "prepared route stopped", "attempt-1"
    );
    const worldExecute = vi.fn(async () => { throw terminal(); });
    const worldRepair = vi.fn();
    const timeout = vi.spyOn(globalThis, "setTimeout");
    const worldInput = {
      sourceName: "terminal", sourceKind: "prompt" as const, title: "Terminal world",
      summary: "A road.", keywords: [], excerpts: [], prompt: "Build the road."
    };
    await expect(generateWorldOutline({
      input: worldInput, provider: { execute: vi.fn() },
      preparedExecution: { execute: worldExecute },
      worldPrompt: buildTemplateWorldPrompt(worldInput, "World prompt."),
      prompt: "World prompt.", repairPrompt: "World repair.", onRepair: worldRepair
    })).rejects.toMatchObject({ code, reason });
    expect(worldExecute).toHaveBeenCalledOnce();
    expect(worldRepair).not.toHaveBeenCalled();
    expect(timeout).not.toHaveBeenCalled();
    timeout.mockRestore();

    const characterExecute = vi.fn(async () => { throw terminal(); });
    const characterRepair = vi.fn();
    const characterTimeout = vi.spyOn(globalThis, "setTimeout");
    const characterStage = runtimeStage();
    if (characterStage.input.kind !== "character") throw new Error("character fixture is invalid");
    await expect(generateStandalonePlayableCharacter({
      provider: { execute: vi.fn() }, preparedExecution: { execute: characterExecute },
      content: characterStage.input.content,
      promptText: "Create Iris.", promptTemplate: "Character prompt.", onRepair: characterRepair
    })).rejects.toMatchObject({ code, reason });
    expect(characterExecute).toHaveBeenCalledOnce();
    expect(characterRepair).not.toHaveBeenCalled();
    expect(characterTimeout).not.toHaveBeenCalled();
    characterTimeout.mockRestore();

    const source = normalizeSourceDocument("Terminal", "Iris wears a blue coat.", "terminal-source");
    const chunk = planSourceChunks({
      source, boundaryParagraphId: source.paragraphs[0]!.id, systemPrompt: "Extract facts.", instructions: "",
      budget: { contextWindowTokens: 8192, maxOutputTokens: 1024, countTokens: (value) => new TextEncoder().encode(value).length }
    })[0]!;
    const sourceExecute = vi.fn(async () => { throw terminal(); });
    const sourceRepair = vi.fn(async () => { throw new Error("repair must not run"); });
    const sourceDelay = vi.fn(async () => undefined);
    const sourceAdapter = createSourceAuthoringAdapter({
      plans: { initial: { prompt: "Prepared extraction." }, repair: { prompt: "Prepared extraction repair." } },
      requestBudget: { executeInitial: sourceExecute, executeRepair: sourceRepair }, delay: sourceDelay
    });
    await expect(sourceAdapter.extractSourceChunk({
      source, chunk, boundaryParagraphId: source.paragraphs[0]!.id, mode: "faithful", instructions: ""
    })).rejects.toMatchObject({ code, reason });
    expect(sourceExecute).toHaveBeenCalledOnce();
    expect(sourceRepair).not.toHaveBeenCalled();
    expect(sourceDelay).not.toHaveBeenCalled();
  });
  it("resolves one inherited preset into every frozen authoring operation exactly once", async () => {
    const resolvePreset = vi.fn(async () => ({ slug: "story", name: "Story", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: ["model-pinned"] }, systemPrompt: "Preset rules." }));
    const discoverModels = vi.fn(async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024 }]);
    const prepared = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1",
      execution: { ...descriptor, name: "Text", providerRole: "text", providerType: "openrouter", executionRevision: "ordinary", authorityRevision: "authority", textSelection: { kind: "openrouter_preset", slug: "story" }, execute: async () => providerResult("{}") },
      operationPrompts: { standaloneCharacter: "Create a cartographer.", worldOutline: "Create a world." },
      ports: { resolvePreset, discoverModels }
    });
    expect(resolvePreset).toHaveBeenCalledOnce();
    expect(discoverModels).toHaveBeenCalledOnce();
    expect(prepared.plans.standaloneCharacter!.prompt).toBe("Preset rules.\n\nCreate a cartographer.");
    expect(prepared.plans.worldOutline!.prompt).toBe("Preset rules.\n\nCreate a world.");
    expect(prepared.plans.standaloneCharacter!.authorityRevision).toBe("authority");
    expect(prepared.plans.standaloneCharacter!.requestTimeoutMs).toBe(10_000);
  });

  it("maps saved and request text overrides once while keeping them scoped to the effective selection", async () => {
    const execution = {
      ...descriptor,
      id: "00000000-0000-4000-8000-000000000061",
      name: "Text",
      providerRole: "text" as const,
      providerType: "openrouter" as const,
      executionRevision: "ordinary",
      authorityRevision: "authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "story" },
      configuration: {
        textExecutionOverrides: {
          parameters: { temperature: 0.19, max_tokens: 700 },
          conservativeContextWindowTokens: 6_000
        }
      },
      execute: async () => providerResult("{}")
    };
    const ports = {
      resolvePreset: vi.fn(async ({ slug }: { slug: string }) => ({
        slug, name: slug, versionId: `v-${slug}`, version: 1, configHash: "a".repeat(64),
        config: { models: ["model-pinned"], temperature: 0.8, max_tokens: 900 }, systemPrompt: "Preset rules."
      })),
      discoverModels: vi.fn(async () => [{ id: "model-pinned", contextWindowTokens: 12_000, maxOutputTokens: 1_000 }])
    };

    const operationPrompts = {
      worldOutline: "Create the world.",
      standaloneCharacter: "Create the character.",
      organizer: "Organize the character.",
      sourceExtraction: "Extract source facts.",
      sourceSynthesis: "Synthesize the world.",
      sourceCharacter: "Synthesize the source character.",
      illustrationPromptRefinement: "Refine the illustration prompt."
    };
    const inherited = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution, operationPrompts, ports
    });
    expect(inherited.routeBasis.parameters).toMatchObject({ temperature: 0.19, max_tokens: 700 });
    expect(inherited.routeBasis.candidates[0]).toMatchObject({ contextWindowTokens: 6_000, maxOutputTokens: 700 });
    for (const operation of Object.keys(operationPrompts)) {
      expect(inherited.plans[operation]).toMatchObject({
        parameters: { temperature: 0.19, max_tokens: 700 }
      });
    }

    const cleared = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create." }, ports,
      textExecutionOverrides: null
    });
    expect(cleared.routeBasis.parameters).toMatchObject({ temperature: 0.8, max_tokens: 900 });
    expect(cleared.routeBasis.candidates[0]).toMatchObject({ contextWindowTokens: 8_192, maxOutputTokens: 900 });

    const replaced = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create." }, ports,
      textExecutionOverrides: { parameters: { top_p: 0.44 }, conservativeContextWindowTokens: 7_000 }
    });
    expect(replaced.routeBasis.parameters).toMatchObject({ temperature: 0.8, top_p: 0.44, max_tokens: 900 });
    expect(replaced.routeBasis.candidates[0]).toMatchObject({ contextWindowTokens: 7_000, maxOutputTokens: 900 });

    const changedSelection = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create." }, ports,
      selectionOverride: { kind: "openrouter_preset", slug: "other" }
    });
    expect(changedSelection.routeBasis.parameters).toMatchObject({ temperature: 0.8, max_tokens: 900 });
    expect(changedSelection.routeBasis.candidates[0]).toMatchObject({ contextWindowTokens: 8_192, maxOutputTokens: 900 });
  });

  it("serializes effective temperature and output bytes while enforcing conservative and hard caps", async () => {
    const execution = {
      ...descriptor,
      id: "00000000-0000-4000-8000-000000000062",
      name: "Text",
      providerRole: "text" as const,
      providerType: "openrouter" as const,
      executionRevision: "ordinary",
      authorityRevision: "authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "story" },
      configuration: {
        textExecutionOverrides: {
          parameters: { temperature: 0.19, max_tokens: 5_000 },
          conservativeContextWindowTokens: 6_000
        }
      },
      execute: async () => providerResult("{}")
    };
    const ports = {
      resolvePreset: async () => ({
        slug: "story", name: "Story", versionId: "v1", version: 1, configHash: "a".repeat(64),
        config: { model: "model-pinned", temperature: 0.8, max_tokens: 900 }, systemPrompt: "Preset rules."
      }),
      discoverModels: async () => [{ id: "model-pinned" }]
    };
    const prepare = (textExecutionOverrides?: null, discovery = ports) => prepareAuthoringResponseContractExecution({
      ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create." }, ports: discovery,
      ...(textExecutionOverrides === undefined ? {} : { textExecutionOverrides })
    });
    const overridden = await prepare();
    const overriddenRequest = serializePreparedAuthoringRequest({
      execution, prepared: overridden, operation: "worldOutline",
      request: { systemPrompt: "ignored", input: "small input" }
    });
    expect(JSON.parse(overriddenRequest.body)).toMatchObject({ temperature: 0.19, max_tokens: 1_024 });
    expect(overriddenRequest.budgetAudit).toMatchObject({ inputLimit: 4_976, outputReserveTokens: 1_024 });

    const cleared = await prepare(null, {
      ...ports,
      discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8_192, maxOutputTokens: 1_000 }]
    });
    const clearedRequest = serializePreparedAuthoringRequest({
      execution, prepared: cleared, operation: "worldOutline",
      request: { systemPrompt: "ignored", input: "small input" }
    });
    expect(JSON.parse(clearedRequest.body)).toMatchObject({ temperature: 0.8, max_tokens: 900 });
    expect(clearedRequest.budgetAudit).toMatchObject({ inputLimit: 7_292, outputReserveTokens: 900 });
  });

  it("carries saved overrides into actual direct world and organizer request bytes", async () => {
    const execution = {
      ...descriptor,
      id: "00000000-0000-4000-8000-000000000064",
      name: "Text",
      providerRole: "text" as const,
      providerType: "openrouter" as const,
      executionRevision: "ordinary",
      authorityRevision: "authority",
      endpointIdentity: "endpoint",
      textSelection: { kind: "openrouter_preset" as const, slug: "story" },
      configuration: {
        textExecutionOverrides: {
          parameters: { temperature: 0.19, max_tokens: 5_000 },
          conservativeContextWindowTokens: 6_000
        }
      },
      execute: async () => providerResult("{}")
    };
    const execute = vi.fn(async (_input: unknown) => providerResult("{}"));
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1",
      execution,
      operationPrompts: { worldOutline: "Create.", organizer: "Organize.", castSuggestion: "Suggest." },
      options: {
        nativePresetPlansEnabled: true,
        preparedExecutor: { execute },
        loadAuthority: async () => ({
          id: execution.id,
          providerRole: "text" as const,
          authorityRevision: execution.authorityRevision,
          endpointIdentity: execution.endpointIdentity
        }),
        ports: {
          resolvePreset: async () => ({
            slug: "story", name: "Story", versionId: "v1", version: 1,
            configHash: "a".repeat(64), config: { model: "model-pinned", temperature: 0.8, max_tokens: 900 },
            systemPrompt: "Preset rules."
          }),
          discoverModels: async () => [{ id: "model-pinned" }]
        }
      } as never
    });

    await prepared!.execute({ operation: "worldOutline", request: { systemPrompt: "ignored", input: "small world" } });
    await prepared!.execute({ operation: "organizer", request: { systemPrompt: "ignored", input: "small character" } });
    for (const [call] of execute.mock.calls) {
      const request = (call as { preparedRequest: { body: string; budgetAudit: unknown } }).preparedRequest;
      expect(JSON.parse(request.body)).toMatchObject({ temperature: 0.19, max_tokens: 1_024 });
      expect(request.budgetAudit).toMatchObject({ inputLimit: 4_976, outputReserveTokens: 1_024 });
    }
    await prepared!.execute({ operation: "castSuggestion", request: { systemPrompt: "ignored", input: "small world", maxOutputTokens: 256 } });
    const boundedRequest = (execute.mock.calls[2]![0] as { preparedRequest: { body: string } }).preparedRequest;
    expect(JSON.parse(boundedRequest.body).max_tokens).toBe(256);
  });

  it("rejects v2 preparation without current authority evidence", async () => {
    await expect(prepareAuthoringTextExecution({
      ownerUserId: "owner-1",
      execution: { ...descriptor, name: "Text", providerRole: "text", providerType: "openrouter", textSelection: { kind: "model", modelId: "model-pinned" }, execute: async () => providerResult("{}") },
      operationPrompts: { standaloneCharacter: "Create a cartographer." },
      ports: { resolvePreset: async () => { throw new Error("unused"); }, discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024 }] }
    })).rejects.toThrow("authority revisions");
  });

  it("fails closed before direct dispatch when the frozen authority changes", async () => {
    const execute = vi.fn(async () => providerResult("{}"));
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1",
      execution: { ...descriptor, name: "Text", providerRole: "text", providerType: "openrouter", executionRevision: "ordinary", authorityRevision: "authority-a", textSelection: { kind: "openrouter_preset", slug: "story" }, execute: async () => providerResult("{}") },
      operationPrompts: { worldOutline: "Create a world." },
      options: {
        nativePresetPlansEnabled: true,
        preparedExecutor: { execute },
        loadAuthority: async () => ({ id: "text-1", providerRole: "text", providerType: "openrouter", authorityRevision: "authority-b" }),
        ports: {
          resolvePreset: async () => ({ slug: "story", name: "Story", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: ["model-pinned"] }, systemPrompt: "Preset rules." }),
          discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024 }]
        }
      }
    });
    await expect(prepared!.execute({ operation: "worldOutline", request: { systemPrompt: "ignored", input: "{}" } })).rejects.toThrow("authority");
    expect(execute).not.toHaveBeenCalled();
  });

  it("uses explicit direct models without preset lookup and resolves explicit preset aliases", async () => {
    const profileId = "22222222-2222-4222-8222-222222222222";
    const getPreset = vi.fn(async ({ slug }: { slug: string }) => ({ slug, name: slug, versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: ["preset-model"] }, systemPrompt: `${slug} instructions.` }));
    const discoverModels = vi.fn(async ({ modelIds }: { modelIds: readonly string[] }) => modelIds.map((id) => ({
      id, contextWindowTokens: 8192, maxOutputTokens: 1024,
      responseFormatAdvertisement: {
        supportedParameters: ["response_format", "structured_outputs"],
        discoveredAt: "2026-09-20T00:00:00.000Z"
      }
    })));
    const captured: Array<{ plan: { selection: unknown } }> = [];
    const execute = vi.fn(async (input: { plan: { selection: unknown } }) => { captured.push(input); return providerResult("{}"); });
    const verification: SchemaVerificationV2 = {
      version: 2, providerType: "openrouter", endpointIdentity: "native-endpoint", model: "explicit-model",
      routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2",
      operation: "world_outline", schemaHash: getProviderOutputSchemaV2("world_outline").schemaHash,
      streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z",
      providerRoutingSlugs: ["openai"], nativeOpenTrackerObjects: true
    };
    const options = {
      nativePresetPlansEnabled: true, preparedExecutor: { execute },
      loadAuthority: async () => ({ id: profileId, providerRole: "text" as const, providerType: "openrouter" as const, endpointIdentity: "native-endpoint", authorityRevision: "authority" }),
      ports: { resolvePreset: getPreset, discoverModels },
      responseFormatCapabilities: createProviderResponseFormatCapabilities({ records: [verification], now: () => Date.parse("2026-09-20T00:00:00.000Z") })
    };
    const execution = {
      ...descriptor, id: profileId, endpointIdentity: "native-endpoint", name: "Text", providerRole: "text" as const,
      providerType: "openrouter" as const, executionRevision: "ordinary", authorityRevision: "authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "inherited" }, execute: async () => providerResult("{}")
    };
    const direct = await prepareDirectAuthoringTextExecution({ ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create a world." }, options, selectionOverride: { kind: "model", modelId: "explicit-model" } });
    await direct!.execute({ operation: "worldOutline", request: { systemPrompt: "ignored", input: "{}" } });
    expect(getPreset).not.toHaveBeenCalled();
    expect(captured[0]?.plan.selection).toEqual({ kind: "model", modelId: "explicit-model" });

    const alias = normalizeTextSelection({ providerType: "openrouter", providerRole: "text", defaultModel: "@preset/explicit" });
    const preset = await prepareDirectAuthoringTextExecution({ ownerUserId: "owner-1", execution, operationPrompts: { worldOutline: "Create a world." }, options, selectionOverride: alias });
    await preset!.execute({ operation: "worldOutline", request: { systemPrompt: "ignored", input: "{}" } });
    expect(getPreset).toHaveBeenCalledWith(expect.objectContaining({ slug: "explicit" }));
    expect(captured[1]?.plan.selection).toEqual({ kind: "openrouter_preset", slug: "explicit" });
  });
  it("preserves the synchronous seed prompt field names in the shared expansion seam", async () => {
    let sentSeed: unknown;
    const seed = { id: "durable-character", name: "Iris", role: "Cartographer", concept: "Maps shifting roads.", narrativeHook: "Her map changes at dawn." };
    await expandWorldCharacterSeed({
      provider: { execute: async (request) => {
        sentSeed = JSON.parse(request.input).seed;
        return providerResult(JSON.stringify({ ...characterContent(), character_text: "Iris maps roads.", rpg_statistics: [], default_triggers: [] }));
      } },
      outline: { title: "Roads", genre: "Fantasy", tone: "Hopeful", backgroundStory: "Roads move.", premise: "Map them.", firstAction: "Walk.", rules: "Keep promises.", seeds: [seed], rpgStats: [], defaultTriggers: [], eventTriggers: [] },
      seed, characterIndex: 0, acceptedCharacterNames: [], prompt: "Expand the seed.", repairPrompt: "Repair the seed."
    });
    expect(sentSeed).toEqual({ id: seed.id, name: seed.name, role: seed.role, concept: seed.concept, narrative_hook: seed.narrativeHook });
  });
  it("hashes only the approved text execution projection", () => {
    const base = {
      id: "text-1", model: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024,
      requestTimeoutMs: 10_000, temperature: 0.7, endpointIdentity: "endpoint-fingerprint", configuration: { httpReferer: "https://nexus.test", modelDiscoveryEnabled: true }
    };
    const hash = sha256;
    const left = createAuthoringExecutionSnapshot(base, { world: "prompt" }, { authoring: "v1" }, hash);
    const right = createAuthoringExecutionSnapshot({ ...base, configuration: { httpReferer: "https://nexus.test", modelDiscoveryEnabled: false } }, { world: "prompt" }, { authoring: "v1" }, hash);
    expect(left.configurationHash).toEqual(right.configurationHash);
    expect(JSON.stringify(left)).not.toContain("modelDiscoveryEnabled");
    expect(left).toMatchObject({ providerProfileId: "text-1", model: "model-pinned" });
    const changedTemperature = createAuthoringExecutionSnapshot({ ...base, temperature: 0.9 }, { world: "prompt" }, { authoring: "v1" }, hash);
    expect(changedTemperature.configurationHash).not.toEqual(left.configurationHash);
  });

  it("accepts a private v2 per-operation text plan while preserving a literal v1 snapshot", () => {
    const v1 = authoringExecutionSnapshotSchema.parse(snapshot);
    const plan = {
      version: 2,
      selection: { kind: "model", modelId: "model-pinned" },
      preset: null,
      candidates: [{ modelId: "model-pinned", providerPolicy: {}, contextWindowTokens: 8192, maxOutputTokens: 1024 }],
      presetSystemPrompt: "Preset instructions.",
      parameters: { temperature: 0.7 },
      prompt: "Preset instructions.\n\nCreate a capable cartographer.",
      promptHash: "a".repeat(64),
      endpointReference: "endpoint-1",
      credentialReference: "credential-1",
      profileRevision: "profile-1",
      protocolVersion: "authoring-v2",
      planHash: "b".repeat(64)
    };
    const v2 = authoringExecutionSnapshotSchema.parse({
      ...snapshot,
      version: 2,
      textExecutionPlans: { standaloneCharacter: plan }
    });

    expect(v1).not.toHaveProperty("version");
    expect(v2).toMatchObject({ version: 2, textExecutionPlans: { standaloneCharacter: { prompt: plan.prompt } } });
  });

  it("freezes supplied operation plans into a v2 authoring snapshot", () => {
    const parsed = authoringExecutionSnapshotSchema.parse({
      ...snapshot,
      version: 2,
      textExecutionPlans: {
        standaloneCharacter: {
          version: 2, selection: { kind: "model", modelId: "model-pinned" }, preset: null,
          candidates: [{ modelId: "model-pinned", providerPolicy: {}, contextWindowTokens: 8192, maxOutputTokens: 1024 }],
          presetSystemPrompt: "", parameters: {}, prompt: "Frozen prompt.", promptHash: "a".repeat(64),
          endpointReference: "endpoint-1", credentialReference: null, profileRevision: "profile-1", protocolVersion: "authoring-v2", planHash: "b".repeat(64)
        }
      }
    });
    if (!("textExecutionPlans" in parsed)) throw new Error("Expected v2 plan fixture.");
    const plan = parsed.textExecutionPlans;
    const frozen = createAuthoringExecutionSnapshot(descriptor, { character_generation: "legacy" }, { character: "v1" }, sha256, plan);
    expect(frozen).toMatchObject({ version: 2, textExecutionPlans: { standaloneCharacter: { prompt: "Frozen prompt." } } });
  });

  it("loads the pinned claim and dispatches only its missing stage", async () => {
    const executedStageKeys: string[] = [];
    const repository: Pick<AuthoringExecutionRepository, "loadClaim"> = {
      loadClaim: async () => ({
        input: { kind: "world_concept", idempotencyKey: "key", target: { kind: "new_world" }, prompt: "a haunted coast" },
        snapshot,
        stageKey: "world",
        parentOutputs: []
      })
    };

    const output = await executeAuthoringStage({
      claim,
      repository,
      dispatch: async (loaded) => {
        executedStageKeys.push(loaded.stageKey);
        return {
          kind: "outline",
          outline: {
            title: "The Coast", genre: "Gothic", tone: "Ominous", backgroundStory: "Storms hide old debts.",
            premise: "Find the missing bell.", firstAction: "Enter the tide caves.", rules: "Keep promises.",
            seeds: [], rpgStats: [], defaultTriggers: [], eventTriggers: []
          }
        };
      }
    });

    expect(executedStageKeys).toEqual(["world"]);
    expect(output).toMatchObject({ kind: "outline", outline: { title: "The Coast" } });
  });

  it("does not dispatch after a lost or cancelled claim", async () => {
    let calls = 0;
    await expect(executeAuthoringStage({
      claim,
      repository: { loadClaim: async () => null },
      dispatch: async () => { calls += 1; throw new Error("must not execute"); }
    })).resolves.toBeNull();
    expect(calls).toBe(0);
  });

  it("captures a snapshot once before the first dispatch and reloads the pinned claim", async () => {
    let loadCount = 0;
    let resolved = 0;
    let captured: AuthoringExecutionSnapshot | undefined;
    const result = await executeAuthoringStage({
      claim,
      repository: {
        loadClaim: async () => {
          loadCount += 1;
          return loadCount === 1 ? null : {
            input: { kind: "world_concept", idempotencyKey: "key", target: { kind: "new_world" }, prompt: "a haunted coast" },
            snapshot,
            stageKey: "world",
            parentOutputs: []
          };
        },
        readClaimInput: async () => ({ kind: "world_concept", idempotencyKey: "key", target: { kind: "new_world" }, prompt: "a haunted coast" }),
        initializeExecutionSnapshot: async (_claim, value) => { captured = value; return value; }
      },
      resolveSnapshot: async () => { resolved += 1; return snapshot; },
      dispatch: async () => ({ kind: "outline", outline: {
        title: "The Coast", genre: "Gothic", tone: "Ominous", backgroundStory: "Storms hide old debts.",
        premise: "Find the bell.", firstAction: "Enter the caves.", rules: "Keep promises.",
        seeds: [], rpgStats: [], defaultTriggers: [], eventTriggers: []
      } })
    });
    expect(resolved).toBe(1);
    expect(captured).toEqual(snapshot);
    expect(result).toMatchObject({ kind: "outline" });
  });

  it("uses the pinned provider and persisted standalone ID instead of an outline seed or current default", async () => {
    const calls: Array<{ profileId: string; model: string; request: unknown }> = [];
    const execution = {
      text: async (_scope: unknown, profileId: string, _role: string, model?: string) => ({
        id: profileId, model: model!, contextWindowTokens: 8192, maxOutputTokens: 1024, requestTimeoutMs: 10_000,
        temperature: 0.7, configuration: {}, endpointIdentity: undefined,
        execute: async (request: unknown) => { calls.push({ profileId, model: model!, request }); return providerResult(JSON.stringify(characterContent())); }
      })
    } as never;
    const dispatch = createRuntimeAuthoringStageDispatcher({ execution, sha256 });
    const output = await dispatch(runtimeStage());
    expect(output).toMatchObject({ kind: "character", character: { id: "durable-character", name: "Iris" } });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ profileId: "text-1", model: "model-pinned" });
  });

  it("still runs a job that was saved before the prompt version changed, but no unknown version", async () => {
    const execute = vi.fn().mockResolvedValue(providerResult(JSON.stringify(characterContent())));
    const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: vi.fn(async () => ({ ...descriptor, execute })) } as never, sha256 });
    const saved = (character: string) => { const stage = runtimeStage(); return { ...stage, snapshot: { ...stage.snapshot, protocols: { ...stage.snapshot.protocols, character } } } as typeof stage; };
    await expect(dispatch(saved("character-authoring-v3-validated-profile"))).resolves.toMatchObject({ kind: "character" });
    await expect(dispatch(saved("character-authoring-v2"))).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable" } });
    expect(execute).toHaveBeenCalledOnce();
  });

  it("completes an imported character through the durable stage and keeps its imported mechanics", async () => {
    const execute = vi.fn().mockResolvedValue(providerResult(JSON.stringify({ ...characterContent(), rpgStats: [{ name: "Invented", value: 5, note: "" }], defaultTriggers: [] })))
      .mockResolvedValueOnce(providerResult(JSON.stringify({ ...characterContent(), profile: { story: characterContent().profile.story } })));
    const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: vi.fn(async () => ({ ...descriptor, execute })) } as never, sha256 });
    const stage = runtimeStage();
    if (stage.input.kind !== "character") throw new Error("character fixture is invalid");
    const imported = { id: "imported", name: "Mira Vale", characterText: "", campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, rpgStats: [{ name: "Piloting", value: 5 }], defaultTriggers: [{ name: "Debt", value: "Unpaid", rules: "When she pays" }], source: { type: "infinite-worlds-json" } };
    const input = { ...stage.input, characterId: "imported", completeImport: true, content: { ...stage.input.content, playableCharacters: [imported] } } as typeof stage.input;
    expect(authoringSubmitSchema.safeParse(input).success).toBe(true);
    expect(authoringSubmitSchema.safeParse({ ...input, characterId: undefined }).success).toBe(false);

    const output = await dispatch({ ...stage, input });

    expect(execute).toHaveBeenCalledTimes(2);
    expect((execute.mock.calls[0]![0] as { systemPrompt: string }).systemPrompt).toContain("Fill every profile field");
    expect(output).toMatchObject({ kind: "character", character: { id: "imported", name: "Mira Vale", rpgStats: imported.rpgStats, defaultTriggers: imported.defaultTriggers, profile: { story: { goals: "Find the vanished gate." } } } });
  });

  describe("with an Auxiliary model (issue 487)", () => {
    const auxiliaryId = "00000000-0000-4000-8000-0000000000aa", auxiliaryModel = { ...descriptor, id: auxiliaryId, model: "auxiliary-pinned" };
    const prompts = { character_generation: "Return complete character JSON." }, { protocols } = snapshot;
    const written = (by: string, eyes = "Grey") => { const value = characterContent(); return { ...value, profile: { ...value.profile, story: { ...value.profile.story, background: by }, appearance: { ...value.profile.appearance, eyes } } }; };
    const reply = (value: unknown) => vi.fn(async (_request: unknown) => providerResult(JSON.stringify(value)));
    const stored = createAuthoringExecutionSnapshot(descriptor, prompts, protocols, sha256);
    /** A job that stored both models. `drift` changes a profile after that. */
    function job(story: unknown, auxiliary: unknown, options: { limits?: object; drift?: object; currentClaim?: () => Promise<boolean> } = {}) {
      const model = { ...auxiliaryModel, ...options.limits };
      const text = vi.fn(async (_scope: unknown, profileId: string, role: string) => role === "auxiliary" ? { ...model, ...options.drift, execute: auxiliary } : { ...descriptor, id: profileId, execute: story });
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text } as never, sha256 });
      const stage = runtimeStage({ snapshot: { ...stored, auxiliary: { source: "default_auxiliary", snapshot: createAuthoringExecutionSnapshot(model, prompts, protocols, sha256) } }, ...(options.currentClaim ? { currentClaim: options.currentClaim } : {}) });
      return Object.assign(dispatch(stage).then((output) => (output as { character: any }).character), { text });
    }
    let warn: { mock: { calls: unknown[][] }; mockRestore(): void; mockClear(): void };
    beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
    afterEach(() => { warn.mockRestore(); });

    it("asks the stored Auxiliary model, and not the story model", async () => {
      const story = vi.fn(), execute = reply(written("Auxiliary")), running = job(story, execute);
      expect(await running).toMatchObject({ id: "durable-character", profile: { story: { background: "Auxiliary" } } }); expect(execute).toHaveBeenCalledTimes(1); expect(story).not.toHaveBeenCalled();
      expect(running.text.mock.calls).toEqual([[{ ownerUserId: "owner-1" }, auxiliaryId, "auxiliary", "auxiliary-pinned", 8192]]); expect(warn.mock.calls).toEqual([]);
    });

    it("gives the story model the request of a job without an Auxiliary model, once, when the other one cannot do it", async () => {
      const alone = reply(written("Story")); await createRuntimeAuthoringStageDispatcher({ execution: { text: async () => ({ ...descriptor, execute: alone }) } as never, sha256 })(runtimeStage({ snapshot: stored }));
      for (const [reason, asked, execute, options] of [
        ["provider_failed", 1, vi.fn().mockRejectedValue(new Error("private canary")), {}],
        ["invalid_output", 2, vi.fn(async () => providerResult("I cannot help with the private canary.")), {}],
        ["invalid_output", 2, reply(written("Auxiliary", "")), {}],
        ["too_large", 0, reply(written("Auxiliary")), { limits: { contextWindowTokens: 1200 } }],
        // A profile that changed or went away after the job was stored is not asked with other settings.
        ["provider_failed", 0, reply(written("Auxiliary")), { drift: { temperature: 0.1 } }]
      ] as const) {
        const story = reply(written("Story")); warn.mockClear();
        expect(await job(story, execute, options)).toMatchObject({ profile: { story: { background: "Story" } } }); expect(execute).toHaveBeenCalledTimes(asked); expect(JSON.stringify(story.mock.calls)).toBe(JSON.stringify(alone.mock.calls));
        expect(warn.mock.calls).toEqual([[{ event: "auxiliary_model_fallback", task: "world_character", jobId: "job-1", source: "default_auxiliary", reason, providerProfileId: auxiliaryId, storyProviderProfileId: "text-1" }]]);
      }
    });

    it("returns an incomplete character only from the story model, and the story model's error", async () => {
      expect(await job(reply(written("Story", "")), reply(written("Auxiliary", "")))).toMatchObject({ profile: { story: { background: "Story" }, appearance: { eyes: "" } } });
      await expect(job(vi.fn().mockRejectedValue(new ProviderHttpError(400, null, "PRIVATE")), vi.fn(async () => providerResult("no")))).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_rejected", stage: "character" } });
    });

    it.each(["before the answer", "after a failure"])("asks nobody else when the job is lost %s", async (moment) => {
      let current = true; const story = vi.fn();
      const execute = vi.fn(async () => { current = false; if (moment === "after a failure") throw new Error("down"); return providerResult(JSON.stringify(written("Auxiliary"))); });
      await expect(job(story, execute, { currentClaim: async () => current })).rejects.toBeInstanceOf(Error);
      expect(execute).toHaveBeenCalledTimes(1); expect(story).not.toHaveBeenCalled(); expect(warn.mock.calls).toEqual([]);
    });

    it("reserves each prepared request for the model it goes to", async () => {
      const route = (id: string, slug: string) => ({ ...descriptor, id, model: slug, name: slug, providerRole: "text" as const, providerType: "openrouter" as const, endpointIdentity: "endpoint", executionRevision: "execution", authorityRevision: "authority-" + slug,
        textSelection: { kind: "openrouter_preset" as const, slug }, execute: async () => { throw new Error("legacy execute must not run"); } });
      const story = route("00000000-0000-4000-8000-0000000000bb", "story"), auxiliary = route(auxiliaryId, "auxiliary");
      const freeze = async (execution: typeof story) => createAuthoringExecutionSnapshot(execution, prompts, protocols, sha256, await prepareAuthoringResponseContractExecution({ ownerUserId: "owner-1", execution,
        operationPrompts: { standaloneCharacter: "Create the character.", standaloneCharacterRepair: "Repair the character." }, ports: {
          resolvePreset: async ({ slug }) => ({ slug, name: slug, versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: [slug] }, systemPrompt: "Preset." }),
          discoverModels: async () => [{ id: execution.model, contextWindowTokens: 8192, maxOutputTokens: 1024 }] } }));
      const asked: Array<{ providerProfileId: string; logicalReservation: object; preparedRequest: { body: string } }> = [];
      const text = vi.fn(async (_scope: unknown, id: string, _role: string) => id === auxiliaryId ? auxiliary : story);
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text } as never, sha256, preparedExecutor: { execute: async (request: any) => { asked.push(request); return providerResult(request.providerProfileId === auxiliaryId ? "no" : JSON.stringify(written("Story"))); } } });
      const snapshot = await freeze(story), both = { ...snapshot, auxiliary: { source: "default_auxiliary" as const, snapshot: await freeze(auxiliary) } };
      expect(await dispatch(runtimeStage({ snapshot: both as never }))).toMatchObject({ character: { profile: { story: { background: "Story" } } } });
      const claimed = { kind: "authoring", ownerUserId: "owner-1", jobId: "job-1", stageId: "stage-1", jobGeneration: 0, stageGeneration: 1, leaseToken: "lease-1" };
      expect(asked.map((request) => [request.providerProfileId, request.logicalReservation, JSON.parse(request.preparedRequest.body).model])).toEqual([
        [auxiliaryId, { ...claimed, operation: "initial", providerProfileId: auxiliaryId }, "auxiliary"], [auxiliaryId, { ...claimed, operation: "repair", providerProfileId: auxiliaryId }, "auxiliary"], [story.id, { ...claimed, operation: "initial" }, "story"]]);
      expect(text.mock.calls.map(([, id, role]) => [id, role])).toEqual([[auxiliaryId, "auxiliary"], [auxiliaryId, "auxiliary"], [story.id, "text"]]);
      // Without the Auxiliary model, the story model gets the same request and reservation.
      const last = asked.at(-1)!; asked.length = 0; await dispatch(runtimeStage({ snapshot: snapshot as never })); expect(JSON.stringify(asked)).toBe(JSON.stringify([last]));
    });
  });

  it("reuses the pinned effective context cap when loading a provider for a resumed stage", async () => {
    const text = vi.fn(async () => ({
      ...descriptor,
      execute: async () => providerResult(JSON.stringify(characterContent()))
    }));
    const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text } as never, sha256 });

    await dispatch(runtimeStage());

    expect(text).toHaveBeenCalledWith(
      { ownerUserId: "owner-1" },
      "text-1",
      "text",
      "model-pinned",
      snapshot.contextWindowTokens
    );
  });

  it("uses the pinned source provider before rejecting an invalid source stage", async () => {
    const text = vi.fn(async () => ({ ...descriptor, execute: async () => providerResult(JSON.stringify({ facts: [] })) }));
    const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text } as never, sha256 });

    await expect(dispatch(runtimeStage({
      input: {
        kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" },
        name: "chapter.txt", text: "A chapter.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: ""
      },
      stageKey: "source"
    }))).rejects.toMatchObject({ authoringFailure: { code: "source_evidence_invalid", stage: "source", retryable: false } });

    expect(text).toHaveBeenCalledWith({ ownerUserId: "owner-1" }, "text-1", "text", "model-pinned", snapshot.contextWindowTokens);
  });

  describe("a story import that its text model cannot do", () => {
    const text = Array.from({ length: 120 }, (_, index) => `Paragraph ${index} says that the keeper walked the long road to the harbor and counted lamps.`).join("\n\n");
    const source = normalizeSourceDocument("chapter.txt", text, "job-1"), first = source.paragraphs[0]!, boundaryParagraphId = source.paragraphs.at(-1)!.id;
    const protocols = { ...snapshot.protocols, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION };
    const execute = vi.fn(async () => providerResult("{}"));
    beforeEach(() => { execute.mockClear(); });

    /** What the worker stores when the step stops, or the kind of its output. */
    async function run(stageKey: string, limits: { contextWindowTokens: number; maxOutputTokens: number }, extra: object = {}) {
      const provider = { ...descriptor, ...limits, providerType: "lmstudio" as const, execute };
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: async () => provider } as never, sha256 });
      return dispatch(runtimeStage({
        input: { kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" }, name: "chapter.txt", text, mode: "faithful", boundaryParagraphId, instructions: "" },
        snapshot: createAuthoringExecutionSnapshot(provider, {}, protocols, sha256), stageKey, ...extra
      })).then((output) => output.kind, (error) => error.authoringFailure);
    }

    it("ends the job at planning, with the reason that belongs to the size of the context window", async () => {
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never), ended = { stage: "source", retryable: false, issues: [] };
      // The output alone takes the whole window.
      expect(await run("source:plan", { contextWindowTokens: 8192, maxOutputTokens: 8000 })).toEqual({ ...ended, code: "authoring_context_exceeded" });
      expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "authoring_budget_exceeded", stageKey: "source:plan", code: "authoring_context_exceeded", contextWindowTokens: 8192, maxOutputTokens: 8000 })]]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("harbor"); warn.mockRestore();

      const seen: unknown[] = [];
      for (let contextWindowTokens = 2_000; seen.at(-1) !== "source_plan" && contextWindowTokens < 40_000; contextWindowTokens += 100) {
        const outcome = await run("source:plan", { contextWindowTokens, maxOutputTokens: 100 });
        if (JSON.stringify(outcome) !== JSON.stringify(seen.at(-1))) seen.push(outcome);
      }
      expect(seen).toEqual([{ ...ended, code: "authoring_context_exceeded" }, { ...ended, code: "source_requires_larger_context" }, "source_plan"]);
      expect(execute).not.toHaveBeenCalled();
    });

    it.each(["source:synthesis", "source:character:fact:0"])("keeps the job open at %s, because fewer accepted facts can fit", async (stageKey) => {
      const facts = Array.from({ length: 60 }, (_, index) => ({
        id: `fact:${index}`, kind: "character" as const, subject: `Keeper ${index}`, predicate: "duty", value: `Counts the lamps of road ${index}.`, provenance: "stated" as const,
        citations: [{ sourceId: source.id, paragraphId: first.id, start: first.start, end: first.end, quote: text.slice(first.start, first.end) }]
      }));
      const selection = (acceptedFacts: typeof facts) => ({ sourceSelection: { source, boundaryParagraphId, acceptedFacts, selectedCharacterFactIds: ["fact:0"],
        characterIdentityGroups: acceptedFacts.map(({ id }) => ({ representativeFactId: id, factIds: [id] })), mode: "faithful" as const, reviewGeneration: 1 } });
      const limits = { contextWindowTokens: 12_000, maxOutputTokens: 1_024 };
      expect(await run(stageKey, limits, selection(facts))).toEqual({ code: "authoring_context_exceeded", stage: "source", retryable: true, issues: [] });
      expect(execute).not.toHaveBeenCalled();
      await run(stageKey, limits, selection(facts.slice(0, 1)));
      expect(execute).toHaveBeenCalled();

      // A provider that refuses the request must not end the job either, because the reviewed facts would be lost.
      const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
      execute.mockRejectedValueOnce(new PreparedRouteTerminalError("prepared_route_terminal", "authentication", "PRIVATE"));
      expect(await run(stageKey, limits, selection(facts.slice(0, 1)))).toEqual({ code: "authoring_provider_rejected", stage: "source", retryable: true, issues: [] });
      warn.mockRestore();
    });
  });

  describe("a world or a character that its native text model cannot do", () => {
    const operationPrompts = { worldOutline: "Write the world.", worldOutlineRepair: "Repair the world.", seedCharacter: "Write the character.", seedCharacterRepair: "Repair the character.",
      standaloneCharacter: "Create the character.", standaloneCharacterRepair: "Create the character." };
    const native = { ...descriptor, maxOutputTokens: 2048, id: "00000000-0000-4000-8000-0000000000cc", name: "Native", providerRole: "text" as const, providerType: "openrouter" as const, endpointIdentity: "endpoint",
      executionRevision: "execution", authorityRevision: "authority", textSelection: { kind: "openrouter_preset" as const, slug: "native" }, execute: async () => { throw new Error("legacy execute must not run"); } };
    const ports = { resolvePreset: async () => ({ slug: "native", name: "Native", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { models: ["model-pinned"] }, systemPrompt: "Preset." }),
      discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 2048 }] };
    let frozen: AuthoringExecutionSnapshot;
    beforeAll(async () => { frozen = createAuthoringExecutionSnapshot(native, {}, snapshot.protocols, sha256, await prepareAuthoringResponseContractExecution({ ownerUserId: "owner-1", execution: native, operationPrompts, ports })); });
    const long = (length: number) => "The keeper counts lamps. ".repeat(Math.ceil(length / 25)).slice(0, length).trim();
    const outline = (backgroundStory: string) => ({ kind: "outline" as const, outline: { title: "Roads", genre: "fantasy", tone: "hopeful", backgroundStory, premise: "Find the road.", firstAction: "Begin.", rules: "",
      seeds: [{ id: "char-1", name: "Iris", role: "Cartographer", concept: "Maps roads.", narrativeHook: "A gate vanished." }], rpgStats: [], defaultTriggers: [], eventTriggers: [] } });
    const steps = {
      "a world": (length: number) => ({ stageKey: "world", input: { kind: "world_concept", idempotencyKey: "world-key", target: { kind: "new_world" }, prompt: long(length) } }),
      "a character": (length: number) => ({ input: { ...runtimeStage().input, prompt: long(length) } }),
      "a character of a world": (length: number) => ({ ...steps["a world"]!(10), stageKey: "character:char-1", parentOutputs: [outline(long(length))] })
    } as Record<string, (length: number) => object>;
    /** The longest text whose first request still fits. Its repair does not, because that also says what was wrong. */
    async function longest(fits: (length: number) => Promise<boolean>): Promise<number> {
      let low = 4_000, high = 20_000;
      while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (await fits(middle)) low = middle; else high = middle; }
      return low;
    }
    let warn: { mock: { calls: unknown[][] }; mockRestore(): void };
    beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
    afterEach(() => { warn.mockRestore(); });

    /** What the worker stores when the step stops, and how often the model was asked. */
    async function run(step: string, length: number, ...answers: (ProviderResult | Error)[]) {
      const execute = vi.fn(async (_request: unknown) => {
        const answer = answers.length > 1 ? answers.shift()! : answers[0] ?? providerResult("not json");
        if (answer instanceof Error) throw answer;
        return answer;
      });
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: async () => native } as never, sha256, preparedExecutor: { execute } });
      const failure = await dispatch(runtimeStage({ snapshot: frozen, ...steps[step]!(length) })).then((output) => output.kind, (error) => error.authoringFailure ?? error);
      return { failure, asked: execute.mock.calls.length };
    }

    it.each([["a world", "world"], ["a character", "character"], ["a character of a world", "character"]] as const)("stores why %s stopped, and asks no model", async (step, stage) => {
      expect(await run(step, 90_000)).toEqual({ failure: { code: "authoring_context_exceeded", stage, retryable: false, issues: [] }, asked: 0 });
      expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "authoring_budget_exceeded", authoringJobId: "job-1", stageId: "stage-1", code: "authoring_context_exceeded", contextWindowTokens: 8192, maxOutputTokens: 2048 })]]);
      expect(JSON.stringify(warn.mock.calls)).not.toContain("keeper");
    });

    it.each(["a world", "a character", "a character of a world"])("blames the answer when only the repair of %s does not fit", async (step) => {
      const last = await longest(async (length) => (await run(step, length)).asked > 0), unusable = { code: "invalid_authoring_output", retryable: true, issues: [{ code: "invalid_json" }] };
      expect(await run(step, 4_000)).toMatchObject({ failure: unusable, asked: 2 });
      expect(await run(step, last)).toMatchObject({ failure: unusable, asked: 1 });
      expect(await run(step, last, { ...providerResult("not json"), finishReason: "length", outputLimited: true })).toMatchObject({ failure: { code: "authoring_output_limit", retryable: true }, asked: 1 });
      expect(await run(step, last + 25)).toMatchObject({ failure: { code: "authoring_context_exceeded", retryable: false }, asked: 0 });
    });

    it("keeps the error of a direct request, for the first request and for a repair", async () => {
      const execute = vi.fn(async () => providerResult("not json"));
      const prepared = (await prepareDirectAuthoringTextExecution({ ownerUserId: "owner-1", execution: native, operationPrompts,
        options: { nativePresetPlansEnabled: true, preparedExecutor: { execute }, loadAuthority: async () => native, ports } }))!;
      const direct = (length: number) => {
        execute.mockClear();
        const input = { sourceName: "direct", sourceKind: "prompt" as const, title: "Roads", summary: "", keywords: [], excerpts: [], prompt: long(length) };
        return generateWorldOutline({ input, provider: native, preparedExecution: prepared, worldPrompt: buildTemplateWorldPrompt(input, ""), prompt: "", repairPrompt: "" }).then(() => null, (error: unknown) => error);
      };
      expect(await direct(90_000)).toBeInstanceOf(ContextBudgetError); expect(execute).not.toHaveBeenCalled();
      expect(await direct(4_000)).toMatchObject({ authoringFailure: { code: "invalid_authoring_output" } }); expect(execute).toHaveBeenCalledTimes(2);
      const last = await longest(async (length) => { await direct(length); return execute.mock.calls.length > 0; });
      expect(await direct(last)).toBeInstanceOf(ContextBudgetError); expect(execute).toHaveBeenCalledTimes(1);
    });

    it.each([["a world", "world"], ["a character", "character"], ["a character of a world", "character"]] as const)("stores why the provider gave no answer for %s, and logs it without the provider's words", async (step, stage) => {
      const refused = new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "PRIVATE", "attempt-1", { cause: new ProviderHttpError(400, null, "PRIVATE") });
      const failure = { code: "authoring_provider_rejected", stage, retryable: false, issues: [] };
      expect(await run(step, 4_000, refused)).toEqual({ failure, asked: 1 });
      expect(warn.mock.calls).toEqual([[{ event: "authoring_route_failed", authoringJobId: "job-1", stageKey: expect.any(String), stageId: "stage-1", stageGeneration: 1,
        code: "authoring_provider_rejected", routeCode: "prepared_route_terminal", reason: "unknown", physicalAttemptId: "attempt-1", httpStatus: null }]]);
      // The same for the request that repairs an unusable answer.
      expect(await run(step, 4_000, providerResult("not json"), new PreparedRouteTerminalError("prepared_route_exhausted", "provider_unavailable", "PRIVATE")))
        .toEqual({ failure: { ...failure, code: "authoring_provider_unavailable", retryable: true }, asked: 2 });
      expect(JSON.stringify(warn.mock.calls)).not.toContain("PRIVATE");
    });

    it("gives a step whose claim was lost no reason, because another worker has it", async () => {
      const lost = new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "The lease was lost.");
      expect((await run("a character", 4_000, lost)).failure).toBe(lost);
      expect(warn.mock.calls.filter(([entry]) => (entry as { event: string }).event === "authoring_route_failed")).toEqual([]);
    });

    it("stores the reason of the story model when neither provider answers", async () => {
      const execute = vi.fn()
        .mockRejectedValueOnce(new PreparedRouteTerminalError("prepared_route_terminal", "invalid_identity", "PRIVATE"))
        .mockRejectedValueOnce(new PreparedRouteTerminalError("prepared_route_deadline_exceeded", "deadline", "PRIVATE"));
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: async () => native } as never, sha256, preparedExecutor: { execute } });
      await expect(dispatch(runtimeStage({ snapshot: { ...frozen, auxiliary: { source: "default_auxiliary", snapshot: frozen } } as never, ...steps["a character"]!(4_000) })))
        .rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_timeout", stage: "character", retryable: true } });
      expect(warn.mock.calls.map(([entry]) => entry)).toMatchObject([{ event: "auxiliary_model_fallback", reason: "invalid_output" }, { event: "authoring_route_failed", code: "authoring_provider_timeout" }]);
      expect(execute).toHaveBeenCalledTimes(2);
    });

    it("stores the reason of the story model when neither model has room", async () => {
      const execute = vi.fn(), auxiliary = { source: "default_auxiliary" as const, snapshot: frozen };
      const dispatch = createRuntimeAuthoringStageDispatcher({ execution: { text: async () => native } as never, sha256, preparedExecutor: { execute } });
      await expect(dispatch(runtimeStage({ snapshot: { ...frozen, auxiliary } as never, ...steps["a character"]!(90_000) })))
        .rejects.toMatchObject({ authoringFailure: { code: "authoring_context_exceeded", stage: "character", retryable: false } });
      expect(warn.mock.calls.map(([entry]) => entry)).toMatchObject([{ event: "auxiliary_model_fallback", reason: "too_large" }, { event: "authoring_budget_exceeded" }]);
      expect(execute).not.toHaveBeenCalled();
    });
  });

  describe("the repair of a full part of a story import", () => {
    const paragraph = (index: number) => `Paragraph ${index} says that the keeper walked the long road to the harbor and counted lamps.`;
    const story = Array.from({ length: 240 }, (_, index) => paragraph(index)).join("\n\n");
    const limits = { contextWindowTokens: 8_192, maxOutputTokens: 1_024 };
    const protocols = { ...snapshot.protocols, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION };
    type Answer = (evidenceId: string) => ProviderResult;
    type Part = ReturnType<typeof planSourceChunks>[number];

    const fact = (evidenceId: string, category = "event") => ({ category, subject: "The keeper", predicate: "counts", value: "The keeper counts the lamps.", provenance: "stated", citations: [{ evidenceId }] });
    const facts = (...items: ReturnType<typeof fact>[]) => providerResult(JSON.stringify({ facts: items }));
    const usable: Answer = (evidenceId) => facts(fact(evidenceId));
    const cutOff: Answer = () => ({ ...providerResult('{"facts":['), outputLimited: true });

    /** The planning and extraction steps of one import, with the answers of the model in their order. */
    async function importer(kind: "legacy" | "native", text = story, size = limits) {
      const source = normalizeSourceDocument("chapter.txt", text, "job-1"), boundaryParagraphId = source.paragraphs.at(-1)!.id;
      const sent: ProviderRequest[] = []; let answers: Answer[] = [];
      const answer = async (request: ProviderRequest) => {
        sent.push(request);
        return answers.shift()!(JSON.parse(request.input).chunk.paragraphSpans[0].evidenceId);
      };
      const legacy = { ...descriptor, ...size, name: "Legacy source", providerRole: "text" as const, providerType: "lmstudio" as const, execute: answer };
      const native = { ...legacy, id: "00000000-0000-4000-8000-000000000051", name: "Native source", providerType: "openrouter" as const, model: "source-model",
        endpointIdentity: "source-endpoint", executionRevision: "source-profile", authorityRevision: "source-authority", textSelection: { kind: "openrouter_preset" as const, slug: "source" },
        execute: async () => { throw new Error("legacy source execution must not run"); } };
      const prompt = (repair: boolean) => buildSourceExtractionPrompt({ instructions: "", sourceText: "", mode: "faithful", chunk: { sourceRange: { start: 0, end: 0 }, paragraphSpans: [] }, repair }).systemPrompt;
      const prepared = kind === "legacy" ? undefined : await prepareAuthoringResponseContractExecution({
        ownerUserId: "owner-1", execution: native, operationPrompts: { sourceExtraction: prompt(false), sourceExtractionRepair: prompt(true) },
        ports: {
          resolvePreset: async () => ({ slug: "source", name: "Source", versionId: "source-v1", version: 1, configHash: "a".repeat(64), config: { models: ["source-model"] }, systemPrompt: "Frozen source preset." }),
          discoverModels: async () => [{ id: "source-model", ...size }]
        }
      });
      const provider = prepared ? native : legacy;
      const dispatch = createRuntimeAuthoringStageDispatcher({
        execution: { text: async () => provider } as never, sha256,
        ...(prepared ? { preparedExecutor: { execute: async (input: any) => {
          // The executor of a preset serializes the request again, and refuses other bytes than the measured ones.
          expect(input.preparedRequest.body).toBe(serializePreparedAuthoringRequest({ execution: native, prepared, operation: input.logicalReservation.operation === "repair" ? "sourceExtractionRepair" : "sourceExtraction", request: input.request }).body);
          return answer(input.request);
        } } } : {})
      });
      const step = (stageKey: string, extra: object = {}) => dispatch(runtimeStage({
        input: { kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" }, name: "chapter.txt", text, mode: "faithful", boundaryParagraphId, instructions: "" },
        snapshot: createAuthoringExecutionSnapshot(provider, {}, protocols, sha256, prepared), stageKey, ...extra
      }));
      return {
        sent,
        async plan() {
          const output = await step("source:plan");
          if (output.kind !== "source_plan") throw new Error("Expected a plan.");
          return output.chunks as Part[];
        },
        extract(chunks: readonly Part[], part: Part, ...replies: Answer[]) {
          sent.length = 0; answers = replies;
          return step(`source:chunk:${part.id}`, { parentOutputs: [{ kind: "source_plan", chunks }] });
        }
      };
    }

    /** A legacy plan as jobs stored it before: a full part has no room for the issues of an unusable answer. */
    function planWithoutRoom(text = story, size = limits) {
      const source = normalizeSourceDocument("chapter.txt", text, "job-1");
      const budget = createRuntimeSourceAuthoringRequestBudget({ ...descriptor, ...size, providerType: "lmstudio" } as never);
      return planSourceChunks({ source, boundaryParagraphId: source.paragraphs.at(-1)!.id, systemPrompt: "", instructions: "", budget: budget.budget, includeChunkCoordinates: true, mode: "faithful",
        renderRequest: (frame) => budget.render(renderSourceExtractionProviderRequest({ ...frame, sourceRange: frame.sourceRange ?? { start: 0, end: 0 }, paragraphSpans: frame.paragraphSpans ?? [], mode: "faithful", issues: [] })) });
    }

    describe.each(["legacy", "native"] as const)("with %s plans", (kind) => {
      it.each<[string, Answer, string]>([
        ["a short answer that is not JSON", () => providerResult("not json"), "Generated source response is not valid JSON."],
        // This answer passes the limit of the native route, and not the lower limit of a story import.
        ["a long answer with one wrong citation", (id) => facts(...Array.from({ length: 14 }, () => fact(id)), fact(`evidence:${"0".repeat(24)}`)), "Generated source citation does not identify a selected source paragraph."],
        ["a longer answer with a fault in each fact", (id) => facts(...Array.from({ length: 25 }, () => fact(id, "weather"))), "Generated content contains an unsupported value."],
        ["an answer that hit the output limit", cutOff, "Generated source output was truncated before completion."]
      ])("repairs %s in the same try", async (_name, unusable, message) => {
        const { sent, plan, extract } = await importer(kind), chunks = await plan();
        expect(chunks.length).toBeGreaterThan(2);
        for (const part of chunks) {
          expect(await extract(chunks, part, unusable, usable)).toMatchObject({ kind: "source_extraction", facts: [{ value: "The keeper counts the lamps." }] });
          expect(sent).toHaveLength(2);
          expect(JSON.parse(sent[1]!.recoveryInput!).issues[0]).toMatchObject({ message });
        }
      });

      it("still splits a full part when its repair hits the output limit as well", async () => {
        const { sent, plan, extract } = await importer(kind), chunks = await plan();
        await expect(extract(chunks, chunks[0]!, cutOff, cutOff)).rejects.toMatchObject({ code: "source_split_needed", chunkId: chunks[0]!.id });
        expect(sent).toHaveLength(2);
      });

      it("keeps a short story in one part", async () => {
        const text = [0, 1, 2].map(paragraph).join("\n\n");
        expect(await (await importer(kind, text)).plan()).toMatchObject([{ id: "source-chunk:0", sourceRange: { start: 0, end: text.length } }]);
      });
    });

    it("goes on with a plan that was stored before, and names the fault when a part has no room for a repair", async () => {
      const chunks = planWithoutRoom(), { extract } = await importer("legacy"), seen = new Set<string>();
      for (const part of chunks) {
        expect(await extract(chunks, part, usable)).toMatchObject({ kind: "source_extraction" });
        seen.add(await extract(chunks, part, () => providerResult("not json"), usable).then((output) => output.kind, (error) => `${error.authoringFailure.code} ${error.authoringFailure.retryable}`));
      }
      expect([...seen].sort()).toEqual(["invalid_authoring_output true", "source_extraction"]);
    });

    it("does not refuse a story that needs the room of the repair for its text", async () => {
      // One paragraph in 200 parts leaves about five characters for each, which is less than an issue needs.
      const text = "a".repeat(1_000), size = (contextWindowTokens: number) => ({ ...limits, contextWindowTokens });
      const fits = (contextWindowTokens: number) => { try { return planWithoutRoom(text, size(contextWindowTokens)).length <= 200; } catch { return false; } };
      let low = 2_000, high = limits.contextWindowTokens;
      while (high - low > 1) { const middle = Math.floor((low + high) / 2); if (fits(middle)) high = middle; else low = middle; }

      expect(await (await importer("legacy", text, size(high))).plan()).toEqual(planWithoutRoom(text, size(high)));
      await expect((await importer("legacy", text, size(low))).plan()).rejects.toMatchObject({ authoringFailure: { code: "source_requires_larger_context" } });
    });
  });

  it("forwards the durable claim from a source chunk stage before extraction can accept output", async () => {
    const source = normalizeSourceDocument("chapter.txt", "Iris fastened her blue coat.", "job-1");
    const chunk = planSourceChunks({
      source,
      boundaryParagraphId: source.paragraphs[0]!.id,
      systemPrompt: "Extract cited source facts.",
      instructions: "",
      budget: { contextWindowTokens: descriptor.contextWindowTokens, maxOutputTokens: descriptor.maxOutputTokens, countTokens: (value) => new TextEncoder().encode(value).length }
    })[0]!;
    const execute = vi.fn(async () => providerResult(JSON.stringify({ facts: [] })));
    const currentClaim = vi.fn(async () => false);
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, providerType: "lmstudio" as const, execute }) } as never,
      sha256
    });

    await expect(dispatch(runtimeStage({
      input: {
        kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" },
        name: "chapter.txt", text: source.text, mode: "faithful", boundaryParagraphId: source.paragraphs[0]!.id, instructions: ""
      },
      snapshot: { ...snapshot, protocols: { ...snapshot.protocols, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION } },
      stageKey: `source:chunk:${chunk.id}`,
      parentOutputs: [{ kind: "source_plan", chunks: [{
        ...chunk,
        sourceRange: { ...chunk.sourceRange },
        spans: chunk.spans.map((span) => ({ ...span }))
      }] }],
      jobId: "job-1",
      currentClaim
    }))).rejects.toMatchObject({ authoringFailure: { code: "authoring_cancelled", stage: "source", retryable: false } });

    expect(currentClaim).toHaveBeenCalledOnce();
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(["source-extraction-v2-absolute-code-points", "source-extraction-v3-quote-anchor", "source-extraction-v4-labelled-paragraphs", "source-extraction-v5-contiguous-quotes"])("does not send a resumed source chunk with older protocol %s to the provider", async (sourceProtocol) => {
    const source = normalizeSourceDocument("chapter.txt", "Iris fastened her blue coat.", "job-1");
    const chunk = planSourceChunks({
      source,
      boundaryParagraphId: source.paragraphs[0]!.id,
      systemPrompt: "Extract cited source facts.",
      instructions: "",
      budget: { contextWindowTokens: descriptor.contextWindowTokens, maxOutputTokens: descriptor.maxOutputTokens, countTokens: (value) => new TextEncoder().encode(value).length }
    })[0]!;
    const execute = vi.fn(async () => providerResult(JSON.stringify({ facts: [] })));
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, providerType: "lmstudio" as const, execute }) } as never,
      sha256
    });

    await expect(dispatch(runtimeStage({
      input: {
        kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" },
        name: "chapter.txt", text: source.text, mode: "faithful", boundaryParagraphId: source.paragraphs[0]!.id, instructions: ""
      },
      snapshot: { ...snapshot, protocols: { ...snapshot.protocols, source: sourceProtocol } },
      stageKey: `source:chunk:${chunk.id}`,
      parentOutputs: [{ kind: "source_plan", chunks: [{
        ...chunk,
        sourceRange: { ...chunk.sourceRange },
        spans: chunk.spans.map((span) => ({ ...span }))
      }] }],
      jobId: "job-1"
    }))).rejects.toMatchObject({ authoringFailure: { code: "source_evidence_invalid", stage: "source", retryable: false } });

    expect(execute).not.toHaveBeenCalled();
  });

  it("does not send a resumed source-world stage with an older closed-mapping protocol to the provider", async () => {
    const source = normalizeSourceDocument("chapter.txt", "Iris wears a blue coat.", "job-1");
    const iris = {
      id: "source-fact:iris", kind: "character" as const, subject: "Iris", predicate: "clothing", value: "blue coat", provenance: "stated" as const,
      citations: [{ sourceId: source.id, paragraphId: "paragraph:0", start: 0, end: source.paragraphs[0]!.end, quote: source.text }]
    };
    const execute = vi.fn(async () => providerResult(JSON.stringify({ fields: [], characterFields: [] })));
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, execute }) } as never,
      sha256
    });

    await expect(dispatch(runtimeStage({
      input: { kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" }, name: "chapter.txt", text: source.text, mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" },
      snapshot: { ...snapshot, protocols: { ...snapshot.protocols, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: "source-world-v1" } },
      stageKey: "source:synthesis",
      sourceSelection: { source, boundaryParagraphId: "paragraph:0", acceptedFacts: [iris], selectedCharacterFactIds: [iris.id], characterIdentityGroups: [{ representativeFactId: iris.id, factIds: [iris.id] }], mode: "faithful", reviewGeneration: 1 }
    }))).rejects.toMatchObject({ authoringFailure: { code: "source_evidence_invalid", stage: "source", retryable: false } });

    expect(execute).not.toHaveBeenCalled();
  });

  it("runs a selected source character stage over the complete reviewed selection", async () => {
    const source = normalizeSourceDocument("chapter.txt", "Iris wears a blue coat.", "job-1");
    const iris = {
      id: "source-fact:iris", kind: "character" as const, subject: "Iris", predicate: "clothing", value: "blue coat", provenance: "stated" as const,
      citations: [{ sourceId: source.id, paragraphId: "paragraph:0", start: 0, end: 23, quote: source.text }]
    };
    let requestInput: unknown;
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, execute: async (request: { input: string }) => {
        requestInput = JSON.parse(request.input);
        return providerResult(JSON.stringify({ fields: [], characterFields: [{ selectedCharacterFactId: iris.id, fields: [{ path: "profile.appearance.clothing", value: "blue coat", supportingFactIds: [iris.id] }] }] }));
      } }) } as never,
      sha256
    });

    const output = await dispatch(runtimeStage({
      input: { kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" }, name: "chapter.txt", text: source.text, mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "Use reviewed facts." },
      snapshot: { ...snapshot, protocols: { ...snapshot.protocols, source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION } },
      stageKey: `source:character:${iris.id}`,
      sourceSelection: { source, boundaryParagraphId: "paragraph:0", acceptedFacts: [iris], selectedCharacterFactIds: [iris.id], characterIdentityGroups: [{ representativeFactId: iris.id, factIds: [iris.id] }], mode: "faithful", reviewGeneration: 3 }
    }));

    expect(requestInput).toMatchObject({ acceptedFacts: [expect.objectContaining({ id: iris.id })], selectedCharacterFactIds: [iris.id], reviewGeneration: 3 });
    expect(output).toMatchObject({ kind: "source_world", proposal: { world: { title: "chapter.txt" }, playableCharacters: [expect.objectContaining({ name: "Iris", profile: expect.objectContaining({ appearance: expect.objectContaining({ clothing: "blue coat", apparentAge: "" }) }) })] } });
  });

  it.each([
    ["preset", "faithful", "extraction"], ["preset", "expand", "extraction"],
    ["preset", "faithful", "synthesis"], ["preset", "expand", "synthesis"],
    ["preset", "faithful", "character"], ["preset", "expand", "character"],
    ["model", "faithful", "extraction"], ["model", "expand", "extraction"],
    ["model", "faithful", "synthesis"], ["model", "expand", "synthesis"],
    ["model", "faithful", "character"], ["model", "expand", "character"]
  ] as const)("dispatches bound %s %s source %s initial and repair contracts through the actual stage caller", async (routeKind, mode, consumer) => {
    const source = normalizeSourceDocument("chapter.txt", "Iris wears a blue coat.", `job-${mode}-${consumer}`);
    const iris = {
      id: "source-fact:iris", kind: "character" as const, subject: "Iris", predicate: "clothing", value: "blue coat", provenance: "stated" as const,
      citations: [{ sourceId: source.id, paragraphId: source.paragraphs[0]!.id, start: 0, end: source.paragraphs[0]!.end, quote: source.text }]
    };
    const selection = {
      source, boundaryParagraphId: source.paragraphs[0]!.id, acceptedFacts: [iris], selectedCharacterFactIds: [iris.id],
      characterIdentityGroups: [{ representativeFactId: iris.id, factIds: [iris.id] }], mode, reviewGeneration: 3
    };
    const extractionPrompt = (repair: boolean) => buildSourceExtractionPrompt({
      instructions: "", sourceText: "", mode,
      chunk: { sourceRange: { start: 0, end: 0 }, paragraphSpans: [] }, repair
    }).systemPrompt;
    const worldPrompt = (repair: boolean) => buildSourceWorldPrompt({
      instructions: "", reviewGeneration: 0,
      selection: { source: { id: "snapshot", name: "snapshot", sha256: "0".repeat(64) }, boundaryParagraphId: "snapshot", acceptedFacts: [], selectedCharacterFactIds: [], characterIdentityGroups: [], mode },
      repair
    }).systemPrompt;
    const initialOperation = consumer === "extraction" ? "sourceExtraction" : consumer === "synthesis" ? "sourceSynthesis" : "sourceCharacter";
    const repairOperation = consumer === "extraction" ? "sourceExtractionRepair" : consumer === "synthesis" ? "sourceSynthesisRepair" : "sourceCharacterRepair";
    const initialPrompt = consumer === "extraction" ? extractionPrompt(false) : worldPrompt(false);
    const repairPrompt = consumer === "extraction" ? extractionPrompt(true) : worldPrompt(true);
    const nativeProvider = {
      ...descriptor, id: "00000000-0000-4000-8000-000000000031", name: "Native source", providerRole: "text" as const,
      providerType: "openrouter" as const, model: "source-model", endpointIdentity: "source-endpoint", executionRevision: "ordinary-source",
      authorityRevision: "authority-source", textSelection: routeKind === "preset" ? { kind: "openrouter_preset" as const, slug: "source" } : { kind: "model" as const, modelId: "source-model" },
      execute: async () => { throw new Error("legacy source execution must not run"); }
    };
    const schemaOperation = consumer === "extraction" ? "source_extraction" : consumer === "synthesis" ? "source_synthesis" : "source_character";
    const verification: SchemaVerificationV2 = {
      version: 2, providerType: "openrouter", endpointIdentity: "source-endpoint", model: "source-model",
      routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2",
      operation: schemaOperation, schemaHash: getProviderOutputSchemaV2(schemaOperation).schemaHash,
      streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z",
      providerRoutingSlugs: [], nativeOpenTrackerObjects: true
    };
    const resolvePreset = vi.fn(async () => ({ slug: "source", name: "Source", versionId: "source-v1", version: 1, configHash: "a".repeat(64), config: { models: ["source-model"] }, systemPrompt: "Frozen source preset." }));
    const prepared = await prepareAuthoringResponseContractExecution({
      ownerUserId: "owner-1", execution: nativeProvider,
      operationPrompts: { [initialOperation]: initialPrompt, [repairOperation]: repairPrompt },
      ports: {
        resolvePreset,
        discoverModels: async () => [{ id: "source-model", contextWindowTokens: 8192, maxOutputTokens: 1024,
          ...(routeKind === "model" ? { responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } } : {}) }]
      },
      ...(routeKind === "model" ? { responseFormatCapabilities: createProviderResponseFormatCapabilities({ records: [verification], now: () => Date.parse("2026-09-20T00:00:00.000Z") }) } : {})
    });
    const fullSnapshot = createAuthoringExecutionSnapshot(nativeProvider, {}, {
      source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION
    }, sha256, prepared);
    const chunk = planSourceChunks({
      source, boundaryParagraphId: source.paragraphs[0]!.id, systemPrompt: initialPrompt, instructions: "Use reviewed facts.",
      budget: { contextWindowTokens: descriptor.contextWindowTokens, maxOutputTokens: descriptor.maxOutputTokens, countTokens: (value) => new TextEncoder().encode(value).length }
    })[0]!;
    const calls: any[] = [];
    const preparedExecutor = vi.fn(async (input: any) => {
      calls.push(input);
      if (calls.length === 1) return providerResult("not json");
      if (consumer === "extraction") return providerResult(JSON.stringify({ facts: [] }));
      if (consumer === "synthesis") return providerResult(JSON.stringify({ fields: [], characterFields: [] }));
      return providerResult(JSON.stringify({ fields: [], characterFields: [{ selectedCharacterFactId: iris.id, fields: [{ path: "profile.appearance.clothing", value: "blue coat", supportingFactIds: [iris.id] }] }] }));
    });
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => nativeProvider } as never, sha256, preparedExecutor: { execute: preparedExecutor }
    });
    const stageKey = consumer === "extraction" ? `source:chunk:${chunk.id}` : consumer === "synthesis" ? "source:synthesis" : `source:character:${iris.id}`;
    const output = await dispatch(runtimeStage({
      input: { kind: "story_source", idempotencyKey: `source-${mode}-${consumer}`, target: { kind: "new_world" }, name: source.name, text: source.text, mode, boundaryParagraphId: source.paragraphs[0]!.id, instructions: "Use reviewed facts." },
      snapshot: fullSnapshot, stageKey,
      ...(consumer === "extraction" ? { parentOutputs: [{ kind: "source_plan", chunks: [{ ...chunk, sourceRange: { ...chunk.sourceRange }, spans: chunk.spans.map((span) => ({ ...span })) }] }] } : { sourceSelection: selection }),
      jobId: `job-${mode}-${consumer}`,
      stageId: `stage-${mode}-${consumer}`,
      jobGeneration: 7,
      stageGeneration: 11,
      leaseToken: `lease-${mode}-${consumer}`
    }));
    expect(output.kind).toBe(consumer === "extraction" ? "source_extraction" : "source_world");
    expect(calls.map((call) => call.operation)).toEqual([
      consumer === "extraction" ? "source_extraction" : consumer === "synthesis" ? "source_synthesis" : "source_character",
      consumer === "extraction" ? "source_extraction_repair" : consumer === "synthesis" ? "source_synthesis_repair" : "source_character_repair"
    ]);
    expect(calls.map((call) => call.invocationKey)).toEqual([
      `${consumer === "extraction" ? "source_extraction" : consumer === "synthesis" ? "source_synthesis" : "source_character"}:nonstream`,
      `${consumer === "extraction" ? "source_extraction" : consumer === "synthesis" ? "source_synthesis" : "source_character"}:nonstream`
    ]);
    expect(calls.map((call) => call.logicalReservation)).toEqual([
      {
        kind: "authoring", ownerUserId: "owner-1", jobId: `job-${mode}-${consumer}`,
        stageId: `stage-${mode}-${consumer}`, jobGeneration: 7, stageGeneration: 11,
        leaseToken: `lease-${mode}-${consumer}`, operation: "initial"
      },
      {
        kind: "authoring", ownerUserId: "owner-1", jobId: `job-${mode}-${consumer}`,
        stageId: `stage-${mode}-${consumer}`, jobGeneration: 7, stageGeneration: 11,
        leaseToken: `lease-${mode}-${consumer}`, operation: "repair"
      }
    ]);
    for (const [index, call] of calls.entries()) {
      const body = JSON.parse(call.preparedRequest.body);
      expect(body.response_format.json_schema.name).toBe(getProviderOutputSchemaV2(schemaOperation).name);
      expect(body.messages[0].content).toBe(index === 0 ? prepared.plans[initialOperation]!.prompt : prepared.plans[repairOperation]!.prompt);
      expect(body.messages.filter((message: any) => message.content === (index === 0 ? prepared.plans[initialOperation]!.prompt : prepared.plans[repairOperation]!.prompt))).toHaveLength(1);
      expect(call.preparedRequest.budgetAudit).toMatchObject({ countMode: "estimated", outputReserveTokens: 1024 });
      expect(call.frozenResponseContracts.contracts[`${schemaOperation}:nonstream`].admission.basis).toBe(routeKind === "model" ? "model_verified" : "preset_trusted");
    }
    expect(resolvePreset).toHaveBeenCalledTimes(routeKind === "preset" ? 1 : 0);
  });

  it.each(["synthesis", "character"] as const)("reclaims historical v2 source %s initial and repair plans through the actual caller", async (consumer) => {
    const source = normalizeSourceDocument("chapter.txt", "Iris wears a blue coat.", "legacy-" + consumer);
    const iris = {
      id: "source-fact:iris", kind: "character" as const, subject: "Iris", predicate: "clothing", value: "blue coat", provenance: "stated" as const,
      citations: [{ sourceId: source.id, paragraphId: source.paragraphs[0]!.id, start: 0, end: source.paragraphs[0]!.end, quote: source.text }]
    };
    const legacyProvider = {
      ...descriptor, id: "00000000-0000-4000-8000-000000000041", name: "Legacy source", providerRole: "text" as const,
      providerType: "openrouter" as const, model: "legacy-source-model", endpointIdentity: "legacy-source-endpoint",
      executionRevision: "legacy-source-profile", authorityRevision: "legacy-source-authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "legacy-source" },
      execute: async () => { throw new Error("legacy provider execute must not run"); }
    };
    const prepared = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution: legacyProvider,
      operationPrompts: { sourceWorld: "Frozen legacy source prompt.", sourceWorldRepair: "Frozen legacy source repair prompt." },
      ports: {
        resolvePreset: async () => ({ slug: "legacy-source", name: "Legacy source", versionId: "legacy-v1", version: 1, configHash: "b".repeat(64), config: { models: ["legacy-source-model"] }, systemPrompt: "Legacy source preset." }),
        discoverModels: async () => [{ id: "legacy-source-model", contextWindowTokens: 8192, maxOutputTokens: 1024 }]
      }
    });
    const legacySnapshot = createAuthoringExecutionSnapshot(legacyProvider, {}, {
      source: SOURCE_EXTRACTION_PROMPT_PROTOCOL_VERSION, sourceWorld: SOURCE_WORLD_PROMPT_PROTOCOL_VERSION
    }, sha256, prepared.plans as never);
    expect(legacySnapshot).toMatchObject({ version: 2, textExecutionPlans: { sourceWorld: {}, sourceWorldRepair: {} } });
    const calls: any[] = [];
    const preparedExecutor = vi.fn(async (input: any) => {
      calls.push(input);
      if (calls.length === 1) return providerResult("not json");
      return consumer === "synthesis"
        ? providerResult(JSON.stringify({ fields: [], characterFields: [] }))
        : providerResult(JSON.stringify({ fields: [], characterFields: [{ selectedCharacterFactId: iris.id, fields: [{ path: "profile.appearance.clothing", value: "blue coat", supportingFactIds: [iris.id] }] }] }));
    });
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => legacyProvider } as never, sha256,
      preparedExecutor: { execute: preparedExecutor }
    });
    const output = await dispatch(runtimeStage({
      input: { kind: "story_source", idempotencyKey: "legacy-" + consumer, target: { kind: "new_world" }, name: source.name, text: source.text, mode: "faithful", boundaryParagraphId: source.paragraphs[0]!.id, instructions: "" },
      snapshot: legacySnapshot,
      stageKey: consumer === "synthesis" ? "source:synthesis" : "source:character:" + iris.id,
      sourceSelection: {
        source, boundaryParagraphId: source.paragraphs[0]!.id, acceptedFacts: [iris], selectedCharacterFactIds: [iris.id],
        characterIdentityGroups: [{ representativeFactId: iris.id, factIds: [iris.id] }], mode: "faithful", reviewGeneration: 1
      },
      jobId: "legacy-" + consumer
    }));
    expect(output.kind).toBe("source_world");
    expect(calls.map((call) => call.operation)).toEqual(["sourceWorld", "sourceWorldRepair"]);
    expect(calls.map((call) => call.request.systemPrompt)).toEqual([
      prepared.plans.sourceWorld!.prompt, prepared.plans.sourceWorldRepair!.prompt
    ]);
  });

  it("reclaims a historical v2 standalone repair through its single frozen operation plan", async () => {
    const legacyProvider = {
      ...descriptor, id: "00000000-0000-4000-8000-000000000042", name: "Legacy standalone", providerRole: "text" as const,
      providerType: "openrouter" as const, endpointIdentity: "legacy-character-endpoint",
      executionRevision: "legacy-character-profile", authorityRevision: "legacy-character-authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "legacy-character" },
      execute: async () => { throw new Error("legacy provider execute must not run"); }
    };
    const prepared = await prepareAuthoringTextExecution({
      ownerUserId: "owner-1", execution: legacyProvider,
      operationPrompts: { standaloneCharacter: "Frozen legacy standalone prompt." },
      ports: {
        resolvePreset: async () => ({ slug: "legacy-character", name: "Legacy character", versionId: "legacy-v1", version: 1, configHash: "c".repeat(64), config: { models: ["model-pinned"] }, systemPrompt: "Legacy standalone preset." }),
        discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024 }]
      }
    });
    const legacySnapshot = createAuthoringExecutionSnapshot(legacyProvider, {}, { character: CHARACTER_AUTHORING_PROMPT_PROTOCOL_VERSION }, sha256, prepared.plans as never);
    const calls: any[] = [];
    const preparedExecutor = vi.fn(async (input: any) => {
      calls.push(input);
      return calls.length === 1 ? providerResult("not json") : providerResult(JSON.stringify(characterContent()));
    });
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => legacyProvider } as never, sha256,
      preparedExecutor: { execute: preparedExecutor }
    });
    await expect(dispatch(runtimeStage({ snapshot: legacySnapshot }))).resolves.toMatchObject({ kind: "character", character: { name: "Iris" } });
    expect(calls.map((call) => call.operation)).toEqual(["standaloneCharacter", "standaloneCharacter"]);
    expect(calls.map((call) => call.request.systemPrompt)).toEqual([
      prepared.plans.standaloneCharacter!.prompt, prepared.plans.standaloneCharacter!.prompt
    ]);
  });

  it.each(["whole-unused-invocation", "unused-repair-half"] as const)("rejects v3 closure tampering before actual dispatch: %s", async (tamper) => {
    const provider = {
      ...descriptor, id: "00000000-0000-4000-8000-000000000043", name: "Closure provider", providerRole: "text" as const,
      providerType: "openrouter" as const, endpointIdentity: "closure-endpoint",
      executionRevision: "closure-profile", authorityRevision: "closure-authority",
      textSelection: { kind: "openrouter_preset" as const, slug: "closure" },
      execute: async () => { throw new Error("legacy execution must not run"); }
    };
    const prepared = await prepareAuthoringResponseContractExecution({
      ownerUserId: "owner-1", execution: provider,
      operationPrompts: {
        standaloneCharacter: "Create the character.", standaloneCharacterRepair: "Repair the character.",
        organizer: "Organize the character.", organizerRepair: "Repair the organization."
      },
      ports: {
        resolvePreset: async () => ({ slug: "closure", name: "Closure", versionId: "closure-v1", version: 1, configHash: "d".repeat(64), config: { models: ["model-pinned"] }, systemPrompt: "Closure preset." }),
        discoverModels: async () => [{ id: "model-pinned", contextWindowTokens: 8192, maxOutputTokens: 1024 }]
      }
    });
    const fullSnapshot = createAuthoringExecutionSnapshot(provider, {}, { character: CHARACTER_AUTHORING_PROMPT_PROTOCOL_VERSION }, sha256, prepared);
    const tampered = structuredClone(fullSnapshot) as any;
    const removed = tamper === "whole-unused-invocation" ? ["organizer", "organizerRepair"] : ["organizerRepair"];
    for (const operation of removed) {
      delete tampered.textExecutionPlans[operation];
      delete tampered.trustedOperationPrompts[operation];
    }
    const execute = vi.fn(async () => providerResult(JSON.stringify(characterContent())));
    const text = vi.fn(async () => provider);
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text } as never, sha256, preparedExecutor: { execute }
    });
    await expect(dispatch(runtimeStage({ snapshot: tampered }))).rejects.toThrow(/closure|incomplete/i);
    expect(text).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(["source:plan", "source:chunk:source-chunk:0"])("classifies an unavailable resumed %s provider as a source failure", async (stageKey) => {
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => { throw new Error("pinned provider unavailable"); } } as never,
      sha256
    });

    await expect(dispatch(runtimeStage({
      input: {
        kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" },
        name: "chapter.txt", text: "A chapter.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: ""
      },
      stageKey
    }))).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable", stage: "source", retryable: true } });
  });

  it.each(["source:plan", "source:chunk:source-chunk:0"])("classifies resumed %s provider snapshot drift as a source failure", async (stageKey) => {
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, contextWindowTokens: 4096, execute: async () => providerResult(JSON.stringify({ facts: [] })) }) } as never,
      sha256
    });

    await expect(dispatch(runtimeStage({
      input: {
        kind: "story_source", idempotencyKey: "source-key", target: { kind: "new_world" },
        name: "chapter.txt", text: "A chapter.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: ""
      },
      stageKey
    }))).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable", stage: "source", retryable: true } });
  });

  it("turns deleted or disabled pinned provider loads into a recoverable safe failure", async () => {
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => { throw Object.assign(new Error("disabled provider"), { statusCode: 404 }); } } as never,
      sha256
    });
    await expect(dispatch(runtimeStage())).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable", retryable: true } });
  });

  it.each([
    { model: "different-model" }, { temperature: 0.1 }, { endpointIdentity: "changed-endpoint" },
    { contextWindowTokens: 16384 }, { maxOutputTokens: 4096 }, { requestTimeoutMs: 5000 },
    { configuration: { httpReferer: "https://changed.test" } }
  ])("rejects incompatible execution configuration before provider calls: %j", async (change) => {
    let calls = 0;
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, ...change, execute: async () => { calls += 1; return providerResult(JSON.stringify(characterContent())); } }) } as never,
      sha256
    });
    await expect(dispatch(runtimeStage())).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable", retryable: true } });
    expect(calls).toBe(0);
  });

  it("stops compatible JSON character retries when the provider switches to a required schema", async () => {
    const provider = { ...descriptor, providerType: "openai_compatible", configuration: { textResponseFormatPolicy: "auto" } };
    const pinned = createAuthoringExecutionSnapshot(provider, snapshot.prompts, { ...snapshot.protocols, characterResponse: "compatible-json-v1" }, sha256);
    const execute = vi.fn();
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...provider, configuration: { textResponseFormatPolicy: "required" }, execute }) } as never,
      sha256
    });
    await expect(dispatch(runtimeStage({ snapshot: pinned }))).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable" } });
    expect(execute).not.toHaveBeenCalled();
  });

  it("keeps the request overrides of a queued plain JSON job, and leaves an older job as it was", async () => {
    const configuration = { textResponseFormatPolicy: "legacy", textExecutionOverrides: { parameters: { temperature: 0.1, max_tokens: 300 }, conservativeContextWindowTokens: 6000 } };
    const provider = { ...descriptor, providerRole: "text", providerType: "openai_compatible", configuration }, protocols = { ...snapshot.protocols, characterResponse: "compatible-json-v1" };
    const execute = vi.fn().mockResolvedValue(providerResult(JSON.stringify(characterContent())));
    const run = (pinned: AuthoringExecutionSnapshot, own: Record<string, unknown> = configuration, stage: object = {}) =>
      createRuntimeAuthoringStageDispatcher({ execution: { text: vi.fn(async () => ({ ...provider, configuration: own, execute })) } as never, sha256 })(runtimeStage({ snapshot: pinned, ...stage }));
    const older = createAuthoringExecutionSnapshot(provider, snapshot.prompts, protocols, sha256);
    await run(older); expect(execute.mock.calls[0]![1]).toBeUndefined();
    const current = createAuthoringExecutionSnapshot(withTextExecutionOverrides(provider as never), snapshot.prompts, { ...protocols, textOverrides: "plain-text-overrides-v1" }, sha256);
    expect(current).toMatchObject({ contextWindowTokens: 6000, maxOutputTokens: 300 });
    await run(current); expect(execute.mock.calls[1]![1]).toEqual({ maxOutputTokens: 300, temperature: 0.1 });
    // Other overrides since then are a changed setting, as any other.
    await expect(run(current, { textResponseFormatPolicy: "legacy" })).rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable" } }); expect(execute).toHaveBeenCalledTimes(2);
    // The window that the profile asks for is a limit like that of a route: the job stores why it stopped, and does not hang.
    await expect(run(current, configuration, { input: { ...runtimeStage().input, prompt: "The keeper counts lamps. ".repeat(2_000) } }))
      .rejects.toMatchObject({ authoringFailure: { code: "authoring_context_exceeded", stage: "character", retryable: false } }); expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each(["world", "character"])("rejects an incompatible pinned %s prompt protocol before provider calls", async (protocol) => {
    let calls = 0;
    const dispatch = createRuntimeAuthoringStageDispatcher({
      execution: { text: async () => ({ ...descriptor, execute: async () => { calls += 1; return providerResult(JSON.stringify(characterContent())); } }) } as never,
      sha256
    });
    await expect(dispatch(runtimeStage({ snapshot: { ...snapshot, protocols: { ...snapshot.protocols, [protocol]: "obsolete-protocol" } } })))
      .rejects.toMatchObject({ authoringFailure: { code: "authoring_provider_unavailable", retryable: true } });
    expect(calls).toBe(0);
  });
});
