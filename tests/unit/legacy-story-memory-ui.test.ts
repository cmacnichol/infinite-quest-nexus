import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";

const nexusHtml = readFileSync("apps/web/public/index.html", "utf8");
const storyHtml = readFileSync("apps/web/public/story.html", "utf8");

describe("legacy campaign story-memory controls", () => {
  it("offers the four server-backed levels in Nexus campaign Story settings", () => {
    const { document } = parseHTML(nexusHtml);
    const selector = document.querySelector<HTMLSelectElement>("#campaignStoryMemoryLevel");

    expect(document.querySelector("#campaignPanelStory")?.contains(selector)).toBe(true);
    expect(selector?.disabled).toBe(true);
    expect(document.querySelector("#campaignContinuityReviewEnabled")?.getAttribute("type")).toBe("checkbox");
    expect(document.querySelector("#campaignContinuityReviewEnabled")?.hasAttribute("checked")).toBe(false);
    expect([...selector!.options].map((option) => option.value)).toEqual(["off", "standard", "enhanced", "max"]);
  });

  it("offers the current campaign's memory level from Story settings", () => {
    const { document } = parseHTML(storyHtml);
    const selector = document.querySelector<HTMLSelectElement>("#storyMemoryLevel");

    expect(selector?.disabled).toBe(true);
    expect(document.querySelector("#storyContinuityReviewEnabled")?.getAttribute("type")).toBe("checkbox");
    expect(document.querySelector("#storyContinuityReviewEnabled")?.hasAttribute("checked")).toBe(false);
    expect([...selector!.options].map((option) => option.value)).toEqual(["off", "standard", "enhanced", "max"]);
  });
});
