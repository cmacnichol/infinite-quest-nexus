import { expect, it } from "vitest";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import { createStoryTestDom, createStoryTestComposition, settleStoryTest } from "../fixtures/quiet-leaf-story.js";

it("names the turn once, shows what the player wrote and offers one retry action", async () => {
  const page = createStoryTestDom();
  const composition = createStoryTestComposition({ turnControlStyle: "flexible_action" });
  const mounted = mountStoryPlayerPage(page.root, { campaignId: "11111111-1111-4111-8111-111111111111", turnNumber: null }, composition);
  await settleStoryTest();

  expect(page.root.querySelector("[data-story-context]")?.textContent).toBe("Turn 1");
  expect(page.root.querySelector("[data-story-leaf]")?.textContent).not.toContain("Turn 1");
  expect(page.root.querySelector("[data-story-leaf] .story-action")?.textContent).toBe("Proceed.");
  expect(page.root.querySelector("[data-quiet-leaf-presenter] [data-action='retry-latest-generation']")).toBeNull();
  expect(page.root.querySelector("[data-quiet-leaf-presenter] [data-action='undo-latest']")).not.toBeNull();
  expect(page.root.querySelector("[data-quiet-leaf-presenter] [data-retry-turn]")).not.toBeNull();
  mounted.dispose();
});
