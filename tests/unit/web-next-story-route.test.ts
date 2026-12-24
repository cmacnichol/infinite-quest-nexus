import { describe, expect, it } from "vitest";
import { parseHTML } from "linkedom";
import { renderAppShell } from "../../apps/web-next/src/app-shell.js";
import { charactersHashTarget, storyPlayerPath, storyRouteFromLocation } from "../../apps/web-next/src/story-route.js";

describe("story route Characters hash", () => {
  it("#characters opens the workspace", () => {
    expect(charactersHashTarget("#characters")).toBe("workspace");
  });

  it("#characters/starting opens the Starting Character's page", () => {
    expect(charactersHashTarget("#characters/starting")).toBe("starting");
  });

  it("anything else opens nothing", () => {
    for (const hash of ["", "#", "characters", "#characters/", "#characters/starting/", "#characters/mara", "#Characters", "#characters?x=1", "#story"]) {
      expect(charactersHashTarget(hash)).toBeNull();
    }
  });
});

describe("replacement Story routes", () => {
  it("parses chooser, campaign, and turn deep links", () => {
    expect(storyRouteFromLocation("/app/story")).toEqual({ campaignId: null, turnNumber: null });
    expect(storyRouteFromLocation("/app/story/campaign%201", "?turn=28")).toEqual({ campaignId: "campaign 1", turnNumber: 28 });
    expect(storyRouteFromLocation("/app/worlds")).toBeNull();
  });

  it("builds encoded campaign links", () => {
    expect(storyPlayerPath("campaign 1", 28)).toBe("/app/story/campaign%201?turn=28");
  });

  it("keeps global Story navigation inside the replacement app", () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app");
    if (!root) throw new Error("Story shell fixture is missing.");

    renderAppShell(root, "<main></main>", "story");

    expect([...root.querySelectorAll<HTMLAnchorElement>("nav a")].map((link) => [link.textContent?.trim(), link.getAttribute("href"), link.getAttribute("aria-current")])).toEqual([
      ["Home", "/app/", null], ["Story", "/app/story", "page"], ["Campaigns", "/app/campaigns", null], ["Worlds", "/app/worlds", null], ["Settings", "/app/settings", null]
    ]);
    expect(root.querySelector('a.brand')?.getAttribute("href")).toBe("/app/");
  });

  it.each([
    ["/app/story/one/two", ""],
    ["/app/story/%E0%A4%A", ""],
    ["/app/story/campaign-1", "?turn=0"],
    ["/app/story/campaign-1", "?turn=-1"],
    ["/app/story/campaign-1", "?turn=2.5"],
    ["/app/story/campaign-1", "?turn=two"]
  ])("rejects malformed player route %s%s", (pathname, search) => {
    expect(storyRouteFromLocation(pathname, search)).toBeNull();
  });

  it.each([
    ["duplicate turn values", "/app/story/campaign-1", "?turn=1&turn=2"],
    ["extraneous query values", "/app/story/campaign-1", "?turn=1&other=value"],
    ["a chooser turn query", "/app/story", "?turn=1"],
    ["an unsafe turn integer", "/app/story/campaign-1", "?turn=9007199254740992"]
  ])("rejects %s", (_label, pathname, search) => {
    expect(storyRouteFromLocation(pathname, search)).toBeNull();
  });
});
