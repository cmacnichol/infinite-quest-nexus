import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { campaignApi, CampaignEditorApiError, loadCampaign } from "../../apps/web-next/src/campaign-editor-api.js";
import * as campaignEditorPageModule from "../../apps/web-next/src/campaign-editor-page.js";
import { mountCampaignEditorPage } from "../../apps/web-next/src/campaign-editor-page.js";
import { CAMPAIGN_SECTIONS, campaignEditorPath, campaignRouteFromPath, campaignStateInspectorMarkup, escapeCampaignText, firstNarrationSentence, narrationCorrectionDialogMarkup, withCampaignActionState } from "../../apps/web-next/src/campaign-editor-model.js";
import { mountCampaignSettings } from "../../apps/web-next/src/settings/campaign-editor.js";
import { PLAY_MODE_LOCKED_NOTE } from "../../packages/client-core/src/play-mode.js";
import { storyPlayerPath } from "../../apps/web-next/src/story-route.js";
import { DEDICATED_CHUNKED_AUDIT, TEXT_FALLBACK_LEGACY_AUDIT } from "../fixtures/chronicle-retrieval-audits.js";

const campaignEditorPage = campaignEditorPageModule as Record<string, unknown>;

afterEach(() => vi.unstubAllGlobals());

describe("web-next campaign editor routing", () => {
  const overviewCampaign = {
    id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
    worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
    latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
    textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
    storyLengthProfile: "standard", storyContextBudgetTokens: 64000,
    costInformation: [{ amount: 12.5, currency: "USD", textGenerationAmount: 10, imageGenerationAmount: 2, memoryAmount: 0.5 }]
  };

  function overviewFetch(response: Response, campaign = overviewCampaign): Readonly<{ fetchMock: ReturnType<typeof vi.fn>; setStateRevision(revision: number): void; stateRequestCount(): number }> {
    let stateRevision = 11;
    let stateRequests = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/providers") return new Response(JSON.stringify({ providers: [] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") {
        stateRequests += 1;
        return new Response(JSON.stringify({ revision: stateRevision }), { status: 200 });
      }
      if (url === "/api/v1/campaigns/campaign-1" && init.method === "PATCH") return response;
      throw new Error(`Unexpected request: ${url}`);
    });
    return { fetchMock, setStateRevision(revision) { stateRevision = revision; }, stateRequestCount: () => stateRequests };
  }

  function installOverviewFormData(): void {
    vi.stubGlobal("FormData", class {
      readonly values: Array<[string, string]>;
      constructor(form: HTMLFormElement) {
        this.values = [...form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input[name], select[name], textarea[name]")]
          .map((control) => [control.name, control.value] as [string, string]);
      }
      entries(): IterableIterator<[string, string]> { return this.values[Symbol.iterator](); }
    });
  }

  it("loads, restricts, and saves the campaign-owned memory level", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const settings = { level: "standard", reviewMode: "off", availableLevels: ["off", "standard", "enhanced"] };
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [overviewCampaign] }), { status: 200 });
      if (url === "/api/v1/providers") return new Response(JSON.stringify({ providers: [] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") return new Response(JSON.stringify({ revision: 11 }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/story-memory" && init.method === "PUT") return new Response(JSON.stringify({ level: "standard", reviewMode: "off", availableLevels: settings.availableLevels }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/story-memory") return new Response(JSON.stringify(settings), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountCampaignEditorPage(root, { campaignId: overviewCampaign.id, section: "overview" });
    await vi.waitFor(() => expect(root.querySelector("#memory-settings-form")).toBeTruthy());
    const select = root.querySelector<HTMLSelectElement>("select[name='storyMemoryLevel']")!;
    expect(select.value).toBe("standard");
    expect(select.querySelector<HTMLOptionElement>("option[value='max']")?.hasAttribute("disabled")).toBe(true);
    expect(root.querySelector<HTMLInputElement>("input[name=continuityReviewEnabled]")?.hasAttribute("checked")).toBe(false);
    expect(root.querySelector<HTMLInputElement>("input[name=continuityReviewEnabled]")?.hasAttribute("disabled")).toBe(true);

    root.querySelector<HTMLFormElement>("#memory-settings-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/v1/campaigns/campaign-1/story-memory" && (init as RequestInit).method === "PUT")).toBe(true));
    const save = fetchMock.mock.calls.find(([url, init]) => url === "/api/v1/campaigns/campaign-1/story-memory" && (init as RequestInit).method === "PUT");
    expect(JSON.parse(String((save?.[1] as RequestInit).body))).toEqual({ level: "standard", continuityReviewEnabled: false });
    expect(root.textContent).toContain("Campaign memory level saved.");
    mounted.dispose();
  });

  it("disables the campaign memory selector when its settings cannot be loaded", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [overviewCampaign] }), { status: 200 });
      if (url === "/api/v1/providers") return new Response(JSON.stringify({ providers: [] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") return new Response(JSON.stringify({ revision: 11 }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/story-memory") return new Response(JSON.stringify({ error: "Memory service unavailable" }), { status: 503 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const mounted = mountCampaignEditorPage(root, { campaignId: overviewCampaign.id, section: "overview" });
    await vi.waitFor(() => expect(root.querySelector("#memory-settings-form")).toBeTruthy());
    expect(root.querySelector<HTMLSelectElement>("select[name='storyMemoryLevel']")?.hasAttribute("disabled")).toBe(true);
    expect(root.textContent).toContain("Campaign memory settings could not be loaded.");
    mounted.dispose();
  });

  it("saves only title and status from Overview and leaves its draft intact after conflict", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    installOverviewFormData();
    const {fetchMock} = overviewFetch(new Response(JSON.stringify({error:"Campaign changed."}),{status:409}));
    vi.stubGlobal("fetch",fetchMock);
    const mounted = mountCampaignEditorPage(root,{campaignId:overviewCampaign.id,section:"overview"});
    await vi.waitFor(()=>expect(root.querySelector("#overview-form")).toBeTruthy());
    const form = root.querySelector<HTMLFormElement>("#overview-form")!;
    const title = form.querySelector<HTMLInputElement>("[name=title]")!;
    title.value = "Keep this draft";
    expect(root.textContent).toContain("Reported provider cost");
    expect(form.querySelector("[name=turnControlStyle]")).toBeNull();
    expect(root.querySelector("[data-campaign-settings-group]")?.getAttribute("href")).toContain("section=campaign");
    form.dispatchEvent(new document.defaultView!.Event("submit",{bubbles:true,cancelable:true}));
    await vi.waitFor(()=>expect(root.textContent).toContain("Campaign changed."));
    expect(title.value).toBe("Keep this draft");
    const patch = fetchMock.mock.calls.find(([,init])=>init?.method === "PATCH")!;
    expect(JSON.parse(String(patch[1]?.body))).toEqual({title:"Keep this draft",status:"active"});
    mounted.dispose(); vi.unstubAllGlobals();
  });

  it("the Character tab links to the Starting Character's page", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [overviewCampaign] }), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mounted = mountCampaignEditorPage(root, { campaignId: overviewCampaign.id, section: "character" });
    await vi.waitFor(() => expect(root.querySelector("a[href$='#characters/starting']")).toBeTruthy());
    const links = [...root.querySelectorAll<HTMLAnchorElement>("#main-content a")].filter(link => link.textContent?.includes("Open the Starting Character's page"));
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("href")).toBe("/app/story/campaign-1#characters/starting");
    expect(root.textContent).toContain("Characters are edited in the story's Characters workspace.");
    expect(root.querySelector("#main-content form, #main-content input, #main-content textarea")).toBeNull();
    expect(root.textContent).not.toMatch(/main character/iu);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/character-profile"))).toBe(false);
    mounted.dispose();
  });

  it("gives every confirmed editor section its own canonical subpage", () => {
    expect(CAMPAIGN_SECTIONS).toEqual(["overview", "character", "state", "history", "chronicle", "illustrations", "world-transfer", "data"]);
    for (const section of CAMPAIGN_SECTIONS) {
      const path = campaignEditorPath("campaign / one", section);
      expect(campaignRouteFromPath(path)).toEqual({ campaignId: "campaign / one", section });
    }
    expect(campaignRouteFromPath("/app/campaigns")).toEqual({ campaignId: null, section: "overview" });
    expect(campaignRouteFromPath("/app/worlds/example")).toBeNull();
  });

  it("escapes untrusted campaign content before it enters markup", () => {
    expect(escapeCampaignText('<img src=x onerror="alert(1)">')).toBe("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
  });

  it("reduces accepted narration to one readable sentence for the History ledger", () => {
    expect(firstNarrationSentence("  The gate opens. Beyond it, the road disappears!  ")).toBe("The gate opens.");
    expect(firstNarrationSentence("A single sentence without punctuation")).toBe("A single sentence without punctuation");
    expect(firstNarrationSentence("")).toBe("No narration recorded.");
  });

  it("builds replacement Story links through the shared encoded route helper", () => {
    const markup = campaignEditorPage.historyMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;

    const campaignId = "campaign / one";
    const route = storyPlayerPath(campaignId, 28);
    const html = (markup as (value: Record<string, unknown>, campaign: Record<string, unknown>) => string)({
      campaignId,
      turns: [{ id: "turn-28", turnNumber: 28, acceptedAt: "2026-08-17T00:00:00.000Z", action: "Look", narration: "The harbor waits." }]
    }, { activeTurnNumber: 28 });

    expect(html).toContain(`href="${route}"`);
  });

  it("renders the same recorded and Unknown Chronicle retrieval details as labelled escaped History metadata", () => {
    const markup = campaignEditorPage.historyMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;
    const hostileAudit = {
      ...DEDICATED_CHUNKED_AUDIT,
      provider: {
        ...DEDICATED_CHUNKED_AUDIT.provider,
        providerType: '<img data-hostile="provider">',
        model: '<script data-hostile="model"></script>'
      }
    };
    const { document } = parseHTML(`<main>${(markup as (
      value: Record<string, unknown>,
      campaign: Record<string, unknown>
    ) => string)({
      campaignId: "campaign-1",
      turns: [
        { id: "turn-1", turnNumber: 1, acceptedAt: "2026-08-17T00:00:00.000Z", action: "Look", narration: "The harbor waits.", chronicleRetrieval: TEXT_FALLBACK_LEGACY_AUDIT },
        { id: "turn-2", turnNumber: 2, acceptedAt: "2026-08-17T00:01:00.000Z", action: "Listen", narration: "A bell rings.", chronicleRetrieval: null },
        { id: "turn-3", turnNumber: 3, acceptedAt: "2026-08-17T00:02:00.000Z", action: "Watch", narration: "A gull turns.", chronicleRetrieval: hostileAudit }
      ]
    }, { activeTurnNumber: 3 })}</main>`);
    const audits = document.querySelectorAll('dl[aria-label="Chronicle retrieval"]');

    expect(audits).toHaveLength(3);
    expect(audits[0]?.textContent).toContain("Legacy semantic retrieval");
    expect(audits[0]?.textContent).toContain("Text-role provider used for embeddings: openrouter · text-embedding-nomic-embed-text-v1.5");
    expect(audits[0]?.textContent).toContain("chunk index not ready");
    expect(audits[1]?.textContent).toContain("Unknown — this turn predates retrieval auditing or came from an import without audit metadata.");
    expect(audits[2]?.textContent).toContain('<img data-hostile="provider">');
    expect(audits[2]?.textContent).toContain('<script data-hostile="model"></script>');
    expect(audits[2]?.querySelector("img, script")).toBeNull();
  });
});

describe("web-next Campaign State editor", () => {
  it("saves a scratchpad-only edit from the loaded current state without refetching or losing fact IDs", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: ["Find the keeper."], canonicalFacts: [{ id: "11111111-1111-4111-8111-111111111111", content: "The lens is moon glass." }],
      scratchpad: "Private continuity.", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: []
    };
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return new Response(JSON.stringify({ pendingGeneration: null, generationRecovery: null }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state" && init.method === "PATCH") return new Response(JSON.stringify({ ...state, scratchpad: "Private correction.", revision: 9 }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") return new Response(JSON.stringify(state), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());

    expect(root.querySelector("textarea[name='canonicalFacts']")).toBeNull();
    const scratchpad = root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Private correction.";
    scratchpad.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/campaigns/campaign-1/state", expect.objectContaining({ method: "PATCH" })));

    const request = JSON.parse(String((fetchMock.mock.calls.find(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")?.[1] as RequestInit).body));
    expect(request).toMatchObject({ scratchpad: "Private correction.", canonicalFacts: state.canonicalFacts, rpgStats: state.rpgStats, expectedTurnNumber: 4, effectiveTurnNumber: 4, expectedRevision: 8 });
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/campaigns/campaign-1/state")).toHaveLength(2);
    mounted.dispose();
  });

  it("keeps a dirty current-state draft when reload is cancelled or fails, and replaces it only after success", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: [], canonicalFacts: [], scratchpad: "Private continuity.", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: []
    };
    let stateReads = 0;
    let patchCalls = 0;
    let resolveReload: ((response: Response) => void) | null = null;
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return new Response(JSON.stringify({ pendingGeneration: null, generationRecovery: null }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state" && init.method === "PATCH") {
        patchCalls += 1;
        return new Response(JSON.stringify(state), { status: 200 });
      }
      if (url === "/api/v1/campaigns/campaign-1/state") {
        stateReads += 1;
        if (stateReads === 2) return new Promise<Response>((resolve) => { resolveReload = resolve; });
        return new Response(JSON.stringify({ ...state, revision: 9, scratchpad: "Fresh server state." }), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const confirm = vi.fn(() => false);
    Object.defineProperty(document.defaultView!, "confirm", { value: confirm, configurable: true });
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());

    const scratchpad = root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    const trackers = root.querySelector<HTMLTextAreaElement>("textarea[name='trackers']")!;
    scratchpad.value = "Unsaved private correction.";
    scratchpad.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
    trackers.value = '[{"id":"trust","name":"Trust","value":"wary","rules":""}]';
    root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(confirm).toHaveBeenCalledOnce();
    expect(scratchpad.value).toBe("Unsaved private correction.");
    expect(trackers.value).toContain('"Trust"');
    expect(fetchMock.mock.calls.filter(([url]) => url === "/api/v1/campaigns/campaign-1/state")).toHaveLength(1);

    confirm.mockReturnValue(true);
    root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!.click();
    await vi.waitFor(() => expect(resolveReload).not.toBeNull());
    expect(scratchpad.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")?.disabled).toBe(true);
    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(patchCalls).toBe(0);

    resolveReload!(new Response(JSON.stringify({ error: "Reload failed." }), { status: 500 }));
    await vi.waitFor(() => expect(root.textContent).toContain("Reload failed."));
    expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Unsaved private correction.");
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(false);
    expect(root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")?.disabled).toBe(false);

    root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Fresh server state."));
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(false);
    mounted.dispose();
  });

  it("keeps a conflicted Current State draft locked until a successful reload supplies a fresh revision", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: [], canonicalFacts: [], scratchpad: "Private continuity.", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: []
    };
    let stateReads = 0;
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return new Response(JSON.stringify({ pendingGeneration: null, generationRecovery: null }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state" && init.method === "PATCH") {
        return new Response(JSON.stringify({ error: "Current state changed." }), { status: 409 });
      }
      if (url === "/api/v1/campaigns/campaign-1/state") {
        stateReads += 1;
        if (stateReads === 2) return new Response(JSON.stringify({ error: "Reload failed." }), { status: 500 });
        return new Response(JSON.stringify(stateReads === 3 ? { ...state, revision: 9, scratchpad: "Remote current state." } : state), { status: 200 });
      }
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    Object.defineProperty(document.defaultView!, "confirm", { value: vi.fn(() => true), configurable: true });
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());

    const form = root.querySelector<HTMLFormElement>("#state-form")!;
    const scratchpad = root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Local correction.";
    scratchpad.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
    form.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")).toHaveLength(1));
    await vi.waitFor(() => expect(root.textContent).toContain("Reload before saving"));

    expect(scratchpad.value).toBe("Local correction.");
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")?.disabled).toBe(false);

    form.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock.mock.calls.filter(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")).toHaveLength(1);

    root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!.click();
    await vi.waitFor(() => expect(root.textContent).toContain("Reload failed."));
    expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Local correction.");
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(true);

    root.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!.click();
    await vi.waitFor(() => expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Remote current state."));
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(false);
    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fetchMock.mock.calls.filter(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")).toHaveLength(2));
    const patchCalls = fetchMock.mock.calls.filter(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH");
    const secondRequest = JSON.parse(String((patchCalls[1]![1] as RequestInit).body));
    expect(secondRequest.expectedRevision).toBe(9);
    mounted.dispose();
  });

  it("locks the Campaign State form until its current-state save settles", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: [], canonicalFacts: [], scratchpad: "Private continuity.", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: []
    };
    let resolveSave: ((response: Response) => void) | null = null;
    const fetchMock = vi.fn((url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return Promise.resolve(new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 }));
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return Promise.resolve(new Response(JSON.stringify({ pendingGeneration: null, generationRecovery: null }), { status: 200 }));
      if (url === "/api/v1/campaigns/campaign-1/state" && init.method === "PATCH") {
        return new Promise<Response>((resolve) => { resolveSave = resolve; });
      }
      if (url === "/api/v1/campaigns/campaign-1/state") return Promise.resolve(new Response(JSON.stringify(state), { status: 200 }));
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());

    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(resolveSave).not.toBeNull());

    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(true);
    expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.disabled).toBe(true);

    resolveSave!(new Response(JSON.stringify({ ...state, revision: 9 }), { status: 200 }));
    await vi.waitFor(() => expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(false));
    mounted.dispose();
  });

  it("blocks Campaign State edits while sync reports a recoverable generation", async () => {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: [], canonicalFacts: [], scratchpad: "Private continuity.", trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: []
    };
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return new Response(JSON.stringify({
        pendingGeneration: null,
        generationRecovery: { id: "recovery-1", status: "recoverable" }
      }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") return new Response(JSON.stringify(state), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());

    expect(root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.disabled).toBe(true);
    expect(root.querySelector<HTMLButtonElement>("#state-form button[type='submit']")?.disabled).toBe(true);
    expect(root.textContent).toContain("generation needs attention");
    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchMock.mock.calls.some(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")).toBe(false);
    mounted.dispose();
  });
});

describe("web-next campaign action feedback", () => {
  it("builds Retry Latest requests with the server-owned Story context placeholder", () => {
    const request = campaignEditorPage.buildRetryLatestGenerationRequest;
    expect(typeof request).toBe("function");
    if (typeof request !== "function") return;

    expect((request as (
      action: string,
      idempotencyKey: string,
      expectedCurrentTurnNumber: number,
      storage: Pick<Storage, "getItem"> | null
    ) => unknown)(
      "Take the lantern.",
      "retry-key",
      4,
      { getItem: (key) => key === "infinite-quest.story.context-budget-tokens" ? "256000" : null }
    )).toEqual({
      action: "Take the lantern.",
      requestedInputMode: "action",
      resolvedInputMode: "action",
      inputModeSource: "explicit",
      idempotencyKey: "retry-key",
      context: { budgetTokens: 32_000, compression: "auto", recentTurns: 8 },
      expectedCurrentTurnNumber: 4
    });
  });

  it("renders historical state as labeled read-only fields instead of raw JSON", () => {
    const markup = campaignStateInspectorMarkup({
      campaignId: "campaign-1",
      activeTurnNumber: 4,
      viewedTurnNumber: 2,
      isCurrent: false,
      revision: 7,
      updatedAt: "2026-08-10T07:14:12.282Z",
      continuitySummary: "The harbor is quiet.",
      openThreads: ["Find the keeper."],
      canonicalFacts: [{ id: "fact-1", content: "The lens is moon glass." }],
      scratchpad: "Private continuity.",
      trackers: [{ id: "trust", name: "Trust", value: "Wary", rules: "Changes through dialogue." }],
      rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "Holding steady." }],
      eventTriggers: [],
      pendingEventTriggers: []
    });

    expect(markup).toContain("Historical state after turn 2");
    expect(markup).toContain("This saved snapshot is immutable and cannot be edited.");
    expect(markup).toContain("Continuity summary");
    expect(markup).toContain("Open threads");
    expect(markup).toContain("Canonical facts");
    expect(markup).toContain("Game trackers");
    expect(markup).toContain("RPG stats");
    expect(markup).toContain("readonly");
    expect(markup).not.toContain("<pre");
    expect(markup).not.toContain("Edit current state");
  });

  it("routes current-state changes to the dedicated future-generation editor", () => {
    const markup = campaignStateInspectorMarkup({
      campaignId: "campaign / one",
      activeTurnNumber: 4,
      viewedTurnNumber: 4,
      isCurrent: true,
      revision: 8,
      updatedAt: "2026-08-15T12:00:00.000Z"
    });

    expect(markup).toContain("Current state after turn 4");
    expect(markup).toContain("Changes that affect future generations belong on the Current State page.");
    expect(markup).toContain('href="/app/campaigns/campaign%20%2F%20one/state"');
    expect(markup).toContain("Edit current state");
    expect(markup).not.toContain('contenteditable="true"');
  });

  it("explains accepted-turn correction semantics in an explicit save-or-cancel modal", () => {
    const markup = narrationCorrectionDialogMarkup();

    expect(markup).toContain('<dialog id="narration-correction-dialog"');
    expect(markup).toContain('id="narration-correction-form"');
    expect(markup).toContain('id="narration-correction-title" tabindex="-1"');
    expect(markup).toContain("does not reopen or rewrite the completed turn");
    expect(markup).toContain("original accepted narration remains preserved");
    expect(markup).toContain('name="narration"');
    expect(markup).toContain('type="submit"');
    expect(markup).toContain("Save correction");
    expect(markup).toContain('data-dialog-close="narration-correction-dialog"');
    expect(markup).toContain("Cancel");
  });

  it("marks an async action busy immediately and restores the button afterward", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    const attributes = new Map<string, string>();
    const button = {
      disabled: false,
      textContent: "Edit narration",
      dataset: {} as DOMStringMap,
      setAttribute: (name: string, value: string) => attributes.set(name, value),
      removeAttribute: (name: string) => attributes.delete(name)
    };

    const running = withCampaignActionState(button, "Loading narration…", () => pending);
    expect(button).toMatchObject({ disabled: true, textContent: "Loading narration…", dataset: { state: "working" } });
    expect(attributes.get("aria-busy")).toBe("true");
    release();
    await running;
    expect(button).toMatchObject({ disabled: false, textContent: "Edit narration", dataset: {} });
    expect(attributes.has("aria-busy")).toBe(false);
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

describe("web-next campaign parity inventory", () => {
  const source = readFileSync("apps/web-next/src/campaign-editor-page.ts", "utf8");

  it("exposes every legacy campaign-management backend seam", () => {
    for (const seam of [
      "/state", "/turns?limit=100", "/memory/metrics", "/memory/embedding-config",
      "/memory/context-preview", "/memory/reindex", "/memory/embeddings/reindex", "/illustration-backfill/preview",
      "/illustration-backfill", "/migrate-world", "/transfer-world/preview", "/transfer-world",
      "/readable-export", "/export", "/branch", "/rewind", "/correction", "/generations/retry-latest",
      "/illustration-segments"
    ]) expect(source).toContain(seam);
    // The Starting Character is edited on its Characters page, not through the folio.
    expect(source).not.toContain("/character-profile");
  });

  it("keeps destructive and history-changing actions behind confirmation", () => {
    for (const action of ["Migrate this campaign", "Transfer this campaign", "Create a separate campaign", "Rewind this campaign", "Permanently delete"])
      expect(source).toContain(action);
  });

  it("uses owner-scoped selectors instead of exposing opaque configuration identifiers", () => {
    const fields = readFileSync("apps/web-next/src/settings/campaign-fields.ts", "utf8");
    expect(fields).toContain('select name="textProviderProfileId"');
    expect(fields).toContain('select name="providerProfileId"');
    expect(source).toContain('select name="targetWorldVersionId"');
    expect(source).not.toContain("Target world-version ID");
    expect(source).toContain("No other published worlds available");
  });

  it("places malformed JSON errors beside the exact editor field", () => {
    expect(source).toContain('setAttribute("aria-invalid", "true")');
    expect(source).toContain("campaign-field-error");
    expect(source).toContain("control.focus()");
  });

  it("keeps full turn content out of the visible History ledger", () => {
    expect(source).toContain("firstNarrationSentence(turn.narration)");
    expect(source).toContain("<summary>Manage turn</summary>");
    expect(source).not.toContain('${text(turn.narration)}</div><div class="turn-actions">');
  });

  it("renders the shared Semantic Retrieval controls and every health meaning", () => {
    const markup = campaignEditorPage.chronicleMarkup;
    const healthView = campaignEditorPage.semanticRetrievalHealthView;
    expect(typeof markup).toBe("function");
    expect(typeof healthView).toBe("function");
    if (typeof markup !== "function" || typeof healthView !== "function") return;

    const html = (markup as (metrics: Record<string, unknown>, config: Record<string, unknown>, providers: unknown[]) => string)(
      { turns: 4, memoryCount: 8, semanticHealth: { status: "healthy", message: "Ready.", coveragePercent: 100, indexedMemories: 8, totalMemories: 8, jobStatus: "completed", progress: {}, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: true, fallbackCode: null, chunkProtocolVersion: "chronicle-chunk-v1" } },
      { enabled: true, providerProfileId: null, model: "embed-model", batchSize: 16, documentPrefix: null, queryPrefix: null, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: true },
      []
    );
    expect(html).toContain("Semantic Retrieval");
    expect(html).toContain('name="retrievalImplementation"');
    expect(html).toContain('value="legacy_hybrid"');
    expect(html).toContain('value="chunked_hybrid" selected');
    expect(html).toContain('name="retrievalShadowEnabled" checked');
    expect(html).toContain("100% compatible vector coverage");
    expect(html).toContain("Production · Chunked hybrid");
    expect(html).toContain("Shadow comparison · On");
    expect(html).toContain("Chronicle local memory remains available when semantic retrieval is off.");
    expect(html).toContain('data-action="reindex-embeddings"');
    expect(html).toContain('data-action="rebuild-memory" title="Reconstruct derived Chronicle memories');
    expect(html).toContain('data-action="reindex-embeddings" title="Re-run the legacy memory-vector embedding job');
    expect(html).toContain('type="submit" title="Save these Semantic Retrieval settings');

    const expectedLabels = {
      chronicle_available: "Chronicle available",
      semantic_disabled: "Semantic Retrieval off",
      indexing: "Indexing",
      healthy: "Ready",
      partially_indexed: "Partially indexed",
      provider_degraded: "Provider degraded",
      provider_unavailable: "Provider unavailable",
      fallback_active: "Fallback active",
      chunk_protocol_outdated: "Chunk protocol outdated",
      rebuild_required: "Rebuild required"
    };
    for (const [status, label] of Object.entries(expectedLabels)) {
      expect((healthView as (health: Record<string, unknown>) => Record<string, string>)({ status, coveragePercent: 50, fallbackCode: null })).toMatchObject({ status, label });
    }
    expect((healthView as (health: Record<string, unknown>) => Record<string, string>)({ status: "fallback_active", coveragePercent: 50, fallbackCode: "<raw-error>" })).toMatchObject({ fallbackLabel: "Unavailable" });
  });

  it("points illustration refinement editing to the Prompt Library", () => {
    const markup = campaignEditorPage.illustrationsMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;
    const html = (markup as (config: Record<string, unknown>, providers: unknown[]) => string)({
      enabled: true, sourcePolicy: "generate_only", matchingScope: "campaign", confidenceProfile: "balanced",
      repetitionWindow: 5, providerProfileId: null, model: "illustrator", size: "1024x1024", aspectRatio: "1:1",
      quality: "auto", outputFormat: "png", maxAttempts: 3, segmentWordCount: 500, imagesPerSegment: 1,
      segmentPromptMode: "ai_refined", refinementPrompt: "Existing campaign-authored refinement prompt."
    }, []);
    expect(html).not.toContain('name="refinementPrompt"');
    expect(html).toContain("Prompt Library");
  });

  it("sends the shared retrieval fields without adding UI defaults", () => {
    const payload = campaignEditorPage.chronicleEmbeddingConfigPayload;
    expect(typeof payload).toBe("function");
    if (typeof payload !== "function") return;
    expect((payload as (values: Record<string, string>) => Record<string, unknown>)({
      enabled: "true",
      providerProfileId: "provider-1",
      model: "embed-model",
      batchSize: "24",
      documentPrefix: "document: ",
      queryPrefix: "query: ",
      retrievalImplementation: "chunked_hybrid",
      retrievalShadowEnabled: "on"
    })).toEqual({
      enabled: true,
      providerProfileId: "provider-1",
      model: "embed-model",
      batchSize: 24,
      documentPrefix: "document: ",
      queryPrefix: "query: ",
      retrievalImplementation: "chunked_hybrid",
      retrievalShadowEnabled: true
    });
  });

  it("offers the effective campaign text provider when no dedicated embedding provider exists", () => {
    const markup = campaignEditorPage.chronicleMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;

    const html = (markup as (
      metrics: Record<string, unknown>,
      config: Record<string, unknown>,
      providers: unknown[],
      campaignTextProviderProfileId: string | null
    ) => string)(
      { semanticHealth: {} },
      { enabled: false, providerProfileId: null, retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
      [{ id: "text-1", name: "Campaign text", providerType: "openai_compatible", providerRole: "text", enabled: true }],
      "text-1"
    );

    expect(html).toContain('<option value="text-1" selected>Text fallback · Campaign text · openai_compatible</option>');
    expect(html).not.toContain("No embedding provider profiles available");
  });

  it("preserves an explicitly configured text fallback and escapes provider option markup", () => {
    const markup = campaignEditorPage.chronicleMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;

    const html = (markup as (
      metrics: Record<string, unknown>,
      config: Record<string, unknown>,
      providers: unknown[],
      campaignTextProviderProfileId: string | null
    ) => string)(
      { semanticHealth: {} },
      { enabled: true, providerProfileId: "text-2", retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
      [
        { id: "text-1", name: "Campaign text", providerType: "openai_compatible", providerRole: "text", enabled: true },
        { id: "text-2", name: '</option><img src=x onerror="alert(1)">', providerType: "openai_compatible", providerRole: "text", enabled: true }
      ],
      "text-1"
    );

    expect(html).toContain('<option value="text-2" selected>Text fallback · &lt;/option&gt;&lt;img src=x onerror=&quot;alert(1)&quot;&gt; · openai_compatible</option>');
    expect(html).not.toContain('<img src=x onerror="alert(1)">');
  });

  it("surfaces a configured text provider as incompatible when a dedicated provider now exists", () => {
    const markup = campaignEditorPage.chronicleMarkup;
    expect(typeof markup).toBe("function");
    if (typeof markup !== "function") return;

    const html = (markup as (
      metrics: Record<string, unknown>,
      config: Record<string, unknown>,
      providers: unknown[],
      campaignTextProviderProfileId: string | null
    ) => string)(
      { semanticHealth: {} },
      { enabled: true, providerProfileId: "text-2", retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
      [
        { id: "text-2", name: "Previously selected text", providerType: "openai_compatible", providerRole: "text", enabled: true },
        { id: "embed-1", name: "Dedicated embeddings", providerType: "openai_compatible", providerRole: "embedding", enabled: true }
      ],
      "text-2"
    );

    expect(html).toContain('<option value="" selected disabled>Choose an eligible embedding provider</option>');
    expect(html).toContain('<option value="text-2" disabled>Configured text provider is no longer eligible · Previously selected text</option>');
    expect(html).toContain('<option value="embed-1">Dedicated embeddings · openai_compatible</option>');
    expect(html).not.toContain('<option value="embed-1" selected>');
  });

  it("submits the effective default or sole dedicated embedding provider without inventing an ambiguous choice", () => {
    const markup = campaignEditorPage.chronicleMarkup as (
      metrics: Record<string, unknown>,
      config: Record<string, unknown>,
      providers: unknown[]
    ) => string;
    const payload = campaignEditorPage.chronicleEmbeddingConfigPayload as (values: Record<string, string>) => Record<string, unknown>;
    const cases = [
      {
        providers: [
          { id: "embed-1", name: "First", providerType: "openai_compatible", providerRole: "embedding", enabled: true },
          { id: "embed-default", name: "Default", providerType: "openai_compatible", providerRole: "embedding", enabled: true, isDefault: true }
        ],
        expectedProviderProfileId: "embed-default"
      },
      {
        providers: [{ id: "embed-only", name: "Only", providerType: "openai_compatible", providerRole: "embedding", enabled: true }],
        expectedProviderProfileId: "embed-only"
      }
    ];

    for (const value of cases) {
      const { document } = parseHTML(`<main>${markup(
        { semanticHealth: {} },
        { enabled: true, providerProfileId: null, model: "embed-model", batchSize: 8, retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
        value.providers
      )}</main>`);
      const selectedProvider = document.querySelector<HTMLOptionElement>('select[name="providerProfileId"] option[selected]')?.value ?? "";

      expect(payload({
        enabled: "true",
        providerProfileId: selectedProvider,
        model: "embed-model",
        batchSize: "8",
        documentPrefix: "",
        queryPrefix: "",
        retrievalImplementation: "legacy_hybrid",
        retrievalShadowEnabled: ""
      })).toEqual({
        enabled: true,
        providerProfileId: value.expectedProviderProfileId,
        model: "embed-model",
        batchSize: 8,
        documentPrefix: null,
        queryPrefix: null,
        retrievalImplementation: "legacy_hybrid",
        retrievalShadowEnabled: false
      });
    }

    const ambiguous = markup(
      { semanticHealth: {} },
      { enabled: false, providerProfileId: null, retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
      [
        { id: "embed-1", name: "First", providerType: "openai_compatible", providerRole: "embedding", enabled: true },
        { id: "embed-2", name: "Second", providerType: "openai_compatible", providerRole: "embedding", enabled: true }
      ]
    );
    expect(ambiguous).toContain('<option value="" selected>Select an embedding provider</option>');
    expect(ambiguous).not.toMatch(/<option value="embed-[12]" selected>/u);
  });

  it("preserves a disabled configured embedding provider instead of selecting an enabled default", () => {
    const markup = campaignEditorPage.chronicleMarkup as (
      metrics: Record<string, unknown>,
      config: Record<string, unknown>,
      providers: unknown[]
    ) => string;
    const html = markup(
      { semanticHealth: {} },
      { enabled: true, providerProfileId: "embed-disabled", retrievalImplementation: "legacy_hybrid", retrievalShadowEnabled: false },
      [
        { id: "embed-disabled", name: "Disabled original", providerType: "openai_compatible", providerRole: "embedding", enabled: false },
        { id: "embed-default", name: "Enabled default", providerType: "openai_compatible", providerRole: "embedding", enabled: true, isDefault: true }
      ]
    );

    expect(html).toContain('<option value="" selected disabled>Choose an eligible embedding provider</option>');
    expect(html).toContain('<option value="embed-disabled" disabled>Configured provider is no longer eligible · Disabled original</option>');
    expect(html).toContain('<option value="embed-default">Enabled default · openai_compatible · default</option>');
    expect(html).not.toContain('<option value="embed-default" selected>');
  });

  it("normalizes real embed_campaign progress fields", () => {
    const view = campaignEditorPage.semanticRetrievalHealthView as (health: Record<string, unknown>) => Record<string, string>;
    expect(view({ jobStatus: "running", progress: { embedded: 7, total: 11 } }).jobLabel).toBe("Running · 7 of 11 memories");
  });

  it("refreshes Chronicle status in place without discarding unsaved fields or re-enabling busy actions", () => {
    const refresh = campaignEditorPage.refreshChronicleStatusProjection;
    const setBusy = campaignEditorPage.setChronicleOperationBusy;
    expect(typeof refresh).toBe("function");
    expect(typeof setBusy).toBe("function");
    if (typeof refresh !== "function" || typeof setBusy !== "function") return;
    const { document } = parseHTML("<div id=target></div>");
    const target = document.querySelector<HTMLElement>("#target")!;
    const markup = campaignEditorPage.chronicleMarkup as (metrics: Record<string, unknown>, config: Record<string, unknown>, providers: unknown[]) => string;
    target.innerHTML = markup(
      { memoryCount: 4, semanticHealth: { status: "healthy", message: "Ready", coveragePercent: 100 } },
      { enabled: true, providerProfileId: "embed-1", model: "saved-model", batchSize: 8, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: false },
      [{ id: "embed-1", name: "Embeddings", providerType: "openai_compatible", providerRole: "embedding", enabled: true }]
    );
    const form = target.querySelector<HTMLFormElement>("#chronicle-form")!;
    const model = form.querySelector<HTMLInputElement>('input[name="model"]')!;
    model.value = "unsaved-model";
    (setBusy as (target: HTMLElement, busy: boolean, enabled: boolean) => void)(target, true, true);

    (refresh as (target: HTMLElement, markup: string) => void)(target, markup(
      { memoryCount: 4, semanticHealth: { status: "indexing", message: "Indexing", coveragePercent: 50, jobStatus: "running", progress: { embedded: 2, total: 4 } } },
      { enabled: true, providerProfileId: "embed-1", model: "saved-model", batchSize: 8, retrievalImplementation: "chunked_hybrid", retrievalShadowEnabled: false },
      []
    ));

    expect(target.querySelector("#chronicle-form")).toBe(form);
    expect(model.value).toBe("unsaved-model");
    expect(target.textContent).toContain("2 of 4 memories");
    expect(Array.from(form.querySelectorAll<HTMLButtonElement>('button[type="submit"], button[data-action="rebuild-memory"], button[data-action="reindex-embeddings"]')).every((button) => button.disabled)).toBe(true);
  });

  it("polls a durable Chronicle job through completion and refreshes each progress response", async () => {
    const monitor = campaignEditorPage.monitorChronicleJob;
    expect(typeof monitor).toBe("function");
    if (typeof monitor !== "function") return;
    const jobs = [{ status: "queued", progress: {} }, { status: "running", progress: { embedded: 2, total: 4 } }, { status: "completed", progress: { embedded: 4, total: 4 } }];
    const loadJob = vi.fn(async () => jobs.shift());
    const refresh = vi.fn(async () => undefined);
    const onProgress = vi.fn();
    const wait = vi.fn(async () => undefined);

    await expect((monitor as (jobId: string, dependencies: Record<string, unknown>) => Promise<unknown>)("job-1", { loadJob, refresh, onProgress, wait, maximumPolls: 4 })).resolves.toMatchObject({ status: "completed" });
    expect(loadJob).toHaveBeenCalledTimes(3);
    expect(refresh).toHaveBeenCalledTimes(3);
    expect(onProgress.mock.calls.map(([job]) => job.status)).toEqual(["queued", "running", "completed"]);
    expect(wait).toHaveBeenCalledTimes(2);
  });

  it("wires every Chronicle enqueue response into durable job monitoring and metrics refresh", () => {
    expect(source).toContain('/api/v1/jobs/${encodeURIComponent(jobId)}');
    expect(source).not.toContain('if(form.id==="chronicle-form")');
    expect(source).toContain('await monitorAndRefreshChronicle(queued.jobId, "Chronicle rebuild")');
    expect(source).toContain('await monitorAndRefreshChronicle(queued.jobId, "Semantic Retrieval reindex")');
    expect(source).toContain('campaignApi.get<JsonRecord>(campaign.id,"/memory/metrics",controller.signal)');
  });
});

describe("web-next campaign settings Play Mode", () => {
  const base = {
    id: "0c1b2a3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d", title: "Glass Harbor", status: "active", activeTurnNumber: 1,
    worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
    latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
    textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle: "action_only",
    storyLengthProfile: "standard", storyContextBudgetTokens: 64000
  };

  function installFormData(): void {
    vi.stubGlobal("FormData", class {
      readonly values: Array<[string, string]>;
      constructor(form: HTMLFormElement) {
        this.values = [...form.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input[name], select[name], textarea[name]")]
          .map((control) => [control.name, control.value] as [string, string]);
      }
      entries(): IterableIterator<[string, string]> { return this.values[Symbol.iterator](); }
    });
  }

  async function mountStory(campaign: typeof base, patch: (body: unknown) => Response = () => new Response("{}", { status: 200 }), reload: () => Promise<unknown[]> = async () => [campaign]) {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const host = document.querySelector<HTMLElement>("#app")!;
    const patches: unknown[] = [];
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === `/api/v1/campaigns/${campaign.id}` && init.method === "PATCH") { patches.push(JSON.parse(String(init.body))); return patch(patches.at(-1)); }
      if (url === `/api/v1/campaigns/${campaign.id}/state`) return new Response(JSON.stringify({ revision: 4 }), { status: 200 });
      return new Response("{}", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);
    installFormData();
    const win = document.defaultView!;
    Object.defineProperty(win, "location", { configurable: true, value: { href: "http://localhost/app/settings?section=campaign" } });
    Object.defineProperty(win.HTMLSelectElement.prototype, "value", {
      configurable: true,
      get(this: HTMLSelectElement) {
        const options = [...this.querySelectorAll("option")];
        return (options.find((option) => option.hasAttribute("selected")) ?? options[0])?.getAttribute("value") ?? "";
      },
      set(this: HTMLSelectElement, value: string) {
        for (const option of this.querySelectorAll("option")) {
          if (option.getAttribute("value") === value) option.setAttribute("selected", ""); else option.removeAttribute("selected");
        }
      }
    });
    vi.stubGlobal("Option", function Option(label: string, value: string) {
      const option = document.createElement("option");
      option.textContent = label; option.setAttribute("value", value);
      return option;
    });
    const settings = mountCampaignSettings(host, [campaign] as never, campaign.id, reload as never);
    await vi.waitFor(() => expect(host.querySelector("select[name=turnControlStyle]"), host.textContent ?? "").toBeTruthy());
    return { host, win, patches, fetchMock, settings };
  }

  it("renders the Play Mode field with the locked note when the campaign has turns", async () => {
    const { host } = await mountStory(base);
    const select = host.querySelector<HTMLSelectElement>("select[name=turnControlStyle]")!;
    expect(select.closest("label")?.textContent).toContain("Play Mode");
    const options = [...select.querySelectorAll("option")].map((option) => [option.getAttribute("value"), option.textContent, option.hasAttribute("disabled")]);
    expect(options).toEqual([
      ["action_only", "Game — Action only", false],
      ["flexible_action", "Game — Flexible", false],
      ["flexible_scene", "Storyteller", true]
    ]);
    expect(host.querySelector("[data-play-mode-locked]")?.textContent).toBe(PLAY_MODE_LOCKED_NOTE);
  });

  it("shows no locked note before the first turn", async () => {
    const { host } = await mountStory({ ...base, activeTurnNumber: 0 });
    expect(host.querySelector("[data-play-mode-locked]")).toBeNull();
    expect(host.querySelector("select[name=turnControlStyle] option[value=flexible_scene]")?.hasAttribute("disabled")).toBe(false);
  });

  it("sends action_only → flexible_action after turn 1", async () => {
    const { host, win, patches } = await mountStory(base);
    const select = host.querySelector<HTMLSelectElement>("select[name=turnControlStyle]")!;
    select.value = "flexible_action";
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    const form = select.closest("form")! as HTMLFormElement;
    form.reportValidity = () => true;
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    expect(patches[0]).toMatchObject({ turnControlStyle: "flexible_action", expectedTurnControlStyle: "action_only", expectedActiveTurnNumber: 1, expectedStateRevision: 4 });
  });

  it("keeps Character tracking out of the Story behavior form and its payload, in a section of its own that saves at once", async () => {
    const { host, win, patches } = await mountStory({ ...base, characterTracking: "track", characterMatching: null } as typeof base);
    const section = host.querySelector<HTMLElement>("section#characters")!, tracking = section.querySelector("select")!;
    expect(section.querySelector("h3")?.textContent).toBe("Character tracking and matching");
    expect(section.querySelector("form")).toBeNull();
    expect(tracking.closest("label")?.textContent).toContain("Character tracking");
    const form = host.querySelector<HTMLFormElement>("#story form")!;
    expect(form.textContent).not.toContain("Character tracking");
    expect(form.querySelector("[name=characterTracking]")).toBeNull();
    tracking.value = "off";
    tracking.dispatchEvent(new win.Event("change", { bubbles: true }));
    await vi.waitFor(() => expect(patches).toEqual([{ characterTracking: "off" }]));
    const length = form.querySelector<HTMLSelectElement>("[name=storyLengthProfile]")!;
    length.value = "brief";
    length.dispatchEvent(new win.Event("change", { bubbles: true }));
    form.reportValidity = () => true;
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(patches).toHaveLength(2));
    expect(patches[1]).toEqual({ storyLengthProfile: "brief" });
  });

  it("reads the character settings again when Back restores the page, and keeps unsaved Story behavior edits", async () => {
    const { host, win, fetchMock, settings } = await mountStory(base);
    const reads = () => fetchMock.mock.calls.filter(([url]) => url.endsWith("/cast/non-character-rules")).length;
    const restore = () => win.dispatchEvent(Object.assign(new win.Event("pageshow"), { persisted: true }));
    const length = host.querySelector<HTMLSelectElement>("[name=storyLengthProfile]")!;
    length.value = "brief";
    await vi.waitFor(() => expect(reads()).toBe(1));
    restore();
    await vi.waitFor(() => expect(reads()).toBe(2));
    expect(host.querySelector<HTMLSelectElement>("[name=storyLengthProfile]")).toBe(length);
    expect(length.value).toBe("brief");
    settings.dispose();
    restore();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reads()).toBe(2);
  });

  async function submitStoryteller(host: HTMLElement, win: Window & typeof globalThis) {
    const select = host.querySelector<HTMLSelectElement>("select[name=turnControlStyle]")!;
    const form = select.closest("form")! as HTMLFormElement;
    form.reportValidity = () => true;
    select.value = "flexible_scene";
    select.dispatchEvent(new win.Event("change", { bubbles: true }));
    form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
  }

  for (const [label, message] of [["the standard message", PLAY_MODE_LOCKED_NOTE], ["a different message", "Something else entirely. Correlation ID: abc."]] as const) {
    it(`shows the lock message and reloads a fresh campaign when the server answers details.code play_mode_locked with ${label}`, async () => {
      const campaign = { ...base, activeTurnNumber: 0, turnControlStyle: "flexible_action" };
      const reload = vi.fn(async () => [{ ...campaign, activeTurnNumber: 1 }]);
      const { host, win, patches } = await mountStory(campaign, () => new Response(JSON.stringify({ message, details: { code: "play_mode_locked" } }), { status: 409 }), reload);
      await submitStoryteller(host, win as never);
      await vi.waitFor(() => expect(patches).toHaveLength(1));
      await vi.waitFor(() => expect(reload).toHaveBeenCalled());
      await vi.waitFor(() => expect(host.querySelector("[data-play-mode-locked]")).toBeTruthy());
      expect(host.textContent).toContain(PLAY_MODE_LOCKED_NOTE);
      expect(host.querySelector("select[name=turnControlStyle] option[value=flexible_scene]")?.hasAttribute("disabled")).toBe(true);
    });
  }

  it("does not treat a matching message without the play_mode_locked code as the lock", async () => {
    const campaign = { ...base, activeTurnNumber: 0, turnControlStyle: "flexible_action" };
    const reload = vi.fn(async () => [{ ...campaign, activeTurnNumber: 1 }]);
    const { host, win, patches } = await mountStory(campaign, () => new Response(JSON.stringify({ message: PLAY_MODE_LOCKED_NOTE }), { status: 409 }), reload);
    await submitStoryteller(host, win as never);
    await vi.waitFor(() => expect(patches).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(reload).not.toHaveBeenCalled();
  });
});

describe("web-next Campaign State editor Play Mode gating", () => {
  const stored = {
    trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "Changes through dialogue." }],
    rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "Steady." }],
    eventTriggers: [{
      id: "lens-lit", label: "Lens lit", timing: "after", condition: "The lens is lit.",
      effect: "Reveal the sea road.", addTextAfter: true, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
    }],
    pendingEventTriggers: []
  };

  async function mountState(turnControlStyle: string) {
    const { document } = parseHTML("<body><div id=app></div></body>");
    const root = document.querySelector<HTMLElement>("#app")!;
    const campaign = {
      id: "campaign-1", title: "Glass Harbor", status: "active", activeTurnNumber: 4,
      worldId: "world-1", worldTitle: "World", worldVersionId: "version-1", worldVersionNumber: 1,
      latestWorldVersionNumber: 1, worldUpdateAvailable: false, selectedCharacterName: null,
      textProviderProfileId: null, imageProviderProfileId: null, turnControlStyle,
      storyLengthProfile: "standard", storyContextBudgetTokens: 32000, costInformation: []
    };
    const state = {
      campaignId: campaign.id, activeTurnNumber: 4, viewedTurnNumber: 4, isCurrent: true, revision: 8,
      updatedAt: "2026-08-30T00:00:00.000Z", continuitySummary: "The harbor is quiet.",
      openThreads: [], canonicalFacts: [], scratchpad: "Private continuity.", ...stored
    };
    const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url === "/api/v1/campaigns") return new Response(JSON.stringify({ campaigns: [campaign] }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/sync-status") return new Response(JSON.stringify({ pendingGeneration: null, generationRecovery: null }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state" && init.method === "PATCH") return new Response(JSON.stringify({ ...state, revision: 9 }), { status: 200 });
      if (url === "/api/v1/campaigns/campaign-1/state") return new Response(JSON.stringify(state), { status: 200 });
      throw new Error(`Unexpected request: ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const mounted = mountCampaignEditorPage(root, { campaignId: campaign.id, section: "state" });
    await vi.waitFor(() => expect(root.querySelector("#state-form")).toBeTruthy());
    return { document, root, fetchMock, mounted };
  }

  it("hides stats, triggers and Game trackers for a Storyteller campaign and saves them unchanged", async () => {
    const { document, root, fetchMock, mounted } = await mountState("flexible_scene");
    const hidden = root.querySelector<HTMLElement>("[data-game-data]")!;
    expect(hidden.hasAttribute("hidden")).toBe(true);
    expect(hidden.querySelector("textarea[name='trackers']")).not.toBeNull();
    expect(root.querySelector("#state-form")!.textContent).toContain("Stats and Game trackers are kept but not used in Storyteller campaigns.");
    expect(root.querySelector("[data-game-data-note]")?.hasAttribute("hidden")).toBe(false);

    // A hidden draft must not be able to change what is stored.
    root.querySelector<HTMLTextAreaElement>("textarea[name='trackers']")!.value = "[]";
    const scratchpad = root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Private correction.";
    scratchpad.dispatchEvent(new document.defaultView!.Event("input", { bubbles: true }));
    root.querySelector<HTMLFormElement>("#state-form")!.dispatchEvent(new document.defaultView!.Event("submit", { bubbles: true, cancelable: true }));
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledWith("/api/v1/campaigns/campaign-1/state", expect.objectContaining({ method: "PATCH" })));

    const request = JSON.parse(String((fetchMock.mock.calls.find(([url, init]) => url === "/api/v1/campaigns/campaign-1/state" && (init as RequestInit).method === "PATCH")?.[1] as RequestInit).body));
    expect(request.scratchpad).toBe("Private correction.");
    expect(request.trackers).toEqual(stored.trackers);
    expect(request.rpgStats).toEqual(stored.rpgStats);
    expect(request.eventTriggers).toEqual(stored.eventTriggers);
    expect(request.pendingEventTriggers).toEqual(stored.pendingEventTriggers);
    mounted.dispose();
  });

  it("a Game campaign still shows Game trackers", async () => {
    const { root, mounted } = await mountState("flexible_action");
    expect(root.querySelector("[data-game-data]")?.hasAttribute("hidden")).toBe(false);
    expect(root.querySelector("#state-form")!.textContent).toContain("Game trackers — JSON");
    expect(root.querySelector("[data-game-data-note]")?.hasAttribute("hidden")).toBe(true);
    mounted.dispose();
  });

  it("the turn state inspector omits Game data for Storyteller and titles Game trackers for Game", () => {
    const inspected = { campaignId: "campaign-1", activeTurnNumber: 4, viewedTurnNumber: 2, isCurrent: false, revision: 7, updatedAt: "2026-08-10T07:14:12.282Z", continuitySummary: "Quiet.", openThreads: [], canonicalFacts: [], scratchpad: "", ...stored };
    const storyteller = campaignStateInspectorMarkup(inspected, { turnControlStyle: "flexible_scene" });
    expect(storyteller).toContain("Stats and Game trackers are kept but not used in Storyteller campaigns.");
    expect(storyteller).not.toContain("Trust");
    expect(storyteller).not.toContain("Resolve");
    expect(storyteller).not.toContain("Lens lit");
    const game = campaignStateInspectorMarkup(inspected, { turnControlStyle: "action_only" });
    expect(game).toContain("Game trackers");
    expect(game).toContain("Trust");
    expect(game).toContain("Resolve");
    expect(game).not.toContain("kept but not used");
  });
});
