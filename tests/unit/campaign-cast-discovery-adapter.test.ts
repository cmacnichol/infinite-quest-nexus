import { describe, expect, it, vi } from "vitest";
import { prepareCastDiscoveryExecution, createCastDiscoveryExtractor } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { readCastDiscoveryExecution } from "../../packages/database/src/campaign-cast-job-repository.js";
import { CAST_DISCOVERY_OUTFIT_FACTS_BLOCK, CAST_DISCOVERY_SENTENCE_FACTS_BLOCK, CAST_DISCOVERY_SYSTEM_PROMPT, castDiscoveryTrustedPrompt } from "../../packages/contracts/src/prompt-library.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import type { CastDiscoveryClaim } from "../../packages/application/src/campaign-cast/discovery.js";
import type { PreparedAuthoringTextExecutor } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { deriveTextExecutionPlan } from "../../packages/contracts/src/text-execution-plan.js";
import { logger } from "../../packages/logger/src/index.js";
import { PreparedRouteTerminalError } from "../../packages/story-engine/src/preset-route-execution.js";

const id = "11111111-1111-4111-8111-111111111111";
const result = { content: '{"version":1,"characters":[]}', responseId: "fixture", finishReason: "stop", outputLimited: false,
  modelInstanceId: "fixture", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {} };
function fixture() {
  const execution: RuntimeTextExecution = { id, name: "Fixture", providerRole: "text", providerType: "openrouter", model: "fixture",
    contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000, configuration: {},
    executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
    textSelection: { kind: "openrouter_preset", slug: "fixture" }, execute: vi.fn(async () => result) };
  const ports = { resolvePreset: vi.fn(async () => ({ slug: "fixture", name: "Fixture", versionId: "v1", version: 1,
    configHash: "a".repeat(64), config: { model: "frozen-model" }, systemPrompt: "Frozen preset." })),
    discoverModels: vi.fn(async () => [{ id: "frozen-model", contextWindowTokens: 32768, maxOutputTokens: 2048 }]) };
  return { execution, ports };
}
async function claim(narration = "Mara waits.") {
  const f = fixture(), scope = { ownerUserId: id, campaignId: id };
  const frozen = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f });
  const value: CastDiscoveryClaim = { id, scope, execution: frozen, chunkOrdinal: 0, chunkCount: 1, attempt: 1, leaseToken: id, output: null,
    source: buildCastDiscoverySource({ scope, turnId: id, turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration }),
    identities: { revision: 0, characters: [], worldVersionId: id, worldCharacters: [] } };
  return { ...f, value };
}
describe("cast discovery runtime execution", () => {
  it.each(["openrouter", "openai_compatible"] as const)("requires exact %s model verification and freezes its checked request", async (providerType) => {
    const f = fixture();
    const execution = { ...f.execution, providerType, model: "frozen-model", textSelection: { kind: "model" as const, modelId: "frozen-model" } };
    const ports = { ...f.ports, async discoverModels() {
      return providerType === "openai_compatible" ? [{ id: "frozen-model" }] : [{ id: "frozen-model", contextWindowTokens: 32768, maxOutputTokens: 2048,
        responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }];
    } };
    await expect(prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports })).rejects.toThrow();
    const responseFormatCapabilities = createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-09-20T00:00:00.000Z"), records: [{
      version: 2, providerType, endpointIdentity: "endpoint", model: "frozen-model", routeConfigHash: capabilityRouteConfigHash({}),
      adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery", castEvidence: true as const, schemaHash: getProviderOutputSchemaV2("cast_discovery").schemaHash,
      streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: true
    }] });
    const saved = await prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports, responseFormatCapabilities });
    const c = await claim(); c.value.execution = saved;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(execute.mock.calls[0]![0].preparedRequest?.body).toContain("infinite_quest_cast_discovery_v1");
    expect(execute.mock.calls[0]![0].preparedRequest?.budgetAudit).toMatchObject({ inputLimit: 30_720, outputReserveTokens: 2_048 });
    expect(f.ports.resolvePreset).not.toHaveBeenCalled();
    execute.mockClear();
    c.value.execution.plan = deriveTextExecutionPlan(saved.admission!.routeBasis, "Changed prompt with a valid new hash.");
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it("freezes outfit_v3 unless a direct model has verified only an older schema", async () => {
    const f = fixture(), schemaOf = (saved: Awaited<ReturnType<typeof prepareCastDiscoveryExecution>>) => saved.admission!.frozenResponseContracts.contracts["cast_discovery:nonstream"]!.schemaVersion;
    const preset = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, identityPolicy: "confident_v3" });
    expect(preset.admission).toMatchObject({ factPolicy: "outfit_v3", promptIdentifier: "cast-discovery-prompt-v3" });
    expect(schemaOf(preset)).toBe("cast-discovery-v3");
    expect(preset.plan.prompt).toContain(castDiscoveryTrustedPrompt("cast-discovery-prompt-v3"));
    expect(preset.plan.prompt).toContain(CAST_DISCOVERY_OUTFIT_FACTS_BLOCK);
    const c = await claim(); c.value.execution = preset;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(execute.mock.calls[0]![0].preparedRequest?.body).toContain("infinite_quest_cast_discovery_v3");
    const sent = JSON.parse(execute.mock.calls[0]![0].request.input);
    expect(sent).toHaveProperty("source"); expect(sent.knownCharacters.every((person: object) => "currentClothing" in person)).toBe(true);

    const execution = { ...f.execution, model: "frozen-model", textSelection: { kind: "model" as const, modelId: "frozen-model" } };
    const ports = { ...f.ports, async discoverModels() { return [{ id: "frozen-model", contextWindowTokens: 32768, maxOutputTokens: 2048,
      responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }]; } };
    const direct = (verified: string[], factPolicy?: "strict" | "sentence_v2" | "outfit_v3") => prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports, ...(factPolicy ? { factPolicy } : {}),
      responseFormatCapabilities: createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-09-20T00:00:00.000Z"), records: verified.map(version => ({
        version: 2, providerType: "openrouter", endpointIdentity: "endpoint", model: "frozen-model", routeConfigHash: capabilityRouteConfigHash({}),
        adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery", castEvidence: true as const, schemaHash: getProviderOutputSchemaV2("cast_discovery", version).schemaHash,
        streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true })) }) });
    const older = await direct(["cast-discovery-v1"]), newer = await direct(["cast-discovery-v1", "cast-discovery-v2"]), newest = await direct(["cast-discovery-v1", "cast-discovery-v2", "cast-discovery-v3"]);
    expect(older.admission).not.toHaveProperty("factPolicy");
    expect(schemaOf(older)).toBe("cast-discovery-v1");
    expect(older.plan.prompt).not.toContain(CAST_DISCOVERY_SENTENCE_FACTS_BLOCK);
    expect(readCastDiscoveryExecution(JSON.parse(JSON.stringify(older))).admission?.factPolicy).toBeUndefined();
    expect(newer.admission?.factPolicy).toBe("sentence_v2");
    expect(readCastDiscoveryExecution(JSON.parse(JSON.stringify(newer))).admission?.factPolicy).toBe("sentence_v2");
    expect(newer.plan.prompt).not.toContain(CAST_DISCOVERY_OUTFIT_FACTS_BLOCK);
    expect(readCastDiscoveryExecution(JSON.parse(JSON.stringify(newest))).admission?.factPolicy).toBe("outfit_v3");
    await expect(direct(["cast-discovery-v1"], "sentence_v2")).rejects.toThrow();
    await expect(direct(["cast-discovery-v1", "cast-discovery-v2"], "outfit_v3")).rejects.toThrow();
  });
  it("freezes a distinct nonstream discovery plan before dispatch", async () => {
    const f = fixture();
    const saved = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f });
    expect(saved.plan).toMatchObject({ protocolVersion: "cast-discovery-v1", requestTimeoutMs: 300000,
      candidates: [{ modelId: "frozen-model", maxOutputTokens: 2048 }] });
    expect(saved.plan.prompt).toContain(CAST_DISCOVERY_SYSTEM_PROMPT);
    expect(saved.admission?.frozenResponseContracts.contracts["cast_discovery:nonstream"]).toBeDefined();
    expect(f.execution.execute).not.toHaveBeenCalled(); expect(f.ports.resolvePreset).toHaveBeenCalledTimes(1);
  });
  it("sends a tracking request through the profile's own pool when the profile sets a limit", async () => {
    const c = await claim(), execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(execute.mock.calls[0]![0]).not.toHaveProperty("capacityPool");
    for (const invalid of [0, 1001, 1.5, "2"]) {
      execute.mockClear();
      c.value.execution = { ...c.value.execution, admission: { ...c.value.execution.admission!, configuration: { trackingConcurrency: invalid } } };
      await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
      expect(execute.mock.calls[0]![0]).not.toHaveProperty("capacityPool");
    }
    execute.mockClear();
    c.value.execution = { ...c.value.execution, admission: { ...c.value.execution.admission!, configuration: { trackingConcurrency: 1 } } };
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(execute.mock.calls[0]![0].capacityPool).toEqual({ key: `tracking:${c.value.execution.providerProfileId}`, limit: 1 });
  });
  it("uses the limit the profile has now, not the one frozen in the job", async () => {
    const c = await claim(), execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    const key = `tracking:${c.value.execution.providerProfileId}`, read = vi.fn<(owner: string, profile: string) => Promise<unknown>>(async () => 2);
    // Frozen before the profile had a limit.
    await createCastDiscoveryExtractor({ executor: { execute }, readTrackingConcurrency: read }).extract(c.value);
    expect(read).toHaveBeenCalledWith(c.value.scope.ownerUserId, c.value.execution.providerProfileId);
    expect(execute.mock.calls[0]![0].capacityPool).toEqual({ key, limit: 2 });
    // Frozen with a limit that was changed, then removed.
    c.value.execution = { ...c.value.execution, admission: { ...c.value.execution.admission!, configuration: { trackingConcurrency: 1 } } };
    execute.mockClear();
    await createCastDiscoveryExtractor({ executor: { execute }, readTrackingConcurrency: read }).extract(c.value);
    expect(execute.mock.calls[0]![0].capacityPool).toEqual({ key, limit: 2 });
    execute.mockClear(); read.mockResolvedValueOnce(null);
    await createCastDiscoveryExtractor({ executor: { execute }, readTrackingConcurrency: read }).extract(c.value);
    expect(execute.mock.calls[0]![0]).not.toHaveProperty("capacityPool");
    // A failed read keeps the frozen limit and still sends the request.
    execute.mockClear(); read.mockRejectedValueOnce(new Error("database unavailable"));
    await createCastDiscoveryExtractor({ executor: { execute }, readTrackingConcurrency: read }).extract(c.value);
    expect(execute.mock.calls[0]![0].capacityPool).toEqual({ key, limit: 1 });
  });
  it("freezes a profile deadline longer than five minutes", async () => {
    const f = fixture();
    const saved = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, execution: { ...f.execution, requestTimeoutMs: 1_200_000 } });
    expect(saved.plan).toMatchObject({ requestTimeoutMs: 1_200_000 });
    expect(readCastDiscoveryExecution(JSON.parse(JSON.stringify(saved))).plan.requestTimeoutMs).toBe(1_200_000);
  });
  it("never freezes less than five minutes", async () => {
    const f = fixture();
    const saved = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, execution: { ...f.execution, requestTimeoutMs: 60_000 } });
    expect(saved.plan).toMatchObject({ requestTimeoutMs: 300_000 });
  });
  it("defaults to strict/v1 and keeps admitted unique-name/v2 work valid after the preference changes", async () => {
    const f = fixture();
    const strict = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f });
    expect(strict.admission).toMatchObject({ identityPolicy: "strict", promptIdentifier: "cast-discovery-prompt-v1" });
    const frozen = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, identityPolicy: "unique_name" });
    const later = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, identityPolicy: "strict" });
    expect(later.admission?.identityPolicy).toBe("strict");
    expect(frozen.plan.protocolVersion).toBe("cast-discovery-v1");
    const c = await claim(); c.value.execution = frozen;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(frozen.admission).toMatchObject({ identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v2" });
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("freezes confident_v3 with prompt v3 and sends the people that policy can match", async () => {
    const f = fixture(), sent: Record<string, string[]> = {};
    for (const identityPolicy of ["unique_name", "confident_v3"] as const) {
      const c = await claim("Vane waits.");
      c.value.execution = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, identityPolicy });
      c.value.identities.characters = [{ id, name: "Aldous Vane", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 1, lastObservedTurn: 1, lastMentionedTurn: null }];
      const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
      await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
      sent[c.value.execution.admission!.promptIdentifier!] = JSON.parse(execute.mock.calls[0]![0].request.input).knownCharacters.map((person: { name: string }) => person.name);
    }
    expect(sent).toEqual({ "cast-discovery-prompt-v2": [], "cast-discovery-prompt-v3": ["Aldous Vane"] });
  });
  it("freezes the first-appearance permission at admission", async () => {
    const f = fixture();
    const enabled = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, castPresetsEnabled: true });
    const disabled = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f });
    expect(enabled.admission?.castPresetsEnabled).toBe(true);
    expect(disabled.admission?.castPresetsEnabled).toBe(false);
  });
  it("freezes matching guidance and rejects policy changes before dispatch", async () => {
    const f = fixture(), saved = await prepareCastDiscoveryExecution({ ownerUserId: id, ...f, identityPolicy: "unique_name" });
    expect(saved.admission).toMatchObject({ identityPolicy: "unique_name", promptIdentifier: "cast-discovery-prompt-v2" });
    const c = await claim(); c.value.execution = saved;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    c.value.execution = { ...saved, admission: { ...saved.admission!, identityPolicy: "strict" } };
    execute.mockClear();
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value)).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it("honors the provider Maximum Output when freezing the request", async () => {
    const f = fixture();
    const execution = { ...f.execution, maxOutputTokens: 48000, contextWindowTokens: 163840 };
    f.ports.discoverModels.mockResolvedValue([{ id: "frozen-model", contextWindowTokens: 163840, maxOutputTokens: 48000 }]);
    const ports = { ...f.ports, resolvePreset: async () => ({ ...(await f.ports.resolvePreset()), config: { model: "frozen-model", max_tokens: 48000 } }) };
    const saved = await prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports });
    expect(saved.plan.candidates[0]?.maxOutputTokens).toBe(48000);
    const c = await claim(); c.value.execution = saved;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
    expect(JSON.parse(execute.mock.calls[0]![0].preparedRequest!.body).max_tokens).toBe(48000);
  });
  it.each([0, 2])("dispatches checked frozen bytes with retry generation %i and bounded fiction input", async (retryGeneration) => {
    const f = await claim();
    f.value.retryGeneration = retryGeneration;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    const extractor = createCastDiscoveryExtractor({ executor: { execute } });
    expect(await extractor.extract(f.value)).toEqual({ version: 1, characters: [] });
    const call = execute.mock.calls[0]![0];
    expect(call.logicalReservation).toEqual({ kind: "cast_discovery", ownerUserId: id, jobId: id, chunkOrdinal: 0, claimAttempt: 1,
      ...(retryGeneration ? { retryGeneration } : {}), leaseToken: id });
    expect(call.operation).toBe("cast_discovery"); expect(call.invocationKey).toBe("cast_discovery:nonstream");
    expect(call.preparedRequest?.body).toContain('"response_format"');
    expect(call.preparedRequest?.body).toContain("Mara waits.");
    expect(call.request.input).not.toContain(id);
    expect(f.execution.execute).not.toHaveBeenCalled(); expect(f.ports.resolvePreset).toHaveBeenCalledTimes(1);
  });
  it("refuses an oversized complete request before a paid call", async () => {
    const f = await claim("Mara waits. ".repeat(30000));
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(f.value)).rejects.toMatchObject({ diagnostic: "source_requires_manual_scan" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("rejects incomplete provider output instead of accepting empty coverage", async () => {
    const f = await claim();
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => ({ ...result, outputLimited: true }));
    const countRunaway = vi.fn(async () => undefined);
    await expect(createCastDiscoveryExtractor({ executor: { execute }, countRunaway }).extract(f.value)).rejects.toMatchObject({ diagnostic: "output_limit" });
    expect(countRunaway).not.toHaveBeenCalled();
  });
  it("counts an answer in which the model kept writing until its limit, and logs no story text", async () => {
    const f = await claim(), warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined), countRunaway = vi.fn(async () => { throw new Error("database unavailable"); });
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => ({ ...result, content: '{"version":3,"characters":[{"name":"Mara","aliases: [],"', finishReason: "length",
      outputLimited: true, usage: { inputTokens: 900, outputTokens: 2048, totalTokens: 2948 } }));
    await expect(createCastDiscoveryExtractor({ executor: { execute }, countRunaway }).extract(f.value)).rejects.toMatchObject({ diagnostic: "runaway_output" });
    expect(countRunaway).toHaveBeenCalledExactlyOnceWith(id, id, "frozen-model");
    expect(warn).toHaveBeenCalledExactlyOnceWith({ event: "cast_discovery_runaway_answer", runaway: "silent", jobId: id, campaignId: id, turnNumber: 1, claimAttempt: 1,
      model: "frozen-model", maxOutputTokens: 2048, outputTokens: 2048, characters: 56 });
    warn.mockRestore();
  });
  it.each([["openai_compatible", 25_000, 4_096], ["openai_compatible", 2_048, 2_048], ["openrouter", 25_000, 25_000]] as const)(
    "lets a model of %s with a limit of %i write %i tokens", async (providerType, maxOutputTokens, limit) => {
      const f = fixture(), execution = { ...f.execution, providerType, maxOutputTokens, contextWindowTokens: 65_536, model: "frozen-model", textSelection: { kind: "model" as const, modelId: "frozen-model" } };
      const ports = { ...f.ports, async discoverModels() { return [{ id: "frozen-model", contextWindowTokens: 65_536, maxOutputTokens,
        responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }]; } };
      const responseFormatCapabilities = createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-09-20T00:00:00.000Z"), records: [{
        version: 2, providerType, endpointIdentity: "endpoint", model: "frozen-model", routeConfigHash: capabilityRouteConfigHash({}), adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery",
        castEvidence: true as const, schemaHash: getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v3").schemaHash, streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z",
        expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: true }] });
      const c = await claim(); c.value.execution = await prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports, responseFormatCapabilities });
      const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
      await createCastDiscoveryExtractor({ executor: { execute } }).extract(c.value);
      const sent = execute.mock.calls[0]![0].preparedRequest!;
      expect(JSON.parse(sent.body)).toMatchObject({ max_tokens: limit });
      // What the answer cannot use is room for the turn.
      expect(sent.budgetAudit).toMatchObject({ inputLimit: 65_536 - limit, outputReserveTokens: limit });
    });
  it("fails closed for snapshots without frozen admission", async () => {
    const f = await claim(); delete f.value.execution.admission;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => result);
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(f.value)).rejects.toMatchObject({ diagnostic: "provider_failed" });
    expect(execute).not.toHaveBeenCalled();
  });
  it("logs the safe provider failure fields and never the provider message", async () => {
    const f = await claim(), warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    const cause = Object.assign(new Error("secret story text"), { responseFormatDiagnosticCode: "response_format_unsupported" });
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => {
      throw new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "secret story text", id, { cause }, { providerFailure: {
        version: 1, source: "http_error", httpStatus: 400, upstreamStatus: 400, reason: "unknown", limitSource: "unknown", retryAfterMs: null, retryAt: null,
        observedAt: "2026-12-08T00:00:00.000Z", upstreamCode: null, providerName: null, rateLimit: null, successfulResponseStarted: false,
        emittedOutput: false, metadataStatus: "recognized" } });
    });
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(f.value)).rejects.toMatchObject({ diagnostic: "provider_failed" });
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "cast_discovery_provider_failed", jobId: id, turnNumber: 1, model: "frozen-model",
      preset: "fixture", httpStatus: 400, physicalAttemptId: id, responseFormatDiagnosticCode: "response_format_unsupported" }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("secret story text");
    warn.mockRestore();
  });
  it("reports a capacity deadline as provider_timeout", async () => {
    const f = await claim();
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => {
      throw new PreparedRouteTerminalError("prepared_route_deadline_exceeded", "deadline", "Capacity deadline exceeded");
    });
    await expect(createCastDiscoveryExtractor({ executor: { execute } }).extract(f.value)).rejects.toMatchObject({ diagnostic: "provider_timeout" });
  });
});
