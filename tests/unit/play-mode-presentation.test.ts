import { describe, expect, it } from "vitest";
import { playModeOptions } from "../../packages/client-core/src/play-mode.js";

const summary = (options: ReturnType<typeof playModeOptions>) => options.map((o) => [o.value, o.label, o.disabled]);

describe("play mode presentation", () => {
  it("playModeOptions offers Game and Storyteller", () => {
    expect(summary(playModeOptions({ current: "flexible_action", activeTurnNumber: 0, includeActionOnly: true }))).toEqual([
      ["action_only", "Game — Action only", false],
      ["flexible_action", "Game — Flexible", false],
      ["flexible_scene", "Storyteller", false]
    ]);
    expect(summary(playModeOptions({ current: "flexible_action", activeTurnNumber: 0, includeActionOnly: false }))).toEqual([
      ["flexible_action", "Game", false],
      ["flexible_scene", "Storyteller", false]
    ]);
  });

  it("locks the other Play Mode after the first turn", () => {
    const storyteller = playModeOptions({ current: "flexible_scene", activeTurnNumber: 2, includeActionOnly: true });
    expect(storyteller.map((o) => o.disabled)).toEqual([true, true, false]);
    const game = playModeOptions({ current: "action_only", activeTurnNumber: 2, includeActionOnly: true });
    expect(game.map((o) => o.disabled)).toEqual([false, false, true]);
  });

  it("a new campaign is never locked", () => {
    expect(playModeOptions({ current: null, activeTurnNumber: 5, includeActionOnly: true }).some((o) => o.disabled)).toBe(false);
    expect(playModeOptions({ current: "flexible_scene", activeTurnNumber: 0, includeActionOnly: true }).some((o) => o.disabled)).toBe(false);
  });
});
