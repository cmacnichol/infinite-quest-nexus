import { afterEach, describe, expect, it, vi } from "vitest";
import { GAME_DATA_KEPT_NOTE } from "../../packages/client-core/src/campaign-state-editor.js";
import { fieldError } from "../../apps/web-next/src/ui/controls.js";
import { failure, openSection, type Control } from "../fixtures/web-next-campaign-page.js";
import { openQuestion } from "../helpers/dialogs.js";
import { currentStateFixture } from "../fixtures/current-state-corrections.js";

const stored = currentStateFixture({
  revision: 8, trackers: [{ id: "trust", name: "Trust", value: "wary", rules: "Changes through dialogue." }], rpgStats: [{ id: "resolve", name: "Resolve", value: 61, note: "Steady." }],
  eventTriggers: [{ id: "lens-lit", label: "Lens lit", timing: "after", condition: "The lens is lit.", effect: "Reveal the sea road.", addTextAfter: true, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null }]
});
const idle = { pendingGeneration: null, generationRecovery: null };

/** The Current state section over `answers`. The controls are looked up again each time, because a reload draws new ones. */
async function openState(answers: Parameters<typeof openSection>[1] = {}, turnControlStyle = "action_only") {
  const page = await openSection("state", { "GET /state": stored, "GET /sync-status": idle, "PATCH /state": { ...stored, revision: 9 }, ...answers }, { campaign: { activeTurnNumber: 5, turnControlStyle } });
  await page.loaded("[data-scratchpad]");
  const scratchpad = () => page.find("[data-scratchpad]")!, tracker = (key: string, row = 0) => [...page.root.querySelectorAll<Control>(`[data-tracker="${key}"]`)][row]!;
  return { ...page, scratchpad, tracker, save: () => page.find("[data-action='save-current-state']")!, reload: () => page.find("[data-action='reload-current-state']")!, patches: () => page.requests.filter(({ method }) => method === "PATCH").map(({ body }) => body) };
}
afterEach(() => vi.unstubAllGlobals());

describe("the current state of a campaign", () => {
  it("saves one changed text against the revision that was read, and keeps the identity of every fact", async () => {
    const reads = vi.fn(() => stored), page = await openState({ "GET /state": reads });
    expect(page.root.textContent).toContain("Current state after turn 5 · revision 8. Changes apply to future turns only.");
    page.set(page.scratchpad(), "Private correction.");
    page.save().click();
    await page.says("Current campaign state saved.");
    expect(page.patches()).toEqual([expect.objectContaining({
      scratchpad: "Private correction.", canonicalFacts: stored.canonicalFacts, trackers: stored.trackers, rpgStats: stored.rpgStats, eventTriggers: stored.eventTriggers,
      expectedTurnNumber: 5, effectiveTurnNumber: 5, expectedRevision: 8
    })]);
    // The answer to the save is shown. Nothing is read a second time.
    expect(page.root.textContent).toContain("revision 9");
    expect(reads).toHaveBeenCalledOnce();
    page.mounted.dispose();
  });

  it("locks everything while a save is on its way", async () => {
    let answer!: (value: unknown) => void;
    const page = await openState({ "PATCH /state": () => new Promise((resolve) => { answer = resolve; }) });
    page.set(page.scratchpad(), "Private correction.");
    page.save().click();
    page.save().click();
    await vi.waitFor(() => expect(answer).toBeTypeOf("function"));
    expect([page.save(), page.reload(), page.scratchpad(), page.tracker("value"), page.find("[data-add-tracker]")!].map((control) => control.disabled)).toEqual([true, true, true, true, true]);
    expect(page.patches()).toHaveLength(1);
    answer({ ...stored, revision: 9 });
    await vi.waitFor(() => expect(page.save().disabled).toBe(false));
    expect([page.scratchpad().disabled, page.tracker("value").disabled]).toEqual([false, false]);
    page.mounted.dispose();
  });

  it("keeps the changes when a reload is refused or fails, and drops them only for what was read", async () => {
    const reads = vi.fn<() => unknown>().mockReturnValueOnce(stored).mockReturnValueOnce(failure(500, { message: "The database is away." })).mockReturnValue({ ...stored, revision: 9, scratchpad: "Fresh server state." });
    const page = await openState({ "GET /state": reads });
    page.set(page.scratchpad(), "Unsaved correction.");
    page.set(page.tracker("value"), "certain");

    page.reload().click();
    expect(openQuestion(page.document)?.title).toBe("Discard your changes and reload?");
    openQuestion(page.document)!.cancel();
    await vi.waitFor(() => expect(openQuestion(page.document)).toBeNull());
    expect(reads).toHaveBeenCalledOnce();

    page.reload().click();
    openQuestion(page.document)!.confirm();
    await page.says("Current state could not be reloaded. Your edits are preserved.");
    expect([page.scratchpad().value, page.tracker("value").value, page.save().disabled]).toEqual(["Unsaved correction.", "certain", false]);

    page.reload().click();
    openQuestion(page.document)!.confirm();
    await vi.waitFor(() => expect(page.scratchpad().value).toBe("Fresh server state."));
    expect(page.tracker("value").value).toBe("wary");
    // Nothing is left to lose, so the next reload does not ask.
    page.reload().click();
    expect(openQuestion(page.document)).toBeNull();
    page.mounted.dispose();
  });

  it("saves nothing over a newer state until that was read", async () => {
    const reads = vi.fn<() => unknown>().mockReturnValueOnce(stored).mockReturnValueOnce(failure(500, {})).mockReturnValue({ ...stored, revision: 12, scratchpad: "Remote state." });
    const saves = vi.fn<() => unknown>().mockReturnValueOnce(failure(409, { message: "Current state changed." })).mockReturnValue({ ...stored, revision: 13 });
    const page = await openState({ "GET /state": reads, "PATCH /state": saves });
    page.set(page.scratchpad(), "Local correction.");
    page.save().click();
    await page.says("Reload before saving; your draft is still available.");
    expect([page.scratchpad().value, page.save().disabled, page.reload().disabled]).toEqual(["Local correction.", true, false]);

    for (const settled of [() => expect(page.root.textContent).toContain("could not be reloaded"), () => expect(page.scratchpad().value).toBe("Remote state.")]) {
      page.reload().click();
      openQuestion(page.document)!.confirm();
      await vi.waitFor(settled);
    }
    page.set(page.scratchpad(), "Local correction again.");
    page.save().click();
    await page.says("Current campaign state saved.");
    expect(page.patches()).toEqual([expect.objectContaining({ expectedRevision: 8 }), expect.objectContaining({ expectedRevision: 12, scratchpad: "Local correction again." })]);
    page.mounted.dispose();
  });

  it("says why the server did not take the text", async () => {
    const page = await openState({ "PATCH /state": failure(400, { message: "A fact is too long." }) });
    page.set(page.scratchpad(), "Local correction.");
    page.save().click();
    await page.says("Current state could not be saved. Your edits are preserved. A fact is too long.");
    expect([page.scratchpad().value, page.save().disabled]).toEqual(["Local correction.", false]);
    page.mounted.dispose();
  });

  it.each([
    ["is being written", { ...idle, pendingGeneration: { id: "job-1", status: "running" } }],
    ["needs attention", { ...idle, generationRecovery: { id: "recovery-1", status: "recoverable" } }]
  ])("cannot be changed while a turn %s", async (_what, sync) => {
    const page = await openState({ "GET /sync-status": sync });
    expect(page.root.textContent).toContain("Story generation is active or needs attention.");
    expect([page.scratchpad().disabled, page.save().disabled, page.reload().disabled]).toEqual([true, true, true]);
    page.save().click();
    expect(page.patches()).toEqual([]);
    page.mounted.dispose();
  });

  it("says that the state could not be read, and reads it again on request", async () => {
    const reads = vi.fn<() => unknown>().mockReturnValueOnce(failure(500, {})).mockReturnValue(stored);
    const page = await openSection("state", { "GET /state": reads, "GET /sync-status": idle });
    await page.says("The campaign state could not be loaded. Try to reload it.");
    expect(page.find("[data-action='save-current-state']")!.disabled).toBe(true);
    page.find("[data-action='reload-current-state']")!.click();
    await page.loaded("[data-scratchpad]");
    page.mounted.dispose();
  });

  it("keeps the game data of a Storyteller campaign, but does not show it", async () => {
    const page = await openState({}, "flexible_scene");
    expect(page.find("[data-game-data-note]")!.textContent).toBe(GAME_DATA_KEPT_NOTE);
    for (const name of ["Trust", "Resolve", "Lens lit"]) expect(page.root.textContent).not.toContain(name);
    expect(page.tracker("name")).toBeUndefined();
    page.set(page.scratchpad(), "Private correction.");
    page.save().click();
    await page.says("Current campaign state saved.");
    expect(page.patches()).toEqual([expect.objectContaining({ trackers: stored.trackers, rpgStats: stored.rpgStats, eventTriggers: stored.eventTriggers, pendingEventTriggers: stored.pendingEventTriggers })]);
    page.mounted.dispose();
  });

  it("edits the trackers of a Game row by row, and only shows its stats and triggers", async () => {
    const page = await openState();
    expect(page.find(".tracker-editor h4")!.textContent).toBe("Game trackers");
    expect(page.find("[data-game-data-note]")).toBeNull();
    // A value can have several lines.
    expect([page.tracker("name").localName, page.tracker("value").localName]).toEqual(["wa-input", "wa-textarea"]);
    expect(page.find(".state-editor-game-data")!.textContent).toContain("Resolve: 61 — Steady.");
    expect(page.find(".state-editor-game-data")!.textContent).toContain("Lens lit (after): The lens is lit. — Reveal the sea road.");

    page.set(page.tracker("value"), "certain");
    page.find("[data-add-tracker]")!.click();
    page.set(page.tracker("value", 1), "3");
    page.save().click();
    // A value without a name says nothing to the story.
    expect(fieldError(page.tracker("name", 1))).toBe("Give this tracker a name.");
    expect(page.patches()).toEqual([]);
    page.set(page.tracker("name", 1), "Days at sea");
    // A row that stays empty is not saved.
    page.find("[data-add-tracker]")!.click();
    page.save().click();
    await page.says("Current campaign state saved.");
    expect(page.patches()).toEqual([expect.objectContaining({ trackers: [{ ...stored.trackers[0], value: "certain" }, { id: expect.stringMatching(/^tracker-/u), name: "Days at sea", value: "3", rules: "" }] })]);
    page.mounted.dispose();
  });

  it("removes a tracker", async () => {
    const page = await openState();
    page.find("[aria-label='Remove tracker 1']")!.click();
    expect(page.tracker("name")).toBeUndefined();
    page.save().click();
    await page.says("Current campaign state saved.");
    expect(page.patches()).toEqual([expect.objectContaining({ trackers: [] })]);
    page.mounted.dispose();
  });
});
