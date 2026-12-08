import { describe, expect, it } from "vitest";
import { matchingSettingView } from "../../packages/client-core/src/characters/matching-setting.js";

const LIMIT = "Automatic matching is turned off for this installation.";

describe("Character matching setting view", () => {
  it("offers both options with their labels and help", () => {
    const view = matchingSettingView({ setting: "strict", effective: "strict", limitedBy: null }, "strict");
    expect(view.value).toBe("strict");
    expect(view.options).toEqual([
      { value: "confident_v3", label: "Automatic when confident", help: "Clear matches are made for you and can be undone. Unclear names still wait for your answer.", disabledReason: null },
      { value: "strict", label: "Always ask", help: "Every new name waits for your answer.", disabledReason: null }
    ]);
    expect(view.statusLine).toBe("Character matching: Always ask.");
  });

  it("shows what is in effect until the campaign chooses, and the choice after that", () => {
    const status = { setting: null, effective: "confident_v3", limitedBy: null } as const;
    expect(matchingSettingView(status, null).value).toBe("confident_v3");
    expect(matchingSettingView(status, "strict").value).toBe("strict");
    expect(matchingSettingView(undefined, null).value).toBe("confident_v3");
    expect(matchingSettingView({ setting: null, effective: "strict", limitedBy: "auto_match_disabled" }, null).value).toBe("strict");
  });

  it("with automatic matching off for the installation, disables only the automatic option and keeps the stored choice", () => {
    const view = matchingSettingView({ setting: "confident_v3", effective: "strict", limitedBy: "auto_match_disabled" }, "confident_v3");
    expect(view.value).toBe("confident_v3");
    expect(view.options.map(option => [option.value, option.disabledReason])).toEqual([["confident_v3", LIMIT], ["strict", null]]);
    expect(view.statusLine).toBe(`Character matching: Automatic when confident (working as Always ask). ${LIMIT}`);
  });

  it("gives the upgrade notice only to a campaign without a choice that matches automatically", () => {
    expect(matchingSettingView({ setting: null, effective: "confident_v3", limitedBy: null }, null).upgradeNotice).toBe(true);
    expect(matchingSettingView({ setting: null, effective: "strict", limitedBy: "auto_match_disabled" }, null).upgradeNotice).toBe(false);
    expect(matchingSettingView({ setting: "confident_v3", effective: "confident_v3", limitedBy: null }, "confident_v3").upgradeNotice).toBe(false);
    expect(matchingSettingView({ setting: "strict", effective: "strict", limitedBy: null }, "strict").upgradeNotice).toBe(false);
    expect(matchingSettingView({ setting: null, effective: "confident_v3", limitedBy: null }, "strict").upgradeNotice).toBe(false);
    expect(matchingSettingView(undefined, null).upgradeNotice).toBe(false);
  });

  it("has no status line without a status", () => { expect(matchingSettingView(undefined, "strict").statusLine).toBe(""); });
});
