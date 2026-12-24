import { describe, expect, it } from "vitest";
import { castAutomaticScanStateSchema, type CastBackfillProgress } from "../../packages/contracts/src/index.js";
import { storyReading } from "../../apps/web-next/src/characters/cast-story-reading.js";

const scan = (changes: Partial<CastBackfillProgress> = {}): CastBackfillProgress =>
  ({ id: "10000000-0000-4000-8000-000000000001", fromTurn: 3, throughTurn: 12, completeTurns: 4, failedTurns: 0, pendingReviewCount: 0, status: "running", ...changes });
const reading = (state: string, untrackedTurns = 5, problem: string | null = null, current: CastBackfillProgress | null = null) =>
  storyReading({ state, untrackedTurns, problem } as never, current);

describe("the sentence about reading the earlier story", () => {
  it("is absent when reading is off or an older server does not say", () => {
    expect(storyReading(undefined, scan())).toBeNull();
    expect(reading("off")).toBeNull();
  });
  it("has words for every other state", () => {
    for (const state of castAutomaticScanStateSchema.options.filter(value => value !== "off")) expect(reading(state)?.text).toMatch(/\.$/u);
  });
  it("gives the progress of the scan at work, and says when it waits for the provider or for the player", () => {
    expect(reading("scanning", 5, null, scan())).toEqual({ text: "Reading the story for characters: 4 of 10 turns read.", action: null, moving: true });
    expect(reading("scanning", 5, null, scan({ status: "paused", pauseReason: "provider_wait" }))).toMatchObject({ text: expect.stringContaining("continues by itself"), moving: true });
    expect(reading("scanning", 5, null, scan({ status: "paused", pauseReason: "user" }))).toEqual({ text: "Reading is paused: 4 of 10 turns read.", action: null, moving: false });
  });
  it("asks the player for nothing while it starts by itself", () => {
    expect(reading("waiting", 1)).toEqual({ text: "1 earlier turn has not been read for characters yet. This starts by itself in a moment.", action: null, moving: true });
    expect(reading("checking")).toMatchObject({ action: null, moving: true });
  });
  it("says what is wrong and offers to try at once", () => {
    expect(reading("blocked", 5, "provider_unreachable")).toEqual({
      text: "5 earlier turns have not been read for characters yet. The provider did not answer. Nexus tries again by itself.", action: "Try again now", moving: true });
  });
  it("offers one button when only the player can start it", () => {
    for (const state of ["stopped", "idle"]) expect(reading(state)).toMatchObject({ action: "Read the earlier story", moving: false });
  });
  it("names turns that could not be read after the end", () => {
    expect(reading("up_to_date", 0, null, scan({ status: "complete", completeTurns: 10 }))?.text).toBe("The whole story has been read for characters.");
    expect(reading("up_to_date", 0, null, scan({ status: "failed", failedTurns: 1 }))?.text).toBe("1 turn could not be read for characters.");
  });
});
