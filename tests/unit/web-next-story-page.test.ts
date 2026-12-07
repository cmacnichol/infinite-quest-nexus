import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";
import { createCampaignStore, NexusApiError, type CampaignStoreController } from "../../packages/client-core/src/index.js";
import { characterProfileSchema, type CampaignRuntimeStateResponse, type CampaignSyncStatus } from "../../packages/contracts/src/index.js";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import type { StoryPlayerComposition } from "../../apps/web-next/src/story-player-composition.js";
import { mountStoryPlayerPage, prepareTurnSubmission } from "../../apps/web-next/src/story-player-page.js";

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

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function fixture() {
  const { document, window } = parseHTML("<body><div id=app></div></body>");
  const root = document.querySelector<HTMLElement>("#app");
  if (!root) throw new Error("Story fixture root is missing.");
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
    idFactory: {},
    clock: {},
    delay: {}
  } as unknown as StoryPlayerComposition;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Story Player page shell", () => {
  it.each(["native", "web-awesome"] as const)("edits current state from a historical reader in %s without enabling story submission", async (uiImplementation) => {
    const page = fixture();
    const base = historicalState(7, "The observatory waits.");
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([6, 7]) });
    const state = vi.fn().mockResolvedValue(base);
    const updateState = vi.fn().mockResolvedValue({ ...base, revision: 5, scratchpad: "Current correction from an older view." });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded), state, updateState
    }), { uiImplementation });
    await settle();

    if (uiImplementation === "web-awesome") {
      const command = page.root.querySelector<HTMLElement>("wa-dropdown-item[value='edit-campaign-state']");
      expect(command).not.toBeNull();
      expect(command?.hasAttribute("disabled")).toBe(false);
      expect(page.root.querySelector("[data-continue-story]")?.hasAttribute("disabled")).toBe(true);
      command?.closest("wa-dropdown")?.dispatchEvent(new page.window.CustomEvent("wa-select", {
        detail: { item: { value: "edit-campaign-state" } }
      }));
    } else {
      const command = page.root.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']");
      expect(command).not.toBeNull();
      expect(command?.disabled).toBe(false);
      command?.click();
    }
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
    const confirm = vi.fn(() => false);
    Object.defineProperty(page.window, "confirm", { configurable: true, value: confirm });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      syncStatus: vi.fn().mockResolvedValueOnce(loaded).mockResolvedValue({ ...loaded,
        campaign: { ...loaded.campaign, activeTurnNumber: 8 }, activeTurnNumber: 8, turns: turnWindow([7, 8]) }), state, updateState
    }));
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")!.click();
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
    expect(confirm).toHaveBeenCalledOnce();
    expect(state).toHaveBeenCalledTimes(1);
    expect(draft.value).toBe("Keep this unsaved correction.");
    confirm.mockReturnValue(true);
    reload().click();
    await vi.waitFor(() => expect(state).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(reload().disabled).toBe(false));
    expect(page.document.querySelector("[data-scratchpad]")).toBe(draft);
    expect(draft.value).toBe("Keep this unsaved correction.");
    expect(save().disabled).toBe(true);
    reload().click();
    await vi.waitFor(() => expect(save().disabled).toBe(false));
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!.value).toBe(refreshed.scratchpad);
    save().click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(2));
    expect(updateState.mock.calls[1]?.[1]).toMatchObject({ expectedRevision: 5, expectedTurnNumber: 8, effectiveTurnNumber: 8 });
    mounted.dispose();
  });

  it("keeps the native composer node and pending input across same-turn background refreshes", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({ campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7, turns: turnWindow([7]) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      campaignStore, syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();
    const draft = page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!;
    // Native input may change before its input event is delivered. A background
    // projection must not detach that input target or reset its pending value.
    draft.value = "The harbor draft is still being typed.";
    campaignStore.load({ ...loaded, syncToken: "background-refresh" });
    expect(page.document.querySelector("[data-story-draft]")).toBe(draft);
    expect(draft.value).toBe("The harbor draft is still being typed.");
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    campaignStore.load({ ...loaded, syncToken: "another-refresh" });
    expect(page.document.querySelector("[data-story-draft]")).toBe(draft);
    expect(draft.value).toBe("The harbor draft is still being typed.");
    page.document.querySelector<HTMLButtonElement>("[data-action='clear-story-draft']")!.click();
    expect(draft.value).toBe("");
    draft.value = "A new draft on the old turn.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    campaignStore.load({ ...loaded, campaign: { ...loaded.campaign, activeTurnNumber: 8 }, activeTurnNumber: 8, turns: turnWindow([8]) });
    expect(page.document.querySelector("[data-story-draft]")).not.toBe(draft);
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!.value).toBe("");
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
      const draft = page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!;
      draft.value = value;
      draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    };
    typeDraft("Keep my original direction.");
    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")!.click();
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));
    if (newerEdit) typeDraft("Keep my newer direction.");
    pendingSave.resolve({ ...base, revision: 5 });
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-tool-dialog]")).toBeNull());
    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!.value)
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

    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")?.click();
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
    Object.defineProperty(page.window, "confirm", { configurable: true, value: vi.fn(() => true) });
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")!.click();
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const firstDraft = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    firstDraft.value = "The first session's correction.";
    firstDraft.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    page.document.querySelector<HTMLButtonElement>("[data-action='save-current-state']")!.click();
    await vi.waitFor(() => expect(updateState).toHaveBeenCalledTimes(1));
    page.document.querySelector<HTMLButtonElement>("[data-action='close-story-tool-dialog']")!.click();
    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")!.click();
    await vi.waitFor(() => expect(page.document.querySelector("[data-scratchpad]")).toBeTruthy());
    const reopenedDraft = page.document.querySelector<HTMLTextAreaElement>("[data-scratchpad]")!;
    expect(reopenedDraft).not.toBe(firstDraft);
    expect(reopenedDraft.disabled).toBe(true);

    pendingSave.resolve({ ...base, revision: 5, scratchpad: firstDraft.value });
    await vi.waitFor(() => expect(reopenedDraft.disabled).toBe(false));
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

    page.document.querySelector<HTMLButtonElement>("[data-tool-action='edit-campaign-state']")?.click();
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

    const about = page.document.querySelector<HTMLButtonElement>("[data-tool-action='open-about']");
    expect(about?.disabled).toBe(false);
    about?.click();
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

    page.document.querySelector<HTMLButtonElement>("[data-tool-action='export-markdown']")?.click();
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
    const summary = page.document.querySelector<HTMLElement>("[data-campaign-tools] summary");
    if (!summary) throw new Error("Campaign Tools summary is missing.");
    const focus = vi.spyOn(summary, "focus");

    for (const action of ["export-markdown", "export-html", "export-pdf"] as const) {
      const button = page.document.querySelector<HTMLButtonElement>(`[data-tool-action='${action}']`);
      if (!button) throw new Error(`Missing ${action} control.`);
      button.focus();
      button.click();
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

    page.document.querySelector<HTMLButtonElement>("[data-tool-action='export-pdf']")?.click();
    await vi.waitFor(() => expect(printWindow.print).toHaveBeenCalledTimes(1));

    expect(segments).toHaveBeenCalledWith(campaignId, expect.any(AbortSignal));
    const markup = String(printDocument.write.mock.calls[0]?.[0]);
    expect(markup).toContain("/assets/one-first.png");
    expect(markup).not.toContain("/assets/one-second.png");
    expect(markup).toContain("/assets/two-first.png");
    expect(markup).toContain("/assets/three-first.png");
    mounted.dispose();
  });

  it("loads the chooser through the campaign API and keeps reader-first source order", async () => {
    const page = fixture();
    const list = vi.fn().mockResolvedValue({ campaigns: [campaignSummary()] });
    const mounted = mountStoryPlayerPage(page.root, { campaignId: null, turnNumber: null }, composition({ list }));
    await settle();

    expect(list).toHaveBeenCalledTimes(1);
    const main = page.document.querySelector<HTMLElement>('main[data-page="story-player"]');
    expect(main?.getAttribute("aria-busy")).toBe("false");
    expect([...main?.querySelectorAll(":scope > *") ?? []].map((element) => element.className)).toEqual([
      "story-command-row",
      "story-foldout"
    ]);
    expect([...main?.querySelectorAll(":scope > .story-foldout > *") ?? []].map((element) => element.className)).toEqual([
      "story-reader",
      "story-campaign-spine",
      "story-illustration-wing"
    ]);
    expect(main?.querySelector("aside.story-campaign-spine")?.getAttribute("aria-label")).toBe("Campaign spine");
    expect(main?.querySelector("aside.story-illustration-wing")?.getAttribute("aria-label")).toBe("Current turn illustration");
    const styles = readFileSync(new URL("../../apps/web-next/src/story-player.css", import.meta.url), "utf8");
    expect(styles).toMatch(/\.story-foldout\s*\{[\s\S]*grid-template-areas: "spine reader illustration";/u);
    expect(styles).toMatch(/:focus-visible/u);
    expect(styles).toMatch(/var\(--accent\)/u);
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

  it("enforces the Fold-out responsive design contract without horizontal overflow", () => {
    const styles = readFileSync(new URL("../../apps/web-next/src/story-player.css", import.meta.url), "utf8");

    expect(styles).toMatch(/grid-template-areas:\s*"spine reader illustration";/u);
    expect(styles).toMatch(/grid-template-columns:\s*clamp\(172px, 13vw, 220px\) minmax\(0, 1fr\) clamp\(196px, 15\.5vw, 280px\);/u);
    expect(styles).toMatch(/\.story-reader-column,?\s*\.story-reader\s*\{[\s\S]*?grid-area:\s*reader;[\s\S]*?min-width:\s*0;/u);
    expect(styles).toMatch(/\.story-campaign-spine\s*\{[\s\S]*?grid-area:\s*spine;[\s\S]*?position:\s*sticky;/u);
    expect(styles).toMatch(/\.story-illustration-wing\s*\{[\s\S]*?grid-area:\s*illustration;[\s\S]*?position:\s*sticky;/u);
    expect(styles).toMatch(/\[data-reading-width="narrow"\]\s*\{\s*--story-reader-max:\s*680px;/u);
    expect(styles).toMatch(/\[data-reading-width="standard"\]\s*\{\s*--story-reader-max:\s*1120px;/u);
    expect(styles).toMatch(/\[data-reading-width="wide"\]\s*\{\s*--story-reader-max:\s*none;/u);
    expect(styles).toMatch(/--story-reader-gutter:\s*32px;/u);
    expect(styles).toMatch(/@media \(max-width: 1180px\)[\s\S]*?--story-reader-gutter:\s*24px;/u);
    expect(styles).toMatch(/@media \(max-width: 1040px\)[\s\S]*?grid-template-areas:\s*"reader"\s*"spine"\s*"illustration";/u);
    expect(styles).toMatch(/@media \(max-width: 820px\)[\s\S]*?--story-reader-gutter:\s*18px;/u);
    expect(styles).toMatch(/@media \(max-width: 540px\)[\s\S]*?\.story-continue\s*\{\s*width:\s*100%;/u);
    expect(styles).toMatch(/@media \(min-width: 320px\)/u);
    expect(styles).toMatch(/@media \(prefers-reduced-motion:\s*reduce\)/u);
    expect(styles).toMatch(/overflow-x:\s*clip;/u);
    expect(styles).not.toMatch(/border-radius\s*:(?!\s*0(?:px)?\s*;)/u);
    expect(styles).toMatch(/\.story-foldout\s*\{[\s\S]*?column-gap:\s*0;/u);
    expect(styles).not.toMatch(/\.story-foldout\s*\{[\s\S]*?gap:\s*var\(--story-reader-gutter\);/u);
    expect(styles).toMatch(/\.story-leaf,[\s\S]*?\.story-composer\s*\{[\s\S]*?calc\(100% - \(2 \* var\(--story-reader-gutter\)\)\)/u);
  });

  it("scopes square responsive dialogs and 44px targets to the replacement Story page", () => {
    const styles = readFileSync(new URL("../../apps/web-next/src/story-player.css", import.meta.url), "utf8");

    expect(styles).toMatch(/\.story-history-dialog,\s*\.story-tool-dialog\s*\{[\s\S]*?width:\s*min\(860px, calc\(100vw - 32px\)\);[\s\S]*?max-height:\s*calc\(100dvh - 32px\);[\s\S]*?border-radius:\s*0;/u);
    expect(styles).toMatch(/\.story-history-dialog::backdrop,\s*\.story-tool-dialog::backdrop\s*\{[\s\S]*?background:\s*var\(--artwork-overlay\);/u);
    expect(styles).toMatch(/main\[data-page="story-player"\]\s*:is\(button, a, input, select, textarea, summary\)\s*\{[\s\S]*?min-inline-size:\s*44px;[\s\S]*?min-block-size:\s*44px;/u);
    expect(styles).toMatch(/\.story-clear-draft\s*\{[\s\S]*?width:\s*44px;[\s\S]*?height:\s*44px;/u);
  });

  it("restores Story navigation and keeps the compact Campaign Tools disclosure viewport-safe", () => {
    const styles = readFileSync(new URL("../../apps/web-next/src/story-player.css", import.meta.url), "utf8");

    expect(styles).toMatch(/@media \(max-width: 1300px\)[\s\S]*?\.site-nav\s*\{\s*grid-area:\s*nav;\s*display:\s*flex;\s*min-width:\s*0;\s*overflow-x:\s*auto;/u);
    expect(styles).toMatch(/@media \(max-width: 540px\)[\s\S]*?\.story-campaign-tools-menu\s*\{\s*position:\s*fixed;[\s\S]*?inset-inline:\s*var\(--edge\);[\s\S]*?width:\s*auto;/u);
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

  it("uses zero-turn world data, blocks Begin Story while active, and bounds setup recovery", async () => {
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
    expect(page.document.querySelector<HTMLButtonElement>('[data-action="begin-story"]')?.disabled).toBe(true);
    expect(page.document.querySelector<HTMLAnchorElement>('[data-story-setup]')?.getAttribute("href")).toBe("/app/settings?section=providers");
    mounted.dispose();
  });

  it.each(["native", "web-awesome"] as const)("allows %s Begin Story through an enabled default text provider and keeps Story Direction opening mode", async (uiImplementation) => {
    const page = fixture();
    const submit = vi.fn().mockResolvedValue({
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
    } as StoryPlayerComposition, { uiImplementation });
    await settle();

    const begin = page.document.querySelector<HTMLButtonElement>("[data-action='begin-story']");
    expect(begin?.disabled).toBe(false);
    expect(page.document.querySelector("[data-story-setup]")).toBeNull();
    begin?.click();
    await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
    expect(submit).toHaveBeenCalledWith(campaignId, expect.objectContaining({ request: expect.objectContaining({ requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "opening_action" }) }));
    mounted.dispose();
  });

  it.each([
    ["native", "missing", []],
    ["web-awesome", "missing", []],
    ["native", "disabled", [{ id: "44444444-4444-4444-8444-444444444444", name: "Disabled default", providerType: "openai_compatible", providerRole: "text", enabled: false, isDefault: true }]],
    ["web-awesome", "disabled", [{ id: "44444444-4444-4444-8444-444444444444", name: "Disabled default", providerType: "openai_compatible", providerRole: "text", enabled: false, isDefault: true }]]
  ] as const)("keeps %s Begin Story unavailable when the default text provider is %s", async (uiImplementation, _reason, providers) => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: null })] }),
      providers: vi.fn().mockResolvedValue({ providers })
    }), { uiImplementation });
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

  it.each(["native", "web-awesome"] as const)("allows an enabled explicit text-provider override without a default in %s", async (uiImplementation) => {
    const page = fixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ textProviderProfileId: "55555555-5555-4555-8555-555555555555" })] }),
      providers: vi.fn().mockResolvedValue({ providers: [{ id: "55555555-5555-4555-8555-555555555555", name: "Explicit text", providerType: "openai_compatible", providerRole: "text", enabled: true, isDefault: false }] })
    }), { uiImplementation });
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
    ["native", "flexible_scene", "scene"],
    ["web-awesome", "flexible_scene", "scene"],
    ["native", "flexible_action", "action"],
    ["web-awesome", "flexible_action", "action"],
    ["native", "action_only", "action"],
    ["web-awesome", "action_only", "action"]
  ] as const)("submits the %s %s opening with the campaign's %s mode", async (uiImplementation, turnControlStyle, expectedMode) => {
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
    } as StoryPlayerComposition, { uiImplementation });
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

    page.document.querySelector<HTMLButtonElement>("[data-input-mode='scene']")?.click();
    expect(page.document.querySelector("[data-input-mode='scene']")?.getAttribute("aria-checked")).toBe("true");

    campaignStore.prependOlderTurns(turnWindow([0]));
    campaignStore.loadRuntimeState({ ...historicalState(1, "The observatory waits."), activeTurnNumber: 1, viewedTurnNumber: 1 });
    await settle();

    expect(page.document.querySelector("[data-input-mode='scene']")?.getAttribute("aria-checked")).toBe("true");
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
    expect(page.document.querySelector('[data-story-recovery]')?.textContent).toContain("Try again");
    expect(page.document.querySelector('[data-story-recovery]')?.textContent).toContain("Review the campaign context settings");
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

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")?.value)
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
    expect(recovery.textContent!.indexOf(message)).toBeLessThan(recovery.textContent!.indexOf("Some optional story evidence"));
    if (retryAt) expect(recovery.textContent).toContain(Date.parse(retryAt) > now
      ? `Provider suggested retry time: ${new Date(retryAt).toLocaleString()}.`
      : "The suggested wait has elapsed; you can retry.");
    else expect(recovery.textContent).not.toContain("Provider suggested retry time:");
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
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("The provider rate limit was reached. Wait before retrying.");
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
    expect(page.document.querySelector("[data-story-recovery]")?.textContent).toContain("The provider rate limit was reached. Wait before retrying.");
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

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")?.value).toBe("Return the lantern to its keeper.");
    expect(page.document.querySelector("[data-input-mode='action']")?.getAttribute("aria-checked")).toBe("true");
    expect(page.document.querySelector("[data-input-mode='scene']")).toBeNull();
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
    const textarea = page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]");
    if (!textarea) throw new Error("Story composer is missing.");
    textarea.value = "Newer unsaved draft.";
    textarea.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    campaignStore.load(sync({ campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, generationRecovery: { ...recovery, status: "failed", attempts: 2 }, turns: turnWindow([1]) }));
    await settle();

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")?.value).toBe("Newer unsaved draft.");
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

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")?.value).toBe("");
    mounted.dispose();
  });

  it("pauses streamed-preview following after manual scroll and resumes it explicitly", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 },
      activeTurnNumber: 1,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555", status: "generating", action: "Continue",
        expectedTurnNumber: 2, createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append", replacementTurnId: null
      },
      turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await settle();

    page.window.dispatchEvent(new page.window.Event("scroll"));
    await settle();
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='resume-generation-following']")).toBeTruthy();

    page.document.querySelector<HTMLButtonElement>("[data-action='resume-generation-following']")?.click();
    await settle();
    expect(page.document.querySelector("[data-action='resume-generation-following']")).toBeNull();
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

    page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']")?.click();
    await settle();
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='restart-from-turn']")?.disabled).toBe(true);
    mounted.dispose();
  });

  it("disables Branch and Rewind if generation starts while their dialog is open", async () => {
    const page = fixture();
    const campaignStore = createCampaignStore();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    Object.defineProperty(page.window, "confirm", { configurable: true, value: vi.fn(() => true) });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({
      campaignStore, syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']")?.click();
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-action='restart-from-turn']")?.click();
    await settle();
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

  it("keeps following when an auto-scroll delivers its viewport scroll after microtasks", async () => {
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
    const originalScrollIntoView = page.window.HTMLElement.prototype.scrollIntoView;
    const autoScroll = vi.fn(() => setTimeout(() => page.window.dispatchEvent(new page.window.Event("scroll")), 0));
    Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: autoScroll
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
    await vi.waitFor(() => expect(autoScroll).toHaveBeenCalled());
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    await settle();

    expect(page.document.querySelector("[data-action='resume-generation-following']")).toBeNull();
    Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
    mounted.dispose();
  });

  it("keeps following when auto-scroll arrives after a zero-delay task", async () => {
    vi.useFakeTimers();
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
    const originalScrollIntoView = page.window.HTMLElement.prototype.scrollIntoView;
    const originalScrollY = Object.getOwnPropertyDescriptor(page.window, "scrollY");
    Object.defineProperty(page.window, "scrollY", { configurable: true, value: 0 });
    const autoScroll = vi.fn(() => {
      Object.defineProperty(page.window, "scrollY", { configurable: true, value: 240 });
      setTimeout(() => page.window.dispatchEvent(new page.window.Event("scroll")), 1);
    });
    Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: autoScroll
    });

    let mounted: ReturnType<typeof mountStoryPlayerPage> | null = null;
    try {
      mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
      await settle();
      expect(autoScroll).toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await settle();

      expect(page.document.querySelector("[data-action='resume-generation-following']")).toBeNull();
    } finally {
      mounted?.dispose();
      Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
      if (originalScrollY) Object.defineProperty(page.window, "scrollY", originalScrollY);
      else delete (page.window as { scrollY?: number }).scrollY;
      vi.useRealTimers();
    }
  });

  it("pauses following when a manual scroll arrives while auto-follow is armed", async () => {
    vi.useFakeTimers();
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
    const originalScrollIntoView = page.window.HTMLElement.prototype.scrollIntoView;
    const originalScrollY = Object.getOwnPropertyDescriptor(page.window, "scrollY");
    const autoFollow = vi.fn();
    Object.defineProperty(page.window, "scrollY", { configurable: true, value: 0 });
    Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: autoFollow
    });

    let mounted: ReturnType<typeof mountStoryPlayerPage> | null = null;
    try {
      mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({ syncStatus: vi.fn().mockResolvedValue(loaded) }));
      await settle();
      expect(autoFollow).toHaveBeenCalled();

      Object.defineProperty(page.window, "scrollY", { configurable: true, value: 240 });
      page.window.dispatchEvent(new page.window.Event("scroll"));
      await settle();

      expect(page.document.querySelector<HTMLButtonElement>("[data-action='resume-generation-following']")).toBeTruthy();
    } finally {
      mounted?.dispose();
      Object.defineProperty(page.window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: originalScrollIntoView });
      if (originalScrollY) Object.defineProperty(page.window, "scrollY", originalScrollY);
      else delete (page.window as { scrollY?: number }).scrollY;
      vi.useRealTimers();
    }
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

  it("refreshes runtime state and illustration data independently after durable completion", async () => {
    const page = fixture();
    const completed = {
      id: "55555555-5555-4555-8555-555555555555", campaignId, expectedTurnNumber: 2, turnNumber: 2,
      resultTurnId: "66666666-6666-4666-8666-666666666666", action: "Continue.", inputMode: "action", inputModeSource: "explicit",
      narration: "The observatory opens.", choices: [], customActionSuggestion: "", imagePrompt: "", acceptedAt: "2026-08-18T00:01:00.000Z",
      stateSnapshot: {}, chronicleRetrieval: null, reportedCost: null
    };
    const genericRuntime = { ...historicalState(2, "The observatory is open."), recordedResolution: null };
    const runtime = vi.fn().mockResolvedValue(genericRuntime);
    const segments = vi.fn().mockResolvedValue({ campaignId, segments: [] });
    const campaignStore = createCampaignStore();
    const loadRuntimeState = vi.spyOn(campaignStore, "loadRuntimeState");
    const base = composition({
      campaignStore,
      syncStatus: vi.fn().mockResolvedValue(sync({
        campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
      }))
    });
    const prepared = {
      ...base,
      api: { ...base.api, campaigns: { ...base.api.campaigns, state: runtime } },
      workflow: {
        submit: vi.fn(),
        resume: vi.fn(async () => ({
          campaignId, jobId: completed.id, operationKind: "append", replacementTurnId: null,
          async *watch() { yield { type: "settled" as const, outcome: "completed" as const, result: completed }; },
          async *retryGeneration() {}, cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn()
        }))
      },
      illustrations: {
        ...base.illustrations,
        config: vi.fn().mockResolvedValue({ enabled: true, sourcePolicy: "library_then_generate" }),
        segments
      }
    } as StoryPlayerComposition;
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, prepared);

    await vi.waitFor(() => expect(runtime).toHaveBeenCalledWith(campaignId, 2));
    await vi.waitFor(() => expect(loadRuntimeState).toHaveBeenCalledWith(genericRuntime));
    await vi.waitFor(() => expect(segments).toHaveBeenCalledWith(campaignId, expect.any(AbortSignal)));
    mounted.dispose();
  });

  it("returns focus to Campaign Tools after cancel and Close dismiss a tool dialog", async () => {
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

    const summary = page.document.querySelector<HTMLElement>("[data-campaign-tools] summary");
    if (!summary) throw new Error("Campaign Tools summary is missing.");
    const focus = vi.spyOn(summary, "focus");
    page.document.querySelector<HTMLButtonElement>("[data-action='edit-response']")?.click();
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-tool-dialog]")).toBeTruthy());
    page.document.querySelector<HTMLDialogElement>("[data-story-tool-dialog]")?.dispatchEvent(new page.window.Event("cancel", { cancelable: true }));
    expect(focus).toHaveBeenCalledTimes(1);

    page.document.querySelector<HTMLButtonElement>("[data-action='edit-response']")?.click();
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-tool-dialog]")).toBeTruthy());
    page.document.querySelector<HTMLButtonElement>("[data-action='close-story-tool-dialog']")?.click();
    expect(focus).toHaveBeenCalledTimes(2);
    mounted.dispose();
  });

  it("restores the visible accepted action before Retry Latest focuses the composer", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 1 }, activeTurnNumber: 1, turns: turnWindow([1])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 1 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();
    const textarea = page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]");
    if (!textarea) throw new Error("Story composer is missing.");
    textarea.value = "Unsaved stale text.";
    textarea.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    page.document.querySelector<HTMLButtonElement>("[data-action='retry-latest-generation']")?.click();

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")?.value).toBe("Action 1");
    mounted.dispose();
  });

  it("prepares an explicit composer submission with its selected turn length", async () => {
    await expect(prepareTurnSubmission("Try another path.", "action", "brief")).resolves.toEqual({
      kind: "ready",
      submission: {
        action: "Try another path.",
        requestedInputMode: "action",
        resolvedInputMode: "action",
        inputModeSource: "explicit",
        storyLengthProfileOverride: "brief"
      }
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
    expect(page.document.querySelector("[data-story-illustration-status]")?.textContent).toContain("unavailable");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).toContain("Narration 1.");
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='continue-story']")).toBeTruthy();
    mounted.dispose();
  });

  it("renders a text-safe foldout reader from the campaign projection without normal-leaf mechanics", async () => {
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

    const commandRow = page.document.querySelector(".story-command-row");
    expect(commandRow?.textContent).toContain("Campaign under test");
    expect(commandRow?.textContent).toContain("World under test · Version 1");
    expect(commandRow?.textContent).toContain("Active turn 5");
    expect(commandRow?.textContent).toContain("Viewing latest turn");
    expect(commandRow?.textContent).toContain("Story Engine ready");

    const leaf = page.document.querySelector("[data-story-leaf]");
    expect(leaf?.querySelector("h1")?.textContent).toBe("Turn 5");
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

  it("pages the bounded persisted history before rendering an older deep-linked turn", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 9 },
      activeTurnNumber: 9,
      turns: {
        campaignId,
        nextCursor: "older-turns-available",
        turns: [{
          id: "88888888-8888-4888-8888-888888888888",
          turnNumber: 9,
          action: "Resume the latest scene.",
          inputMode: "action",
          inputModeSource: "explicit",
          narration: "The loaded latest turn remains readable.",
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
    const turns = vi.fn().mockResolvedValue({ campaignId, turns: turnWindow([1, 2]).turns, nextCursor: null });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 2 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 9 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded),
      turns
    }));
    await vi.waitFor(() => expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 2"));

    expect(turns).toHaveBeenCalledWith(campaignId, { before: "older-turns-available", limit: 200 }, undefined);
    expect(page.document.querySelector(".story-command-row")?.textContent).toContain("Viewing turn 2 of 9");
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

  it("renders labelled local width controls and persisted-number reader navigation", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 9 },
      activeTurnNumber: 9,
      pendingGeneration: {
        id: "55555555-5555-4555-8555-555555555555",
        status: "generating",
        action: "Continue",
        expectedTurnNumber: 10,
        createdAt: "2026-08-18T00:00:00.000Z",
        updatedAt: "2026-08-18T00:00:00.000Z",
        operationKind: "append",
        replacementTurnId: null
      },
      turns: {
        campaignId,
        nextCursor: null,
        turns: [2, 4, 9].map((turnNumber) => ({
          id: turnNumber === 2
            ? "66666666-6666-4666-8666-666666666666"
            : turnNumber === 4 ? "77777777-7777-4777-8777-777777777777" : "88888888-8888-4888-8888-888888888888",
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
      }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 4 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 9 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    const controls = page.document.querySelector("[aria-label=\"Reading width\"]");
    expect(controls?.getAttribute("role")).toBe("group");
    expect([...controls?.querySelectorAll<HTMLButtonElement>("button") ?? []].map((button) => [button.textContent, button.getAttribute("aria-pressed")]))
      .toEqual([["Narrow", "false"], ["Standard", "true"], ["Wide", "false"]]);
    expect(page.document.querySelector<HTMLElement>(".story-foldout")?.dataset.readingWidth).toBe("standard");

    const previous = page.document.querySelector<HTMLButtonElement>('[data-action="previous-turn"]');
    const next = page.document.querySelector<HTMLButtonElement>('[data-action="next-turn"]');
    expect(previous).toBeNull();
    expect(next).toBeNull();

    const focus = vi.spyOn(page.window.HTMLElement.prototype, "focus");
    page.document.querySelector<HTMLButtonElement>('[data-reading-width="wide"]')?.click();
    expect(page.document.querySelector<HTMLElement>(".story-foldout")?.dataset.readingWidth).toBe("wide");
    expect(page.document.querySelector<HTMLButtonElement>('[data-reading-width="wide"]')?.getAttribute("aria-pressed")).toBe("true");
    expect(page.document.querySelector("[data-reading-width-status]")?.textContent).toBe("Reading width set to Wide.");
    expect(focus).toHaveBeenCalledTimes(1);
    mounted.dispose();
  });

  it("renders the latest five persisted spine turns without falsely marking an older view current", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 9 },
      activeTurnNumber: 9,
      turns: {
        campaignId,
        nextCursor: null,
        turns: Array.from({ length: 9 }, (_, index) => ({
          id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          turnNumber: index + 1,
          action: `Action ${index + 1}`,
          inputMode: "action" as const,
          inputModeSource: "explicit" as const,
          narration: `Narration ${index + 1}.`,
          choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
          acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
        }))
      }
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 2 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 9 })] }),
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    const spine = page.document.querySelector(".story-campaign-spine");
    expect([...spine?.querySelectorAll<HTMLButtonElement>("[data-turn-number]") ?? []].map((button) => button.dataset.turnNumber))
      .toEqual(["5", "6", "7", "8", "9"]);
    expect(spine?.querySelector("[aria-current='step']")).toBeNull();
    page.document.querySelector<HTMLButtonElement>("[data-turn-number='5']")?.click();
    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 5");
    expect(spine?.querySelector("[aria-current='step']")?.getAttribute("data-turn-number")).toBe("5");
    mounted.dispose();
  });

  it("aligns the compact Campaign Spine by scrolling its actual overflow rail", async () => {
    const page = fixture();
    const scrollTo = vi.fn();
    page.window.HTMLElement.prototype.scrollTo = scrollTo;
    Object.defineProperty(page.window.HTMLElement.prototype, "scrollWidth", { configurable: true, get: () => 420 });
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 5 }, activeTurnNumber: 5, turns: turnWindow([1, 2, 3, 4, 5])
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 5 }, composition({
      syncStatus: vi.fn().mockResolvedValue(loaded)
    }));
    await settle();

    expect(scrollTo).toHaveBeenCalledWith({ left: expect.any(Number) });
    expect((scrollTo.mock.instances[0] as HTMLElement).classList.contains("story-campaign-spine-content")).toBe(true);
    mounted.dispose();
  });

  it("loads a cursor page before reader Previous crosses the bounded window", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7,
      turns: {
        campaignId, nextCursor: "before-6",
        turns: [6, 7].map((turnNumber) => ({
          id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
          turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
          narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
          acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
        }))
      }
    });
    const turns = vi.fn().mockResolvedValue({
      campaignId, nextCursor: null,
      turns: [4, 5].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      }))
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 6 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), turns
    }));
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-action='previous-turn']")?.click();
    await settle();

    expect(turns).toHaveBeenCalledWith(campaignId, { before: "before-6", limit: 200 }, undefined);
    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 5");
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

    page.document.querySelector<HTMLButtonElement>("[data-story-reader] [data-action='previous-turn']")?.click();
    await settle();

    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 7");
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

    page.document.querySelector<HTMLButtonElement>("[data-story-reader] [data-action='next-turn']")?.click();
    await settle();

    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 7");
    mounted.dispose();
  });

  it("opens complete history as a retryable dialog without discarding the bounded reader on failure", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7,
      turns: { campaignId, nextCursor: "before-6", turns: [6, 7].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      })) }
    });
    const turns = vi.fn().mockRejectedValue(new Error("history unavailable"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), turns
    }));
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']")?.click();
    await settle();

    const dialog = page.document.querySelector<HTMLElement>("[data-story-history]");
    expect(dialog?.hasAttribute("open")).toBe(true);
    expect(dialog?.textContent).toContain("History unavailable");
    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 7");
    expect(page.document.querySelector<HTMLButtonElement>("[data-action='retry-complete-history']")).toBeTruthy();
    mounted.dispose();
  });

  it("runs selected History actions, isolates inspected state, and restores focus to the live opener", async () => {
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
    const inspectedState = historicalState(6, "Archived continuity for turn six.");
    const state = vi.fn().mockResolvedValue(inspectedState);
    const confirm = vi.fn().mockReturnValue(false);
    Object.defineProperty(page.window, "confirm", { configurable: true, value: confirm });
    const focus = vi.spyOn(page.window.HTMLElement.prototype, "focus");
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), state
    }));
    await settle();
    const opener = page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']");
    opener?.click();
    await settle();

    let dialog = page.document.querySelector<HTMLDialogElement>("[data-story-history]");
    expect(dialog?.querySelector("[data-action='jump-to-scene']")?.textContent).toContain("Jump to Scene");
    expect(dialog?.querySelector("[data-action='restart-from-turn']")?.textContent).toContain("Restart / Branch from Here");
    const jump = dialog?.querySelector<HTMLButtonElement>("[data-action='jump-to-scene']");
    if (jump) jump.dataset.turnNumber = "6";
    jump?.click();
    await settle();
    expect(page.document.querySelector("[data-story-leaf] h1")?.textContent).toBe("Turn 6");
    expect(page.document.querySelector("[data-story-history]")).toBeNull();
    const liveOpener = page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']");
    expect(liveOpener).not.toBe(opener);
    expect(focus.mock.instances).toContain(liveOpener);

    liveOpener?.click();
    await settle();
    dialog = page.document.querySelector<HTMLDialogElement>("[data-story-history]");
    const historyTitle = dialog?.querySelector<HTMLHeadingElement>("h2");
    expect(historyTitle?.id).toBeTruthy();
    expect(dialog?.getAttribute("aria-labelledby")).toBe(historyTitle?.id);
    expect(focus.mock.instances).toContain(dialog?.querySelector("button"));
    dialog?.querySelector<HTMLButtonElement>("[data-action='inspect-state']")?.click();
    await settle();
    expect(state).toHaveBeenCalledWith(campaignId, 6, undefined);
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Archived continuity for turn six.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("The observatory lens is cracked.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Private campaign scratchpad.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Moon phase");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Midnight bell");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Bell echo");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Archived continuity for turn six.");
    expect(page.document.querySelector(".story-campaign-spine")?.textContent).not.toContain("Archived continuity for turn six.");

    dialog = page.document.querySelector<HTMLDialogElement>("[data-story-history]");
    dialog?.querySelector<HTMLButtonElement>("[data-action='restart-from-turn']")?.click();
    expect(confirm).toHaveBeenCalledWith("Restart or branch from persisted Turn 6?");

    const controls = [...dialog?.querySelectorAll<HTMLButtonElement>("button") ?? []];
    const firstControl = controls[0];
    const lastControl = controls.at(-1);
    const firstFocus = firstControl && vi.spyOn(firstControl, "focus");
    lastControl?.focus();
    firstFocus?.mockClear();
    const tab = new page.window.Event("keydown", { bubbles: true, cancelable: true });
    Object.defineProperty(tab, "key", { value: "Tab" });
    Object.defineProperty(tab, "shiftKey", { value: false });
    lastControl?.dispatchEvent(tab);
    expect(firstFocus).toHaveBeenCalled();

    dialog?.dispatchEvent(new page.window.Event("cancel", { cancelable: true }));
    expect(page.document.querySelector("[data-story-history]")).toBeNull();
    expect(focus.mock.instances).toContain(page.document.querySelector("[data-action='open-complete-history']"));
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

  it("opens the isolated History inspector from the normal reader without leaking mechanics into the leaf", async () => {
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
    expect(page.document.querySelector("[data-story-history]")).toBeTruthy();
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Reader inspection is dialog-only.");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Resolve Check");
    expect(page.document.querySelector("[data-story-state-inspector]")?.textContent).toContain("Courage: 9 / 12 (success)");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Reader inspection is dialog-only.");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Inspector-only mechanics.");
    expect(page.document.querySelector("[data-story-reader]")?.textContent).not.toContain("Resolve Check");
    expect(page.document.querySelector(".story-campaign-spine")?.textContent).not.toContain("Resolve Check");
    expect(page.document.querySelector(".story-campaign-spine")?.textContent).not.toContain("Inspector-only mechanics.");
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

    page.document.querySelector<HTMLButtonElement>("[data-action='open-complete-history']")?.click();
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-story-history] [data-action='inspect-state']")?.click();
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-story-history] [data-turn-number='7']")?.click();
    await settle();
    page.document.querySelector<HTMLButtonElement>("[data-story-history] [data-action='inspect-state']")?.click();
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

  it("waits for complete history before continuous reading renders every accepted turn", async () => {
    const page = fixture();
    const loaded = sync({
      campaign: { ...sync().campaign, activeTurnNumber: 7 }, activeTurnNumber: 7,
      turns: { campaignId, nextCursor: "before-6", turns: [6, 7].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      })) }
    });
    const turns = vi.fn().mockResolvedValue({
      campaignId, nextCursor: null, turns: [4, 5].map((turnNumber) => ({
        id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
        turnNumber, action: `Action ${turnNumber}`, inputMode: "action" as const, inputModeSource: "explicit" as const,
        narration: `Narration ${turnNumber}.`, choices: [], customActionSuggestion: "", imagePrompt: "", imageUrl: null,
        acceptedAt: "2026-08-18T00:00:00.000Z", chronicleRetrieval: null, reportedCost: null
      }))
    });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: 7 }, composition({
      list: vi.fn().mockResolvedValue({ campaigns: [campaignSummary({ activeTurnNumber: 7 })] }), syncStatus: vi.fn().mockResolvedValue(loaded), turns,
      session: vi.fn().mockResolvedValue({ user: { settings: { continuousReading: true } } })
    }));
    await settle();
    await settle();
    await settle();

    expect(turns).toHaveBeenCalledWith(campaignId, { before: "before-6", limit: 200 }, undefined);
    await vi.waitFor(() => expect(page.document.querySelectorAll("[data-story-leaf]")).toHaveLength(4));
    expect(page.document.querySelectorAll("[data-story-leaf] [data-action='inspect-state']")).toHaveLength(1);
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
      detail: vi.fn(async (_campaign: string, id: string) => ({ revision: 1, boundary: castBoundary, capabilities: { castEditing: true }, character: people.find(item => item.id === id)!, observations: [], overrides: [], identityEvents: [], unresolvedCandidateIds: [], autoMatches: [], editorDestination: null })),
      candidates: async () => ({ revision: 1, boundary: castBoundary, capabilities: { castEditing: true }, candidates: [], nextCursor: null }),
      discoveryStatus: async () => null,
      workspaceStatus: async () => { throw new Error("unavailable"); }
    };
  }

  /** The panel mounts its dialog on the global document, as the browser does. */
  function charactersFixture(options: { hash?: string; syncStatus?: ReturnType<typeof vi.fn> } = {}) {
    const page = fixture();
    vi.stubGlobal("document", page.document);
    vi.stubGlobal("window", page.window);
    vi.stubGlobal("HTMLElement", page.window.HTMLElement);
    // Linkedom has no modal dialog; the polyfill lives on a shared prototype, so it is restored after each test.
    const dialogPrototype = Object.getPrototypeOf(page.document.createElement("dialog")) as object;
    const saved = (["showModal", "close", "open"] as const).map(name => [name, Object.getOwnPropertyDescriptor(dialogPrototype, name)] as const);
    onTestFinished(() => {
      for (const [name, descriptor] of saved) {
        if (descriptor) Object.defineProperty(dialogPrototype, name, descriptor);
        else delete (dialogPrototype as Record<string, unknown>)[name];
      }
    });
    Object.defineProperty(dialogPrototype, "showModal", { configurable: true, writable: true, value: function (this: HTMLElement) { this.setAttribute("open", ""); } });
    Object.defineProperty(dialogPrototype, "close", { configurable: true, writable: true, value: function (this: HTMLElement) { this.removeAttribute("open"); } });
    Object.defineProperty(dialogPrototype, "open", { configurable: true,
      get(this: HTMLElement) { return this.hasAttribute("open"); },
      set(this: HTMLElement, value: boolean) { if (value) this.setAttribute("open", ""); else this.removeAttribute("open"); } });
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
    const story = composition({ syncStatus: options.syncStatus ?? vi.fn().mockResolvedValue(loaded) });
    let revision = 1;
    const profileView = () => ({ campaignId, name: "Iven Ash", profile: characterProfileSchema.parse({}), revision, characterId: null, storedProfile: null, inheritedFromSnapshot: false, legacyCharacterText: "", rpgStats: [], defaultTriggers: [] });
    const profiles = {
      getCharacterProfile: vi.fn(async () => profileView()),
      updateCharacterProfile: vi.fn(async (_campaign: string, update: { name: string; profile: unknown }) => { revision += 1; return { ...profileView(), name: update.name, profile: update.profile }; }),
      organizeCharacter: vi.fn()
    };
    Object.assign((story.api as unknown as { campaigns: object }).campaigns, profiles);
    const cast = castApi();
    const dialog = () => page.document.querySelector<HTMLDialogElement>("#campaignCastDialog");
    const pageTitle = () => dialog()?.querySelector(".character-page h1")?.textContent;
    const button = (text: string) => [...(dialog()?.querySelectorAll<HTMLButtonElement>("button") ?? [])].find(item => item.textContent === text);
    return { page, story, cast, profiles, loaded, dialog, pageTitle, button, replaceState };
  }

  it("the story header has a visible Characters button that opens the workspace", async () => {
    const { page, story, cast, dialog, button } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    const characters = page.root.querySelector<HTMLButtonElement>(".site-header [data-story-characters]");
    expect(characters?.textContent).toBe("Characters");
    expect(characters?.closest("[data-campaign-tools]")).toBeNull();
    expect(characters?.disabled).toBe(true);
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
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    await settle();
    expect(dialog()?.hasAttribute("open") ?? false).toBe(false);

    pending.resolve(loaded);
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    mounted.dispose();
  });

  it("#characters opens the workspace after the campaign loads", async () => {
    const { page, story, cast, dialog } = charactersFixture({ hash: "#characters" });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    mounted.dispose();
  });

  it("the #characters hash is consumed once the panel opens, so a reload does not reopen it", async () => {
    const pending = deferred<CampaignSyncStatus>();
    const syncStatus = vi.fn().mockReturnValueOnce(pending.promise).mockImplementation(async () => sync());
    const { page, story, cast, dialog, loaded, replaceState } = charactersFixture({ hash: "#characters", syncStatus });
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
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
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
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
    Object.defineProperty(page.window, "confirm", { configurable: true, value: () => true });
    const undoLatest = () => page.root.querySelector<HTMLButtonElement>("[data-action='undo-latest']")!.click();
    cast[read].mockRejectedValueOnce(new Error("offline"));
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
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
    Object.defineProperty(page.window, "confirm", { configurable: true, value: () => true });
    fail(view);
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    const idle = () => new Promise(resolve => setTimeout(resolve, 0));
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("offline"));
    await idle();
    expect(replaceState).not.toHaveBeenCalled();
    const list = vi.mocked(story.api.campaigns.list);
    return { ...view, idle, mounted,
      close() { button("Close")!.click(); expect(dialog()?.hasAttribute("open")).toBe(false); },
      openWithButton: () => page.root.querySelector<HTMLButtonElement>("[data-story-characters]")!.click(),
      async undoLatest() {
        const loads = list.mock.calls.length;
        page.root.querySelector<HTMLButtonElement>("[data-action='undo-latest']")!.click();
        await vi.waitFor(() => expect(list.mock.calls.length).toBe(loads + 1));
        await idle();
      } };
  }
  const offline = new Error("offline");

  it.each([
    ["#characters", "Retry loading", ({ cast }) => { cast.list.mockRejectedValueOnce(offline); }],
    ["#characters", "Characters", ({ cast }) => { cast.list.mockRejectedValueOnce(offline); }],
    // With Cast editing off, the Starting Character's page has its own Retry loading.
    ["#characters/starting", "Retry loading", ({ cast, profiles }) => {
      cast.list.mockResolvedValue({ revision: 1, boundary: castBoundary, capabilities: { castEditing: false }, characters: people, nextCursor: null });
      profiles.getCharacterProfile.mockRejectedValueOnce(offline);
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
    const link = await failedLink(hash, ({ cast, profiles }) => { cast.list.mockRejectedValue(offline); profiles.getCharacterProfile.mockRejectedValue(offline); });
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
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    await vi.waitFor(() => expect(cast.list).toHaveBeenCalled());
    mounted.dispose();
    pending.resolve(roster);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(dialog()).toBeNull();
    expect(replaceState).not.toHaveBeenCalled();
  });

  it("the web-awesome campaign menu's Characters command opens the workspace", async () => {
    const { page, story, cast, dialog } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "web-awesome", cast: cast as never });
    const command = await vi.waitFor(() => {
      const item = page.root.querySelector<HTMLElement>("wa-dropdown-item[value='open-characters']");
      expect(item).not.toBeNull();
      expect(item!.hasAttribute("disabled")).toBe(false);
      return item!;
    });
    command.closest("wa-dropdown")?.dispatchEvent(new page.window.CustomEvent("wa-select", {
      detail: { item: { value: "open-characters" } }
    }));
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    expect(dialog()?.hasAttribute("open")).toBe(true);
    mounted.dispose();
  });

  it("the story draft is unchanged after opening Characters, saving and closing", async () => {
    const { page, story, cast, profiles, dialog, pageTitle, button } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    const characters = page.root.querySelector<HTMLButtonElement>("[data-story-characters]")!;
    await vi.waitFor(() => expect(characters.disabled).toBe(false));
    const draft = page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!;
    draft.value = "Ask the ferryman about the lantern.";
    draft.dispatchEvent(new page.window.Event("input", { bubbles: true }));

    characters.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));
    button("Iven Ash")!.click();
    await vi.waitFor(() => expect(pageTitle()).toBe("Iven Ash"));
    [...dialog()!.querySelectorAll<HTMLButtonElement>('[data-section="Identity"] button')].find(item => item.textContent === "Edit")!.click();
    const name = dialog()!.querySelector<HTMLInputElement>('[data-path="name"] input')!;
    name.value = "Iven Vale";
    name.dispatchEvent(new page.window.Event("input"));
    button("Save")!.click();
    await vi.waitFor(() => expect(profiles.updateCharacterProfile).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(button("Save")).toBeUndefined());
    button("Close")!.click();
    expect(dialog()?.hasAttribute("open")).toBe(false);

    expect(page.document.querySelector<HTMLTextAreaElement>("[data-story-draft]")!.value).toBe("Ask the ferryman about the lantern.");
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
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation: "native", cast: cast as never });
    const characters = page.root.querySelector<HTMLButtonElement>("[data-story-characters]")!;
    await vi.waitFor(() => expect(characters.disabled).toBe(false));
    characters.click();
    await vi.waitFor(() => expect(dialog()?.querySelectorAll(".cast-roster-card").length).toBe(2));

    mounted.dispose();
    expect(dialog()).toBeNull();
    expect(page.document.querySelector("dialog[open]")).toBeNull();
    expect(added).toBeTypeOf("function");
    expect(removed).toHaveBeenCalledWith("beforeunload", added);
  });

  it.each(["native", "web-awesome"] as const)("no \"main character\" text and no Edit Character Profile control anywhere in the story page (%s)", async (uiImplementation) => {
    const { page, story, cast } = charactersFixture();
    const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber: null }, story, { uiImplementation, cast: cast as never });
    await settle();
    await settle();
    const html = page.document.body.innerHTML;
    expect(page.document.body.textContent).not.toMatch(/main character/iu);
    expect(html).not.toMatch(/main character/iu);
    expect(html).not.toContain("Edit Character Profile");
    expect(html).not.toContain("edit-character-profile");
    expect(page.document.querySelector("[data-tool-action='open-characters']")).toBeNull();
    mounted.dispose();
  });
});
