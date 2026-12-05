import { describe, expect, it } from "vitest";
import { trackingSettingView } from "../../packages/client-core/src/characters/tracking-setting.js";

describe("Character tracking setting view", () => {
  it("labels and help copy match exactly", () => {
    const view = trackingSettingView(undefined, "track_and_use");
    expect(view.value).toBe("track_and_use");
    expect(view.options.map(option => [option.value, option.label])).toEqual([
      ["off", "Off"], ["track", "Track characters"], ["track_and_use", "Track and use in story"]
    ]);
    expect(view.help).toBe("Track and use in story sends supporting characters to the story only when Story Memory is on. The point-of-view character's situation is always sent.");
    expect(view.options.every(option => option.disabledReason === null)).toBe(true);
    expect(view.statusLine).toBe("");
  });

  it("null shows Installation default", () => {
    const view = trackingSettingView({ setting: null, effective: "track_and_use", limitedBy: null }, null);
    expect(view.value).toBeNull();
    expect(view.statusLine).toBe("Character tracking: Installation default (Track and use in story).");
  });

  it("context_disabled shows its reason in the status line and keeps the option enabled", () => {
    const view = trackingSettingView({ setting: "track_and_use", effective: "track_and_use", limitedBy: "context_disabled" }, "track_and_use");
    expect(view.statusLine).toBe("Character tracking: Track and use in story. Character context is turned off for this installation.");
    expect(view.options.find(option => option.value === "track_and_use")?.disabledReason).toBeNull();
  });

  it("discovery_disabled keeps a track campaign working as Track characters (mentions still recorded)", () => {
    const view = trackingSettingView({ setting: "track", effective: "track", limitedBy: "discovery_disabled" }, "track");
    expect(view.statusLine).toBe("Character tracking: Track characters. Character discovery is turned off for this installation.");
    expect(view.options.every(option => option.disabledReason === null)).toBe(true);
  });

  it("editing_disabled disables every option with its reason", () => {
    const view = trackingSettingView({ setting: "track", effective: "off", limitedBy: "editing_disabled" }, "track");
    expect(view.options.map(option => option.disabledReason)).toEqual(Array(3).fill("Character editing is turned off for this installation."));
    expect(view.statusLine).toBe("Character tracking: Track characters (working as Off). Character editing is turned off for this installation.");
  });
});
