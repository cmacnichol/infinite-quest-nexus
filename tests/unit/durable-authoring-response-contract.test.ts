import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  anthropicOutputSchemaVersions,
  authoringExecutionSnapshotSchema,
  authoringResponseContractIdentity,
  getProviderOutputSchemaV2,
  lmStudioOutputSchemaVersions,
  openAiOutputSchemaVersions,
  PROMPT_TEMPLATE_CATALOG,
  type SchemaVerificationV2
} from "@infinite-quest/contracts";
import {
  prepareAuthoringResponseContractExecution,
  serializePreparedAuthoringRequest
} from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { createAuthoringExecutionSnapshot } from "../../services/runtime/src/authoring-stage-adapter.js";
import { prepareIllustrationAuxiliaryText, prepareIllustrationTextExecution, type SegmentConfigRow } from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { logger } from "../../packages/logger/src/index.js";
import { auxiliaryProfileId, withAuxiliaryText } from "../helpers/auxiliary-text.js";
import { nativeTextPlans, nativeTextProfile, type StructuredOutput } from "../helpers/native-text-plans.js";

const PROFILE_ID = "11111111-1111-4111-8111-111111111111";
const operations = {
  sourceExtraction: "Extract cited facts.",
  sourceExtractionRepair: "Repair cited facts.",
  sourceSynthesis: "Synthesize the world.",
  sourceSynthesisRepair: "Repair world synthesis.",
  sourceCharacter: "Synthesize one character.",
  sourceCharacterRepair: "Repair character synthesis.",
  illustrationPromptRefinement: "Return one fiction-only image prompt."
} as const;

describe("durable authoring response contracts", () => {
  it.each(["openai", "openai_compatible", "openrouter", "lmstudio", "anthropic"] as const)(
    "retains %s for direct authoring and illustration snapshots and rejects conflicting types", async (providerType) => {
      const execution = {
        id: PROFILE_ID, name: "Text", providerRole: "text" as const, providerType,
        model: "fixture-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048,
        temperature: 0, requestTimeoutMs: 30_000, endpointIdentity: "endpoint-1",
        configuration: {}, executionRevision: "profile-1", authorityRevision: "authority-1",
        execute: vi.fn(async () => { throw new Error("legacy execution must not run"); })
      };
      const records = (["source_extraction", "illustration_prompt_refinement"] as const).map((operation): SchemaVerificationV2 => {
        const schema = providerType === "anthropic" ? anthropicOutputSchemaVersions(operation)[0]!
          : providerType === "lmstudio" ? lmStudioOutputSchemaVersions(operation)[0]!
          : providerType === "openai" ? openAiOutputSchemaVersions(operation)[0]!
          : getProviderOutputSchemaV2(operation);
        return {
          version: 2, providerType, endpointIdentity: execution.endpointIdentity, model: execution.model,
          routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2",
          operation, schemaHash: schema.schemaHash, streaming: false,
          verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z",
          ...(providerType === "lmstudio" || providerType === "openai_compatible" ? { visibleAnswer: true as const } : {}),
          providerRoutingSlugs: providerType === "openrouter" ? ["openai"] : [], nativeOpenTrackerObjects: true
        };
      });
      const options = {
        responseFormatCapabilities: createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-09-20T00:00:00.000Z") }),
        ports: {
          resolvePreset: async () => { throw new Error("unexpected preset"); },
          discoverModels: async () => [{ id: execution.model, contextWindowTokens: execution.contextWindowTokens,
            responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }]
        }
      };
      const prepared = await prepareAuthoringResponseContractExecution({
        ownerUserId: "owner-1", execution, ...options,
        operationPrompts: { sourceExtraction: operations.sourceExtraction, sourceExtractionRepair: operations.sourceExtractionRepair }
      });
      const snapshot = createAuthoringExecutionSnapshot(execution, {}, {}, (value) => createHash("sha256").update(value).digest("hex"), prepared);
      expect(snapshot).toMatchObject({ version: 3, providerType });
      const mismatch = providerType === "openrouter" ? "openai" : "openrouter";
      expect(authoringExecutionSnapshotSchema.safeParse({ ...snapshot, providerType: mismatch }).success).toBe(false);
      expect(() => serializePreparedAuthoringRequest({
        execution: { ...execution, providerType: mismatch }, prepared, operation: "sourceExtraction",
        request: { systemPrompt: "Extract facts.", input: "Fixture" }
      })).toThrow("does not match the provider identity");
      const refinement = await prepareIllustrationTextExecution("owner-1", "campaign-1",
        { segment_prompt_mode: "ai_refined", campaign_text_provider_id: PROFILE_ID } as SegmentConfigRow,
        operations.illustrationPromptRefinement, {
          resolution: {
            resolveDirect: async ({ providerRole }) => ({ status: "resolved", requestedRole: providerRole,
              resolvedRole: providerRole, providerProfileId: PROFILE_ID, providerType, model: execution.model }),
            resolveEmbedding: vi.fn()
          },
          execution: { text: async () => execution, embedding: vi.fn(), image: vi.fn() },
          illustrationTextPlans: { ...options, nativePresetPlansEnabled: true, preparedExecutor: { execute: vi.fn() }, loadAuthority: async () => execution }
        });
      expect(refinement).toMatchObject({ version: 3, state: "prepared", providerType });
    }
  );

  it("asks a direct model for the visible people only when it has shown that it can answer with them", async () => {
    const execution = {
      id: PROFILE_ID, name: "Text", providerRole: "text" as const, providerType: "openai_compatible" as const,
      model: "fixture-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048, temperature: 0, requestTimeoutMs: 30_000,
      endpointIdentity: "endpoint-1", configuration: {}, executionRevision: "profile-1", authorityRevision: "authority-1",
      execute: vi.fn(async () => { throw new Error("legacy execution must not run"); })
    };
    const version = async (verified: readonly string[], instruction: string, preset = false) => {
      const records = verified.map((schemaVersion): SchemaVerificationV2 => ({
        version: 2, providerType: "openai_compatible", endpointIdentity: "endpoint-1", model: "fixture-model",
        routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2", operation: "illustration_prompt_refinement",
        schemaHash: getProviderOutputSchemaV2("illustration_prompt_refinement", schemaVersion).schemaHash, streaming: false,
        verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z", visibleAnswer: true, providerRoutingSlugs: [], nativeOpenTrackerObjects: true
      }));
      const used = preset ? { ...execution, providerType: "openrouter" as const, textSelection: { kind: "openrouter_preset" as const, slug: "pictures" } } : execution;
      const plan = await prepareIllustrationTextExecution("owner-1", "campaign-1", { segment_prompt_mode: "ai_refined", campaign_text_provider_id: PROFILE_ID } as SegmentConfigRow, instruction, {
        resolution: { resolveDirect: async ({ providerRole }) => ({ status: "resolved", requestedRole: providerRole, resolvedRole: providerRole,
          providerProfileId: PROFILE_ID, providerType: used.providerType, model: used.model }), resolveEmbedding: vi.fn() },
        execution: { text: async () => used, embedding: vi.fn(), image: vi.fn() },
        illustrationTextPlans: { nativePresetPlansEnabled: true, preparedExecutor: { execute: vi.fn() }, loadAuthority: async () => used,
          responseFormatCapabilities: createProviderResponseFormatCapabilities({ records, now: () => Date.parse("2026-09-20T00:00:00.000Z") }),
          ports: { resolvePreset: async () => ({ slug: "pictures", name: "Pictures", versionId: "v1", version: 1, configHash: "a".repeat(64),
              config: { models: ["fixture-model"] }, systemPrompt: "Preset." }),
            discoverModels: async () => [{ id: "fixture-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048 }] } }
      });
      const contracts = (plan as { frozenResponseContracts?: { contracts: Record<string, { schemaVersion?: string }> } }).frozenResponseContracts!.contracts;
      return contracts["illustration_prompt_refinement:nonstream"]!.schemaVersion;
    };
    const v1 = "illustration-prompt-refinement-v1", v2 = "illustration-prompt-refinement-v2", v3 = "illustration-prompt-refinement-v3";
    const shipped = PROMPT_TEMPLATE_CATALOG.illustration_refinement.defaultContent, earlier = "Return one JSON object with image_prompt.";
    const withoutClothes = "Return JSON with image_prompt and \"characters\", each with an id and a look.";
    await expect(version([v1, v2, v3], shipped)).resolves.toBe(v3);
    // The next best that the model has verified, never an unverified one.
    await expect(version([v1, v2], shipped)).resolves.toBe(v2);
    await expect(version([v1, v2, v3], withoutClothes)).resolves.toBe(v2);
    await expect(version([v1], shipped)).resolves.toBe(v1);
    await expect(version([v1, v2], earlier)).resolves.toBe(v1);
    await expect(version([], shipped, true)).resolves.toBe(v3);
    await expect(version([], withoutClothes, true)).resolves.toBe(v2);
    await expect(version([], earlier, true)).resolves.toBe(v1);
  });

  it("freezes every source and illustration contract and serializes the checked schema-bearing body", async () => {
    const prepared = await prepareAuthoringResponseContractExecution({
      ownerUserId: "owner-1",
      execution: {
        id: PROFILE_ID, name: "Text", providerRole: "text", providerType: "openrouter",
        model: "fallback-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048,
        temperature: 0.3, requestTimeoutMs: 30_000, endpointIdentity: "endpoint-1",
        configuration: {}, executionRevision: "profile-1", authorityRevision: "authority-1",
        textSelection: { kind: "openrouter_preset", slug: "authoring" },
        execute: vi.fn(async () => { throw new Error("legacy execution must not run"); })
      },
      operationPrompts: operations,
      ports: {
        resolvePreset: async () => ({
          slug: "authoring", name: "Authoring", versionId: "v1", version: 1,
          configHash: "a".repeat(64), config: { models: ["preset-model"] },
          systemPrompt: "Preset contract instructions."
        }),
        discoverModels: async () => [{ id: "preset-model", contextWindowTokens: 16_384, maxOutputTokens: 2_048 }]
      }
    });

    expect(Object.keys(prepared.frozenResponseContracts.contracts).sort()).toEqual([
      "illustration_prompt_refinement:nonstream", "source_character:nonstream",
      "source_extraction:nonstream", "source_synthesis:nonstream"
    ]);
    const identity = authoringResponseContractIdentity("sourceExtraction");
    const request = serializePreparedAuthoringRequest({
      execution: {
        providerType: "openrouter", configuration: {}
      },
      prepared,
      operation: "sourceExtraction",
      request: { systemPrompt: "ignored", input: "SOURCE CANARY" }
    });
    const body = JSON.parse(request.body);
    expect(body.response_format.json_schema.name).toBe(getProviderOutputSchemaV2(identity.schemaOperation).name);
    expect(request.body.match(/Preset contract instructions\./g)).toHaveLength(1);
    expect(request.body).toContain("SOURCE CANARY");
    expect(request.payloadHash).toBe(createHash("sha256").update(request.body).digest("hex"));
    expect(request.budgetAudit).toMatchObject({ countMode: "estimated", outputReserveTokens: 2_048 });
  });
});

describe("Structured output of a picture prompt", () => {
  const config = { segment_prompt_mode: "ai_refined", campaign_text_provider_id: PROFILE_ID } as SegmentConfigRow;
  const preset = { providerType: "openrouter" as const, textSelection: { kind: "openrouter_preset", slug: "pictures" } };
  const unavailable = { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" };
  let warn: { mock: { calls: unknown[][] }; mockRestore(): void };
  beforeEach(() => { warn = vi.spyOn(logger, "warn").mockReturnValue(undefined); });
  afterEach(() => warn.mockRestore());

  /** What a new prompt is queued with for a story model and an Auxiliary model that share one profile. */
  async function queuedWith(structuredOutput: StructuredOutput, options: Readonly<{ extra?: Record<string, unknown>; verified?: boolean; native?: Record<string, unknown> }> = {}) {
    const profile = nativeTextProfile(structuredOutput, { id: PROFILE_ID, ...options.extra }), plans = nativeTextPlans(profile, options.verified ? ["illustration_prompt_refinement"] : []);
    const execute = vi.fn(async () => { throw new Error("Nothing is sent while a prompt is queued."); });
    const providers = { ...withAuxiliaryText({
      resolution: { resolveDirect: async () => ({ status: "resolved", providerProfileId: PROFILE_ID, model: profile.model }) }, execution: { text: async () => ({ ...profile, execute }) }
    }, () => ({ ...profile, id: auxiliaryProfileId, execute }) as never), illustrationTextPlans: { ...plans.options, ...options.native } } as never;
    const story = await prepareIllustrationTextExecution("owner-1", "campaign-1", config, operations.illustrationPromptRefinement, providers);
    const auxiliary = await prepareIllustrationAuxiliaryText("owner-1", "campaign-1", config, operations.illustrationPromptRefinement, providers);
    return { story, auxiliary, modelLists: plans.discoverModels.mock.calls.length, logged: warn.mock.calls.map(([entry]) => entry) };
  }
  const plainStory = { version: 3, state: "plain_json", providerProfileId: PROFILE_ID, model: "test-model" };
  const plainAuxiliary = { source: "default_auxiliary", providerProfileId: auxiliaryProfileId, model: "test-model" };

  it.each(["legacy", "auto"] as const)("queues a plain JSON request for an unverified model with %s, without asking for the model list", async (structuredOutput) => {
    expect(await queuedWith(structuredOutput)).toEqual({ story: plainStory, auxiliary: plainAuxiliary, modelLists: 0, logged: [] });
  });

  it("needs no prepared executor for a plain JSON request", async () => {
    expect(await queuedWith("legacy", { native: { preparedExecutor: undefined, loadAuthority: undefined } })).toMatchObject({ story: plainStory, auxiliary: plainAuxiliary });
    expect(await queuedWith("required", { verified: true, native: { preparedExecutor: undefined } })).toMatchObject({ story: unavailable, auxiliary: undefined });
  });

  it("uses the schema of a verified model, unless Legacy JSON is chosen", async () => {
    for (const structuredOutput of ["auto", "required", undefined] as const) {
      expect(await queuedWith(structuredOutput, { verified: true })).toMatchObject({ story: { version: 3, state: "prepared" }, auxiliary: { textExecutionSnapshot: { version: 3, state: "prepared" } }, logged: [] });
    }
    expect(await queuedWith("legacy", { verified: true })).toMatchObject({ story: plainStory, auxiliary: plainAuxiliary });
  });

  it.each(["required", undefined] as const)("stops an unverified model that needs a schema, and the log says so: %s", async (structuredOutput) => {
    expect(await queuedWith(structuredOutput)).toMatchObject({ story: unavailable, auxiliary: undefined, logged: [
      { event: "illustration_text_route_unavailable", task: "illustration_prompt", reason: "schema_not_verified", campaignId: "campaign-1", providerProfileId: PROFILE_ID },
      { event: "auxiliary_model_unavailable", task: "illustration_prompt", reason: "schema_not_verified", campaignId: "campaign-1" }
    ] });
  });

  it("never sends plain JSON for a preset, whatever is saved with it", async () => {
    for (const structuredOutput of ["legacy", "auto"] as const) {
      // The helper has no preset, so the route cannot be prepared. That is no missing verification.
      const { story, auxiliary, logged } = await queuedWith(structuredOutput, { extra: preset });
      expect(story).toEqual(unavailable); expect(auxiliary).toBeUndefined();
      expect(logged.slice(-2)).toEqual([expect.objectContaining({ reason: "route_not_prepared" }), expect.objectContaining({ reason: "route_not_prepared" })]);
    }
  });
});
