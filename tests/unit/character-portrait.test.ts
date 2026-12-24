import { describe, expect, it } from "vitest";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { castPortraitAbout, castPortraitAppearance, characterPortraitPrompt, hasPortraitAppearance, profilePortraitAppearance } from "../../packages/domain/src/character-portrait.js";

const profile = (appearance: object) => characterProfileSchema.parse({ appearance });
const prompt = (appearance: object) => characterPortraitPrompt({ name: "Mara", appearance, genre: "Mystery", tone: "Quiet" });

describe("character portrait prompt", () => {
  it("has the template's order, the genre and the tone", () => {
    const sent = prompt(profilePortraitAppearance(profile({ clothing: "Oilskin coat", eyes: "Grey", distinguishingFeatures: ["a scar", "a raven tattoo"], ancestryOrSpecies: "Selkie" })));
    expect(sent.split("\n").slice(1, -1)).toEqual(["Ancestry or species: Selkie", "Eyes: Grey", "Distinguishing features: a scar; a raven tattoo", "Clothing: Oilskin coat", "Genre: Mystery", "Tone: Quiet"]);
    expect(sent).toContain("portrait of Mara");
  });
  it("uses other visual details only when nothing else is known", () => {
    expect(prompt({ otherVisualDetails: "Walks with a cane" })).toContain("Appearance: Walks with a cane");
    expect(prompt({ otherVisualDetails: "Walks with a cane", eyes: "Grey" })).not.toContain("cane");
  });
  it("puts a campaign edit before the authored value, and reads the older appearance text", () => {
    const authored = profile({ eyes: "Grey", hair: "Black" });
    expect(castPortraitAppearance({ profile: { "appearance.eyes": "Green" } } as never, authored)).toEqual({ eyes: "Green", hair: "Black" });
    expect(castPortraitAppearance({ profile: { "appearance.description": "Tall and pale" } } as never)).toEqual({ otherVisualDetails: "Tall and pale" });
  });
  it("adds the pronouns and, only without an appearance, the role and the free text without its game data", () => {
    const about = { pronouns: "she/her", role: "Ferry keeper", description: "Tall, with a limp. Roll a d20 for stealth." }, sent = (appearance: object) => characterPortraitPrompt({ name: "Mara", appearance, genre: "Mystery", tone: "Quiet", about }).split("\n").slice(1, -1);
    expect(sent({})).toEqual(["Pronouns: she/her", "Role: Ferry keeper", "Description: Tall, with a limp.", "Genre: Mystery", "Tone: Quiet"]);
    expect(sent({ eyes: "Grey" })).toEqual(["Pronouns: she/her", "Eyes: Grey", "Genre: Mystery", "Tone: Quiet"]);
    expect(sent({ genderPresentation: "Feminine" })).toEqual(["Gender presentation: Feminine", "Genre: Mystery", "Tone: Quiet"]);
  });
  it("reads the pronouns and the role from the story first, then from the authored profile", () => {
    const authored = characterProfileSchema.parse({ identity: { pronouns: "they/them" }, story: { role: "Pilot" } });
    expect(castPortraitAbout({ profile: { "story.role": "Ferry keeper" } } as never, { profile: authored, legacyCharacterText: "Tall." })).toEqual({ pronouns: "they/them", role: "Ferry keeper", description: "Tall." });
    expect(castPortraitAbout({ profile: {}, originProfile: { legacyCharacterText: "Short." } } as never)).toEqual({ pronouns: "", role: "", description: "Short." });
    expect(castPortraitAbout({ profile: {} } as never)).toEqual({ pronouns: "", role: "", description: "" });
  });
  it("says when there is no appearance", () => {
    expect(hasPortraitAppearance(profilePortraitAppearance(profile({})))).toBe(false);
    expect(hasPortraitAppearance({ eyes: "Grey" })).toBe(true);
  });
});
