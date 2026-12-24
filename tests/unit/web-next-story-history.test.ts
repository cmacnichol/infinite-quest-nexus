import { describe, expect, it, vi } from "vitest";
import { createCampaignStore } from "../../packages/client-core/src/index.js";
import type { CampaignSyncStatus, TurnListResponse, TurnSummary } from "../../packages/contracts/src/index.js";
import { createStoryUiModel } from "../../apps/web-next/src/story-player-model.js";
import { createStoryHistoryController } from "../../apps/web-next/src/story-player-history.js";

const campaignId = "11111111-1111-4111-8111-111111111111";
const otherCampaignId = "22222222-2222-4222-8222-222222222222";

function turn(turnNumber: number): TurnSummary {
  return {
    id: `00000000-0000-4000-8000-${String(turnNumber).padStart(12, "0")}`,
    turnNumber,
    action: `Action ${turnNumber}`,
    inputMode: "action",
    inputModeSource: "explicit",
    narration: `Narration ${turnNumber}.`,
    choices: [],
    customActionSuggestion: "",
    imagePrompt: "",
    imageUrl: null,
    acceptedAt: "2026-08-18T00:00:00.000Z",
    chronicleRetrieval: null,
    reportedCost: null
  };
}

function sync(turns: readonly TurnSummary[], nextCursor: string | null = null, syncToken = "sync-1"): CampaignSyncStatus {
  const campaign = {
    id: campaignId, title: "History campaign", activeTurnNumber: turns.at(-1)?.turnNumber ?? 0,
    worldVersionId: "33333333-3333-4333-8333-333333333333", storyLengthProfile: "standard" as const,
    turnControlStyle: "action_only" as const, updatedAt: "2026-08-18T00:00:00.000Z",
    selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null,
    characterProfileRevision: 0, status: "active" as const
  };
  return {
    ...campaign, campaign, syncToken, turnWindowMode: "replace", turns: { campaignId, turns, nextCursor },
    world: { id: "44444444-4444-4444-8444-444444444444", title: "World", versionNumber: 1, genre: "", tone: "", premise: "", backgroundStory: "", character: "", firstAction: "", rules: "", playableCharacters: [] },
    playerConfig: { selectedCharacterId: null, selectedCharacterName: "", characterSnapshot: null, characterProfile: null, characterProfileRevision: 0, rpgStats: [], trackers: [], eventTriggers: [], useRpgStats: false, suppressEventTriggers: false },
    pendingGeneration: null, generationRecovery: null
  } as CampaignSyncStatus;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => { resolve = nextResolve; reject = nextReject; });
  return { promise, resolve, reject };
}

function setup(initialTurns = [turn(6), turn(7), turn(8), turn(9), turn(10)], nextCursor: string | null = null) {
  const campaignStore = createCampaignStore();
  campaignStore.load(sync(initialTurns, nextCursor));
  const ui = createStoryUiModel({ viewTurnNumber: initialTurns.at(-1)?.turnNumber ?? null });
  const turns = vi.fn<(...input: unknown[]) => Promise<TurnListResponse>>();
  const getTurn = vi.fn(async (_campaignId: string, turnNumber: number, _signal?: AbortSignal) => ({ campaignId, turn: turn(turnNumber) }));
  const controller = createStoryHistoryController({ campaigns: { turns } as never, readerHistory: { getTurn } as never, campaignStore, model: ui });
  controller.sync(campaignStore.store.get());
  const load = (status: CampaignSyncStatus) => { campaignStore.load(status); controller.sync(campaignStore.store.get()); };
  const numbers = () => controller.turns().map((item) => item.turnNumber);
  return { campaignStore, controller, getTurn, load, numbers, turns, ui };
}

function otherCampaign(status: CampaignSyncStatus): CampaignSyncStatus {
  return { ...status, id: otherCampaignId, campaign: { ...status.campaign, id: otherCampaignId }, turns: { ...status.turns!, campaignId: otherCampaignId } } as CampaignSyncStatus;
}

describe("Story history controller", () => {
  it("shows a turn that is here already without a request", async () => {
    const { controller, getTurn, ui } = setup();
    await expect(controller.open(7)).resolves.toBe(true);
    expect(ui.get().viewTurnNumber).toBe(7);
    expect(getTurn).not.toHaveBeenCalled();
  });

  it("reads one older turn, shows it and keeps it", async () => {
    const { campaignStore, controller, getTurn, numbers, turns, ui } = setup([turn(9), turn(10)], "before-9");
    const delayed = deferred<{ campaignId: string; turn: TurnSummary }>();
    getTurn.mockReturnValueOnce(delayed.promise);

    const opening = controller.open(2);
    expect(ui.get()).toMatchObject({ openingTurnNumber: 2, viewTurnNumber: 10 });
    delayed.resolve({ campaignId, turn: turn(2) });
    await expect(opening).resolves.toBe(true);

    expect(getTurn).toHaveBeenCalledExactlyOnceWith(campaignId, 2, expect.any(AbortSignal));
    expect(turns).not.toHaveBeenCalled();
    expect(ui.get()).toMatchObject({ openingTurnNumber: null, viewTurnNumber: 2 });
    expect(controller.turn(2)?.narration).toBe("Narration 2.");
    expect(numbers()).toEqual([2, 9, 10]);
    // The turns that everything else uses stay as they are.
    expect(campaignStore.store.get().turns.map((item) => item.turnNumber)).toEqual([9, 10]);
    await controller.open(2);
    expect(getTurn).toHaveBeenCalledOnce();
  });

  it.each([0, -1, 1.5, 11, Number.NaN])("does not ask for turn %s of a story with ten turns", async (turnNumber) => {
    const { controller, getTurn, ui } = setup();
    await expect(controller.open(turnNumber)).resolves.toBe(false);
    expect(getTurn).not.toHaveBeenCalled();
    expect(ui.get().viewTurnNumber).toBe(10);
  });

  it("stays where it is when the turn cannot be read or is another one", async () => {
    const { controller, getTurn, ui } = setup([turn(9), turn(10)], "before-9");
    getTurn.mockRejectedValueOnce(new Error("offline"));
    await expect(controller.open(2)).resolves.toBe(false);
    getTurn.mockResolvedValueOnce({ campaignId, turn: turn(3) });
    await expect(controller.open(2)).resolves.toBe(false);
    expect(ui.get()).toMatchObject({ openingTurnNumber: null, viewTurnNumber: 10 });
    expect(controller.turn(2)).toBeNull();
  });

  it("shows the turn that was asked for last", async () => {
    const { controller, getTurn, ui } = setup([turn(9), turn(10)], "before-9");
    const slow = deferred<{ campaignId: string; turn: TurnSummary }>();
    getTurn.mockReturnValueOnce(slow.promise);

    const first = controller.open(2);
    const signal = getTurn.mock.calls[0]![2]!;
    await expect(controller.open(4)).resolves.toBe(true);
    slow.resolve({ campaignId, turn: turn(2) });

    await expect(first).resolves.toBe(false);
    expect(signal.aborted).toBe(true);
    expect(ui.get()).toMatchObject({ openingTurnNumber: null, viewTurnNumber: 4 });
  });

  it("keeps a turn that was read elsewhere, but not in place of a recent one", async () => {
    const { controller, getTurn, load, numbers, ui } = setup([turn(9), turn(10)], "before-9");
    controller.keep(turn(4));
    controller.keep({ ...turn(10), narration: "An old text." });
    expect(numbers()).toEqual([4, 9, 10]);
    expect(controller.turn(10)?.narration).toBe("Narration 10.");
    await expect(controller.open(4)).resolves.toBe(true);
    expect(getTurn).not.toHaveBeenCalled();
    expect(ui.get().viewTurnNumber).toBe(4);
    load(sync([turn(5), turn(6)], "before-5", "sync-2"));
    expect(controller.turn(4)).toBeNull();
  });

  it("drops a turn that is still being fetched once another one is shown", async () => {
    const { controller, getTurn, ui } = setup([turn(9), turn(10)], "before-9");
    const slow = deferred<{ campaignId: string; turn: TurnSummary }>();
    getTurn.mockReturnValueOnce(slow.promise);
    const opening = controller.open(2);
    controller.cancelOpening();
    expect(ui.get().openingTurnNumber).toBeNull();
    slow.resolve({ campaignId, turn: turn(2) });
    await expect(opening).resolves.toBe(false);
    expect(ui.get().viewTurnNumber).toBe(10);
  });

  it("ignores a turn that arrives after the campaign changed", async () => {
    const { controller, getTurn, load, ui } = setup([turn(9), turn(10)], "before-9");
    const slow = deferred<{ campaignId: string; turn: TurnSummary }>();
    getTurn.mockReturnValueOnce(slow.promise);
    const opening = controller.open(2);
    load(otherCampaign(sync([turn(1), turn(2), turn(3)])));
    slow.resolve({ campaignId, turn: turn(2) });

    await expect(opening).resolves.toBe(false);
    expect(ui.get().viewTurnNumber).toBe(10);
  });

  it("keeps opened turns while the story goes on, and forgets them after a rewind", async () => {
    const { controller, load, numbers } = setup([turn(9), turn(10)], "before-9");
    await controller.open(2);
    load(sync([turn(9), turn(10), turn(11)], "before-9", "sync-2"));
    expect(numbers()).toEqual([2, 9, 10, 11]);
    load(sync([turn(5), turn(6)], "before-5", "sync-3"));
    expect(numbers()).toEqual([5, 6]);
  });

  it("keeps opened turns when only the latest one is written again or undone", async () => {
    const { controller, load, numbers } = setup([turn(9), turn(10)], "before-9");
    await controller.open(2);
    const again = { ...turn(10), id: "00000000-0000-4000-8000-000000000910" };
    load(sync([turn(9), again], "before-9", "sync-2"));
    expect(numbers()).toEqual([2, 9, 10]);
    expect(controller.turn(10)?.id).toBe(again.id);
    load(sync([turn(8), turn(9)], "before-8", "sync-3"));
    expect(numbers()).toEqual([2, 8, 9]);
  });

  it("reads the whole story also when the place to go on from is not known any more", async () => {
    // Accepting a turn on this page leaves the recent turns without a cursor.
    const { campaignStore, controller, turns } = setup([turn(4), turn(5), turn(6)], null);
    turns.mockResolvedValueOnce({ campaignId, turns: [turn(3), turn(4), turn(5), turn(6)], nextCursor: "before-3" })
      .mockResolvedValueOnce({ campaignId, turns: [turn(1), turn(2)], nextCursor: null });
    const story = await controller.complete();
    expect(story.turns.map((item) => item.turnNumber)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(turns.mock.calls.map(([, page]) => page)).toEqual([{ limit: 200 }, { before: "before-3", limit: 200 }]);
    expect(campaignStore.store.get().turns.map((item) => item.turnNumber)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reads the whole story once for an export, page by page", async () => {
    const { campaignStore, controller, turns, ui } = setup([turn(6), turn(7)], "before-6");
    turns.mockResolvedValueOnce({ campaignId, turns: [turn(4), turn(5)], nextCursor: "before-4" })
      .mockResolvedValueOnce({ campaignId, turns: [turn(1), turn(2), turn(3)], nextCursor: null });

    const first = controller.complete();
    expect(controller.complete()).toBe(first);
    const story = await first;

    expect(story.nextCursor).toBeNull();
    expect(story.turns.map((item) => item.turnNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(turns.mock.calls).toEqual([
      [campaignId, { before: "before-6", limit: 200 }, undefined],
      [campaignId, { before: "before-4", limit: 200 }, undefined]
    ]);
    expect(campaignStore.store.get().turns.map((item) => item.turnNumber)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(ui.get().viewTurnNumber).toBe(7);
  });

  it("keeps the recent turns when the whole story cannot be read, and can try again", async () => {
    const { campaignStore, controller, turns } = setup([turn(6), turn(7)], "before-6");
    turns.mockResolvedValueOnce({ campaignId, turns: [turn(4), turn(5)], nextCursor: "before-4" })
      .mockRejectedValueOnce(new Error("offline"));
    await expect(controller.complete()).rejects.toThrow("offline");
    expect(campaignStore.store.get().turns.map((item) => item.turnNumber)).toEqual([6, 7]);

    turns.mockResolvedValueOnce({ campaignId, turns: [turn(1), turn(2), turn(3), turn(4), turn(5)], nextCursor: null });
    await expect(controller.complete()).resolves.toMatchObject({ nextCursor: null });
    expect(campaignStore.store.get().turns).toHaveLength(7);
  });

  it("stops when the server sends the same page again", async () => {
    const { controller, turns } = setup([turn(6), turn(7)], "before-6");
    turns.mockResolvedValue({ campaignId, turns: [turn(5)], nextCursor: "before-6" });
    await expect(controller.complete()).rejects.toThrow("did not advance");
    expect(turns).toHaveBeenCalledOnce();
  });

  it("does not mix pages into a story that changed meanwhile", async () => {
    const { campaignStore, controller, load, turns } = setup([turn(6), turn(7)], "before-6");
    const slow = deferred<TurnListResponse>();
    turns.mockReturnValueOnce(slow.promise);
    const old = controller.complete();
    load(sync([turn(8), turn(9)], "before-8", "sync-2"));
    slow.resolve({ campaignId, turns: [turn(1)], nextCursor: null });
    // An unfinished result says so with its cursor, and nothing is exported from it.
    await expect(old).resolves.toMatchObject({ nextCursor: "before-8" });

    turns.mockResolvedValueOnce({ campaignId, turns: [turn(7)], nextCursor: null });
    await expect(controller.complete()).resolves.toMatchObject({ nextCursor: null });
    expect(campaignStore.store.get().turns.map((item) => item.turnNumber)).toEqual([7, 8, 9]);
  });

  it("does nothing after it was disposed", async () => {
    const { controller, getTurn, turns } = setup([turn(6), turn(7)], "before-6");
    const slow = deferred<{ campaignId: string; turn: TurnSummary }>();
    getTurn.mockReturnValueOnce(slow.promise);
    const opening = controller.open(2);
    controller.dispose();
    slow.resolve({ campaignId, turn: turn(2) });
    await expect(opening).resolves.toBe(false);
    await expect(controller.open(6)).resolves.toBe(false);
    await expect(controller.complete()).resolves.toMatchObject({ turns: [] });
    expect(turns).not.toHaveBeenCalled();
  });
});
