import { describe, expect, it, vi } from "vitest";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import type { PointOfViewSelection } from "../../packages/contracts/src/index.js";
import { createStoryTestComposition, createStoryTestDom, settleStoryTest } from "../fixtures/quiet-leaf-story.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const iven = "a1111111-1111-4111-8111-111111111111", sera = "a2222222-2222-4222-8222-222222222222";
const list: PointOfViewSelection = {
  playMode: "story_only", available: true, unavailableReason: null, startingCharacterId: iven, selectedCharacterId: iven, fallback: null,
  candidates: [
    { characterId: iven, name: "Iven", startingCharacter: true, status: "alive", thin: false, lastKnownLocation: null },
    { characterId: sera, name: "Sera", startingCharacter: false, status: "alive", thin: false, lastKnownLocation: null }
  ]
};
const presentations = {
  native: { draft: "[data-story-draft]", submit: "[data-action='continue-story']", retry: "[data-action='retry-latest-generation']", choice: "[data-story-choice]" },
  "web-awesome": { draft: "wa-textarea", submit: "[data-continue-story]", retry: "[data-retry-turn]", choice: ".story-choices__inline [data-choice-index]" }
} as const;

async function open(uiImplementation: keyof typeof presentations, turnControlStyle: "flexible_scene" | "flexible_action" = "flexible_scene", offered = list, leader?: string) {
  const dom = createStoryTestDom(), composition = createStoryTestComposition({ turnControlStyle, ...(leader ? { pointOfViewCharacterId: leader } : {}) });
  const pointOfView = vi.fn(async () => offered);
  const mounted = mountStoryPlayerPage(dom.root, { campaignId, turnNumber: null }, composition, { uiImplementation, cast: { pointOfView } as never });
  await settleStoryTest();
  const ui = presentations[uiImplementation], one = <T extends HTMLElement>(css: string) => dom.root.querySelector<T>(css)!;
  return {
    mounted, composition, pointOfView, one,
    select: () => dom.root.querySelector<HTMLSelectElement>("#pointOfViewSelect"),
    shown: () => [...dom.root.querySelectorAll<HTMLOptionElement>("#pointOfViewSelect option")].find((option) => option.selected)?.value,
    choices: () => dom.root.querySelectorAll(ui.choice).length,
    choose(id: string) {
      const select = one<HTMLSelectElement>("#pointOfViewSelect");
      for (const option of select.querySelectorAll("option")) option.selected = option.value === id;
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    },
    draft: () => one<HTMLTextAreaElement>(ui.draft),
    type(text: string) { const draft = one<HTMLTextAreaElement>(ui.draft); draft.value = text; draft.dispatchEvent(new dom.window.Event("input", { bubbles: true })); },
    click: (control: "submit" | "retry") => one(ui[control]).dispatchEvent(new dom.window.Event("click", { bubbles: true }))
  };
}

describe.each(["native", "web-awesome"] as const)("point of view in the %s Story page", (implementation) => {
  it("sends the chosen character, names them in the placeholder and hides the other character's choices", async () => {
    const page = await open(implementation);
    expect(page.draft().getAttribute("placeholder")).toBe("What does Iven do?");
    expect(page.choices()).toBe(2);
    const control = page.select();
    page.type("She looks outside.");
    page.choose(sera);
    expect(page.select()).toBe(control);
    expect(page.shown()).toBe(sera);
    expect(page.draft().getAttribute("placeholder")).toBe("What does Sera do?");
    expect(page.draft().value).toBe("She looks outside.");
    expect(page.choices()).toBe(0);
    page.click("submit");
    await settleStoryTest();
    expect(vi.mocked(page.composition.workflow.submit)).toHaveBeenCalledWith(campaignId, expect.objectContaining({
      operationKind: "append", request: expect.objectContaining({ action: "She looks outside.", pointOfViewCharacterId: sera })
    }));
    page.mounted.dispose();
  });

  it("shows the turn's own character while that turn is being replaced", async () => {
    const page = await open(implementation);
    page.choose(sera);
    page.click("retry");
    expect(page.shown()).toBe(iven);
    expect(page.select()!.disabled).toBe(true);
    page.mounted.dispose();
  });

  it("shows a replaced turn's character who is no longer available for new turns", async () => {
    const page = await open(implementation, "flexible_scene", { ...list, candidates: list.candidates.slice(0, 1), fallback: { reason: "not_eligible", previousName: "Sera" } }, sera);
    expect(page.shown()).toBe(iven);
    page.click("retry");
    expect(page.shown()).toBe(sera);
    expect(page.select()!.disabled).toBe(true);
    expect(page.draft().getAttribute("placeholder")).toBe("What does Sera do?");
    page.mounted.dispose();
  });

  it("has no control and reads no list in a Game campaign", async () => {
    const page = await open(implementation, "flexible_action");
    expect(page.select()).toBeNull();
    expect(page.pointOfView).not.toHaveBeenCalled();
    page.mounted.dispose();
  });
});
