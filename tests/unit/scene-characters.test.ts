import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderSceneCharacters } from "../../apps/web/src/character-editor/scene-characters.js";
import { isNewSceneName } from "../../packages/domain/src/cast-scene.js";
import { buildSceneSuggestionInput, createSceneSuggestions } from "../../services/runtime/src/cast-scene-suggestions.js";
import { CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1 } from "../../packages/contracts/src/index.js";
import { logger } from "../../packages/logger/src/index.js";
import { auxiliaryProfileId, withAuxiliaryText, type AuxiliaryMock } from "../helpers/auxiliary-text.js";
import { nativeTextPlans, nativeTextProfile, type StructuredOutput } from "../helpers/native-text-plans.js";

const corin = { name: "Corin Vale", role: "Ferry pilot", personality: "Talks to the river." }, boundary = { turnNumber: 3, timelineRevision: 1 };
const settle = () => new Promise(resolve => setTimeout(resolve, 0));
function setup(overrides: Record<string, unknown> = {}) {
  const { document, window } = parseHTML("<html><body><section></section></body></html>"), host = document.querySelector<HTMLElement>("section")!;
  const options = { blocked: vi.fn(async (): Promise<string | null> => null), suggest: vi.fn(async () => ({ boundary, castRevision: 7, suggestions: [corin, { ...corin, name: "<b>Edda</b>" }] })), add: vi.fn(async () => {}), explain: (error: unknown) => (error as Error).message, ...overrides };
  renderSceneCharacters(host, options as never);
  const button = (text: string) => [...host.querySelectorAll("button")].find(item => item.textContent === text)!;
  return { host, options, window, button, status: () => host.querySelector('[role="status"]')!.textContent, async click(text: string) { button(text).dispatchEvent(new window.Event("click")); await settle(); } };
}

describe("New character for this scene", () => {
  it("shows each suggestion as text, and adds the chosen one with the revisions it was made for", async () => {
    const view = setup(); view.host.querySelector("textarea")!.value = " From the river "; await view.click("Suggest characters");
    expect(view.options.suggest).toHaveBeenCalledWith("From the river"); expect(view.options.add).not.toHaveBeenCalled();
    expect([...view.host.querySelectorAll("h2")].map(item => item.textContent)).toEqual(["Corin Vale", "<b>Edda</b>"]); expect(view.host.querySelector("b")).toBeNull();
    await view.click("Add Corin Vale"); expect(view.options.add).toHaveBeenCalledWith(corin, { expectedCastRevision: 7, expectedBoundary: boundary });
  });
  it("makes no call while a generation runs", async () => {
    const view = setup({ blocked: async () => "Wait for the turn." }); await view.click("Suggest characters");
    expect(view.options.suggest).not.toHaveBeenCalled(); expect(view.status()).toBe("Wait for the turn."); expect(view.button("Suggest characters").disabled).toBe(false);
  });
  it("keeps the suggestions after a failed add, and says when none fitted", async () => {
    const view = setup({ add: async () => { throw new Error("The cast changed."); } }); await view.click("Suggest characters"); await view.click("Add Corin Vale");
    expect(view.status()).toBe("The cast changed."); expect(view.button("Add Corin Vale").disabled).toBe(false);
    const none = setup({ suggest: async () => ({ boundary, castRevision: 7, suggestions: [] }) }); await none.click("Suggest characters"); expect(none.status()).toContain("No suggestion fitted.");
  });
  it.each([["Corin Vale", true], ["Rose Hunter", true], ["mara venn", false], ["Mara", false], ["Captain", false], ["the old innkeeper", false], ["The Villagers", false], ["You", false], ["the tide", false], [" ", false]])("judges the name %j", (name, expected) => {
    expect(isNewSceneName(name, ["Mara Venn", "Iven"], ["The Tide"])).toBe(expected);
  });
  it("cuts the names and the scene until the input fits", () => {
    const context = { boundary, castRevision: 1, knownNames: Array.from({ length: 80 }, (_, index) => `Person Number${index}`), nonCharacterRules: [], location: "Pier", textProviderProfileId: null, worldContent: { world: { premise: "A coast." } }, storyStyle: "", latestScene: "Rain. ".repeat(900) };
    const full = buildSceneSuggestionInput(context), small = buildSceneSuggestionInput(context, "", 900);
    expect(full.existingNames).toHaveLength(80); expect(small.existingNames).toHaveLength(20); expect(small.latestScene.length).toBeLessThan(full.latestScene.length); expect(small.location).toBe("Pier");
  });
});

describe("scene character suggestions and the Auxiliary model", () => {
  const ownerUserId = "11111111-1111-4111-8111-111111111111", campaignId = "22222222-2222-4222-8222-222222222222", storyId = "33333333-3333-4333-8333-333333333333";
  const context = { boundary, castRevision: 7, knownNames: ["Mara Venn"], nonCharacterRules: [], location: "Pier", textProviderProfileId: storyId, worldContent: { world: { premise: "A coast." } }, storyStyle: "", latestScene: "Rain. ".repeat(900) };
  const answer = (content: unknown) => ({ content: typeof content === "string" ? content : JSON.stringify(content), responseId: "r", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 0, outputTokens: 0, totalTokens: 0 }, reportedCost: null, rawMetadata: {} });
  const seeds = (name: string) => ({ seeds: [{ name, role: "Ferry pilot", concept: "Talks to the river." }] });
  function tasks(auxiliary: AuxiliaryMock | null = null, contextWindowTokens = 100_000) {
    const execute = vi.fn().mockResolvedValue(answer(seeds("Story Person")));
    const providers = withAuxiliaryText({ resolution: { resolveDirect: vi.fn().mockResolvedValue({ status: "resolved", providerProfileId: storyId, model: "m" }) }, execution: { text: vi.fn().mockResolvedValue({ execute, model: "m", contextWindowTokens, maxOutputTokens: 1000 }) } }, () => auxiliary);
    const suggest = createSceneSuggestions({ sceneContext: vi.fn().mockResolvedValue(context) } as never, providers as never);
    return { execute, providers, names: async () => (await suggest({ ownerUserId, campaignId }, { expectedCastRevision: 7, expectedBoundary: boundary, direction: "From the river" })).suggestions.map(item => item.name) };
  }
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never); });
  afterEach(() => { warn.mockRestore(); });

  it("asks the Auxiliary model, and not the story model", async () => {
    const execute = vi.fn().mockResolvedValue(answer(seeds("Auxiliary Person"))), view = tasks({ execute });
    expect(await view.names()).toEqual(["Auxiliary Person"]); expect(execute).toHaveBeenCalledTimes(1); expect(view.providers.resolution.resolveDirect).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it.each([["an empty entry", { seeds: [...seeds("Auxiliary Person").seeds, {}] }], ["an incomplete character", { seeds: [...seeds("Auxiliary Person").seeds, { name: "Oren", role: "Watcher" }] }], ["a field that nobody asked for", { ...seeds("Auxiliary Person"), count: 4 }]])("uses the answer of the Auxiliary model when it ends with %s", async (_name, output) => {
    const execute = vi.fn().mockResolvedValue(answer(output)), view = tasks({ execute });
    expect(await view.names()).toEqual(["Auxiliary Person"]); expect(execute).toHaveBeenCalledTimes(1); expect(view.execute).not.toHaveBeenCalled(); expect(warn).not.toHaveBeenCalled();
  });
  it("sends the same request as before to the same model when no Auxiliary model is set, or it is disabled", async () => {
    const view = tasks(null, 2600); expect(await view.names()).toEqual(["Story Person"]);
    // The window of 2,600 tokens leaves 1,340 after the reserve, so the scene is cut exactly as it was.
    const input = buildSceneSuggestionInput(context as never, "From the river", 1340); expect(input.latestScene.length).toBeLessThan(context.latestScene.trim().length);
    expect(view.execute.mock.calls).toEqual([[{ systemPrompt: CAST_SCENE_SUGGESTION_SYSTEM_PROMPT_V1, input: JSON.stringify(input), responseFormatFallback: "forbid", maxOutputTokens: 2048 }]]);
    expect(view.providers.resolution.resolveDirect.mock.calls).toEqual([[{ ownerUserId, providerRole: "text", selectedProviderProfileId: storyId }]]);
    expect(view.providers.execution.text.mock.calls).toEqual([[{ ownerUserId }, storyId, "text", "m"]]); expect(warn).not.toHaveBeenCalled();
  });
  it("leaves the work to the story model when the Auxiliary model cannot be used, or is too small", async () => {
    expect(await tasks(new Error("Select a model for this auxiliary provider profile.")).names()).toEqual(["Story Person"]);
    expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: "auxiliary_model_unavailable" }));
    const execute = vi.fn(), view = tasks({ execute, contextWindowTokens: 2600 }); expect(await view.names()).toEqual(["Story Person"]);
    expect(execute).not.toHaveBeenCalled(); expect(JSON.parse(view.execute.mock.calls[0]![0].input).latestScene).toBe(context.latestScene.trim());
    expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: "auxiliary_model_fallback", task: "cast_scene_suggestion", reason: "too_large", providerProfileId: auxiliaryProfileId, storyProviderProfileId: storyId }));
  });
  it.each([
    ["fails", 1, "provider_failed", () => Promise.reject(new Error("private canary"))],
    ["gives an answer of another shape twice", 2, "invalid_output", async () => answer("I cannot help with the private canary.")],
    ["names only people the story already has", 1, "invalid_output", async () => answer(seeds("Mara Venn"))]
  ])("asks the story model once when the Auxiliary model %s", async (_name, calls, reason, reply) => {
    const execute = vi.fn().mockImplementation(reply), view = tasks({ execute });
    expect(await view.names()).toEqual(["Story Person"]); expect(execute).toHaveBeenCalledTimes(calls); expect(view.execute).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls).toEqual([[expect.objectContaining({ event: "auxiliary_model_fallback", reason })]]); expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });
  it("shows the usual error when the story model fails too, and logs why", async () => {
    const view = tasks({ execute: vi.fn().mockRejectedValue(new Error("down")) }); view.execute.mockReset().mockRejectedValue(new Error("private canary"));
    await expect(view.names()).rejects.toMatchObject({ code: "cast_discovery_unavailable" }); expect(view.execute).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenLastCalledWith({ event: "cast_scene_suggestions_failed", campaignId, diagnostic: "provider_failed" });
    view.execute.mockReset().mockResolvedValue(answer("I cannot help with the private canary."));
    await expect(view.names()).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(warn).toHaveBeenLastCalledWith(expect.objectContaining({ event: "cast_scene_suggestions_failed", diagnostic: "invalid_authoring_output" })); expect(JSON.stringify(warn.mock.calls)).not.toContain("canary");
  });

  describe("with native text plans and a model without a verification", () => {
    function native(structuredOutput: StructuredOutput, verified: "cast_suggestion"[] = [], extra: Record<string, unknown> = {}) {
      const profile = nativeTextProfile(structuredOutput, { id: storyId, ...extra }), plans = nativeTextPlans(profile, verified), execute = vi.fn().mockResolvedValue(answer(seeds("Story Person")));
      plans.execute.mockResolvedValue(answer(seeds("Schema Person")));
      const providers = withAuxiliaryText({ resolution: { resolveDirect: async () => ({ status: "resolved", providerProfileId: storyId, model: profile.model }) }, execution: { text: async () => ({ ...profile, execute }) } });
      const suggest = createSceneSuggestions({ sceneContext: async () => context } as never, { ...providers, authoringTextPlans: plans.options } as never);
      return { execute, sent: () => [execute.mock.calls.length, plans.execute.mock.calls.length], names: async () => (await suggest({ ownerUserId, campaignId }, { expectedCastRevision: 7, expectedBoundary: boundary })).suggestions.map(item => item.name) };
    }
    it.each(["legacy", "auto"] as const)("asks for plain JSON with %s", async (structuredOutput) => {
      const view = native(structuredOutput); expect(await view.names()).toEqual(["Story Person"]); expect(view.sent()).toEqual([1, 0]);
      const verified = native("auto", ["cast_suggestion"]); expect(await verified.names()).toEqual(["Schema Person"]); expect(verified.sent()).toEqual([0, 1]);
    });
    it("keeps the saved request overrides in plain JSON", async () => {
      const view = native("legacy", [], { configuration: { textResponseFormatPolicy: "legacy", textExecutionOverrides: { parameters: { max_tokens: 700 } } } });
      await view.names(); expect(view.execute.mock.calls[0]![1]).toEqual({ maxOutputTokens: 700, temperature: 0.4 });
    });
    it("says in the log and to the player that a model which requires a schema is not verified", async () => {
      const view = native("required"); await expect(view.names()).rejects.toMatchObject({ code: "cast_model_unverified", explanation: expect.stringContaining("Structured output") }); expect(view.sent()).toEqual([0, 0]);
      expect(warn.mock.calls).toEqual([[{ event: "cast_scene_suggestions_failed", campaignId, diagnostic: "schema_not_verified" }]]);
    });
  });
});
