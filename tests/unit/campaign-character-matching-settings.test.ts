import { describe, expect, it } from "vitest";
import {
  campaignCharacterSettingsSchema,
  characterMatchingSettingSchema,
  nonCharacterRulesSchema,
  normalizeNonCharacterPhrase,
  parsePortableCampaignCharacterSettings
} from "../../packages/contracts/src/campaign-character-settings.js";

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
});
