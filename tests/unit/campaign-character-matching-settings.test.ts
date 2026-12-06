import { describe, expect, it } from "vitest";
import {
  CHARACTER_MATCHING_LIMIT_COPY,
  campaignCharacterSettingsSchema,
  characterMatchingLimitSchema,
  characterMatchingSettingSchema,
  nonCharacterRulesSchema,
  normalizeNonCharacterPhrase,
  parsePortableCampaignCharacterSettings,
  resolveCharacterMatching
} from "../../packages/contracts/src/campaign-character-settings.js";
import { charactersWorkspaceStatusSchema } from "../../packages/contracts/src/characters-workspace.js";
import { campaignCreateSchema, campaignUpdateSchema } from "../../packages/contracts/src/world-library.js";

describe("campaign matching settings", () => {
  it("normalizes Non-character phrases", () => {
    expect(normalizeNonCharacterPhrase("  The   Manager ")).toBe("manager");
    expect(normalizeNonCharacterPhrase("An Old Guard")).toBe("old guard");
    expect(normalizeNonCharacterPhrase("a crowd")).toBe("crowd");
    expect(normalizeNonCharacterPhrase("the")).toBe("the");
    expect(normalizeNonCharacterPhrase("Theodore")).toBe("theodore");
    expect(normalizeNonCharacterPhrase("the the guard")).toBe("the guard");
  });

  it("refuses duplicate Non-character rules", () => {
    expect(nonCharacterRulesSchema.safeParse(["The Manager", "manager"]).success).toBe(false);
    expect(nonCharacterRulesSchema.safeParse(["The Manager", "Old Guard"]).success).toBe(true);
  });

  it("bounds Non-character rules", () => {
    expect(nonCharacterRulesSchema.parse(["  guard  "])).toEqual(["guard"]);
    expect(nonCharacterRulesSchema.safeParse(["   "]).success).toBe(false);
    expect(nonCharacterRulesSchema.safeParse(["x".repeat(120)]).success).toBe(true);
    expect(nonCharacterRulesSchema.safeParse(["x".repeat(121)]).success).toBe(false);
    const many = Array.from({ length: 500 }, (_, index) => `phrase ${index}`);
    expect(nonCharacterRulesSchema.safeParse(many).success).toBe(true);
    expect(nonCharacterRulesSchema.safeParse([...many, "phrase 500"]).success).toBe(false);
  });

  it("accepts only the known matching settings", () => {
    expect(characterMatchingSettingSchema.options).toEqual(["confident_v3", "strict"]);
    expect(characterMatchingSettingSchema.safeParse("loose").success).toBe(false);
  });

  it("defaults matching settings", () => {
    const tracking = { characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false };
    expect(campaignCharacterSettingsSchema.parse(tracking)).toEqual({ ...tracking, characterMatching: null, nonCharacterRules: [] });
    expect(parsePortableCampaignCharacterSettings({})).toEqual({ ...tracking, characterMatching: null, nonCharacterRules: [] });
    expect(parsePortableCampaignCharacterSettings({ characterMatching: "strict", nonCharacterRules: ["the crowd"] }))
      .toEqual({ ...tracking, characterMatching: "strict", nonCharacterRules: ["the crowd"] });
    expect(() => parsePortableCampaignCharacterSettings({ nonCharacterRules: ["Guard", "the guard"] })).toThrow();
    expect(() => parsePortableCampaignCharacterSettings({ characterMatching: "loose" })).toThrow();
  });

  it.each([
    [true, null, "confident_v3", null],
    [true, "confident_v3", "confident_v3", null],
    [true, "strict", "strict", null],
    [false, null, "strict", "auto_match_disabled"],
    [false, "confident_v3", "strict", "auto_match_disabled"],
    [false, "strict", "strict", null]
  ] as const)("resolves ceiling %s and setting %s to %s limited by %s", (ceiling, setting, effective, limitedBy) => {
    expect(resolveCharacterMatching(ceiling, setting)).toEqual({ setting, effective, limitedBy });
  });

  it("carries the limit copy", () => {
    expect(characterMatchingLimitSchema.options).toEqual(["auto_match_disabled"]);
    expect(CHARACTER_MATCHING_LIMIT_COPY).toEqual({
      auto_match_disabled: "Automatic character matching is turned off for this installation."
    });
  });

  it("campaign create and update accept only the two matching values", () => {
    const create = { worldVersionId: "33333333-3333-4333-8333-333333333333", title: "Quest" };
    expect("characterMatching" in campaignCreateSchema.parse(create)).toBe(false);
    for (const characterMatching of ["confident_v3", "strict"]) {
      expect(campaignCreateSchema.parse({ ...create, characterMatching }).characterMatching).toBe(characterMatching);
      // The setting alone satisfies the "At least one field is required." check.
      expect(campaignUpdateSchema.parse({ characterMatching })).toEqual({ characterMatching });
    }
    for (const characterMatching of [null, "unique_name"]) {
      expect(campaignCreateSchema.safeParse({ ...create, characterMatching }).success).toBe(false);
      expect(campaignUpdateSchema.safeParse({ title: "Quest", characterMatching }).success).toBe(false);
    }
  });

  it("workspace status accepts the optional matching result and rejects unknown limits", () => {
    const field = charactersWorkspaceStatusSchema.shape.characterMatching;
    expect(field.parse(undefined)).toBeUndefined();
    const value = { setting: null, effective: "strict", limitedBy: "auto_match_disabled" };
    expect(field.parse(value)).toEqual(value);
    expect(field.safeParse({ ...value, limitedBy: "nope" }).success).toBe(false);
    expect(field.safeParse({ ...value, effective: "unique_name" }).success).toBe(false);
  });
});
