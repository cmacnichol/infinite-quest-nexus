import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { getProviderOutputSchemaV2, type SchemaVerificationV2 } from "@infinite-quest/contracts";
import { bindFrozenResponseContractInvocationV2 } from "../../packages/contracts/src/generation-response-contract.js";
import { estimatedInputSafetyAllowanceTokens } from "../../packages/story-engine/src/provider-request.js";
import { estimateStoryTokens } from "../../packages/story-engine/src/token-estimate.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { prepareDirectAuthoringTextExecution, prepareDirectAuthoringWork, UnverifiedAuthoringModelError } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import type { ProviderResult } from "../../packages/story-engine/src/providers.js";
import { nativeTextPlans, nativeTextProfile, type StructuredOutput } from "../helpers/native-text-plans.js";

const PROFILE_ID = "11111111-1111-4111-8111-111111111111";
const ENDPOINT_ID = "endpoint-identity";
const MODEL_ID = "openai/test-model";
const REGISTRY_DIGEST = createHash("sha256").update("direct-authoring-verifications").digest("hex");
const CONFIGURATION = { providerRouting: { only: ["openai"] } };
const ROUTE_CONFIG_HASH = capabilityRouteConfigHash(CONFIGURATION);
const ADVERTISEMENT = {
  supportedParameters: ["response_format", "structured_outputs"],
  discoveredAt: "2026-09-20T00:00:00.000Z"
} as const;

const operationCases = [
  ["worldOutline", "world_outline", "world_outline", "infinite_quest_world_outline_v1"],
  ["worldOutlineRepair", "world_outline_repair", "world_outline", "infinite_quest_world_outline_v1"],
  ["seedCharacter", "world_seed_character", "world_seed_character", "infinite_quest_world_seed_character_v1"],
  ["seedCharacterRepair", "world_seed_character_repair", "world_seed_character", "infinite_quest_world_seed_character_v1"],
  ["standaloneCharacter", "standalone_character", "standalone_character", "infinite_quest_standalone_character_v1"],
  ["standaloneCharacterRepair", "standalone_character_repair", "standalone_character", "infinite_quest_standalone_character_v1"],
  ["organizer", "character_organizer", "character_organizer", "infinite_quest_character_organizer_v1"],
  ["organizerRepair", "character_organizer_repair", "character_organizer", "infinite_quest_character_organizer_v1"]
] as const;

function providerResult(): ProviderResult {
  return {
    content: "{}", responseId: "response", finishReason: "stop", outputLimited: false,
    modelInstanceId: MODEL_ID, usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    reportedCost: null, rawMetadata: {}
  };
}

function execution(selection: { kind: "model"; modelId: string } | { kind: "openrouter_preset"; slug: string } | undefined,
  limits: Readonly<{ contextWindowTokens: number; maxOutputTokens: number }> = { contextWindowTokens: 16_384, maxOutputTokens: 2_048 }) {
  return {
    id: PROFILE_ID, name: "Text", providerRole: "text" as const, providerType: "openrouter" as const,
    model: MODEL_ID, ...limits, temperature: 0.4,
    requestTimeoutMs: 30_000, endpointIdentity: ENDPOINT_ID, configuration: CONFIGURATION,
    executionRevision: "profile-revision", authorityRevision: "authority-revision",
    ...(selection === undefined ? {} : { textSelection: selection }),
    execute: vi.fn(async () => { throw new Error("legacy execution must not run"); })
  };
}

function verification(operation: Parameters<typeof getProviderOutputSchemaV2>[0]): SchemaVerificationV2 {
  return {
    version: 2, providerType: "openrouter", endpointIdentity: ENDPOINT_ID, model: MODEL_ID,
    routeConfigHash: ROUTE_CONFIG_HASH, adapterProtocol: "text-schema-adapter-v2", operation,
    schemaHash: getProviderOutputSchemaV2(operation).schemaHash, streaming: false,
    verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z",
    providerRoutingSlugs: ["openai"], nativeOpenTrackerObjects: true
  };
}

function directCapabilities() {
  return createProviderResponseFormatCapabilities({
    records: [...new Set(operationCases.map(([, , schemaOperation]) => schemaOperation))].map(verification),
    registryDigest: REGISTRY_DIGEST,
    now: () => Date.parse("2026-09-20T00:00:00.000Z")
  });
}

function operationPrompts() {
  return Object.fromEntries(operationCases.map(([operation]) => [operation, `Operation prompt for ${operation}.`]));
}

function discoveryPorts(preset = false,
  limits: Readonly<{ contextWindowTokens: number; maxOutputTokens: number }> = { contextWindowTokens: 16_384, maxOutputTokens: 2_048 }) {
  return {
    resolvePreset: vi.fn(async () => ({
      slug: "authoring", name: "Authoring", versionId: "preset-v1", version: 1,
      configHash: "a".repeat(64), config: { models: [MODEL_ID] }, systemPrompt: "Preset instructions."
    })),
    discoverModels: vi.fn(async () => [{
      id: MODEL_ID, ...limits,
      ...(preset ? {} : { responseFormatAdvertisement: ADVERTISEMENT })
    }])
  };
}

describe("direct authoring v2 response contracts", () => {
  it("rejects a preset when native preparation is unavailable, including an explicit alias override", async () => {
    const provider = execution({ kind: "openrouter_preset", slug: "authoring" });
    await expect(prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: provider, operationPrompts: { organizer: "Organize." }
    })).rejects.toMatchObject({ code: "native_text_execution_unavailable" });
    await expect(prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: execution(undefined),
      selectionOverride: { kind: "openrouter_preset", slug: "authoring" },
      operationPrompts: { organizer: "Organize." }
    })).rejects.toMatchObject({ code: "native_text_execution_unavailable" });
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it("reports a finite native-unavailable conflict when the executor is absent despite admission", async () => {
    const provider = execution({ kind: "openrouter_preset", slug: "authoring" });
    await expect(prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: provider, operationPrompts: { organizer: "Organize." },
      options: { nativePresetPlansEnabled: true, ports: discoveryPorts() }
    })).rejects.toMatchObject({ code: "native_text_execution_unavailable", statusCode: 409 });
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["inherited concrete Model", undefined],
    ["explicit concrete Model", { kind: "model" as const, modelId: MODEL_ID }]
  ])("requires exact schemas for every %s operation and passes the canonical body unchanged", async (_label, selectionOverride) => {
    const execute = vi.fn(async (_input: unknown) => providerResult());
    const provider = execution(selectionOverride === undefined ? undefined : { kind: "openrouter_preset", slug: "ignored" });
    const ports = discoveryPorts();
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: provider, operationPrompts: operationPrompts(),
      ...(selectionOverride === undefined ? {} : { selectionOverride }),
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports, responseFormatCapabilities: directCapabilities()
      } as never
    });

    expect(prepared).not.toBeNull();
    for (const [operation, semanticOperation, schemaOperation, schemaName] of operationCases) {
      await prepared!.execute({ operation, request: { systemPrompt: "untrusted", input: `input:${operation}`, responseFormatFallback: "forbid" } });
      const invocation = execute.mock.calls.at(-1)![0] as any;
      const body = JSON.parse(invocation.preparedRequest.body);
      expect(invocation.operation).toBe(semanticOperation);
      expect(invocation.invocationKey).toBe(`${schemaOperation}:nonstream`);
      expect(invocation.frozenResponseContracts.contracts[`${schemaOperation}:nonstream`]).toMatchObject({
        operation: schemaOperation, admission: { basis: "model_verified" }
      });
      expect(invocation.frozenResponseContracts.queuedPolicy.authority.routeBasisHash)
        .toBe(invocation.routeBasis.routeBasisHash);
      expect(body.response_format).toEqual({
        type: "json_schema",
        json_schema: { name: schemaName, strict: true, schema: getProviderOutputSchemaV2(schemaOperation).schema }
      });
      expect(invocation.preparedRequest.payloadHash).toBe(createHash("sha256").update(invocation.preparedRequest.body).digest("hex"));
      const requestTokens = estimateStoryTokens(invocation.preparedRequest.body);
      expect(invocation.preparedRequest.budgetAudit).toEqual({
        countMode: "estimated", requestTokens, inputLimit: 14_336, outputReserveTokens: 2_048,
        safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens(requestTokens)
      });
      expect(invocation.request.systemPrompt).toBe(`Operation prompt for ${operation}.`);
    }
    expect(provider.execute).not.toHaveBeenCalled();
    expect(ports.resolvePreset).not.toHaveBeenCalled();
  });

  it("trusts every preset schema without consulting the direct capability gate and composes each prompt once", async () => {
    const execute = vi.fn(async (_input: unknown) => providerResult());
    const eligibilityV2 = vi.fn(() => { throw new Error("preset capability gate must not run"); });
    const ports = discoveryPorts(true);
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: execution({ kind: "openrouter_preset", slug: "authoring" }),
      operationPrompts: operationPrompts(),
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports,
        responseFormatCapabilities: { ...directCapabilities(), eligibilityV2 }
      } as never
    });

    for (const [operation, semanticOperation, schemaOperation, schemaName] of operationCases) {
      await prepared!.execute({ operation, request: { systemPrompt: "untrusted", input: `input:${operation}`, responseFormatFallback: "forbid" } });
      const invocation = execute.mock.calls.at(-1)![0] as any;
      const bodyText = invocation.preparedRequest.body as string;
      const body = JSON.parse(bodyText);
      expect(invocation.operation).toBe(semanticOperation);
      expect(invocation.invocationKey).toBe(`${schemaOperation}:nonstream`);
      expect(invocation.frozenResponseContracts.contracts[`${schemaOperation}:nonstream`].admission).toEqual({ mode: "json_schema", basis: "preset_trusted" });
      expect(body.response_format.json_schema.name).toBe(schemaName);
      expect(bodyText.match(/Preset instructions\./g)).toHaveLength(1);
      expect(bodyText.match(new RegExp(`Operation prompt for ${operation}\\.`, "g"))).toHaveLength(1);
      const requestTokens = estimateStoryTokens(bodyText);
      expect(invocation.preparedRequest.budgetAudit).toEqual({
        countMode: "estimated", requestTokens, inputLimit: 14_336, outputReserveTokens: 2_048,
        safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens(requestTokens)
      });
    }
    await prepared!.execute({ operation: "seedCharacter", request: { systemPrompt: "untrusted", input: "input:second-seed", responseFormatFallback: "forbid" } });
    await prepared!.execute({ operation: "seedCharacterRepair", request: { systemPrompt: "untrusted", input: "input:second-seed", recoveryInput: "repair", rejectedResponse: "{}", responseFormatFallback: "forbid" } });
    expect(eligibilityV2).not.toHaveBeenCalled();
    expect(ports.resolvePreset).toHaveBeenCalledTimes(1);
    expect(ports.discoverModels).toHaveBeenCalledTimes(1);

    const invocation = execute.mock.calls[0]![0] as any;
    expect(() => bindFrozenResponseContractInvocationV2({
      frozen: { ...invocation.frozenResponseContracts, contracts: {} },
      routeBasis: invocation.routeBasis, plan: invocation.plan,
      invocationKey: invocation.invocationKey, operation: invocation.operation,
      trustedOperationPrompt: invocation.trustedOperationPrompt
    })).toThrow(/invalid|unavailable/i);
    expect(() => bindFrozenResponseContractInvocationV2({
      frozen: invocation.frozenResponseContracts, routeBasis: invocation.routeBasis,
      plan: { ...invocation.plan, prompt: "tampered" },
      invocationKey: invocation.invocationKey, operation: invocation.operation,
      trustedOperationPrompt: invocation.trustedOperationPrompt
    })).toThrow(/basis or plan identity changed|invalid/i);
    await expect(prepared!.execute({
      operation: "unknown" as never,
      request: { systemPrompt: "untrusted", input: "{}", responseFormatFallback: "forbid" }
    })).rejects.toBeTruthy();
    expect(execute).toHaveBeenCalledTimes(operationCases.length + 2);
    const reservations = execute.mock.calls.map(([call]) => (call as any).logicalReservation);
    expect(reservations.map((reservation) => reservation.operation)).toEqual([
      "initial", "repair", "initial", "repair", "initial", "repair", "initial", "repair", "initial", "repair"
    ]);
    expect(new Set(reservations.map((reservation) => reservation.requestScopeId)).size).toBe(1);
    for (const [initialIndex, repairIndex] of [[0, 1], [2, 3], [4, 5], [6, 7], [8, 9]] as const) {
      expect(reservations[initialIndex].invocationId).toBe(reservations[repairIndex].invocationId);
    }
    expect(new Set([reservations[0], reservations[2], reservations[4], reservations[6], reservations[8]]
      .map((reservation) => reservation.invocationId)).size).toBe(5);
    expect(reservations.every((reservation) => reservation.kind === "direct" && reservation.ownerUserId === "owner-1")).toBe(true);
  });

  it("keeps concurrent prepared requests in distinct parent scopes", async () => {
    const execute = vi.fn(async (_input: unknown) => providerResult());
    const options = {
      nativePresetPlansEnabled: true,
      preparedExecutor: { execute },
      loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text" as const, authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
      ports: discoveryPorts(true),
      responseFormatCapabilities: directCapabilities()
    } as never;
    const [first, second] = await Promise.all([
      prepareDirectAuthoringTextExecution({
        ownerUserId: "owner-1", execution: execution({ kind: "openrouter_preset", slug: "authoring" }),
        operationPrompts: { worldOutline: "Create the world." }, options
      }),
      prepareDirectAuthoringTextExecution({
        ownerUserId: "owner-1", execution: execution({ kind: "openrouter_preset", slug: "authoring" }),
        operationPrompts: { worldOutline: "Create the world." }, options
      })
    ]);

    await Promise.all([first!.execute({
      operation: "worldOutline", request: { systemPrompt: "untrusted", input: "same input", responseFormatFallback: "forbid" }
    }), second!.execute({
      operation: "worldOutline", request: { systemPrompt: "untrusted", input: "same input", responseFormatFallback: "forbid" }
    })]);

    const reservations = execute.mock.calls.map(([call]) => (call as any).logicalReservation);
    expect(reservations).toHaveLength(2);
    expect(reservations[0].requestScopeId).not.toBe(reservations[1].requestScopeId);
    expect(reservations[0].invocationId).not.toBe(reservations[1].invocationId);
  });

  it("explains an incompatible fine-tuned OpenAI operation before any authoring dispatch", async () => {
    const model = "ft:gpt-4.1-mini:example:author";
    const provider = { ...execution({ kind: "model", modelId: model }), providerType: "openai" as const, model, configuration: {} };
    const execute = vi.fn(async () => providerResult());
    await expect(prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: provider, operationPrompts: { worldOutline: "Create a world." },
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports: { ...discoveryPorts(), discoverModels: async () => [{ id: model, contextWindowTokens: 16_384, maxOutputTokens: 2_048 }] },
        responseFormatCapabilities: createProviderResponseFormatCapabilities()
      } as never
    })).rejects.toThrow(/world_outline.*fine-tuned OpenAI/);
    expect(execute).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it("blocks an unsupported inherited Model before either execution seam runs", async () => {
    const preparedExecute = vi.fn(async () => providerResult());
    const provider = execution(undefined);
    const ports = discoveryPorts();
    ports.discoverModels.mockResolvedValue([{ id: MODEL_ID, contextWindowTokens: 16_384, maxOutputTokens: 2_048,
      responseFormatAdvertisement: { supportedParameters: ["response_format"], discoveredAt: ADVERTISEMENT.discoveredAt } }] as never);

    await expect(prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: provider, operationPrompts: { worldOutline: "Create a world." },
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute: preparedExecute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports, responseFormatCapabilities: directCapabilities()
      } as never
    })).rejects.toBeInstanceOf(UnverifiedAuthoringModelError);
    expect(preparedExecute).not.toHaveBeenCalled();
    expect(provider.execute).not.toHaveBeenCalled();
  });

  it.each([
    ["Model", { kind: "model" as const, modelId: MODEL_ID }, false],
    ["Preset", { kind: "openrouter_preset" as const, slug: "authoring" }, true]
  ])("checks complete rejected-response bytes and forwards the exact audited %s repair", async (_label, selection, preset) => {
    const execute = vi.fn(async (_input: unknown) => providerResult());
    const ports = discoveryPorts(preset);
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: execution(selection),
      operationPrompts: { worldOutlineRepair: "Repair the world." },
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports, responseFormatCapabilities: directCapabilities()
      } as never
    });
    const rejectedCanary = `REJECTED-${"x".repeat(80_000)}`;

    await prepared!.execute({
      operation: "worldOutlineRepair",
      request: {
        systemPrompt: "untrusted", input: "protected input", recoveryInput: "repair the response",
        rejectedResponse: JSON.stringify({ rejectedCanary }), responseFormatFallback: "forbid"
      }
    });

    const invocation = execute.mock.calls[0]![0] as any;
    expect(invocation.preparedRequest.body).not.toContain("REJECTED-");
    expect(invocation.preparedRequest.body).toContain("CLEAN REGENERATION REQUIREMENT");
    expect(invocation.preparedRequest.body.match(/Repair the world\./g)).toHaveLength(1);
    expect(invocation.preparedRequest.body.match(/Preset instructions\./g) ?? []).toHaveLength(preset ? 1 : 0);
    expect(JSON.parse(invocation.preparedRequest.body).response_format.json_schema.name)
      .toBe("infinite_quest_world_outline_v1");
    expect(invocation.preparedRequest.payloadHash)
      .toBe(createHash("sha256").update(invocation.preparedRequest.body).digest("hex"));
    expect(invocation.preparedRequest.budgetAudit).toMatchObject({
      countMode: "estimated", inputLimit: 14_336, outputReserveTokens: 2_048
    });
  });

  it.each([
    ["Model", { kind: "model" as const, modelId: MODEL_ID }, false],
    ["Preset", { kind: "openrouter_preset" as const, slug: "authoring" }, true]
  ])("blocks over-budget %s initial and repair bodies before prepared execution", async (_label, selection, preset) => {
    const limits = { contextWindowTokens: 512, maxOutputTokens: 128 };
    const execute = vi.fn(async (_input: unknown) => providerResult());
    const prepared = await prepareDirectAuthoringTextExecution({
      ownerUserId: "owner-1", execution: execution(selection, limits),
      operationPrompts: { worldOutline: "Create the world.", worldOutlineRepair: "Repair the world." },
      options: {
        nativePresetPlansEnabled: true, preparedExecutor: { execute },
        loadAuthority: async () => ({ id: PROFILE_ID, providerRole: "text", authorityRevision: "authority-revision", endpointIdentity: ENDPOINT_ID }),
        ports: discoveryPorts(preset, limits), responseFormatCapabilities: directCapabilities()
      } as never
    });

    await expect(prepared!.execute({
      operation: "worldOutline",
      request: { systemPrompt: "untrusted", input: "small input", responseFormatFallback: "forbid" }
    })).rejects.toMatchObject({ code: "context_budget_exceeded", scope: "provider_request" });
    await expect(prepared!.execute({
      operation: "worldOutlineRepair",
      request: {
        systemPrompt: "untrusted", input: "small input", recoveryInput: "repair",
        rejectedResponse: JSON.stringify({ rejected: "x".repeat(4_000) }), responseFormatFallback: "forbid"
      }
    })).rejects.toMatchObject({ code: "context_budget_exceeded", scope: "provider_request" });
    expect(execute).not.toHaveBeenCalled();
  });
});

describe("Structured output of a direct authoring request", () => {
  const advertised = ["response_format", "structured_outputs"];
  /** Plain JSON, a request with a schema, or a refusal. */
  async function sentAs(structuredOutput: StructuredOutput, extra: Record<string, unknown> = {}, verified: Parameters<typeof nativeTextPlans>[1] = [], parameters: string[] | null = null,
    operationPrompts: Parameters<typeof prepareDirectAuthoringTextExecution>[0]["operationPrompts"] = { castDraft: "Draft.", castDraftRepair: "Draft." }) {
    const profile = nativeTextProfile(structuredOutput, extra), plans = nativeTextPlans(profile, verified, parameters);
    const outcome = await prepareDirectAuthoringTextExecution({ ownerUserId: "owner-1", execution: { ...profile, execute: vi.fn() } as never, operationPrompts, options: plans.options })
      .then(prepared => prepared ? "schema" : "plain JSON", (error: unknown) => { if (error instanceof UnverifiedAuthoringModelError) return "refused"; throw error; });
    return { outcome, modelLists: plans.discoverModels.mock.calls.length };
  }

  it.each([
    ["openai_compatible", "legacy", "plain JSON"], ["openai_compatible", "auto", "plain JSON"], ["openai_compatible", "required", "refused"], ["openai_compatible", undefined, "refused"],
    ["lmstudio", "legacy", "plain JSON"], ["lmstudio", "auto", "plain JSON"], ["lmstudio", "required", "refused"], ["lmstudio", undefined, "refused"],
    ["openrouter", "legacy", "plain JSON"], ["openrouter", "auto", "plain JSON"], ["openrouter", "required", "refused"], ["openrouter", undefined, "refused"],
    // Their profiles do not offer "Use schema when verified", and a Manifest profile without a saved choice uses Legacy JSON.
    ["manifest", "legacy", "plain JSON"], ["manifest", "auto", "refused"], ["manifest", "required", "refused"], ["manifest", undefined, "plain JSON"],
    ["openai", "legacy", "plain JSON"], ["openai", "auto", "refused"], ["openai", "required", "refused"],
    ["anthropic", "legacy", "plain JSON"], ["anthropic", "auto", "refused"], ["anthropic", "required", "refused"]
  ] as const)("sends work of an unverified %s model with %s as: %s", async (providerType, structuredOutput, expected) => {
    const model = providerType === "manifest" ? "vendor/test-model" : "test-model";
    expect((await sentAs(structuredOutput, { providerType, model }, [], providerType === "openrouter" ? advertised : null)).outcome).toBe(expected);
  });

  it.each(["openai_compatible", "lmstudio", "openrouter"] as const)("uses the schema of a verified %s model, unless Legacy JSON is chosen", async (providerType) => {
    const parameters = providerType === "openrouter" ? advertised : null;
    expect((await sentAs("auto", { providerType }, ["cast_draft"], parameters)).outcome).toBe("schema");
    expect((await sentAs("required", { providerType }, ["cast_draft"], parameters)).outcome).toBe("schema");
    expect((await sentAs("legacy", { providerType }, ["cast_draft"], parameters)).outcome).toBe("plain JSON");
  });

  it("sends plain JSON when only some operations of the task are verified", async () => {
    const prompts = { worldOutline: "World.", seedCharacter: "Character." };
    for (const [providerType, parameters] of [["openai_compatible", null], ["openrouter", advertised]] as const) {
      expect((await sentAs("auto", { providerType }, ["world_outline"], parameters as string[] | null, prompts)).outcome).toBe("plain JSON");
      expect((await sentAs("required", { providerType }, ["world_outline"], parameters as string[] | null, prompts)).outcome).toBe("refused");
      expect((await sentAs("auto", { providerType }, ["world_outline", "world_seed_character"], parameters as string[] | null, prompts)).outcome).toBe("schema");
    }
  });

  it("sends plain JSON when the model list rules out the schema that a record allows", async () => {
    expect((await sentAs("auto", {}, ["cast_draft"], ["temperature"])).outcome).toBe("plain JSON");
    expect((await sentAs("required", {}, ["cast_draft"], ["temperature"])).outcome).toBe("refused");
  });

  it("does not ask the server for its models when it will send plain JSON anyway", async () => {
    expect(await sentAs("legacy")).toEqual({ outcome: "plain JSON", modelLists: 0 });
    expect(await sentAs("auto")).toEqual({ outcome: "plain JSON", modelLists: 0 });
  });

  it("says what to change when it refuses a model", async () => {
    const profile = nativeTextProfile("required");
    await expect(prepareDirectAuthoringTextExecution({ ownerUserId: "owner-1", execution: { ...profile, execute: vi.fn() } as never, operationPrompts: { organizer: "Organize." }, options: nativeTextPlans(profile).options }))
      .rejects.toMatchObject({ code: "response_contract_unverified", statusCode: 422, details: { code: "response_contract_unverified" }, message: expect.stringMatching(/not verified for this task.*Structured output/u) });
  });

  describe("request overrides", () => {
    const saved = { parameters: { temperature: 0.1, max_tokens: 900, top_p: 0.5 }, conservativeContextWindowTokens: 20_000 };
    /** What a caller gets to send its work with, and the settings of its request. */
    async function work(options: { structuredOutput?: StructuredOutput; own?: unknown; request?: unknown; native?: boolean; verified?: "cast_draft"[]; selection?: string } = {}) {
      const profile = nativeTextProfile("legacy", { configuration: { textResponseFormatPolicy: options.structuredOutput ?? "legacy", ...(options.own === undefined ? {} : { textExecutionOverrides: options.own }) } });
      const execute = vi.fn(async () => ({})), plans = nativeTextPlans(profile, options.verified);
      const { prepared, provider } = await prepareDirectAuthoringWork({ ownerUserId: "owner-1", execution: { ...profile, execute } as never, operationPrompts: { castDraft: "Draft." },
        options: { ...plans.options, nativePresetPlansEnabled: options.native ?? true }, ...(options.request === undefined ? {} : { textExecutionOverrides: options.request as never }),
        ...(options.selection === undefined ? {} : { selectionOverride: { kind: "model" as const, modelId: options.selection } }) });
      if (!prepared) await provider.execute({ systemPrompt: "Draft.", input: "Mara" });
      return { prepared, limits: [provider.contextWindowTokens, provider.maxOutputTokens, provider.temperature], settings: (execute.mock.calls as unknown[][])[0]?.[1] };
    }
    const unchanged = { prepared: null, limits: [100_000, 4096, 0.4], settings: undefined };

    it("keeps the context window, the output limit and the temperature with plain JSON, as a turn does", async () => {
      expect(await work({ own: saved })).toEqual({ prepared: null, limits: [20_000, 900, 0.1], settings: { maxOutputTokens: 900, temperature: 0.1 } });
      expect(await work({ own: saved, structuredOutput: "auto" })).toMatchObject({ prepared: null, limits: [20_000, 900, 0.1] });
      expect(await work({ own: { parameters: { max_completion_tokens: 700 } } })).toMatchObject({ limits: [100_000, 700, 0.4] });
    });
    it("never raises a limit of the profile, and changes nothing without overrides", async () => {
      expect(await work({ own: { parameters: { max_tokens: 90_000 }, conservativeContextWindowTokens: 900_000 } })).toMatchObject({ limits: [100_000, 4096, 0.4] });
      expect(await work()).toEqual(unchanged);
    });
    it("takes the overrides of the request in place of the saved ones, and none for null", async () => {
      expect(await work({ own: saved, request: { parameters: { max_tokens: 300 } } })).toMatchObject({ limits: [100_000, 300, 0.4] });
      expect(await work({ own: saved, request: null })).toEqual(unchanged);
      expect(await work({ own: saved, selection: "another-model" })).toEqual(unchanged);
    });
    it("leaves the overrides to a prepared route, and to nobody while native plans are off", async () => {
      expect(await work({ own: saved, structuredOutput: "auto", verified: ["cast_draft"] })).toMatchObject({ prepared: expect.anything(), limits: [100_000, 4096, 0.4] });
      expect(await work({ own: saved, native: false })).toEqual(unchanged);
    });
    it("refuses a context window that leaves no room for the input", async () => {
      await expect(work({ own: { conservativeContextWindowTokens: 4000 } })).rejects.toMatchObject({ code: "context_window_too_small" });
    });
  });
});
