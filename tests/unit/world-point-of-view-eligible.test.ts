import { describe, expect, it } from "vitest";
import { playableCharacterSchema, worldContentSchema, worldPointOfViewEligible } from "../../packages/contracts/src/world-library.js";
import { withoutPlayableCharacterPhotos } from "../../packages/database/src/world-repository.js";
import { mergeCharacter } from "../../packages/database/src/authoring-world-apply-adapter.js";

const entry = { id: "nia", name: "Nia", characterText: "A scholar." };

describe("world pointOfViewEligible", () => {
  it("defaults eligibility from Character use", () => {
    expect(worldPointOfViewEligible({ campaignUse: "supporting" })).toBe(false);
    expect(worldPointOfViewEligible({ campaignUse: "playable" })).toBe(true);
    expect(worldPointOfViewEligible({ campaignUse: "both" })).toBe(true);
    expect(worldPointOfViewEligible({})).toBe(true);
    expect(worldPointOfViewEligible({ campaignUse: "playable", pointOfViewEligible: false })).toBe(false);
    expect(worldPointOfViewEligible({ campaignUse: "supporting", pointOfViewEligible: true })).toBe(true);
  });

  it("validates the world field", () => {
    expect(() => playableCharacterSchema.parse({ ...entry, pointOfViewEligible: "yes" })).toThrow();
    expect(playableCharacterSchema.parse({ ...entry, pointOfViewEligible: false }).pointOfViewEligible).toBe(false);
    expect(playableCharacterSchema.parse(entry)).not.toHaveProperty("pointOfViewEligible");
  });

  it("mergeCharacter keeps the stored pointOfViewEligible when the candidate omits it", () => {
    const content = worldContentSchema.parse({
      schemaVersion: 1,
      world: { title: "W", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
      playableCharacters: [{ ...entry, pointOfViewEligible: false }, { id: "other", name: "Other", characterText: "" }],
      entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [],
      defaults: { selectedCharacterId: null, initialLocation: "" }
    });
    const candidate = playableCharacterSchema.parse({ ...entry, characterText: "Rewritten." });
    const merged = mergeCharacter(content, candidate, "nia");
    expect(merged.playableCharacters[0]).toMatchObject({ characterText: "Rewritten.", pointOfViewEligible: false });
    const changed = mergeCharacter(content, playableCharacterSchema.parse({ ...entry, pointOfViewEligible: true }), "nia");
    expect(changed.playableCharacters[0]).toMatchObject({ pointOfViewEligible: true });
    const untouched = mergeCharacter(content, playableCharacterSchema.parse({ id: "other", name: "Other", characterText: "x" }), "other");
    expect(untouched.playableCharacters[1]).not.toHaveProperty("pointOfViewEligible");
  });

  it("mergeCharacter takes the lists that the author reviewed, and keeps where the character came from", () => {
    const content = worldContentSchema.parse({
      schemaVersion: 1,
      world: { title: "W", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
      playableCharacters: [{ ...entry, campaignUse: "playable", startingCastDefault: true, alwaysInContext: false, source: { type: "infinite-worlds-json" } }],
      entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [],
      defaults: { selectedCharacterId: null, initialLocation: "" }
    });
    const reviewed = playableCharacterSchema.parse({ ...entry, campaignUse: "both", startingCastDefault: false, alwaysInContext: true, source: { type: "other" } });
    expect(mergeCharacter(content, reviewed, "nia").playableCharacters[0]).toMatchObject({
      campaignUse: "both", startingCastDefault: false, alwaysInContext: true, source: { type: "infinite-worlds-json" }
    });
  });

  it("mergeCharacter stores a candidate-supplied flag on a new entry and leaves an absent one absent", () => {
    const content = worldContentSchema.parse({
      schemaVersion: 1,
      world: { title: "W", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
      playableCharacters: [], entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [],
      defaults: { selectedCharacterId: null, initialLocation: "" }
    });
    const merged = mergeCharacter(content, playableCharacterSchema.parse({ ...entry, pointOfViewEligible: true }));
    expect(merged.playableCharacters).toHaveLength(1);
    expect(merged.playableCharacters[0]).toMatchObject({ pointOfViewEligible: true });
    const plain = mergeCharacter(content, playableCharacterSchema.parse(entry));
    expect(plain.playableCharacters[0]).not.toHaveProperty("pointOfViewEligible");
  });

  it("keeps the flag when photo links are stripped from a world write", () => {
    const content = worldContentSchema.parse({
      schemaVersion: 1,
      world: { title: "W", genre: "", tone: "", premise: "", backgroundStory: "", firstAction: "", rules: "" },
      playableCharacters: [{ ...entry, pointOfViewEligible: false, photoAssetId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" }],
      entities: [], relationships: [], rpgStats: [], defaultTriggers: [], eventTriggers: [], assets: [],
      defaults: { selectedCharacterId: null, initialLocation: "" }
    });
    const stripped = withoutPlayableCharacterPhotos(content).playableCharacters[0]!;
    expect(stripped).toMatchObject({ pointOfViewEligible: false });
    expect(stripped).not.toHaveProperty("photoAssetId");
  });
});
