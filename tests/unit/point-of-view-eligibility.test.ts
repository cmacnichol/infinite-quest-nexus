import { describe, expect, it } from "vitest";
import { normalizeGeneratedPlayableCharacter } from "../../packages/domain/src/character-authoring.js";
import { playableCharacterSchema } from "@infinite-quest/contracts";
import { pointOfViewAfterMove, pointOfViewToWrite, shownPointOfView } from "../../packages/client-core/src/characters/point-of-view-eligibility.js";

describe("Available as point of view write rule", () => {
  it("shows the stored value, else the default for the list", () => {
    expect(shownPointOfView(undefined, "playable")).toBe(true);
    expect(shownPointOfView(undefined, "both")).toBe(true);
    expect(shownPointOfView(undefined, "supporting")).toBe(false);
    expect(shownPointOfView(false, "playable")).toBe(false);
    expect(shownPointOfView(true, "supporting")).toBe(true);
  });

  it("omits the key for a box that matches the shown value and writes the stored value when there is one", () => {
    expect(pointOfViewToWrite(undefined, true, "playable")).toBe("omit");
    expect(pointOfViewToWrite(undefined, false, "supporting")).toBe("omit");
    expect(pointOfViewToWrite(false, false, "playable")).toBe(false);
  });

  it("writes a box that differs from the shown value", () => {
    expect(pointOfViewToWrite(undefined, false, "playable")).toBe(false);
    expect(pointOfViewToWrite(undefined, true, "supporting")).toBe(true);
    expect(pointOfViewToWrite(false, true, "playable")).toBe(true);
  });

  it("follows the default across a move unless the author made a choice, which is kept", () => {
    expect(pointOfViewAfterMove(undefined, true, "playable", "supporting")).toBe(false);
    expect(pointOfViewAfterMove(undefined, false, "supporting", "both")).toBe(true);
    expect(pointOfViewAfterMove(undefined, false, "playable", "supporting")).toBe(false);
    expect(pointOfViewAfterMove(undefined, true, "supporting", "playable")).toBe(true);
    expect(pointOfViewAfterMove(false, false, "playable", "supporting")).toBe(false);
  });

  it("settles the untick, retick then move sequence the same way in both apps", () => {
    // No stored value, a playable character: reticking returns the box to the shown value, so the move makes it follow the new default.
    const box = pointOfViewAfterMove(undefined, true, "playable", "supporting");
    expect(box).toBe(false);
    expect(pointOfViewToWrite(undefined, box, "supporting")).toBe("omit");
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
