import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import type { CampaignSummary } from "../../apps/web-next/src/campaign-editor-api.js";
import { mountHomePage, type HomePorts } from "../../apps/web-next/src/home/home-page.js";

const campaign = (id: string, updatedAt: string, changes: object = {}) => ({
  id, title: `Story ${id}`, status: "active", worldId: "world-1", worldTitle: "Glass Harbor", selectedCharacterName: "Mira", activeTurnNumber: 3, updatedAt, ...changes
}) as unknown as CampaignSummary;
const newest = campaign("new", "2026-12-20T10:00:00.000Z"), older = campaign("old", "2026-12-01T10:00:00.000Z"), archived = campaign("gone", "2026-12-22T10:00:00.000Z", { status: "archived" });
const world = { id: "world-1", title: "Glass Harbor", status: "active", imageUrl: "/api/v1/assets/harbor", latestVersionId: "version-1", latestVersionNumber: 2 };
const figures = { worlds: { available: 4, published: 3 }, campaigns: { open: 2, archived: 1, total: 3 }, turns: { accepted: 1240 }, providerCosts: { hasReportedCosts: true, totals: [{ currency: "USD", amount: "1.25" }, { currency: "USD", amount: 0.5 }] } };

async function openHome(changes: Partial<Record<keyof HomePorts, unknown>> = {}) {
  const { document, window } = parseHTML("<html><body><div id=app></div></body></html>");
  Object.defineProperty(window, "location", { configurable: true, value: new URL("https://nexus.test/app/") });
  const root = document.querySelector<HTMLElement>("#app")!, create = vi.fn();
  const ports = { campaigns: vi.fn(async () => [older, archived, newest]), worlds: vi.fn(async () => [world]), figures: vi.fn(async () => figures), lastRead: vi.fn(async () => null), hasTextProvider: vi.fn(async () => true), create, ...changes };
  // A port that is changed to undefined is the page's own.
  const mounted = mountHomePage(root, Object.fromEntries(Object.entries(ports).filter(([, port]) => port !== undefined)) as unknown as Partial<HomePorts>);
  const parts = () => [...root.querySelectorAll<HTMLElement>(".page-part")], button = (label: string) => [...root.querySelectorAll<HTMLElement>("wa-button")].filter((item) => item.textContent === label);
  await vi.waitFor(() => expect(parts().map((part) => part.getAttribute("aria-busy"))).toEqual(["false", "false", "false"]));
  return { root, mounted, ports, create, button, story: () => parts()[0]!, recent: () => parts()[1]!, figures: () => parts()[2]! };
}

describe("Home", () => {
  it("goes on with the story that was read last on this device", async () => {
    const page = await openHome({ lastRead: async () => "old" });
    expect(page.root.querySelector("h1")!.textContent).toBe("Home");
    expect(page.story().querySelector("h2")!.textContent).toBe("Story old");
    expect([...page.story().querySelectorAll("a")].map((link) => [link.textContent, link.getAttribute("href")])).toEqual([["Continue your story", "/app/story/old"], ["Campaign settings", "/app/campaigns/old/story"]]);
    expect(page.story().textContent).toContain("Glass Harbor · Mira");
    expect(page.story().textContent).toContain("Turn 3");
    await vi.waitFor(() => expect(page.story().querySelector("img")?.getAttribute("src")).toContain("/api/v1/assets/harbor"));
    // The story above is not listed a second time, and neither is an archived one.
    expect([...page.recent().querySelectorAll("li a")].map((link) => link.getAttribute("href"))).toEqual(["/app/story/new"]);
    page.mounted.dispose();
  });

  it.each([["nothing was read yet", async () => null], ["the last one is archived", async () => "gone"], ["this device keeps nothing", async () => { throw new Error("blocked"); }]])("offers the newest story when %s", async (_when, lastRead) => {
    const page = await openHome({ lastRead });
    expect(page.story().querySelector("h2")!.textContent).toBe("Story new");
    page.mounted.dispose();
  });

  it("does not wait long for the story that was read last", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const { document, window } = parseHTML("<html><body><div id=app></div></body></html>"), root = document.querySelector<HTMLElement>("#app")!;
      Object.defineProperty(window, "location", { configurable: true, value: new URL("https://nexus.test/app/") });
      const mounted = mountHomePage(root, { campaigns: async () => [older, newest], worlds: async () => [], figures: async () => figures, hasTextProvider: async () => true, lastRead: () => new Promise<null>(() => undefined) });
      await vi.advanceTimersByTimeAsync(2900);
      expect(root.querySelector(".home-story")).toBeNull();
      await vi.advanceTimersByTimeAsync(200);
      expect(root.querySelector(".home-story h2")!.textContent).toBe("Story new");
      mounted.dispose();
    } finally { vi.useRealTimers(); }
  });

  it("begins a campaign that has no turn yet", async () => {
    const page = await openHome({ campaigns: async () => [campaign("fresh", "2026-12-20T10:00:00.000Z", { activeTurnNumber: 0, selectedCharacterName: null })] });
    expect(page.story().querySelector(".home-continue")!.textContent).toBe("Begin this story");
    expect(page.story().textContent).toContain("Not started");
    expect(page.recent().textContent).toBe("Your other campaigns will be listed here.");
    page.mounted.dispose();
  });

  it.each([["Start your first story", [], "/app/worlds"], ["Start another story", [archived], "/app/campaigns"]])("says %j when there is none to go on with", async (heading, campaigns, place) => {
    const page = await openHome({ campaigns: async () => campaigns });
    expect(page.story().querySelector("h2")!.textContent).toBe(heading);
    expect(page.story().querySelector(":scope > section > div > a")!.getAttribute("href")).toBe(place);
    page.mounted.dispose();
  });

  it("says that no story text provider is set up, and leads to the settings", async () => {
    const page = await openHome({ hasTextProvider: async () => false, campaigns: async () => [] }), setup = page.root.querySelector(".home-setup")!;
    await vi.waitFor(() => expect(setup.textContent).toContain("No story text provider is set up yet."));
    expect(setup.getAttribute("role")).toBe("status");
    expect(setup.querySelector("a")!.getAttribute("href")).toBe("/app/settings?section=providers");
    page.mounted.dispose();
  });

  it.each([["there is one", async () => true], ["it cannot be found out", async () => { throw new Error("offline"); }]])("says nothing about the provider when %s", async (_when, hasTextProvider) => {
    const page = await openHome({ hasTextProvider });
    expect(page.root.querySelector(".home-setup")!.childNodes).toHaveLength(0);
    page.mounted.dispose();
  });

  it("asks the server for an enabled profile that writes story text", async () => {
    const answer = (providers: object[]) => vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ providers }), { headers: { "content-type": "application/json" } })));
    const profile = { id: "11111111-1111-4111-8111-111111111111", name: "Local", providerType: "lmstudio", providerRole: "text", baseUrl: "http://localhost:1234", defaultModel: "story", textSelection: { kind: "model", modelId: "story" }, contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0.8, requestTimeoutMs: 300000, configuration: {}, enabled: true, isDefault: false, healthStatus: "unknown", consecutiveFailures: 0, lastHealthCheckAt: null, lastHealthError: null, hasApiKey: false, createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
    try {
      for (const [providers, asks] of [[[profile], false], [[], true], [[{ ...profile, enabled: false }], true], [[{ ...profile, providerRole: "embedding" }], true]] as const) {
        answer([...providers]);
        const page = await openHome({ hasTextProvider: undefined });
        await vi.waitFor(() => expect(vi.mocked(fetch).mock.calls.map(([request]) => String(request instanceof Request ? request.url : request))).toContainEqual(expect.stringMatching(/\/api\/v1\/providers$/u)));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(page.root.querySelector(".home-setup a") !== null).toBe(asks);
        page.mounted.dispose();
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it("lists five more campaigns, and leads to all of them", async () => {
    const page = await openHome({ campaigns: async () => Array.from({ length: 8 }, (_, index) => campaign(String(index), `2026-12-0${index + 1}T10:00:00.000Z`)) });
    expect([...page.recent().querySelectorAll("li a")].map((link) => link.textContent)).toEqual(["Story 6", "Story 5", "Story 4", "Story 3", "Story 2"]);
    expect(page.root.querySelector('.home-section a[href="/app/campaigns"]')!.textContent).toBe("All campaigns");
    page.mounted.dispose();
  });

  it("starts a campaign in a published world, and says when there is none", async () => {
    const page = await openHome();
    const [start] = page.button("New campaign");
    start!.click();
    await vi.waitFor(() => expect(page.create).toHaveBeenCalledOnce());
    expect(page.create.mock.calls[0]![2]).toBe(start);
    page.mounted.dispose();

    const empty = await openHome({ worlds: async () => [] });
    empty.button("New campaign")[0]!.click();
    await vi.waitFor(() => expect(empty.root.textContent).toContain("A campaign needs a published world, and there is none yet."));
    expect(empty.create).not.toHaveBeenCalled();
    empty.mounted.dispose();
  });

  it("adds up the whole library", async () => {
    const page = await openHome();
    expect([...page.figures().querySelectorAll("dl > div")].map((item) => [...item.children].map((part) => part.textContent))).toEqual([
      ["Worlds", "4", "3 published"], ["Campaigns", "2", "1 archived"], ["Accepted turns", (1240).toLocaleString(), "in all campaigns"], ["Reported costs", expect.stringContaining("1.75"), "from providers that report prices"]
    ]);
    page.mounted.dispose();
    const free = await openHome({ figures: async () => ({ providerCosts: { hasReportedCosts: false, totals: [] } }) });
    expect(free.figures().textContent).toContain("Reported costsNone");
    expect(free.figures().textContent).toContain("Campaigns0none archived");
    free.mounted.dispose();
  });

  it("keeps the rest of the page when one part cannot be loaded, and tries only that part again", async () => {
    const read = vi.fn<HomePorts["figures"]>().mockRejectedValueOnce(new Error("The database is away.")).mockResolvedValue(figures);
    const page = await openHome({ figures: read });
    expect(page.figures().textContent).toContain("Could not load the figures. The database is away.");
    expect(page.story().querySelector("h2")!.textContent).toBe("Story new");
    page.button("Try again")[0]!.click();
    await vi.waitFor(() => expect(page.figures().querySelector("dl")).not.toBeNull());
    expect(page.ports.campaigns).toHaveBeenCalledOnce();
    page.mounted.dispose();
  });

  it("asks for the campaigns once for both parts that need them, and again after a failure", async () => {
    const campaigns = vi.fn<HomePorts["campaigns"]>().mockRejectedValueOnce(new Error("offline")).mockResolvedValue([newest, older]);
    const page = await openHome({ campaigns });
    expect(campaigns).toHaveBeenCalledOnce();
    for (const again of page.button("Try again")) again.click();
    await vi.waitFor(() => expect(page.recent().querySelector("li")).not.toBeNull());
    expect(page.story().querySelector("h2")!.textContent).toBe("Story new");
    expect(campaigns).toHaveBeenCalledTimes(2);
    page.mounted.dispose();
  });
});
