import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NexusApiError, type CampaignProjection } from "../../packages/client-core/src/index.js";
import type { AcceptedTurnCorrectionView, CampaignRuntimeStateResponse, ReaderHistoryResponse } from "../../packages/contracts/src/index.js";
import { CampaignEditorApiError } from "../../apps/web-next/src/campaign-editor-api.js";
import { openCorrectionDialog } from "../../apps/web-next/src/story/dialogs/correction-dialog.js";
import { mountHistoryDialog } from "../../apps/web-next/src/story/dialogs/history-dialog.js";
import { openAboutDialog, openActivityDialog, openRestartDialog, openWorldDialog } from "../../apps/web-next/src/story/dialogs/info-dialogs.js";
import { openPictureDialog, pictureDescription } from "../../apps/web-next/src/story/dialogs/picture-dialog.js";
import { openRetryDialog } from "../../apps/web-next/src/story/dialogs/retry-dialog.js";
import { mountStateDialog } from "../../apps/web-next/src/story/dialogs/state-dialog.js";
import { sayInOpenDialog } from "../../apps/web-next/src/story/dialogs/tool-dialog.js";
import type { PictureDescription } from "../../apps/web-next/src/story-player-illustrations.js";
import { installDialogs, openQuestion, pressEscape } from "../helpers/dialogs.js";
import { storyCampaignId as campaignId, storyPassage, storyTurn, storyTurnId } from "../helpers/story-turns.js";

type Control = HTMLElement & { value: string; disabled: boolean };

function fixture() {
  const { document, window } = parseHTML("<body><button id=opener></button><div id=slot></div></body>");
  installDialogs(document as unknown as Document);
  const slot = document.querySelector("#slot")! as unknown as HTMLElement;
  const opener = document.querySelector("#opener")! as unknown as HTMLElement;
  const find = (selector: string) => slot.querySelector<Control>(selector);
  return {
    slot, opener, find, question: () => openQuestion(document as unknown as Document),
    dialog: () => [...slot.querySelectorAll<HTMLDialogElement>("dialog[open]")].at(-1) ?? null,
    says: () => [...slot.querySelectorAll("dialog[open] [data-story-status]")].at(-1)?.textContent ?? null,
    click: (selector: string) => find(selector)!.click(),
    fill: (selector: string, value: string) => { const field = find(selector)!; field.value = value; field.dispatchEvent(new window.Event("input", { bubbles: true }) as never); },
    submit: (selector: string) => find(selector)!.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }) as never)
  };
}

const settle = async () => { for (let step = 0; step < 20; step += 1) await Promise.resolve(); };
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

afterEach(() => { vi.useRealTimers(); });

describe("turn history", () => {
  const page = (first: number, last: number, nextCursor: string | null = null): ReaderHistoryResponse => ({
    campaignId, nextCursor,
    items: Array.from({ length: last - first + 1 }, (_, index) => ({ id: storyTurnId(last - index), turnNumber: last - index, excerpt: `Text of ${last - index}` }))
  }) as unknown as ReaderHistoryResponse;

  function open(answer: ReaderHistoryResponse = page(3, 5, "before-3")) {
    vi.useFakeTimers();
    const base = fixture();
    const shown = { selected: 5 as number | null, latest: 5, locked: false };
    const search = vi.fn(async (_query: string, _before: string | undefined, _signal: AbortSignal) => answer);
    const choose = vi.fn(async (turnNumber: number) => { shown.selected = turnNumber; return true; });
    const read = vi.fn(), inspect = vi.fn(), restart = vi.fn();
    const history = mountHistoryDialog(base.slot, { search, choose, read, inspect, restart, selected: () => shown.selected, latest: () => shown.latest, locked: () => shown.locked });
    history.open(base.opener);
    const rows = () => [...base.slot.querySelectorAll<Control>(".story-history-turn")];
    return { ...base, shown, search, choose, read, inspect, restart, history, rows, numbers: () => rows().map((row) => Number(row.dataset.turnNumber)) };
  }

  it("lists the newest turns first and adds older ones without repeating any", async () => {
    const dialog = open();
    expect(dialog.says()).toBe("Loading turns…");
    await settle();
    expect(dialog.numbers()).toEqual([5, 4, 3]);
    expect(dialog.says()).toBe("Showing 3 of 5 turns.");
    expect(dialog.rows()[1]!.textContent).toContain("Text of 4");
    expect(dialog.rows().map((row) => row.getAttribute("aria-pressed"))).toEqual(["true", "false", "false"]);

    dialog.search.mockResolvedValueOnce(page(1, 3));
    dialog.click("[data-history-more]");
    await settle();
    expect(dialog.search).toHaveBeenLastCalledWith("", "before-3", expect.any(AbortSignal));
    expect(dialog.numbers()).toEqual([5, 4, 3, 2, 1]);
    expect(dialog.find("[data-history-more]")!.hidden).toBe(true);
  });

  it("searches every turn once the player pauses, and drops the answer to an older question", async () => {
    const dialog = open();
    await settle();
    const slow = deferred<ReaderHistoryResponse>();
    dialog.search.mockReturnValueOnce(slow.promise);
    dialog.fill("[data-history-search]", "lan");
    await vi.advanceTimersByTimeAsync(250);
    const signal = dialog.search.mock.lastCall![2];
    dialog.search.mockResolvedValueOnce(page(2, 2));
    dialog.fill("[data-history-search]", " lantern ");
    await vi.advanceTimersByTimeAsync(249);
    expect(dialog.search).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    slow.resolve(page(1, 5));
    await settle();

    expect(dialog.search).toHaveBeenLastCalledWith("lantern", undefined, expect.any(AbortSignal));
    expect(signal.aborted).toBe(true);
    expect(dialog.numbers()).toEqual([2]);
    expect(dialog.says()).toBe("Showing 1 matching turn.");

    dialog.search.mockResolvedValueOnce({ ...page(1, 1), items: [] });
    dialog.fill("[data-history-search]", "dragon");
    await vi.advanceTimersByTimeAsync(250);
    expect(dialog.says()).toBe("No matching turns.");
  });

  it.each([
    [new Error("offline"), "The turns could not be loaded. Please retry."],
    [new NexusApiError("changed", { statusCode: 409 }), "History changed while searching. Retry from the newest turn."]
  ])("keeps its list after a failure and begins again on Retry", async (error, text) => {
    const dialog = open();
    await settle();
    dialog.search.mockRejectedValueOnce(error);
    dialog.click("[data-history-more]");
    await settle();
    expect(dialog.says()).toBe(text);
    expect(dialog.numbers()).toEqual([5, 4, 3]);
    dialog.click("[data-history-retry]");
    await settle();
    expect(dialog.search).toHaveBeenLastCalledWith("", undefined, expect.any(AbortSignal));
    expect(dialog.find("[data-history-retry]")!.hidden).toBe(true);
    expect(dialog.says()).toBe("Showing 3 of 5 turns.");
  });

  it.each([["", "Enter a positive whole turn number."], ["two", "Enter a positive whole turn number."], ["9", "Enter a turn from 1 to 5."]])("does not go to turn %j", async (value, text) => {
    const dialog = open();
    await settle();
    dialog.fill("[data-history-jump]", value);
    dialog.submit(".story-history-jump");
    await settle();
    expect(dialog.says()).toBe(text);
    expect(dialog.choose).not.toHaveBeenCalled();
  });

  it("closes and reads the turn whose number was entered", async () => {
    const dialog = open();
    await settle();
    dialog.fill("[data-history-jump]", "2");
    dialog.submit(".story-history-jump");
    await settle();
    expect(dialog.choose).toHaveBeenCalledWith(2);
    expect(dialog.history.isOpen()).toBe(false);
    expect(dialog.read).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("stays open when a turn cannot be opened, and does nothing for a turn that arrives after it closed", async () => {
    const dialog = open();
    await settle();
    dialog.choose.mockResolvedValueOnce(false);
    dialog.rows()[1]!.click();
    await settle();
    expect(dialog.says()).toBe("Could not open that turn. Your current scene is unchanged.");

    const slow = deferred<boolean>();
    dialog.choose.mockReturnValueOnce(slow.promise);
    dialog.fill("[data-history-jump]", "2");
    dialog.submit(".story-history-jump");
    dialog.history.close();
    slow.resolve(true);
    await settle();
    expect(dialog.read).not.toHaveBeenCalled();
  });

  it("offers what can be done with the chosen turn, and no restart while a turn is written", async () => {
    const dialog = open();
    await settle();
    dialog.rows()[2]!.click();
    await settle();
    expect(dialog.find("[data-history-read]")!.textContent).toBe("Read Turn 3");
    dialog.click("[data-history-inspect]");
    dialog.click("[data-history-restart]");
    expect(dialog.inspect).toHaveBeenCalledWith(3, dialog.find("[data-history-inspect]"));
    expect(dialog.restart).toHaveBeenCalledWith(3, dialog.find("[data-history-restart]"));

    dialog.shown.locked = true;
    dialog.history.update();
    expect([dialog.find("[data-history-restart]")!.disabled, dialog.find("[data-history-inspect]")!.disabled]).toEqual([true, false]);
    dialog.shown.selected = null;
    dialog.history.update();
    expect(dialog.find("[data-history-read]")!.disabled).toBe(true);
    dialog.history.dispose();
    expect(dialog.slot.childElementCount).toBe(0);
  });
});

describe("retrying the latest turn", () => {
  function open(submit = vi.fn(async () => true), leader: string | null = null) {
    const base = fixture();
    const onClose = vi.fn();
    openRetryDialog(base.slot, base.opener, { turnNumber: 7, action: "Open the gate", leader, campaignLength: "long", submit, onClose });
    return { ...base, submit, onClose };
  }

  it("sends the changed text and length, and closes once the turn is queued", async () => {
    const dialog = open(undefined, "Mira");
    expect(dialog.dialog()?.textContent).toContain("written again for Mira.");
    expect(dialog.find("[data-retry-action]")!.value).toBe("Open the gate");
    dialog.fill("[data-retry-action]", "Knock first");
    dialog.click("[data-action='regenerate-turn']");
    dialog.click("[data-action='regenerate-turn']");
    await settle();
    expect(dialog.submit).toHaveBeenCalledExactlyOnceWith("Knock first", null);
    expect(dialog.slot.childElementCount).toBe(0);
    expect(dialog.onClose).toHaveBeenCalledOnce();
  });

  it("asks before it drops a changed text", async () => {
    const dialog = open();
    dialog.fill("[data-retry-action]", "Knock first");
    dialog.click(".app-dialog__close");
    expect(dialog.question()?.title).toBe("Discard your changes to this turn?");
    dialog.question()!.cancel();
    await settle();
    expect(dialog.dialog()).not.toBeNull();
    dialog.fill("[data-retry-action]", "Open the gate");
    dialog.click(".app-dialog__close");
    expect(dialog.question()).toBeNull();
    expect(dialog.dialog()).toBeNull();
  });

  it("keeps the text when it is empty or could not be sent", async () => {
    const dialog = open(vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(true));
    dialog.fill("[data-retry-action]", " ");
    dialog.click("[data-action='regenerate-turn']");
    expect(dialog.says()).toBe("Write something for this turn first.");
    expect(dialog.submit).not.toHaveBeenCalled();
    dialog.fill("[data-retry-action]", "Knock first");
    dialog.click("[data-action='regenerate-turn']");
    await settle();
    expect(dialog.says()).toContain("could not be sent");
    expect(dialog.find("[data-retry-action]")).toMatchObject({ value: "Knock first", disabled: false });
    dialog.click("[data-action='regenerate-turn']");
    await settle();
    expect(dialog.dialog()).toBeNull();
  });
});

describe("correcting the text of the latest turn", () => {
  const correction = { turnId: storyTurnId(7), effectiveNarration: "The door is red.", correctionRevision: 2 } as AcceptedTurnCorrectionView;
  function open(changes: Partial<Parameters<typeof openCorrectionDialog>[2]> = {}) {
    const base = fixture();
    const options = { turnNumber: 7, load: vi.fn(async () => correction), save: vi.fn(async () => true), ...changes };
    openCorrectionDialog(base.slot, base.opener, options);
    return { ...base, options };
  }

  it("saves the new text against the text it was made from", async () => {
    const dialog = open();
    expect(dialog.says()).toBe("Loading the current response…");
    await settle();
    dialog.fill("[data-correction-narration]", " ");
    dialog.click("[data-action='save-narration-correction']");
    expect(dialog.says()).toBe("The text of a turn cannot be empty.");
    dialog.fill("[data-correction-narration]", "The door is blue.");
    dialog.click("[data-action='save-narration-correction']");
    await settle();
    expect(dialog.options.save).toHaveBeenCalledExactlyOnceWith(correction, "The door is blue.");
    expect(dialog.dialog()).toBeNull();
    expect(dialog.question()).toBeNull();
  });

  it.each([
    ["the story", new NexusApiError("Request failed with HTTP 409.", { statusCode: 409, errorName: "active_turn_changed" }), "The story went on in the meantime. Copy your text, reload the page and try again."],
    ["the campaign page", new CampaignEditorApiError("mechanics_leak", 400), "The text speaks of rolls, stats or other rules of the game. Take that out and save again."]
  ])("says in %s why the server refused a text", async (_place, refused, copy) => {
    const dialog = open({ save: vi.fn().mockRejectedValue(refused) });
    await settle();
    dialog.fill("[data-correction-narration]", "A new text.");
    dialog.click("[data-action='save-narration-correction']");
    await settle();
    expect(dialog.says()).toBe(copy);
    expect(dialog.find("[data-correction-narration]")!.value).toBe("A new text.");
  });

  it("asks before it drops a changed text, and keeps it when saving fails", async () => {
    const dialog = open({ save: vi.fn().mockRejectedValue(new Error("offline")) });
    await settle();
    dialog.fill("[data-correction-narration]", "The door is blue.");
    dialog.click("[data-action='save-narration-correction']");
    await settle();
    expect(dialog.says()).toBe("The correction could not be saved. Your changes are still here.");
    for (const answer of ["cancel", "confirm"] as const) {
      expect(dialog.dialog()).not.toBeNull();
      pressEscape(dialog.dialog()!);
      dialog.question()![answer]();
      await settle();
    }
    expect(dialog.dialog()).toBeNull();
  });

  it("says when there is nothing to correct", async () => {
    const dialog = open({ load: vi.fn().mockRejectedValue(new Error("offline")) });
    await settle();
    expect(dialog.says()).toContain("could not be loaded");
    expect(dialog.find("[data-correction-narration]")).toBeNull();
  });
});

describe("describing one picture again", () => {
  it("begins with the words of the picture that is shown", () => {
    const passage = storyPassage(storyTurn(7), 0, "Rain.", 2);
    const words = (text: string, describesPeople = false) => ({ text, describesPeople });
    expect(pictureDescription(passage, 1)).toEqual(words("Picture 2 of: Rain."));
    expect(pictureDescription({ ...passage, variants: passage.variants.map((picture) => ({ ...picture, describesPeople: picture.variantIndex === 1 })) }, 1))
      .toEqual(words("Picture 2 of: Rain.", true));
    const describedPeople = [{ characterId: null, look: "a woman with silver hair" }];
    expect(pictureDescription({ ...passage, variants: passage.variants.map((picture) => ({ ...picture, describesPeople: true, describedPeople })) }))
      .toEqual({ ...words("Picture 1 of: Rain.", true), describedPeople });
    expect(pictureDescription({ ...passage, variants: passage.variants.map((picture) => ({ ...picture, describedPeople: null })) })).toEqual(words("Picture 1 of: Rain."));
    expect(pictureDescription({ ...passage, variants: [] })).toEqual(words("Drawing of: Rain."));
    expect(pictureDescription({ ...passage, variants: [], resolvedPrompt: "", directPrompt: "A wet roof" })).toEqual(words("A wet roof"));
  });

  it("closes once the request was sent, and keeps the words otherwise", async () => {
    const base = fixture();
    const submit = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    openPictureDialog(base.slot, base.opener, { text: "Rain", describesPeople: false }, { describe: vi.fn(), submit });
    base.fill("[data-picture-prompt]", "");
    base.click("[data-action='regenerate-image']");
    expect(submit).not.toHaveBeenCalled();
    base.fill("[data-picture-prompt]", "Rain at night");
    base.click("[data-action='regenerate-image']");
    await settle();
    expect(base.says()).toBe("The picture could not be made again. It is unchanged.");
    expect(base.find("[data-picture-prompt]")!.value).toBe("Rain at night");
    base.click("[data-action='regenerate-image']");
    await settle();
    expect(submit.mock.calls).toEqual([[{ text: "Rain at night", describesPeople: false }], [{ text: "Rain at night", describesPeople: false }]]);
    expect(base.dialog()).toBeNull();
  });

  it("still says whom a text describes when its picture is changed another time", async () => {
    const base = fixture(), submit = vi.fn().mockResolvedValue(true), describedPeople = [{ characterId: null, look: "a woman with silver hair" }];
    openPictureDialog(base.slot, base.opener, { text: "A woman with silver hair", describesPeople: true, describedPeople }, { describe: vi.fn(), submit });
    base.fill("[data-picture-prompt]", "A woman with silver hair, at night");
    base.click("[data-action='regenerate-image']");
    expect(submit).toHaveBeenCalledWith({ text: "A woman with silver hair, at night", describesPeople: true, describedPeople });
  });

  it("puts a new description in the box and makes no picture until the player asks", async () => {
    const base = fixture(), answer = deferred<PictureDescription | null>();
    const describe = vi.fn(() => answer.promise), submit = vi.fn().mockResolvedValue(true);
    openPictureDialog(base.slot, base.opener, { text: "Rain", describesPeople: false }, { describe, submit });
    const text = () => base.find("[data-picture-prompt]")!, restore = () => base.find("[data-action='restore-description']")!;
    base.fill("[data-picture-prompt]", "Rain, my words");
    expect(restore().hidden).toBe(true);
    base.click("[data-action='rewrite-description']");
    expect(base.says()).toBe("Writing the description…");
    for (const selector of ["[data-picture-prompt]", "[data-action='rewrite-description']", "[data-action='regenerate-image']"]) expect(base.find(selector)!.disabled).toBe(true);
    base.click("[data-action='rewrite-description']");
    base.click("[data-action='regenerate-image']");

    answer.resolve({ text: "Rain on a woman with silver hair", describesPeople: true });
    await settle();
    expect(describe).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
    expect(text()).toMatchObject({ value: "Rain on a woman with silver hair", disabled: false });
    expect(base.says()).toBe("This is the new description. The picture is not made yet.");

    restore().click();
    expect(text().value).toBe("Rain, my words");
    expect(restore().hidden).toBe(true);
    base.click("[data-action='rewrite-description']");
    await settle();
    base.fill("[data-picture-prompt]", "Rain on a woman with silver hair, at night");
    base.click("[data-action='regenerate-image']");
    await settle();
    expect(submit.mock.calls).toEqual([[{ text: "Rain on a woman with silver hair, at night", describesPeople: true }]]);
    expect(base.dialog()).toBeNull();
  });

  it("sends the people of the text that is in the box, not those of the other one", async () => {
    const base = fixture(), submit = vi.fn().mockResolvedValue(false);
    const before = { text: "Rain on Mira", describesPeople: true, describedPeople: [{ characterId: null, look: "silver hair" }] };
    const after = { text: "Rain on Tomas", describesPeople: true, describedPeople: [{ characterId: null, look: "white beard" }] };
    openPictureDialog(base.slot, base.opener, before, { describe: async () => after, submit });
    base.click("[data-action='rewrite-description']");
    await settle();
    base.click("[data-action='regenerate-image']");
    await settle();
    base.click("[data-action='restore-description']");
    base.click("[data-action='regenerate-image']");
    await settle();
    expect(submit.mock.calls).toEqual([[after], [before]]);
  });

  it("keeps the player's words when no new description could be written", async () => {
    const base = fixture(), submit = vi.fn().mockResolvedValue(true);
    openPictureDialog(base.slot, base.opener, { text: "Rain", describesPeople: false }, { describe: async () => null, submit });
    base.fill("[data-picture-prompt]", "Rain, my words");
    base.click("[data-action='rewrite-description']");
    await settle();
    expect(base.says()).toBe("The description could not be written again. Your text is unchanged.");
    expect(base.find("[data-picture-prompt]")).toMatchObject({ value: "Rain, my words", disabled: false });
    expect(base.find("[data-action='restore-description']")!.hidden).toBe(true);
    base.click("[data-action='regenerate-image']");
    expect(submit).toHaveBeenCalledWith({ text: "Rain, my words", describesPeople: false });
  });

  it("drops a description that arrives after the dialog was closed", async () => {
    const base = fixture(), answer = deferred<PictureDescription | null>();
    const dialog = openPictureDialog(base.slot, base.opener, { text: "Rain", describesPeople: false }, { describe: () => answer.promise, submit: vi.fn() });
    base.click("[data-action='rewrite-description']");
    dialog.close();
    answer.resolve({ text: "Too late", describesPeople: true });
    await settle();
    expect(base.dialog()).toBeNull();
    expect(base.slot.textContent).not.toContain("This is the new description");
  });
});

describe("the state after a turn", () => {
  const runtime = (viewedTurnNumber: number, changes: Record<string, unknown> = {}) => ({
    viewedTurnNumber, continuitySummary: `After ${viewedTurnNumber}.`, openThreads: ["Find the key."], canonicalFacts: [{ id: null, content: "The key is brass." }], scratchpad: "",
    trackers: [{ name: "Moon", value: "Waxing", rules: "" }], rpgStats: [], eventTriggers: [], pendingEventTriggers: [],
    recordedResolution: { statName: "Courage", roll: 9, target: 12, success: true, base: 8, modifier: 4, difficultyLabel: "easy" }, ...changes
  }) as unknown as CampaignRuntimeStateResponse;

  it("shows what the story knew, with game data only in a game", async () => {
    const base = fixture();
    let hides = false;
    const dialog = mountStateDialog(base.slot, { load: async (turnNumber) => runtime(turnNumber, { isCurrent: turnNumber === 5 }), hidesGameData: () => hides });
    await dialog.open(5, base.opener);
    expect(base.dialog()?.textContent).toContain("Current State — Turn 5");
    await dialog.open(3, base.opener);
    expect(base.dialog()?.textContent).toContain("Historical State — Turn 3");
    for (const text of ["After 3.", "Find the key.", "The key is brass.", "No scratchpad entry.", "Moon: Waxing", "Courage: 9 / 12 (success)", "modifier +4"]) expect(base.dialog()?.textContent).toContain(text);
    expect(base.dialog()?.textContent).toContain("It cannot be changed.");
    hides = true;
    await dialog.open(4, base.opener);
    expect(base.dialog()?.textContent).toContain("After 4.");
    expect(base.dialog()?.textContent).not.toContain("Courage");
    dialog.dispose();
  });

  it("shows only the turn that was asked for last, and says when it cannot", async () => {
    const base = fixture();
    const slow = deferred<CampaignRuntimeStateResponse>();
    const load = vi.fn().mockReturnValueOnce(slow.promise).mockResolvedValueOnce(runtime(4)).mockResolvedValueOnce(runtime(9)).mockRejectedValueOnce(new Error("offline"));
    const dialog = mountStateDialog(base.slot, { load, hidesGameData: () => false });
    const first = dialog.open(3, base.opener);
    await dialog.open(4, base.opener);
    slow.resolve(runtime(3));
    await first;
    expect(base.dialog()?.textContent).toContain("After 4.");
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await dialog.open(5, base.opener);
      expect(base.says()).toBe("The state of this turn could not be loaded.");
      expect(base.find("[data-story-state-inspector]")).toBeNull();
    }
  });
});

describe("the smaller dialogs", () => {
  it("show the world without the people who only play a part", () => {
    const base = fixture();
    const world = {
      title: "Lantern Coast", versionNumber: 3, premise: "A coast without a moon.", rules: "Light is money.",
      playableCharacters: [{ name: "Mira" }, { name: "The Ferryman", campaignUse: "supporting" }]
    } as unknown as NonNullable<CampaignProjection["world"]>;
    openWorldDialog(base.slot, base.opener, world);
    for (const text of ["Lantern Coast", "Version 3", "A coast without a moon.", "Light is money.", "Mira"]) expect(base.dialog()?.textContent).toContain(text);
    expect(base.dialog()?.textContent).not.toContain("Ferryman");
    base.dialog()!.close();
    openWorldDialog(base.slot, base.opener, null);
    expect(base.dialog()?.textContent).toContain("World setup is unavailable.");
  });

  it("show the version of the application", async () => {
    const base = fixture();
    openAboutDialog(base.slot, base.opener, async () => ({ application: { name: "Infinite Quest Nexus", version: "2.0", commit: "abc", builtAt: null } }) as never);
    await settle();
    for (const text of ["Infinite Quest Nexus", "Version 2.0", "Commit abc", "Build time unavailable."]) expect(base.dialog()?.textContent).toContain(text);
    base.dialog()!.close();
    openAboutDialog(base.slot, base.opener, () => Promise.reject(new Error("offline")));
    await settle();
    expect(base.says()).toBe("Application information could not be loaded.");
  });

  it("show and clear the activity of this page", async () => {
    const base = fixture();
    let records = [{ title: "Turn accepted", detail: "Turn 7", category: "story", timestamp: "now" }] as never[];
    const dialog = openActivityDialog(base.slot, base.opener, { records: () => records, copy: async () => true, clear: () => { records = []; dialog.update(); } });
    expect(base.dialog()?.textContent).toContain("Turn accepted");
    base.click("[data-action='copy-activity-diagnostics']");
    await settle();
    expect(base.says()).toBe("Activity diagnostics copied.");
    base.click("[data-action='clear-activity']");
    expect(base.dialog()?.textContent).toContain("No activity recorded this session.");
    expect(base.find("[data-action='clear-activity']")!.disabled).toBe(true);
  });

  it("restart a story once, and stay open when that was declined", async () => {
    const base = fixture();
    const restart = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    const onClose = vi.fn();
    openRestartDialog(base.slot, base.opener, { turnNumber: 3, generating: () => false, restart, onClose });
    const branch = "[data-action='branch-from-turn']", rewind = "[data-action='rewind-from-turn']";
    base.click(rewind);
    base.click(branch);
    expect(base.find(branch)!.disabled).toBe(true);
    await settle();
    expect(restart).toHaveBeenCalledExactlyOnceWith("rewind");
    expect(base.find(branch)!.disabled).toBe(false);
    base.click(branch);
    await settle();
    expect(restart).toHaveBeenLastCalledWith("branch");
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("carry a message of the page when one of them is open", () => {
    const base = fixture();
    expect(sayInOpenDialog(base.slot, "Not done.")).toBe(false);
    openWorldDialog(base.slot, base.opener, null);
    expect(sayInOpenDialog(base.slot, "Not done.")).toBe(true);
    expect(base.says()).toBe("Not done.");
  });
});
