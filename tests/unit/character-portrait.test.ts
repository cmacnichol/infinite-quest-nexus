import { describe, expect, it } from "vitest";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { castPortraitAbout, castPortraitAppearance, characterPortraitPrompt, hasPortraitAppearance, profilePortraitAppearance } from "../../packages/domain/src/character-portrait.js";

const profile = (appearance: object) => characterProfileSchema.parse({ appearance });
const CLOTHES = "Clothing: a plain shirt that covers the shoulders and suits the genre", OR_CLOTHES = "Clothing: as described above, otherwise a plain shirt that covers the shoulders and suits the genre";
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
  it("asks for a plain shirt when no clothes are recorded, and lets a free text name them", () => {
    const lines = (appearance: object, genre = "Mystery") => characterPortraitPrompt({ name: "Mara", appearance, genre, tone: "" }).split("\n").filter((entry) => entry.startsWith("Clothing"));
    expect(lines({ eyes: "Grey" })).toEqual([CLOTHES]);
    expect(lines({})).toEqual([CLOTHES]);
    expect(lines({ eyes: "Grey" }, "")).toEqual(["Clothing: a plain shirt that covers the shoulders"]);
    expect(lines({ clothing: "Oilskin coat" })).toEqual(["Clothing: Oilskin coat"]);
    expect(lines({ clothing: " " })).toEqual([CLOTHES]);
    expect(lines({ otherVisualDetails: "A tall man in a red coat" })).toEqual([OR_CLOTHES]);
  });
  it.each([
    [{ ancestryOrSpecies: "grey wolf", eyes: "Amber" }], [{ ancestryOrSpecies: "clockwork robot", genderPresentation: "male" }], [{ ancestryOrSpecies: "non-human spirit" }],
    [{ hair: "Thick grey fur" }], [{ otherVisualDetails: "An old wolf that follows the woman from the ferry" }]
  ])("says nothing about clothes for an animal or a machine: %j", (appearance) => { expect(prompt(appearance)).not.toContain("Clothing"); });
  it.each([
    [{ ancestryOrSpecies: "half-elf" }], [{ ancestryOrSpecies: "Norwegian", genderPresentation: "Woman" }], [{ ancestryOrSpecies: "Human" }],
    [{ hair: "Raven-black" }], [{ hair: "Raven hair", distinguishingFeatures: "a wolf tattoo" }]
  ])("asks for a plain shirt for a person: %j", (appearance) => { expect(prompt(appearance).split("\n")).toContain(CLOTHES); });
  it("reads the role and the free text for it when there is no appearance", () => {
    const sent = (role: string) => characterPortraitPrompt({ name: "Asker", appearance: {}, genre: "Mystery", tone: "", about: { pronouns: "he/him", role, description: "" } });
    expect(sent("Loyal dog")).not.toContain("Clothing"); expect(sent("Ferry keeper")).toContain(OR_CLOTHES);
  });
  it("keeps the recorded clothes of an animal", () => { expect(prompt({ ancestryOrSpecies: "grey wolf", clothing: "a leather collar" })).toContain("Clothing: a leather collar"); });
  it("puts a campaign edit before the authored value, and reads the older appearance text", () => {
    const authored = profile({ eyes: "Grey", hair: "Black" });
    expect(castPortraitAppearance({ profile: { "appearance.eyes": "Green" } } as never, authored)).toEqual({ eyes: "Green", hair: "Black" });
    expect(castPortraitAppearance({ profile: { "appearance.description": "Tall and pale" } } as never)).toEqual({ otherVisualDetails: "Tall and pale" });
  });
  it("adds the pronouns and, only without an appearance, the role and the free text without its game data", () => {
    const about = { pronouns: "she/her", role: "Ferry keeper", description: "Tall, with a limp. Roll a d20 for stealth." }, sent = (appearance: object) => characterPortraitPrompt({ name: "Mara", appearance, genre: "Mystery", tone: "Quiet", about }).split("\n").slice(1, -1);
    expect(sent({})).toEqual(["Pronouns: she/her", "Role: Ferry keeper", "Description: Tall, with a limp.", OR_CLOTHES, "Genre: Mystery", "Tone: Quiet"]);
    expect(sent({ eyes: "Grey" })).toEqual(["Pronouns: she/her", "Eyes: Grey", CLOTHES, "Genre: Mystery", "Tone: Quiet"]);
    expect(sent({ genderPresentation: "Feminine" })).toEqual(["Gender presentation: Feminine", CLOTHES, "Genre: Mystery", "Tone: Quiet"]);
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
