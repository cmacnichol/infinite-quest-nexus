import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import { generationResultSchema } from "../../packages/contracts/src/index.js";
import { parseHTML } from "linkedom";
import { describe, expect, it, vi } from "vitest";
import {
  captureCampaignStateEditSession,
  renderCampaignStateInspector,
  saveCampaignStateFromEditor
// @ts-expect-error Browser JavaScript modules intentionally do not publish TypeScript declarations.
} from "../../apps/web/src/story-state-editor.js";
import {
  cancelGeneration,
  reconcileRemoteGenerationCancellation,
  syncCancelGenerationButton
// @ts-expect-error Browser JavaScript modules intentionally do not publish TypeScript declarations.
} from "../../apps/web/src/story-generation-cancellation.js";
import * as storyModule from "../../apps/web/src/story.js";
import { DEDICATED_CHUNKED_AUDIT, TEXT_FALLBACK_LEGACY_AUDIT } from "../fixtures/chronicle-retrieval-audits.js";

const profileOwnerId = "7f9fa38e-d5e6-45fb-a991-bd188cc3aa51";
const storyHtml = readFileSync("apps/web/public/story.html", "utf8");
const storyScript = readFileSync("apps/web/src/story.js", "utf8").replace(/\r\n/g, "\n");
const storyCss = readFileSync("apps/web/public/story.css", "utf8").replace(/\r\n/g, "\n");
const tokensCss = readFileSync("apps/web/public/tokens.css", "utf8");
const navigationCss = readFileSync("apps/web/public/navigation.css", "utf8");

async function bootLegacyStory({
  turns,
  pathname = "/story/campaign-1",
  nextCursor = null,
  continuousReading = false,
  readerPreferences,
  profileOwner,
  defaultTurnControlStyle = "flexible_action",
  fetchTurns = vi.fn(),
  syncStatus,
  updateProfile,
  rewindCampaign = vi.fn().mockResolvedValue({}),
  fetchCampaignState = vi.fn().mockResolvedValue({ activeTurnNumber: 100 }),
  getReaderHistoryTurn = vi.fn(async (campaignId: string, turnNumber: number) => ({
    campaignId,
    turn: makeTurns(turnNumber, turnNumber)[0]
  })),
  getSceneWindow = vi.fn(),
  searchReaderHistory = vi.fn(async () => ({ campaignId: "campaign-1", items: [], nextCursor: null })),
  getTurnCorrection = vi.fn().mockResolvedValue({ effectiveNarration: "", correctionRevision: 0 }),
  correctTurnNarration = vi.fn().mockResolvedValue({ effectiveNarration: "", correctionRevision: 0 }),
  illustrationConfig = { enabled: false, sourcePolicy: "off" },
  illustrationSegments = [],
  loadImageJobs,
  loadIllustrationSegments,
  loadIllustrationConfig,
  classifyTurnInput,
  workflow = { resume: async () => null },
  failedTurnPrompts,
  updateCampaignState = vi.fn().mockResolvedValue({})
}: {
  turns: Array<Record<string, unknown>>;
  pathname?: string;
  nextCursor?: string | null;
  continuousReading?: boolean;
  readerPreferences?: Record<string, unknown>;
  profileOwner?: string;
  defaultTurnControlStyle?: string;
  fetchTurns?: ReturnType<typeof vi.fn>;
  syncStatus?: ReturnType<typeof vi.fn>;
  updateProfile?: ReturnType<typeof vi.fn>;
  rewindCampaign?: ReturnType<typeof vi.fn>;
  fetchCampaignState?: ReturnType<typeof vi.fn>;
  getReaderHistoryTurn?: ReturnType<typeof vi.fn>;
  getSceneWindow?: ReturnType<typeof vi.fn>;
  searchReaderHistory?: ReturnType<typeof vi.fn>;
  getTurnCorrection?: ReturnType<typeof vi.fn>;
  correctTurnNarration?: ReturnType<typeof vi.fn>;
  illustrationConfig?: Record<string, unknown>;
  illustrationSegments?: Array<Record<string, unknown>>;
  loadImageJobs?: () => Promise<{ jobs: Array<Record<string, unknown>> }>;
  loadIllustrationSegments?: () => Promise<unknown>;
  loadIllustrationConfig?: () => Promise<unknown>;
  classifyTurnInput?: ReturnType<typeof vi.fn>;
  workflow?: Record<string, unknown>;
  failedTurnPrompts?: Record<string, unknown>;
  updateCampaignState?: ReturnType<typeof vi.fn>;
}) {
  const { document, window } = parseHTML(storyHtml);
  Object.defineProperty(window, "location", { value: { pathname }, configurable: true });
  for (const dialog of document.querySelectorAll("dialog")) {
    Object.defineProperty(dialog, "open", {
      get: () => dialog.hasAttribute("open"),
      configurable: true
    });
    (dialog as unknown as { showModal: () => void }).showModal = () => dialog.setAttribute("open", "");
    (dialog as unknown as { close: () => void }).close = () => dialog.removeAttribute("open");
  }
  vi.stubGlobal("window", window);
  vi.stubGlobal("document", document);
  vi.stubGlobal("Element", window.Element);
  vi.stubGlobal("HTMLElement", window.HTMLElement);
  vi.stubGlobal("HTMLInputElement", window.HTMLInputElement);
  vi.stubGlobal("HTMLSelectElement", window.HTMLSelectElement);
  vi.stubGlobal("HTMLButtonElement", window.HTMLButtonElement);
  vi.stubGlobal("localStorage", { getItem: () => null, removeItem: () => undefined, setItem: () => undefined });
  Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", { value: () => undefined, writable: true, configurable: true });
  const profileControlDefaults: Array<[string, string]> = [
    ["#userProfileDefaultTurnControlStyle", "flexible_action"],
    ["[data-reader-area-width]", "standard"],
    ["[data-reader-width]", "72"],
    ["[data-reader-font-size]", "18"],
    ["[data-reader-line-height]", "1.7"],
    ["[data-reader-font-family]", "sans"],
    ["[data-reader-paragraph-spacing]", "1"],
    ["select[data-reader-theme]", "dark"]
  ];
  for (const [selector, value] of profileControlDefaults) {
    for (const control of document.querySelectorAll(selector)) {
      Object.defineProperty(control, "value", { value, writable: true, configurable: true });
    }
  }
  const syncCampaign = syncStatus || vi.fn().mockResolvedValue({
    campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 100, storyLengthProfile: "standard" },
    world: {},
    turns: { campaignId: "campaign-1", turns, nextCursor }
  });
  const saveProfile = updateProfile || vi.fn(async (profile) => ({
    user: { id: profileOwnerId, displayName: profile.displayName, settings: profile.settings }
  }));

  const initialized = (storyModule.startStoryPlayer as (composition: unknown) => Promise<void>)({
    api: {
      session: {
        get: async () => ({ user: {
          ...(profileOwner ? { id: profileOwner, displayName: "Initial Owner" } : {}),
          settings: { continuousReading, readerPreferences, autoSubmitTurnChoices: false, defaultTurnControlStyle }
        } }),
        updateProfile: saveProfile
      },
      providers: { list: async () => ({ providers: [{ providerRole: "text" }] }) },
      generation: { syncStatus: syncCampaign },
      campaigns: {
        state: fetchCampaignState,
        updateState: updateCampaignState,
        turns: fetchTurns,
        rewind: rewindCampaign,
        getTurnCorrection,
        correctTurnNarration,
        ...(classifyTurnInput ? { classifyTurnInput } : {})
      },
      meta: { get: async () => ({}) }
    },
    illustrations: {
      config: loadIllustrationConfig ?? (async () => illustrationConfig),
      segments: loadIllustrationSegments ?? (async () => ({ segments: illustrationSegments })),
      imageJobs: loadImageJobs ?? (async () => ({ jobs: [] }))
    },
    actionDrafts: { read: async () => null, readExpiryNotice: async () => false },
    readerPositions: { read: async () => null, write: async () => "saved" },
    readerHistory: { getTurn: getReaderHistoryTurn, searchHistory: searchReaderHistory, getSceneWindow },
    workflow,
    ...(failedTurnPrompts ? { failedTurnPrompts } : {}),
    pendingSubmissions: { clear: () => undefined },
    idFactory: { create: () => "submission-101" },
    clock: { now: () => 1 }
  });
  document.dispatchEvent(new window.Event("DOMContentLoaded"));
  await initialized;
  return {
    document,
    window,
    fetchTurns,
    fetchCampaignState,
    rewindCampaign,
    getReaderHistoryTurn,
    getSceneWindow,
    searchReaderHistory,
    updateCampaignState,
    getTurnCorrection,
    correctTurnNarration
  };
}

function controlledPrintWindow() {
  const writes: string[] = [];
  const printWindow = {
    opener: null,
    document: {
      images: [],
      open: vi.fn(),
      write: vi.fn((markup: string) => writes.push(markup)),
      close: vi.fn()
    },
    focus: vi.fn(),
    print: vi.fn(),
    close: vi.fn()
  };
  return { printWindow, writes };
}

const makeTurns = (first: number, last: number) => Array.from(
  { length: last - first + 1 },
  (_, offset) => ({
    id: `turn-${first + offset}`,
    turnNumber: first + offset,
    action: `Action ${first + offset}`,
    narration: `Narration ${first + offset}`
  })
);

const makeAcceptedTurns = (first: number, last: number) => makeTurns(first, last).map((turn) => ({
  ...turn,
  id: `00000000-0000-4000-8000-${String(turn.turnNumber).padStart(12, "0")}`,
  inputMode: "action",
  inputModeSource: "explicit",
  choices: [],
  customActionSuggestion: "",
  imagePrompt: "",
  imageUrl: null,
  acceptedAt: "2026-10-03T12:00:00.000Z",
  chronicleRetrieval: null,
  reportedCost: null
}));

const T16_CAMPAIGN_ID = "11111111-1111-4111-8111-111111111111";

function sceneWindowResponse(direction: "older" | "newer", first: number, last: number, anchorTurnNumber: number, turns = makeAcceptedTurns(first, last)) {
  const anchor = turns.find((turn) => turn.turnNumber === anchorTurnNumber);
  if (!anchor) throw new Error(`Missing scene-window anchor ${anchorTurnNumber}.`);
  return {
    campaignId: T16_CAMPAIGN_ID,
    anchor: { turnNumber: anchorTurnNumber, id: anchor.id },
    direction,
    turns,
    hasMore: true,
    historyToken: "t16-window-token"
  };
}

function selectOption(select: HTMLSelectElement, value: string) {
  select.querySelectorAll("option").forEach((option) => { option.selected = false; });
  const option = select.querySelector(`option[value="${value}"]`) as HTMLOptionElement | null;
  if (!option) throw new Error(`Missing select option: ${value}`);
  option.selected = true;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

describe("story-player: new Story Player UI contracts & gameplay logic", () => {
  it("advances one turn at a time from a History turn outside the loaded window", async () => {
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(51, 100) });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      (document.getElementById("turnHistoryJumpNumber") as HTMLInputElement).value = "49";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe("Turn 49 of 100"));

      for (const turnNumber of [50, 51, 52]) {
        (document.getElementById("btnNext") as HTMLButtonElement).click();
        await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe(`Turn ${turnNumber} of 100`));
        expect(document.querySelector(`#scene-${turnNumber}`)?.textContent).toContain(`Narration ${turnNumber}`);
      }
      (document.getElementById("btnReaderJumpLatest") as HTMLButtonElement).click();
      expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe("Turn 100 of 100");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("steps back one turn at a time from a History turn outside the loaded window", async () => {
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(51, 100) });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      (document.getElementById("turnHistoryJumpNumber") as HTMLInputElement).value = "49";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe("Turn 49 of 100"));

      const previous = document.getElementById("btnPrev") as HTMLButtonElement;
      for (const turnNumber of [48, 47, 46]) {
        expect(previous.disabled).toBe(false);
        previous.click();
        await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe(`Turn ${turnNumber} of 100`));
        expect(document.querySelector(`#scene-${turnNumber}`)?.textContent).toContain(`Narration ${turnNumber}`);
      }
      (document.getElementById("btnNext") as HTMLButtonElement).click();
      await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe("Turn 47 of 100"));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("disables Previous on a History-pinned Turn 1", async () => {
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(51, 100) });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      (document.getElementById("turnHistoryJumpNumber") as HTMLInputElement).value = "1";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelector("[data-reader-turn-count]")?.textContent).toBe("Turn 1 of 100"));
      expect((document.getElementById("btnPrev") as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("provides accessible campaign-search and exact-jump controls inside History", () => {
    const { document } = parseHTML(storyHtml);
    expect(document.querySelector("#turnHistorySearch")?.getAttribute("type")).toBe("search");
    expect(document.querySelector("#turnHistorySearchStatus")?.getAttribute("aria-live")).toBe("polite");
    expect(document.querySelector("#turnHistorySearchResults")).not.toBeNull();
    expect(document.querySelector("#turnHistoryJumpNumber")?.getAttribute("inputmode")).toBe("numeric");
    expect(document.querySelector("#btnTurnHistoryJumpExact")).not.toBeNull();
  });

  it("debounces campaign search through readerHistory and renders excerpts as literal text", async () => {
    const excerpt = '<img src=x onerror="window.__searchCanary=true">';
    const searchReaderHistory = vi.fn().mockResolvedValue({
      campaignId: "campaign-1",
      items: [{
        id: "11111111-1111-4111-8111-111111111111",
        turnNumber: 12,
        acceptedAt: "2026-10-03T12:34:56.000Z",
        excerpt
      }],
      nextCursor: null
    });
    const getReaderHistoryTurn = vi.fn(async (campaignId: string, turnNumber: number) => ({
      campaignId,
      turn: { ...makeTurns(turnNumber, turnNumber)[0], id: "11111111-1111-4111-8111-111111111111" }
    }));
    try {
      const { document, window, fetchCampaignState } = await bootLegacyStory({
        turns: makeTurns(268, 317),
        getReaderHistoryTurn,
        searchReaderHistory
      });
      const stateReadsBeforeSearch = fetchCampaignState.mock.calls.length;
      vi.useFakeTimers();
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const search = document.getElementById("turnHistorySearch") as HTMLInputElement | null;
      expect(search).not.toBeNull();
      search!.value = "  platform   phrase  ";
      search!.dispatchEvent(new window.Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(249);
      expect(searchReaderHistory).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.resolve();

      expect(searchReaderHistory).toHaveBeenCalledTimes(1);
      expect(searchReaderHistory.mock.calls[0]?.[0]).toBe("campaign-1");
      expect(searchReaderHistory.mock.calls[0]?.[1]).toMatchObject({ q: "platform   phrase", limit: 50 });
      const result = document.querySelector<HTMLButtonElement>('#turnHistorySearchResults [data-history-turn-number="12"]');
      expect(result?.textContent).toContain(excerpt);
      expect(result?.querySelector("img,script,[onerror]")).toBeNull();
      expect(fetchCampaignState).toHaveBeenCalledTimes(stateReadsBeforeSearch);
      expect(getReaderHistoryTurn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("replaces the visible search page when More is requested", async () => {
    const searchReaderHistory = vi.fn()
      .mockResolvedValueOnce({
        campaignId: "campaign-1",
        items: [{ id: "11111111-1111-4111-8111-111111111111", turnNumber: 12, acceptedAt: "2026-10-03T12:34:56.000Z", excerpt: "first page" }],
        nextCursor: "opaque-next-page"
      })
      .mockResolvedValueOnce({
        campaignId: "campaign-1",
        items: [{ id: "22222222-2222-4222-8222-222222222222", turnNumber: 99, acceptedAt: "2026-10-03T12:35:56.000Z", excerpt: "second page" }],
        nextCursor: null
      });
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(268, 317), searchReaderHistory });
      vi.useFakeTimers();
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const search = document.getElementById("turnHistorySearch") as HTMLInputElement;
      search.value = "remembered phrase";
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="12"]')).not.toBeNull();

      document.getElementById("btnTurnHistorySearchMore")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();

      expect(searchReaderHistory).toHaveBeenCalledTimes(2);
      expect(searchReaderHistory.mock.calls[1]?.[1]).toMatchObject({ q: "remembered phrase", before: "opaque-next-page", limit: 50 });
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="12"]')).toBeNull();
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="99"]')).not.toBeNull();
      expect(document.querySelectorAll("#turnHistorySearchResults [data-history-turn-number]")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("uses one exact reader lookup and makes no request for invalid or out-of-range jump text", async () => {
    const getReaderHistoryTurn = vi.fn(async (campaignId: string, turnNumber: number) => ({
      campaignId,
      turn: { ...makeTurns(turnNumber, turnNumber)[0], id: "44444444-4444-4444-8444-444444444444" }
    }));
    try {
      const { document, window, fetchCampaignState } = await bootLegacyStory({
        turns: makeTurns(268, 317),
        getReaderHistoryTurn
      });
      const stateReadsBefore = fetchCampaignState.mock.calls.length;
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const jump = document.getElementById("turnHistoryJumpNumber") as HTMLInputElement;
      for (const value of ["", "0", "1.5", "318", "9".repeat(100)]) {
        jump.value = value;
        document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
        await Promise.resolve();
      }
      expect(getReaderHistoryTurn).not.toHaveBeenCalled();

      jump.value = "40";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();

      expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1);
      expect(getReaderHistoryTurn.mock.calls[0]).toEqual(["campaign-1", 40, expect.any(AbortSignal)]);
      expect(fetchCampaignState).toHaveBeenCalledTimes(stateReadsBefore);
      expect(document.getElementById("turnHistoryDialog")?.hasAttribute("open")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores an abort-insensitive result after History closes and the same query is reopened", async () => {
    const oldResponse = deferred<{ campaignId: string; items: Array<Record<string, unknown>>; nextCursor: null }>();
    const searchReaderHistory = vi.fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockResolvedValueOnce({
        campaignId: "campaign-1",
        items: [{ id: "99999999-9999-4999-8999-999999999999", turnNumber: 99, acceptedAt: "2026-10-03T12:34:56.000Z", excerpt: "new reopened result" }],
        nextCursor: null
      });
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(268, 317), searchReaderHistory });
      vi.useFakeTimers();
      const open = () => document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      open();
      const search = document.getElementById("turnHistorySearch") as HTMLInputElement;
      search.value = "same query";
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(250);
      expect(searchReaderHistory).toHaveBeenCalledTimes(1);

      document.getElementById("btnTurnHistoryDone")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("turnHistoryDialog")?.dispatchEvent(new window.Event("close"));
      open();
      const reopenedSearch = document.getElementById("turnHistorySearch") as HTMLInputElement;
      reopenedSearch.value = "same query";
      reopenedSearch.dispatchEvent(new window.Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      expect(searchReaderHistory).toHaveBeenCalledTimes(2);

      oldResponse.resolve({
        campaignId: "campaign-1",
        items: [{ id: "11111111-1111-4111-8111-111111111111", turnNumber: 12, acceptedAt: "2026-10-03T12:34:56.000Z", excerpt: "stale closed result" }],
        nextCursor: null
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="99"]')).not.toBeNull();
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="12"]')).toBeNull();
      expect(document.getElementById("turnHistorySearchStatus")?.getAttribute("data-state")).toBe("results");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it.each(["success", "error"] as const)("ignores a stale result-selection %s after More replaces its page", async (outcome) => {
    const exactLookup = deferred<{ campaignId: string; turn: Record<string, unknown> }>();
    const searchReaderHistory = vi.fn()
      .mockResolvedValueOnce({
        campaignId: "campaign-1",
        items: [{ id: "11111111-1111-4111-8111-111111111111", turnNumber: 12, acceptedAt: "2026-10-03T12:34:56.000Z", excerpt: "first page" }],
        nextCursor: "opaque-next-page"
      })
      .mockResolvedValueOnce({
        campaignId: "campaign-1",
        items: [{ id: "99999999-9999-4999-8999-999999999999", turnNumber: 99, acceptedAt: "2026-10-03T12:35:56.000Z", excerpt: "replacement page" }],
        nextCursor: null
      });
    const getReaderHistoryTurn = vi.fn(() => exactLookup.promise);
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(268, 317),
        searchReaderHistory,
        getReaderHistoryTurn
      });
      vi.useFakeTimers();
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const search = document.getElementById("turnHistorySearch") as HTMLInputElement;
      search.value = "remembered phrase";
      search.dispatchEvent(new window.Event("input", { bubbles: true }));
      await vi.advanceTimersByTimeAsync(250);
      await Promise.resolve();
      document.querySelector<HTMLButtonElement>('#turnHistorySearchResults [data-history-turn-number="12"]')
        ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1);

      document.getElementById("btnTurnHistorySearchMore")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="99"]')).not.toBeNull();
      if (outcome === "success") {
        exactLookup.resolve({
          campaignId: "campaign-1",
          turn: { ...makeTurns(12, 12)[0], id: "11111111-1111-4111-8111-111111111111" }
        });
      } else {
        exactLookup.reject(new Error("private obsolete lookup detail"));
      }
      await Promise.resolve();
      await Promise.resolve();

      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 317 of 317");
      expect(document.getElementById("turnHistoryDialog")?.hasAttribute("open")).toBe(true);
      expect(document.querySelector('#turnHistorySearchResults [data-history-turn-number="99"]')).not.toBeNull();
      expect(document.getElementById("turnHistorySearchStatus")?.getAttribute("data-state")).toBe("results");
      expect(document.getElementById("turnHistorySearchStatus")?.textContent).not.toContain("private");
      expect(document.getElementById("turnHistoryJumpStatus")?.getAttribute("data-state")).not.toBe("error");
      expect(document.getElementById("turnHistoryJumpStatus")?.textContent).not.toContain("private");
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("allows a validated local latest turn beyond a stale campaign count in an exact jump", async () => {
    const getReaderHistoryTurn = vi.fn(async (campaignId: string, turnNumber: number) => ({
      campaignId,
      turn: { ...makeTurns(turnNumber, turnNumber)[0], id: `turn-${turnNumber}` }
    }));
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 6, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 7), nextCursor: null }
    });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 7),
        syncStatus,
        getReaderHistoryTurn
      });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const jump = document.getElementById("turnHistoryJumpNumber") as HTMLInputElement;
      jump.value = "7";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1);
      expect(getReaderHistoryTurn.mock.calls[0]?.[1]).toBe(7);

      jump.value = "8";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();
      expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1);
      expect(document.getElementById("turnHistoryJumpStatus")?.getAttribute("data-state")).toBe("invalid");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([4, 317])("does not use a retired History window to extend a reloaded campaign range to %s", async (targetTurnNumber) => {
    const getReaderHistoryTurn = vi.fn(async (campaignId: string, turnNumber: number) => ({
      campaignId,
      turn: { ...makeTurns(turnNumber, turnNumber)[0], id: `turn-${turnNumber}` }
    }));
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 317, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(268, 317), nextCursor: "before-268" }
      })
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Short campaign", activeTurnNumber: 3, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(1, 3), nextCursor: null }
      });
    const rewindCampaign = vi.fn().mockResolvedValue({});
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(268, 317),
        syncStatus,
        rewindCampaign,
        getReaderHistoryTurn
      });
      vi.stubGlobal("confirm", () => true);
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 3 of 3"));

      const jump = document.getElementById("turnHistoryJumpNumber") as HTMLInputElement;
      jump.value = String(targetTurnNumber);
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await Promise.resolve();

      expect(getReaderHistoryTurn).not.toHaveBeenCalled();
      expect(document.getElementById("turnHistoryJumpStatus")?.getAttribute("data-state")).toBe("invalid");
      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 3 of 3");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("accepts the current same-number UUID after reload when retired history rows still exist", async () => {
    const oldTurns = makeTurns(1, 5);
    const currentTurns = makeTurns(1, 4).map(turn => turn.turnNumber === 4
      ? { ...turn, id: "new-turn-4", narration: "Current regenerated fourth turn" }
      : turn);
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Before", activeTurnNumber: 5, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: oldTurns, nextCursor: null }
      })
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "After", activeTurnNumber: 4, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: currentTurns, nextCursor: null }
      });
    const getReaderHistoryTurn = vi.fn(async () => ({ campaignId: "campaign-1", turn: currentTurns[3] }));
    try {
      const { document, window } = await bootLegacyStory({ turns: oldTurns, syncStatus, getReaderHistoryTurn });
      vi.stubGlobal("confirm", () => true);
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 4 of 4"));

      const jump = document.getElementById("turnHistoryJumpNumber") as HTMLInputElement;
      jump.value = "4";
      document.getElementById("btnTurnHistoryJumpExact")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1));
      await Promise.resolve();

      expect(getReaderHistoryTurn).toHaveBeenCalledWith("campaign-1", 4, expect.any(AbortSignal));
      expect(document.getElementById("turnHistoryJumpStatus")?.getAttribute("data-state")).toBe("success");
      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 4 of 4");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retains the refresh control when configuration fails but segment polling succeeds", async () => {
    try {
      const { document } = await bootLegacyStory({turns:makeTurns(1,1),loadIllustrationConfig:async()=>{throw new Error('offline');}});
      await new Promise(resolve=>setTimeout(resolve,0));
      expect(document.getElementById('storyIllustrationPanel')?.classList.contains('hidden')).toBe(false);
      expect(document.querySelector('[data-action="refresh-illustrations"]')).not.toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps illustration failures visible and refreshes without generating", async () => {
    let unavailable = true;
    try {
      const { document,window } = await bootLegacyStory({ turns: makeTurns(1,1),
        illustrationConfig: { enabled:true,sourcePolicy:'generate_only' },
        loadIllustrationSegments: async () => { if(unavailable) throw new Error('offline'); return {segments:[]}; }
      });
      expect(document.getElementById('storyIllustrationPanel')?.classList.contains('hidden')).toBe(false);
      expect(document.getElementById('storyIllustrationContent')?.textContent).toMatch(/could not.*loaded/i);
      unavailable = false;
      document.querySelector('[data-action="refresh-illustrations"]')!.dispatchEvent(new window.Event('click',{bubbles:true}));
      await new Promise(resolve=>setTimeout(resolve,0));
      expect(document.getElementById('storyIllustrationContent')?.textContent).not.toMatch(/could not.*loaded/i);
    } finally { vi.unstubAllGlobals(); }
  });

  it("starts one image-job poll after the initial illustration reads", async () => {
    const imageJobs = vi.fn(async () => ({ jobs: [] as Array<Record<string, unknown>> }));
    const segments = vi.fn(async () => ({ segments: [] as Array<Record<string, unknown>> }));
    try {
      await bootLegacyStory({
        turns: makeTurns(1, 1),
        illustrationConfig: { enabled: true, sourcePolicy: "generate_only" },
        loadIllustrationSegments: segments,
        loadImageJobs: imageJobs
      });
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
      expect(segments).toHaveBeenCalledTimes(1);
      expect(imageJobs).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("coalesces an explicit illustration refresh with the in-flight image-job poll", async () => {
    const jobs = deferred<{ jobs: Array<Record<string, unknown>> }>();
    const imageJobs = vi.fn(() => jobs.promise);
    const segments = vi.fn(async () => ({ segments: [] as Array<Record<string, unknown>> }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 1),
        illustrationConfig: { enabled: true, sourcePolicy: "generate_only" },
        loadIllustrationSegments: segments,
        loadImageJobs: imageJobs
      });
      await vi.waitFor(() => expect(imageJobs).toHaveBeenCalledTimes(1));

      document.querySelector('[data-action="refresh-illustrations"]')
        ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(segments).toHaveBeenCalledTimes(2));
      expect(imageJobs).toHaveBeenCalledTimes(1);

      jobs.resolve({ jobs: [] });
      await vi.waitFor(() => expect(imageJobs).toHaveBeenCalledTimes(1));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("stops polling after all illustration jobs and segments become terminal", async () => {
    const imageJobs = vi.fn(async () => ({ jobs: [{ id: "job-1", status: "completed" }] }));
    const segments = vi.fn(async () => ({ segments: [{ id: "segment-1", status: "completed" }] }));
    try {
      await bootLegacyStory({
        turns: makeTurns(1, 1),
        illustrationConfig: { enabled: true, sourcePolicy: "generate_only" },
        loadIllustrationSegments: segments,
        loadImageJobs: imageJobs
      });
      await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(15_000);
      expect(imageJobs).toHaveBeenCalledTimes(1);
      expect(segments).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("clears recovery controls and stale recovery actions when a clean campaign replaces a recovered one", async () => {
    const recoveredCampaign = {
      campaign: { id: "campaign-1", title: "Recovered campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null },
      pendingGeneration: null,
      generationRecovery: {
        id: "generation-1", status: "recoverable", expectedTurnNumber: 2, attempts: 1,
        operationKind: "append", replacementTurnId: null, resultTurnId: null,
        errorCode: "generation_failed", errorMessage: "Generation could not be completed.",
        diagnostic: { code: "prompt_override_incompatible", operation: "story_generation", action: "update_prompt" }
      }
    };
    const cleanCampaign = {
      campaign: { id: "campaign-2", title: "Clean campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-2", turns: makeTurns(1, 1), nextCursor: null },
      pendingGeneration: null,
      generationRecovery: null
    };
    const workflow = { resume: vi.fn(async () => null) };
    const syncStatus = vi.fn().mockResolvedValueOnce(recoveredCampaign).mockResolvedValueOnce(cleanCampaign);
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), syncStatus, workflow });
      await vi.waitFor(() => expect(document.getElementById("generationRecoveryPanel")?.classList.contains("hidden")).toBe(false), { timeout: 5_000 });
      expect(document.getElementById("btnRetryGeneration")?.classList.contains("hidden")).toBe(false);

      window.location.pathname = "/story/campaign-2";
      document.dispatchEvent(new window.Event("DOMContentLoaded"));
      await vi.waitFor(() => {
        expect(document.getElementById("storyTitle")?.textContent).toBe("Clean campaign");
        expect(document.getElementById("generationRecoveryPanel")?.classList.contains("hidden")).toBe(true);
      });
      expect(document.getElementById("generationRecoveryPanel")?.getAttribute("data-job-id")).toBe("");
      const resumesAfterCleanLoad = workflow.resume.mock.calls.length;
      document.getElementById("btnRetryGeneration")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(workflow.resume).toHaveBeenCalledTimes(resumesAfterCleanLoad);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders only allowlisted recovery guidance from the durable recovery snapshot", async () => {
    const privateMarker = "PRIVATE_PROVIDER_PROMPT_AND_RESPONSE";
    try {
      const { document } = await bootLegacyStory({
        turns: makeTurns(1, 1),
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
          world: {},
          turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null },
          pendingGeneration: null,
          generationRecovery: {
            id: "generation-1",
            status: "recoverable",
            expectedTurnNumber: 2,
            attempts: 1,
            operationKind: "append",
            replacementTurnId: null,
            resultTurnId: null,
            errorCode: privateMarker,
            errorMessage: privateMarker,
            recoveryMetadata: { providerResponse: privateMarker },
            diagnostic: {
              code: "prompt_override_incompatible",
              operation: "story_generation",
              action: "update_prompt"
            }
          }
        })
      });

      expect(document.getElementById("generationRecoveryPanel")?.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("generationRecoveryMessage")?.textContent).toContain("prompt override");
      expect(document.getElementById("btnRetryGeneration")?.classList.contains("hidden")).toBe(false);
      expect(document.body.textContent).not.toContain(privateMarker);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each(["sync", "state"])("does not generate or enable input when initial %s loading fails", async (failure) => {
    const workflow = { resume: vi.fn(async () => null), submit: vi.fn().mockRejectedValue(new Error("Unexpected generation")) };
    const syncStatus = vi.fn().mockRejectedValue(new Error("Campaign unavailable"));
    const fetchCampaignState = vi.fn().mockRejectedValue(new Error("State unavailable"));
    try {
      const { document, window } = await bootLegacyStory({
        turns: [], workflow,
        ...(failure === "sync"
          ? { syncStatus }
          : { fetchCampaignState })
      });
      expect(workflow.submit).not.toHaveBeenCalled();
      expect(workflow.resume).not.toHaveBeenCalled();
      expect((document.getElementById("freeAction") as HTMLTextAreaElement).disabled).toBe(true);
      expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(true);
      const recovery = document.getElementById("storyLoadRecovery");
      const retry = document.getElementById("storyLoadRetry") as HTMLButtonElement;
      expect(recovery?.classList.contains("hidden")).toBe(false);
      expect(document.getElementById("storyLoadRecoveryTitle")?.textContent).toBe("Story unavailable");
      expect(retry.hidden).toBe(false);
      retry.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(retry.disabled).toBe(false), { timeout: 5_000 });
      if (failure === "sync") expect(syncStatus).toHaveBeenCalledTimes(2);
      else expect(fetchCampaignState).toHaveBeenCalledTimes(2);
      expect(recovery?.classList.contains("hidden")).toBe(false);
      expect(retry.hidden).toBe(false);
      expect((document.getElementById("freeAction") as HTMLTextAreaElement).disabled).toBe(true);
      expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(true);
      expect(workflow.submit).not.toHaveBeenCalled();
      expect(workflow.resume).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([
    ["flexible_action", "action"],
    ["flexible_scene", "scene"]
  ])("submits the authored %s opening once as %s and keeps it complete in escaped history", async (turnControlStyle, inputMode) => {
    const openingAction = 'Open the old gate and ask the keeper which road leads to the observatory.\nRead the sign: <img src=x onerror=alert(1)> & wait.';
    const turn = { id: "turn-1", turnNumber: 1, action: openingAction, narration: "The keeper raises the lantern." };
    const submitted: unknown[] = [];
    const workflow = { resume: async () => null, submit: async (_campaignId: string, request: unknown) => {
      submitted.push(request);
      return { jobId: "opening-job", async *watch() {
        yield { type: "settled", outcome: "completed", result: { ...turn, resultTurnId: turn.id } };
      } };
    } };
    const sync = (activeTurnNumber: number) => ({
      campaign: { id: "campaign-1", title: "Opening campaign", activeTurnNumber, storyLengthProfile: "standard", turnControlStyle },
      world: { firstAction: openingAction },
      turns: { campaignId: "campaign-1", turns: activeTurnNumber ? [turn] : [], nextCursor: null }
    });
    try {
      const { document, window } = await bootLegacyStory({ turns: [], workflow,
        syncStatus: vi.fn().mockResolvedValueOnce(sync(0)).mockResolvedValue(sync(1)),
        fetchCampaignState: vi.fn().mockResolvedValue({ activeTurnNumber: 0 })
      });
      await vi.waitFor(() => expect(document.querySelector("#scene-1")?.textContent).toContain(turn.narration));
      expect(submitted).toEqual([expect.objectContaining({ expectedTurnNumber: 1, operationKind: "append", request: expect.objectContaining({ action: openingAction, inputModeSource: "opening_action", requestedInputMode: inputMode, resolvedInputMode: inputMode }) })]);
      document.getElementById("btnOpenActivityLog")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.getElementById("activityLogList")?.textContent).not.toContain("Campaign load failed");
      document.getElementById("turnPill")!.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.querySelectorAll("#turnHistoryModalList .history-card")).toHaveLength(1));
      const prompt = document.querySelector("#turnHistoryModalList .history-card .turn-history-prompt");
      expect(prompt?.textContent).toBe(openingAction);
      expect(prompt?.querySelector("img")).toBeNull();
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps Story context controls out of the legacy Story player and leaves the server authoritative", async () => {
    const submissions: unknown[] = [];
    const workflow = {
      resume: async () => null,
      submit: vi.fn(async (_campaignId: string, submission: unknown) => {
        submissions.push(submission);
        return {
          jobId: "retry-context-job",
          async *watch() { yield { type: "settled", outcome: "discarded", error: new Error("test discard") }; }
        };
      })
    };
    const { document, window } = await bootLegacyStory({
      turns: makeTurns(1, 1),
      workflow
    });

    expect(document.getElementById("turnStoryContextBudget")).toBeNull();
    expect(document.getElementById("retryStoryContextBudget")).toBeNull();

    document.getElementById("btnRetry")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    const editor = document.getElementById("retryPromptEditor") as HTMLTextAreaElement;
    Object.defineProperty(editor, "select", { configurable: true, value: () => undefined });
    editor.value = "Take the lantern.";
    document.getElementById("btnRetryPromptSubmit")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    for (let attempt = 0; attempt < 8 && submissions.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(submissions).toHaveLength(1);
    expect(submissions[0]).toMatchObject({
      operationKind: "replace_latest",
      request: {
        action: "Take the lantern.",
        context: { budgetTokens: 32_000, compression: "auto", recentTurns: 8 }
      }
    });
  });

  it("restores an append prompt after a terminal failed generation", async () => {
    let watchFinished!: () => void;
    const watchCompletion = new Promise<void>((resolve) => { watchFinished = resolve; });
    const workflow = {
      resume: async () => null,
      submit: vi.fn(async () => ({
        jobId: "failed-append-job",
        async *watch() {
          try { yield { type: "settled" as const, outcome: "failed" as const, error: new Error("provider stopped") }; }
          finally { watchFinished(); }
        }
      }))
    };
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Return the lantern to its keeper.";
      action.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledOnce(), { timeout: 5_000 });
      await watchCompletion;
      await vi.waitFor(() => expect(document.getElementById("toast")?.textContent).toContain("Generation failed"), { timeout: 5_000 });
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });
      expect(action.value).toBe("Return the lantern to its keeper.");
      expect(workflow.submit).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });

  it("keeps accepted narration and the composer lock while reconnecting a pending generation", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const workflow = {
      resume: vi.fn(async () => ({ jobId: "pending-reader", async *watch() {
        await gate;
        yield { type: "settled", outcome: "discarded", error: new Error("fixture discarded") };
      } })),
      submit: vi.fn()
    };
    const boot = bootLegacyStory({ turns: makeTurns(1, 1), workflow, syncStatus: vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
      world: {}, turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null },
      pendingGeneration: { id: "pending-reader", action: "Wait for the keeper.", operationKind: "append", expectedTurnNumber: 2 }
    }) });
    try {
      await vi.waitFor(() => expect(document.getElementById("streamingPreviewCard")).not.toBeNull());
      expect(document.querySelector("#scene-1 .scene-narration")?.textContent).toBeTruthy();
      expect((document.getElementById("freeAction") as HTMLTextAreaElement).disabled).toBe(true);
      expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(true);
      expect(workflow.submit).not.toHaveBeenCalled();
    } finally {
      release();
      await boot;
      await new Promise((resolve) => setTimeout(resolve, 0));
      vi.unstubAllGlobals();
    }
  });

  it("keeps a rejected local append out of an already-active generation's retained prompt", async () => {
    const saved: unknown[] = [];
    let watchFinished!: () => void;
    const watchCompletion = new Promise<void>((resolve) => { watchFinished = resolve; });
    const activeConflict = Object.assign(new Error("A turn is already generating."), {
      statusCode: 409,
      domainCode: "active_generation_exists",
      details: { pendingGeneration: { id: "existing-job", action: "Authoritative active prompt.", operationKind: "append", expectedTurnNumber: 2 } }
    });
    const workflow = {
      submit: vi.fn(async () => { throw activeConflict; }),
      resume: vi.fn(async () => ({
        jobId: "existing-job",
        async *watch() {
          try { yield { type: "settled" as const, outcome: "failed" as const, error: new Error("provider stopped") }; }
          finally { watchFinished(); }
        }
      }))
    };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 1), workflow,
        failedTurnPrompts: { save: (prompt: unknown) => saved.push(prompt), load: () => null, clear: () => undefined }
      });
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Keep this local prompt.";
      action.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledOnce(), { timeout: 5_000 });
      await vi.waitFor(() => expect(workflow.resume).toHaveBeenCalledOnce(), { timeout: 5_000 });
      await watchCompletion;
      await vi.waitFor(() => expect(document.getElementById("toast")?.textContent).toContain("Generation failed"), { timeout: 5_000 });
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });

      expect(saved).toEqual([]);
      expect(action.value).toBe("Keep this local prompt.");
    } finally { vi.unstubAllGlobals(); }
  });

  it("uses semantic progress and a served stylesheet for printable story documents", () => {
    expect(storyScript).toContain('<progress class="turn-progress-meter" max="100" value="${percent}"');
    expect(storyScript).toContain('href="/nexus/story-print.css"');
  });

  it("dismisses player modals from their backdrop while protecting unsaved form edits", () => {
    expect(storyHtml).toContain('id="discardChangesDialog"');
    expect(storyHtml).toContain("Discard unsaved changes?");
    expect(storyScript).toContain("function modalFormSnapshot(dialog)");
    expect(storyScript).toContain("function openManagedModal(dialog)");
    expect(storyScript).toContain("function clickedDialogBackdrop(dialog, event)");
    expect(storyScript).toContain("function requestModalDismissal(dialog)");
    expect(storyScript).toContain("function installClickAwayModalDismissal()");
    expect(storyScript).toContain('discardModalTarget?.open');
    expect(storyScript).toContain('modalBaselines.get(dialog) !== modalFormSnapshot(dialog)');
  });

  it("routes Escape through the managed dismissal policy", () => {
    expect(storyScript).toContain('import { handleStoryEscape } from "./story-keyboard.js";');
    expect(storyScript).toContain('handleStoryEscape(event, { document, requestModalDismissal, closeNavigationMenus });');
    expect(storyScript).not.toContain('document.querySelectorAll("dialog[open]").forEach');
  });

  it("shows turn costs to four decimal places without a generated label", () => {
    expect(storyScript).toContain("minimumFractionDigits: 4");
    expect(storyScript).toContain("maximumFractionDigits: 4");
    expect(storyScript).toContain("${escapeHtml(reportedCost)}</span>");
    expect(storyScript).not.toContain("${escapeHtml(reportedCost)} generated</span>");
  });

  it("defines the complete Story Player DOM layout with story area, title bar, and input controls", () => {
    expect(storyHtml).toContain('id="storyArea"');
    expect(storyHtml).toContain('id="storyTitle"');
    expect(storyHtml).toContain('id="turnPill"');
    expect(storyHtml).toContain('id="viewPill"');
    expect(storyHtml).toContain('id="busyPill"');
    expect(storyHtml).toContain('id="choiceArea"');
    expect(storyHtml).toContain('id="freeAction"');
    expect(storyHtml).toContain('id="btnTakeAction"');
    expect(storyHtml).toContain('id="btnPrev"');
    expect(storyHtml).toContain('id="btnNext"');
    expect(storyHtml).toContain('id="btnUndo"');
    expect(storyHtml).toContain('id="btnRetry"');
  });

  it("contains all necessary dialog shells for in-game modals and setup", () => {
    expect(storyHtml).toContain('id="editStateDialog"');
    expect(storyHtml).toContain('id="worldSetupDialog"');
    expect(storyHtml).toContain('id="imagePromptDialog"');
    expect(storyHtml).not.toContain('id="assetLibraryDialog"');
    expect(storyHtml).not.toContain('id="assetLibraryFilters"');
    expect(storyHtml).toContain('/vendor/photoswipe/photoswipe.css');
    expect(storyHtml).toContain('id="editResponseDialog"');
    expect(storyHtml).toContain('id="retryPromptDialog"');
    expect(storyHtml).toContain('id="retryPromptEditor"');
    expect(storyHtml).toContain('id="btnRetryPromptCancel"');
    expect(storyHtml).toContain('id="btnRetryPromptSubmit"');
    expect(storyHtml).toContain('id="branchStoryDialog"');
    expect(storyHtml).toContain('id="activityLogDialog"');
    expect(storyHtml).toContain('id="messagePopupDialog"');
    expect(storyHtml).toContain('id="gettingStartedDialog"');
    expect(storyHtml).toContain('id="turnHistoryDialog"');
  });

  it("loads the campaign identified by a clean /story/:campaignId URL without session storage", async () => {
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-from-url", title: "URL campaign", activeTurnNumber: 1 },
      world: {},
      turns: { campaignId: "campaign-from-url", turns: makeTurns(1, 1), nextCursor: null }
    });
    try {
      const { document } = await bootLegacyStory({
        turns: [],
        pathname: "/story/campaign-from-url",
        syncStatus
      });
      expect(syncStatus).toHaveBeenCalledWith("campaign-from-url");
      expect(document.getElementById("storyTitle")?.textContent).toBe("URL campaign");
      expect(document.title).toBe("URL campaign " + String.fromCharCode(0x2014) + " Infinite Quest");
      expect(storyScript).toContain("sessionActivityNotice();");
      expect(storyScript).not.toContain('window.location.href = "/nexus/#campaigns";');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders story narration separately from the illustration rail", () => {
    expect(storyScript).toContain('function renderScene(turn, index)');
    expect(storyScript).toContain('sceneDiv.className = "scene";');
    expect(storyScript).toContain('class="narration"');
    expect(storyScript).toContain('class="action-tag"');
    expect(storyScript).toContain('class="roll-disclosure"');
    expect(storyScript).toContain('class="roll-card ${passed ? "success" : "failure"}"');
    expect(storyHtml).toContain('id="storyIllustrationPanel"');
    expect(storyHtml).toContain('id="storyIllustrationContent"');
    expect(storyScript).toContain("function renderStoryIllustration({ skipIfUnchanged = false } = {})");
    expect(storyScript).toContain('class="image-wrap${selected ? "" : " image-job-placeholder"}${isCurrentTurn ? " image-wrap-has-controls" : ""}"');
    expect(storyCss).toContain(".layout.has-illustration {");
    expect(storyCss).toContain(".story-illustration-panel {");
    expect(storyCss).toContain("position: sticky;");
    expect(storyScript).toContain('if (state.turns.length === 0) {');
    expect(storyScript).toContain('class="empty"');
  });

  it("supports choice selection and free action submission with input validation and busy indicator", () => {
    expect(storyScript).toContain('async function submitAction(actionText, options = {})');
    expect(storyScript).toContain('if (state.busy || !state.campaignLoaded) return;');
    expect(storyScript).toContain('if (!action) { toast("Enter an action first."); return; }');
    expect(storyScript).toContain('function renderChoices(choices, customSuggestion, ownerKey)');
    expect(storyScript).toContain('submitAction(text)');
    expect(storyScript).toContain('freeAction.addEventListener("keydown", (e) => {');
    expect(storyScript).toContain('if (e.key === "Enter" && !e.shiftKey)');
  });

  it("exposes one-shot story-length overrides for normal and retry submissions", () => {
    expect(storyHtml).toContain('id="turnStoryLengthProfileOverride"');
    expect(storyHtml).toContain('id="retryStoryLengthProfileOverride"');
    expect(storyHtml).toContain('Campaign default — Standard');
    expect(storyHtml).toContain('<option value="brief">Brief</option>');
    expect(storyHtml).toContain('<option value="standard">Standard</option>');
    expect(storyHtml).toContain('<option value="long">Long</option>');
    expect(storyHtml).toContain('<option value="extended">Extended</option>');
    expect(storyScript).toContain('function selectedStoryLengthOverride(controlId)');
    expect(storyScript).toContain('function syncStoryLengthOverrideControls()');
    expect(storyScript).toContain('function resetStoryLengthOverrideControls()');
    expect(storyScript).toContain('storyLengthProfileOverride: submission.storyLengthProfileOverride');
  });

  it("submits and resets a one-shot legacy turn-length override after durable attachment", async () => {
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockResolvedValue({ jobId: "generation-override", watch: async function* () {
        yield { type: "settled", outcome: "discarded", error: new Error("test discard") };
      } })
    };
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      const length = document.getElementById("turnStoryLengthProfileOverride") as HTMLSelectElement;
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      expect(length.options[0]?.textContent).toBe("Campaign default — Standard");

      selectOption(length, "extended");
      action.value = "Inspect the ruins";
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledWith("campaign-1", expect.objectContaining({
        request: expect.objectContaining({ storyLengthProfileOverride: "extended" })
      })), { timeout: 5_000 });
      await vi.waitFor(() => expect(length.value).toBe(""), { timeout: 5_000 });
      await vi.waitFor(() => expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(false), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves the selected length after a normal enqueue rejection", async () => {
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockRejectedValue(new Error("queue unavailable"))
    };
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      const length = document.getElementById("turnStoryLengthProfileOverride") as HTMLSelectElement;
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      selectOption(length, "long");
      action.value = "Inspect the ruins";
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledOnce(), { timeout: 5_000 });
      expect(length.value).toBe("long");
      await vi.waitFor(() => expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(false), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("submits a retry-dialog override without inferring one from the accepted turn", async () => {
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockResolvedValue({ jobId: "retry-override", watch: async function* () {
        yield { type: "settled", outcome: "discarded", error: new Error("test discard") };
      } })
    };
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      document.getElementById("btnRetry")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const retryEditor = document.getElementById("retryPromptEditor") as HTMLTextAreaElement;
      retryEditor.select = () => undefined;
      const retryLength = document.getElementById("retryStoryLengthProfileOverride") as HTMLSelectElement;
      expect(retryLength.options[0]?.textContent).toBe("Campaign default — Standard");
      selectOption(retryLength, "brief");
      document.getElementById("btnRetryPromptSubmit")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledWith("campaign-1", expect.objectContaining({
        operationKind: "replace_latest",
        request: expect.objectContaining({ storyLengthProfileOverride: "brief" })
      })), { timeout: 5_000 });
      await vi.waitFor(() => expect((document.getElementById("generationProgress") as HTMLElement).classList.contains("hidden")).toBe(true), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a rejected retry dialog's length selection for the next replacement attempt", async () => {
    const workflow = {
      resume: async () => null,
      submit: vi.fn()
        .mockRejectedValueOnce(new Error("queue unavailable"))
        .mockResolvedValueOnce({ jobId: "retry-after-rejection", watch: async function* () {
          yield { type: "settled", outcome: "discarded", error: new Error("test discard") };
        } })
    };
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      const retryEditor = document.getElementById("retryPromptEditor") as HTMLTextAreaElement;
      retryEditor.select = () => undefined;
      document.getElementById("btnRetry")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const retryDialog = document.getElementById("retryPromptDialog") as HTMLDialogElement;
      const retryLength = document.getElementById("retryStoryLengthProfileOverride") as HTMLSelectElement;
      selectOption(retryLength, "brief");
      document.getElementById("btnRetryPromptSubmit")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      await vi.waitFor(() => expect((document.getElementById("generationProgress") as HTMLElement).classList.contains("hidden")).toBe(true), { timeout: 5_000 });
      expect(retryDialog.hasAttribute("open")).toBe(true);
      expect(retryLength.value).toBe("brief");
      expect(workflow.submit.mock.calls[0]).toEqual(["campaign-1", expect.objectContaining({
        operationKind: "replace_latest",
        request: expect.objectContaining({ storyLengthProfileOverride: "brief" })
      })]);

      document.getElementById("btnRetryPromptSubmit")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(workflow.submit.mock.calls[1]).toEqual(["campaign-1", expect.objectContaining({
        operationKind: "replace_latest",
        request: expect.objectContaining({ storyLengthProfileOverride: "brief" })
      })]);
      expect(retryDialog.hasAttribute("open")).toBe(false);
      expect(retryLength.value).toBe("");
      await vi.waitFor(() => expect((document.getElementById("generationProgress") as HTMLElement).classList.contains("hidden")).toBe(true), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses the campaign preference and preserves the draft while toggling multiple generated choices", async () => {
    const { document, window } = parseHTML(storyHtml);
    Object.defineProperty(window, "location", { value: { pathname: "/story/campaign-1" }, configurable: true });
    for (const dialog of document.querySelectorAll("dialog")) {
      (dialog as unknown as { showModal: () => void; close: () => void }).showModal = () => dialog.setAttribute("open", "");
      (dialog as unknown as { showModal: () => void; close: () => void }).close = () => dialog.removeAttribute("open");
    }
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("Element", window.Element);
    vi.stubGlobal("HTMLElement", window.HTMLElement);
    vi.stubGlobal("localStorage", { getItem: () => null, removeItem: () => undefined, setItem: () => undefined });
    (window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => undefined;

    try {
      const turns = [{
        id: "turn-1",
        turnNumber: 1,
        action: "Wait",
        narration: "The gate remains closed.",
        choices: ["Open the gate.", "Call for the keeper."]
      }];
      const start = storyModule.startStoryPlayer as (composition: unknown) => Promise<void>;
      const initialized = start({
        api: {
          session: { get: async () => ({ user: { settings: { continuousReading: false, autoSubmitTurnChoices: false, defaultTurnControlStyle: "flexible_action" } } }) },
          providers: { list: async () => ({ providers: [{ providerRole: "text" }] }) },
          generation: { syncStatus: async () => ({ campaign: { title: "Choice campaign", activeTurnNumber: 1, turnControlStyle: "flexible_scene" }, world: {}, turns: { turns } }) },
          campaigns: { state: async () => ({ activeTurnNumber: 1 }), turns: async () => ({ turns }) },
          meta: { get: async () => ({}) }
        },
        illustrations: { config: async () => ({ enabled: false, sourcePolicy: "off" }), segments: async () => ({ segments: [] }), imageJobs: async () => ({ jobs: [] }) },
        workflow: { resume: async () => null }
      });
      document.dispatchEvent(new window.Event("DOMContentLoaded"));
      await initialized;
      const input = document.getElementById("freeAction") as HTMLTextAreaElement;
      const choices = document.querySelectorAll<HTMLButtonElement>("#choiceArea .choice");
      input.value = "Keep watch.";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      expect(choices).toHaveLength(2);
      expect(choices[0]?.hasAttribute("disabled")).toBe(false);
      choices[0]?.dispatchEvent(new window.Event("click", { bubbles: true }));
      choices[1]?.dispatchEvent(new window.Event("click", { bubbles: true }));

      expect(input.value).toBe("Keep watch.\nOpen the gate.\nCall for the keeper.");
      expect(choices[0]?.getAttribute("aria-pressed")).toBe("true");
      expect(choices[1]?.getAttribute("aria-pressed")).toBe("true");

      choices[0]?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(input.value).toBe("Keep watch.\nCall for the keeper.");
      expect(choices[0]?.getAttribute("aria-pressed")).toBe("false");

      input.value = "A custom combined direction.";
      input.dispatchEvent(new window.Event("input", { bubbles: true }));
      expect(input.value).toBe("A custom combined direction.");
      expect(choices[1]?.getAttribute("aria-pressed")).toBe("false");
      const draftStatus = document.getElementById("autosaveStatus");
      await vi.waitFor(() => expect(draftStatus?.textContent).toBe("Draft not saved"), { timeout: 5_000 });

      choices[0]?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const clearButton = document.querySelector<HTMLButtonElement>("#btnClearTurnInput");
      if (!clearButton) throw new Error("Clear turn text button is required.");
      expect(clearButton.disabled).toBe(false);
      expect(draftStatus?.textContent).toBe("Draft saving");
      let focusedAfterClear = false;
      input.focus = () => { focusedAfterClear = true; };
      clearButton.dispatchEvent(new window.Event("click", { bubbles: true }));

      expect(draftStatus?.textContent).toBe("Draft saving");
      expect(input.value).toBe("");
      expect(document.getElementById("turnInputCount")?.textContent).toBe("0 / 12,000");
      expect(choices[0]?.getAttribute("aria-pressed")).toBe("false");
      expect(clearButton.disabled).toBe(true);
      expect(focusedAfterClear).toBe(true);
      await vi.waitFor(() => expect(draftStatus?.textContent).toBe("Draft not saved"), { timeout: 5_000 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("submits a Story Direction choice as scene without invoking the classifier", async () => {
    const { document, window } = parseHTML(storyHtml);
    Object.defineProperty(window, "location", { value: { pathname: "/story/campaign-story" }, configurable: true });
    for (const dialog of document.querySelectorAll("dialog")) {
      (dialog as unknown as { showModal: () => void; close: () => void }).showModal = () => dialog.setAttribute("open", "");
      (dialog as unknown as { showModal: () => void; close: () => void }).close = () => dialog.removeAttribute("open");
    }
    vi.stubGlobal("window", window);
    vi.stubGlobal("document", document);
    vi.stubGlobal("Element", window.Element);
    vi.stubGlobal("HTMLElement", window.HTMLElement);
    vi.stubGlobal("localStorage", { getItem: () => null, removeItem: () => undefined, setItem: () => undefined });
    (window.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => undefined;

    try {
      const turns = [{
        id: "turn-story",
        turnNumber: 1,
        action: "Wait",
        narration: "The gate remains closed.",
        choices: ["Open the gate."]
      }];
      const classifyTurnInput = vi.fn();
      const submissions: unknown[] = [];
      let watchFinished!: () => void;
      const watchCompletion = new Promise<void>((resolve) => { watchFinished = resolve; });
      const start = storyModule.startStoryPlayer as (composition: unknown) => Promise<void>;
      const initialized = start({
        api: {
          session: { get: async () => ({ user: { settings: { continuousReading: false, autoSubmitTurnChoices: true, defaultTurnControlStyle: "flexible_scene" } } }) },
          providers: { list: async () => ({ providers: [{ providerRole: "text" }] }) },
          generation: { syncStatus: async () => ({ campaign: { title: "Story campaign", activeTurnNumber: 1, turnControlStyle: "flexible_scene", storyLengthProfile: "standard" }, world: {}, turns: { turns } }) },
          campaigns: {
            state: async () => ({ activeTurnNumber: 1 }),
            turns: async () => ({ turns }),
            classifyTurnInput
          },
          meta: { get: async () => ({}) }
        },
        illustrations: { config: async () => ({ enabled: false, sourcePolicy: "off" }), segments: async () => ({ segments: [] }), imageJobs: async () => ({ jobs: [] }) },
        workflow: {
          resume: async () => null,
          submit: async (_campaignId: string, submission: unknown) => {
            submissions.push(submission);
            return { jobId: "job-1", watch: async function* () {
              try { yield { type: "settled", outcome: "discarded", error: new Error("test discard") }; }
              finally { watchFinished(); }
            } };
          }
        },
        pendingSubmissions: { clear: () => undefined },
        idFactory: { create: () => "idempotency-1" },
        clock: { now: () => 1_000 }
      });
      document.dispatchEvent(new window.Event("DOMContentLoaded"));
      await initialized;

      selectOption(document.getElementById("turnStoryLengthProfileOverride") as HTMLSelectElement, "extended");
      document.querySelector<HTMLButtonElement>("#choiceArea .choice")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(submissions).toHaveLength(1), { timeout: 5_000 });

      expect(document.getElementById("turnInputModeField")?.classList.contains("hidden")).toBe(true);
      expect(document.querySelector('[data-turn-input-mode="auto"]')).toBeNull();
      expect(document.getElementById("btnTakeAction")?.textContent).toContain("Continue story");
      expect(classifyTurnInput).not.toHaveBeenCalled();
      expect(submissions).toHaveLength(1);
      expect(submissions[0]).toMatchObject({
        request: {
          action: "Open the gate.",
          requestedInputMode: "scene",
          resolvedInputMode: "scene",
          inputModeSource: "generated_choice",
          storyLengthProfileOverride: "extended"
        }
      });
      await watchCompletion;
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });
      await vi.waitFor(() => expect(document.getElementById("autosaveStatus")?.textContent).toBe("Draft not saved"), { timeout: 5_000 });
      expect((document.getElementById("freeAction") as HTMLTextAreaElement).value).toBe("Open the gate.");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps Action campaigns selectable between Action and Story Direction without Auto", async () => {
    const workflow = { resume: async () => null, submit: vi.fn().mockResolvedValue({ jobId: "scene-choice", watch: async function* () { yield { type: "settled", outcome: "discarded", error: new Error("test discard") }; } }) };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 1),
        workflow,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: "campaign-1", title: "Action campaign", activeTurnNumber: 1, storyLengthProfile: "standard", turnControlStyle: "flexible_action" },
          world: {}, turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null }
        })
      });
      const scene = document.querySelector<HTMLInputElement>('[data-turn-input-mode="scene"]');
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      expect(scene?.disabled).toBe(false);
      expect(document.querySelector('[data-turn-input-mode="auto"]')).toBeNull();
      scene!.checked = true;
      scene!.dispatchEvent(new window.Event("change", { bubbles: true }));
      action.value = "Describe the next scene.";
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledOnce(), { timeout: 5_000 });
      await vi.waitFor(() => expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(false), { timeout: 5_000 });
      expect(workflow.submit).toHaveBeenCalledWith("campaign-1", expect.objectContaining({
        request: expect.objectContaining({ requestedInputMode: "scene", resolvedInputMode: "scene" })
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("locks action-only campaigns to Action even if a stale scene control change is dispatched", async () => {
    let watchFinished!: () => void;
    const watchCompletion = new Promise<void>((resolve) => { watchFinished = resolve; });
    const workflow = { resume: async () => null, submit: vi.fn().mockResolvedValue({ jobId: "action-lock", watch: async function* () {
      try { yield { type: "settled", outcome: "discarded", error: new Error("test discard") }; }
      finally { watchFinished(); }
    } }) };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 1), workflow,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: "campaign-1", title: "Action-only campaign", activeTurnNumber: 1, storyLengthProfile: "standard", turnControlStyle: "action_only" },
          world: {}, turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null }
        })
      });
      const scene = document.querySelector<HTMLInputElement>('[data-turn-input-mode="scene"]');
      expect(scene?.disabled).toBe(true);
      scene!.checked = true;
      scene!.dispatchEvent(new window.Event("change", { bubbles: true }));
      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Take the lantern.";
      action.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledOnce(), { timeout: 5_000 });
      expect(workflow.submit).toHaveBeenCalledWith("campaign-1", expect.objectContaining({
        request: expect.objectContaining({ requestedInputMode: "action", resolvedInputMode: "action" })
      }));
      await watchCompletion;
      await vi.waitFor(() => expect((document.getElementById("btnTakeAction") as HTMLButtonElement).disabled).toBe(false), { timeout: 5_000 });
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });
      expect(action.value).toBe("Take the lantern.");
    } finally {
      vi.unstubAllGlobals();
    }
  });


  it("orchestrates turn generation through the shared workflow with progress, recovery, and retry", () => {
    expect(storyScript).toContain('async function runGeneration(action, options = {})');
    expect(storyScript).toContain('idempotencyKey: options.idempotencyKey || composition.idFactory.create()');
    expect(storyScript).toContain('const conflict = await resumeActiveGenerationConflict(error, submissionCampaignId, composition.workflow);');
    expect(storyScript).toContain('toast(conflict.message)');
    expect(storyScript).toContain('run = conflict.run;');
    expect(storyScript).not.toContain('async function enqueueGenerationSubmission(submission)');
    expect(storyScript).toContain('function updateGenerationProgress(job)');
    expect(storyScript).toContain('async function resumePendingGeneration()');
    expect(storyScript).toContain('const run = await composition.workflow.resume(resumeScope.campaignId);');
    expect(storyScript).toContain('The original turn was preserved.');
    expect(storyScript).toContain('class="replacement-pending-banner"');
  });

  it("adopts bounded sync windows and requests older pages before exhausting history navigation", () => {
    expect(storyScript).toContain("historyNextCursor: null");
    expect(storyScript).toContain("async function loadOlderTurnPage()");
    expect(storyScript).toContain("apiClient.campaigns.turns(campaignId, { before: requestedCursor }");
    expect(storyScript).toContain("storyTurnWindowIsCurrent(campaignId, epoch, requestedCursor)");
    expect(storyScript).toContain("syncData.turns || await apiClient.campaigns.turns(campaignId)");
  });

  it("delegates monitoring and durable pending submissions to the injected workflow", () => {
    expect(storyScript).toContain("composition.workflow.submit");
    expect(storyScript).toContain("composition.workflow.resume");
    expect(storyScript).toContain("presentGenerationEvents(events");
    expect(storyScript).not.toContain("new EventSource(");
    expect(storyScript).not.toContain("localStorage.setItem(key");
    expect(storyScript).not.toContain("/campaigns/${state.campaignId}/export");
  });

  it("shows the cancellation control only while a durable generation job is active", () => {
    const { document } = parseHTML('<div class="turn-streaming-header"></div>');
    const header = document.querySelector(".turn-streaming-header");
    if (!header) throw new Error("Streaming header is required.");
    const state = { generationDisplayActive: true, generationJobId: null as string | null };

    syncCancelGenerationButton(header, state);
    expect(header.querySelector('[data-action="cancel-generation"]')).toBeNull();

    state.generationJobId = "job-1";
    syncCancelGenerationButton(header, state);
    expect(header.querySelector('[data-action="cancel-generation"]')?.textContent).toBe("Cancel generation");

    state.generationDisplayActive = false;
    syncCancelGenerationButton(header, state);
    expect(header.querySelector('[data-action="cancel-generation"]')).toBeNull();
  });

  it("waits for durable cancellation before aborting monitoring and reloading campaign state", async () => {
    const { document } = parseHTML('<button data-action="cancel-generation">Cancel generation</button>');
    const button = document.querySelector("button") as HTMLButtonElement | null;
    if (!button) throw new Error("Cancellation button is required.");
    const state = {
      campaignId: "campaign-1",
      generationDisplayActive: true,
      generationJobId: "job-1",
      pendingGeneration: { id: "job-1" },
      cancellationConfirmed: false
    };
    const events: string[] = [];

    await cancelGeneration({
      state,
      getCancelButton: () => button,
      requestCancellation: async (jobId: string) => { events.push(`request:${jobId}`); },
      clearPendingSubmission: () => { events.push("clear-pending"); },
      restoreGenerationDisplay: () => { events.push("restore-display"); },
      abortLocalMonitoring: () => { events.push("abort-monitoring"); },
      reloadCampaign: async (campaignId: string) => { events.push(`reload:${campaignId}`); },
      recordObservation: () => { events.push("observation"); },
      toast: () => { events.push("toast"); },
      showBusy: () => { events.push("busy"); }
    });

    expect(events).toEqual([
      "busy",
      "request:job-1",
      "clear-pending",
      "abort-monitoring",
      "restore-display",
      "reload:campaign-1",
      "toast"
    ]);
    expect(state.pendingGeneration).toBeNull();
    expect(state.cancellationConfirmed).toBe(true);
  });

  it("preserves monitoring and re-enables cancellation after durable cancellation fails", async () => {
    const { document } = parseHTML('<button data-action="cancel-generation">Cancel generation</button>');
    const button = document.querySelector("button") as HTMLButtonElement | null;
    if (!button) throw new Error("Cancellation button is required.");
    const pendingGeneration = { id: "job-1" };
    const state = {
      campaignId: "campaign-1",
      generationDisplayActive: true,
      generationJobId: "job-1",
      pendingGeneration,
      cancellationConfirmed: false
    };
    const events: string[] = [];

    await cancelGeneration({
      state,
      getCancelButton: () => button,
      requestCancellation: async () => { throw new Error("Still generating"); },
      clearPendingSubmission: () => { events.push("clear-pending"); },
      restoreGenerationDisplay: () => { events.push("restore-display"); },
      abortLocalMonitoring: () => { events.push("abort-monitoring"); },
      reloadCampaign: async () => { events.push("reload"); },
      recordObservation: () => { events.push("observation"); },
      toast: (message: string) => { events.push(message); },
      showBusy: () => { events.push("busy"); }
    });

    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Cancel generation");
    expect(state.pendingGeneration).toBe(pendingGeneration);
    expect(state.generationDisplayActive).toBe(true);
    expect(events).toEqual(["busy", "observation", "Could not cancel generation: Still generating"]);
  });

  it("reloads authoritative state when remote monitoring reports cancellation", async () => {
    const state = {
      campaignId: "campaign-1",
      generationDisplayActive: true,
      generationJobId: "job-1",
      pendingGeneration: { id: "job-1" }
    };
    const events: string[] = [];

    const cancellation = await reconcileRemoteGenerationCancellation({
      state,
      clearPendingSubmission: () => { events.push("clear-pending"); },
      restoreGenerationDisplay: () => { events.push("restore-display"); },
      reloadCampaign: async (campaignId: string) => { events.push(`reload:${campaignId}`); },
      toast: (message: string) => { events.push(message); }
    });

    expect(cancellation.name).toBe("AbortError");
    expect(state.pendingGeneration).toBeNull();
    expect(events).toEqual(["clear-pending", "restore-display", "reload:campaign-1"]);
  });

  it("ignores an accepted completion when the same campaign reloads during draft cleanup", async () => {
    const finalizeStart = storyScript.indexOf("async function finalizeCompletedGeneration(result)");
    const finalizeEnd = storyScript.indexOf("\nfunction restoreViewportAfterRender", finalizeStart);
    const finalizeSource = storyScript.slice(finalizeStart, finalizeEnd);
    const draftCleanup = deferred<void>();
    const calls: string[] = [];
    let epoch = 7;
    const context = createContext({
      activityActivationEpoch: epoch,
      campaignLoadSequence: 12,
      activityScope: () => ({ campaignId: "campaign-1", epoch }),
      activityScopeCurrent: (scope: { campaignId: string; epoch: number }) => scope.campaignId === "campaign-1" && scope.epoch === epoch,
      state: {
        campaignId: "campaign-1",
        retainedAppendDraft: { text: "keep this draft" },
        pendingGeneration: { id: "generation-1" },
        streamingAutoFollow: true
      },
      clearAcceptedActionDraft: vi.fn(() => draftCleanup.promise),
      setStorySyncStatus: vi.fn(() => calls.push("sync-status")),
      activity: { setJobActive: vi.fn(() => calls.push("job-inactive")), refresh: vi.fn() },
      $: () => null,
      window: { scrollX: 0, scrollY: 0 },
      clearPendingSubmission: vi.fn(() => calls.push("clear-pending")),
      composition: { failedTurnPrompts: { clear: vi.fn(() => calls.push("clear-failed-prompt")) } },
      hideGenerationRecovery: vi.fn(() => calls.push("hide-recovery")),
      commitGenerationDisplay: vi.fn(() => calls.push("commit-display")),
      replaceStreamingPreviewWithAcceptedTurn: vi.fn(() => { calls.push("replace-scene"); return true; }),
      clearStreamingPreview: vi.fn(() => calls.push("clear-preview")),
      loadCampaign: vi.fn(() => calls.push("load-campaign")),
      reconcileCompletedGeneration: vi.fn(() => calls.push("reconcile")),
      restoreActionDraftForCampaign: vi.fn(() => calls.push("restore-draft")),
      restoreViewportAfterRender: vi.fn(() => calls.push("restore-viewport")),
      pollImageJobs: vi.fn(() => calls.push("poll-images")),
      pollIllustrationResolution: vi.fn(() => Promise.resolve())
    });
    const finalizeCompletedGeneration = runInContext(`(${finalizeSource})`, context) as (result: Record<string, unknown>) => Promise<void>;
    const finalization = finalizeCompletedGeneration({
      id: "generation-1",
      campaignId: "campaign-1",
      action: "Open the gate",
      operationKind: "append",
      expectedTurnNumber: 2,
      resultTurnId: "turn-2",
      turnNumber: 2
    });

    expect(context.clearAcceptedActionDraft).toHaveBeenCalledOnce();
    epoch += 1;
    context.activityActivationEpoch = epoch;
    context.campaignLoadSequence = 13;
    draftCleanup.resolve();
    await finalization;

    expect(calls).toEqual([]);
    expect(context.state).toMatchObject({
      campaignId: "campaign-1",
      retainedAppendDraft: { text: "keep this draft" },
      pendingGeneration: { id: "generation-1" }
    });
    expect(context.clearPendingSubmission).not.toHaveBeenCalled();
    expect(context.hideGenerationRecovery).not.toHaveBeenCalled();
    expect(context.commitGenerationDisplay).not.toHaveBeenCalled();
    expect(context.replaceStreamingPreviewWithAcceptedTurn).not.toHaveBeenCalled();
    expect(context.clearStreamingPreview).not.toHaveBeenCalled();
    expect(context.loadCampaign).not.toHaveBeenCalled();
  });

  it("does not restore the old viewport after a fallback reload is superseded", async () => {
    const finalizeStart = storyScript.indexOf("async function finalizeCompletedGeneration(result)");
    const finalizeEnd = storyScript.indexOf("\nfunction restoreViewportAfterRender", finalizeStart);
    const finalizeSource = storyScript.slice(finalizeStart, finalizeEnd);
    const reload = deferred<boolean>();
    const calls: string[] = [];
    let epoch = 4;
    const context = createContext({
      campaignLoadSequence: 21,
      activityScope: () => ({ campaignId: "campaign-1", epoch }),
      activityScopeCurrent: (scope: { campaignId: string; epoch: number }) => scope.campaignId === "campaign-1" && scope.epoch === epoch,
      state: { campaignId: "campaign-1", streamingAutoFollow: false },
      clearAcceptedActionDraft: vi.fn().mockResolvedValue(undefined),
      setStorySyncStatus: vi.fn(),
      activity: { setJobActive: vi.fn(), refresh: vi.fn() },
      $: () => ({ id: "streaming-preview" }),
      window: { scrollX: 15, scrollY: 640 },
      clearPendingSubmission: vi.fn(),
      composition: { failedTurnPrompts: { clear: vi.fn() } },
      hideGenerationRecovery: vi.fn(),
      commitGenerationDisplay: vi.fn(),
      replaceStreamingPreviewWithAcceptedTurn: vi.fn(() => false),
      clearStreamingPreview: vi.fn(() => calls.push("clear-preview")),
      loadCampaign: vi.fn(() => { calls.push("load-campaign"); return reload.promise; }),
      restoreViewportAfterRender: vi.fn(() => calls.push("restore-viewport")),
      reconcileCompletedGeneration: vi.fn(),
      restoreActionDraftForCampaign: vi.fn(),
      pollImageJobs: vi.fn(),
      pollIllustrationResolution: vi.fn(() => Promise.resolve())
    });
    const finalizeCompletedGeneration = runInContext(`(${finalizeSource})`, context) as (result: Record<string, unknown>) => Promise<void>;
    const finalization = finalizeCompletedGeneration({
      id: "generation-2",
      campaignId: "campaign-1",
      action: "Open the gate",
      operationKind: "append",
      expectedTurnNumber: 2,
      resultTurnId: "turn-2",
      turnNumber: 2
    });

    await vi.waitFor(() => expect(context.loadCampaign).toHaveBeenCalledOnce());
    expect(context.loadCampaign).toHaveBeenCalledWith("campaign-1", { autoScroll: false });
    epoch += 1;
    context.campaignLoadSequence = 22;
    reload.resolve(true);
    await finalization;

    expect(calls).toEqual(["clear-preview", "load-campaign"]);
    expect(context.restoreViewportAfterRender).not.toHaveBeenCalled();
  });

  it("reconciles an accepted generation result without reloading the campaign view", () => {
    const finalizeStart = storyScript.indexOf("async function finalizeCompletedGeneration(result)");
    const finalizeEnd = storyScript.indexOf("\nasync function observeGenerationRun", finalizeStart);
    const finalize = storyScript.slice(finalizeStart, finalizeEnd);
    const reconcileStart = storyScript.indexOf("async function reconcileCompletedGeneration(result)");
    const reconcileEnd = storyScript.indexOf("\nasync function observeGenerationRun", reconcileStart);
    const reconcile = storyScript.slice(reconcileStart, reconcileEnd);

    expect(finalize).toContain("replaceStreamingPreviewWithAcceptedTurn(result, preserveViewport)");
    expect(finalize).toContain("await reconcileCompletedGeneration(result);");
    expect(finalize).toContain("if (!replaceStreamingPreviewWithAcceptedTurn(result, preserveViewport)) {");
    expect(finalize).toContain("const loading = loadCampaign(state.campaignId, { autoScroll: !preserveViewport });");
    expect(finalize).toContain("if (!await loading || !activityScopeCurrent(reloadScope) || campaignLoadSequence !== reloadSequence) return;");
    expect(reconcile).not.toContain("loadCampaign(");
  });

  it("renders streaming narration full-width in the same scene structure as a completed turn", () => {
    expect(storyScript).toContain('card.className = "scene no-image turn-streaming-preview";');
    expect(storyScript).toContain('<div class="scene-narration">');
    expect(storyScript).toContain('<div class="turn-streaming-header">');
    expect(storyScript).toContain('<div class="turn-meta">');
    expect(storyCss).toContain('.turn-streaming-preview {\n  grid-template-columns: minmax(0, 1fr);');
    expect(storyCss).not.toContain('.turn-streaming-preview {\n  display: flex;');
  });

  it("hides ordinary turn input during generation while retaining a saved review's controls", () => {
    expect(storyScript).toContain("function beginGenerationDisplay(action, { preserveAcceptedScene = false } = {})");
    expect(storyScript).toContain("function restoreGenerationDisplay()");
    expect(storyScript).toContain("function commitGenerationDisplay(removeStreamingPreview = true)");
    expect(storyScript).toContain("function renderTurnInput()");
    expect(storyScript).toContain('const recoveryVisible = Boolean($("generationRecoveryPanel") && !$("generationRecoveryPanel").classList.contains("hidden"));');
    expect(storyScript).toContain('const shouldShowInput = (!state.generationDisplayActive || recoveryVisible) && isLatest;');
    expect(storyScript).toContain('inputPanel.classList.toggle("hidden", !shouldShowInput);');
    expect(storyScript).toContain("container.replaceChildren();");
    expect(storyScript).toContain("beginGenerationDisplay(action);");
    expect(storyScript).toContain("restoreGenerationDisplay();");
    expect(storyScript).toContain("commitGenerationDisplay(false);");
    expect(storyScript).toContain("if (!replaceStreamingPreviewWithAcceptedTurn(result, preserveViewport)) {");
    expect(storyScript).toContain("state.generationDisplayActive");
  });

  it("pauses streaming auto-follow after manual scrolling and allows explicit resume", () => {
    expect(storyScript).toContain("streamingAutoFollow: true");
    expect(storyScript).toContain('window.addEventListener("wheel", pauseStreamingAutoFollow');
    expect(storyScript).toContain('window.addEventListener("touchmove", pauseStreamingAutoFollow');
    expect(storyScript).toContain('window.addEventListener("scroll", () => {');
    expect(storyScript).toContain("streamingExpectedScrollY");
    expect(storyScript).toContain('function pauseStreamingAutoFollow()');
    expect(storyScript).toContain('onFollow: () => {');
    expect(storyScript).toContain('if (state.streamingAutoFollow && isCurrentStoryStreamIdentity(identity)) followStreamingPreview();');
    expect(storyScript).toContain('data-action="follow-stream"');
    expect(storyScript).not.toContain("  scrollToView();\n}\n\nfunction clearStreamingPreview");
    expect(storyCss).toContain(".streaming-follow-button {");
  });

  it("preserves a manually positioned viewport when streaming becomes an accepted turn", () => {
    expect(storyScript).toContain("async function loadCampaign(campaignId, options = {})");
    expect(storyScript).toContain("function renderAllScenes(options = {})");
    expect(storyScript).toContain("if (options.autoScroll !== false) scrollToView();");
    expect(storyScript).toContain("async function finalizeCompletedGeneration(result)");
    expect(storyScript).toContain('const preserveViewport = Boolean($("streamingPreviewCard")) && !state.streamingAutoFollow;');
    expect(storyScript).toContain("if (!replaceStreamingPreviewWithAcceptedTurn(result, preserveViewport)) {");
    expect(storyScript).toContain('const loading = loadCampaign(state.campaignId, { autoScroll: !preserveViewport });');
    expect(storyScript).toContain('if (!await loading || !activityScopeCurrent(reloadScope) || campaignLoadSequence !== reloadSequence) return;');
    expect(storyScript).toContain("function restoreViewportAfterRender(viewport)");
    expect(storyScript).toContain("window.requestAnimationFrame(() => {");
    expect(storyScript).toContain('window.scrollTo({ ...viewport, behavior: "auto" });');
    expect(storyScript).toContain('onCompleted: (result) => {');
    expect(storyScript).toContain('if (!currentMonitor()) return;');
    expect(storyScript).toContain('flushStoryStreamNarration(streamIdentity);');
    expect(storyScript).toContain('return finalizeCompletedGeneration(result);');
    expect(storyScript).toContain('await finalizeCompletedGeneration(result);');
  });

  it("restores the manually positioned viewport after a completed turn replaces the stream", async () => {
    let completeGeneration!: () => void;
    const completion = new Promise<void>((resolve) => { completeGeneration = resolve; });
    let watchFinished!: () => void;
    const watchCompletion = new Promise<void>((resolve) => { watchFinished = resolve; });
    const reconciliation = deferred<Record<string, unknown>>();
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null }
      })
      .mockImplementationOnce(() => reconciliation.promise);
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockResolvedValue({
        jobId: "generation-2",
        async *watch() {
          try {
            yield { type: "narration", text: "Streaming narration." };
            await completion;
            yield {
              type: "settled",
              outcome: "completed",
              result: {
                id: "turn-2",
                resultTurnId: "turn-2",
                campaignId: "campaign-1",
                expectedTurnNumber: 2,
                turnNumber: 2,
                action: "Inspect the ruins",
                narration: "The ruins answer with a distant bell."
              }
            };
          } finally {
            watchFinished();
          }
        }
      })
    };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 1),
        workflow,
        syncStatus
      });
      let scrollLeft = 24;
      let scrollTop = 480;
      const scrollTo = vi.fn(({ left, top }: { left: number; top: number }) => {
        scrollLeft = left;
        scrollTop = top;
      });
      Object.defineProperties(window, {
        scrollX: { configurable: true, get: () => scrollLeft },
        scrollY: { configurable: true, get: () => scrollTop },
        requestAnimationFrame: { configurable: true, value: (callback: FrameRequestCallback) => {
          callback(0);
          return 1;
        } },
        scrollTo: { configurable: true, value: scrollTo }
      });

      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Inspect the ruins";
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById("streamingPreviewCard")).not.toBeNull(), { timeout: 5_000 });

      const preview = document.getElementById("streamingPreviewCard") as HTMLElement | null;
      if (!preview) throw new Error("Streaming preview is required.");
      const replaceWith = preview.replaceWith.bind(preview);
      preview.replaceWith = (...nodes: (string | Node)[]) => {
        scrollTop = 0;
        replaceWith(...nodes);
      };
      window.dispatchEvent(new window.Event("wheel"));
      completeGeneration();
      await vi.waitFor(() => expect(syncStatus).toHaveBeenCalledTimes(2), { timeout: 5_000 });
      expect(document.getElementById("scene-2")).not.toBeNull();
      expect(document.getElementById("storySyncStatus")?.textContent).toBe("Story syncing");
      reconciliation.resolve({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 2, storyLengthProfile: "standard" },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(1, 2), nextCursor: null }
      });
      await watchCompletion;
      await vi.waitFor(() => expect(document.getElementById("storySyncStatus")?.textContent).toBe("Story synced"), { timeout: 5_000 });
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });

      expect(document.getElementById("scene-2")).not.toBeNull();
      expect(scrollTo).toHaveBeenCalledWith({ left: 24, top: 480, behavior: "auto" });
      expect(scrollLeft).toBe(24);
      expect(scrollTop).toBe(480);
      expect(syncStatus).toHaveBeenCalledTimes(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders the latest cumulative snapshot per frame and flushes the pending snapshot before terminal cleanup", async () => {
    let allowFinalSnapshot!: () => void;
    const finalSnapshotGate = new Promise<void>(resolve => { allowFinalSnapshot = resolve; });
    let allowTerminal!: () => void;
    const terminalGate = new Promise<void>(resolve => { allowTerminal = resolve; });
    let secondSnapshotProcessed!: () => void;
    const secondSnapshot = new Promise<void>(resolve => { secondSnapshotProcessed = resolve; });
    let finalSnapshotProcessed!: () => void;
    const finalSnapshot = new Promise<void>(resolve => { finalSnapshotProcessed = resolve; });
    let watchFinished!: () => void;
    const watchCompletion = new Promise<void>(resolve => { watchFinished = resolve; });
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockResolvedValue({
        jobId: "batched-stream-job",
        async *watch() {
          try {
            yield { type: "narration" as const, text: "First cumulative snapshot." };
            yield { type: "narration" as const, text: "Latest cumulative snapshot." };
            secondSnapshotProcessed();
            await finalSnapshotGate;
            yield { type: "narration" as const, text: "Terminal pending snapshot." };
            finalSnapshotProcessed();
            await terminalGate;
            yield { type: "settled" as const, outcome: "failed" as const, error: new Error("provider stopped") };
          } finally {
            watchFinished();
          }
        }
      })
    };

    let testDocument: Document | null = null;
    try {
      const { document, window } = await bootLegacyStory({ turns: makeTurns(1, 1), workflow });
      testDocument = document;
      let nextFrameId = 0;
      const callbacks = new Map<number, FrameRequestCallback>();
      const requestFrame = vi.fn((callback: FrameRequestCallback) => {
        nextFrameId += 1;
        callbacks.set(nextFrameId, callback);
        return nextFrameId;
      });
      const cancelFrame = vi.fn();
      const scrollIntoView = vi.fn();
      Object.defineProperties(window, {
        requestAnimationFrame: { configurable: true, value: requestFrame },
        cancelAnimationFrame: { configurable: true, value: cancelFrame }
      });
      Object.defineProperty(window.HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });

      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Wait for the station bell.";
      action.dispatchEvent(new window.Event("input", { bubbles: true }));
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await secondSnapshot;

      expect(requestFrame).toHaveBeenCalledTimes(1);
      const narration = document.querySelector("#streamingPreviewCard .streaming-narration");
      expect(narration?.textContent).not.toContain("Latest cumulative snapshot.");
      callbacks.get(1)?.(0);
      expect(narration?.textContent).toContain("Latest cumulative snapshot.");
      expect(narration?.textContent).not.toContain("First cumulative snapshot.");
      expect(scrollIntoView).toHaveBeenCalledTimes(2);

      scrollIntoView.mockClear();
      window.dispatchEvent(new window.Event("wheel"));
      allowFinalSnapshot();
      await finalSnapshot;
      expect(requestFrame).toHaveBeenCalledTimes(2);
      expect(narration?.textContent).not.toContain("Terminal pending snapshot.");
      const preview = document.getElementById("streamingPreviewCard") as HTMLElement | null;
      if (!preview) throw new Error("Streaming preview is required until the terminal event settles.");
      let narrationAtRemoval = "";
      const remove = preview.remove.bind(preview);
      preview.remove = () => {
        narrationAtRemoval = preview.querySelector(".streaming-narration")?.textContent || "";
        remove();
      };

      allowTerminal();
      await watchCompletion;
      await vi.waitFor(() => expect(document.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });

      expect(narrationAtRemoval).toContain("Terminal pending snapshot.");
      expect(cancelFrame).toHaveBeenCalledWith(2);
      expect(scrollIntoView).not.toHaveBeenCalled();
      callbacks.get(2)?.(0);
      expect(document.getElementById("streamingPreviewCard")).toBeNull();
      expect(workflow.submit).toHaveBeenCalledOnce();
    } finally {
      allowFinalSnapshot();
      allowTerminal();
      await watchCompletion;
      if (testDocument) {
        await vi.waitFor(() => expect(testDocument?.getElementById("generationProgress")?.classList.contains("hidden")).toBe(true), { timeout: 5_000 });
      }
      vi.unstubAllGlobals();
    }
  });

  it("provides history navigation with view mode toggling, undo, retry, and branch/reset handling", () => {
    expect(storyScript).toContain('function goToPrevious()');
    expect(storyScript).toContain('function goToNext()');
    expect(storyScript).toContain('async function undoLatest()');
    expect(storyScript).toContain('apiClient.campaigns.rewind(state.campaignId');
    expect(storyScript).toContain('import { branchCampaignFromTurn } from "./story-routing.js";');
    expect(storyScript).not.toContain('history-branch-btn');
    expect(storyScript).not.toContain('history-state-btn');
    expect(storyScript).not.toContain('history-jump-btn');
    expect(storyHtml).toContain('Restart / Branch from Here…');
    expect(storyScript).toContain('async function retryLatest()');
    expect(storyScript).toContain('function openRetryPromptDialog(originalPrompt)');
    expect(storyScript).toContain('async function executeRetryWithPrompt(submittedPromptText)');
    expect(storyScript).toContain('expectedCurrentTurnNumber: currentTurnNumber');
    expect(storyScript).toContain('await runGeneration(action, {');
    expect(storyScript).not.toContain('confirm("Retry the last turn? The current outcome will be replaced.")');
    expect(storyScript).toContain('branchDlg.addEventListener("close"');
    expect(storyScript).toContain('await branchCampaignFromTurn(state.campaignId, branchDlg._targetTurnNumber, apiClient.campaigns.branch);');
    expect(storyScript).toContain('function openTurnHistoryModal()');
    expect(storyScript).toContain('el.addEventListener("click", openTurnHistoryModal);');
    expect(storyScript).toContain("await ensureCompleteTurnHistory();");
    expect(storyScript).toContain("async function printStory()");
    expect(storyScript).toContain("loadCompleteStoryHistory({");
    expect(storyHtml).toContain('id="turnHistoryLoadStatus"');
  });

  it("uses authoritative turn numbers for persistent view and History selection", () => {
    expect(storyScript).toContain("viewTurnNumber: null");
    expect(storyScript).toContain("historySelectedTurnNumber: null");
    expect(storyScript).toContain("function viewedTurnIndex()");
    expect(storyScript).toContain("turnIndexForNumber(state.turns, state.viewTurnNumber)");
    expect(storyScript).toContain("function navigateToTurn(turnNumber)");
    expect(storyScript).toContain("promptBranchOrReset(state.historySelectedTurnNumber)");
    expect(storyScript).not.toContain("viewIndex:");
    expect(storyScript).not.toContain("historySelectedIndex:");
  });

  it("never derives a user-visible turn label from an array index", () => {
    expect(storyScript).toContain('sceneDiv.id = `scene-${turn.turnNumber}`;');
    expect(storyScript).toContain("sceneDiv.dataset.turnNumber = turn.turnNumber;");
    expect(storyScript).toContain('<span class="pill">Turn ${turn.turnNumber}</span>');
    expect(storyScript).toContain('turnLabel.textContent = `Turn ${turn.turnNumber}`;');
    expect(storyScript).toContain('<h2>Turn ${turn.turnNumber}${action}</h2>');
    expect(storyScript).not.toMatch(/Turn \$\{(?:index|turnIndex) \+ 1\}/u);
    expect(storyScript).not.toMatch(/turn=\$\{turnIndex \+ 1\}/u);
  });

  it("selects accessible history cards and routes footer actions to the selected turn", () => {
    expect(storyHtml).toContain('id="btnTurnHistoryInspect"');
    expect(storyHtml).toContain('id="btnTurnHistoryJump"');
    expect(storyHtml).toContain('id="btnTurnHistoryBranch"');
    expect(storyHtml).toContain('class="row wrap dialog-actions history-dialog-actions"');
    expect(storyScript).toContain('state.historySelectedTurnNumber = null;');
    expect(storyHtml).toContain('id="btnTurnHistoryOlder"');
    expect(storyHtml).toContain('id="btnTurnHistoryNewer"');
    expect(storyHtml).toContain('id="btnTurnHistoryPreviousTurn"');
    expect(storyScript).toContain('card.type = "button";');
    expect(storyScript).toContain('card.setAttribute("aria-pressed", String(selected));');
    expect(storyScript).toContain('card.addEventListener("click", () => selectHistoryTurn(Number(turn.turnNumber)));');
    expect(storyScript).toContain('card.classList.toggle("selected", selected);');
    expect(storyScript).toContain('if (btnTurnHistoryInspect) btnTurnHistoryInspect.addEventListener("click"');
    expect(storyScript).toContain('inspectBtn.disabled = !hasSelection;');
    expect(storyScript).toContain('jumpBtn.disabled = !hasSelection;');
    expect(storyScript).toContain('branchBtn.classList.toggle("hidden", !hasSelection || state.historySelectedTurnNumber >= state.campaign?.activeTurnNumber);');
    expect(storyScript).toContain('navigateToTurn(turnNumber);');
    expect(storyScript).toContain('promptBranchOrReset(state.historySelectedTurnNumber);');
    expect(storyCss).toContain('.history-card.selected, .history-card[aria-pressed="true"]');
  });

  it("manages the enabled illustration rail, prompt editing, polling, and generation activity", () => {
    expect(storyScript).toContain('function pollImageJobs({ initialSegments = null } = {})');
    expect(storyScript).toContain('function renderSceneImageJob(job)');
    expect(storyScript).not.toContain("function recordImageJobActivity");
    expect(storyScript).toContain("void activity?.refresh();");
    expect(storyScript).toContain('observeActivity("browser.illustration_command_failed"');
    expect(storyScript).not.toContain("recordActivity(");
    expect(storyScript).toContain('["queued", "generating", "provider_pending", "downloading"]');
    expect(storyScript).toContain('aria-label", `Illustration generation progress');
    expect(storyScript).toContain('illustrationApi.imageJobs(poll.campaignId)');
    expect(storyScript).toContain('illustrationApi.config(campaignId)');
    expect(storyScript).toContain('state.illustrationConfig?.sourcePolicy !== "off"');
    expect(storyScript).toContain('function openImagePromptEditor(turnId)');
    expect(storyScript).not.toContain('async function regenerateIllustration(turnId, prompt)');
    expect(storyScript).not.toContain('/turns/${turnId}/illustrations');
    expect(storyScript).toContain('data-action="edit-segment-image-prompt"');
    expect(storyScript).toContain('data-action="regenerate-segment-image"');
    expect(storyScript).toContain('data-action="why-segment-image"');
    expect(storyScript).not.toContain('class="segment-image-more"');
    expect(storyScript).toContain('aria-label="Preview or edit this image prompt"');
    expect(storyScript).toContain('aria-label="Regenerate only this image"');
    expect(storyScript).not.toContain('aria-label="More image controls"');
    expect(storyCss).toContain(".segment-image-icon { width: 44px;");
    expect(storyScript).toContain("function openSegmentImagePromptEditor(segmentId, variantIndex)");
    expect(storyScript).toContain("async function regenerateSegmentImage(segmentId, variantIndex, prompt)");
    expect(storyScript).toContain("function whySegmentImage(segmentId, variantIndex)");
    expect(storyScript).not.toContain("async function removeSegmentImage(segmentId, variantIndex)");
    expect(storyScript).toContain('illustrationApi.regenerateSegmentImage(segmentId');
    expect(storyScript).toContain("const isCurrentTurn = Number(turn.turnNumber) === Number(state.campaign?.activeTurnNumber);");
    expect(storyHtml).toContain('id="imagePromptDialogTitle"');
    expect(storyScript).toContain('async function pollIllustrationResolution(turnId, observationScope = activityScope())');
    expect(storyScript).not.toContain("function installIllustrationSegmentObserver()");
    expect(storyScript).toContain("function segmentIllustrationMarkup(turn, turnIndex, segment, segmentCount)");
    expect(storyScript).toContain('class="segment-illustration-sticky"');
    expect(storyScript).toContain('class="segment-illustration-content" data-segment-id=');
    expect(storyScript).toContain('data-action="generate-turn-segments"');
    expect(storyScript).toContain('data-action="rebuild-turn-segments"');
    expect(storyScript).toContain('data-action="previous-segment-image"');
    expect(storyScript).toContain('data-action="next-segment-image"');
    expect(storyCss).toContain(".narration-segment {");
    expect(storyCss).toContain(".segment-illustration-sticky { position: sticky; top: 76px; }");
    expect(storyCss).toContain(".segment-illustration-card > .image-wrap {");
    expect(storyCss).toContain(".segment-illustration-card > .image-wrap.image-wrap-has-controls { padding-top: 64px; }");
    expect(storyScript).toContain('statusContainer.insertBefore(status, metadata)');
    expect(storyCss).toContain(".layout.has-segmented-illustrations .story-shell");
    expect(storyCss).toContain("overflow: clip;");
    expect(storyCss).toContain(".illustration-carousel {");
  });

  it("edits authoritative current state while keeping history inspection under the Turn Pill", () => {
    expect(storyScript).toContain('async function openEditState()');
    expect(storyScript).toContain('function switchEditStateTab(tabName)');
    expect(storyScript).toContain('async function saveEditState()');
    expect(storyScript).toContain('apiClient.campaigns.state(state.campaignId, turnNumber)');
    expect(storyScript).toContain('async function inspectTurnState(turnNumber)');
    expect(storyHtml).toContain('id="scratchpadEditor"');
    expect(storyHtml).toContain('id="turnHistoryStatePanel"');
    expect(storyHtml).not.toContain('id="tab-history"');
    expect(storyScript).toContain('const btnSaveEditState = $("btnSaveEditState") || $("btnSaveScratch");');
  });

  it("loads current continuity without a viewed-turn argument while reading an older turn", async () => {
    const currentState = {
      campaignId: "campaign-1",
      activeTurnNumber: 2,
      viewedTurnNumber: 2,
      isCurrent: true,
      revision: 4,
      continuitySummary: "Current summary.",
      scratchpad: "Current scratchpad.",
      openThreads: ["Find the keeper."],
      canonicalFacts: [{ id: "00000000-0000-4000-8000-000000000001", content: "The keeper is alive." }],
      trackers: [],
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    const fetchCampaignState = vi.fn().mockResolvedValue(currentState);
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 2),
        fetchCampaignState
      });

      document.getElementById("btnPrev")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnOpenEditState")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(fetchCampaignState).toHaveBeenLastCalledWith("campaign-1");
      expect((document.getElementById("editStateContinuitySummary") as HTMLTextAreaElement).value)
        .toBe("Current summary.");
      expect(document.getElementById("editStateMeta")?.textContent).toContain("turn 2");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a dirty Current State editor open when a tab click lands outside its post-layout bounds", async () => {
    const currentState = {
      campaignId: "campaign-1",
      activeTurnNumber: 2,
      viewedTurnNumber: 2,
      isCurrent: true,
      revision: 4,
      continuitySummary: "Current summary.",
      scratchpad: "Current scratchpad.",
      openThreads: [],
      canonicalFacts: [],
      trackers: [],
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 2),
        fetchCampaignState: vi.fn().mockResolvedValue(currentState)
      });
      const editStateDialog = document.getElementById("editStateDialog") as HTMLDialogElement | null;
      const summary = document.getElementById("editStateContinuitySummary") as HTMLTextAreaElement | null;
      const scratchpadTab = document.querySelector('#editStateDialog [data-tab="scratch"]');
      const discardChangesDialog = document.getElementById("discardChangesDialog") as HTMLDialogElement | null;
      if (!editStateDialog || !summary || !scratchpadTab || !discardChangesDialog) {
        throw new Error("Current State modal controls are required.");
      }

      document.getElementById("btnOpenEditState")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      summary.value = "Changed summary.";
      editStateDialog.getBoundingClientRect = () => ({
        left: 600,
        right: 800,
        top: 300,
        bottom: 700
      }) as DOMRect;

      const click = new window.Event("click", { bubbles: true });
      Object.defineProperties(click, {
        clientX: { value: 20 },
        clientY: { value: 20 }
      });
      scratchpadTab.dispatchEvent(click);

      expect(editStateDialog.hasAttribute("open")).toBe(true);
      expect(discardChangesDialog.hasAttribute("open")).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("Play Mode gating of stats, triggers and Game trackers", () => {
    const stored = {
      trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "Changes through dialogue." }],
      rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "Steady." }],
      eventTriggers: [{
        id: "lens-lit", label: "Lens lit", timing: "after", condition: "The lens is lit.",
        effect: "Reveal the sea road.", addTextAfter: true, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
      }],
      pendingEventTriggers: []
    };
    const currentState = {
      campaignId: "campaign-1", activeTurnNumber: 2, viewedTurnNumber: 2, isCurrent: true, revision: 4,
      continuitySummary: "Current summary.", scratchpad: "Current scratchpad.", openThreads: [], canonicalFacts: [], ...stored
    };
    const syncFor = (turnControlStyle: string) => vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Gated campaign", activeTurnNumber: 2, storyLengthProfile: "standard", turnControlStyle },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 2), nextCursor: null }
    });
    const openEditState = async (turnControlStyle: string) => {
      const updateCampaignState = vi.fn().mockResolvedValue({ ...currentState, revision: 5 });
      const booted = await bootLegacyStory({
        turns: makeTurns(1, 2), syncStatus: syncFor(turnControlStyle),
        fetchCampaignState: vi.fn().mockResolvedValue(currentState), updateCampaignState
      });
      booted.document.getElementById("btnOpenEditState")?.dispatchEvent(new booted.window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      return { ...booted, updateCampaignState };
    };

    it("hides the Game trackers and Mechanics tabs for a Storyteller campaign and saves the stored values unchanged", async () => {
      try {
        const { document, window, updateCampaignState } = await openEditState("flexible_scene");
        expect(document.getElementById("editStateTabTrackers")?.hasAttribute("hidden")).toBe(true);
        expect(document.getElementById("editStateTabMechanics")?.hasAttribute("hidden")).toBe(true);
        expect(document.getElementById("editStateTabOverview")?.hasAttribute("hidden")).toBe(false);
        const note = document.getElementById("editStateGameDataNote");
        expect(note?.hasAttribute("hidden")).toBe(false);
        expect(note?.textContent).toBe("Stats and Game trackers are kept but not used in Storyteller campaigns.");

        (document.getElementById("editStateContinuitySummary") as HTMLTextAreaElement).value = "Corrected summary.";
        document.getElementById("btnSaveEditState")?.dispatchEvent(new window.Event("click", { bubbles: true }));
        await vi.waitFor(() => expect(updateCampaignState).toHaveBeenCalled());
        const [, request] = updateCampaignState.mock.calls[0] as [string, Record<string, unknown>];
        expect(request.continuitySummary).toBe("Corrected summary.");
        expect(request.trackers).toEqual(stored.trackers);
        expect(request.rpgStats).toEqual(stored.rpgStats);
        expect(request.eventTriggers).toEqual(stored.eventTriggers);
        expect(request.pendingEventTriggers).toEqual(stored.pendingEventTriggers);
        await vi.waitFor(() => expect(document.getElementById("editStateDialog")?.hasAttribute("open")).toBe(false));
        await new Promise((resolve) => setTimeout(resolve, 0));
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("a Game campaign still shows Game trackers", async () => {
      try {
        const { document } = await openEditState("flexible_action");
        expect(document.getElementById("editStateTabTrackers")?.textContent).toBe("Game trackers");
        expect(document.getElementById("editStateTabTrackers")?.hasAttribute("hidden")).toBe(false);
        expect(document.getElementById("editStateTabMechanics")?.hasAttribute("hidden")).toBe(false);
        expect(document.getElementById("editStateGameDataNote")?.hasAttribute("hidden")).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("keeps the hidden attribute effective on the state editor's tabs and note", () => {
      expect(storyCss).toMatch(/#editStateDialog \[hidden\][^{]*\{\s*display:\s*none\s*!important;?\s*\}/);
      expect(storyHtml).toContain("Game trackers</button>");
    });

    it("the Storyteller state inspector omits Game trackers and says they are kept", () => {
      const { document } = parseHTML('<section id="panel"></section>');
      const panel = document.querySelector("#panel");
      renderCampaignStateInspector(panel, { isCurrent: false, viewedTurnNumber: 3, continuitySummary: "Earlier.", scratchpad: "", openThreads: [], canonicalFacts: [], ...stored }, { turnControlStyle: "flexible_scene" });
      expect(panel?.textContent).not.toContain("Trust");
      expect(panel?.textContent).not.toContain("Trackers");
      expect(panel?.textContent).toContain("Stats and Game trackers are kept but not used in Storyteller campaigns.");
    });

    it("the Game state inspector titles the list Game trackers", () => {
      const { document } = parseHTML('<section id="panel"></section>');
      const panel = document.querySelector("#panel");
      renderCampaignStateInspector(panel, { isCurrent: false, viewedTurnNumber: 3, continuitySummary: "Earlier.", scratchpad: "", openThreads: [], canonicalFacts: [], ...stored }, { turnControlStyle: "action_only" });
      expect(panel?.textContent).toContain("Game trackers");
      expect(panel?.textContent).toContain("Trust: wary");
    });

    it("a Storyteller save helper ignores editor trackers and repeats the stored values", async () => {
      const { document } = parseHTML(`
        <textarea id="summary">Summary.</textarea><div id="threads"></div><div id="facts"></div><textarea id="scratchpad">Notes.</textarea>`);
      const requests: unknown[] = [];
      await saveCampaignStateFromEditor(
        async (_id: string, value: unknown) => { requests.push(value); return currentState; },
        "campaign-1", currentState,
        { summary: document.querySelector("#summary"), threads: document.querySelector("#threads"), facts: document.querySelector("#facts"), scratchpad: document.querySelector("#scratchpad"), trackers: [], turnControlStyle: "flexible_scene" },
        () => undefined
      );
      expect(requests[0]).toMatchObject({ trackers: stored.trackers, rpgStats: stored.rpgStats, eventTriggers: stored.eventTriggers, pendingEventTriggers: [] });
    });
  });

  it("opens the discard confirmation for a dirty Current State modal backdrop click", async () => {
    const currentState = {
      campaignId: "campaign-1",
      activeTurnNumber: 2,
      viewedTurnNumber: 2,
      isCurrent: true,
      revision: 4,
      continuitySummary: "Current summary.",
      scratchpad: "Current scratchpad.",
      openThreads: [],
      canonicalFacts: [],
      trackers: [],
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(1, 2),
        fetchCampaignState: vi.fn().mockResolvedValue(currentState)
      });
      const editStateDialog = document.getElementById("editStateDialog") as HTMLDialogElement | null;
      const summary = document.getElementById("editStateContinuitySummary") as HTMLTextAreaElement | null;
      const discardChangesDialog = document.getElementById("discardChangesDialog") as HTMLDialogElement | null;
      if (!editStateDialog || !summary || !discardChangesDialog) {
        throw new Error("Current State modal controls are required.");
      }

      document.getElementById("btnOpenEditState")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      summary.value = "Changed summary.";
      editStateDialog.getBoundingClientRect = () => ({
        left: 600,
        right: 800,
        top: 300,
        bottom: 700
      }) as DOMRect;

      const click = new window.Event("click", { bubbles: true });
      Object.defineProperties(click, {
        clientX: { value: 20 },
        clientY: { value: 20 }
      });
      editStateDialog.dispatchEvent(click);

      expect(discardChangesDialog.hasAttribute("open")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("disables legacy current-state editing while a durable generation is pending", async () => {
    const currentState = {
      campaignId: "campaign-1",
      activeTurnNumber: 2,
      viewedTurnNumber: 2,
      isCurrent: true,
      revision: 4,
      continuitySummary: "Current summary.",
      scratchpad: "Current scratchpad.",
      openThreads: [],
      canonicalFacts: [],
      trackers: [],
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    const fetchCampaignState = vi.fn().mockResolvedValue(currentState);
    try {
      const { document } = await bootLegacyStory({
        turns: makeTurns(1, 2),
        fetchCampaignState,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 2, storyLengthProfile: "standard" },
          world: {},
          turns: { campaignId: "campaign-1", turns: makeTurns(1, 2), nextCursor: null },
          pendingGeneration: { id: "generation-1" }
        })
      });

      const edit = document.getElementById("btnOpenEditState") as HTMLButtonElement;
      const initialStateLoads = fetchCampaignState.mock.calls.length;
      expect(edit.disabled).toBe(true);
      edit.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchCampaignState).toHaveBeenCalledTimes(initialStateLoads);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("saves editor DOM values through the campaign-state API before applying the response", async () => {
    const { document } = parseHTML(`
      <dialog open id="editStateDialog"></dialog>
      <textarea id="summary">Corrected summary.</textarea>
      <div id="threads"><div class="state-editor-row"><textarea>Find the keeper.</textarea></div></div>
      <div id="facts"><div class="state-editor-row" data-item-id="00000000-0000-4000-8000-000000000001"><textarea>The lens is moon glass.</textarea></div></div>
      <textarea id="scratchpad">Private continuity.</textarea>
    `);
    const dialog = document.querySelector("#editStateDialog") as unknown as HTMLDialogElement | null;
    const summary = document.querySelector("#summary") as unknown as HTMLTextAreaElement | null;
    const threads = document.querySelector("#threads");
    const facts = document.querySelector("#facts");
    const scratchpad = document.querySelector("#scratchpad") as unknown as HTMLTextAreaElement | null;
    if (!dialog || !summary || !threads || !facts || !scratchpad) throw new Error("Editor controls are required.");
    dialog.close = () => dialog.removeAttribute("open");

    const runtimeState = {
      activeTurnNumber: 4,
      revision: 7,
      rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "" }],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    const response = { ...runtimeState, revision: 8 };
    const requests: Array<{ campaignId: string; value: unknown }> = [];
    let appliedState = runtimeState;

    await saveCampaignStateFromEditor(
      async (campaignId: string, value: unknown) => {
        requests.push({ campaignId, value });
        return response;
      },
      "campaign-id",
      runtimeState,
      { summary, threads, facts, scratchpad, trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "" }] },
      (savedState: typeof response) => {
        appliedState = savedState;
        dialog.close();
      }
    );

    expect(requests).toEqual([{
      campaignId: "campaign-id",
      value: {
          expectedTurnNumber: 4,
          expectedRevision: 7,
          effectiveTurnNumber: 4,
          continuitySummary: "Corrected summary.",
          openThreads: ["Find the keeper."],
          canonicalFacts: [{ id: "00000000-0000-4000-8000-000000000001", content: "The lens is moon glass." }],
          scratchpad: "Private continuity.",
          trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "" }],
          rpgStats: runtimeState.rpgStats,
          eventTriggers: [],
          pendingEventTriggers: []
      }
    }]);
    expect(appliedState).toBe(response);
    expect(dialog.hasAttribute("open")).toBe(false);
  });

  it("edits the latest completed response from Setup with the correction fences captured on open", async () => {
    const getTurnCorrection = vi.fn().mockResolvedValue({
      effectiveNarration: "Effective second narration",
      correctionRevision: 7
    });
    const correctTurnNarration = vi.fn().mockResolvedValue({
      effectiveNarration: "Corrected second narration",
      correctionRevision: 8,
      illustrationsMayBeStale: true
    });
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 2, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 2), nextCursor: null }
    });

    const { document, window } = await bootLegacyStory({
      turns: makeTurns(1, 2),
      syncStatus,
      getTurnCorrection,
      correctTurnNarration
    });
    try {
      const editButton = document.getElementById("btnOpenEditResponse") as HTMLButtonElement;
      const dialog = document.getElementById("editResponseDialog") as HTMLDialogElement;
      const editor = document.getElementById("responseEditor") as HTMLTextAreaElement;

      expect(editButton).not.toBeNull();
      expect(editButton.disabled).toBe(false);
      expect(document.getElementById("btnEditResponse")).toBeNull();

      editButton.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(getTurnCorrection).toHaveBeenCalledWith("campaign-1", "turn-2");
      expect(dialog.open).toBe(true);
      expect(editor.value).toBe("Effective second narration");

      editor.value = "Corrected second narration";
      document.getElementById("btnEditResponseSave")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(correctTurnNarration).toHaveBeenCalledWith("campaign-1", "turn-2", {
        narration: "Corrected second narration",
        expectedCorrectionRevision: 7,
        expectedActiveTurnNumber: 2,
        source: "user_edit"
      });
      expect(document.querySelector("#scene-2 .narration")?.textContent).toContain("Corrected second narration");
      expect(dialog.open).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps response correction unavailable without a completed turn or while generation is pending", async () => {
    const emptySyncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Empty campaign", activeTurnNumber: 0, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns: [], nextCursor: null }
    });
    const empty = await bootLegacyStory({
      turns: [],
      syncStatus: emptySyncStatus,
      workflow: { resume: async () => ({}) }
    });
    try {
      expect((empty.document.getElementById("btnOpenEditResponse") as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }

    const pendingSyncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
      world: {},
      pendingGeneration: { id: "generation-1", status: "generating" },
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null }
    });
    const pending = await bootLegacyStory({ turns: makeTurns(1, 1), syncStatus: pendingSyncStatus });
    try {
      expect((pending.document.getElementById("btnOpenEditResponse") as HTMLButtonElement).disabled).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shows corrected narration and retains existing illustration controls when segment prose is stale", async () => {
    const turns = makeTurns(1, 1).map((turn) => ({
      ...turn,
      narration: "Silver rain patters across the observatory dome."
    }));
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 1, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns, nextCursor: null }
    });
    const { document } = await bootLegacyStory({
      turns,
      syncStatus,
      illustrationConfig: { enabled: true, sourcePolicy: "generated" },
      illustrationSegments: [{
        id: "segment-1",
        turnId: "turn-1",
        ordinal: 0,
        startWord: 0,
        endWord: 6,
        text: "Brass rain patters across the observatory dome.",
        variants: [{ variantIndex: 0, url: "https://images.example/old-segment.png" }]
      }]
    });
    try {
      expect(document.querySelector("#scene-1 .narration")?.textContent).toContain("Silver rain");
      expect(document.querySelector("#scene-1 .narration")?.textContent).not.toContain("Brass rain");
      expect(document.getElementById("storyIllustrationPanel")?.classList.contains("hidden")).toBe(false);
      expect(document.querySelector("#storyIllustrationContent img")?.getAttribute("src")).toBe("https://images.example/old-segment.png");
      expect(document.getElementById("storyIllustrationContent")?.textContent).not.toContain("no illustration segments yet");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("clears an editor load superseded by generation and allows reopening after generation resolves", async () => {
    const correctionLoad = deferred<{ effectiveNarration: string; correctionRevision: number }>();
    const generationGate = deferred<void>();
    const getTurnCorrection = vi.fn()
      .mockReturnValueOnce(correctionLoad.promise)
      .mockResolvedValueOnce({ effectiveNarration: "Latest response", correctionRevision: 3 });
    const workflow = {
      resume: async () => null,
      submit: vi.fn(async () => ({
        jobId: "generation-1",
        async *watch() {
          await generationGate.promise;
          yield { type: "settled", outcome: "discarded", error: new Error("Stopped for test") };
        }
      }))
    };
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: {
        id: "campaign-1",
        title: "Long campaign",
        activeTurnNumber: 1,
        storyLengthProfile: "standard",
        turnControlStyle: "action_only"
      },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 1), nextCursor: null }
    });
    const { document } = await bootLegacyStory({
      turns: makeTurns(1, 1),
      syncStatus,
      getTurnCorrection,
      workflow
    });
    try {
      const editButton = document.getElementById("btnOpenEditResponse") as HTMLButtonElement;
      const dialog = document.getElementById("editResponseDialog") as HTMLDialogElement;
      editButton.click();
      (document.getElementById("freeAction") as HTMLTextAreaElement).value = "Start the next scene.";
      (document.getElementById("btnTakeAction") as HTMLButtonElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));

      correctionLoad.resolve({ effectiveNarration: "Old response", correctionRevision: 2 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dialog.open).toBe(false);
      expect(editButton.disabled).toBe(true);

      generationGate.resolve();
      for (let attempt = 0; attempt < 8 && editButton.disabled; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
      expect(editButton.disabled).toBe(false);
      editButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dialog.open).toBe(true);
      expect((document.getElementById("responseEditor") as HTMLTextAreaElement).value).toBe("Latest response");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("ignores stale response loads and preserves a failed correction draft while a save is in flight", async () => {
    const correctionLoad = deferred<{ effectiveNarration: string; correctionRevision: number }>();
    const correctionSave = deferred<{ effectiveNarration: string; correctionRevision: number }>();
    const getTurnCorrection = vi.fn()
      .mockReturnValueOnce(correctionLoad.promise)
      .mockResolvedValueOnce({ effectiveNarration: "Current response", correctionRevision: 4 });
    const correctTurnNarration = vi.fn(() => correctionSave.promise);
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 2, storyLengthProfile: "standard" },
      world: {},
      turns: { campaignId: "campaign-1", turns: makeTurns(1, 2), nextCursor: null }
    });
    const { document, window } = await bootLegacyStory({
      turns: makeTurns(1, 2),
      syncStatus,
      getTurnCorrection,
      correctTurnNarration
    });
    try {
      const editButton = document.getElementById("btnOpenEditResponse") as HTMLButtonElement;
      const dialog = document.getElementById("editResponseDialog") as HTMLDialogElement;
      const editor = document.getElementById("responseEditor") as HTMLTextAreaElement;

      editButton.click();
      (document.getElementById("btnPrev") as HTMLButtonElement).click();
      correctionLoad.resolve({ effectiveNarration: "Old response", correctionRevision: 4 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dialog.open).toBe(false);
      expect(editButton.disabled).toBe(true);

      (document.getElementById("btnNext") as HTMLButtonElement).click();
      expect(editButton.disabled).toBe(false);
      editButton.click();
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(editor.value).toBe("Current response");
      editor.value = "Draft that must survive";
      document.getElementById("btnEditResponseSave")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnEditResponseSave")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(correctTurnNarration).toHaveBeenCalledTimes(1);

      correctionSave.reject(new Error("Revision conflict"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(dialog.open).toBe(true);
      expect(editor.value).toBe("Draft that must survive");
      expect((document.getElementById("btnEditResponseSave") as HTMLButtonElement).disabled).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps editor controls and state intact when a campaign-state save is rejected", async () => {
    const { document } = parseHTML(`
      <dialog open id="editStateDialog"></dialog>
      <textarea id="summary">Corrected summary.</textarea>
      <div id="threads"><div class="state-editor-row"><textarea>Find the keeper.</textarea></div></div>
      <div id="facts"><div class="state-editor-row" data-item-id="00000000-0000-4000-8000-000000000001"><textarea>The lens is moon glass.</textarea></div></div>
      <textarea id="scratchpad">Private continuity.</textarea>
    `);
    const dialog = document.querySelector("#editStateDialog") as unknown as HTMLDialogElement | null;
    const summary = document.querySelector("#summary") as unknown as HTMLTextAreaElement | null;
    const threads = document.querySelector("#threads");
    const facts = document.querySelector("#facts");
    const scratchpad = document.querySelector("#scratchpad") as unknown as HTMLTextAreaElement | null;
    if (!dialog || !summary || !threads || !facts || !scratchpad) throw new Error("Editor controls are required.");

    const runtimeState = {
      activeTurnNumber: 4,
      revision: 7,
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    let appliedState = runtimeState;

    await expect(saveCampaignStateFromEditor(
      async () => { throw new Error("Campaign state changed."); },
      "campaign-id",
      runtimeState,
      { summary, threads, facts, scratchpad, trackers: [] },
      (savedState: typeof runtimeState) => { appliedState = savedState; dialog.removeAttribute("open"); }
    )).rejects.toThrow("Campaign state changed.");

    expect(appliedState).toBe(runtimeState);
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(summary.value).toBe("Corrected summary.");
    expect((threads.querySelector("textarea") as unknown as HTMLTextAreaElement | null)?.value)
      .toBe("Find the keeper.");
    expect((facts.querySelector("textarea") as unknown as HTMLTextAreaElement | null)?.value)
      .toBe("The lens is moon glass.");
    expect(scratchpad.value).toBe("Private continuity.");
  });

  it("saves with the state captured at editor hydration after the live runtime state refreshes", async () => {
    const { document } = parseHTML(`
      <textarea id="summary">Corrected summary.</textarea>
      <div id="threads"><div class="state-editor-row"><textarea>Find the keeper.</textarea></div></div>
      <div id="facts"><div class="state-editor-row"><textarea>New fact.</textarea></div></div>
      <textarea id="scratchpad">Private continuity.</textarea>
    `);
    const summary = document.querySelector("#summary") as unknown as HTMLTextAreaElement | null;
    const threads = document.querySelector("#threads");
    const facts = document.querySelector("#facts");
    const scratchpad = document.querySelector("#scratchpad") as unknown as HTMLTextAreaElement | null;
    if (!summary || !threads || !facts || !scratchpad) throw new Error("Editor controls are required.");

    let runtimeState = {
      activeTurnNumber: 4,
      revision: 7,
      rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "" }],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    const editSession = captureCampaignStateEditSession(runtimeState);
    runtimeState.rpgStats[0]!.value = 62;

    runtimeState = {
      activeTurnNumber: 5,
      revision: 8,
      rpgStats: [{ id: "resolve", name: "Resolve", value: 75, note: "Refreshed" }],
      eventTriggers: [],
      pendingEventTriggers: []
    };
    const requests: Array<{ campaignId: string; value: unknown }> = [];

    await saveCampaignStateFromEditor(
      async (campaignId: string, value: unknown) => {
        requests.push({ campaignId, value });
        return runtimeState;
      },
      "campaign-id",
      editSession,
      { summary, threads, facts, scratchpad, trackers: [] },
      () => {}
    );

    expect(requests[0]?.value).toEqual({
      expectedTurnNumber: 4,
      expectedRevision: 7,
      effectiveTurnNumber: 4,
      continuitySummary: "Corrected summary.",
      openThreads: ["Find the keeper."],
      canonicalFacts: [{ id: null, content: "New fact." }],
      scratchpad: "Private continuity.",
      trackers: [],
      rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "" }],
      eventTriggers: [],
      pendingEventTriggers: []
    });
  });

  it("renders historical structured facts as safe read-only content", () => {
    const { document } = parseHTML('<section id="panel"></section>');
    const panel = document.querySelector("#panel");
    if (!panel) throw new Error("History panel is required.");

    renderCampaignStateInspector(panel, {
      isCurrent: false,
      viewedTurnNumber: 3,
      continuitySummary: "Earlier summary.",
      scratchpad: "Private notes.",
      trackers: [{ name: "Trust", value: "Wary" }],
      openThreads: ["Find <the keeper>."],
      canonicalFacts: [
        { id: "00000000-0000-4000-8000-000000000001", content: "The lens is moon glass." },
        { id: "00000000-0000-4000-8000-000000000002", content: '<img src=x onerror="alert(1)">' }
      ]
    });

    expect(panel.textContent).toContain("Historical state after turn 3");
    expect(panel.textContent).toContain("Changes apply only to this saved turn");
    expect(panel.textContent).toContain("The lens is moon glass.");
    expect(panel.textContent).toContain('<img src=x onerror="alert(1)">');
    expect(panel.textContent).not.toContain("[object Object]");
    expect(panel.innerHTML).toContain("&lt;img src=x onerror=\"alert(1)\"&gt;");
    expect(panel.querySelector("img")).toBeNull();
    expect(panel.querySelector("input, textarea, select, button")).toBeNull();
  });

  it("provides editable continuity controls while keeping mechanics read-only", () => {
    const { document } = parseHTML(storyHtml);
    const dialog = document.querySelector("#editStateDialog");

    expect(dialog?.querySelector("textarea#editStateContinuitySummary")).not.toBeNull();
    expect(dialog?.querySelector("button#btnAddOpenThread")?.textContent).toContain("Add thread");
    expect(dialog?.querySelector("#editStateOpenThreads")).not.toBeNull();
    expect(dialog?.querySelector("button#btnAddCanonicalFact")?.textContent).toContain("Add fact");
    expect(dialog?.querySelector("#editStateCanonicalFacts")).not.toBeNull();
    expect(dialog?.querySelector("#editStateRpgStatsEditor")).toBeNull();
    expect(dialog?.querySelector("#tab-mechanics")?.textContent).toContain(
      "Generated mechanics are static for this campaign and are shown for context."
    );
  });

  it("shows the recorded Story Engine prompt interpretation on every turn-history card", () => {
    expect(storyScript).toContain('const inputMode = turn.inputMode === "scene" ? "scene" : "action";');
    expect(storyScript).toContain('const inputModeLabel = inputMode === "scene" ? "Scene direction" : "Action";');
    expect(storyScript).toContain('pill.className = `turn-input-mode-pill ${inputMode}`;');
    expect(storyScript).toContain('pill.setAttribute("aria-label", `Prompt interpretation: ${inputModeLabel}`);');
    expect(storyCss).toContain('.turn-input-mode-pill {');
    expect(storyCss).toContain('.turn-input-mode-pill.scene {');
  });

  it("renders the canonical accepted date semantically on loaded History cards", async () => {
    try {
      const acceptedAt = "2026-10-03T12:34:56.000Z";
      const turns = makeTurns(1, 2).map(turn => ({ ...turn, acceptedAt }));
      const { document, window } = await bootLegacyStory({ turns });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));

      const card = document.querySelector<HTMLElement>('#turnHistoryModalList .history-card[data-turn-number="2"]');
      const time = card?.querySelector("time");
      expect(time?.getAttribute("datetime")).toBe(acceptedAt);
      expect(time?.textContent?.trim()).toContain("2026");
      expect(time?.textContent).not.toContain("Invalid Date");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("omits a malformed accepted date rather than showing invalid or raw date text", async () => {
    try {
      const turns = makeTurns(1, 2).map(turn => ({ ...turn, acceptedAt: "not-a-public-timestamp" }));
      const { document, window } = await bootLegacyStory({ turns });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));

      const card = document.querySelector<HTMLElement>('#turnHistoryModalList .history-card[data-turn-number="2"]');
      expect(card?.querySelector("time")).toBeNull();
      expect(card?.textContent).not.toContain("Invalid Date");
      expect(card?.textContent).not.toContain("not-a-public-timestamp");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders recorded and Unknown Chronicle retrieval details as escaped, labelled turn-history metadata", () => {
    const markup = (storyModule as Record<string, unknown>).chronicleRetrievalHistoryMarkup;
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
    const { document } = parseHTML(`<section>
      <article class="history-card" role="button" tabindex="0">${(markup as (audit: unknown) => string)(TEXT_FALLBACK_LEGACY_AUDIT)}</article>
      <article class="history-card" role="button" tabindex="0">${(markup as (audit: unknown) => string)(null)}</article>
      <article class="history-card" role="button" tabindex="0">${(markup as (audit: unknown) => string)(hostileAudit)}</article>
    </section>`);
    const audits = document.querySelectorAll('dl[aria-label="Chronicle retrieval"]');

    expect(audits).toHaveLength(3);
    expect(audits[0]?.textContent).toContain("Legacy semantic retrieval");
    expect(audits[0]?.textContent).toContain("Text-role provider used for embeddings: openrouter · text-embedding-nomic-embed-text-v1.5");
    expect(audits[0]?.textContent).toContain("chunk index not ready");
    expect(audits[1]?.textContent).toContain("Unknown — this turn predates retrieval auditing or came from an import without audit metadata.");
    expect(audits[1]?.textContent).toContain("ProviderUnknown");
    expect(audits[2]?.textContent).toContain('<img data-hostile="provider">');
    expect(audits[2]?.textContent).toContain('<script data-hostile="model"></script>');
    expect(audits[2]?.querySelector("img, script")).toBeNull();
    expect(document.querySelectorAll('.history-card[role="button"][tabindex="0"]')).toHaveLength(3);
  });

  it("opens the real Turn History modal with recorded and Unknown retrieval details that remain keyboard-selectable", async () => {
    try {
      const turns = [
        { id: "turn-1", turnNumber: 1, action: "Look around", narration: "The harbor waits.", chronicleRetrieval: TEXT_FALLBACK_LEGACY_AUDIT },
        { id: "turn-2", turnNumber: 2, action: "Listen", narration: "A bell rings.", chronicleRetrieval: null }
      ];
      const { document, window } = await bootLegacyStory({ turns });

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const dialog = document.getElementById("turnHistoryDialog");
      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      const audits = document.querySelectorAll('#turnHistoryModalList details dl[aria-label="Chronicle retrieval"]');

      expect(dialog?.hasAttribute("open")).toBe(true);
      expect(audits).toHaveLength(2);
      expect(audits[0]?.textContent).toContain("Legacy semantic retrieval");
      expect(audits[1]?.textContent).toContain("Unknown — this turn predates retrieval auditing or came from an import without audit metadata.");
      expect(cards).toHaveLength(2);
      expect(cards[1]?.getAttribute("aria-pressed")).toBe("true");
      expect(cards[0]?.parentElement?.tagName).toBe("ARTICLE");
      expect(cards[0]?.parentElement?.querySelector("details")).not.toBeNull();
      expect(cards[0]?.parentElement?.querySelector("details")?.parentElement).toBe(cards[0]?.parentElement);
      expect(Array.from(cards[0]?.children ?? []).every((child) => child.tagName === "SPAN")).toBe(true);
      expect(cards[0]?.querySelector("details, summary, div, p, h1, h2, h3, h4, ul, ol")).toBeNull();
      const enter = new window.Event("keydown", { bubbles: true, cancelable: true });
      Object.defineProperty(enter, "key", { value: "Enter" });
      cards[0]?.dispatchEvent(enter);
      cards[0]?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(cards[0]?.getAttribute("aria-pressed")).toBe("true");
      expect(cards[1]?.getAttribute("aria-pressed")).toBe("false");
      expect(cards[0]?.tagName).toBe("BUTTON");
      const summary = cards[0]?.parentElement?.querySelector("summary");
      summary?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(cards[0]?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("routes History Inspect, Jump, and Branch through the selected persisted turn number", async () => {
    const fetchCampaignState = vi.fn().mockResolvedValue({ activeTurnNumber: 100 });
    const rewindCampaign = vi.fn().mockResolvedValue({});
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        fetchCampaignState,
        rewindCampaign
      });

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const selected = document.querySelector<HTMLElement>('[data-turn-number="75"]');
      selected?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(selected?.getAttribute("aria-pressed")).toBe("true");

      fetchCampaignState.mockClear();
      document.getElementById("btnTurnHistoryInspect")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchCampaignState).toHaveBeenCalledWith("campaign-1", 75);

      document.getElementById("btnTurnHistoryJump")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-75");
      expect(document.getElementById("viewPill")?.textContent).toContain("75");

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.querySelector<HTMLElement>('[data-turn-number="75"]')
        ?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryBranch")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const branchDialog = document.getElementById("branchStoryDialog") as HTMLDialogElement & { _targetTurnNumber?: number };
      expect(branchDialog.hasAttribute("open")).toBe(true);
      expect(document.getElementById("branchStoryMessage")?.textContent).toContain("Turn 75");

      rewindCampaign.mockClear();
      branchDialog.returnValue = "reset";
      branchDialog.dispatchEvent(new window.Event("close"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rewindCampaign).toHaveBeenCalledWith("campaign-1", { targetTurnNumber: 75 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens on the loaded recent page and fetches one older page only when requested", async () => {
    const acceptedAt = "2026-10-03T12:34:56.000Z";
    const fetchTurns = vi.fn().mockResolvedValue({
      campaignId: "campaign-1",
      turns: makeTurns(1, 50).map(turn => ({ ...turn, acceptedAt })),
      nextCursor: null
    });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100).map(turn => ({ ...turn, acceptedAt })),
        nextCursor: "before-51",
        fetchTurns
      });
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(fetchTurns).not.toHaveBeenCalled();
      expect(cards).toHaveLength(50);
      expect(cards[0]?.textContent).toContain("Turn 51");
      expect(cards[49]?.textContent).toContain("Turn 100");

      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(fetchTurns).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(document.getElementById("turnHistoryLoadStatus")?.textContent).toContain("Showing turns"));
      const olderCards = document.querySelectorAll<HTMLElement>("#turnHistoryDialog .history-card");
      const pageCards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      const previewCard = document.querySelector<HTMLElement>("#turnHistoryPreviewCard .history-card");
      expect(fetchTurns).toHaveBeenCalledWith("campaign-1", { before: "before-51", limit: 50 });
      expect(olderCards).toHaveLength(50);
      expect(pageCards).toHaveLength(49);
      expect(pageCards[0]?.textContent).toContain("Turn 2");
      expect(previewCard?.textContent).toContain("Turn 1");
      expect({
        loadedDateTime: cards[0]?.querySelector("time")?.getAttribute("datetime"),
        pinnedDateTime: previewCard?.querySelector("time")?.getAttribute("datetime")
      }).toEqual({ loadedDateTime: acceptedAt, pinnedDateTime: acceptedAt });
      expect(olderCards[49]?.textContent).toContain("Turn 50");
      expect(document.getElementById("turnHistoryLoadStatus")?.textContent).toContain("Showing turns 2–50");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders only the latest ten resident scenes without draining cursor pages", async () => {
    const fetchTurns = vi.fn().mockResolvedValue({
      campaignId: "campaign-1",
      turns: makeTurns(1, 50),
      nextCursor: null
    });
    try {
      const { document } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        nextCursor: "before-51",
        continuousReading: true,
        fetchTurns
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchTurns).not.toHaveBeenCalled();
      const scenes = document.querySelectorAll<HTMLElement>("#storyContainer .scene");
      expect(scenes).toHaveLength(10);
      expect(scenes[0]?.id).toBe("scene-91");
      expect(scenes[9]?.id).toBe("scene-100");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("shares an in-flight page walk and preserves the bounded window on failure", async () => {
    let rejectPage!: (reason: Error) => void;
    const fetchTurns = vi.fn(() => new Promise((_resolve, reject) => { rejectPage = reject; }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns
      });
      const pill = document.getElementById("turnPill");
      pill?.dispatchEvent(new window.Event("click", { bubbles: true }));
      pill?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(1);
      rejectPage(new Error("PRIVATE_HISTORY_ROUTE_CANARY older page unavailable"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelectorAll("#turnHistoryModalList .history-card")).toHaveLength(50);
      expect(document.getElementById("turnHistoryLoadStatus")?.textContent).toContain("Could not load older history page.");
      expect(document.getElementById("turnHistoryLoadStatus")?.textContent).not.toContain("PRIVATE_HISTORY_ROUTE_CANARY");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not publish an older complete-history walk after a same-campaign reload", async () => {
    let resolveOldPage!: (page: Record<string, unknown>) => void;
    let resolveNewPage!: (page: Record<string, unknown>) => void;
    const fetchTurns = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldPage = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNewPage = resolve; }));
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 100 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(51, 100), nextCursor: "before-51" }
      })
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 101 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(52, 101), nextCursor: "before-52" }
      });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns,
        syncStatus
      });
      vi.stubGlobal("confirm", () => true);

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-101");

      resolveOldPage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));

      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(cards).toHaveLength(50);
      expect(cards[0]?.textContent).toContain("Turn 52");
      expect(cards[49]?.textContent).toContain("Turn 101");
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-101");
      expect(document.getElementById("turnHistoryLoadStatus")?.classList.contains("hidden")).toBe(true);
      expect(document.getElementById("turnHistoryLoadStatus")?.textContent).toBe("");

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(2);
      expect(fetchTurns).toHaveBeenLastCalledWith("campaign-1", { before: "before-52", limit: 50 });
      resolveNewPage({ campaignId: "campaign-1", turns: makeTurns(2, 51), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const completeCards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(completeCards).toHaveLength(49);
      expect(completeCards[0]?.textContent).toContain("Turn 3");
      expect(completeCards[48]?.textContent).toContain("Turn 51");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not let a pending complete-history walk replace a newly accepted turn", async () => {
    let resolveOlderPage!: (page: Record<string, unknown>) => void;
    const fetchTurns = vi.fn(() => new Promise((resolve) => { resolveOlderPage = resolve; }));
    const workflow = {
      resume: async () => null,
      submit: vi.fn().mockResolvedValue({
        jobId: "generation-101",
        async *watch() {
          yield {
            type: "settled",
            outcome: "completed",
            result: {
              resultTurnId: "turn-101",
              turnNumber: 101,
              action: "Action 101",
              narration: "Narration 101"
            }
          };
        }
      })
    };
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns,
        workflow
      });

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(1);

      const action = document.getElementById("freeAction") as HTMLTextAreaElement;
      action.value = "Action 101";
      document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-101");

      resolveOlderPage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(cards).toHaveLength(50);
      expect(cards[0]?.textContent).toContain("Turn 52");
      expect(cards[49]?.textContent).toContain("Turn 101");
      expect(document.getElementById("turnHistoryLoadStatus")?.classList.contains("hidden")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not publish History opened during a same-campaign sync over its newer window", async () => {
    let resolveReload!: (data: Record<string, unknown>) => void;
    let resolveOldPage!: (page: Record<string, unknown>) => void;
    let resolveNewPage!: (page: Record<string, unknown>) => void;
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 100 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(51, 100), nextCursor: "before-51" }
      })
      .mockImplementationOnce(() => new Promise((resolve) => { resolveReload = resolve; }));
    const fetchTurns = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOldPage = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { resolveNewPage = resolve; }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns,
        syncStatus
      });
      vi.stubGlobal("confirm", () => true);

      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(1);

      resolveReload({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 101 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(52, 101), nextCursor: "before-52" }
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-101");

      resolveOldPage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));

      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(cards).toHaveLength(50);
      expect(cards[0]?.textContent).toContain("Turn 52");
      expect(cards[49]?.textContent).toContain("Turn 101");
      expect(document.getElementById("turnHistoryLoadStatus")?.classList.contains("hidden")).toBe(true);
      expect(document.getElementById("turnHistoryLoadStatus")?.textContent).toBe("");
      expect(document.getElementById("toast")?.textContent).not.toContain("Could not load complete history");

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(2);
      expect(fetchTurns).toHaveBeenLastCalledWith("campaign-1", { before: "before-52", limit: 50 });
      resolveNewPage({ campaignId: "campaign-1", turns: makeTurns(2, 51), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const pageCards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      const previewCard = document.querySelector<HTMLElement>("#turnHistoryPreviewCard .history-card");
      expect(pageCards).toHaveLength(49);
      expect(pageCards[0]?.textContent).toContain("Turn 3");
      expect(pageCards[48]?.textContent).toContain("Turn 51");
      expect(pageCards.length + Number(Boolean(previewCard))).toBeLessThanOrEqual(50);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not publish an older Previous page after a same-campaign reload installs a newer window", async () => {
    let resolveObsoletePage!: (page: Record<string, unknown>) => void;
    const fetchTurns = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveObsoletePage = resolve; }))
      .mockResolvedValueOnce({ campaignId: "campaign-1", turns: makeTurns(2, 51), nextCursor: "before-2" });
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 100 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(51, 100), nextCursor: "before-51" }
      })
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 101 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(52, 101), nextCursor: "before-52" }
      });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns,
        syncStatus
      });

      const previous = document.getElementById("btnPrev");
      for (let index = 0; index < 49; index += 1) {
        previous?.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-51");
      previous?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledWith("campaign-1", { before: "before-51" });

      const branchDialog = document.getElementById("branchStoryDialog") as HTMLDialogElement & { _targetTurnNumber?: number };
      branchDialog._targetTurnNumber = 75;
      branchDialog.returnValue = "reset";
      branchDialog.dispatchEvent(new window.Event("close"));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-101");

      resolveObsoletePage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      document.getElementById("btnTurnHistoryOlder")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(fetchTurns).toHaveBeenCalledTimes(2);
      expect(fetchTurns).toHaveBeenLastCalledWith("campaign-1", { before: "before-52", limit: 50 });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const cards = document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card");
      expect(cards).toHaveLength(49);
      expect(cards[0]?.textContent).toContain("Turn 3");
      expect(cards[48]?.textContent).toContain("Turn 51");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not retry or drain older history when continuous reading is toggled", async () => {
    const fetchTurns = vi.fn()
      .mockRejectedValueOnce(new Error("first page failed"))
      .mockResolvedValueOnce({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        nextCursor: "before-51",
        continuousReading: true,
        fetchTurns
      });

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchTurns).not.toHaveBeenCalled();
      expect(document.querySelectorAll("#storyArea .scene")).toHaveLength(10);
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.querySelectorAll("#turnHistoryModalList .history-card")).toHaveLength(50);

      document.getElementById("btnOpenUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const continuousReading = document.getElementById("userProfileContinuousReading") as HTMLInputElement;
      continuousReading.checked = false;
      document.getElementById("btnSaveUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      document.getElementById("btnOpenUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const reenabledContinuousReading = document.getElementById("userProfileContinuousReading") as HTMLInputElement;
      reenabledContinuousReading.checked = true;
      document.getElementById("btnSaveUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(fetchTurns).not.toHaveBeenCalled();
      const scenes = document.querySelectorAll<HTMLElement>("#storyContainer .scene");
      expect(scenes).toHaveLength(10);
      expect(scenes[0]?.id).toBe("scene-91");
      expect(scenes[9]?.id).toBe("scene-100");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps History bounded and does not drain its cursor when continuous mode opens History", async () => {
    const fetchTurns = vi.fn()
      .mockRejectedValueOnce(new Error("initial continuous history failed"))
      .mockResolvedValueOnce({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        nextCursor: "before-51",
        continuousReading: true,
        fetchTurns
      });

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      const scenes = document.querySelectorAll<HTMLElement>("#storyContainer .scene");
      expect(fetchTurns).not.toHaveBeenCalled();
      expect(scenes).toHaveLength(10);
      expect(scenes[0]?.id).toBe("scene-91");
      expect(scenes[9]?.id).toBe("scene-100");
      expect(document.querySelectorAll<HTMLElement>("#turnHistoryModalList .history-card")).toHaveLength(50);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("enables continuous reading from its resident window without requesting older pages", async () => {
    const fetchTurns = vi.fn();
    try {
      const { document, window } = await bootLegacyStory({
        profileOwner: profileOwnerId,
        turns: makeAcceptedTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns
      });
      document.getElementById("btnOpenUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const continuousReading = document.getElementById("userProfileContinuousReading") as HTMLInputElement;
      continuousReading.checked = true;
      document.getElementById("btnSaveUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const scenes = document.querySelectorAll<HTMLElement>("#storyContainer .scene");
      expect(fetchTurns).not.toHaveBeenCalled();
      expect(scenes).toHaveLength(10);
      expect(scenes[0]?.id).toBe("scene-91");
      expect(scenes[9]?.id).toBe("scene-100");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not surface errors from unused cursor paging while enabling continuous reading", async () => {
    const fetchTurns = vi.fn().mockRejectedValue(new Error("profile history failed"));
    try {
      const { document, window } = await bootLegacyStory({
        profileOwner: profileOwnerId,
        turns: makeAcceptedTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns
      });
      document.getElementById("btnOpenUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const continuousReading = document.getElementById("userProfileContinuousReading") as HTMLInputElement;
      continuousReading.checked = true;
      document.getElementById("btnSaveUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const scenes = document.querySelectorAll<HTMLElement>("#storyContainer .scene");
      expect(continuousReading.checked).toBe(true);
      expect(fetchTurns).not.toHaveBeenCalled();
      expect(scenes).toHaveLength(10);
      expect(scenes[0]?.id).toBe("scene-91");
      expect(scenes[9]?.id).toBe("scene-100");
      expect(document.getElementById("toast")?.textContent).not.toContain("profile history failed");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("updates the continuous scene after a saved narration correction", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    const correctTurnNarration = vi.fn().mockResolvedValue({ effectiveNarration: "Corrected latest narration", correctionRevision: 1 });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100, storyLengthProfile: "standard" },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow,
        getTurnCorrection: vi.fn().mockResolvedValue({ effectiveNarration: "Narration 100", correctionRevision: 0 }),
        correctTurnNarration
      });

      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(1));
      document.getElementById("btnOpenEditResponse")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      (document.getElementById("responseEditor") as HTMLTextAreaElement).value = "Corrected latest narration";
      document.getElementById("btnEditResponseSave")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(correctTurnNarration).toHaveBeenCalledTimes(1));
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.querySelector("#scene-100 .narration")?.textContent).toContain("Corrected latest narration");
      expect(document.getElementById("scene-82")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps explicit Previous selection when a pending older scene group resolves", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: 100, bottom: 200, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      Object.defineProperty(window, "requestAnimationFrame", { value: (callback: () => void) => { callback(); return 1; }, configurable: true });

      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(1));
      document.getElementById("btnPrev")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 99 of 100");

      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 99 of 100");
      expect(document.getElementById("scene-99")).not.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not surface a stale group failure after explicit Previous navigation", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: 100, bottom: 200, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(1));
      document.getElementById("btnPrev")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      held.reject(new Error("late group failure"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 99 of 100");
      expect(document.getElementById("scene-99")).not.toBeNull();
      expect(document.getElementById("continuousReaderStatus")?.textContent).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not run a queued scene-anchor restore after explicit Previous navigation", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    const frames: Array<() => void> = [];
    let sceneTop = 100;
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: sceneTop, bottom: sceneTop + 100, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      Object.defineProperty(window, "requestAnimationFrame", { value: (callback: () => void) => { frames.push(callback); return frames.length; }, configurable: true });
      const scrollTo = vi.fn();
      Object.defineProperty(window, "scrollTo", { value: scrollTo, configurable: true });
      Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });

      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.getElementById("scene-82")).not.toBeNull();
      expect(frames).toHaveLength(1);

      document.getElementById("btnPrev")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.getElementById("readerTurnCount")?.textContent).toContain("Turn 99 of 100");
      sceneTop = 500;
      scrollTo.mockClear();
      frames[0]?.();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not run a queued scene-anchor restore after native manual scroll intent", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    const frames: Array<() => void> = [];
    let sceneTop = 100;
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: sceneTop, bottom: sceneTop + 100, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      Object.defineProperty(window, "requestAnimationFrame", { value: (callback: () => void) => { frames.push(callback); return frames.length; }, configurable: true });
      const scrollTo = vi.fn();
      Object.defineProperty(window, "scrollTo", { value: scrollTo, configurable: true });
      Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });
      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(frames).toHaveLength(1);

      const wheel = new window.Event("wheel", { bubbles: true });
      Object.defineProperty(wheel, "isTrusted", { value: true });
      document.dispatchEvent(wheel);
      sceneTop = 500;
      frames[0]?.();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("does not run a queued scene-anchor restore after a same-campaign reload", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    const frames: Array<() => void> = [];
    let sceneTop = 100;
    const syncStatus = vi.fn().mockResolvedValue({
      campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
      world: {},
      turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
    });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus,
        getSceneWindow
      });
      vi.stubGlobal("confirm", () => true);
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: sceneTop, bottom: sceneTop + 100, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      Object.defineProperty(window, "requestAnimationFrame", { value: (callback: () => void) => { frames.push(callback); return frames.length; }, configurable: true });
      const scrollTo = vi.fn();
      Object.defineProperty(window, "scrollTo", { value: scrollTo, configurable: true });
      Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });
      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(frames).toHaveLength(1);
      const oldAnchorId = document.getElementById("scene-91")?.dataset.turnId;
      expect(oldAnchorId).toBe(makeAcceptedTurns(91, 91)[0]?.id);

      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(syncStatus).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.getElementById("scene-91")?.dataset.turnId).toBe(oldAnchorId);
      sceneTop = 500;
      frames[0]?.();
      expect(scrollTo).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retires pending groups on manual scroll intent", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: 100, bottom: 200, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(1));
      const wheel = new window.Event("wheel", { bubbles: true });
      Object.defineProperty(wheel, "isTrusted", { value: true });
      document.dispatchEvent(wheel);
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.getElementById("scene-100")).not.toBeNull();
      expect(document.getElementById("scene-82")).toBeNull();
      expect(document.getElementById("continuousReaderStatus")?.textContent).toBe("");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("retires a pending group when continuous reading is disabled", async () => {
    const held = deferred<unknown>();
    const getSceneWindow = vi.fn(() => held.promise);
    const updateProfile = vi.fn(async (profile: Record<string, unknown>) => ({
      user: { id: profileOwnerId, displayName: profile.displayName, settings: profile.settings }
    }));
    try {
      const { document, window } = await bootLegacyStory({
        profileOwner: profileOwnerId,
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        updateProfile,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow
      });
      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(1));
      document.getElementById("btnOpenUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      (document.getElementById("userProfileContinuousReading") as HTMLInputElement).checked = false;
      document.getElementById("btnSaveUserProfile")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(updateProfile).toHaveBeenCalledTimes(1));
      held.resolve(sceneWindowResponse("older", 82, 91, 91));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.querySelector("#storyArea .scene")?.id).toBe("scene-100");
      expect(document.getElementById("scene-82")).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores the captured offset under the validated replacement anchor UUID", async () => {
    const frames: Array<() => void> = [];
    let sceneTop = 100;
    const replacement = { ...makeAcceptedTurns(91, 91)[0]!, id: "99999999-9999-4999-8999-999999999991" };
    const getReaderHistoryTurn = vi.fn().mockResolvedValue({ campaignId: T16_CAMPAIGN_ID, turn: replacement });
    const getSceneWindow = vi.fn()
      .mockRejectedValueOnce({ statusCode: 409, domainCode: "reader_anchor_changed" })
      .mockImplementationOnce(async () => {
        sceneTop = 500;
        return sceneWindowResponse("older", 82, 91, 91, [...makeAcceptedTurns(82, 90), replacement]);
      });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow,
        getReaderHistoryTurn
      });
      Object.defineProperty(window.HTMLElement.prototype, "getBoundingClientRect", {
        value: () => ({ top: sceneTop, bottom: sceneTop + 100, height: 100, left: 0, right: 100, width: 100 }),
        configurable: true
      });
      Object.defineProperty(window, "requestAnimationFrame", { value: (callback: () => void) => { frames.push(callback); return frames.length; }, configurable: true });
      const scrollTo = vi.fn();
      Object.defineProperty(window, "scrollTo", { value: scrollTo, configurable: true });
      Object.defineProperty(window, "scrollY", { value: 1000, configurable: true });

      document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(document.getElementById("continuousReaderStatus")?.textContent).toContain("replaced"));
      document.querySelector<HTMLButtonElement>("[data-continuous-reader-retry]")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(getSceneWindow).toHaveBeenCalledTimes(2));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1);
      expect(document.getElementById("scene-91")?.dataset.turnId).toBe(replacement.id);
      expect(frames).toHaveLength(1);
      frames[0]?.();
      expect(scrollTo).toHaveBeenCalledWith({ top: 1400, behavior: "auto" });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores keyboard focus to Retry when a schema-valid scene response fails its request stamp", async () => {
    const held = deferred<unknown>();
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow: vi.fn(() => held.promise)
      });
      const older = document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')!;
      const retry = document.querySelector<HTMLButtonElement>('[data-continuous-reader-retry]')!;
      let active: Element = older;
      Object.defineProperty(document, "activeElement", { get: () => active, configurable: true });
      const originalMatches = older.matches.bind(older);
      Object.defineProperty(older, "matches", { configurable: true, value: (selector: string) => selector === ":focus-visible" || originalMatches(selector) });
      const focus = vi.fn(() => { active = retry; });
      retry.focus = focus;

      older.dispatchEvent(new window.Event("click", { bubbles: true }));
      held.resolve(sceneWindowResponse("newer", 91, 100, 91));
      await vi.waitFor(() => expect(document.getElementById("continuousReaderStatus")?.textContent).not.toBe("Loading scene group…"));

      expect(retry.hidden).toBe(false);
      expect(document.getElementById("scene-100")).not.toBeNull();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(active).toBe(retry);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("restores keyboard focus to Retry after an exact-anchor refresh response fails protocol validation", async () => {
    const getSceneWindow = vi.fn().mockRejectedValueOnce({ statusCode: 409, domainCode: "reader_anchor_changed" });
    const getReaderHistoryTurn = vi.fn(async () => ({
      campaignId: T16_CAMPAIGN_ID,
      turn: makeAcceptedTurns(90, 90)[0]
    }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeAcceptedTurns(51, 100),
        pathname: `/story/${T16_CAMPAIGN_ID}`,
        continuousReading: true,
        syncStatus: vi.fn().mockResolvedValue({
          campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
          world: {},
          turns: { campaignId: T16_CAMPAIGN_ID, turns: makeAcceptedTurns(51, 100), nextCursor: null }
        }),
        getSceneWindow,
        getReaderHistoryTurn
      });
      const older = document.querySelector<HTMLButtonElement>('[data-continuous-reader-direction="older"]')!;
      const retry = document.querySelector<HTMLButtonElement>('[data-continuous-reader-retry]')!;
      let active: Element = older;
      Object.defineProperty(document, "activeElement", { get: () => active, configurable: true });
      const originalOlderMatches = older.matches.bind(older);
      Object.defineProperty(older, "matches", { configurable: true, value: (selector: string) => selector === ":focus-visible" || originalOlderMatches(selector) });
      const originalRetryMatches = retry.matches.bind(retry);
      Object.defineProperty(retry, "matches", { configurable: true, value: (selector: string) => selector === ":focus-visible" || originalRetryMatches(selector) });
      const focus = vi.fn(() => { active = retry; });
      retry.focus = focus;

      older.dispatchEvent(new window.Event("click", { bubbles: true }));
      await vi.waitFor(() => expect(retry.hidden).toBe(false));
      focus.mockClear();
      retry.dispatchEvent(new window.Event("click", { bubbles: true }));
      active = document.body;
      await vi.waitFor(() => expect(getReaderHistoryTurn).toHaveBeenCalledTimes(1));
      await vi.waitFor(() => expect(document.getElementById("continuousReaderStatus")?.textContent).toContain("Couldn't use this scene group"));

      expect(retry.hidden).toBe(false);
      expect(document.getElementById("scene-100")).not.toBeNull();
      expect(focus).toHaveBeenCalledWith({ preventScroll: true });
      expect(active).toBe(retry);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("opens Print synchronously and writes only complete story markup after history loads", async () => {
    let resolvePage!: (page: Record<string, unknown>) => void;
    const fetchTurns = vi.fn(() => new Promise((resolve) => { resolvePage = resolve; }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns
      });
      const { printWindow, writes } = controlledPrintWindow();
      const openWindow = vi.fn(() => printWindow);
      Object.defineProperty(window, "open", { value: openWindow, configurable: true });

      document.getElementById("btnExportPdf")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(openWindow).toHaveBeenCalledTimes(1);
      expect(writes.join("\n")).not.toContain("Turn 51");
      expect(printWindow.print).not.toHaveBeenCalled();

      resolvePage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      const finalMarkup = writes.join("\n");
      expect(finalMarkup).toContain("Turn 1: Action 1");
      expect(finalMarkup).toContain("Turn 100: Action 100");
      expect(printWindow.print).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes a synchronous Print popup without writing partial story markup when history fails", async () => {
    let rejectPage!: (error: Error) => void;
    const fetchTurns = vi.fn(() => new Promise((_resolve, reject) => { rejectPage = reject; }));
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns
      });
      const { printWindow, writes } = controlledPrintWindow();
      Object.defineProperty(window, "open", { value: vi.fn(() => printWindow), configurable: true });

      document.getElementById("btnExportPdf")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      rejectPage(new Error("print history failed"));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(printWindow.close).toHaveBeenCalledTimes(1);
      expect(printWindow.print).not.toHaveBeenCalled();
      expect(writes.join("\n")).not.toContain("Turn 51");
      expect(document.getElementById("toast")?.textContent).toContain("print history failed");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("closes Print without partial markup or failure noise when history is superseded by a reload", async () => {
    let resolvePage!: (page: Record<string, unknown>) => void;
    const fetchTurns = vi.fn(() => new Promise((resolve) => { resolvePage = resolve; }));
    const syncStatus = vi.fn()
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 100 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(51, 100), nextCursor: "before-51" }
      })
      .mockResolvedValueOnce({
        campaign: { id: "campaign-1", title: "Long campaign", activeTurnNumber: 101 },
        world: {},
        turns: { campaignId: "campaign-1", turns: makeTurns(52, 101), nextCursor: "before-52" }
      });
    try {
      const { document, window } = await bootLegacyStory({
        turns: makeTurns(51, 100),
        nextCursor: "before-51",
        fetchTurns,
        syncStatus
      });
      const { printWindow, writes } = controlledPrintWindow();
      Object.defineProperty(window, "open", { value: vi.fn(() => printWindow), configurable: true });
      vi.stubGlobal("confirm", () => true);

      document.getElementById("btnExportPdf")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(printWindow.print).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(fetchTurns).toHaveBeenCalledOnce(), { timeout: 5_000 });
      document.getElementById("btnUndo")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      resolvePage({ campaignId: "campaign-1", turns: makeTurns(1, 50), nextCursor: null });
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(printWindow.close).toHaveBeenCalledTimes(1);
      expect(printWindow.print).not.toHaveBeenCalled();
      expect(writes.join("\n")).not.toContain("Turn 52");
      expect(document.getElementById("toast")?.textContent).not.toContain("Export failed");
      expect(document.getElementById("toast")?.textContent).not.toContain("superseded");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("renders persisted turn numbers when the loaded window starts at turn 51", async () => {
    try {
      const windowTurns = Array.from({ length: 50 }, (_, offset) => ({
        id: `turn-${offset + 51}`,
        turnNumber: offset + 51,
        action: `Action ${offset + 51}`,
        narration: `Narration ${offset + 51}`
      }));
      const { document } = await bootLegacyStory({ turns: windowTurns });
      const scenes = document.querySelectorAll<HTMLElement>("#storyArea .scene");
      expect(scenes).toHaveLength(1);
      expect(scenes[0]?.id).toBe("scene-100");
      expect(scenes[0]?.dataset.turnNumber).toBe("100");
      expect(scenes[0]?.textContent).toContain("Turn 100");
      expect(document.getElementById("viewPill")?.textContent).toMatch(/latest/iu);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("preserves absolute History selection while Previous prepends and views its predecessor", async () => {
    try {
      const loadedTurns = Array.from({ length: 50 }, (_, offset) => ({
        id: `turn-${offset + 51}`,
        turnNumber: offset + 51,
        action: `Action ${offset + 51}`,
        narration: `Narration ${offset + 51}`
      }));
      const olderTurns = Array.from({ length: 50 }, (_, offset) => ({
        id: `turn-${offset + 1}`,
        turnNumber: offset + 1,
        action: `Action ${offset + 1}`,
        narration: `Narration ${offset + 1}`
      }));
      const fetchTurns = vi.fn().mockResolvedValue({ campaignId: "campaign-1", turns: olderTurns, nextCursor: null });
      const { document, window } = await bootLegacyStory({
        turns: loadedTurns,
        nextCursor: "before-turn-51",
        fetchTurns
      });

      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      const selectedHistoryCard = document.querySelector<HTMLElement>('[data-turn-number="75"]');
      selectedHistoryCard?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(selectedHistoryCard?.getAttribute("aria-pressed")).toBe("true");

      const previous = document.getElementById("btnPrev");
      for (let index = 0; index < 49; index += 1) {
        previous?.dispatchEvent(new window.Event("click", { bubbles: true }));
      }
      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-51");

      previous?.dispatchEvent(new window.Event("click", { bubbles: true }));
      await new Promise((resolve) => setTimeout(resolve, 0));
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(document.querySelector<HTMLElement>("#storyArea .scene")?.id).toBe("scene-50");
      document.getElementById("turnPill")?.dispatchEvent(new window.Event("click", { bubbles: true }));
      expect(document.querySelector<HTMLElement>('[data-turn-number="75"]')?.getAttribute("aria-pressed")).toBe("true");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps older-page loading identity-neutral until Previous chooses the predecessor", () => {
    const loaderStart = storyScript.indexOf("async function loadOlderTurnPage()");
    const loaderEnd = storyScript.indexOf("\nasync function goToPrevious()", loaderStart);
    const loader = storyScript.slice(loaderStart, loaderEnd);

    expect(loader).not.toContain("state.viewTurnNumber =");
  });

  it("manages World Setup fields and RPG percentile stats view as static read-only modal", () => {
    expect(storyScript).toContain('function openWorldSetup()');
    expect(storyHtml).toContain('id="setupCampaignTitle"');
    expect(storyHtml).toContain('id="setupWorldVersion"');
    expect(storyHtml).toContain('id="setupCharacter"');
    expect(storyScript).toContain("pc.characterProfile");
    expect(storyScript).toContain("pc.selectedCharacterName");
    expect(storyScript).toContain('const btnDoneWorldSetup = $("btnDoneWorldSetup");');
  });

  it("edits the campaign character profile through the revision-checked typed client path", () => {
    expect(storyHtml).toContain('id="btnOpenEditCharacterProfile" type="button"');
    expect(storyHtml).toContain('id="editCharacterProfileDialog"');
    expect(storyHtml).toContain('id="editCharacterProfileFields"');
    expect(storyHtml).toContain('id="btnSaveEditCharacterProfile"');
    expect(storyScript).toContain('async function openEditCharacterProfile(onClose = null)');
    expect(storyScript).toContain('apiClient.campaigns.getCharacterProfile(campaignId)');
    expect(storyScript).toContain('apiClient.campaigns.updateCharacterProfile(campaignId, payload)');
    expect(storyScript).toContain('isLocked: characterProfileGenerationLocked');
    expect(storyScript).toContain('const editCharacterProfileLocked = characterProfileGenerationLocked()');
  });

  it("uses the shared slim navigation with dashboard and story first, grouped utilities, and the themed brand mark", () => {
    const dashboardIndex = storyHtml.indexOf('id="btnNexusDashboard"');
    const storyIndex = storyHtml.indexOf('id="navStoryLink"');
    const setupIndex = storyHtml.indexOf('aria-controls="storySetupMenu">Setup</button>');
    expect(storyHtml).toContain('class="universal-nav"');
    expect(storyHtml).toContain('class="universal-nav-links"');
    expect(storyHtml).toContain('src="/nexus/nexus-mark.png"');
    expect(storyHtml).toContain('href="/nexus/" aria-label="Infinite Quest Nexus dashboard"');
    expect(dashboardIndex).toBeGreaterThan(-1);
    expect(storyIndex).toBeGreaterThan(dashboardIndex);
    expect(setupIndex).toBeGreaterThan(storyIndex);
    expect(storyHtml).toContain('aria-controls="storyExportMenu">Export</button>');
    expect(storyHtml).toContain('aria-controls="storyAboutMenu">About</button>');
    expect(storyHtml).toContain('class="nav-section-divider"');
    const universalNavigation = parseHTML(storyHtml).document.querySelector(".universal-nav");
    expect(universalNavigation).not.toBeNull();
    expect(universalNavigation?.querySelector("summary")).toBeNull();
    expect(storyHtml).not.toContain('id="btnMenu"');
    expect(storyHtml).not.toContain('☰ Menu');
    expect(storyCss).toContain("@import url('navigation.css');");
    expect(navigationCss).toContain('position: sticky;');
    expect(navigationCss).toContain('.universal-nav {');
    expect(navigationCss).toContain('.nav-section-divider');
    expect(navigationCss).not.toContain('content: "⌄"');
    expect(storyScript).toContain('function closeNavigationMenus(except = null)');
    expect(storyScript).toContain('function setNavigationMenuState(menu, open)');
    expect(storyScript).toContain('function initializeNavigationMenus()');
    expect(storyScript).toContain('trigger.setAttribute("aria-expanded", String(open))');
    expect(storyScript).toContain('document.addEventListener("pointerdown"');
    expect(storyScript).toContain('document.addEventListener("keydown"');
  });

  it("keeps all Story Player utilities in the universal navigation and disables action buttons when invalid", () => {
    expect(storyHtml).toContain('id="btnProviderSetup"');
    expect(storyHtml).toContain('id="btnWorldManagement"');
    expect(storyHtml).toContain('id="btnCampaignManagement" href="/nexus/#campaigns"');
    expect(storyHtml).toContain('id="btnImportSection" href="/nexus/#imports"');
    expect(storyHtml).toContain('id="btnOpenWorldSetup"');
    expect(storyHtml).toContain('id="btnOpenEditState"');
    expect(storyHtml).toContain('id="btnExportMarkdown"');
    expect(storyHtml).toContain('id="btnExportHtml"');
    expect(storyHtml).toContain('id="btnExportPdf"');
    expect(storyHtml).not.toContain('id="btnExportJson"');
    expect(storyHtml).toContain('id="btnOpenActivityLog"');
    expect(storyHtml).toContain('id="btnAboutNexus"');
    expect(storyHtml).toContain('id="btnOpenUserProfile" class="nav-profile-button"');
    expect(storyHtml).toContain('title="User profile and settings"');
    expect(storyHtml).not.toContain('<button id="btnOpenUserProfile" type="button"><strong>User Profile</strong>');
    expect(storyHtml).toContain('id="btnOpenWorldSetup" type="button"');
    expect(storyHtml).toContain('id="btnOpenEditState" type="button"');
    expect(storyHtml).not.toContain('nav-menu-item-flush');
    expect(navigationCss).toContain('.nav-profile-button {');
    expect(storyScript).toContain('const generationLocked = state.busy || !state.campaignLoaded || Boolean(state.pendingGeneration) || Boolean(state.generationReview?.summary);');
    expect(storyScript).toContain('const storyInputLocked = generationLocked || !isLatest;');
    expect(storyScript).toContain('if (btnAction) btnAction.disabled = storyInputLocked;');
    expect(storyScript).not.toContain('inputAction.style.pointerEvents = "none";');
    expect(storyScript).toContain("const previousDisabled = generationLocked || turnCount === 0 || (state.readerPinnedTurn\n    ? currentViewTurnNumber() <= 1\n    : curr <= 0 && !state.historyNextCursor);");
    expect(storyScript).toContain('const nextDisabled = generationLocked || turnCount === 0 || isLatest;');
    expect(storyScript).toContain('if (btnReaderJumpLatest) {');
    expect(storyScript).toContain('btnReaderJumpLatest.disabled = generationLocked || turnCount === 0 || isLatest;');
    expect(storyScript).toContain('previousDisabled ? "You are at the earliest available turn."');
    expect(storyScript).toContain('isLatest ? "You are already at the latest turn."');
    expect(storyScript).toContain('if (btnUndo) btnUndo.disabled = generationLocked || turnCount === 0 || !isLatest;');
    expect(storyScript).toContain('if (btnRetry) btnRetry.disabled = generationLocked || turnCount === 0 || !isLatest || !lastTurnHasAction;');
  });

  it("keeps world and character authoring in World Management", () => {
    expect(storyHtml).toContain('id="btnWorldManagement" href="/nexus/#world-library"');
    expect(storyHtml).not.toContain('id="worldGenDialog"');
    expect(storyHtml).not.toContain('id="characterSelectDialog"');
    expect(storyScript).not.toContain('async function generateCharacterCandidates()');
    expect(storyScript).not.toContain('async function generateWorld()');
    expect(storyScript).not.toContain('/provider-text/generate');
  });

  it("implements backend-complete Markdown and HTML exports plus print-to-PDF with available story illustrations", () => {
    expect(storyScript).toContain('async function exportMarkdown()');
    expect(storyScript).toContain('async function exportStandaloneHtml()');
    expect(storyScript).toContain('async function printStory()');
    expect(storyScript).toContain('/readable-export?format=markdown');
    expect(storyScript).toContain('/readable-export?format=html');
    expect(storyScript).toContain('turn.imageAssetUrl || turn.imageUrl');
    expect(storyScript).toContain('printWindow.print()');
    expect(storyScript).toContain('function downloadBlob(blob, filename)');
    expect(storyScript).not.toContain('async function exportJson()');
  });

  it("provides toast notifications, activity logging, and onboarding verification", () => {
    expect(storyScript).toContain('function toast(msg, duration)');
    expect(storyScript).toContain("function observeActivity(");
    expect(storyScript).toContain("createStoryActivityView");
    expect(storyScript).toContain('async function checkOnboarding()');
    expect(storyHtml).toContain('id="btnDownloadActivityLog"');
  });

  it("styles the Story Player with dark fantasy tokens, responsive rules, and animations", () => {
    expect(tokensCss).toContain('--bg: #0d1018;');
    expect(tokensCss).toContain('--accent: var(--purple);');
    expect(storyCss).toContain("@import url('tokens.css');");
    expect(storyCss).toContain('.story-shell {');
    expect(storyCss).toContain('.scene {');
    expect(storyCss).toContain('@media (max-width:');
    expect(storyCss).toContain('@keyframes spin {');
    expect(storyCss).toContain('@keyframes shimmer {');
  });
});

it("restores the scene ratio after the toolbar reaches its sticky inset", () => {
  const start = storyScript.indexOf("function restoreReaderSceneOffset(");
  const end = storyScript.indexOf("\nfunction modalFormSnapshot", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  let scrollY = 0;
  const fakeWindow = { innerHeight: 720, get scrollY() { return scrollY; },
    scrollTo: vi.fn(({ top }: { top: number }) => { scrollY = top; }) };
  const fakeScene = { getBoundingClientRect: () => ({ top: 500 - scrollY, height: 2000 }) };
  const inset = () => scrollY === 0 ? 290 : 171;
  const restore = new Function("document", "window", "readerStickyInset",
    `${storyScript.slice(start, end)}; return restoreReaderSceneOffset;`)(
      { getElementById: () => fakeScene }, fakeWindow, inset
    ) as (turnNumber: number, ratio: number) => void;
  restore(12, 0.5);
  const actualRatio = (scrollY + inset() - 500) / (2000 - (720 - inset()));
  expect(actualRatio).toBeCloseTo(0.5, 5);
});

it("installs a schema-validated generation result without an image URL in continuous scenes", async () => {
  const result = generationResultSchema.parse({
    id: "55555555-5555-4555-8555-555555555555", status: "completed", campaignId: T16_CAMPAIGN_ID,
    expectedTurnNumber: 101, resultTurnId: "99999999-9999-4999-8999-999999999998",
    errorCode: null, errorMessage: null, turnNumber: 101, action: "Inspect the ruins",
    inputMode: "action", inputModeSource: "explicit", narration: "Accepted narration without an image.",
    choices: [], customActionSuggestion: "", imagePrompt: "", chronicleRetrieval: null,
    modelMetadata: null, mechanics: null, acceptedAt: "2026-10-03T12:00:00.000Z", stateSnapshot: {}, reportedCost: null
  });
  expect(result).not.toHaveProperty("imageUrl");
  const turns = makeAcceptedTurns(91, 100);
  const workflow = { resume: async () => null, submit: vi.fn().mockResolvedValue({
    jobId: result.id, async *watch() { yield { type: "settled", outcome: "completed", result }; }
  }) };
  try {
    const { document, window } = await bootLegacyStory({
      turns, continuousReading: true, workflow, pathname: `/story/${T16_CAMPAIGN_ID}`,
      syncStatus: vi.fn().mockResolvedValue({ campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 100 },
        world: {}, turns: { campaignId: T16_CAMPAIGN_ID, turns, nextCursor: null } })
    });
    const action = document.getElementById("freeAction") as HTMLTextAreaElement;
    action.value = result.action;
    document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.waitFor(() => expect(workflow.submit).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(Boolean(document.getElementById("scene-101"))
      || (document.getElementById("toast")?.textContent || "").includes("Generation failed")).toBe(true), { timeout: 2000 });
    expect(document.getElementById("toast")?.textContent).not.toContain("Generation failed");
    expect(document.getElementById("scene-101")?.textContent).toContain(result.narration);
    expect(document.querySelectorAll(".scene[data-turn-number]").length).toBeLessThanOrEqual(10);
    expect(document.querySelectorAll("#scene-100")).toHaveLength(1);
    expect(document.getElementById("scene-101")?.dataset.turnId).toBe(result.resultTurnId);
    expect(document.getElementById("toast")?.textContent).not.toContain("Generation failed");
  } finally { vi.unstubAllGlobals(); }
});

it("makes accepted narration readable while optional image configuration stays pending", async () => {
  const held = deferred<unknown>();
  const loadIllustrationConfig = vi.fn(() => held.promise);
  const loading = bootLegacyStory({ turns: makeTurns(1, 1), loadIllustrationConfig });
  try {
    await vi.waitFor(() => expect(loadIllustrationConfig).toHaveBeenCalled());
    expect(document.getElementById("scene-1")?.textContent || "").toContain("Narration 1");
    expect(document.getElementById("storyTitle")?.textContent).toBe("Long campaign");
  } finally {
    held.resolve({ enabled: false, sourcePolicy: "off" });
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
  }
});

it.each(["success", "failure"] as const)("discards a late optional image %s after a same-document campaign reload", async outcome => {
  const held = deferred<unknown>();
  const loadIllustrationConfig = vi.fn().mockImplementationOnce(() => held.promise)
    .mockResolvedValue({ enabled: false, sourcePolicy: "off" });
  const turns = makeTurns(1, 1);
  const syncStatus = vi.fn().mockResolvedValueOnce({ campaign: { id: "campaign-1", title: "Old image scope", activeTurnNumber: 1 },
    world: {}, turns: { campaignId: "campaign-1", turns, nextCursor: null } })
    .mockResolvedValue({ campaign: { id: "campaign-1", title: "Current image scope", activeTurnNumber: 1 },
      world: {}, turns: { campaignId: "campaign-1", turns, nextCursor: null } });
  const loading = bootLegacyStory({ turns, loadIllustrationConfig, syncStatus });
  try {
    await vi.waitFor(() => expect(loadIllustrationConfig).toHaveBeenCalledTimes(1));
    document.getElementById("storyLoadRetry")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.waitFor(() => expect(document.getElementById("storyTitle")?.textContent).toBe("Current image scope"));
    await vi.waitFor(() => expect(document.getElementById("storyIllustrationPanel")?.classList.contains("hidden")).toBe(true));
    if (outcome === "success") held.resolve({ enabled: true, sourcePolicy: "generate_only" });
    else held.reject(new Error("Retired image response"));
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.getElementById("storyTitle")?.textContent).toBe("Current image scope");
    expect(document.getElementById("storyIllustrationPanel")?.classList.contains("hidden")).toBe(true);
  } finally {
    held.resolve({ enabled: false, sourcePolicy: "off" });
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
  }
});

it.each(["success", "failure"] as const)("ignores retired required runtime %s after a newer load opens the current editor", async outcome => {
  const held = deferred<Record<string, unknown>>();
  const currentState = { campaignId: "campaign-1", activeTurnNumber: 1, viewedTurnNumber: 1, isCurrent: true,
    revision: 2, continuitySummary: "Current summary.", scratchpad: "Current notes.",
    openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] };
  const fetchCampaignState = vi.fn().mockImplementationOnce(() => held.promise).mockResolvedValue(currentState);
  const turns = makeTurns(1, 1);
  const syncStatus = vi.fn().mockResolvedValue({ campaign: { id: "campaign-1", title: "Current runtime scope", activeTurnNumber: 1 },
    world: {}, turns: { campaignId: "campaign-1", turns, nextCursor: null } });
  const loading = bootLegacyStory({ turns, fetchCampaignState, syncStatus });
  try {
    await vi.waitFor(() => expect(fetchCampaignState).toHaveBeenCalledTimes(1));
    document.getElementById("storyLoadRetry")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.waitFor(() => expect(document.getElementById("storySyncStatus")?.textContent).toBe("Story synced"));
    await new Promise(resolve => setTimeout(resolve, 0));
    document.getElementById("btnOpenEditState")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.waitFor(() => expect(document.getElementById("editStateDialog")?.hasAttribute("open")).toBe(true));
    expect(document.getElementById("editStateMeta")?.textContent).toContain("revision 2");
    if (outcome === "success") held.resolve({ ...currentState, revision: 999 });
    else held.reject(new Error("Retired runtime failure"));
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(document.getElementById("editStateMeta")?.textContent).not.toContain("Reload before saving");
    expect(document.getElementById("editStateMeta")?.textContent).toContain("revision 2");
    expect(document.getElementById("storySyncStatus")?.textContent).toBe("Story synced");
  } finally {
    held.resolve(currentState);
    await loading;
    await new Promise(resolve => setTimeout(resolve, 0));
    vi.unstubAllGlobals();
  }
});

it("updates the accepted reader count before required sync reconciliation settles", async () => {
  const held = deferred<unknown>();
  const turns = makeAcceptedTurns(1, 6);
  const result = generationResultSchema.parse({
    id: "55555555-5555-4555-8555-555555555555", status: "completed", campaignId: T16_CAMPAIGN_ID,
    expectedTurnNumber: 7, resultTurnId: "99999999-9999-4999-8999-999999999997",
    errorCode: null, errorMessage: null, turnNumber: 7, action: "Meet the keeper.",
    inputMode: "action", inputModeSource: "explicit", narration: "The keeper opens the lantern room.",
    choices: [], customActionSuggestion: "", imagePrompt: "", chronicleRetrieval: null,
    modelMetadata: null, mechanics: null, acceptedAt: "2026-10-03T12:00:00.000Z", stateSnapshot: {}, reportedCost: null
  });
  const snapshot = { campaign: { id: T16_CAMPAIGN_ID, title: "Long campaign", activeTurnNumber: 6 },
    world: {}, turns: { campaignId: T16_CAMPAIGN_ID, turns, nextCursor: null } };
  const syncStatus = vi.fn().mockResolvedValueOnce(snapshot).mockImplementation(() => held.promise);
  const workflow = { resume: async () => null, submit: vi.fn().mockResolvedValue({
    jobId: result.id, async *watch() { yield { type: "settled", outcome: "completed", result }; }
  }) };
  try {
    const { document, window } = await bootLegacyStory({ turns, workflow, syncStatus, pathname: `/story/${T16_CAMPAIGN_ID}` });
    (document.getElementById("freeAction") as HTMLTextAreaElement).value = result.action;
    document.getElementById("btnTakeAction")?.dispatchEvent(new window.Event("click", { bubbles: true }));
    await vi.waitFor(() => expect(syncStatus).toHaveBeenCalledTimes(2));
    expect(document.getElementById("scene-7")?.textContent).toContain(result.narration);
    expect(document.getElementById("readerTurnCount")?.textContent).toBe("Turn 7 of 7");
    expect(document.querySelectorAll("#storyArea .scene[data-turn-number]")).toHaveLength(1);
  } finally {
    held.resolve(snapshot);
    await new Promise((resolve) => setTimeout(resolve, 20));
    vi.unstubAllGlobals();
  }
});

describe("profile reading appearance", () => {
  it("previews and saves area width separately from prose while preserving play settings", async () => {
    const updateProfile = vi.fn(async (profile) => ({ user: { id: profileOwnerId, settings: profile.settings } }));
    try {
      const { document, window } = await bootLegacyStory({ profileOwner: profileOwnerId, turns: makeTurns(1, 2), updateProfile, continuousReading: true, defaultTurnControlStyle: "action_only" });
      document.getElementById("btnOpenUserProfile")!.dispatchEvent(new window.Event("click"));
      const dialog = document.getElementById("userProfileDialog")!;
      const change = (selector: string, value: string) => {
        const control = dialog.querySelector(selector)!;
        Object.defineProperty(control, "value", { value, writable: true, configurable: true });
      };
      change("[data-reader-area-width]", "full");
      change("[data-reader-font-family]", "serif");
      change("[data-reader-paragraph-spacing]", "1.5");
      dialog.querySelector("[data-reader-preview]")!.dispatchEvent(new window.Event("click"));
      const reader = document.getElementById("storyContainer")!;
      const app = reader.closest(".app")!;
      expect(app.getAttribute("data-reader-area-width")).toBe("full");
      expect(reader.style.getPropertyValue("--reader-prose-width")).toBe("72ch");
      expect(reader.style.getPropertyValue("--reader-font-family")).toContain("Georgia");
      expect(reader.style.getPropertyValue("--reader-paragraph-spacing")).toBe("1.5em");
      expect(updateProfile).not.toHaveBeenCalled();
      document.getElementById("btnCancelUserProfile")!.dispatchEvent(new window.Event("click"));
      // linkedom's dialog stub does not dispatch the browser's close event.
      dialog.dispatchEvent(new window.Event("close"));
      expect(app.getAttribute("data-reader-area-width")).toBe("standard");
      expect(reader.style.getPropertyValue("--reader-paragraph-spacing")).toBe("1em");
      document.getElementById("btnOpenUserProfile")!.dispatchEvent(new window.Event("click"));
      change("[data-reader-area-width]", "wide");
      change("[data-reader-width]", "full");
      document.getElementById("btnSaveUserProfile")!.dispatchEvent(new window.Event("click"));
      await vi.waitFor(() => expect(dialog.hasAttribute("open")).toBe(false));
      expect(updateProfile).toHaveBeenCalledWith({ displayName: "Initial Owner", settings: { autoSubmitTurnChoices: false, continuousReading: true, defaultTurnControlStyle: "action_only", readerPreferences: expect.objectContaining({ areaWidth: "wide", widthCh: "full" }) } }, expect.any(AbortSignal));
      expect(app.getAttribute("data-reader-area-width")).toBe("wide");
      expect(reader.style.getPropertyValue("--reader-prose-width")).toBe("100%");
    } finally { vi.unstubAllGlobals(); }
  });

  it("retains a failed profile preview for retry and restores the saved area when cancelled", async () => {
    const updateProfile = vi.fn().mockRejectedValue(new Error("offline"));
    try {
      const { document, window } = await bootLegacyStory({ profileOwner: profileOwnerId, turns: makeTurns(1, 2), updateProfile });
      document.getElementById("btnOpenUserProfile")!.dispatchEvent(new window.Event("click"));
      const dialog = document.getElementById("userProfileDialog")!;
      const width = dialog.querySelector("[data-reader-area-width]") as HTMLSelectElement;
      width.value = "full";
      dialog.querySelector("[data-reader-preview]")!.dispatchEvent(new window.Event("click"));
      document.getElementById("btnSaveUserProfile")!.dispatchEvent(new window.Event("click"));
      await vi.waitFor(() => expect(dialog.querySelector("[data-profile-status]")?.textContent).toContain("offline"));
      expect(dialog.hasAttribute("open")).toBe(true);
      expect(width.disabled).toBe(false);
      expect(document.querySelector(".app")!.getAttribute("data-reader-area-width")).toBe("full");
      document.getElementById("btnCancelUserProfile")!.dispatchEvent(new window.Event("click"));
      dialog.dispatchEvent(new window.Event("close"));
      expect(document.querySelector(".app")!.getAttribute("data-reader-area-width")).toBe("standard");
      expect(updateProfile).toHaveBeenCalledTimes(1);
    } finally { vi.unstubAllGlobals(); }
  });
});

it("restores saved reading appearance as soon as the story loads", async () => {
  try {
    const { document } = await bootLegacyStory({ turns: makeTurns(1, 2), readerPreferences: {
      areaWidth: "full", widthCh: "full", fontFamily: "serif", paragraphSpacingEm: 1.5, fontSizePx: 20, lineHeight: 1.9, theme: "sepia"
    } });
    const reader = document.getElementById("storyContainer")!;
    expect(reader.style.getPropertyValue("--reader-prose-width")).toBe("100%");
    expect(reader.dataset.readerTheme).toBe("sepia");
    expect(reader.closest(".app")!.getAttribute("data-reader-area-width")).toBe("full");
    expect(reader.style.getPropertyValue("--reader-paragraph-spacing")).toBe("1.5em");
  } finally { vi.unstubAllGlobals(); }
});
