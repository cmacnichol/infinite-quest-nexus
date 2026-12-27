import { parseHTML } from "linkedom";
import { createCampaignStore, NexusApiError, type CampaignStoreController } from "../../packages/client-core/src/index.js";
import { characterProfileSchema, type CampaignRuntimeStateResponse, type CampaignSyncStatus } from "../../packages/contracts/src/index.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StoryPlayerComposition } from "../../apps/web-next/src/story-player-composition.js";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import { prepareTurnSubmission } from "../../apps/web-next/src/story/submission.js";
import { installDialogs, openQuestion, pressEscape } from "../helpers/dialogs.js";
import { readerStores } from "../helpers/reader-stores.js";
import { installLayout } from "../helpers/story-layout.js";
import { chooseStoryTool, setStoryControl, STORY, storyControl, storyTools, type StoryControl } from "../helpers/web-next-story.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const worldVersionId = "22222222-2222-4222-8222-222222222222";

function campaignSummary(overrides: Record<string, unknown> = {}) {
  return {
    id: campaignId,
    title: "Campaign under test",
    status: "active",
    activeTurnNumber: 0,
    createdAt: "2026-08-18T00:00:00.000Z",
    updatedAt: "2026-08-18T00:00:00.000Z",
    storyLengthProfile: "standard",
    turnControlStyle: "action_only",
    selectedCharacterId: null,
    selectedCharacterName: null,
    worldId: "33333333-3333-4333-8333-333333333333",
    worldTitle: "World under test",
    worldVersionId,
    textProviderProfileId: "44444444-4444-4444-8444-444444444444",
    imageProviderProfileId: null,
    worldVersionNumber: 1,
    latestWorldVersionNumber: 1,
    worldUpdateAvailable: false,
    costInformation: [],
    ...overrides
  };
}

function sync(overrides: Record<string, unknown> = {}): CampaignSyncStatus {
  const campaign = {
    id: campaignId,
    title: "Campaign under test",
    activeTurnNumber: 0,
    worldVersionId,
    storyLengthProfile: "standard",
    updatedAt: "2026-08-18T00:00:00.000Z",
    selectedCharacterId: null,
    selectedCharacterName: "",
    characterSnapshot: null,
    characterProfile: null,
    characterProfileRevision: 0,
    status: "active"
  };
  return {
    ...campaign,
    campaign,
    world: {
      id: "33333333-3333-4333-8333-333333333333",
      title: "World under test",
      versionNumber: 1,
      genre: "",
      tone: "",
      premise: "A real world premise.",
      backgroundStory: "A real world background.",
      character: "",
      firstAction: "Take the real first action.",
      rules: "",
      playableCharacters: []
    },
    playerConfig: {
      selectedCharacterId: null,
      selectedCharacterName: "",
      characterSnapshot: null,
      characterProfile: null,
      characterProfileRevision: 0,
      rpgStats: [],
      trackers: [],
      eventTriggers: [],
      useRpgStats: false,
      suppressEventTriggers: false
    },
    pendingGeneration: null,
    generationRecovery: null,
    syncToken: "sync-test",
    turnWindowMode: "replace",
    turns: { campaignId, turns: [], nextCursor: null },
    ...overrides
  } as CampaignSyncStatus;
}

function historicalState(turnNumber: number, continuitySummary: string): CampaignRuntimeStateResponse {
  return {
    campaignId,
    activeTurnNumber: 7,
    viewedTurnNumber: turnNumber,
    isCurrent: turnNumber === 7,
    revision: 4,
    updatedAt: "2026-08-18T00:00:00.000Z",
    continuitySummary,
    openThreads: ["Find the observatory."],
    canonicalFacts: [{ id: null, content: "The observatory lens is cracked." }],
    scratchpad: "Private campaign scratchpad.",
    trackers: [{ id: "moon", name: "Moon phase", value: "Waxing", rules: "Advance after rest." }],
    rpgStats: [{ id: "courage", name: "Courage", value: 8, note: "Inspector-only mechanics." }],
    eventTriggers: [{
      id: "bell", label: "Midnight bell", timing: "after", condition: "After midnight", effect: "The bell rings.",
      addTextAfter: false, triggeredCount: 1, lastTriggeredTurn: 5, lastTriggeredAt: "2026-08-18T00:00:00.000Z"
    }],
    pendingEventTriggers: [{
      id: "echo", sourceTriggerId: "bell", name: "Bell echo", timing: "after", condition: "", effect: "",
      instructions: "Echo the bell once.", reason: "Queued by the bell.", sourceTurn: 5
    }],
    recordedResolution: {
      statName: "Courage",
      base: 8,
      modifier: 4,
      target: 12,
      roll: 9,
      success: true,
      margin: 3,
      difficultyLabel: "easy"
    }
  };
}

function turnWindow(turnNumbers: readonly number[]) {
  return {
    campaignId,
    nextCursor: null,
    turns: turnNumbers.map((turnNumber) => ({
      id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
      turnNumber,
      action: `Action ${turnNumber}`,
      inputMode: "action" as const,
      inputModeSource: "explicit" as const,
      narration: `Narration ${turnNumber}.`,
      choices: [],
      customActionSuggestion: "",
      imagePrompt: "",
      imageUrl: null,
      acceptedAt: "2026-08-18T00:00:00.000Z",
      chronicleRetrieval: null,
      reportedCost: null
    }))
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => { resolve = nextResolve; reject = nextReject; });
  return { promise, resolve, reject };
}

/** Lets everything that is ready run. No timer passes. */
async function settle(): Promise<void> {
  for (let step = 0; step < 80; step += 1) await Promise.resolve();
}

function fixture() {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Story fixture root is missing.");
  installDialogs(document as unknown as Document);
  return { document, window, root };
}

function composition(options: {
  readonly list?: ReturnType<typeof vi.fn>;
  readonly providers?: ReturnType<typeof vi.fn>;
  readonly syncStatus?: ReturnType<typeof vi.fn>;
  readonly turns?: ReturnType<typeof vi.fn>;
  readonly readableExport?: ReturnType<typeof vi.fn>;
  readonly state?: ReturnType<typeof vi.fn>;
  readonly updateState?: ReturnType<typeof vi.fn>;
  readonly inspectState?: ReturnType<typeof vi.fn>;
  readonly session?: ReturnType<typeof vi.fn>;
  readonly meta?: ReturnType<typeof vi.fn>;
  readonly campaignStore?: CampaignStoreController;
  readonly getTurn?: ReturnType<typeof vi.fn>;
  readonly searchHistory?: ReturnType<typeof vi.fn>;
} = {}): StoryPlayerComposition {
  const campaignStore = options.campaignStore ?? createCampaignStore();
  return {
    api: {
      providers: {
        list: options.providers ?? vi.fn().mockResolvedValue({ providers: [{
          id: "44444444-4444-4444-8444-444444444444", name: "Test text provider", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true
        }] })
      },
      campaigns: {
        list: options.list ?? vi.fn().mockResolvedValue({ campaigns: [campaignSummary()] }),
        readableExport: options.readableExport ?? vi.fn().mockResolvedValue(new Blob(["# Accepted story"])),
        turns: options.turns ?? vi.fn(),
        state: options.state ?? vi.fn(),
        updateState: options.updateState ?? vi.fn(),
        inspectState: options.inspectState ?? options.state ?? vi.fn()
      },
      generation: { syncStatus: options.syncStatus ?? vi.fn().mockResolvedValue(sync()) },
      meta: { get: options.meta ?? vi.fn().mockResolvedValue({ application: "Infinite Quest Nexus", version: "development" }) }
      ,session: { get: options.session }
    },
    campaignStore,
    workflow: {},
    illustrations: {},
    readerHistory: {
      getTurn: options.getTurn ?? vi.fn().mockRejectedValue(new NexusApiError("No such turn.", { statusCode: 404 })),
      searchHistory: options.searchHistory ?? vi.fn().mockResolvedValue({ campaignId, items: [], nextCursor: null }),
      getSceneWindow: vi.fn()
    },
    ...readerStores(),
    idFactory: { create: () => "test-id" },
    clock: { now: () => 0 },
    delay: {}
  } as unknown as StoryPlayerComposition;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Story Player page shell", () => {
  it("edits current state from a historical reader without enabling story submission", async () => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([6, 7]) });
    const state = vi.fn().mockResolvedValue(base);
    const updateState = vi.fn().mockResolvedValue({ ...base, revision: 5, scratchpad: "Current correction from an older view." });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded), state, updateState
    }));
    await settle();

    expect(storyControl(page.root, "submit").disabled).toBe(true);
    chooseStoryTool(page.root, "edit-campaign-state");
    await vi.waitFor(() => expect(page.root.querySelector("[data-scratchpad]")).not.toBeNull());
    const scratchpad = page.root.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Current correction from an older view.";
    scratchpad.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    page.root.querySelector<HTMLButtonElement>("[data-action='save-current-state']")?.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledOnce());
    expect(state).toHaveBeenCalledWith(campaignId, undefined, undefined);
    expect(updateState).toHaveBeenCalledWith(campaignId, expect.objectContaining({
      expectedTurnNumber: 7, effectiveTurnNumber: 7, expectedRevision: 4,
      scratchpad: "Current correction from an older view."
    }), undefined);
    mounted.dispose();
  });

  it("requires a successful reload after a state conflict and preserves the draft on cancelled or failed reloads", async () => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const refreshed = { ...base, activeTurnNumber: 8, viewedTurnNumber: 8, revision: 5, scratchpad: "The latest saved notes." };
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const state = vi.fn().mockResolvedValueOnce(base).mockRejectedValueOnce(new Error("Offline")).mockResolvedValue(refreshed);
    const updateState = vi.fn().mockRejectedValueOnce(new NexusApiError("Revision conflict", { statusCode: 409 }))
      .mockResolvedValue({ ...refreshed, revision: 6 });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValueOnce(loaded).mockResolvedValue({ ...loaded,
        campaign: { ...loaded.campaign, activeTurnNumber: 8 }, activeTurnNumber: 8, turns: turnWindow([7, 8]) }), state, updateState
    }));
    await settle();
    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const draft = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    draft.value = "Keep this unsaved correction.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    const save = () => page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!;
    const reload = () => page.document.querySelector<HTMLButtonElement>("[data-action='reload-current-state']")!;
    save().click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));
    await settle();
    expect(save().disabled).toBe(true);
    expect(page.root.textContent).toContain("Reload before saving");
    save().click();
    expect(updateState).toHaveBeenCalledTimes(1);
    reload().click();
    openQuestion(page.document)!.cancel();
    await settle();
    expect(state).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe("Keep this unsaved correction.");
    reload().click();
    openQuestion(page.document)!.confirm();
    await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reload().disabled).toBe(false));
    expect(page.document.querySelector("[data-scratchpad]")).toBe(draft);
    expect(draft.value).toBe("Keep this unsaved correction.");
    expect(save().disabled).toBe(true);
    reload().click();
    openQuestion(page.document)!.confirm();
    await vi.waitFor(() => expect(save().disabled).toBe(false));
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!.value).toBe(refreshed.scratchpad);
    save().click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(2));
    expect(updateState.mock.calls[1]?.[1]).toMatchObject({ expectedRevision: 5, expectedTurnNumber: 8, effectiveTurnNumber: 8 });
    mounted.dispose();
  });

  it("keeps the draft field and its text across same-turn background refreshes", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      campaignStore, syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();
    const draft = page.document.querySelector<StoryControl>(STORY.draft)!;
    draft.value = "The harbor draft is still being typed.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    campaignStore.load({ ...loaded, syncToken: "background-refresh" });
    expect(page.document.querySelector(STORY.draft)).toBe(draft);
    expect(draft.value).toBe("The harbor draft is still being typed.");
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    campaignStore.load({ ...loaded, syncToken: "another-refresh" });
    expect(page.document.querySelector(STORY.draft)).toBe(draft);
    expect(draft.value).toBe("The harbor draft is still being typed.");
    page.document.querySelector<StoryControl>(STORY.clearDraft)!.click();
    expect(draft.value).toBe("");
    draft.value = "A new draft on the old turn.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    campaignStore.load({ ...loaded, campaign: { ...loaded.campaign, activeTurnNumber: 8 }, activeTurnNumber: 8, turns: turnWindow([8]) });
    expect(page.document.querySelector<StoryControl>(STORY.draft)!.value).toBe("");
    mounted.dispose();
  });

  it.each([false, true])("preserves the current composer intent across a state save and reload (newer edit: %s)", async (newerEdit) => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const pendingSave = deferred<CampaignRuntimeStateResponse>();
    const updateState = vi.fn().mockReturnValue(pendingSave.promise);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded), state: vi.fn().mockResolvedValue(base), updateState
    }));
    await settle();
    const typeDraft = (value: string) => {
      const draft = page.document.querySelector<StoryControl>(STORY.draft)!;
      draft.value = value;
      draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    };
    typeDraft("Keep my original direction.");
    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));
    if (newerEdit) typeDraft("Keep my newer direction.");
    pendingSave.resolve({ ...base, revision: 5 });
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-tool-dialog]")).toBeNull());
    expect(page.document.querySelector<StoryControl>(STORY.draft)!.value)
      .toBe(newerEdit ? "Keep my newer direction." : "Keep my original direction.");
    mounted.dispose();
  });

  it("saves the Story continuity editor against its captured current state without JSON list fields", async () => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const state = vi.fn().mockResolvedValue(base);
    const updateState = vi.fn().mockResolvedValue({ ...base, revision: 5, scratchpad: "Private correction." });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded), state, updateState
    }));
    await settle();

    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-fact-content]")).toBeTruthy());
    expect(page.document.querySelector("[data-state-field='canonicalFacts']")).toBeNull();
    const scratchpad = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Private correction.";
    scratchpad.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")?.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));

    expect(state).toHaveBeenCalledTimes(1);
    expect(updateState).toHaveBeenCalledWith(campaignId, expect.objectContaining({
      scratchpad: "Private correction.",
      canonicalFacts: base.canonicalFacts,
      rpgStats: base.rpgStats,
      expectedTurnNumber: 7,
      effectiveTurnNumber: 7,
      expectedRevision: 4
    }), undefined);
    mounted.dispose();
  });

  it("keeps a reopened state editor when an earlier session finishes saving", async () => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const pendingSave = deferred<CampaignRuntimeStateResponse>();
    const updateState = vi.fn().mockReturnValue(pendingSave.promise);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded), state: vi.fn().mockResolvedValue(base), updateState
    }));
    await settle();
    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const firstDraft = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    firstDraft.value = "The first session's correction.";
    firstDraft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));
    page.document.querySelector<HTMLElement>("[data-story-tool-dialog] .app-dialog__close")!.click();
    openQuestion(page.document)!.confirm();
    await settle();
    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const reopenedDraft = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    expect(reopenedDraft).not.toBe(firstDraft);

    pendingSave.resolve({ ...base, revision: 5, scratchpad: firstDraft.value });
    await settle();
    expect(page.document.querySelector("[data-scratchpad]")).toBe(reopenedDraft);
    expect(reopenedDraft.value).toBe(base.scratchpad);
    expect(page.document.querySelector("[data-story-tool-dialog]")?.textContent).toContain("revision 4");
    mounted.dispose();
  });

  it.each([
    ["active", (base: CampaignSyncStatus) => ({
      ...base,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "generating",
        action: "Continue",
        expectedTurnNumber: 8,
        createdAt: "2026-08-18T00:00:00.000Z",
        updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append" as const,
        replacementTurnId: null
      }
    })],
    ["recoverable", (base: CampaignSyncStatus) => ({
      ...base,
      generationRecovery: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "recoverable" as const,
        expectedTurnNumber: 8,
        attempts: 1,
        errorCode: "generation_failed",
        errorMessage: "Story generation could not be completed.",
        resultTurnId: null,
        operationKind: "append" as const,
        replacementTurnId: null
      }
    })]
  ])("locks an open Story state editor for a %s generation update without discarding its draft", async (_, generationUpdate) => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const base = historicalState(7, "The observatory waits.");
    const unlocked = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const updateState = vi.fn();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      campaignStore,
      syncStatus: vi.fn().mockResolvedValue(unlocked),
      state: vi.fn().mockResolvedValue(base),
      updateState
    }));
    await settle();

    chooseStoryTool(page.document, "edit-campaign-state");
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const scratchpad = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    scratchpad.value = "Keep this unsaved correction.";
    scratchpad.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    campaignStore.load(generationUpdate(unlocked));
    await vi.waitFor(() => expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.disabled).toBe(true));
    const lockedSave = page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!;
    expect(lockedSave.disabled).toBe(true);
    expect(page.document.querySelector("[data-story-tool-dialog]")?.textContent).toContain("Story generation");
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Keep this unsaved correction.");
    lockedSave.click();
    await settle();
    expect(updateState).not.toHaveBeenCalled();

    campaignStore.load(unlocked);
    await vi.waitFor(() => expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.disabled).toBe(false));
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")?.disabled).toBe(false);
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")?.value).toBe("Keep this unsaved correction.");
    mounted.dispose();
  });

  it("enables Campaign Tools About and renders only shared meta data", async () => {
    const page = fixture();
    const meta = vi.fn().mockResolvedValue({ application: { name: "Infinite Quest Nexus", version: "2026.08", commit: null, builtAt: null } });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({ meta }));
    await settle();

    chooseStoryTool(page.document, "open-about");
    await settle();

    expect(meta).toHaveBeenCalledWith(undefined);
    expect(page.document.querySelector("[data-story-tool-dialog]")?.textContent).toContain("Infinite Quest Nexus");
    expect(page.document.querySelector("[data-story-tool-dialog]")?.textContent).toContain("2026.08");
    mounted.dispose();
  });

  it("requests the backend readable export only after complete Story history is available", async () => {
    const page = fixture();
    const readableExport = vi.fn().mockResolvedValue(new Blob(["# Accepted story"]));
    const createObjectUrl = vi.fn().mockReturnValue("blob:story-export");
    const revokeObjectUrl = vi.fn();
    vi.stubGlobal("URL", { createObjectURL: createObjectUrl, revokeObjectURL: revokeObjectUrl });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({ readableExport }));
    await settle();

    chooseStoryTool(page.document, "export-markdown");
    await vi.waitFor(() => expect(readableExport).toHaveBeenCalledWith(campaignId, "markdown"));
    expect(createObjectUrl).toHaveBeenCalledTimes(1);
    expect(revokeObjectUrl).toHaveBeenCalledWith("blob:story-export");
    mounted.dispose();
  });

  it("restores Campaign Tools focus immediately for every export action", async () => {
    const page = fixture();
    Object.defineProperty(page.window, "location", { configurable: true, value: { origin: "https://story.example.test" } });
    const printDocument = { open: vi.fn(), write: vi.fn(), close: vi.fn(), images: [] };
    Object.defineProperty(page.window, "open", {
      configurable: true,
      value: vi.fn().mockReturnValue({ document: printDocument, close: vi.fn(), print: vi.fn(), opener: {} })
    });
    vi.stubGlobal("URL", { createObjectURL: vi.fn().mockReturnValue("blob:story-export"), revokeObjectURL: vi.fn() });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition());
    await settle();
    const summary = page.document.querySelector<HTMLElement>(STORY.tools);
    if (!summary) throw new Error("Campaign Tools summary is missing.");
    const focus = vi.spyOn(summary, "focus");

    for (const action of ["export-markdown", "export-html", "export-pdf"] as const) {
      chooseStoryTool(page.document, action);
      expect(focus).toHaveBeenCalledTimes(action === "export-markdown" ? 1 : action === "export-html" ? 2 : 3);
      await settle();
    }
    mounted.dispose();
  });

  it("prints the first stored variant from every illustration segment in complete accepted history", async () => {
    const page = fixture();
    Object.defineProperty(page.window, "location", { configurable: true, value: { origin: "https://story.example.test" } });
    const printDocument = { open: vi.fn(), write: vi.fn(), close: vi.fn(), images: [] };
    const printWindow = { document: printDocument, close: vi.fn(), print: vi.fn(), opener: {} };
    Object.defineProperty(page.window, "open", { configurable: true, value: vi.fn().mockReturnValue(printWindow) });
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 2 }, activeTurnNumber: 2, turns: turnWindow([1, 2])
    });
    const segmentResponse = {
      segments: [
        {
          turnId: "00000000-0000-4000-8000-000000000001", id: "segment-one", ordinal: 0, text: "First segment.",
          variants: [
            { variantIndex: 1, url: "https://story.example.test/assets/one-second.png" },
            { variantIndex: 0, url: "https://story.example.test/assets/one-first.png" }
          ]
        },
        {
          turnId: "00000000-0000-4000-8000-000000000001", id: "segment-two", ordinal: 1, text: "Second segment.",
          variants: [{ variantIndex: 0, url: "https://story.example.test/assets/two-first.png" }]
        },
        {
          turnId: "00000000-0000-4000-8000-000000000002", id: "segment-three", ordinal: 0, text: "Third segment.",
          variants: [{ variantIndex: 0, url: "https://story.example.test/assets/three-first.png" }]
        }
      ]
    };
    const segments = vi.fn().mockResolvedValue(segmentResponse);
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 2 }, {
      ...base,
      illustrations: {
        ...base.illustrations,
        config: vi.fn().mockResolvedValue({ enabled: false, sourcePolicy: "off" }),
        segments
      }
    } as StoryPlayerComposition);
    await settle();

    chooseStoryTool(page.document, "export-pdf");
    await vi.waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));

    expect(segments).toHaveBeenCalledWith(campaignId, expect.any(AbortSignal));
    const markup = String(printDocument.write.mock.calls[0]?.[0]);
    expect(markup).toContain("/assets/one-first.png");
    expect(markup).not.toContain("/assets/one-second.png");
    expect(markup).toContain("/assets/two-first.png");
    expect(markup).toContain("/assets/three-first.png");
    mounted.dispose();
  });

  it("offers the campaigns when the address names none", async () => {
    const page = fixture();
    const list = vi.fn().mockResolvedValue({ campaigns: [campaignSummary(), campaignSummary({ id: "99999999-9999-4999-8999-999999999999", title: "Put away", status: "archived" })] });
    const mounted = mountStoryPlayerPage(page.root, { campaignId: null, turnNumber: null }, composition({ list }));
    await settle();

    expect(list).toHaveBeenCalledTimes(1);
    const main = page.document.querySelector<HTMLElement>('main[data-page="story-player"]');
    expect(main?.getAttribute("aria-busy")).toBe("false");
    expect([...main?.querySelectorAll<HTMLAnchorElement>(".story-campaign-link") ?? []].map((link) => [link.textContent, link.getAttribute("href")]))
      .toEqual([["Campaign under test", `/app/story/${campaignId}`]]);
    expect(main?.querySelector("[data-story-context]")).toBeNull();
    expect(main?.querySelector<HTMLElement>("[data-composer-root]")?.hidden).toBe(true);
    mounted.dispose();
  });

  it("remembers an active campaign only after its current Story turn loads", async () => {
    const page = fixture();
    const resume = { read: vi.fn(() => null), remember: vi.fn(), forget: vi.fn() };
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }), { storyResumeStore: resume });
    await settle();

    expect(resume.remember).toHaveBeenCalledWith(campaignId);
    mounted.dispose();
  });

  it("does not remember a Story route when its requested historical turn is unavailable", async () => {
    const page = fixture();
    const resume = { read: vi.fn(() => null), remember: vi.fn(), forget: vi.fn() };
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }), { storyResumeStore: resume });
    await settle();

    expect(resume.remember).not.toHaveBeenCalled();
    mounted.dispose();
  });

  it("does not remember an archived selected campaign", async () => {
    const page = fixture();
    const resume = { read: vi.fn(() => null), remember: vi.fn(), forget: vi.fn() };
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ status: "archived" })] })
    }), { storyResumeStore: resume });
    await settle();

    expect(resume.remember).not.toHaveBeenCalled();
    mounted.dispose();
  });

  it("announces loading and offers Retry for unavailable or missing campaigns", async () => {
    const page = fixture();
    const pending = deferred<CampaignSyncStatus>();
    const syncStatus = vi.fn(() => pending.promise);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({ syncStatus }));

    const main = page.document.querySelector<HTMLElement>('main[data-page="story-player"]');
    expect(main?.getAttribute("aria-busy")).toBe("true");
    expect(page.document.querySelector('[data-story-status][role="status"]')?.textContent).toContain("Loading");

    pending.reject(Object.assign(new Error("missing"), { status: 404 }));
    await settle();
    expect(page.document.querySelector("[data-story-error]")?.textContent).toContain("not found");
    const retry = page.document.querySelector<HTMLButtonElement>('[data-action="retry-story"]');
    expect(retry?.textContent).toContain("Retry");
    retry?.click();
    expect(syncStatus).toHaveBeenCalledTimes(2);
    mounted.dispose();
  });

  it("shows the world's opening, without its buttons, while the first turn is being written", async () => {
    const page = fixture();
    const active = sync({
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "generating",
        action: "Continue",
        expectedTurnNumber: 1,
        createdAt: "2026-08-18T00:00:00.000Z",
        updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append",
        replacementTurnId: null
      }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: null })] }),
      syncStatus: vi.fn().mockResolvedValue(active),
      providers: vi.fn().mockResolvedValue({ providers: [] })
    }));
    await settle();

    expect(page.document.querySelector("[data-story-background]")?.textContent).toContain("A real world background.");
    expect(page.document.querySelector("[data-first-action]")?.textContent).toContain("Take the real first action.");
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("Story generation in progress");
    expect(page.document.querySelector('[data-action="begin-story"]')).toBeNull();
    expect(page.document.querySelector("[data-story-setup]")).toBeNull();
    mounted.dispose();
  });

  it("allows Begin Story through an enabled default text provider and keeps Story Direction opening mode", async () => {
    const page = fixture();
    const submit = vi.fn().mockRejectedValueOnce(new NexusApiError("Select a provider.", { statusCode: 409, details: { code: "no_text_provider" } })).mockResolvedValue({
      campaignId, jobId: "55555555-5555-4555-8555-555555555555", operationKind: "append", replacementTurnId: null,
      async *watch() {}, async *retryGeneration() {}, cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
    });
    const base = composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: null, turnControlStyle: "flexible_scene" })] }),
      providers: vi.fn().mockResolvedValue({ providers: [{ id: "44444444-4444-4444-8444-444444444444", name: "Default text", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }] })
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, {
      ...base,
      workflow: { ...base.workflow, submit },
      idFactory: { ...base.idFactory, create: vi.fn(() => "opening-idempotency-key") }
    } as StoryPlayerComposition);
    await settle();

    const begin = page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']");
    expect(begin?.disabled).toBe(false);
    expect(page.document.querySelector("[data-story-setup]")).toBeNull();
    begin?.click();
    // The button keeps its place, and the focus with it, until the server has answered.
    expect(page.document.querySelector("[data-action='begin-story']")).toBe(begin);
    expect(page.document.querySelector("[data-story-setup]")).toBeNull();
    begin?.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    // A refusal is explained right below the button, which stays ready.
    await vi.waitFor(() => expect(page.document.querySelector("[data-start-failure] [role=alert]")?.textContent).toContain("This campaign has no text provider."));
    expect(page.document.querySelector(".story-opening + div > [data-start-failure]")).not.toBeNull();
    expect(page.document.querySelector("[data-action='begin-story']")).toBe(begin);
    begin?.click();
    expect(page.document.querySelector("[data-start-failure]")).toBeNull();
    expect(page.document.querySelector("[data-action='begin-story']")).toBe(begin);
    await vi.waitFor(() => expect(submit).toHaveBeenCalledTimes(2));
    expect(submit).toHaveBeenCalledWith(campaignId, expect.objectContaining({ request: expect.objectContaining({ requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "opening_action" }) }));
    mounted.dispose();
  });

  it.each([
    ["missing", []],
    ["disabled", [{ id: "44444444-4444-4444-8444-444444444444", name: "Disabled default", providerType: "openai_compatible", providerRole: "text", enabled: false, isDefault: true }]]
  ] as const)("keeps Begin Story unavailable when the default text provider is %s", async (_reason, providers) => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: null })] }),
      providers: vi.fn().mockResolvedValue({ providers })
    }));
    await settle();

    expect(page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']")?.disabled).toBe(true);
    expect(page.document.querySelector<HTMLAnchorElement>("[data-story-setup]")?.getAttribute("href")).toBe("/app/settings?section=providers");
    mounted.dispose();
  });

  it("keeps setup recovery available when the zero-turn provider lookup fails", async () => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: null })] }),
      providers: vi.fn().mockRejectedValue(new Error("Provider service unavailable."))
    }));
    await settle();

    expect(page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']")?.disabled).toBe(true);
    expect(page.document.querySelector<HTMLAnchorElement>("[data-story-setup]")?.getAttribute("href")).toBe("/app/settings?section=providers");
    mounted.dispose();
  });

  it("allows an enabled explicit text-provider override without a default", async () => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: "55555555-5555-4555-8555-555555555555" })] }),
      providers: vi.fn().mockResolvedValue({ providers: [{ id: "55555555-5555-4555-8555-555555555555", name: "Explicit text", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false }] })
    }));
    await settle();

    expect(page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']")?.disabled).toBe(false);
    expect(page.document.querySelector("[data-story-setup]")).toBeNull();
    mounted.dispose();
  });

  it.each([
    ["resolves a single enabled non-default provider", null, [{ id: "55555555-5555-4555-8555-555555555555", name: "Only", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false }], false],
    ["rejects multiple enabled providers without a default", null, [
      { id: "55555555-5555-4555-8555-555555555555", name: "One", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false },
      { id: "66666666-6666-4666-8666-666666666666", name: "Two", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false }
    ], true],
    ["resolves the default among multiple enabled providers", null, [
      { id: "55555555-5555-4555-8555-555555555555", name: "One", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false },
      { id: "66666666-6666-4666-8666-666666666666", name: "Default", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }
    ], false],
    ["rejects a provider whose enabled state is missing", null, [
      { id: "55555555-5555-4555-8555-555555555555", name: "Unverified", providerType: "openai_compatible", providerRole: "text", isDefault: true }
    ], true],
    ["does not fall back from a missing explicit provider", "77777777-7777-4777-8777-777777777777", [{ id: "55555555-5555-4555-8555-555555555555", name: "Default", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }], true],
    ["does not fall back from a disabled explicit provider", "77777777-7777-4777-8777-777777777777", [
      { id: "77777777-7777-4777-8777-777777777777", name: "Disabled explicit", providerType: "openai_compatible", providerRole: "text", enabled: false, isDefault: false },
      { id: "55555555-5555-4555-8555-555555555555", name: "Default", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: true }
    ], true]
  ] as const)("matches server text-provider selection: %s", async (_caseName, textProviderProfileId, providers, unavailable) => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId })] }),
      providers: vi.fn().mockResolvedValue({ providers })
    }));
    await settle();

    expect(page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']")?.disabled).toBe(unavailable);
    expect(page.document.querySelector("[data-story-setup]") !== null).toBe(unavailable);
    mounted.dispose();
  });

  it("does not query providers while loading an accepted turn", async () => {
    const page = fixture();
    const providers = vi.fn().mockRejectedValue(new Error("Provider lookup must not run for accepted turns."));
    const loaded = sync({
      activeTurnNumber: 1,
      campaign: { ...sync().campaign, activeTurnNumber: 1 },
      turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      providers,
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    expect(providers).not.toHaveBeenCalled();
    expect(page.document.querySelector("[data-story-reader]")?.textContent).toContain("Narration 1.");
    mounted.dispose();
  });

  it.each([
    ["flexible_scene", "scene"],
    ["flexible_action", "action"],
    ["action_only", "action"]
  ] as const)("submits the %s opening with the campaign's %s mode", async (turnControlStyle, expectedMode) => {
    const page = fixture();
    const run = {
      campaignId,
      jobId: "55555555-5555-4555-8555-555555555555",
      operationKind: "append" as const,
      replacementTurnId: null,
      async *watch() {},
      async *retryGeneration() {},
      cancelGeneration: vi.fn(),
      discardGeneration: vi.fn(),
      fetchResult: vi.fn()
    };
    const base = composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ turnControlStyle })] }),
      syncStatus: vi.fn().mockResolvedValue(sync())
    });
    const submit = vi.fn().mockResolvedValue(run);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, {
      ...base,
      workflow: { ...base.workflow, submit },
      idFactory: { ...base.idFactory, create: vi.fn(() => "opening-idempotency-key") }
    } as StoryPlayerComposition);
    await settle();

    const begin = page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']");
    expect(begin?.disabled).toBe(false);
    begin?.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(campaignId, expect.objectContaining({
      operationKind: "append",
      expectedTurnNumber: 1,
      request: expect.objectContaining({
        action: "Take the real first action.",
        requestedInputMode: expectedMode,
        resolvedInputMode: expectedMode,
        inputModeSource: "opening_action"
      })
    }));
    mounted.dispose();
  });

  it("begins a world without a first action with a sentence of its own", async () => {
    const page = fixture(), loaded = sync();
    const base = composition({ syncStatus: vi.fn().mockResolvedValue({ ...loaded, world: { ...loaded.world, firstAction: "  " } }) });
    const submit = vi.fn().mockRejectedValue(new Error("stop here"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, { ...base, workflow: { ...base.workflow, submit } } as StoryPlayerComposition);
    await settle();
    expect(page.document.querySelector("[data-first-action]")?.textContent).toBe("Begin the adventure.");
    page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']")?.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(campaignId, expect.objectContaining({ request: expect.objectContaining({ action: "Begin the adventure." }) }));
    mounted.dispose();
  });

  it("keeps an explicit Story Direction selection through history and runtime refreshes", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 },
      activeTurnNumber: 1,
      turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      campaignStore,
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ turnControlStyle: "flexible_action", activeTurnNumber: 1 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    setStoryControl(page.document, "inputMode", "scene");
    expect(storyControl(page.document, "inputMode").value).toBe("scene");

    campaignStore.prependOlderTurns(turnWindow([0]));
    campaignStore.loadRuntimeState({ ...historicalState(1, "The observatory waits."), activeTurnNumber: 1, viewedTurnNumber: 1 });
    await settle();

    expect(storyControl(page.document, "inputMode").value).toBe("scene");
    mounted.dispose();
  });

  it("renders accepted narration without mechanics and exposes recovery as a bounded state", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 },
      activeTurnNumber: 1,
      generationRecovery: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "recoverable",
        expectedTurnNumber: 2,
        attempts: 1,
        errorCode: "generation_failed",
        errorMessage: "Story generation could not be completed.",
        diagnostic: { code: "context_budget_exceeded", operation: "story_generation", action: "adjust_context", scope: "campaign_context", requiredTokens: 1200, availableTokens: 1000 },
        resultTurnId: null,
        operationKind: "append",
        replacementTurnId: null
      },
      turns: {
        campaignId,
        nextCursor: null,
        turns: [{
          id: "66666666-6666-4666-8666-666666666666",
          turnNumber: 1,
          action: "Proceed.",
          inputMode: "action",
          inputModeSource: "explicit",
          narration: "The tested story continues.",
          choices: [],
          customActionSuggestion: "",
          imagePrompt: "",
          imageUrl: null,
          acceptedAt: "2026-08-18T00:00:00.000Z",
          chronicleRetrieval: null,
          reportedCost: null
        }]
      }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    const reader = page.document.querySelector("[data-story-reader]");
    expect(reader?.textContent).toContain("The tested story continues.");
    expect(reader?.textContent).not.toMatch(/Resolve Check|mechanics|difficulty/i);
    const recovery = page.document.querySelector("[data-story-recovery]")!;
    expect(recovery.textContent).toContain("Raise Story context in the campaign settings, discard this attempt, then start the turn again.");
    expect(recovery.querySelector("[data-failure-setting]")?.getAttribute("href"))
      .toBe(`/app/campaigns/${campaignId}/story?returnTo=${encodeURIComponent(`/app/story/${campaignId}`)}`);
    // The attempt keeps the old setting, so the same one cannot succeed.
    expect(recovery.querySelector("[data-action='retry-generation']")).toBeNull();
    // The next turn can be written while the failed one waits for a decision, but not sent.
    expect(storyControl(page.document, "draft").disabled).toBe(false);
    expect(storyControl(page.document, "length").disabled).toBe(false);
    expect(storyControl(page.document, "submit").disabled).toBe(true);
    mounted.dispose();
  });

  it("restores a persisted append draft after an authoritative failed recovery", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1, turnControlStyle: "flexible_action" },
      activeTurnNumber: 1,
      generationRecovery: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "failed",
        expectedTurnNumber: 2,
        attempts: 2,
        errorCode: "generation_failed",
        errorMessage: "Story generation could not be completed.",
        resultTurnId: null,
        operationKind: "append",
        replacementTurnId: null
      },
      turns: turnWindow([1])
    });
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, {
      ...base,
      failedTurnPrompts: {
        load: vi.fn(() => ({ campaignId, expectedTurnNumber: 2, generationId: "55555555-5555-4555-8555-555555555555", requestedInputMode: "scene" as const, action: "Return the lantern to its keeper." })),
        save: vi.fn(), clear: vi.fn()
      }
    } as StoryPlayerComposition);
    await settle();

    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value)
      .toBe("Return the lantern to its keeper.");
    mounted.dispose();
  });

  it.each([
    ["openrouter_platform", "OpenRouter reported a platform limit.", "2026-10-03T15:00:15.000Z"],
    ["upstream_provider", "An upstream provider reported a rate limit.", "2026-10-03T14:59:45.000Z"],
    ["unknown", "The provider did not identify which limit was reached.", null]
  ] as const)("shows safe %s guidance and leaves Retry/Discard usable", async (limitSource, message, retryAt) => {
    vi.useFakeTimers();
    const now = Date.parse("2026-10-03T15:00:00.000Z");
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1]), generationRecovery: {
      id: "55555555-5555-4555-8555-555555555555", status: "failed", expectedTurnNumber: 2, attempts: 1,
      errorCode: "generation_failed", errorMessage: "Generation could not be completed.", resultTurnId: null,
      operationKind: "append", replacementTurnId: null,
      failureDiagnostic: { code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying.",
        providerFailure: { version: 1, source: "http_error", httpStatus: 429, upstreamStatus: null, reason: "rate_limit", limitSource,
          retryAfterMs: retryAt ? 15000 : null, retryAt } },
      diagnostic: { code: "context_evidence_omitted", operation: "story_generation", action: "adjust_context" }
    } });
    const syncStatus = vi.fn().mockResolvedValue(loaded);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus }));
    await settle();
    const recovery = page.document.querySelector("[data-story-recovery]")!;
    expect(recovery.textContent).toContain(message);
    const details = recovery.querySelector("details")!;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain(message);
    // Something that was only left out did not stop the turn.
    expect(details.textContent).toContain("Some optional story evidence was omitted");
    details.remove();
    expect(recovery.textContent).toContain("The text provider has received too many requests.");
    expect(recovery.textContent).toContain(!retryAt ? "Wait a minute, then try again."
      : Date.parse(retryAt) > now ? `Wait until ${new Date(retryAt).toLocaleString()}, then try again.` : "The suggested wait is over. Try again.");
    expect(recovery.textContent).not.toMatch(/evidence|limiter|settings/u);
    for (const action of ["retry-generation", "discard-generation"]) {
      expect(recovery.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)?.disabled).toBe(false);
    }
    const before = syncStatus.mock.calls.length;
    clock.mockReturnValue(now + 60000);
    await vi.advanceTimersByTimeAsync(60000);
    await settle();
    expect(syncStatus).toHaveBeenCalledTimes(before);
    mounted.dispose();
  });

  it("shows provider guidance from the latest live failure and safely ignores malformed optional evidence", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-03T15:00:00.000Z"));
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1]) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ campaignStore, syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await settle();
    const jobId = "55555555-5555-4555-8555-555555555555";
    const session = campaignStore.attachGeneration({ campaignId, jobId, operationKind: "append", replacementTurnId: null } as never);
    const failure = { id: jobId, campaignId, status: "failed", expectedTurnNumber: 2, attempts: 1, action: "Open the gate",
      operationKind: "append", replacementTurnId: null, partialNarration: null, resultTurnId: null,
      errorCode: "generation_failed", errorMessage: "Generation could not be completed.",
      failureDiagnostic: { code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying.",
        providerFailure: { version: 1, source: "http_error", httpStatus: 429, upstreamStatus: null, reason: "rate_limit",
          limitSource: "upstream_provider", retryAfterMs: null, retryAt: null } } };
    session.apply({ type: "status", snapshot: failure as never });
    session.apply({ type: "settled", outcome: "failed", error: new Error("Generation could not be completed.") });
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("An upstream provider reported a rate limit.");
    session.apply({ type: "status", snapshot: { ...failure, failureDiagnostic: { ...failure.failureDiagnostic,
      providerFailure: { version: 9, retryAt: "<script>PRIVATE_HTML_CANARY</script>" } } } as never });
    session.apply({ type: "settled", outcome: "failed", error: new Error("Generation could not be completed.") });
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("The text provider has received too many requests.");
    expect(page.root.textContent).not.toContain("PRIVATE_HTML_CANARY");
    expect(page.root.querySelector("script")).toBeNull();
    mounted.dispose();
  });

  it("displays the specific failure after reloading a failed generation", async () => {
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1]), generationRecovery: {
      id: "55555555-5555-4555-8555-555555555555", status: "failed", expectedTurnNumber: 2, attempts: 1,
      errorCode: "generation_failed", errorMessage: "Generation could not be completed.", resultTurnId: null,
      operationKind: "append", replacementTurnId: null,
      failureDiagnostic: { code: "provider_rate_limited", message: "The provider rate limit was reached. Wait before retrying." }
    } });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await settle();
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("The text provider has received too many requests.");
    mounted.dispose();
  });

  it("restores a retained scene prompt as an action when the current campaign policy no longer permits scenes", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1, turnControlStyle: "action_only" },
      activeTurnNumber: 1,
      generationRecovery: {
        id: "55555555-5555-4555-8555-555555555555", status: "failed", expectedTurnNumber: 2, attempts: 2,
        errorCode: "generation_failed", errorMessage: "Story generation could not be completed.", resultTurnId: null,
        operationKind: "append", replacementTurnId: null
      },
      turns: turnWindow([1])
    });
    const base = composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 1, turnControlStyle: "action_only" })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, {
      ...base,
      failedTurnPrompts: {
        load: vi.fn(() => ({ campaignId, expectedTurnNumber: 2, generationId: "55555555-5555-4555-8555-555555555555", requestedInputMode: "scene" as const, action: "Return the lantern to its keeper." })),
        save: vi.fn(), clear: vi.fn()
      }
    } as StoryPlayerComposition);
    await settle();

    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("Return the lantern to its keeper.");
    expect(storyControl(page.document, "inputMode").value).toBe("action");
    expect(page.document.querySelector(`${STORY.inputMode} [value="scene"]`)).toBeNull();
    mounted.dispose();
  });

  it("does not overwrite a newer composer draft when a recovered append becomes failed", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const recovery = {
      id: "55555555-5555-4555-8555-555555555555",
      status: "recoverable" as const,
      expectedTurnNumber: 2,
      attempts: 1,
      errorCode: "generation_failed",
      errorMessage: "Story generation could not be completed.",
      resultTurnId: null,
      operationKind: "append" as const,
      replacementTurnId: null
    };
    const pendingSubmissions = {
      load: vi.fn(() => ({
        operationKind: "append" as const,
        expectedTurnNumber: 2,
        createdAt: 1,
        request: {
          action: "Original submitted prompt.", requestedInputMode: "action" as const,
          resolvedInputMode: "action" as const, inputModeSource: "explicit" as const,
          idempotencyKey: "newer-draft-key", context: { budgetTokens: 32_000, compression: "auto" as const, recentTurns: 8 }
        }
      })), save: vi.fn(), clear: vi.fn()
    };
    const initial = sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, generationRecovery: recovery, turns: turnWindow([1]) });
    const base = composition({ campaignStore, syncStatus: vi.fn().mockResolvedValue(initial) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, { ...base, pendingSubmissions } as StoryPlayerComposition);
    await settle();
    const textarea = page.document.querySelector<StoryControl>(STORY.draft);
    if (!textarea) throw new Error("Story composer is missing.");
    textarea.value = "Newer unsaved draft.";
    textarea.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    campaignStore.load(sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, generationRecovery: { ...recovery, status: "failed", attempts: 2 }, turns: turnWindow([1]) }));
    await settle();

    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("Newer unsaved draft.");
    mounted.dispose();
  });

  it("does not restore an append draft while durable recovery remains available", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1,
      generationRecovery: {
        id: "55555555-5555-4555-8555-555555555555", status: "recoverable", expectedTurnNumber: 2, attempts: 1,
        errorCode: "generation_failed", errorMessage: "Story generation could not be completed.", resultTurnId: null,
        operationKind: "append", replacementTurnId: null
      }, turns: turnWindow([1])
    });
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, {
      ...base,
      pendingSubmissions: { load: () => ({ operationKind: "append", expectedTurnNumber: 2, createdAt: 1, request: { action: "Keep for explicit retry.", requestedInputMode: "action", resolvedInputMode: "action", inputModeSource: "explicit", idempotencyKey: "recoverable-key", context: { budgetTokens: 32_000, compression: "auto", recentTurns: 8 } } }), save: vi.fn(), clear: vi.fn() }
    } as StoryPlayerComposition);
    await settle();

    expect(page.document.querySelector<StoryControl>(STORY.draft)?.value).toBe("");
    mounted.dispose();
  });

  /** One 400-pixel turn in a window of 600 pixels. The next one is written on a page of its own, in the same place. */
  function streamingFixture() {
    const page = fixture();
    const written = { height: 500 };
    const layout = installLayout(page.window, (element) => element.matches("[data-story-leaf]") ? { top: 100, height: 400 }
      : element.matches("[data-story-generation-preview]") ? { top: 100, height: written.height } : null, { height: 600 });
    const campaignStore = createCampaignStore();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({ campaignStore, syncStatus: vi.fn().mockResolvedValue(sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    })) }));
    const jobId = "55555555-5555-4555-8555-555555555555";
    const follow = () => page.document.querySelector<HTMLButtonElement>("[data-action='resume-generation-following']");
    let session: ReturnType<typeof campaignStore.attachGeneration>;
    const begin = () => {
      session = campaignStore.attachGeneration({ campaignId, jobId, operationKind: "append", replacementTurnId: null } as never);
      return (text: string) => session.apply({ type: "narration", text } as never);
    };
    const report = (status: string, review?: unknown) => session.apply({ type: "status", snapshot: {
      id: jobId, campaignId, status, operationKind: "append", replacementTurnId: null, action: "Continue.", expectedTurnNumber: 2, attempts: 1, resultTurnId: null,
      errorCode: null, errorMessage: null, partialNarration: null, ...(review ? { review } : {})
    } } as never);
    return { page, layout, written, mounted, follow, begin, report };
  }

  it("follows the end of the text that is being written", async () => {
    const { page, layout, written, mounted, follow, begin } = streamingFixture();
    await settle();
    const write = begin();
    expect(layout.y).toBe(100 + 500 + 24 - 600);
    layout.settle();
    written.height = 900;
    write("The lantern goes out. Someone laughs.");
    expect(page.document.querySelector("[data-story-generation-preview] .story-prose")?.textContent).toBe("The lantern goes out. Someone laughs.");
    expect(layout.y).toBe(100 + 900 + 24 - 600);
    layout.settle();
    expect(follow()).toBeNull();
    mounted.dispose();
  });

  it("stops following when the reader scrolls and goes on when asked to", async () => {
    const { layout, written, mounted, follow, begin } = streamingFixture();
    await settle();
    const write = begin();
    layout.settle();
    layout.scroll(200);
    expect(follow()?.textContent).toBe("Follow live");
    written.height = 900;
    write("The lantern goes out. Someone laughs.");
    expect(layout.y).toBe(200);

    follow()!.click();
    expect(layout.y).toBe(100 + 900 + 24 - 600);
    expect(follow()).toBeNull();
    mounted.dispose();
    layout.scroll(0);
    expect(follow()).toBeNull();
  });

  it("goes on following when the page moved because a panel closed, not because the reader scrolled", async () => {
    const { page, layout, written, mounted, follow, begin, report } = streamingFixture();
    await settle();
    const write = begin();
    layout.settle();
    report("recoverable", { version: 1, reviewId: "66666666-6666-4666-8666-666666666666", revision: 1, state: "pending", stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], canKeep: true, canRetry: true });
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("This turn needs your review");
    // The panel leaves, the page is shorter, and the browser reports the new place.
    written.height = 100;
    report("queued");
    layout.settle();
    expect(follow()).toBeNull();
    written.height = 900;
    write("The lantern goes out. Someone laughs.");
    expect(layout.y).toBe(100 + 900 + 24 - 600);
    mounted.dispose();
  });

  it("disables history restart and branch controls while generation is active", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555", status: "generating", action: "Continue",
        expectedTurnNumber: 2, createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append", replacementTurnId: null
      },
      turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await settle();

    page.document.querySelector<StoryControl>(STORY.history)?.click();
    await settle();
    expect(page.document.querySelector<HTMLButtonElement>("[data-history-inspect]")?.disabled).toBe(false);
    expect(page.document.querySelector<HTMLButtonElement>("[data-history-restart]")?.disabled).toBe(true);
    mounted.dispose();
  });

  it("disables Branch and Rewind if generation starts while their dialog is open", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({
      campaignStore, syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    page.document.querySelector<StoryControl>(STORY.history)?.click();
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-history-restart]")?.click();
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='branch-from-turn']")?.disabled).toBe(false);
    campaignStore.load(sync({
      ...loaded,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555", status: "generating", action: "Continue",
        expectedTurnNumber: 2, createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append", replacementTurnId: null
      }
    }));
    await settle();

    expect(page.document.querySelector<HTMLButtonElement>("[data-action='branch-from-turn']")?.disabled).toBe(true);
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='rewind-from-turn']")?.disabled).toBe(true);
    mounted.dispose();
  });

  it("removes the viewport scroll listener on disposal", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555", status: "generating", action: "Continue",
        expectedTurnNumber: 2, createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append", replacementTurnId: null
      },
      turns: turnWindow([1])
    });
    const storyWindow = page.root.ownerDocument.defaultView;
    if (!storyWindow) throw new Error("Story fixture window is missing.");
    const activeScrollListeners = new Set<EventListenerOrEventListenerObject>();
    const originalAdd = storyWindow.addEventListener.bind(storyWindow);
    const originalRemove = storyWindow.removeEventListener.bind(storyWindow);
    storyWindow.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => {
        if (type === "scroll" && listener) activeScrollListeners.add(listener);
        return originalAdd(type, listener, options);
      }) as typeof storyWindow.addEventListener;
    storyWindow.removeEventListener = ((type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | EventListenerOptions) => {
        if (type === "scroll" && listener) activeScrollListeners.delete(listener);
        return originalRemove(type, listener, options);
      }) as typeof storyWindow.removeEventListener;
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await settle();
    expect(activeScrollListeners.size).toBe(1);
    mounted.dispose();
    page.window.dispatchEvent(new page.window.Event("scroll"));
    await settle();

    expect(activeScrollListeners).toEqual(new Set());
    expect(page.document.querySelector("[data-action='resume-generation-following']")).toBeNull();
  });

  it("loads the pictures of a turn that has just been finished", async () => {
    const page = fixture();
    const completed = {
      id: "55555555-5555-4555-8555-555555555555", campaignId, expectedTurnNumber: 2, turnNumber: 2,
      resultTurnId: "66666666-6666-4666-8666-666666666666", action: "Continue.", inputMode: "action", inputModeSource: "explicit",
      narration: "The observatory opens.", choices: [], customActionSuggestion: "", imagePrompt: "", acceptedAt: "2026-08-18T00:01:00.000Z",
      stateSnapshot: {}, chronicleRetrieval: null, reportedCost: null
    };
    const segments = vi.fn().mockResolvedValue({ campaignId, segments: [] });
    const campaignStore = createCampaignStore();
    const base = composition({
      campaignStore,
      syncStatus: vi.fn().mockResolvedValue(sync({
        campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
      }))
    });
    const prepared = {
      ...base,
      workflow: {
        submit: vi.fn(),
        resume: vi.fn(async () => ({
          campaignId, jobId: completed.id, operationKind: "append", replacementTurnId: null,
          async *watch() { yield { type: "settled" as const, outcome: "completed" as const, result: completed }; },
          async *retryGeneration() {}, cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
        }))
      },
      delay: { wait: vi.fn().mockResolvedValue(undefined) },
      illustrations: {
        ...base.illustrations,
        config: vi.fn().mockResolvedValue({ enabled: true, sourcePolicy: "library_then_generate" }),
        segments
      }
    } as StoryPlayerComposition;
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, prepared);

    await vi.waitFor(() => expect(page.document.querySelector("[data-story-leaf]")?.textContent).toContain("The observatory opens."));
    await vi.waitFor(() => expect(segments.mock.calls.length).toBeGreaterThan(1));
    expect(segments).toHaveBeenLastCalledWith(campaignId, expect.any(AbortSignal));
    mounted.dispose();
  });

  it("returns focus to the button that opened a dialog, after Escape and after Close", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, {
      ...base,
      api: {
        ...base.api,
        campaigns: {
          ...base.api.campaigns,
          getTurnCorrection: vi.fn().mockResolvedValue({
            ownerUserId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", campaignId,
            turnId: "00000000-0000-4000-8000-000000000001", turnNumber: 1,
            correctionRevision: 0, originalNarration: "Narration 1.", effectiveNarration: "Narration 1.",
            correctedAt: null, illustrationsMayBeStale: false
          })
        }
      }
    } as StoryPlayerComposition);
    await settle();

    const edit = page.document.querySelector<HTMLButtonElement>("[data-action='edit-response']")!;
    const focus = vi.spyOn(edit, "focus");
    const dialog = () => page.document.querySelector<HTMLDialogElement>("[data-story-tool-dialog]");
    edit.click();
    await vi.waitFor(() => expect(dialog()?.querySelector("[data-correction-narration]")).toBeTruthy());
    pressEscape(dialog()!);
    expect(dialog()).toBeNull();
    expect(focus).toHaveBeenCalledTimes(1);

    edit.click();
    dialog()!.querySelector<HTMLElement>(".app-dialog__close")!.click();
    expect(dialog()).toBeNull();
    expect(focus).toHaveBeenCalledTimes(2);
    mounted.dispose();
  });

  it("retries the latest turn in its own dialog and leaves the unsent draft alone", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const submit = vi.fn().mockResolvedValue({
      campaignId, jobId: "55555555-5555-4555-8555-555555555555", operationKind: "replace_latest", replacementTurnId: loaded.turns.turns[0]!.id,
      async *watch() {}, async *retryGeneration() {}, cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, { ...base, workflow: { ...base.workflow, submit } } as StoryPlayerComposition);
    await settle();
    setStoryControl(page.document, "draft", "What I will do next.");

    storyControl(page.document, "retry").click();
    const dialog = page.document.querySelector("[data-story-retry]")!;
    const action = dialog.querySelector<StoryControl>("[data-retry-action]")!;
    expect(action.value).toBe("Action 1");
    action.value = "Action 1, but quietly.";
    dialog.querySelector<HTMLElement>("[data-action='regenerate-turn']")!.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(campaignId, expect.objectContaining({
      operationKind: "replace_latest", request: expect.objectContaining({ action: "Action 1, but quietly.", expectedCurrentTurnNumber: 1 })
    }));
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-retry]")).toBeNull());
    expect(storyControl(page.document, "draft").value).toBe("What I will do next.");
    mounted.dispose();
  });

  it.each([
    ["action_only", "scene", "explicit", "action", "explicit"],
    ["flexible_action", "scene", "fallback", "scene", "explicit"],
    ["flexible_scene", "scene", "auto", "scene", "explicit"],
    ["flexible_action", "action", "opening_action", "action", "opening_action"]
  ] as const)("retries a turn in a %s campaign that was sent as %s by %s", async (turnControlStyle, inputMode, inputModeSource, sentMode, sentSource) => {
    const page = fixture();
    const base0 = sync();
    const window = turnWindow([1]);
    const loaded = sync({
      campaign: { ...base0.campaign, activeTurnNumber: 1, turnControlStyle }, activeTurnNumber: 1, turnControlStyle,
      turns: { ...window, turns: window.turns.map((item) => ({ ...item, inputMode, inputModeSource })) }
    } as never);
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const campaigns = { ...base.api.campaigns, list: vi.fn(async () => ({ campaigns: (await base.api.campaigns.list()).campaigns.map((item) => ({ ...item, turnControlStyle })) })) };
    const submit = vi.fn().mockRejectedValue(new Error("offline"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, { ...base, api: { ...base.api, campaigns }, workflow: { ...base.workflow, submit } } as unknown as StoryPlayerComposition);
    await settle();
    storyControl(page.document, "retry").click();
    page.document.querySelector<HTMLElement>("[data-story-retry] [data-action='regenerate-turn']")!.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit.mock.calls[0]![1].request).toMatchObject({ requestedInputMode: sentMode, resolvedInputMode: sentMode, inputModeSource: sentSource });
    mounted.dispose();
  });

  it("prepares an explicit composer submission with its selected turn length", () => {
    expect(prepareTurnSubmission("Try another path.", "action", "brief")).toEqual({
      action: "Try another path.",
      requestedInputMode: "action",
      resolvedInputMode: "action",
      inputModeSource: "explicit",
      storyLengthProfileOverride: "brief"
    });
  });

  it("keeps accepted narration and Continue Story available when illustration loading fails", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const base = composition({ syncStatus: vi.fn().mockResolvedValue(loaded) });
    const config = vi.fn().mockRejectedValue(new Error("illustration endpoint unavailable"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, {
      ...base,
      illustrations: { ...base.illustrations, config, segments: vi.fn() }
    } as StoryPlayerComposition);

    await settle();

    expect(config).toHaveBeenCalledWith(campaignId, expect.any(AbortSignal));
    expect(page.document.querySelector("[data-story-leaf]")?.parentElement?.textContent).toContain("Pictures are unavailable");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).toContain("Narration 1.");
    expect(page.document.querySelector<StoryControl>(STORY.submit)).toBeTruthy();
    mounted.dispose();
  });

  it("renders a text-safe reader from the campaign projection without normal-leaf mechanics", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 5 },
      activeTurnNumber: 5,
      turns: {
        campaignId,
        nextCursor: null,
        turns: [{
          id: "66666666-6666-4666-8666-666666666666",
          turnNumber: 5,
          action: "Cross the flooded bridge.",
          inputMode: "action",
          inputModeSource: "explicit",
          narration: "<script>window.alert('unsafe')</script>\n\nThe corrected current narration remains fiction.",
          choices: [],
          customActionSuggestion: "",
          imagePrompt: "",
          imageUrl: null,
          acceptedAt: "2026-08-18T00:00:00.000Z",
          chronicleRetrieval: null,
          reportedCost: { amount: "0.0123", currency: "USD", byCategory: { story: "0.0123", image: "0", memory: "0" } }
        }]
      }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 5 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 5 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    expect(page.document.querySelector("[data-story-title]")?.textContent).toBe("Campaign under test");
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 5 of 5");
    const leaf = page.document.querySelector("[data-story-leaf]");
    expect(leaf?.textContent).toContain("Cross the flooded bridge.");
    expect(leaf?.textContent).toContain("0.0123 USD");
    expect([...leaf?.querySelectorAll(".story-narration") ?? []].map((paragraph) => paragraph.textContent)).toEqual([
      "<script>window.alert('unsafe')</script>",
      "The corrected current narration remains fiction."
    ]);
    expect(leaf?.querySelector("script")).toBeNull();
    expect(leaf?.textContent).toContain("Edit Response");
    expect(leaf?.textContent).toContain("Inspect State");
    expect(leaf?.textContent).not.toMatch(/Resolve Check|mechanics|difficulty/i);
    mounted.dispose();
  });

  it("reads just the turn that the address names, however old it is", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 900 }, activeTurnNumber: 900, turns: { ...turnWindow([900]), nextCursor: "older-turns-available" }
    });
    const turns = vi.fn();
    const getTurn = vi.fn(async (_campaign: string, turnNumber: number) => ({ campaignId, turn: turnWindow([turnNumber]).turns[0] }));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 2 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 900 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), turns, getTurn
    }));
    await settle();

    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 2 of 900");
    expect(page.document.querySelector("[data-story-leaf]")?.textContent).toContain("Narration 2.");
    expect(getTurn).toHaveBeenCalledExactlyOnceWith(campaignId, 2, expect.any(AbortSignal));
    expect(turns).not.toHaveBeenCalled();
    expect(page.document.querySelector<HTMLElement>("[data-composer-root]")?.hidden).toBe(true);
    expect(page.document.querySelector("[data-story-earlier]")?.textContent).toContain("The story continues after Turn 900.");
    mounted.dispose();
  });

  it("renders a not-found state instead of falling back to latest for an absent deep-linked turn", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 9 },
      activeTurnNumber: 9,
      turns: { ...turnWindow([9]), nextCursor: "older-turns-available" }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 2 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 9 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded),
      turns: vi.fn().mockResolvedValue({ campaignId, turns: turnWindow([4, 5]).turns, nextCursor: null })
    }));

    await vi.waitFor(() => expect(page.document.querySelector("[data-story-error]")?.textContent).toContain("not found"));
    expect(page.document.querySelector("[data-story-leaf]")).toBeNull();
    mounted.dispose();
  });

  it("goes back past the turns that came with the page, and says so when that fails", async () => {
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: { ...turnWindow([6, 7]), nextCursor: "before-6" } });
    const getTurn = vi.fn(async (_campaign: string, turnNumber: number) => ({ campaignId, turn: turnWindow([turnNumber]).turns[0] }));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), getTurn
    }));
    await settle();
    const previous = () => page.document.querySelector<HTMLButtonElement>("[data-action='previous-turn']")!.click();
    previous();
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Opening Turn 5…");
    await settle();
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 5 of 7");
    expect(page.document.querySelector("[data-story-leaf]")?.textContent).toContain("Narration 5.");

    getTurn.mockRejectedValueOnce(new Error("offline"));
    previous();
    await settle();
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 5 of 7");
    expect(page.document.querySelector("[data-story-notice]")?.textContent).toBe("Turn 4 could not be opened. Your current scene is unchanged.");
    mounted.dispose();
  });

  it("moves reader Previous exactly one loaded persisted turn", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 8 },
      activeTurnNumber: 8,
      turns: turnWindow([6, 7, 8])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 8 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 8 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    page.document.querySelector<HTMLButtonElement>("[data-action='previous-turn']")?.click();
    await settle();

    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 7 of 8");
    mounted.dispose();
  });

  it("moves reader Next exactly one loaded persisted turn", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 8 },
      activeTurnNumber: 8,
      turns: turnWindow([6, 7, 8])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 8 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    page.document.querySelector<HTMLButtonElement>("[data-action='next-turn']")?.click();
    await settle();

    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 7 of 8");
    mounted.dispose();
  });

  it("lists the turns in a dialog that can retry, and leaves the page alone when they cannot be loaded", async () => {
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([6, 7]) });
    const item = (turnNumber: number) => ({ id: turnWindow([turnNumber]).turns[0]!.id, turnNumber, excerpt: `Excerpt ${turnNumber}` });
    const searchHistory = vi.fn().mockRejectedValueOnce(new Error("history unavailable")).mockResolvedValue({ campaignId, items: [item(7), item(6)], nextCursor: null });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), searchHistory
    }));
    await settle();
    storyControl(page.document, "history").click();
    await settle();

    const dialog = page.document.querySelector<HTMLElement>("[data-story-history]")!;
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(dialog.textContent).toContain("The turns could not be loaded.");
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 7 of 7");
    dialog.querySelector<HTMLElement>("[data-history-retry]")!.click();
    await settle();
    expect([...dialog.querySelectorAll<HTMLElement>(".story-history-turn")].map((row) => row.dataset.turnNumber)).toEqual(["7", "6"]);
    expect(searchHistory).toHaveBeenLastCalledWith(campaignId, { q: "", before: undefined, limit: 50 }, expect.any(AbortSignal));
    mounted.dispose();
  });

  it("reads, inspects and restarts from the turn that is chosen in the history", async () => {
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([6, 7]) });
    const item = (turnNumber: number) => ({ id: turnWindow([turnNumber]).turns[0]!.id, turnNumber, excerpt: `Excerpt ${turnNumber}` });
    const state = vi.fn().mockResolvedValue(historicalState(6, "Archived continuity for turn six."));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), state,
      searchHistory: vi.fn().mockResolvedValue({ campaignId, items: [item(7), item(6)], nextCursor: null })
    }));
    await settle();
    const opener = storyControl(page.document, "history");
    const focus = vi.spyOn(opener, "focus");
    opener.click();
    await settle();

    const dialog = page.document.querySelector<HTMLDialogElement>("[data-story-history]")!;
    expect(page.document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent).toBe("Turn History & State");
    dialog.querySelector<HTMLElement>(".story-history-turn[data-turn-number='6']")!.click();
    await settle();
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(page.document.querySelector(STORY.context)?.textContent).toBe("Turn 6 of 7");
    expect(dialog.querySelector("[data-history-read]")?.textContent).toBe("Read Turn 6");

    dialog.querySelector<HTMLElement>("[data-history-inspect]")!.click();
    await settle();
    expect(state).toHaveBeenCalledWith(campaignId, 6, undefined);
    const inspector = page.document.querySelector<HTMLDialogElement>("[data-story-state-dialog]")!;
    for (const known of ["Archived continuity for turn six.", "The observatory lens is cracked.", "Private campaign scratchpad.", "Moon phase", "Midnight bell", "Bell echo"]) {
      expect(inspector.textContent).toContain(known);
    }
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Archived continuity for turn six.");
    pressEscape(inspector);
    expect(dialog.hasAttribute("open")).toBe(true);

    dialog.querySelector<HTMLElement>("[data-history-restart]")!.click();
    page.document.querySelector<HTMLElement>("[data-action='rewind-from-turn']")!.click();
    expect(openQuestion(page.document)?.title).toBe("Rewind to Turn 6?");
    openQuestion(page.document)!.cancel();
    await settle();
    pressEscape([...page.document.querySelectorAll<HTMLDialogElement>("[data-story-tool-dialog][open]")].at(-1)!);

    dialog.querySelector<HTMLElement>("[data-history-read]")!.click();
    expect(dialog.hasAttribute("open")).toBe(false);
    expect(focus).toHaveBeenCalled();
    expect(page.document.querySelector("[data-story-leaf]")?.textContent).toContain("Narration 6.");
    mounted.dispose();
  });

  it.each([
    ["flexible_scene", false],
    ["flexible_action", true]
  ] as const)("the %s state inspector shows Game data: %s", async (turnControlStyle, showsGameData) => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7, turnControlStyle }, activeTurnNumber: 7,
      turns: { campaignId, nextCursor: null, turns: [6, 7].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      })) }
    });
    const state = vi.fn().mockResolvedValue(historicalState(6, "Mode-gated inspection."));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7, turnControlStyle })] }), syncStatus: vi.fn().mockResolvedValue(loaded), state
    }));
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-story-reader] [data-action='inspect-state']")?.click();
    await settle();

    const text = page.document.querySelector("[data-story-state-inspector]")?.textContent ?? "";
    expect(text).toContain("Mode-gated inspection.");
    for (const gameData of ["Moon phase", "Courage", "Midnight bell"]) {
      expect(text.includes(gameData)).toBe(showsGameData);
    }
    const note = "Stats and Game trackers are kept but not used in Storyteller campaigns.";
    expect(text.includes(note)).toBe(!showsGameData);
    expect(text.replace(note, "").includes("Game trackers")).toBe(showsGameData);
    expect(text.includes("Trackers")).toBe(false);
    mounted.dispose();
  });

  it("inspects the state of the turn on the page without showing its mechanics there", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7,
      turns: { campaignId, nextCursor: null, turns: [6, 7].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      })) }
    });
    const state = vi.fn().mockResolvedValue(historicalState(6, "Reader inspection is dialog-only."));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), state
    }));
    await settle();

    page.document.querySelector<HTMLButtonElement>("[data-story-reader] [data-action='inspect-state']")?.click();
    await settle();

    expect(state).toHaveBeenCalledWith(campaignId, 6, undefined);
    expect(page.document.querySelector("[data-story-history]")).toBeNull();
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Reader inspection is dialog-only.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Resolve Check");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Courage: 9 / 12 (success)");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Reader inspection is dialog-only.");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Inspector-only mechanics.");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Resolve Check");
    mounted.dispose();
  });

  it("keeps the newest selected inspection when an older response arrives last", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7,
      turns: { campaignId, nextCursor: null, turns: [6, 7].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      })) }
    });
    const older = deferred<CampaignRuntimeStateResponse | null>();
    const newer = deferred<CampaignRuntimeStateResponse | null>();
    const state = vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), state
    }));
    await settle();

    const inspect = () => page.document.querySelector<HTMLButtonElement>("[data-story-leaf] [data-action='inspect-state']")!.click();
    inspect();
    pressEscape(page.document.querySelector<HTMLDialogElement>("[data-story-state-dialog]")!);
    page.document.querySelector<HTMLButtonElement>("[data-action='next-turn']")!.click();
    await settle();
    inspect();
    await settle();

    newer.resolve(historicalState(7, "Newer inspection wins."));
    await settle();
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Newer inspection wins.");

    older.resolve(historicalState(6, "Older inspection must not overwrite."));
    await settle();
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Newer inspection wins.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).not.toContain("Older inspection must not overwrite.");
    mounted.dispose();
  });

  it("reads several turns in one piece and adds earlier ones on request", async () => {
    const page = fixture();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: { ...turnWindow([6, 7]), nextCursor: "before-6" } });
    const getSceneWindow = vi.fn().mockResolvedValue({
      campaignId, anchor: { turnNumber: 6, id: turnWindow([6]).turns[0]!.id }, direction: "older", turns: turnWindow([4, 5, 6]).turns, hasMore: true, historyToken: "window"
    });
    const base = composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded),
      session: vi.fn().mockResolvedValue({ user: { settings: { continuousReading: true } } })
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, { ...base, readerHistory: { ...base.readerHistory, getSceneWindow } } as StoryPlayerComposition);
    await settle();

    const titles = () => [...page.document.querySelectorAll("[data-story-leaf] h2")].map((title) => title.textContent);
    expect(titles()).toEqual(["Turn 6", "Turn 7"]);
    expect(page.document.querySelectorAll("[data-story-leaf] [data-action='undo-latest']")).toHaveLength(1);
    expect(page.document.querySelector<HTMLElement>("[data-composer-root]")?.hidden).toBe(false);
    page.document.querySelector<HTMLButtonElement>("[data-action='load-older-scenes']")!.click();
    await settle();
    expect(getSceneWindow).toHaveBeenCalledOnce();
    // One group of scenes gives way to the next, so the page stays short.
    expect(titles()).toEqual(["Turn 4", "Turn 5", "Turn 6"]);
    expect(page.document.querySelector("[data-story-leaf] [data-action='undo-latest']")).toBeNull();
    expect(page.document.querySelector<HTMLElement>("[data-composer-root]")?.hidden).toBe(true);
    expect(page.document.querySelector("[data-action='load-newer-scenes']")?.closest("[hidden]")).toBeNull();
    mounted.dispose();
  });

  it("aborts work, unsubscribes, and removes listeners on disposal without page polling", async () => {
    const page = fixture();
    const baseStore = createCampaignStore();
    const unsubscribe = vi.fn();
    const campaignStore = {
      ...baseStore,
      store: {
        get: baseStore.store.get,
        subscribe: (listener: Parameters<typeof baseStore.store.subscribe>[0]) => {
          const stop = baseStore.store.subscribe(listener);
          return () => { unsubscribe(); stop(); };
        }
      }
    } as CampaignStoreController;
    const syncStatus = vi.fn((_: string, signal?: AbortSignal) => new Promise<CampaignSyncStatus>(() => {
      expect(signal).toBeDefined();
    }));
    const clearInterval = vi.spyOn(globalThis, "clearInterval");
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({ campaignStore, syncStatus }));

    mounted.dispose();

    expect(syncStatus.mock.calls[0]?.[1]?.aborted).toBe(true);
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    expect(clearInterval).not.toHaveBeenCalled();
  });
});

describe("Story Characters", () => {
  const IVEN = "33333333-3333-4333-8333-333333333333";
  const MARA = "55555555-5555-4555-8555-555555555555";
  const castPerson = (id: string, name: string, extra: Record<string, unknown> = {}) => ({ id, name, aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null, ...extra });
  const people = [castPerson(IVEN, "Iven Ash", { origin: { kind: "protagonist", selectedCharacterId: null } }), castPerson(MARA, "Mara")];
  const castBoundary = { turnNumber: 0, timelineRevision: 0 };

  function castApi() {
    return {
      list: vi.fn(async () => ({ revision: 1, boundary: castBoundary, capabilities: { castEditing: true }, characters: people, nextCursor: null })),
      detail: vi.fn(async (_campaign: string, id: string) => ({ revision: 1, boundary: castBoundary, capabilities: { castEditing: true }, character: people.find(item => item.id === id)!, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [],
        ...(id === IVEN ? { startingProfile: { name: "Iven Ash", profile: characterProfileSchema.parse({}), revision: 1, inheritedFromSnapshot: false, legacyCharacterText: "" } } : {}) })),
      candidates: async () => ({ revision: 1, boundary: castBoundary, capabilities: { castEditing: true }, candidates: [], nextCursor: null }),
      discoveryStatus: async () => null,
      editStartingProfile: vi.fn(async (_campaign: string, id: string, body: { name: string; profile: unknown }) => ({ revision: 2, boundary: castBoundary,
        character: { ...people.find(item => item.id === id)!, name: body.name }, startingProfile: { name: body.name, profile: body.profile, revision: 2 } })),
      workspaceStatus: async () => { throw new Error("unavailable"); }
    };
  }

  /** The panel mounts its dialog on the global document, as the browser does. */
  function charactersFixture(options: { hash?: string; syncStatus?: ReturnType<typeof vi.fn> } = {}) {
    const page = fixture();
    vi.stubGlobal("document", page.document);
    vi.stubGlobal("window", page.window);
    vi.stubGlobal("HTMLElement", page.window.HTMLElement);
    const location = { origin: "https://story.example.test", pathname: `/app/story/${campaignId}`, search: "?from=library", hash: options.hash ?? "" };
    const replaceState = vi.fn((_state: unknown, _title: string, url: string) => { location.hash = url.includes("#") ? url.slice(url.indexOf("#")) : ""; });
    if (options.hash !== undefined) {
      // Linkedom's window falls back to globalThis, so a defined location can outlive the test; put back what was there.
      const targets = [page.window as object, globalThis as object];
      const before = targets.map(target => (["location", "history"] as const).map(name => [target, name, Object.getOwnPropertyDescriptor(target, name)] as const)).flat();
      onTestFinished(() => {
        for (const [target, name, descriptor] of before) {
          if (descriptor) Object.defineProperty(target, name, descriptor);
          else delete (target as Record<string, unknown>)[name];
        }
      });
      Object.defineProperty(page.window, "location", { configurable: true, value: location });
      Object.defineProperty(page.window, "history", { configurable: true, value: { replaceState } });
    }
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const story = composition({ syncStatus: options.syncStatus ?? vi.fn().mockResolvedValue(loaded), state: vi.fn(async () => ({ rpgStats: [] })) as never });
    const cast = castApi();
    const dialog = () => page.document.querySelector<HTMLDialogElement>("#campaignCastDialog");
    const pageTitle = () => dialog()?.querySelector(".character-page h1")?.textContent;
    const button = (text: string) => [...(dialog()?.querySelectorAll<HTMLElement>("wa-button") ?? [])].find(item => item.textContent === text);
    return { page, story, cast, loaded, dialog, pageTitle, button, replaceState };
  }

  it("the story header has a visible Characters button that opens the workspace", async () => {
    const { page, story, cast, dialog, button } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(page.root.querySelector(STORY.characters)).not.toBeNull());
    const characters = page.root.querySelector<StoryControl>(`.site-header ${STORY.characters}`);
    expect(characters?.textContent).toBe("Characters");
    expect(storyTools(page.root).has("open-characters")).toBe(false);
    await vi.waitFor(() => expect(characters?.disabled).toBe(false));

    const focus = vi.spyOn(characters!, "focus");
    characters!.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    expect(cast.list).toHaveBeenCalledWith(campaignId, expect.anything());

    button("Close")!.click();
    expect(dialog()?.hasAttribute("open")).toBe(false);
    expect(focus).toHaveBeenCalled();
    mounted.dispose();
  });

  it("#characters/starting opens the Starting Character's page after the campaign loads", async () => {
    const pending = deferred<CampaignSyncStatus>();
    const syncStatus = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(async () => sync());
    const { page, story, cast, dialog, pageTitle, loaded } = charactersFixture({ hash: "#characters/starting", syncStatus });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await settle();
    expect(dialog()?.hasAttribute("open") ?? false).toBe(false);

    pending.resolve(loaded);
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    mounted.dispose();
  });

  it("#characters opens the workspace after the campaign loads", async () => {
    const { page, story, cast, dialog } = charactersFixture({ hash: "#characters" });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    mounted.dispose();
  });

  it("the #characters hash is consumed once the panel opens, so a reload does not reopen it", async () => {
    const pending = deferred<CampaignSyncStatus>();
    const syncStatus = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(async () => sync());
    const { page, story, cast, dialog, loaded, replaceState } = charactersFixture({ hash: "#characters", syncStatus });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await settle();
    expect(replaceState).not.toHaveBeenCalled();

    pending.resolve(loaded);
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(null, "", `/app/story/${campaignId}?from=library`);
    mounted.dispose();
  });

  it("#characters/starting still opens after a failed load and a Retry, and is consumed only then", async () => {
    const syncStatus = vi.fn().mockRejectedValueOnce(new Error("offline"));
    const { page, story, cast, dialog, pageTitle, loaded, replaceState } = charactersFixture({ hash: "#characters/starting", syncStatus });
    syncStatus.mockImplementation(async () => loaded);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    const retry = await vi.waitFor(() => {
      const control = page.root.querySelector<HTMLButtonElement>('[data-action="retry-story"]');
      expect(control).not.toBeNull();
      return control!;
    });
    expect(dialog()?.hasAttribute("open") ?? false).toBe(false);
    expect(replaceState).not.toHaveBeenCalled();

    retry.click();
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    expect(replaceState).toHaveBeenCalledOnce();
    expect(replaceState).toHaveBeenCalledWith(null, "", `/app/story/${campaignId}?from=library`);
    mounted.dispose();
  });

  it.each([["#characters", "list"], ["#characters/starting", "detail"]] as const)("%s stays after the panel fails to open; the tools reload opens it again and then removes it once", async (hash, read) => {
    const { page, story, cast, dialog, pageTitle, button, replaceState } = charactersFixture({ hash });
    const shown = () => read === "list" ? dialog()?.querySelectorAll(".cast-roster-card").length === 2 : pageTitle() === "Iven Ash";
    const rewind = vi.fn(async () => ({}));
    Object.assign((story.api as unknown as { campaigns: object }).campaigns, { rewind });
    const undoLatest = () => {
      page.root.querySelector<HTMLButtonElement>("[data-action='undo-latest']")!.click();
      openQuestion(page.document)!.confirm();
    };
    cast[read].mockRejectedValueOnce(new Error("offline"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("offline"));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(replaceState).not.toHaveBeenCalled();
    button("Close")!.click();
    expect(dialog()?.hasAttribute("open")).toBe(false);

    undoLatest();
    await vi.waitFor(() => expect(shown()).toBe(true));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    await vi.waitFor(() => expect(replaceState).toHaveBeenCalledOnce());
    expect(replaceState).toHaveBeenCalledWith(null, "", `/app/story/${campaignId}?from=library`);
    button("Close")!.click();

    const list = vi.mocked(story.api.campaigns.list), loads = list.mock.calls.length;
    undoLatest();
    await vi.waitFor(() => expect(list.mock.calls.length).toBe(loads + 1));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(rewind).toHaveBeenCalledTimes(2);
    expect(dialog()?.hasAttribute("open")).toBe(false);
    expect(replaceState).toHaveBeenCalledOnce();
    mounted.dispose();
  });

  /** Mounts a linked page whose first reads fail, and returns what a user does after that. */
  async function failedLink(hash: string, fail: (view: ReturnType<typeof charactersFixture>) => void) {
    const view = charactersFixture({ hash }), { page, story, cast, dialog, button, replaceState } = view;
    Object.assign((story.api as unknown as { campaigns: object }).campaigns, { rewind: vi.fn(async () => ({})) });
    fail(view);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    const idle = () => new Promise(resolve => setTimeout(resolve, 0));
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("offline"));
    await idle();
    expect(replaceState).not.toHaveBeenCalled();
    const list = vi.mocked(story.api.campaigns.list);
    return { ...view, idle, mounted,
      close() { button("Close")!.click(); expect(dialog()?.hasAttribute("open")).toBe(false); },
      openWithButton: () => page.root.querySelector<StoryControl>(STORY.characters)!.click(),
      async undoLatest() {
        const loads = list.mock.calls.length;
        page.root.querySelector<HTMLButtonElement>("[data-action='undo-latest']")!.click();
        openQuestion(page.document)!.confirm();
        await vi.waitFor(() => expect(list.mock.calls.length).toBe(loads + 1));
        await idle();
      } };
  }
  const offline = new Error("offline");

  it.each([
    ["#characters", "Retry loading", ({ cast }) => { cast.list.mockRejectedValueOnce(offline); }],
    ["#characters", "Characters", ({ cast }) => { cast.list.mockRejectedValueOnce(offline); }],
    // With Cast editing off, the Starting Character's page has its own Retry loading.
    ["#characters/starting", "Retry loading", ({ cast }) => {
      cast.list.mockResolvedValue({ revision: 1, boundary: castBoundary, capabilities: { castEditing: false }, characters: people, nextCursor: null });
      cast.detail.mockRejectedValueOnce(offline);
    }],
    ["#characters/starting", "Back to characters", ({ cast }) => { cast.detail.mockRejectedValueOnce(offline); }],
    ["#characters/starting", "Characters", ({ cast }) => { cast.detail.mockRejectedValueOnce(offline); }]
  ] as ReadonlyArray<[string, string, (view: ReturnType<typeof charactersFixture>) => void]>)("%s is used up when %s shows the characters after the link failed", async (hash, route, fail) => {
    const link = await failedLink(hash, fail);
    if (route === "Characters") { link.close(); link.openWithButton(); } else link.button(route)!.click();
    await vi.waitFor(() => expect(link.dialog()?.querySelector(".cast-roster-card, .character-page")).not.toBeNull());
    expect(link.replaceState).toHaveBeenCalledOnce();
    expect(link.replaceState).toHaveBeenCalledWith(null, "", `/app/story/${campaignId}?from=library`);

    link.close();
    await link.undoLatest();
    expect(link.dialog()?.hasAttribute("open")).toBe(false);
    expect(link.replaceState).toHaveBeenCalledOnce();
    link.mounted.dispose();
  });

  it.each(["#characters", "#characters/starting"])("%s stays while every attempt fails, and a tools reload opens the panel again", async (hash) => {
    const link = await failedLink(hash, ({ cast }) => { cast.list.mockRejectedValue(offline); });
    link.button(hash === "#characters" ? "Retry loading" : "Back to characters")!.click();
    await link.idle();
    link.close(); link.openWithButton();
    await link.idle();
    link.close();
    await link.undoLatest();
    expect(link.dialog()?.hasAttribute("open")).toBe(true);
    expect(link.dialog()?.textContent).toContain("offline");
    expect(link.replaceState).not.toHaveBeenCalled();
    link.mounted.dispose();
  });

  it("a story page disposed while the linked panel loads leaves the address alone", async () => {
    const { page, story, cast, dialog, replaceState } = charactersFixture({ hash: "#characters" });
    const roster = await cast.list(), pending = deferred<typeof roster>();
    cast.list.mockClear().mockReturnValueOnce(pending.promise);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(cast.list).toHaveBeenCalled());
    mounted.dispose();
    pending.resolve(roster);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(dialog()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("the story draft is unchanged after opening Characters, saving and closing", async () => {
    const { page, story, cast, dialog, pageTitle, button } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(page.root.querySelector<StoryControl>(STORY.characters)?.disabled).toBe(false));
    const characters = storyControl(page.root, "characters");
    const draft = page.document.querySelector<StoryControl>(STORY.draft)!;
    draft.value = "Ask the ferryman about the lantern.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    characters.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    button("Iven Ash")!.click();
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    [...dialog()!.querySelectorAll<HTMLElement>('[data-section="Identity"] wa-button')].find(item => item.textContent === "Edit")!.click();
    const name = dialog()!.querySelector<StoryControl>('[data-path="name"] wa-input')!;
    name.value = "Iven Vale";
    name.dispatchEvent(new page.window.Event("input"));
    button("Save")!.click();
    await vi.waitFor(() => expect(cast.editStartingProfile).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(button("Save")).toBeUndefined());
    button("Close")!.click();
    expect(dialog()?.hasAttribute("open")).toBe(false);

    expect(page.document.querySelector<StoryControl>(STORY.draft)!.value).toBe("Ask the ferryman about the lantern.");
    mounted.dispose();
  });

  it("disposing the story page removes the Characters dialog", async () => {
    const { page, story, cast, dialog } = charactersFixture();
    // Linkedom's window is a proxy that vi.spyOn cannot patch, so the listener methods are wrapped by hand.
    let added: unknown;
    const removed = vi.fn();
    const target = page.window as unknown as EventTarget;
    const add = target.addEventListener.bind(target), remove = target.removeEventListener.bind(target);
    target.addEventListener = ((name: string, listener: never, ...rest: []) => { if (name === "beforeunload") added = listener; return add(name, listener, ...rest); }) as typeof target.addEventListener;
    target.removeEventListener = ((name: string, listener: never, ...rest: []) => { removed(name, listener); return remove(name, listener, ...rest); }) as typeof target.removeEventListener;
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await vi.waitFor(() => expect(page.root.querySelector<StoryControl>(STORY.characters)?.disabled).toBe(false));
    const characters = storyControl(page.root, "characters");
    characters.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));

    mounted.dispose();
    expect(dialog()).toBeNull();
    expect(page.document.querySelector("dialog[open]")).toBeNull();
    expect(added).toBeTypeOf("function");
    expect(removed).toHaveBeenCalledWith("beforeunload", added);
  });

  it("no \"main character\" text and no Edit Character Profile control anywhere in the story page", async () => {
    const { page, story, cast } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { cast: cast as never });
    await settle();
    await settle();
    const html = page.document.body.innerHTML;
    expect(page.document.body.textContent).not.toMatch(/main character/iu);
    expect(html).not.toMatch(/main character/iu);
    expect(html).not.toContain("Edit Character Profile");
    expect(html).not.toContain("edit-character-profile");
    mounted.dispose();
  });
});
