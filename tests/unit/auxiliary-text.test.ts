import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { logger } from "../../packages/logger/src/index.js";
import { ContextBudgetError } from "../../packages/story-engine/src/context-budget.js";
import { AuthoringResponseError } from "../../services/runtime/src/authoring-response-adapter.js";
import { createAuxiliaryTextResolver, fitsTextExecution, runWithAuxiliary, UnusableAnswerError, type ResolvedAuxiliaryText } from "../../services/runtime/src/auxiliary-text.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";

const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222";
const storyId = "33333333-3333-4333-8333-333333333333", auxiliaryId = "44444444-4444-4444-8444-444444444444";
let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
afterEach(() => { warn.mockRestore(); });

describe("the choice of a model for a task", () => {
  function ports(auxiliary: unknown, story: unknown = { status: "resolved", providerProfileId: storyId, model: "story-model" }) {
    return {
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
    expect(await runWithAuxiliary({ resolved: models, run, unconfigured, context, fits: () => true })).toBe(`${auxiliaryId} default_auxiliary`);
    expect(run).toHaveBeenCalledTimes(1); expect(models.story).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it("runs once on the story model when there is none, also when that run fails", async () => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, _source: string) => { throw new Error("down"); }), fits = vi.fn();
    await expect(runWithAuxiliary({ resolved: resolved({ auxiliary: null }), run, unconfigured, context, fits })).rejects.toThrow("down");
    expect(run.mock.calls).toEqual([[storyModel, "story"]]); expect(fits).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it("sends a request that is too large to the story model alone", async () => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, source: string) => source);
    expect(await runWithAuxiliary({ resolved: resolved(), run, unconfigured, context, fits: () => false })).toBe("story"); expect(run).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith({ event: "auxiliary_model_fallback", ...context, source: "default_auxiliary", reason: "too_large", providerProfileId: auxiliaryId, storyProviderProfileId: storyId });
  });
  it.each([
    ["a provider that is down", new Error("socket hang up private canary"), "provider_failed"], ["a timeout", failure("authoring_provider_timeout"), "provider_failed"],
    ["an answer that is still wrong after its repair", failure("invalid_authoring_output"), "invalid_output"], ["an answer that was cut", failure("authoring_output_limit"), "invalid_output"],
    ["an answer the task refuses", new UnusableAnswerError(["private canary"]), "invalid_output"], ["an answer of another shape", new z.ZodError([]), "invalid_output"],
    ["a request the provider finds too long", failure("authoring_context_exceeded"), "too_large"], ["a request over the checked limit", new ContextBudgetError("context_budget_exceeded", 2, 1), "too_large"]
  ])("tries once with the story model after %s", async (_name, error, reason) => {
    const run = vi.fn(async (_execution: RuntimeTextExecution, source: string) => { if (source !== "story") throw error; return source; });
    expect(await runWithAuxiliary({ resolved: resolved(), run, unconfigured, context, fatal: () => false })).toBe("story");
    expect(run.mock.calls.map(([execution]) => execution.id)).toEqual([auxiliaryId, storyId]);
    expect(warn).toHaveBeenCalledTimes(1); expect(warn).toHaveBeenCalledWith(expect.objectContaining({ event: "auxiliary_model_fallback", task: "test_task", reason }));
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
    await expect(runWithAuxiliary({ resolved: resolved(none), run, unconfigured, context, fits: () => false })).rejects.toThrow("no provider");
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
