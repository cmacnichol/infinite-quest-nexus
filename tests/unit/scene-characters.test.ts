import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import { renderSceneCharacters } from "../../apps/web/src/character-editor/scene-characters.js";
import { isNewSceneName } from "../../packages/domain/src/cast-scene.js";
import { buildSceneSuggestionInput } from "../../services/runtime/src/cast-scene-suggestions.js";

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
