import { describe, expect, it, vi } from "vitest";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import type { PointOfViewSelection } from "../../packages/contracts/src/index.js";
import { createStoryTestComposition, createStoryTestDom, settleStoryTest } from "../fixtures/web-next-story.js";
import { setStoryControl, STORY, storyControl, type StoryControl } from "../helpers/web-next-story.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const iven = "a1111111-1111-4111-8111-111111111111", sera = "a2222222-2222-4222-8222-222222222222";
const list: PointOfViewSelection = {
  playMode: "story_only", available: true, unavailableReason: null, startingCharacterId: iven, selectedCharacterId: iven, fallback: null,
  candidates: [
    { characterId: iven, name: "Iven", startingCharacter: true, status: "alive", thin: false, lastKnownLocation: null },
    { characterId: sera, name: "Sera", startingCharacter: false, status: "alive", thin: false, lastKnownLocation: null }
  ]
};
async function open(turnControlStyle: "flexible_scene" | "flexible_action" = "flexible_scene", offered = list, leader?: string) {
  const dom = createStoryTestDom(), composition = createStoryTestComposition({ turnControlStyle, ...(leader ? { pointOfViewCharacterId: leader } : {}) });
  const pointOfView = vi.fn(async () => offered);
  const mounted = mountStoryPlayerPage(dom.root, { campaignId, turnNumber: null }, composition, { cast: { pointOfView } as never });
  await settleStoryTest();
  const select = () => dom.root.querySelector<StoryControl>("#pointOfViewSelect");
  return {
    mounted, composition, pointOfView, select,
    shown: () => select()?.value,
    /** The retry dialog says who the turn is written for. */
    retried: () => dom.root.querySelector("[data-story-retry]")?.textContent ?? "",
    choices: () => dom.root.querySelectorAll(STORY.choice).length,
    choose(id: string) { select()!.value = id; select()!.dispatchEvent(new dom.window.Event("change", { bubbles: true })); },
    draft: () => storyControl(dom.root, "draft"),
    type: (text: string) => setStoryControl(dom.root, "draft", text),
    click: (control: "submit" | "retry") => storyControl(dom.root, control).click()
  };
}

describe("point of view in the Story page", () => {
  it("sends the chosen character, names them in the placeholder and hides the other character's choices", async () => {
    const page = await open();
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

  it("names the turn's own character when that turn is written again", async () => {
    const page = await open();
    page.choose(sera);
    page.click("retry");
    expect(page.retried()).toContain("written again for Iven");
    expect(page.shown()).toBe(sera);
    page.mounted.dispose();
  });

  it("names a turn's character who is no longer available for new turns", async () => {
    const page = await open("flexible_scene", { ...list, candidates: list.candidates.slice(0, 1), fallback: { reason: "not_eligible", previousName: "Sera" } }, sera);
    expect(page.shown()).toBe(iven);
    page.click("retry");
    expect(page.retried()).toContain("written again for Sera");
    page.mounted.dispose();
  });

  it("has no control and reads no list in a Game campaign", async () => {
    const page = await open("flexible_action");
    expect(page.select()).toBeNull();
    page.click("retry");
    expect(page.retried()).toContain("The turn is written again. The new version");
    expect(page.pointOfView).not.toHaveBeenCalled();
    page.mounted.dispose();
  });
});
