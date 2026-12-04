import { describe, expect, it } from "vitest";
import { normalizeGeneratedPlayableCharacter } from "../../packages/domain/src/character-authoring.js";
import { playableCharacterSchema } from "@infinite-quest/contracts";
import { pointOfViewChoiceFromBox, pointOfViewChoiceOf, pointOfViewToWrite, shownPointOfView } from "../../packages/client-core/src/characters/point-of-view-eligibility.js";

describe("Available as point of view write rule", () => {
  it("shows the author's choice, else the stored value, else the default for the list", () => {
    expect(shownPointOfView(undefined, "playable")).toBe(true);
    expect(shownPointOfView(undefined, "both")).toBe(true);
    expect(shownPointOfView(undefined, "supporting")).toBe(false);
    expect(shownPointOfView(false, "playable")).toBe(false);
    expect(shownPointOfView(true, "supporting")).toBe(true);
    expect(shownPointOfView(undefined, "playable", false)).toBe(false);
    expect(shownPointOfView(false, "supporting", true)).toBe(true);
  });

  it("a click that matches the shown default is no choice; any other click is one", () => {
    expect(pointOfViewChoiceFromBox(undefined, true, "playable")).toBeNull();
    expect(pointOfViewChoiceFromBox(undefined, false, "playable")).toBe(false);
    expect(pointOfViewChoiceFromBox(undefined, true, "supporting")).toBe(true);
    expect(pointOfViewChoiceFromBox(false, false, "playable")).toBeNull();
    expect(pointOfViewChoiceFromBox(false, true, "supporting")).toBe(true);
  });

  it("writes the choice, else the stored value, else no key", () => {
    expect(pointOfViewToWrite(undefined, null)).toBe("omit");
    expect(pointOfViewToWrite(false, null)).toBe(false);
    expect(pointOfViewToWrite(undefined, false)).toBe(false);
    expect(pointOfViewToWrite(false, true)).toBe(true);
  });

  it("keeps an explicit untick across playable → supporting → playable", () => {
    let use: "playable" | "supporting" = "playable";
    const choice = pointOfViewChoiceFromBox(undefined, false, use);
    use = "supporting";
    expect(shownPointOfView(undefined, use, choice)).toBe(false);
    expect(pointOfViewToWrite(undefined, choice)).toBe(false);
    use = "playable";
    expect(shownPointOfView(undefined, use, choice)).toBe(false);
    expect(pointOfViewToWrite(undefined, choice)).toBe(false);
  });

  it("an untouched box follows the list's default across moves and writes nothing", () => {
    expect(shownPointOfView(undefined, "supporting", null)).toBe(false);
    expect(shownPointOfView(undefined, "both", null)).toBe(true);
    expect(pointOfViewToWrite(undefined, null)).toBe("omit");
  });

  it("clicking back to the default clears the choice, so the box follows later moves", () => {
    const unticked = pointOfViewChoiceFromBox(undefined, false, "playable");
    expect(unticked).toBe(false);
    const reticked = pointOfViewChoiceFromBox(undefined, true, "playable");
    expect(reticked).toBeNull();
    expect(shownPointOfView(undefined, "supporting", reticked)).toBe(false);
    expect(pointOfViewToWrite(undefined, reticked)).toBe("omit");
  });

  it("recovers the choice from a written value, so a re-rendered editor shows it", () => {
    expect(pointOfViewChoiceOf(undefined, undefined)).toBeNull();
    expect(pointOfViewChoiceOf(undefined, false)).toBe(false);
    expect(pointOfViewChoiceOf(false, false)).toBeNull();
    expect(pointOfViewChoiceOf(false, true)).toBe(true);
  });
});

describe("generated characters never originate pointOfViewEligible", () => {
  const generated = { character: { name: "Sera", profile: { identity: { aliases: [], pronouns: "" }, story: { role: "Guide.", background: "Raised on the roads.", personality: "Careful.", motivations: "Keep travelers safe." } }, pointOfViewEligible: true } };
  it("drops a model-emitted key when there is no current character", () => {
    expect(normalizeGeneratedPlayableCharacter(generated, "sera")).not.toHaveProperty("pointOfViewEligible");
  });
  it("only echoes the current character's stored value", () => {
    const current = playableCharacterSchema.parse({ id: "sera", name: "Sera", characterText: "x", pointOfViewEligible: false });
    expect(normalizeGeneratedPlayableCharacter(generated, "sera", current).pointOfViewEligible).toBe(false);
    const keyless = playableCharacterSchema.parse({ id: "sera", name: "Sera", characterText: "x" });
    expect(normalizeGeneratedPlayableCharacter(generated, "sera", keyless)).not.toHaveProperty("pointOfViewEligible");
  });
});
