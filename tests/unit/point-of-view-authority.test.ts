import { describe, expect, it } from "vitest";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { generationCharacterAuthoritySchema } from "../../packages/application/src/memory/generation-context.js";
import { castCharacterAuthority, castVisualReference, pointOfViewProfileFingerprint } from "../../packages/domain/src/point-of-view-authority.js";

const person = (overrides: Partial<CastCharacter> = {}): CastCharacter => ({
  id: "11111111-1111-4111-8111-111111111111", name: "Mara", aliases: ["The Ferryman's Daughter"], origin: { kind: "observed" } as never,
  profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: 3, ...overrides
});
const authored = characterProfileSchema.parse({
  identity: { pronouns: "she/her" },
  story: { role: "Smuggler", background: "Grew up on the river.", goals: "Buy back the ferry.", keyRelationships: "Owes Alden a favour." },
  appearance: { hair: "Short red hair", distinguishingFeatures: ["A burned left hand"], clothing: "An oilskin coat" }
});

describe("point-of-view character authority", () => {
  it("projects an unseeded character from its folded profile", () => {
    const authority = castCharacterAuthority(person({ profile: {
      "identity.pronouns": "she/her", "story.role": "Smuggler", "appearance.hair": "Red", "appearance.distinguishingFeatures": "A burned hand",
      "appearance.description": "Wiry and weathered."
    } }));
    expect(generationCharacterAuthoritySchema.parse(authority)).toEqual(authority);
    expect(authority).toMatchObject({ source: "cast_profile", name: "Mara", characterText: "", profile: {
      identity: { aliases: ["The Ferryman's Daughter"], pronouns: "she/her" }, story: { role: "Smuggler" },
      appearance: { hair: "Red", distinguishingFeatures: ["A burned hand"], otherVisualDetails: "Wiry and weathered." }
    } });
  });

  it("starts from the campaign profile and lets the effective stable value win", () => {
    const authority = castCharacterAuthority(person({ campaignProfile: authored,
      profile: { "story.role": "Harbour master", "appearance.hair": "Grey hair", "story.goals": "Buy back the ferry." },
      fieldSources: { "story.role": "campaign_edit", "appearance.hair": "override", "story.goals": "authored" } }));
    expect(authority.profile).toMatchObject({
      story: { role: "Harbour master", background: "Grew up on the river.", keyRelationships: "Owes Alden a favour." },
      appearance: { hair: "Grey hair", distinguishingFeatures: ["A burned left hand"], clothing: "An oilskin coat" }
    });
  });

  it("leaves the recorded situation to the situation block and keeps an authored goal", () => {
    const situation = { "state.location": "The north quay", "state.condition": "Feverish", "state.clothing": "A stolen uniform", "state.status": "alive" } as const;
    const observed = castCharacterAuthority(person({ campaignProfile: authored, profile: { ...situation, "story.goals": "Find the traitor." },
      fieldSources: { "story.goals": "observation" } }));
    const text = JSON.stringify(observed);
    for (const value of [...Object.values(situation).filter((entry) => entry !== "alive"), "Find the traitor.", "Buy back the ferry."]) expect(text).not.toContain(value);
    const kept = castCharacterAuthority(person({ campaignProfile: authored, profile: { ...situation, "story.goals": "Buy back the ferry." },
      fieldSources: { "story.goals": "authored" } }));
    expect(kept.profile?.story.goals).toBe("Buy back the ferry.");
  });

  it("drops mechanics language and fields outside the profile", () => {
    const profile = characterProfileSchema.parse({ ...authored, rpgStats: { strength: 18 },
      story: { ...authored.story, background: "Grew up on the river. Deals 2d6 damage with a knife." } });
    const authority = castCharacterAuthority(person({ campaignProfile: profile }));
    expect(authority.profile?.story.background).toBe("Grew up on the river.");
    expect(JSON.stringify(authority)).not.toMatch(/2d6|rpgStats|strength/u);
  });

  it("a thin character yields a name and an empty profile", () => {
    const authority = castCharacterAuthority(person({ aliases: [] }));
    expect(authority).toEqual({ source: "cast_profile", name: "Mara", characterText: "", profile: characterProfileSchema.parse({}), omittedExtensionFieldCount: 0 });
    expect(castCharacterAuthority(person({ name: "2d6" })).name).toBe("Unnamed character");
  });

  it("uses a seeded character's plain guidance only when the profile is empty", () => {
    const originProfile = { legacyCharacterText: "A quiet river smuggler." } as CastCharacter["originProfile"];
    expect(castCharacterAuthority(person({ originProfile, campaignProfile: characterProfileSchema.parse({}) })).characterText).toBe("A quiet river smuggler.");
    expect(castCharacterAuthority(person({ originProfile, campaignProfile: authored })).characterText).toBe("");
  });

  it("pointOfViewProfileFingerprint follows the profile and ignores cast bookkeeping", () => {
    const before = pointOfViewProfileFingerprint(castCharacterAuthority(person({ campaignProfile: authored })));
    expect(before).toMatch(/^[0-9a-f]{64}$/u);
    expect(pointOfViewProfileFingerprint(castCharacterAuthority(person({ campaignProfile: authored, revision: 9, lastObservedTurn: 8, pinned: true })))).toBe(before);
    expect(pointOfViewProfileFingerprint(castCharacterAuthority(person({ campaignProfile: authored, profile: { "story.role": "Judge" } })))).not.toBe(before);
  });

  it("describes appearance for an illustration, and nothing when there is none", () => {
    const reference = castVisualReference(person({ campaignProfile: authored }), 900);
    expect(reference).toContain("Name: Mara"); expect(reference).toContain("Hair: Short red hair");
    expect(castVisualReference(person({ profile: { "story.role": "Smuggler" } }), 900)).toBe("");
    expect(castVisualReference(person({ campaignProfile: authored }), 40).length).toBeLessThanOrEqual(40);
  });
});
