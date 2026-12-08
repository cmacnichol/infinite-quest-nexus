import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";
import { campaignHidesGameData } from "../../packages/client-core/src/campaign-state-editor.js";

const storyHtml = readFileSync("apps/web/public/story.html", "utf8");
const storyScript = readFileSync("apps/web/src/story.js", "utf8");

function applyEmptyCopy(turnControlStyle: string | null) {
  const { document } = parseHTML(storyHtml);
  const start = storyScript.indexOf("function applyEmptyStoryGameDataCopy(");
  expect(start).toBeGreaterThan(-1);
  const end = storyScript.indexOf("\n}", start) + 2;
  const body = storyScript.slice(start, end);
  const run = new Function("$", "state", "campaignHidesGameData", `${body}\nreturn applyEmptyStoryGameDataCopy;`);
  const apply = run((id: string) => document.getElementById(id), { campaign: turnControlStyle ? { turnControlStyle } : null }, campaignHidesGameData);
  apply();
  return document.getElementById("storyEmptyTrackerCopy")!;
}

describe("empty story copy", () => {
  it("calls the trackers Game trackers", () => {
    const { document } = parseHTML(storyHtml);
    const copy = document.querySelector(".story-empty-copy")!.textContent!;
    expect(copy).toContain("Game trackers");
    expect(copy).not.toContain("custom trackers");
  });

  it("hides the trackers clause in Storyteller campaigns only", () => {
    expect(applyEmptyCopy("flexible_scene").hasAttribute("hidden")).toBe(true);
    expect(applyEmptyCopy("flexible_action").hasAttribute("hidden")).toBe(false);
    expect(applyEmptyCopy("action_only").hasAttribute("hidden")).toBe(false);
    expect(applyEmptyCopy(null).hasAttribute("hidden")).toBe(false);
  });
});
