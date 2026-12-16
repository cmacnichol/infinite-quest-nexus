import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  anthropicOutputSchemaVersions,
  authoringExecutionSnapshotSchema,
  authoringResponseContractIdentity,
  getProviderOutputSchemaV2,
  lmStudioOutputSchemaVersions,
  openAiOutputSchemaVersions,
  type SchemaVerificationV2
} from "@infinite-quest/contracts";
import {
  prepareAuthoringResponseContractExecution,
  serializePreparedAuthoringRequest
} from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { createAuthoringExecutionSnapshot } from "../../services/runtime/src/authoring-stage-adapter.js";
import { prepareIllustrationTextExecution, type SegmentConfigRow } from "../../services/runtime/src/illustration-segment-job-adapter.js";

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
