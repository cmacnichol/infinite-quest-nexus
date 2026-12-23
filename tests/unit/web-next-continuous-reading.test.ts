import { describe, expect, it, vi } from "vitest";
import { NexusApiError, type CampaignProjection } from "../../packages/client-core/src/index.js";
import type { TurnSummary } from "../../packages/contracts/src/index.js";
import type { ReaderHistoryApi } from "../../packages/client-web/src/index.js";
import { createContinuousReading } from "../../apps/web-next/src/story/continuous-reading.js";
import { storyCampaignId as campaignId, storyTurn as turn, storyTurnId, storyTurns as turnsFrom } from "../helpers/story-turns.js";

const projectionOf = (turns: readonly TurnSummary[], id = campaignId): Readonly<CampaignProjection> =>
  ({ campaign: { id, activeTurnNumber: turns.at(-1)?.turnNumber ?? 0 }, turns }) as unknown as CampaignProjection;

/** A story with `last` turns. The server sends the anchor and up to nine neighbors. */
function setup(last: number, resident = turnsFrom(Math.max(1, last - 4), last)) {
  let token = "history-1";
  const getSceneWindow = vi.fn<ReaderHistoryApi["getSceneWindow"]>(async (_campaign, { anchorTurnNumber, anchorTurnId, direction }) => {
    const [first, end] = direction === "older" ? [Math.max(1, anchorTurnNumber - 9), anchorTurnNumber] : [anchorTurnNumber, Math.min(last, anchorTurnNumber + 9)];
    return {
      campaignId, anchor: { turnNumber: anchorTurnNumber, id: anchorTurnId }, direction, turns: turnsFrom(first, end),
      hasMore: direction === "older" ? first > 1 : end < last, historyToken: token
    };
  });
  const getTurn = vi.fn<ReaderHistoryApi["getTurn"]>();
  const onChange = vi.fn();
  const reading = createContinuousReading({ getSceneWindow, getTurn }, onChange);
  reading.start(projectionOf(resident), resident.at(-1)!);
  return { reading, getSceneWindow, getTurn, onChange, resident, numbers: () => reading.turns().map((item) => item.turnNumber), setToken: (next: string) => { token = next; } };
}

const refused = (code: string) => new NexusApiError("conflict", { statusCode: 409, domainCode: code });

describe("reading several turns in one piece", () => {
  it("begins with the recent turns and offers older ones", () => {
    const { reading, numbers } = setup(20);
    expect(numbers()).toEqual([16, 17, 18, 19, 20]);
    expect(reading.group()).toEqual({ older: true, newer: false, loading: null, failed: null });
  });

  it("has nothing to offer around a short story, and nothing at all once it stopped", () => {
    const { reading } = setup(3, turnsFrom(1, 3));
    expect(reading.group()).toEqual({ older: false, newer: false, loading: null, failed: null });
    reading.stop();
    expect(reading.turns()).toEqual([]);
    expect(reading.group()).toBeNull();
  });

  it("goes back by a group and forward again, one request at a time", async () => {
    const { reading, getSceneWindow, numbers, onChange } = setup(20);
    const loading = reading.load("older");
    expect(reading.group()).toMatchObject({ loading: "older" });
    await reading.load("older");
    expect(getSceneWindow).toHaveBeenCalledExactlyOnceWith(campaignId, { anchorTurnNumber: 16, anchorTurnId: storyTurnId(16), direction: "older", neighborLimit: 9 }, expect.any(AbortSignal));
    await loading;
    expect(numbers()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(reading.group()).toEqual({ older: true, newer: true, loading: null, failed: null });
    expect(onChange).toHaveBeenCalledTimes(2);

    await reading.load("newer");
    expect(getSceneWindow.mock.calls[1]![1]).toMatchObject({ anchorTurnNumber: 16, direction: "newer", historyToken: "history-1" });
    expect(numbers()).toEqual([16, 17, 18, 19, 20]);
    expect(reading.group()).toMatchObject({ newer: false });
  });

  it("shows an older turn alone until its neighbors are asked for", async () => {
    const { reading, numbers, resident } = setup(20);
    reading.start(projectionOf(resident), turn(4));
    expect(numbers()).toEqual([4]);
    expect(reading.group()).toMatchObject({ older: true, newer: true });
    await reading.load("newer");
    expect(numbers()).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
  });

  it.each([
    ["request", new Error("offline"), "Couldn't load this scene group. Try again."],
    ["history", refused("reader_history_changed"), "Story history changed. Retry this scene group."],
    ["protocol", Object.assign(new Error("odd"), { name: "ZodError" }), "Couldn't use this scene group. Try again."]
  ])("keeps the scenes after a %s failure and can try again", async (_, error, text) => {
    const { reading, getSceneWindow, numbers } = setup(20);
    getSceneWindow.mockRejectedValueOnce(error);
    await reading.load("older");
    expect(numbers()).toEqual([16, 17, 18, 19, 20]);
    expect(reading.group()).toMatchObject({ failed: { direction: "older", text } });
    await reading.retry();
    expect(reading.group()).toMatchObject({ failed: null });
    expect(numbers()[0]).toBe(7);
    await reading.retry();
    expect(getSceneWindow).toHaveBeenCalledTimes(2);
  });

  it("reads a replaced scene again before it asks for its neighbors", async () => {
    const { reading, getSceneWindow, getTurn, numbers } = setup(20);
    const replaced = turn(16, { id: storyTurnId(16, 1), narration: "Another version." });
    getSceneWindow.mockRejectedValueOnce(refused("reader_anchor_changed"));
    await reading.load("older");
    expect(reading.group()).toMatchObject({ failed: { text: "This scene was replaced. Refresh the scene group to continue." } });

    getTurn.mockRejectedValueOnce(new Error("offline"));
    await reading.retry();
    expect(reading.group()).toMatchObject({ failed: { text: "Couldn't load this scene group. Try again." } });

    getTurn.mockResolvedValueOnce({ campaignId, turn: replaced });
    getSceneWindow.mockResolvedValueOnce({
      campaignId, anchor: { turnNumber: 16, id: replaced.id }, direction: "older", turns: [...turnsFrom(7, 15), replaced], hasMore: true, historyToken: "history-2"
    });
    await reading.retry();
    expect(numbers()).toEqual([7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
    expect(reading.turns().at(-1)?.id).toBe(replaced.id);
  });

  it("takes a new turn in when the page ends with the latest one", async () => {
    const { reading, numbers, resident } = setup(20);
    reading.sync(projectionOf([...resident, turn(21)]), null);
    expect(numbers()).toEqual([16, 17, 18, 19, 20, 21]);

    await reading.load("older");
    const older = numbers();
    reading.sync(projectionOf([...resident, turn(21), turn(22)]), null);
    expect(numbers()).toEqual(older);
    expect(reading.group()).toMatchObject({ newer: true });
  });

  it("leaves the scene that is being read on the page when a new turn comes", async () => {
    const { reading, numbers, resident, getSceneWindow, setToken } = setup(20, turnsFrom(8, 20));
    expect(numbers()).toEqual(turnsFrom(11, 20).map((item) => item.turnNumber));
    await reading.load("older");
    await reading.load("newer");
    const shown = numbers();
    getSceneWindow.mockClear();
    setToken("history-2");
    reading.sync(projectionOf([...resident, turn(21)]), shown[0]!);
    expect(numbers()).toEqual(shown);
    expect(reading.group()).toMatchObject({ newer: true });
    // What the server said about the story before that turn does not count any more.
    await reading.load("newer");
    expect(getSceneWindow.mock.calls[0]![1]).not.toHaveProperty("historyToken");

    reading.start(projectionOf(resident), resident.at(-1)!);
    reading.sync(projectionOf([...resident, turn(21)]), 12);
    expect(numbers()).toEqual(turnsFrom(12, 21).map((item) => item.turnNumber));
  });

  it("shows a corrected text in its place", () => {
    const { reading, numbers, resident } = setup(20);
    reading.sync(projectionOf(resident.map((item) => item.turnNumber === 18 ? { ...item, narration: "Corrected." } : item)), null);
    expect(numbers()).toEqual([16, 17, 18, 19, 20]);
    expect(reading.turns()[2]?.narration).toBe("Corrected.");
  });

  it("begins again after an undone turn, a rewind that went on, and in another campaign", async () => {
    const { reading, numbers } = setup(20);
    await reading.load("older");
    reading.sync(projectionOf(turnsFrom(15, 19)), null);
    expect(numbers()).toEqual([15, 16, 17, 18, 19]);

    // The old turn 19 is gone, so the turns before it can be others as well.
    const other = [...turnsFrom(15, 17), turn(18, { id: storyTurnId(18, 1) }), turn(19, { id: storyTurnId(19, 1) }), turn(20, { id: storyTurnId(20, 1) })];
    reading.sync(projectionOf(other), null);
    expect(reading.turns().map((item) => item.id)).toEqual(other.map((item) => item.id));

    reading.sync(projectionOf(turnsFrom(1, 2), "99999999-9999-4999-8999-999999999999"), null);
    expect(numbers()).toEqual([1, 2]);
  });

  it("ignores scenes that arrive after the reader went elsewhere", async () => {
    const { reading, numbers, onChange, resident } = setup(20);
    const loading = reading.load("older");
    reading.start(projectionOf(resident), turn(4));
    onChange.mockClear();
    await loading;
    expect(numbers()).toEqual([4]);
    expect(onChange).not.toHaveBeenCalled();
  });
});
