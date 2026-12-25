import { describe, expect, it, vi } from "vitest";
import type { GenerationEvent } from "../../packages/client-core/src/index.js";
import type { Draft } from "../../packages/client-web/src/index.js";
import { DEFAULT_READER_PREFERENCES } from "../../packages/contracts/src/index.js";
import { createDisplayPreferences } from "../../apps/web-next/src/preferences/display-preferences.js";
import type { StoryPlayerComposition } from "../../apps/web-next/src/story-player-composition.js";
import { mountStoryPlayerPage } from "../../apps/web-next/src/story-player-page.js";
import { createStoryTestComposition, createStoryTestDom, settleStoryTest, storyTestSync } from "../fixtures/web-next-story.js";
import { readerStores } from "../helpers/reader-stores.js";
import { storyCampaignId as campaignId, storyTurn, storyTurnId, storyTurns } from "../helpers/story-turns.js";
import { setStoryControl, STORY, storyControl, type StoryControl } from "../helpers/web-next-story.js";

async function open(composition: StoryPlayerComposition = createStoryTestComposition(), options: Parameters<typeof mountStoryPlayerPage>[3] = {}, turnNumber: number | null = null) {
  const page = createStoryTestDom();
  const mounted = mountStoryPlayerPage(page.root, { campaignId, turnNumber }, composition, options);
  await settleStoryTest();
  const find = (selector: string) => page.root.querySelector<StoryControl>(selector);
  return {
    ...page, mounted, composition, find,
    submit: vi.mocked(composition.workflow.submit),
    context: () => storyControl(page.root, "context").textContent,
    notice: () => find("[data-story-notice]:not([hidden])")?.textContent ?? null,
    text: () => [...page.root.querySelectorAll("[data-story-leaf] .story-narration")].map((line) => line.textContent),
    click: (selector: string) => { const control = find(selector); if (!control) throw new Error(`The page has no ${selector}.`); control.click(); },
    enter: () => storyControl(page.root, "draft").dispatchEvent(Object.assign(new page.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Enter" })),
    pick: (menu: string, value: string) => find(`${menu} wa-dropdown, wa-dropdown${menu}`)!.dispatchEvent(new page.window.CustomEvent("wa-select", { bubbles: true, detail: { item: { value } } }))
  };
}

const draft = (text: string, baseTurnNumber: number, inputMode: Draft["inputMode"] = "action"): Draft =>
  ({ schemaVersion: 1, draftRevision: "older", text, inputMode, baseTurnId: storyTurnId(baseTurnNumber), baseTurnNumber, updatedAt: "2026-10-03T12:00:00.000Z" });

describe("sending a turn", () => {
  it("goes with Enter as with the button, and clears nothing before it is accepted", async () => {
    const page = await open(createStoryTestComposition({ turnControlStyle: "flexible_action" }));
    page.enter();
    expect(page.submit).not.toHaveBeenCalled();
    setStoryControl(page.root, "draft", "Open the gate.");
    page.enter();
    await settleStoryTest();
    expect(page.submit).toHaveBeenCalledExactlyOnceWith(campaignId, expect.objectContaining({
      operationKind: "append", request: expect.objectContaining({ action: "Open the gate.", resolvedInputMode: "action" })
    }));
    expect(storyControl(page.root, "draft").value).toBe("Open the gate.");
    page.mounted.dispose();
  });

  it("goes at once with a suggestion when the profile says so", async () => {
    const page = await open(createStoryTestComposition({ autoSubmitTurnChoices: true }));
    page.click(STORY.choice);
    await settleStoryTest();
    expect(page.submit).toHaveBeenCalledExactlyOnceWith(campaignId, expect.objectContaining({ request: expect.objectContaining({ action: "Open the door" }) }));
    page.mounted.dispose();

    const other = await open();
    other.click(STORY.choice);
    await settleStoryTest();
    expect(other.submit).not.toHaveBeenCalled();
    expect(storyControl(other.root, "draft").value).toBe("Open the door");
    other.mounted.dispose();
  });

  it("asks for the text of a retry first, and leaves the composer alone", async () => {
    const page = await open(createStoryTestComposition({ turnControlStyle: "flexible_action" }));
    setStoryControl(page.root, "draft", "Something for later.");
    storyControl(page.root, "retry").click();
    expect(page.submit).not.toHaveBeenCalled();
    expect(page.find("[data-retry-action]")?.value).toBe("Proceed.");
    expect(storyControl(page.root, "draft").value).toBe("Something for later.");
    page.mounted.dispose();
  });
});

describe("a text that was not sent", () => {
  it("is there again after a reload, with its input mode", async () => {
    const stores = readerStores({ draft: draft("Rain begins.", 7, "scene") });
    const page = await open(createStoryTestComposition({ stores, turns: storyTurns(3, 7), turnControlStyle: "flexible_action" }));
    expect(storyControl(page.root, "draft").value).toBe("Rain begins.");
    expect(storyControl(page.root, "inputMode").value).toBe("scene");
    expect(page.find(".story-draft-saved")?.textContent).toBe("Draft saved on this device");
    page.mounted.dispose();
  });

  it("is kept when the page closes", async () => {
    const stores = readerStores();
    const page = await open(createStoryTestComposition({ stores, turns: storyTurns(3, 7) }));
    setStoryControl(page.root, "draft", "Open the gate.");
    page.window.dispatchEvent(new page.window.Event("pagehide"));
    await settleStoryTest();
    expect(stores.saved.draft).toMatchObject({ text: "Open the gate.", baseTurnNumber: 7, baseTurnId: storyTurnId(7) });
    page.mounted.dispose();
  });

  it("is offered when it was written for an earlier turn", async () => {
    const stores = readerStores({ draft: draft("Open the gate.", 5) });
    const page = await open(createStoryTestComposition({ stores, turns: storyTurns(3, 7) }));
    const panel = page.find("[data-draft-conflict]")!;
    expect(storyControl(page.root, "draft").value).toBe("");
    expect(panel.hidden).toBe(false);
    [...panel.querySelectorAll<HTMLElement>("wa-button")].find((button) => button.textContent === "Restore")!.click();
    await settleStoryTest();
    expect(storyControl(page.root, "draft").value).toBe("Open the gate.");
    expect(panel.hidden).toBe(true);
    expect(stores.saved.draft).toMatchObject({ text: "Open the gate.", baseTurnNumber: 7 });
    page.mounted.dispose();
  });

  it("warns before the page closes only while it is not saved", async () => {
    const stores = readerStores();
    const page = await open(createStoryTestComposition({ stores }));
    const leave = () => page.window.dispatchEvent(new page.window.Event("beforeunload", { cancelable: true }));
    setStoryControl(page.root, "draft", "Open the gate.");
    expect(leave()).toBe(false);
    await settleStoryTest();
    expect(stores.saved.draft?.text).toBe("Open the gate.");
    expect(leave()).toBe(true);

    vi.spyOn(stores.actionDrafts, "write").mockRejectedValue(new Error("full"));
    setStoryControl(page.root, "draft", "Open the gate slowly.");
    leave();
    await settleStoryTest();
    expect(page.find(".story-draft-saved")?.textContent).toBe("Draft not saved");
    expect(leave()).toBe(false);
    page.mounted.dispose();
    expect(leave()).toBe(true);
  });

  it("stays while the page is drawn again", async () => {
    const display = createDisplayPreferences(null);
    const page = await open(createStoryTestComposition({ turnControlStyle: "flexible_action" }), { displayPreferences: display });
    const field = setStoryControl(page.root, "draft", "Keep this unsaved action.");
    display.setStoryWidth("full");
    display.setTurnArtwork(campaignId, storyTurnId(1), false);
    expect(storyControl(page.root, "draft")).toBe(field);
    expect(field.value).toBe("Keep this unsaved action.");
    page.mounted.dispose();
    display.dispose();
  });
});

describe("where the story opens", () => {
  const left = (turnNumber: number, turnId = storyTurnId(turnNumber)) => readerStores({ position: { turnId, turnNumber, offsetRatio: 0.4 } });

  it("is the turn where the reader left off", async () => {
    const page = await open(createStoryTestComposition({ stores: left(2), turns: storyTurns(6, 9) }));
    expect(page.composition.readerHistory.getTurn).toHaveBeenCalledWith(campaignId, 2, expect.any(AbortSignal));
    expect(page.context()).toBe("Turn 2 of 9");
    expect(page.text()).toEqual(["Narration 2."]);
    expect(page.notice()).toContain("Resumed reading at Turn 2.");
    expect(page.find("[data-composer-root]")?.hidden).toBe(true);

    page.click("[data-story-notice] [data-action='jump-to-latest']");
    await settleStoryTest();
    expect(page.context()).toBe("Turn 9 of 9");
    expect(page.notice()).toBeNull();
    expect(page.find("[data-composer-root]")?.hidden).toBe(false);
    page.mounted.dispose();
  });

  it.each([
    ["was undone", left(12), "That saved turn is no longer available."],
    ["was replaced", left(7, storyTurnId(7, 1)), "That saved turn has been replaced."]
  ])("is the latest turn when the saved one %s", async (_, stores, text) => {
    const page = await open(createStoryTestComposition({ stores, turns: storyTurns(6, 9) }));
    expect(page.context()).toBe("Turn 9 of 9");
    expect(page.notice()).toContain(`${text} Showing the latest accepted turn.`);
    page.mounted.dispose();
  });

  it("is the turn in the address, whatever was saved", async () => {
    const page = await open(createStoryTestComposition({ stores: left(2), turns: storyTurns(6, 9) }), {}, 8);
    expect(page.context()).toBe("Turn 8 of 9");
    expect(page.notice()).toBeNull();
    page.mounted.dispose();
  });

  it("is the turn that is being written, with a way back to the saved one", async () => {
    const composition = createStoryTestComposition({ stores: left(2), turns: storyTurns(6, 9) });
    const pendingGeneration = {
      id: "55555555-5555-4555-8555-555555555555", status: "generating", action: "Open the gate.", expectedTurnNumber: 10, operationKind: "append", replacementTurnId: null,
      createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z"
    };
    vi.mocked(composition.api.generation.syncStatus).mockResolvedValue({ ...storyTestSync(storyTurns(6, 9)), pendingGeneration } as never);
    const page = await open(composition);
    expect(page.context()).toBe("Turn 10 of 10");
    expect(page.notice()).toContain("You left off at Turn 2.");
    page.click("[data-action='resume-reading']");
    await settleStoryTest();
    expect(page.context()).toBe("Turn 2 of 10");
    page.mounted.dispose();
  });
});

describe("a turn that is finished while the reader is elsewhere", () => {
  it("is announced and does not take the page over", async () => {
    const page = await open(createStoryTestComposition({ turns: storyTurns(6, 9) }));
    const store = page.composition.campaignStore;
    store.attachGeneration({ campaignId, jobId: "55555555-5555-4555-8555-555555555555", operationKind: "append", replacementTurnId: null } as never);
    page.click("[data-action='previous-turn']");
    await settleStoryTest();
    expect(page.notice()).toContain("Turn 10 is being written.");

    store.load(storyTestSync([...storyTurns(6, 9), storyTurn(10)]));
    expect(page.context()).toBe("Turn 9 of 10");
    expect(page.notice()).toContain("Turn 10 is ready.");
    page.click("[data-story-notice] [data-action='jump-to-latest']");
    await settleStoryTest();
    expect(page.text()).toEqual(["Narration 10."]);
    expect(page.notice()).toBeNull();
    page.mounted.dispose();
  });
});

describe("a new turn while the turns are read one by one", () => {
  const jobId = "55555555-5555-4555-8555-555555555555";
  const job = { id: jobId, campaignId, action: "Open the gate.", expectedTurnNumber: 10, operationKind: "append", replacementTurnId: null };
  const status = (value: string, changes: Record<string, unknown> = {}) => ({ type: "status", snapshot: {
    ...job, status: value, attempts: 1, resultTurnId: null, partialNarration: null, errorCode: null, errorMessage: null, ...changes
  } }) as unknown as GenerationEvent;
  const settled = (outcome: "failed" | "cancelled") => ({ type: "settled", outcome, error: new Error("The turn ended.") }) as GenerationEvent;
  const review = { version: 1, reviewId: "66666666-6666-4666-8666-666666666666", revision: 1, state: "pending", stage: "continuity", candidateScope: "final", reasons: ["narrative_conflict"], canKeep: true, canRetry: true };

  /** The story of nine turns, and a tenth one whose events the test sends itself. */
  async function openWriting(options: { settings?: { continuousReading: boolean }; found?: Record<string, unknown>; turnNumber?: number } = {}) {
    const composition = createStoryTestComposition({ turns: storyTurns(6, 9), settings: options.settings });
    const events: GenerationEvent[] = [];
    let wake = () => {};
    const run = {
      campaignId, jobId, operationKind: "append", replacementTurnId: null,
      async *watch() {
        for (;;) {
          const event = events.shift();
          if (event) { yield event; if (event.type === "settled") return; } else await new Promise<void>((resolve) => { wake = resolve; });
        }
      },
      retryGeneration() { return this.watch(); },
      cancelGeneration: vi.fn(), discardGeneration: vi.fn(), fetchResult: vi.fn(), getReview: vi.fn().mockRejectedValue(new Error("No detail."))
    };
    vi.mocked(composition.workflow.submit).mockResolvedValue(run as never);
    if (options.found) {
      vi.mocked(composition.api.generation.syncStatus).mockResolvedValue({ ...storyTestSync(storyTurns(6, 9)), ...options.found } as never);
      vi.mocked(composition.workflow.resume).mockResolvedValue(run as never);
    }
    const page = await open(composition, {}, options.turnNumber ?? null);
    const shown = (selector: string) => page.find(`${selector}:not([hidden])`);
    return {
      ...page,
      send: async (...next: GenerationEvent[]) => { events.push(...next); wake(); await settleStoryTest(); },
      accept: async () => { composition.campaignStore.load(storyTestSync([...storyTurns(6, 9), storyTurn(10)])); await settleStoryTest(); },
      start: async () => { setStoryControl(page.root, "draft", "Open the gate."); page.enter(); await settleStoryTest(); },
      go: async (selector: string) => { page.click(selector); await settleStoryTest(); },
      written: () => shown("[data-story-generation-preview]")?.textContent ?? null,
      recovery: () => shown("[data-story-recovery]")?.textContent ?? null,
      composer: () => shown("[data-composer-root]") !== null
    };
  }

  it("has a page of its own from its first moment, and stays there when it is accepted", async () => {
    const page = await openWriting();
    await page.start();
    expect(page.text()).toEqual([]);
    expect(page.context()).toBe("Turn 10 of 10");
    expect(page.written()).toContain("Writing Turn 10…");
    expect([page.notice(), page.composer(), page.find("[data-action='next-turn']")!.disabled]).toEqual([null, false, true]);

    await page.send(status("generating"), { type: "narration", text: "The gate opens." });
    expect(page.written()).toContain("The gate opens.");
    const seen: string[][] = [];
    const stop = page.composition.campaignStore.store.subscribe(() => { seen.push(page.text()); });
    await page.accept();
    stop();
    expect(seen).toEqual([["Narration 10."]]);
    expect([page.context(), page.written(), page.notice(), page.composer()]).toEqual(["Turn 10 of 10", null, null, true]);
    page.mounted.dispose();
  });

  it("can be left for the turn before it, and opened again, while it is written", async () => {
    const page = await openWriting();
    await page.start();
    await page.go("[data-action='previous-turn']");
    expect([page.text(), page.context(), page.written()]).toEqual([["Narration 9."], "Turn 9 of 10", null]);
    expect(page.notice()).toContain("Turn 10 is being written.");
    expect(page.composer()).toBe(false);
    await page.go("[data-action='next-turn']");
    expect([page.text(), page.context(), page.notice()]).toEqual([[], "Turn 10 of 10", null]);
    expect(page.written()).toContain("Writing Turn 10…");

    await page.go("[data-action='previous-turn']");
    await page.go("[data-action='previous-turn']");
    expect(page.context()).toBe("Turn 8 of 10");
    await page.go("[data-story-notice] [data-action='jump-to-latest']");
    expect(page.context()).toBe("Turn 10 of 10");

    // Whoever went back stays there when it is done.
    await page.go("[data-action='previous-turn']");
    await page.accept();
    expect([page.text(), page.context()]).toEqual([["Narration 9."], "Turn 9 of 10"]);
    expect(page.notice()).toContain("Turn 10 is ready.");
    page.mounted.dispose();
  });

  it("gives way to the last accepted turn and the text that was sent when it fails, and has its page again when it is retried", async () => {
    const page = await openWriting();
    await page.start();
    await page.send(status("generating"), { type: "narration", text: "The gate opens." }, status("failed"), settled("failed"));
    expect([page.text(), page.context()]).toEqual([["Narration 9."], "Turn 9 of 9"]);
    expect(page.written()).toContain("Turn 10 was not finished");
    expect(page.recovery()).toContain("Story generation needs attention");
    expect([page.composer(), storyControl(page.root, "draft").value]).toEqual([true, "Open the gate."]);

    await page.go("[data-action='retry-generation']");
    await page.send(status("generating", { attempts: 2 }));
    expect([page.text(), page.context(), page.recovery()]).toEqual([[], "Turn 10 of 10", null]);
    expect(page.written()).toContain("Writing Turn 10…");
    page.mounted.dispose();
  });

  it("gives way to the last accepted turn when it is cancelled", async () => {
    const page = await openWriting();
    await page.start();
    await page.send(status("generating"), settled("cancelled"));
    expect([page.text(), page.context(), page.written(), page.recovery()]).toEqual([["Narration 9."], "Turn 9 of 9", null, null]);
    expect([page.composer(), storyControl(page.root, "draft").value]).toEqual([true, "Open the gate."]);
    page.mounted.dispose();
  });

  it("keeps its page while the player decides about it", async () => {
    const page = await openWriting();
    await page.start();
    await page.send(status("generating"), { type: "narration", text: "The gate opens." }, status("recoverable", { review }));
    expect([page.text(), page.context()]).toEqual([[], "Turn 10 of 10"]);
    expect(page.written()).toContain("The gate opens.");
    expect(page.recovery()).toContain("This turn needs your review");
    await page.go("[data-action='previous-turn']");
    expect([page.text(), page.recovery()]).toEqual([["Narration 9."], null]);
    expect(page.notice()).toContain("Turn 10 needs your attention.");
    page.mounted.dispose();
  });

  it("gives way to the last accepted turn while the player decides about a text that cannot be kept", async () => {
    const page = await openWriting();
    await page.start();
    await page.send(status("generating"), { type: "narration", text: "The gate opens." }, status("recoverable", { review: { ...review, stage: "structure", reasons: ["invalid_structure"], canKeep: false } }));
    expect([page.text(), page.context()]).toEqual([["Narration 9."], "Turn 9 of 9"]);
    expect(page.written()).toContain("Turn 10 is not part of the story yet");
    expect(page.recovery()).toContain("This turn needs your review");
    expect(page.composer()).toBe(false);
    page.mounted.dispose();
  });

  it("has its page again after a reload, unless the address names another turn", async () => {
    const pendingGeneration = { ...job, status: "generating", createdAt: "2026-08-18T00:00:00.000Z", updatedAt: "2026-08-18T00:00:00.000Z" };
    const page = await openWriting({ found: { pendingGeneration } });
    expect([page.text(), page.context()]).toEqual([[], "Turn 10 of 10"]);
    expect(page.written()).toContain("Writing Turn 10…");
    page.mounted.dispose();

    const other = await openWriting({ found: { pendingGeneration }, turnNumber: 9 });
    expect([other.text(), other.context()]).toEqual([["Narration 9."], "Turn 9 of 10"]);
    expect(other.notice()).toContain("Turn 10 is being written.");
    other.mounted.dispose();
  });

  it("has its page when a reload found that it had failed, and it is retried then", async () => {
    const generationRecovery = { ...job, status: "failed", attempts: 1, errorCode: "generation_failed", errorMessage: "Generation could not be completed.", resultTurnId: null };
    const page = await openWriting({ found: { generationRecovery } });
    await page.send(status("failed"), settled("failed"));
    expect([page.text(), page.context(), page.composer()]).toEqual([["Narration 9."], "Turn 9 of 9", true]);
    expect(page.recovery()).toContain("Story generation needs attention");

    await page.go("[data-action='retry-generation']");
    await page.send(status("generating", { attempts: 2 }), { type: "narration", text: "The gate opens." });
    expect([page.text(), page.context(), page.recovery(), page.composer()]).toEqual([[], "Turn 10 of 10", null, false]);
    expect(page.written()).toContain("Writing Turn 10…");
    expect(page.written()).toContain("The gate opens.");
    page.mounted.dispose();
  });

  it("is written below the turns before it in continuous reading", async () => {
    const page = await openWriting({ settings: { continuousReading: true } });
    await page.start();
    expect(page.text()).toEqual(["Narration 6.", "Narration 7.", "Narration 8.", "Narration 9."]);
    expect(page.context()).toBe("Turn 9 of 9");
    expect(page.written()).toContain("Writing Turn 10…");
    expect(page.notice()).toBeNull();
    page.mounted.dispose();
  });
});

describe("how the page looks", () => {
  it("follows the profile's reading settings, unless this device has a width of its own", async () => {
    const display = createDisplayPreferences(null);
    const readerPreferences = { ...DEFAULT_READER_PREFERENCES, fontSizePx: 20 as const, theme: "sepia" as const, areaWidth: "full" as const, widthCh: "full" as const };
    const page = await open(createStoryTestComposition({ settings: { readerPreferences } }), { displayPreferences: display });
    const { style, dataset } = page.find(".story-reader")!;
    expect([dataset.readerTheme, style.getPropertyValue("--story-font-size"), style.getPropertyValue("--story-text-width")]).toEqual(["sepia", "20px", "100%"]);
    display.setStoryWidth("comfortable");
    expect(style.getPropertyValue("--story-text-width")).toBe("65ch");
    page.mounted.dispose();
    display.dispose();
  });

  it("opens the reading settings beside the story, shows a change at once, and gives the focus back", async () => {
    const page = await open();
    const button = page.find("[data-action='toggle-reading-panel']")!;
    expect(button.getAttribute("aria-expanded")).toBe("false");
    button.click();
    const panel = page.find(".reading-panel")!, main = page.find("main")!;
    expect([button.getAttribute("aria-expanded"), main.hasAttribute("data-reading-panel-open"), panel.closest("dialog")]).toEqual(["true", true, null]);
    // The story stays in use.
    expect(storyControl(page.root, "draft").disabled).toBe(false);

    const slider = panel.querySelector<HTMLElement & { value: number }>("[data-reading-field='text-size'] wa-slider")!;
    slider.value = 25;
    slider.dispatchEvent(new page.window.Event("input", { bubbles: true }));
    expect(page.find(".story-reader")!.style.getPropertyValue("--story-font-size")).toBe("25px");

    const focus = vi.spyOn(button, "focus");
    Object.defineProperty(page.document, "activeElement", { configurable: true, value: slider });
    slider.dispatchEvent(Object.assign(new page.window.Event("keydown", { bubbles: true, cancelable: true }), { key: "Escape" }));
    expect([page.find(".reading-panel"), button.getAttribute("aria-expanded"), main.hasAttribute("data-reading-panel-open")]).toEqual([null, "false", false]);
    expect(focus).toHaveBeenCalledOnce();
    page.mounted.dispose();
  });

  it("hides the pictures of one turn and shows them again", async () => {
    const display = createDisplayPreferences(null);
    const pictured = storyTurn(1, { imageUrl: "/pictures/1.png" });
    const page = await open(createStoryTestComposition({ turns: [pictured] }), { displayPreferences: display });
    expect(page.find("[data-story-leaf] img")).not.toBeNull();
    page.pick("[data-scene-pictures]", "hide");
    expect(display.artworkVisible(campaignId, pictured.id)).toBe(false);
    expect(page.find("[data-story-leaf] img")).toBeNull();
    page.pick("[data-scene-pictures]", "show");
    // The turn follows the campaign's setting again.
    expect(display.get().artworkByTurn).toEqual({});
    expect(page.find("[data-story-leaf] img")).not.toBeNull();
    page.mounted.dispose();
    display.dispose();
  });

  it("has no line about being ready and no width control of its own", async () => {
    const page = await open();
    expect(page.root.dataset.storyCampaignId).toBe(campaignId);
    expect(page.root.textContent).not.toContain("Story Engine ready");
    expect(page.find("[data-reading-width]")).toBeNull();
    page.mounted.dispose();
  });
});
