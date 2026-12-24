import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../packages/logger/src/index.js";
import { ContextBudgetError } from "../../packages/story-engine/src/context-budget.js";
import { PreparedRouteTerminalError } from "../../packages/story-engine/src/preset-route-execution.js";
import { ProviderHttpError } from "../../packages/story-engine/src/providers.js";
import { RuntimeSourceAuthoringBudgetError } from "../../services/runtime/src/source-authoring-budget.js";
import { AuthoringResponseError } from "../../services/runtime/src/authoring-response-adapter.js";
import { auxiliaryTextExecutionSnapshotHash, auxiliaryTextExecutionSnapshotSchema } from "../../packages/contracts/src/auxiliary-text-execution.js";
import { createAuxiliaryTurnPreparation } from "../../services/runtime/src/auxiliary-choice-repair.js";
import { UnverifiedAuthoringModelError } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import { createAuxiliaryTextResolver, fitsTextExecution, runWithAuxiliary, UnusableAnswerError, type ResolvedAuxiliaryText } from "../../services/runtime/src/auxiliary-text.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { openAiOutputSchemaVersions, type ProviderOutputSchemaOperationV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { capabilityRouteConfigHash } from "../../packages/contracts/src/provider-capability-identity.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222";
const storyId = "33333333-3333-4333-8333-333333333333", auxiliaryId = "44444444-4444-4444-8444-444444444444", namedId = "55555555-5555-4555-8555-555555555555";
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
afterEach(() => { warn.mockRestore(); });

describe("the choice of a model for a task", () => {
  function ports(auxiliary: unknown, story: unknown = { status: "resolved", providerProfileId: storyId, model: "story-model" }, choice: string | null | Error = "default") {
    return {
      readCampaignChoice: vi.fn(async (_owner: string, _campaign: string) => { if (choice instanceof Error) throw choice; return choice; }),
      resolveDirect: vi.fn(async (request: { providerRole: string }) => {
        const answer = request.providerRole === "auxiliary" ? auxiliary : story;
        if (answer instanceof Error) throw answer;
        return answer as never;
      }),
      loadTextExecution: vi.fn(async (_owner: string, id: string, providerRole: "text" | "auxiliary", model?: string) => ({ id, providerRole, model }) as unknown as RuntimeTextExecution)
    };
  }
  const chosen = { status: "resolved", providerProfileId: auxiliaryId, model: "auxiliary-model" }, unconfigured = { status: "unconfigured", requestedRole: "auxiliary", resolvedRole: null };

  it("takes the default Auxiliary model, and looks for the story model only when it is asked for", async () => {
    const p = ports(chosen), resolved = await createAuxiliaryTextResolver(p)({ ownerUserId, campaignId, storyProviderProfileId: storyId });
    expect(resolved.auxiliary).toEqual({ source: "default_auxiliary", execution: { id: auxiliaryId, providerRole: "auxiliary", model: "auxiliary-model" } });
    expect(p.resolveDirect.mock.calls).toEqual([[{ ownerUserId, providerRole: "auxiliary" }]]);
    expect(await resolved.story()).toEqual({ id: storyId, providerRole: "text", model: "story-model" });
    expect(p.resolveDirect).toHaveBeenLastCalledWith({ ownerUserId, providerRole: "text", selectedProviderProfileId: storyId });
  });
  it("leaves the work to the story model without a word when no Auxiliary model is enabled", async () => {
    const p = ports(unconfigured), resolved = await createAuxiliaryTextResolver(p)({ ownerUserId, campaignId, storyProviderProfileId: null });
    expect(resolved.auxiliary).toBeNull(); expect(warn).not.toHaveBeenCalled();
    await resolved.story(); expect(p.resolveDirect).toHaveBeenLastCalledWith({ ownerUserId, providerRole: "text" });
  });
  it("logs an Auxiliary model that cannot be used, by ids only, and leaves the work to the story model", async () => {
    expect((await createAuxiliaryTextResolver(ports(new Error("Select a model for this private canary.")))({ ownerUserId, campaignId })).auxiliary).toBeNull();
    expect(warn).toHaveBeenLastCalledWith({ event: "auxiliary_model_unavailable", source: "default_auxiliary", reason: "profile_not_usable", campaignId });
    const p = ports(chosen); p.loadTextExecution.mockRejectedValue(new Error("private canary"));
    expect((await createAuxiliaryTextResolver(p)({ ownerUserId })).auxiliary).toBeNull();
    expect(warn).toHaveBeenLastCalledWith({ event: "auxiliary_model_unavailable", source: "default_auxiliary", reason: "profile_not_loaded", providerProfileId: auxiliaryId });
  });
  it("takes the profile that the campaign names, and says that the campaign chose it", async () => {
    const p = ports({ ...chosen, providerProfileId: namedId, model: "named-model" }, undefined, namedId), resolved = await createAuxiliaryTextResolver(p)({ ownerUserId, campaignId, storyProviderProfileId: storyId });
    expect(resolved.auxiliary).toEqual({ source: "campaign_auxiliary", execution: { id: namedId, providerRole: "auxiliary", model: "named-model" } });
    expect(p.readCampaignChoice.mock.calls).toEqual([[ownerUserId, campaignId]]);
    expect(p.resolveDirect.mock.calls).toEqual([[{ ownerUserId, providerRole: "auxiliary", selectedProviderProfileId: namedId }]]);
  });
  it("asks no Auxiliary model for a campaign that chose its story model, and logs nothing", async () => {
    const p = ports(chosen, undefined, "story"), resolved = await createAuxiliaryTextResolver(p)({ ownerUserId, campaignId, storyProviderProfileId: storyId });
    expect(resolved.auxiliary).toBeNull(); expect(p.resolveDirect).not.toHaveBeenCalled(); expect(p.loadTextExecution).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
    expect(await resolved.story()).toMatchObject({ id: storyId });
  });
  it("never puts the default Auxiliary model in the place of a named profile that is disabled or cannot be loaded", async () => {
    const disabled = ports(new Error("Enabled auxiliary provider profile not found."), undefined, namedId), resolved = await createAuxiliaryTextResolver(disabled)({ ownerUserId, campaignId, storyProviderProfileId: storyId });
    expect(resolved.auxiliary).toBeNull(); expect(disabled.resolveDirect).toHaveBeenCalledTimes(1); expect(disabled.loadTextExecution).not.toHaveBeenCalled();
    expect(warn).toHaveBeenLastCalledWith({ event: "auxiliary_model_unavailable", source: "campaign_auxiliary", reason: "profile_not_usable", campaignId, providerProfileId: namedId });
    expect(await resolved.story()).toMatchObject({ id: storyId });
    const broken = ports({ ...chosen, providerProfileId: namedId }, undefined, namedId); broken.loadTextExecution.mockRejectedValue(new Error("private canary"));
    expect((await createAuxiliaryTextResolver(broken)({ ownerUserId, campaignId })).auxiliary).toBeNull(); expect(broken.resolveDirect).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith({ event: "auxiliary_model_unavailable", source: "campaign_auxiliary", reason: "profile_not_loaded", campaignId, providerProfileId: namedId });
  });
  it.each([["the read fails", new Error("private canary")], ["there is no such campaign", null]])("leaves the work to the story model when %s, because the campaign may keep its text away from the default one", async (_name, choice) => {
    const p = ports(chosen, undefined, choice), resolved = await createAuxiliaryTextResolver(p)({ ownerUserId, campaignId });
    expect(resolved.auxiliary).toBeNull(); expect(p.resolveDirect).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([[{ event: "auxiliary_model_unavailable", source: "campaign_auxiliary", reason: "choice_not_read", campaignId }]]);
  });
  it("keeps the choice that a job was queued with, and reads the present one for a job without any", async () => {
    const p = ports(chosen, undefined, "story"), resolve = createAuxiliaryTextResolver(p);
    expect((await resolve({ ownerUserId, campaignId, queuedChoice: "default" })).auxiliary).toMatchObject({ source: "default_auxiliary" });
    expect((await resolve({ ownerUserId, campaignId, queuedChoice: auxiliaryId })).auxiliary).toMatchObject({ source: "campaign_auxiliary" });
    expect(p.readCampaignChoice).not.toHaveBeenCalled();
    expect((await resolve({ ownerUserId, campaignId, queuedChoice: null })).auxiliary).toBeNull(); expect(p.readCampaignChoice).toHaveBeenCalledTimes(1);
    expect((await createAuxiliaryTextResolver(ports(chosen))({ ownerUserId, campaignId, queuedChoice: "story" })).auxiliary).toBeNull();
  });
  it("uses the default Auxiliary model for work without a campaign, and reads no choice", async () => {
    const p = ports(chosen, undefined, "story");
    expect((await createAuxiliaryTextResolver(p)({ ownerUserId })).auxiliary).toMatchObject({ source: "default_auxiliary" }); expect(p.readCampaignChoice).not.toHaveBeenCalled();
  });
  it("keeps today's answers for the story model: none, and an error for a named profile that is disabled", async () => {
    expect(await (await createAuxiliaryTextResolver(ports(unconfigured, { status: "unconfigured" }))({ ownerUserId })).story()).toBeNull();
    const disabled = await createAuxiliaryTextResolver(ports(unconfigured, new Error("Enabled text provider profile not found.")))({ ownerUserId, storyProviderProfileId: storyId });
    await expect(disabled.story()).rejects.toThrow("Enabled text provider profile not found.");
  });
});

describe("a task on the Auxiliary model", () => {
  const auxiliary = { source: "default_auxiliary" as const, execution: { id: auxiliaryId } as RuntimeTextExecution }, storyModel = { id: storyId } as RuntimeTextExecution;
  const context = { task: "test_task", campaignId }, unconfigured = () => new Error("no provider");
  const resolved = (extra: Partial<ResolvedAuxiliaryText> = {}) => ({ auxiliary, story: vi.fn(async (): Promise<RuntimeTextExecution | null> => storyModel), ...extra });
  const failure = (code: "invalid_authoring_output" | "authoring_output_limit" | "authoring_context_exceeded" | "authoring_provider_timeout" | "authoring_cancelled") => new AuthoringResponseError({ code, stage: "character", retryable: false, issues: [] });

  it("runs once there, and never looks up the story model", async () => {
    const models = resolved(), run = vi.fn(async (execution: RuntimeTextExecution, source: string) => `${execution.id} ${source}`);
    expect(await runWithAuxiliary({ resolved: models, run, unconfigured, context })).toBe(`${auxiliaryId} default_auxiliary`);
    expect(run).toHaveBeenCalledTimes(1); expect(models.story).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it("runs once on the story model when there is none, also when that run fails", async () => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, _source: string) => { throw new Error("down"); });
    await expect(runWithAuxiliary({ resolved: resolved({ auxiliary: null }), run, unconfigured, context })).rejects.toThrow("down");
    expect(run.mock.calls).toEqual([[storyModel, "story"]]); expect(warn).not.toHaveBeenCalled();
  });
  it.each([
    ["a provider that is down", new Error("socket hang up private canary"), "provider_failed"], ["a timeout", failure("authoring_provider_timeout"), "provider_failed"],
    ["an answer that is still wrong after its repair", failure("invalid_authoring_output"), "invalid_output"], ["an answer that was cut", failure("authoring_output_limit"), "invalid_output"],
    ["an answer the task refuses", new UnusableAnswerError(["private canary"]), "invalid_output"], ["an answer of another shape", new z.ZodError([]), "invalid_output"],
    ["a request the provider finds too long", failure("authoring_context_exceeded"), "too_large"], ["a request over the checked limit", new ContextBudgetError("context_budget_exceeded", 2, 1), "too_large"],
    ["a request over the limit of its native route", new RuntimeSourceAuthoringBudgetError("private canary"), "too_large"],
    ["a native route whose provider is down", new PreparedRouteTerminalError("prepared_route_exhausted", "provider_unavailable", "private canary"), "provider_failed"],
    ["a native route that lost its claim", new PreparedRouteTerminalError("prepared_route_lease_lost", "cancelled", "private canary"), "provider_failed"],
    ["an answer from another model than the native route asked", new PreparedRouteTerminalError("prepared_route_terminal", "invalid_identity", "private canary"), "invalid_output"],
    ["a native request the provider finds too long", new PreparedRouteTerminalError("prepared_route_terminal", "unknown", "private canary", null, { cause: new ProviderHttpError(413, null, "private canary") }), "too_large"],
    ["a model without the verification that its profile requires", new UnverifiedAuthoringModelError(new Error("private canary")), "schema_not_verified"]
  ])("tries once with the story model after %s", async (_name, error, reason) => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, source: string) => { if (source !== "story") throw error; return source; });
    expect(await runWithAuxiliary({ resolved: resolved(), run, unconfigured, context, fatal: () => false })).toBe("story");
    expect(run.mock.calls.map(([execution]) => execution.id)).toEqual([auxiliaryId, storyId]);
    expect(warn.mock.calls).toEqual([[{ event: "auxiliary_model_fallback", ...context, source: "default_auxiliary", reason, providerProfileId: auxiliaryId, storyProviderProfileId: storyId }]]);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });
  it.each([["the task calls fatal", new Error("claim lost"), () => true], ["of a cancelled task", failure("authoring_cancelled"), () => false]])("does not try again after an error that %s", async (_name, error, fatal) => {
    const models = resolved(), run = vi.fn(async () => { throw error; });
    await expect(runWithAuxiliary({ resolved: models, run, unconfigured, context, fatal })).rejects.toBe(error);
    expect(run).toHaveBeenCalledTimes(1); expect(models.story).not.toHaveBeenCalled();
  });
  it("reports the last model's error, and the Auxiliary model's when there is no story model", async () => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, source: string) => { throw new Error(`${source} failed`); });
    await expect(runWithAuxiliary({ resolved: resolved(), run, unconfigured, context })).rejects.toThrow("story failed"); expect(run).toHaveBeenCalledTimes(2);
    const none = { story: async () => null };
    await expect(runWithAuxiliary({ resolved: resolved(none), run, unconfigured, context })).rejects.toThrow("default_auxiliary failed");
    await expect(runWithAuxiliary({ resolved: resolved({ ...none, auxiliary: null }), run, unconfigured, context })).rejects.toThrow("no provider");
  });
  it("measures a request against the window without its output reserve", () => {
    const request = { systemPrompt: "Rules.", input: "word ".repeat(600), maxOutputTokens: 1000 }, model = { contextWindowTokens: 4000, maxOutputTokens: 2500 };
    expect(fitsTextExecution(model, request)).toBe(true);
    // A native plan keeps the profile's whole output limit free.
    expect(fitsTextExecution(model, request, true)).toBe(false);
    expect(fitsTextExecution({ ...model, contextWindowTokens: 3000 }, request)).toBe(false);
  });
});

describe("the Auxiliary model of a Storyteller turn, chosen when the turn is queued", () => {
  const scope = { ownerUserId, campaignId }, endpointIdentity = "e".repeat(64);
  const execution = (changes: object = {}) => ({ id: auxiliaryId, providerRole: "auxiliary", providerType: "openai_compatible", model: "auxiliary-model", authorityRevision: "a".repeat(64), endpointIdentity, contextWindowTokens: 32_000, maxOutputTokens: 4000,
    configuration: { textResponseFormatPolicy: "auto" }, baseUrl: "http://private-host.test", ...changes }) as unknown as RuntimeTextExecution;
  function prepare(options: { auxiliary?: RuntimeTextExecution | null | Error; nativePlans?: boolean; ports?: object; capabilities?: object; timeoutMs?: number; style?: string } = {}) {
    const query = vi.fn(async () => ({ rows: [{ story: storyId, style: options.style ?? "flexible_scene" }] })), answer = options.auxiliary === undefined ? execution() : options.auxiliary;
    const resolveAuxiliaryText = vi.fn(async (_request: object) => { if (answer instanceof Error) throw answer; return { auxiliary: answer && { source: "campaign_auxiliary" as const, execution: answer }, story: async () => null }; });
    const run = createAuxiliaryTurnPreparation({ query } as never, { resolveAuxiliaryText, ...(options.ports ? { authoringTextPlans: { ports: options.ports, responseFormatCapabilities: options.capabilities } } : {}) } as never, { nativePlans: options.nativePlans ?? false, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}) });
    return { resolveAuxiliaryText, run: () => run(scope) };
  }
  const unavailable = (reason: string) => ({ event: "auxiliary_model_unavailable", task: "choice_repair", source: "campaign_auxiliary", providerProfileId: auxiliaryId, campaignId, reason });

  it("saves ids and revisions, but no address and no key, and asks with the campaign's story profile", async () => {
    const p = prepare(), snapshot = await p.run();
    expect(p.resolveAuxiliaryText).toHaveBeenCalledWith({ ...scope, storyProviderProfileId: storyId });
    expect(auxiliaryTextExecutionSnapshotSchema.parse(snapshot)).toEqual({ version: 1, source: "campaign_auxiliary", providerProfileId: auxiliaryId, model: "auxiliary-model", authorityRevision: "a".repeat(64), endpointIdentity, route: null, snapshotHash: expect.any(String) });
    expect(JSON.stringify(snapshot)).not.toContain("private-host"); expect(warn).not.toHaveBeenCalled();
  });
  it("refuses saved data that was changed", async () => {
    const snapshot = (await prepare().run())!, changed = { ...snapshot, model: "another-model" };
    expect(auxiliaryTextExecutionSnapshotSchema.safeParse(changed).success).toBe(false);
    expect(auxiliaryTextExecutionSnapshotSchema.safeParse({ ...changed, snapshotHash: auxiliaryTextExecutionSnapshotHash(changed) }).success).toBe(true);
  });
  it("saves nothing without an Auxiliary model, and does not look for one in a Game", async () => {
    expect(await prepare({ auxiliary: null }).run()).toBeUndefined();
    for (const style of ["action_only", "flexible_action"]) { const game = prepare({ style }); expect(await game.run()).toBeUndefined(); expect(game.resolveAuxiliaryText).not.toHaveBeenCalled(); }
    expect(warn).not.toHaveBeenCalled();
  });
  it("never holds up the turn: it logs a reason by ids only", async () => {
    expect(await prepare({ auxiliary: new Error("private canary") }).run()).toBeUndefined();
    expect(warn).toHaveBeenLastCalledWith({ event: "auxiliary_model_unavailable", task: "choice_repair", campaignId, reason: "not_prepared" });
    const preset = execution({ providerType: "openrouter", textSelection: { kind: "openrouter_preset", slug: "small" }, configuration: {} });
    expect(await prepare({ auxiliary: preset }).run()).toBeUndefined(); expect(warn).toHaveBeenLastCalledWith(unavailable("native_text_execution_unavailable"));
    expect(await prepare({ auxiliary: preset, nativePlans: true }).run()).toBeUndefined(); expect(warn).toHaveBeenLastCalledWith(unavailable("native_text_execution_unavailable"));
    const ports = { resolvePreset: async () => { throw new Error("private canary"); }, discoverModels: async () => [] };
    expect(await prepare({ auxiliary: preset, nativePlans: true, ports }).run()).toBeUndefined(); expect(warn).toHaveBeenLastCalledWith(unavailable("not_prepared"));
    const slow = { ...ports, resolvePreset: () => new Promise(() => undefined) };
    expect(await prepare({ auxiliary: preset, nativePlans: true, ports: slow, timeoutMs: 5 }).run()).toBeUndefined(); expect(warn).toHaveBeenLastCalledWith(unavailable("not_prepared"));
    expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });
  it("with Require verified schema, needs a verification for choices", async () => {
    const configuration = { textResponseFormatPolicy: "required" }, model = "gpt-5.4";
    const verified = (...operations: ProviderOutputSchemaOperationV2[]) => createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-12-15T00:00:00Z"), records: operations.map((operation) => {
      const schema = openAiOutputSchemaVersions(operation)[0]!;
      return { version: 2, providerType: "openai", endpointIdentity, model, routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming: false,
        verifiedAt: "2026-12-14T00:00:00.000Z", expiresAt: "2027-01-13T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects };
    }) });
    const auxiliary = execution({ providerType: "openai", model, configuration, executionRevision: "b".repeat(64), name: "Small", temperature: 0, requestTimeoutMs: 30_000 });
    const ports = { resolvePreset: async () => { throw new Error("Unexpected preset."); }, discoverModels: async ({ modelIds }: { modelIds: string[] }) => modelIds.map((id) => ({ id, contextWindowTokens: 16_000, maxOutputTokens: 2000 })) };
    const snapshot = await prepare({ auxiliary, nativePlans: true, ports, capabilities: verified("choices") }).run();
    expect(Object.keys(snapshot!.route!.responseContracts.contracts)).toEqual(["choices:nonstream"]);
    expect(snapshot!.route).toMatchObject({ providerType: "openai", effectiveContextWindowTokens: 16_000, effectiveOutputTokens: 2000 });
    expect(warn).not.toHaveBeenCalled();
    expect(await prepare({ auxiliary, nativePlans: true, ports, capabilities: verified("cast_draft") }).run()).toBeUndefined();
    expect(warn).toHaveBeenLastCalledWith(unavailable("schema_not_verified"));
  });
});
