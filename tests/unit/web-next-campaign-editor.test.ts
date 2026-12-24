import { afterEach, describe, expect, it, vi } from "vitest";
import { campaignApi, CampaignEditorApiError, loadCampaign } from "../../apps/web-next/src/campaign-editor-api.js";
import { CAMPAIGN_SECTIONS, campaignEditorPath, campaignRouteFromPath, firstNarrationSentence } from "../../apps/web-next/src/campaign-editor-model.js";
import { monitorChronicleJob, semanticRetrievalHealthView } from "../../apps/web-next/src/campaigns/chronicle-status.js";
import { auxiliaryModelChoices, embeddingProviderChoices, providerChoices, type ProviderChoice } from "../../apps/web-next/src/campaigns/provider-choices.js";
import { PLAY_MODE_LOCKED_NOTE } from "../../packages/client-core/src/play-mode.js";
import { DEDICATED_CHUNKED_AUDIT, TEXT_FALLBACK_LEGACY_AUDIT } from "../fixtures/chronicle-retrieval-audits.js";
import { quietLeafApiPayloads } from "../fixtures/quiet-leaf-payloads.js";
import { campaign, failure, openSection, type Control } from "../fixtures/web-next-campaign-page.js";

const profile = (id: string, name: string, providerRole: string, more: object = {}): ProviderChoice & Record<string, unknown> => ({
  id, name, providerRole, providerType: "openai_compatible", baseUrl: "http://fixture.invalid/v1", defaultModel: "fixture-model", contextWindowTokens: 32768, maxOutputTokens: 4096,
  temperature: 0.8, requestTimeoutMs: 300000, configuration: {}, enabled: true, isDefault: false, hasApiKey: true, healthStatus: "unknown", consecutiveFailures: 0, lastHealthCheckAt: null,
  lastHealthError: null, createdAt: "2026-12-10T00:00:00.000Z", updatedAt: "2026-12-10T00:00:00.000Z", ...more
});
afterEach(() => vi.unstubAllGlobals());

describe("campaign page", () => {
  it("gives every section its own address, and keeps the old one of the characters", () => {
    expect(CAMPAIGN_SECTIONS).toEqual(["overview", "story", "characters", "state", "history", "chronicle", "illustrations", "prompts", "world-transfer", "data"]);
    for (const section of CAMPAIGN_SECTIONS) expect(campaignRouteFromPath(campaignEditorPath("campaign / one", section))).toEqual({ campaignId: "campaign / one", section });
    expect(campaignRouteFromPath("/app/campaigns/campaign-1/character")).toEqual({ campaignId: "campaign-1", section: "characters" });
    expect(campaignRouteFromPath("/app/campaigns")).toEqual({ campaignId: null, section: "overview" });
    expect(campaignRouteFromPath("/app/worlds/example")).toBeNull();
  });

  it("names the campaign and its sections, and marks the one that is open", async () => {
    const page = await openSection("overview", {}, { campaign: { status: "archived" } });
    expect(page.find("h1")!.textContent).toBe("Glass Harbor");
    expect(page.find(".campaign-identity p")!.textContent).toBe("World v1 · Turn 1 · Archived");
    expect(page.find(".campaign-enter-story")!.getAttribute("href")).toBe("/app/story/campaign-1");
    expect([...page.root.querySelectorAll(".section-nav a")].map((link) => link.getAttribute("href"))).toEqual(CAMPAIGN_SECTIONS.map((section) => `/app/campaigns/campaign-1/${section}`));
    expect([...page.root.querySelectorAll(".section-nav a[aria-current]")].map((link) => link.textContent)).toEqual(["Overview"]);
    page.mounted.dispose();
  });

  it("leads back to the story it was opened from, and never to another site", async () => {
    const story = "/app/story/11111111-1111-4111-8111-111111111111?turn=3", page = await openSection("story", {}, { search: `?${new URLSearchParams({ returnTo: story })}` });
    expect([page.find(".campaign-enter-story")!.textContent, page.find(".campaign-enter-story")!.getAttribute("href")]).toEqual(["Return to story", story]);
    // The other sections remember it as well.
    expect(page.find('.section-nav a[data-section="chronicle"]')!.getAttribute("href")).toBe(`/app/campaigns/campaign-1/chronicle?${new URLSearchParams({ returnTo: story })}`);
    page.mounted.dispose();
    const other = await openSection("story", {}, { search: "?returnTo=//untrusted.invalid/app/story/campaign-1" });
    expect(other.find(".campaign-enter-story")!.getAttribute("href")).toBe("/app/story/campaign-1");
    expect(other.root.innerHTML).not.toContain("untrusted");
    other.mounted.dispose();
  });

  it("says that a campaign could not be loaded, and can be tried again", async () => {
    const page = await openSection("story", { "GET /api/v1/campaigns": failure(503, { message: "The database is away." }) });
    expect(page.find(".campaign-failure")!.textContent).toBe("This campaign could not be loadedThe database is away.Try again");
    expect(page.find(".campaign-failure a")!.getAttribute("href")).toBe("/app/campaigns/campaign-1/story");
    expect(page.find(".campaign-back")!.getAttribute("href")).toBe("/app/campaigns");
    page.mounted.dispose();
  });

  it("shows nothing of the campaign to another account", async () => {
    const page = await openSection("overview");
    page.document.defaultView!.dispatchEvent(new page.document.defaultView!.Event("app-identity-changed"));
    expect(page.root.childElementCount).toBe(0);
    expect(page.document.defaultView!.location.reload).toHaveBeenCalledOnce();
  });

  it("saves the title, shows it in the heading, and keeps a refused one in the field", async () => {
    let refuse = true;
    const page = await openSection("overview", { "PATCH ": (body: unknown) => refuse ? failure(409, { error: "Campaign changed." }) : body });
    const title = page.field("Campaign title"), save = page.button("Save title");
    expect([title.value, save.disabled]).toEqual(["Glass Harbor", true]);
    page.set(title, "Keep this draft");
    expect(save.disabled).toBe(false);
    page.submit(title);
    await page.says("Campaign changed.");
    expect([title.value, page.find("h1")!.textContent]).toEqual(["Keep this draft", "Glass Harbor"]);
    refuse = false;
    page.submit(title);
    await page.says("Title saved.");
    expect([page.find("h1")!.textContent, save.disabled]).toEqual(["Keep this draft", true]);
    // The status has its own place under Data.
    expect(page.requests.map((request) => request.body)).toEqual([{ title: "Keep this draft" }, { title: "Keep this draft" }]);
    page.mounted.dispose();
  });

  it("the Characters section leads to the pages of the characters in the story", async () => {
    const page = await openSection("characters", { "GET /cast/non-character-rules": { rules: [] } });
    const links = [...page.root.querySelectorAll("#campaign-section a")].map((link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual([["Open Characters", "/app/story/campaign-1#characters"], ["Open the Starting Character", "/app/story/campaign-1#characters/starting"]]);
    expect(page.root.textContent).not.toMatch(/main character/iu);
    page.mounted.dispose();
  });
});

describe("campaign story settings", () => {
  it("offers the memory levels of this server and saves the chosen one", async () => {
    const page = await openSection("story", { "PUT /story-memory": { level: "enhanced", reviewMode: "off", availableLevels: ["off", "standard", "enhanced"] } });
    const level = await page.loaded('[data-setting="memory-level"]'), review = page.find('[data-setting="continuity-review"]')!;
    expect(page.options(level)).toEqual([["off", "Off", false], ["standard", "Standard", false], ["enhanced", "Enhanced", false], ["max", "Max", true]]);
    expect([level.value, review.checked, review.disabled]).toEqual(["standard", false, true]);
    page.set(level, "enhanced");
    page.submit(level);
    await page.says("Campaign memory saved.");
    expect(page.requests).toEqual([{ method: "PUT", path: "/story-memory", body: { level: "enhanced", continuityReviewEnabled: false } }]);
    page.mounted.dispose();
  });

  it("offers the continuity check only with Max memory", async () => {
    const page = await openSection("story", { "GET /story-memory": { level: "max", reviewMode: "enforce", availableLevels: ["off", "standard", "max"] }, "PUT /story-memory": { level: "standard", reviewMode: "off", availableLevels: ["off", "standard", "max"] } });
    const level = await page.loaded('[data-setting="memory-level"]'), review = page.find('[data-setting="continuity-review"]')!;
    expect([review.checked, review.disabled]).toEqual([true, false]);
    page.set(level, "standard");
    expect([review.checked, review.disabled]).toEqual([false, true]);
    page.submit(level);
    await page.says("Campaign memory saved.");
    expect(page.requests[0]!.body).toEqual({ level: "standard", continuityReviewEnabled: false });
    page.mounted.dispose();
  });

  it("tries the memory again when it could not be loaded, and keeps the other settings meanwhile", async () => {
    let away = true;
    const settings = { level: "standard", reviewMode: "off", availableLevels: ["off", "standard"] };
    const page = await openSection("story", { "GET /story-memory": () => away ? failure(503, { error: "Memory service unavailable" }) : settings });
    await page.says("Could not load the campaign memory.");
    const length = await page.loaded('[data-setting="response-length"]');
    page.set(length, "brief");
    away = false;
    page.button("Try again").click();
    expect((await page.loaded('[data-setting="memory-level"]')).value).toBe("standard");
    expect(page.find('[data-setting="response-length"]')).toBe(length);
    expect(length.value).toBe("brief");
    page.mounted.dispose();
  });

  it("locks the Storyteller mode after the first turn", async () => {
    const page = await openSection("story"), mode = await page.loaded('[data-setting="play-mode"]');
    expect(mode.getAttribute("label")).toBe("Play Mode");
    expect(page.options(mode)).toEqual([["action_only", "Game — Action only", false], ["flexible_action", "Game — Flexible", false], ["flexible_scene", "Storyteller", true]]);
    expect(mode.getAttribute("hint")).toContain(PLAY_MODE_LOCKED_NOTE);
    page.mounted.dispose();
    const fresh = await openSection("story", {}, { campaign: { activeTurnNumber: 0 } }), open = await fresh.loaded('[data-setting="play-mode"]');
    expect(open.getAttribute("hint")).not.toContain(PLAY_MODE_LOCKED_NOTE);
    expect(fresh.options(open)[2]).toEqual(["flexible_scene", "Storyteller", false]);
    fresh.mounted.dispose();
  });

  it("sends only what changed, and what a new play mode depends on", async () => {
    const page = await openSection("story", { "PATCH ": (body: unknown) => body }), mode = await page.loaded('[data-setting="play-mode"]');
    page.set(mode, "flexible_action");
    page.submit(mode);
    await page.says("Story behavior saved.");
    page.set(page.find('[data-setting="response-length"]')!, "brief");
    page.submit(mode);
    await vi.waitFor(() => expect(page.requests).toHaveLength(2));
    expect(page.requests.map((request) => request.body)).toEqual([
      { turnControlStyle: "flexible_action", expectedTurnControlStyle: "action_only", expectedActiveTurnNumber: 1, expectedStateRevision: 4 }, { storyLengthProfile: "brief" }
    ]);
    page.mounted.dispose();
  });

  describe("Auxiliary model", () => {
    const [mainId, otherId, storyId] = ["a1", "a2", "b1"].map((mark) => `${mark}000000-0000-4000-8000-000000000001`) as [string, string, string];
    const main = profile(mainId, "House auxiliary", "auxiliary", { isDefault: true, defaultModel: "small-model" }), other = profile(otherId, "Quick model", "auxiliary"), story = profile(storyId, "House text", "text", { isDefault: true });
    const setting = '[data-setting="auxiliary-model"]';

    it("starts on Default, names the model that this means, and saves another choice by itself", async () => {
      const page = await openSection("story", { "GET /api/v1/providers": { providers: [story, main, other] }, "PATCH ": (body: unknown) => body }), select = await page.loaded(setting);
      expect([select.getAttribute("label"), select.value, select.disabled]).toEqual(["Auxiliary model", "default", false]);
      expect(page.options(select)).toEqual([["default", "Default: House auxiliary", false], ["story", "Story model", false], [mainId, "House auxiliary", false], [otherId, "Quick model", false]]);
      expect(select.getAttribute("hint")).toBe("Does all supporting work of this campaign, such as Flesh out. Default now uses small-model. Character tracking uses it too, unless Tracking provider in the character settings says otherwise.");
      for (const choice of ["story", otherId, "default"]) {
        page.set(select, choice);
        page.submit(select);
        await page.says("Story behavior saved.");
        expect([page.requests.at(-1)!.body, page.button("Save story behavior").disabled, select.value]).toEqual([{ auxiliaryModelChoice: choice }, true, choice]);
      }
      expect(page.requests).toHaveLength(3);
      page.mounted.dispose();
    });

    it("shows a saved profile that is turned off, says who works in its place, and keeps it when something else is saved", async () => {
      const page = await openSection("story", { "GET /api/v1/providers": { providers: [main, { ...other, enabled: false }] }, "PATCH ": (body: unknown) => body }, { campaign: { auxiliaryModelChoice: otherId } }), select = await page.loaded(setting);
      expect([select.value, page.options(select).at(-1)]).toEqual([otherId, [otherId, "Quick model (unavailable)", false]]);
      expect(select.getAttribute("hint")).toMatch(/^The saved profile is unavailable\. The story model does the supporting work/u);
      page.set(page.find('[data-setting="response-length"]')!, "brief");
      page.submit(select);
      await page.says("Story behavior saved.");
      expect(page.requests.map((request) => request.body)).toEqual([{ storyLengthProfile: "brief" }]);
      page.set(select, "story");
      page.submit(select);
      await vi.waitFor(() => expect(page.options(select).map(([value]) => value)).toEqual(["default", "story", mainId]));
      expect(select.getAttribute("hint")).toMatch(/^Does all supporting work of this campaign/u);
      page.mounted.dispose();
    });

    it("cannot be changed while the providers are unknown, and is not there with an older server", async () => {
      const page = await openSection("story", { "GET /api/v1/providers": failure(503, {}) }, { campaign: { auxiliaryModelChoice: otherId } }), select = await page.loaded(setting);
      expect([select.value, select.disabled, page.options(select)]).toEqual([otherId, true, [[otherId, "Saved choice", false]]]);
      page.mounted.dispose();
      const older = await openSection("story", {}, { campaign: { auxiliaryModelChoice: undefined } });
      await older.loaded('[data-setting="text-provider"]');
      expect(older.find(setting)).toBeNull();
      older.mounted.dispose();
    });
  });

  it("does not offer another play mode while the state cannot be read", async () => {
    const page = await openSection("story", { "GET /state": failure(500, {}) }), mode = await page.loaded('[data-setting="play-mode"]');
    expect([mode.disabled, mode.value]).toEqual([true, "action_only"]);
    expect(mode.getAttribute("hint")).toContain("could not be read");
    expect(page.find('[data-setting="response-length"]')!.disabled).toBeFalsy();
    page.mounted.dispose();
  });

  for (const [label, message] of [["the standard message", PLAY_MODE_LOCKED_NOTE], ["a different message", "Something else entirely. Correlation ID: abc."]] as const) {
    it(`shows the lock when the server answers details.code play_mode_locked with ${label}`, async () => {
      let turns = 0;
      const page = await openSection("story", {
        "GET /api/v1/campaigns": () => ({ campaigns: [{ ...campaign, turnControlStyle: "flexible_action", activeTurnNumber: turns++ ? 1 : 0 }] }),
        "PATCH ": failure(409, { message, details: { code: "play_mode_locked" } })
      });
      const mode = await page.loaded('[data-setting="play-mode"]');
      page.set(page.find('[data-setting="response-length"]')!, "brief");
      page.set(mode, "flexible_scene");
      page.submit(mode);
      await page.says(PLAY_MODE_LOCKED_NOTE);
      expect([mode.value, page.options(mode)[2]![2]]).toEqual(["flexible_action", true]);
      // The other change is still there, and can be saved.
      expect([page.find('[data-setting="response-length"]')!.value, page.button("Save story behavior").disabled]).toEqual(["brief", false]);
      page.mounted.dispose();
    });
  }

  it("goes on from what the server holds after the lock, so a later save overwrites nothing", async () => {
    let turns = 0;
    const server = { ...campaign, turnControlStyle: "flexible_action", activeTurnNumber: 0 }, patch = vi.fn().mockReturnValueOnce(failure(409, { message: "Locked.", details: { code: "play_mode_locked" } })).mockReturnValue({});
    const page = await openSection("story", {
      "GET /api/v1/campaigns": () => ({ campaigns: [turns++ ? { ...server, activeTurnNumber: 1, storyLengthProfile: "long", storyContextBudgetTokens: 128_000 } : server] }),
      "GET /state": () => ({ revision: turns > 1 ? 9 : 4 }), "PATCH ": patch
    });
    const mode = await page.loaded('[data-setting="play-mode"]');
    page.set(mode, "flexible_scene");
    page.submit(mode);
    await page.says(PLAY_MODE_LOCKED_NOTE);
    expect([page.find('[data-setting="response-length"]')!.value, page.find('[data-setting="story-context"]')!.value, page.button("Save story behavior").disabled]).toEqual(["long", "128000", true]);
    page.set(mode, "action_only");
    page.submit(mode);
    await page.says("Story behavior saved.");
    expect(page.requests.at(-1)!.body).toEqual({ turnControlStyle: "action_only", expectedTurnControlStyle: "flexible_action", expectedActiveTurnNumber: 1, expectedStateRevision: 9 });
    page.mounted.dispose();
  });

  it("does not take a similar message without that code for the lock", async () => {
    const page = await openSection("story", { "PATCH ": failure(409, { message: PLAY_MODE_LOCKED_NOTE }) }, { campaign: { activeTurnNumber: 0, turnControlStyle: "flexible_action" } });
    const mode = await page.loaded('[data-setting="play-mode"]');
    page.set(mode, "flexible_scene");
    page.submit(mode);
    await page.says(PLAY_MODE_LOCKED_NOTE);
    expect([mode.value, page.options(mode)[2]![2]]).toEqual(["flexible_scene", false]);
    page.mounted.dispose();
  });

  it("asks before the page is left only while something is unsaved", async () => {
    const page = await openSection("story"), length = await page.loaded('[data-setting="response-length"]'), view = page.document.defaultView!;
    const leaving = () => { const event = new view.Event("beforeunload", { cancelable: true }); view.dispatchEvent(event); return event.defaultPrevented; };
    expect(leaving()).toBe(false);
    page.set(length, "brief");
    expect(leaving()).toBe(true);
    page.set(length, "standard");
    expect(leaving()).toBe(false);
    page.mounted.dispose();
  });
});

describe("campaign character settings", () => {
  const rules = { "GET /cast/non-character-rules": { rules: [] }, "PATCH ": (body: unknown) => body };

  it("saves Character tracking at once, without a form", async () => {
    const page = await openSection("characters", rules, { campaign: { characterTracking: "track", characterMatching: null } });
    const tracking = await page.loaded('[label="Character tracking"]');
    expect(tracking.closest("form")).toBeNull();
    page.set(tracking, "off");
    await vi.waitFor(() => expect(page.requests.map((request) => request.body)).toEqual([{ characterTracking: "off" }]));
    page.mounted.dispose();
  });

  it("offers the text profiles as the Tracking provider and saves the choice at once", async () => {
    const local = profile("11111111-1111-4111-8111-111111111111", "Local model", "text"), pictures = profile("22222222-2222-4222-8222-222222222222", "Pictures", "image", { providerType: "sogni" });
    const page = await openSection("characters", { ...rules, "GET /api/v1/providers": { providers: [local, pictures] },
      "GET /cast/tracking-default": { auxiliary: { providerProfileId: "33333333-3333-4333-8333-333333333333", name: "House auxiliary", model: "small-model" }, problem: null } }, { campaign: { characterTracking: "track", characterMatching: null, characterTrackingProviderChoice: "default" } });
    const picker = () => page.find('[data-setting="tracking-provider"]')!;
    await vi.waitFor(() => expect(page.options(picker()).map(([, label]) => label)).toEqual(["Default: House auxiliary", "Story provider", "Local model"]));
    expect(page.find("#character-settings-provider-default")!.textContent).toContain("Default now uses small-model.");
    page.set(picker(), local.id);
    await vi.waitFor(() => expect(page.requests.map((request) => request.body)).toEqual([{ characterTrackingProviderChoice: local.id }]));
    await vi.waitFor(() => expect(page.find('[data-result="tracking-provider"]')!.textContent).toBe("Tracking provider saved. It applies to turns from now on."));
    page.mounted.dispose();
  });

  it("says that the text profiles could not be read, and calls no provider unavailable", async () => {
    const page = await openSection("characters", { ...rules, "GET /api/v1/providers": failure(503, { error: "Unavailable", message: "The profiles are away." }) }, { campaign: { characterTracking: "track", characterMatching: null, characterTrackingProviderChoice: "11111111-1111-4111-8111-111111111111" } });
    await page.says("The Tracking provider cannot be shown now. The profiles are away.");
    expect(page.find('[data-setting="tracking-provider"]')).toBeNull();
    page.mounted.dispose();
  });

  it("does not offer a Tracking provider for a campaign from a server without the setting", async () => {
    const page = await openSection("characters", rules, { campaign: { characterTracking: "track", characterMatching: null } });
    await page.loaded('[label="Character tracking"]');
    expect(page.find('[data-setting="tracking-provider"]')).toBeNull();
    page.mounted.dispose();
  });

  it("reads the settings again when Back restores the page, until it is left", async () => {
    let reads = 0;
    const page = await openSection("characters", { ...rules, "GET /api/v1/providers": failure(500, {}), "GET /cast/non-character-rules": () => { reads += 1; return { rules: [] }; } }), view = page.document.defaultView!;
    const restore = () => view.dispatchEvent(Object.assign(new view.Event("pageshow"), { persisted: true }));
    await vi.waitFor(() => expect(reads).toBe(1));
    restore();
    await vi.waitFor(() => expect(reads).toBe(2));
    page.mounted.dispose();
    restore();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads).toBe(2);
  });
});

describe("campaign history", () => {
  const turn = (turnNumber: number, more: object = {}) => ({ id: `turn-${turnNumber}`, turnNumber, acceptedAt: "2026-08-17T00:00:00.000Z", action: `Action ${turnNumber}`, narration: "The harbor waits. A bell rings.", ...more });
  const correction = { turnId: "turn-3", turnNumber: 3, effectiveNarration: "The harbor waits.", originalNarration: "The harbor waits.", correctionRevision: 2, corrected: false };
  const rows = (page: Awaited<ReturnType<typeof openSection>>) => [...page.root.querySelectorAll<HTMLElement>(".turn-ledger article")];
  const manage = (page: Awaited<ReturnType<typeof openSection>>, row: HTMLElement, item: string) => {
    const menu = row.querySelector("wa-dropdown")!, chosen = [...menu.querySelectorAll("wa-dropdown-item")].find((option) => option.textContent === item)!, detail = { item: { value: chosen.getAttribute("value") } };
    menu.dispatchEvent(Object.assign(new page.document.defaultView!.Event("wa-select", { bubbles: true, cancelable: true }), { detail }));
  };

  it("reduces a narration to its first sentence", () => {
    expect(firstNarrationSentence("  The gate opens. Beyond it, the road disappears!  ")).toBe("The gate opens.");
    expect(firstNarrationSentence("A single sentence without punctuation")).toBe("A single sentence without punctuation");
    expect(firstNarrationSentence("")).toBe("No narration recorded.");
  });

  it("lists the newest turns first and adds the earlier ones on request", async () => {
    const asked: (string | null)[] = [];
    const page = await openSection("history", { "GET /turns": (_: unknown, url: URL) => {
      asked.push(url.searchParams.get("before"));
      return url.searchParams.get("before") ? { turns: [turn(1), turn(2)], nextCursor: null } : { turns: [turn(3), turn(4)], nextCursor: "3" };
    } }, { campaign: { activeTurnNumber: 4 } });
    await page.loaded(".turn-ledger article");
    expect(rows(page).map((row) => row.querySelector("h3")!.textContent)).toEqual(["Turn 4", "Turn 3"]);
    expect(rows(page)[0]!.textContent).toContain("Action 4The harbor waits.");
    expect(rows(page)[0]!.querySelector("a")!.getAttribute("href")).toBe("/app/story/campaign-1?turn=4");
    page.button("Show earlier turns").click();
    await vi.waitFor(() => expect(rows(page).map((row) => row.querySelector("h3")!.textContent)).toEqual(["Turn 4", "Turn 3", "Turn 2", "Turn 1"]));
    expect(asked).toEqual([null, "3"]);
    expect(page.button("Show earlier turns").hidden).toBe(true);
    page.mounted.dispose();
  });

  it("shows how the Chronicle was searched, as text, and only where that was recorded", async () => {
    const hostile = { ...DEDICATED_CHUNKED_AUDIT, provider: { ...DEDICATED_CHUNKED_AUDIT.provider, providerType: '<img data-hostile="provider">', model: '<script data-hostile="model"></script>' } };
    const page = await openSection("history", { "GET /turns": { turns: [turn(1, { chronicleRetrieval: TEXT_FALLBACK_LEGACY_AUDIT }), turn(2, { chronicleRetrieval: null }), turn(3, { chronicleRetrieval: hostile })], nextCursor: null } }, { campaign: { activeTurnNumber: 3 } });
    await page.loaded(".turn-ledger article");
    const [last, none, first] = rows(page).map((row) => row.querySelector('dl[aria-label="Chronicle retrieval"]'));
    expect(first!.textContent).toContain("Legacy semantic retrieval");
    expect(first!.textContent).toContain("Text-role provider used for embeddings: openrouter · text-embedding-nomic-embed-text-v1.5");
    expect(first!.textContent).toContain("chunk index not ready");
    expect(none).toBeNull();
    expect(last!.textContent).toContain('<img data-hostile="provider">');
    expect(last!.textContent).toContain('<script data-hostile="model"></script>');
    expect(last!.querySelector("img, script")).toBeNull();
    page.mounted.dispose();
  });

  it("restarts from an earlier turn only after a second question", async () => {
    const page = await openSection("history", { "GET /turns": { turns: [turn(2), turn(3)], nextCursor: null }, "POST /rewind": {} }, { campaign: { activeTurnNumber: 3 } });
    await page.loaded(".turn-ledger article");
    manage(page, rows(page)[1]!, "Restart from here");
    const dialog = await vi.waitFor(() => { const open = page.document.querySelector<HTMLElement>("dialog[open]"); expect(open).toBeTruthy(); return open!; });
    const rewind = [...dialog.querySelectorAll<Control>("wa-button")].find((item) => /Rewind/u.test(item.textContent!))!;
    rewind.click();
    const question = await vi.waitFor(() => { const open = page.document.querySelector<HTMLElement>("dialog.confirm-action"); expect(open).toBeTruthy(); return open!; });
    expect(question.textContent).toContain("Rewind to Turn 2?");
    expect(page.requests).toEqual([]);
    page.button("Rewind campaign", question).click();
    await page.says("The campaign continues from Turn 2.");
    expect(page.requests).toEqual([{ method: "POST", path: "/rewind", body: { targetTurnNumber: 2, expectedCurrentTurnNumber: 3 } }]);
    page.mounted.dispose();
  });

  it("asks before the pictures of a turn are made again", async () => {
    const page = await openSection("history", { "GET /turns": { turns: [turn(3)], nextCursor: null }, "GET /turns/turn-3/correction": correction, "POST /api/v1/turns/turn-3/illustration-segments": {} }, { campaign: { activeTurnNumber: 3 } });
    await page.loaded(".turn-ledger article");
    manage(page, rows(page)[0]!, "Make pictures again");
    page.button("Cancel", page.document.querySelector("dialog.confirm-action")!).click();
    await vi.waitFor(() => expect(page.document.querySelector("dialog.confirm-action")).toBeNull());
    expect(page.requests).toEqual([]);
    manage(page, rows(page)[0]!, "Make pictures again");
    page.button("Make pictures again", page.document.querySelector("dialog.confirm-action")!).click();
    await page.says("The pictures are queued.");
    expect(page.requests).toEqual([{ method: "POST", path: "/api/v1/turns/turn-3/illustration-segments", body: { mode: "rebuild" } }]);
    page.mounted.dispose();
  });
});

describe("campaign Chronicle", () => {
  const metrics = (health: object) => ({ turns: 4, memoryCount: 8, semanticHealth: { status: "healthy", message: "Ready.", coveragePercent: 100, indexedMemories: 8, totalMemories: 8, jobStatus: "completed", progress: {}, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: true, fallbackCode: null, ...health } });
  const embedding = profile("33333333-3333-4333-8333-333333333333", "Embeddings", "embedding", { defaultModel: "vector-model" });
  const saved = { enabled: true, providerProfileId: embedding.id, model: "vector-model", batchSize: 8, documentPrefix: null, queryPrefix: null, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: false };

  it("names every state of the memory search, and shows no value that it does not know", () => {
    const labels = { chronicle_available: "Chronicle available", semantic_disabled: "Semantic Retrieval off", indexing: "Indexing", healthy: "Ready", partially_indexed: "Partially indexed",
      provider_degraded: "Provider degraded", provider_unavailable: "Provider unavailable", fallback_active: "Fallback active", chunk_protocol_outdated: "Chunk protocol outdated", rebuild_required: "Rebuild required" };
    for (const [status, label] of Object.entries(labels)) expect(semanticRetrievalHealthView({ status, coveragePercent: 50, fallbackCode: null })).toMatchObject({ status, label });
    expect(semanticRetrievalHealthView({ status: "constructor", fallbackCode: "<raw-error>", jobStatus: "toString" })).toMatchObject({ status: "", label: "Status unavailable", fallbackLabel: "Unavailable", jobLabel: "No active job" });
    expect(semanticRetrievalHealthView({ jobStatus: "running", progress: { embedded: 7, total: 11 } }).jobLabel).toBe("Running · 7 of 11 memories");
  });

  it("shows the figures, and saves the settings of the search", async () => {
    let config: object = { ...saved, enabled: false, providerProfileId: null };
    const page = await openSection("chronicle", { "GET /api/v1/providers": { providers: [embedding] }, "GET /memory/metrics": () => metrics({}), "GET /memory/embedding-config": () => config, "PUT /memory/embedding-config": (body: object) => { config = body; return { jobId: null }; } });
    const enabled = await page.loaded('[data-setting="semantic-retrieval"]'), provider = page.find('[data-setting="embedding-provider"]')!;
    expect(page.find(".chronicle-status")!.textContent).toContain("100% compatible vector coverage");
    expect(page.find(".chronicle-status")!.textContent).toContain("Chunked hybrid");
    // Even the only profile has to be chosen.
    expect(provider.value).toBe("");
    enabled.checked = true;
    page.send(enabled, "change");
    page.submit(enabled);
    await page.says("Choose an embedding provider.");
    expect(page.requests).toEqual([]);
    page.set(provider, embedding.id);
    expect(page.field("Embedding model").value).toBe("vector-model");
    page.set(page.field("Query prefix"), "query: ");
    page.set(page.field("Batch size"), "24");
    page.submit(enabled);
    await page.says("Semantic Retrieval saved.");
    expect(page.requests).toEqual([{ method: "PUT", path: "/memory/embedding-config", body: { ...saved, batchSize: 24, queryPrefix: "query: " } }]);
    page.mounted.dispose();
  });

  it("shows no settings while the providers cannot be read, so that none can be lost", async () => {
    const providers = vi.fn().mockReturnValueOnce(failure(503, { error: "Unavailable", message: "The profiles are away." })).mockReturnValue({ providers: [embedding] });
    const page = await openSection("chronicle", { "GET /api/v1/providers": providers, "GET /memory/metrics": metrics({}), "GET /memory/embedding-config": saved });
    await page.says("Could not load the Chronicle. The profiles are away.");
    expect(page.button("Save and index")).toBeUndefined();
    page.button("Try again").click();
    expect((await page.loaded('[data-setting="embedding-provider"]')).value).toBe(saved.providerProfileId);
    page.mounted.dispose();
  });

  it("starts no other job while the settings are being saved", async () => {
    let answer: ((value: unknown) => void) | null = null;
    const page = await openSection("chronicle", {
      "GET /api/v1/providers": { providers: [embedding] }, "GET /memory/metrics": metrics({}), "GET /memory/embedding-config": saved, "PUT /memory/embedding-config": () => new Promise((resolve) => { answer = resolve; })
    });
    const batch = await page.loaded('[label="Batch size"]'), rebuild = page.button("Rebuild memory");
    expect(rebuild.disabled).toBe(false);
    page.set(batch, "24");
    page.submit(batch);
    await vi.waitFor(() => expect(answer).toBeTruthy());
    expect([rebuild.disabled, page.button("Index again").disabled]).toEqual([true, true]);
    answer!({ jobId: null });
    await page.says("Semantic Retrieval saved.");
    expect(rebuild.disabled).toBe(false);
    page.mounted.dispose();
  });

  it("follows a job in place, holds the other actions, and keeps what is typed", async () => {
    const jobs = [{ status: "running", progress: { embedded: 2, total: 4 } }];
    let answer: ((job: unknown) => void) | null = null;
    const page = await openSection("chronicle", {
      "GET /api/v1/providers": { providers: [embedding] }, "GET /memory/metrics": metrics({ progress: { embedded: 1, total: 4 } }), "GET /memory/embedding-config": saved,
      "POST /memory/embeddings/reindex": { jobId: "job-1" }, "GET /api/v1/jobs/job-1": () => jobs.shift() ?? new Promise((resolve) => { answer = resolve; })
    });
    const model = await page.loaded('[label="Embedding model"]'), again = page.button("Index again"), rebuild = page.button("Rebuild memory");
    page.set(model, "unsaved-model");
    expect(page.button("Save and index").disabled).toBe(false);
    again.click();
    await page.says("Indexing is running · 2 of 4 memories.");
    await vi.waitFor(() => expect(page.find(".chronicle-status h3")!.textContent).toBe("Indexing"));
    expect([again.disabled, rebuild.disabled, page.button("Save and index").disabled, model.value]).toEqual([true, true, true, "unsaved-model"]);
    await vi.waitFor(() => expect(answer).toBeTruthy(), { timeout: 3000 });
    answer!({ status: "completed", progress: { embedded: 4, total: 4 } });
    await page.says("Indexing is finished · 4 of 4 memories.");
    await vi.waitFor(() => expect([again.disabled, rebuild.disabled, page.button("Save and index").disabled]).toEqual([false, false, false]));
    expect(model.value).toBe("unsaved-model");
    page.mounted.dispose();
  });

  it("follows a job to its end and stops when the server names none", async () => {
    const jobs = [{ status: "queued", progress: {} }, { status: "running", progress: { embedded: 2, total: 4 } }, { status: "completed", progress: { embedded: 4, total: 4 } }];
    const loadJob = vi.fn(async () => jobs.shift()), onProgress = vi.fn(), wait = vi.fn(async () => undefined);
    await expect(monitorChronicleJob("job-1", { loadJob, onProgress, wait, maximumPolls: 4 })).resolves.toMatchObject({ status: "completed" });
    expect(onProgress.mock.calls.map(([job]) => (job as { status: string }).status)).toEqual(["queued", "running", "completed"]);
    expect([loadJob.mock.calls.length, wait.mock.calls.length]).toEqual([3, 2]);
    await expect(monitorChronicleJob(undefined, { loadJob, onProgress, wait })).rejects.toThrow("did not name the job");
  });

  it("warns that the Chronicle is searched by words while the saved profile cannot embed", async () => {
    const text = profile("44444444-4444-4444-8444-444444444444", '</wa-option><img src=x onerror="alert(1)">', "text");
    const page = await openSection("chronicle", { "GET /api/v1/providers": { providers: [text, embedding] }, "GET /memory/metrics": metrics({}), "GET /memory/embedding-config": { ...saved, providerProfileId: text.id } });
    const provider = await page.loaded('[data-setting="embedding-provider"]');
    expect(page.root.textContent).toContain("The Chronicle is searched by words only for now.");
    expect(page.options(provider)).toEqual([["", "Choose an eligible embedding provider", true], [text.id, `${text.name} (cannot be used here)`, true], [embedding.id, "Embeddings", false]]);
    expect(provider.value).toBeNull();
    expect(page.root.querySelector("#campaign-section img")).toBeNull();
    page.mounted.dispose();
  });
});

describe("provider choices", () => {
  const text = profile("text-1", "House text", "text", { isDefault: true }), off = profile("text-2", "Old text", "text", { enabled: false }), vectors = profile("embed-1", "Vectors", "embedding", { isDefault: true }), idle = profile("embed-2", "Idle vectors", "embedding", { enabled: false });

  it("lists the enabled profiles of one kind, and the saved one even when it is off or gone", () => {
    expect(providerChoices([text, off, vectors], "text", null, "Use my default provider")).toEqual([{ value: "", label: "Use my default provider" }, { value: "text-1", label: "House text (default)" }]);
    expect(providerChoices([text, off], "text", "text-2", "None").at(-1)).toEqual({ value: "text-2", label: "Old text (turned off)" });
    expect(providerChoices([text], "text", "gone", "None")[1]).toEqual({ value: "gone", label: "Saved provider unavailable" });
  });

  it("says what the default Auxiliary model is now: the marked one, the only one, or the story model", () => {
    const one = profile("aux-1", "One", "auxiliary"), two = profile("aux-2", "Two", "auxiliary"), named = (providers: ProviderChoice[]) => { const choices = auxiliaryModelChoices(providers, "default"); return [choices.options[0]!.label, choices.meaning]; };
    expect(named([text, { ...two, isDefault: true }, one])).toEqual(["Default: Two", "Default now uses fixture-model."]);
    expect(named([text, one, { ...two, enabled: false, isDefault: true }])).toEqual(["Default: One", "Default now uses fixture-model."]);
    expect(named([{ ...one, defaultModel: "" }])).toEqual(["Default: One", "Default now uses One."]);
    for (const providers of [[text], [one, two], [{ ...one, enabled: false }]]) expect(named(providers)).toEqual(["Default: story model", "Default now uses the story model, because there is no default Auxiliary model."]);
    // The story model takes over for a profile of another kind too, so it counts as unavailable.
    expect(auxiliaryModelChoices([text, one], "gone")).toMatchObject({ unavailable: true, options: [{ value: "default" }, { value: "story" }, { value: "aux-1" }, { value: "gone", label: "Saved profile (unavailable)" }] });
    expect(auxiliaryModelChoices([one], "story").unavailable).toBe(false);
  });

  it("never chooses an embedding profile by itself, and does not keep one that cannot be used", () => {
    expect(embeddingProviderChoices([text], null)).toEqual([{ value: "", label: "No embedding providers yet" }]);
    expect(embeddingProviderChoices([vectors, text], null)).toEqual([{ value: "", label: "Select an embedding provider" }, { value: "embed-1", label: "Vectors (default)" }]);
    expect(embeddingProviderChoices([vectors, idle], "embed-2")).toEqual([
      { value: "", label: "Choose an eligible embedding provider", disabled: true }, { value: "embed-2", label: "Idle vectors (cannot be used here)", disabled: true }, { value: "embed-1", label: "Vectors (default)" }
    ]);
  });
});

describe("campaign illustrations", () => {
  const stored = quietLeafApiPayloads().illustrationConfig;

  it("needs a provider for new pictures, sends the prompt back as it was, and leads to where it is edited", async () => {
    const pictures = profile("55555555-5555-4555-8555-555555555555", "Pictures", "image");
    const page = await openSection("illustrations", { "GET /api/v1/providers": { providers: [pictures] }, "GET /illustration-config": { ...stored, refinementPrompt: "Written by the owner." }, "PUT /illustration-config": (body: unknown) => body });
    const source = await page.loaded('[data-setting="picture-source"]'), provider = page.find('[data-setting="segment-provider"]')!;
    page.set(source, "generate_only");
    page.submit(source);
    await page.says("Choose a provider for automatic pictures first.");
    expect(page.requests).toEqual([]);
    page.set(provider, pictures.id);
    page.submit(source);
    await page.says("Picture settings saved.");
    expect(page.requests[0]).toMatchObject({ method: "PUT", path: "/illustration-config", body: { sourcePolicy: "generate_only", providerProfileId: pictures.id, refinementPrompt: "Written by the owner." } });
    expect([...page.root.querySelectorAll("#campaign-section a")].map((link) => link.getAttribute("href"))).toEqual(["/app/campaigns/campaign-1/prompts?prompt=illustration_refinement"]);
    page.mounted.dispose();
  });

  const wide = profile("66666666-6666-4666-8666-666666666666", "Wide", "image", { isDefault: true, configuration: { defaultWidth: 832, defaultHeight: 1216, defaultQuality: "high", defaultOutputFormat: "webp" } });
  const plain = profile("77777777-7777-4777-8777-777777777777", "Plain", "image", { providerType: "openrouter" });
  const choices = (select: Element) => [...select.querySelectorAll("wa-option")].map((option) => `${option.getAttribute("value")}: ${option.textContent}`);

  it("starts with the size, quality and format of the provider, until its own are saved", async () => {
    const page = await openSection("illustrations", { "GET /api/v1/providers": { providers: [wide, plain] }, "GET /illustration-config": { ...stored, sourcePolicy: "off", providerProfileId: null, updatedAt: null }, "PUT /illustration-config": (body: unknown) => body });
    await page.loaded('[data-setting="picture-source"]');
    const size = page.field("Size"), provider = page.find('[data-setting="segment-provider"]')!;
    expect([size.value, page.field("Quality").value, page.field("File format").value]).toEqual(["832x1216", "high", "webp"]);
    expect(choices(size)[0]).toBe("832x1216: 832 × 1216 (provider)");
    expect(page.field("Aspect ratio").hidden).toBe(true);
    expect(page.button("Save picture settings").disabled).toBe(true);
    page.set(provider, plain.id);
    expect([size.value, page.field("Quality").value, page.field("File format").value]).toEqual(["1024x1024", "auto", "png"]);
    expect(page.field("Aspect ratio").hidden).toBe(false);
    page.set(size, "1536x1024");
    page.set(provider, wide.id);
    expect([size.value, page.field("Quality").value]).toEqual(["1536x1024", "high"]);
    page.submit(size);
    await page.says("Picture settings saved.");
    expect(page.requests[0]).toMatchObject({ body: { size: "1536x1024", quality: "high", outputFormat: "webp" } });
    page.set(provider, "");
    expect(size.value).toBe("1536x1024");
    expect(choices(size)).toEqual(["832x1216: 832 × 1216 (provider)", "1024x1024: Square, 1024 × 1024", "1536x1024: Landscape, 1536 × 1024", "1024x1536: Portrait, 1024 × 1536", "auto: Automatic, the provider chooses", "custom: Another size"]);
    page.mounted.dispose();
  });

  it("keeps a saved size, offers the one of the provider, and takes any other", async () => {
    const automatic = profile("88888888-8888-4888-8888-888888888888", "Automatic", "image", { configuration: { defaultSizePreset: "auto" } });
    const page = await openSection("illustrations", { "GET /api/v1/providers": { providers: [wide, automatic] }, "GET /illustration-config": { ...stored, providerProfileId: wide.id, size: "640x960" }, "PUT /illustration-config": (body: unknown) => body });
    await page.loaded('[data-setting="picture-source"]');
    const size = page.field("Size"), provider = page.find('[data-setting="segment-provider"]')!, width = page.field("Width in pixels"), height = page.field("Height in pixels"), edges = page.find(".image-size-edges")!;
    expect([size.value, width.value, height.value, edges.hidden, width.disabled]).toEqual(["custom", "640", "960", false, false]);
    page.set(size, "832x1216");
    expect([edges.hidden, width.disabled]).toEqual([true, true]);
    page.set(size, "custom");
    expect([width.value, height.value]).toEqual(["832", "1216"]);
    page.set(width, "1216");
    page.submit(size);
    await page.says("Picture settings saved.");
    expect(page.requests[0]).toMatchObject({ body: { size: "1216x1216" } });
    page.set(provider, automatic.id);
    expect(choices(size).filter((choice) => choice.includes("provider"))).toEqual(["auto: Automatic (provider)"]);
    page.set(provider, wide.id);
    page.set(size, "auto");
    page.submit(size);
    await vi.waitFor(() => expect(page.requests[1]).toMatchObject({ body: { size: "auto" } }));
    page.mounted.dispose();
  });

  it("sends portraits only after the owner switches it on, and says when the last picture was made without them", async () => {
    const sogni = profile("99999999-9999-4999-8999-999999999999", "Sogni", "image", { providerType: "sogni" });
    const open = (config: object) => openSection("illustrations", { "GET /api/v1/providers": { providers: [wide, sogni] }, "GET /illustration-config": { ...stored, providerProfileId: wide.id, ...config }, "PUT /illustration-config": (body: unknown) => body });
    const page = await open({ referencePhotos: false });
    const portraits = await page.loaded('[data-setting="reference-photos"]'), note = portraits.nextElementSibling as HTMLElement;
    const toggle = (checked: boolean) => { portraits.checked = checked; page.send(portraits, "change"); };
    expect([portraits.textContent, portraits.checked, note.hidden, page.button("Save picture settings").disabled]).toEqual(["Send portraits with the picture request", false, true, true]);
    expect(portraits.getAttribute("hint")).toContain("The portraits go to your image provider");
    toggle(true);
    expect(note.hidden).toBe(true);
    page.set(page.find('[data-setting="segment-provider"]')!, sogni.id);
    expect(note.textContent).toBe("The chosen image provider gets no portraits. Its pictures are made as before.");
    page.set(page.find('[data-setting="segment-provider"]')!, wide.id);
    expect(note.hidden).toBe(true);
    page.submit(portraits);
    await page.says("Picture settings saved.");
    expect(page.requests[0]).toMatchObject({ method: "PUT", path: "/illustration-config", body: { referencePhotos: true } });
    page.mounted.dispose();

    for (const [referencePhotoProblem, text] of [["refused", "did not accept them"], ["unsupported", "takes none"], ["unavailable", "could not be read"]] as const) {
      const other = await open({ referencePhotos: true, referencePhotoProblem });
      const checkbox = await other.loaded('[data-setting="reference-photos"]'), problem = checkbox.nextElementSibling as HTMLElement;
      expect([checkbox.checked, problem.hidden, problem.getAttribute("role")]).toEqual([true, false, "status"]);
      expect(problem.textContent).toContain(text);
      // A changed server may take them, so a save forgets the last answer.
      other.set(other.field("Art style"), "ink");
      other.submit(checkbox);
      await other.says("Picture settings saved.");
      expect(problem.hidden).toBe(true);
      other.mounted.dispose();
    }
  });

  it("says when a GPT Image model cannot draw the size", async () => {
    const page = await openSection("illustrations", { "GET /api/v1/providers": { providers: [wide] }, "GET /illustration-config": { ...stored, providerProfileId: wide.id, model: "gpt-image-1" }, "PUT /illustration-config": (body: unknown) => body });
    const source = await page.loaded('[data-setting="picture-source"]');
    page.set(source, "generate_only");
    page.set(page.field("Size"), "832x1216");
    page.submit(source);
    await page.says("gpt-image-1 makes pictures of 1024x1024, 1536x1024 or 1024x1536 only.");
    expect(page.requests).toEqual([]);
    page.mounted.dispose();
  });
});

describe("web-next campaign editor API", () => {
  it("loads a selected campaign from the owner-scoped campaign list", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ campaigns: [{ id: "c-1", title: "Glass Harbor" }] }), { status: 200, headers: { "Content-Type": "application/json" } })));
    const signal = new AbortController().signal;
    await expect(loadCampaign("c-1", signal)).resolves.toMatchObject({ title: "Glass Harbor" });
    expect(fetch).toHaveBeenCalledWith("/api/v1/campaigns", expect.objectContaining({ signal }));
  });

  it("encodes campaign and child identifiers and preserves API failures", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ message: "Revision conflict", details: { revision: 4 } }), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    await campaignApi.patch("campaign / one", "/turns/turn%20one/correction", { narration: "Corrected" });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/campaigns/campaign%20%2F%20one/turns/turn%20one/correction");
    await expect(campaignApi.patch("c-1", "/state", {})).rejects.toMatchObject<Partial<CampaignEditorApiError>>({ message: "Revision conflict", status: 409 });
  });

  it("surfaces either supported API error-envelope message", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "Provider unavailable" }), { status: 503, headers: { "Content-Type": "application/json" } })));
    await expect(campaignApi.general("/api/v1/providers")).rejects.toMatchObject<Partial<CampaignEditorApiError>>({ message: "Provider unavailable", status: 503 });
  });
});
