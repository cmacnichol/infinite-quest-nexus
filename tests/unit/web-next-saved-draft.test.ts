import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Draft } from "../../packages/client-web/src/index.js";
import { createSavedDraftController, type DraftBase, type DraftText } from "../../apps/web-next/src/story/saved-draft.js";
import { readerStores } from "../helpers/reader-stores.js";

const scope = { userId: "11111111-1111-4111-8111-111111111111", campaignId: "22222222-2222-4222-8222-222222222222" };
const turnId = (turnNumber: number) => `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`;
const after = (turnNumber: number): DraftBase => ({ turnId: turnId(turnNumber), turnNumber });

function stored(text: string, base = after(7), draftRevision = "older"): Draft {
  return { schemaVersion: 1, draftRevision, text, inputMode: "action", baseTurnId: base.turnId, baseTurnNumber: base.turnNumber, updatedAt: "2026-10-03T12:00:00.000Z" };
}

function setup(draft: Draft | null = null) {
  const stores = readerStores({ draft });
  const page = { base: after(7) as DraftBase | null, busy: false, unsettled: null as string | null, accepted: new Map<number, string>(), input: { text: "", inputMode: "action" } as DraftText };
  let revision = 0;
  const write = vi.spyOn(stores.actionDrafts, "write");
  const onExpired = vi.fn(), onChange = vi.fn();
  const controller = createSavedDraftController({
    store: stores.actionDrafts, createId: () => `revision-${++revision}`, now: () => "2026-10-03T12:00:00.000Z",
    base: () => page.base, busy: () => page.busy, unsettledAction: () => page.unsettled, acceptedAction: (turnNumber) => page.accepted.get(turnNumber) ?? null,
    current: () => page.input, restore: (text) => { page.input = { text: text.text, inputMode: text.inputMode }; }, onExpired, onChange
  });
  /** The player types, and the page passes it on. */
  const type = (text: string, inputMode: DraftText["inputMode"] = "action") => { page.input = { text, inputMode }; controller.changed(page.input); };
  /** The story goes on with another turn, and the input is emptied for it. */
  const accept = (turnNumber: number, action: string) => { page.accepted.set(turnNumber, action); page.base = after(turnNumber); page.input = { text: "", inputMode: "action" }; controller.sync(); };
  return { ...stores, controller, page, type, accept, write, onExpired, onChange };
}

const pause = () => vi.advanceTimersByTimeAsync(250);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("a draft that is kept on this device", () => {
  it("saves once the player pauses, and removes it when the text is gone", async () => {
    const { controller, saved, type, write } = setup();
    await controller.open(scope);
    type("Open");
    type("Open the gate", "scene");
    expect(controller.status()).toBe("saving");
    expect(write).not.toHaveBeenCalled();

    await pause();
    expect(write).toHaveBeenCalledOnce();
    expect(saved.draft).toEqual({ ...stored("Open the gate"), inputMode: "scene", draftRevision: "revision-1" });
    expect(controller.status()).toBe("saved");

    type("  ");
    await pause();
    expect(saved.draft).toBeNull();
    expect(controller.status()).toBe("none");
  });

  it("brings the text back for the same turn", async () => {
    const { controller, page, onChange } = setup({ ...stored("Open the gate"), inputMode: "scene" });
    await controller.open(scope);
    expect(page.input).toEqual({ text: "Open the gate", inputMode: "scene" });
    expect(controller.status()).toBe("saved");
    expect(controller.conflict()).toBeNull();
    expect(onChange).toHaveBeenCalled();
  });

  it("removes a text that has become a turn meanwhile", async () => {
    const { controller, page, saved } = setup(stored("Open the gate", after(6)));
    page.accepted.set(7, "Open the gate");
    await controller.open(scope);
    await controller.flush();
    expect(page.input.text).toBe("");
    expect(controller.conflict()).toBeNull();
    expect(saved.draft).toBeNull();
  });

  it("offers a text that was written before the story went on, and takes it over", async () => {
    const { controller, page, saved } = setup(stored("Open the gate", after(4)));
    await controller.open(scope);
    expect(page.input.text).toBe("");
    expect(controller.conflict()).toMatchObject({ kind: "story", text: "Open the gate" });

    controller.resolve("restore");
    await controller.flush();
    expect(page.input.text).toBe("Open the gate");
    expect(controller.conflict()).toBeNull();
    expect(saved.draft).toMatchObject({ text: "Open the gate", baseTurnNumber: 7 });
  });

  it("removes an offered text that is not wanted", async () => {
    const { controller, saved } = setup(stored("Open the gate", after(4)));
    await controller.open(scope);
    controller.resolve("discard");
    await controller.flush();
    expect(controller.conflict()).toBeNull();
    expect(saved.draft).toBeNull();
  });

  it("keeps what was typed while the store was still being read", async () => {
    const { controller, page, saved, type } = setup(stored("Open the gate"));
    const opening = controller.open(scope);
    type("Wait outside");
    await opening;
    expect(page.input.text).toBe("Wait outside");
    expect(controller.conflict()).toMatchObject({ kind: "story", text: "Open the gate" });
    await pause();
    expect(saved.draft?.text).toBe("Wait outside");
  });

  it("follows the story: a sent text goes, an unsent one is offered or stays", async () => {
    const { accept, controller, page, saved, type } = setup();
    await controller.open(scope);
    type("Open the gate");
    await pause();
    accept(8, "Open the gate");
    await controller.flush();
    expect(saved.draft).toBeNull();
    expect(controller.conflict()).toBeNull();

    type("Light a lamp");
    await pause();
    accept(9, "Something from another device");
    expect(controller.conflict()).toMatchObject({ kind: "story", text: "Light a lamp" });
    controller.resolve("restore");
    await controller.flush();

    // The page kept the text in the input, so it belongs to the new turn without a question.
    page.base = after(10);
    page.accepted.set(10, "Another one");
    controller.sync();
    await pause();
    expect(controller.conflict()).toBeNull();
    expect(saved.draft).toMatchObject({ text: "Light a lamp", baseTurnNumber: 10 });
  });

  it("decides about a found text only after the turn that is being written has ended", async () => {
    const { controller, page, saved } = setup(stored("Open the gate"));
    page.busy = true;
    await controller.open(scope);
    expect(page.input.text).toBe("");
    page.busy = false;
    controller.sync();
    expect(page.input.text).toBe("Open the gate");
    expect(saved.draft?.text).toBe("Open the gate");
  });

  it("holds back the text of a turn that waits for a decision, until that turn is given up", async () => {
    const { controller, page, saved } = setup(stored("Open the gate"));
    page.unsettled = "Open the gate ";
    await controller.open(scope);
    controller.sync();
    expect(page.input.text).toBe("");
    page.unsettled = null;
    controller.sync();
    expect(page.input.text).toBe("Open the gate");
    expect(saved.draft?.text).toBe("Open the gate");
  });

  it("forgets the held text once the player writes something else", async () => {
    const { controller, page, saved, type, accept } = setup(stored("Open the gate"));
    page.unsettled = "Open the gate";
    await controller.open(scope);
    type("Wait here");
    await pause();
    page.unsettled = null;
    page.accepted.set(8, "Open the gate");
    page.base = after(8);
    controller.sync();
    await pause();
    expect(controller.conflict()).toBeNull();
    expect(saved.draft).toMatchObject({ text: "Wait here", baseTurnNumber: 8 });
    accept(9, "Wait here");
    await pause();
    expect(saved.draft).toBeNull();
  });

  it.each([["restore", "From the other tab"], ["keep", "From this tab"]] as const)("settles a text from another tab with %s", async (choice, kept) => {
    const { controller, page, saved, type, write } = setup();
    await controller.open(scope);
    type("From this");
    await pause();
    saved.draft = stored("From the other tab", after(7), "other-tab");
    type("From this tab");
    await pause();
    expect(controller.status()).toBe("failed");
    expect(controller.conflict()).toMatchObject({ kind: "tab", text: "From the other tab" });
    expect(saved.draft.text).toBe("From the other tab");

    // Nothing is written over the other text before the player has decided.
    const writes = write.mock.calls.length;
    type("From this tab");
    await pause();
    expect(write).toHaveBeenCalledTimes(writes);

    controller.resolve(choice);
    await controller.flush();
    expect(page.input.text).toBe(kept);
    expect(saved.draft?.text).toBe(kept);
    expect(controller.status()).toBe("saved");
  });

  it("writes again when another tab has only removed the text", async () => {
    const { controller, saved, type } = setup();
    await controller.open(scope);
    type("Open");
    await pause();
    saved.draft = null;
    type("Open the gate");
    await pause();
    expect(saved.draft).toMatchObject({ text: "Open the gate" });
    expect(controller.status()).toBe("saved");
  });

  it("says when the text could not be saved, and tries again with the next change", async () => {
    const { controller, saved, type, write } = setup();
    await controller.open(scope);
    write.mockRejectedValueOnce(new Error("The disk is full."));
    type("Open");
    await pause();
    expect(controller.status()).toBe("failed");
    write.mockResolvedValueOnce({ outcome: "unavailable" } as never);
    type("Open the");
    await pause();
    expect(controller.status()).toBe("failed");
    type("Open the gate");
    await pause();
    expect(controller.status()).toBe("saved");
    expect(saved.draft?.text).toBe("Open the gate");
  });

  it("says that an older text has expired", async () => {
    const { actionDrafts, controller, onExpired } = setup();
    vi.spyOn(actionDrafts, "readExpiryNotice").mockResolvedValue(true);
    await controller.open(scope);
    expect(onExpired).toHaveBeenCalledOnce();
  });

  it("works without a store that can be read", async () => {
    const { actionDrafts, controller, page } = setup();
    vi.spyOn(actionDrafts, "read").mockRejectedValue(new Error("blocked"));
    vi.spyOn(actionDrafts, "readExpiryNotice").mockRejectedValue(new Error("blocked"));
    await controller.open(scope);
    expect(page.input.text).toBe("");
    expect(controller.conflict()).toBeNull();
  });

  it("ignores a text that arrives after another campaign was opened", async () => {
    const { actionDrafts, controller, page } = setup(stored("Open the gate"));
    let answer!: (draft: Draft) => void;
    vi.spyOn(actionDrafts, "read").mockReturnValueOnce(new Promise((resolve) => { answer = resolve; })).mockResolvedValueOnce(null);
    const first = controller.open(scope);
    await controller.open({ ...scope, campaignId: "33333333-3333-4333-8333-333333333333" });
    answer(stored("Open the gate"));
    await first;
    expect(page.input.text).toBe("");
    expect(controller.status()).toBe("none");
  });

  it("saves the last words when the page closes", async () => {
    const { controller, onChange, saved, type } = setup();
    await controller.open(scope);
    type("Open the gate");
    onChange.mockClear();
    controller.dispose();
    await controller.flush();
    expect(saved.draft?.text).toBe("Open the gate");
    expect(onChange).not.toHaveBeenCalled();
  });

  it("saves nothing without a user", async () => {
    const { controller, type, write } = setup();
    await controller.open(null);
    type("Open the gate");
    await pause();
    expect(write).not.toHaveBeenCalled();
    expect(controller.status()).toBe("none");
  });
});
