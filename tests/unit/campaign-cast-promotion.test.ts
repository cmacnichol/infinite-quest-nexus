import { describe, expect, it } from "vitest";
import { castPromoteSchema, castPromotionRefusalSchema } from "../../packages/contracts/src/campaign-cast-promotion.js";
import { castAuthoredPathSchema } from "../../packages/contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { PROMOTION_REFUSALS, promotionRefusalText } from "../../packages/client-core/src/characters/promotion.js";
import { NexusApiError } from "../../packages/client-core/src/errors.js";
import { worldCharacterValue } from "../../packages/domain/src/campaign-cast-promotion.js";

describe("promotion contract", () => {
  const base = { worldId: "00000000-0000-4000-8000-000000000001", expectedDraftRevision: 1, expectedCastRevision: 1,
    expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, expectedCharacterRevision: 1,
    mode: "add", selections: [{ destinationPath: "name", sourcePath: "name" }], idempotencyKey: "a" };
  it("rejects duplicate destination selections and replace without a target", () => {
    expect(castPromoteSchema.safeParse({ ...base, selections: [...base.selections, ...base.selections] }).success).toBe(false);
    expect(castPromoteSchema.safeParse({ ...base, mode: "replace" }).success).toBe(false);
    expect(castPromoteSchema.safeParse(base).success).toBe(true);
  });
  it("has room for every field at once", () => {
    const paths = ["name", "identity.aliases", "story.goals", ...castAuthoredPathSchema.options];
    expect(castPromoteSchema.safeParse({ ...base, selections: paths.map(path => ({ destinationPath: path, sourcePath: path })) }).success).toBe(true);
  });
});

describe("the value a world character gets", () => {
  const paths = ["identity.aliases", "story.goals", ...castAuthoredPathSchema.options];
  const list = (path: string) => path === "identity.aliases" || path === "appearance.distinguishingFeatures";
  const stored = (path: string, value: unknown) => {
    const [section, key] = path.split("."), profile = characterProfileSchema.parse(key ? { [section!]: { [key]: value } } : { [section!]: value }) as Record<string, unknown>;
    return key ? (profile[section!] as Record<string, unknown>)[key] : profile[section!];
  };
  it.each(paths)("offers %s only when a world character stores that same value", path => {
    // From one word to far too long, as one text and as a list.
    const texts = [1, 200, 201, 2_000, 2_001, 20_000, 20_001, 200_000, 200_001].map(length => "a".repeat(length));
    const values = list(path) ? [...texts.map(text => [text]), ...[2, 20, 21, 50, 51].map(count => Array.from({ length: count }, (_, index) => `Entry ${index}`))] : texts;
    for (const value of values) {
      const offered = worldCharacterValue(path, value)!;
      expect(offered.value).toEqual(value);
      if (offered.unselectableReason) { expect(offered.unselectableReason).toBe("world_limit"); expect(() => stored(path, value)).toThrow(); } else expect(stored(path, value)).toEqual(value);
    }
    expect(worldCharacterValue(path, values[0])).not.toHaveProperty("unselectableReason");
    expect(worldCharacterValue(path, values.at(-1))).toMatchObject({ unselectableReason: "world_limit" });
  });
  it("turns the cast's one text of distinguishing features into a list", () => {
    expect(worldCharacterValue("appearance.distinguishingFeatures", "A scar; An anchor tattoo ;")).toEqual({ value: ["A scar", "An anchor tattoo"] });
    expect(worldCharacterValue("appearance.distinguishingFeatures", " ; ")).toBeNull();
    // A semicolon in any other field is text.
    expect(worldCharacterValue("story.role", "Guide; keeper")).toEqual({ value: "Guide; keeper" });
  });
  it("offers nothing for an empty value, and marks game mechanics", () => {
    for (const value of ["", "  ", [], null, undefined, 3, ["a", 1]]) expect(worldCharacterValue("story.role", value)).toBeNull();
    expect(worldCharacterValue("story.role", "Rolls 2d6 for hits")).toEqual({ value: "Rolls 2d6 for hits", unselectableReason: "mechanics_language" });
    expect(worldCharacterValue("name", "a".repeat(201))).toMatchObject({ unselectableReason: "world_limit" });
  });
});

describe("a refused save, in words", () => {
  const refused = (fields: unknown, domainCode = "cast_invalid_request") => new NexusApiError("Check the character fields and request limits.", { statusCode: 422, domainCode, details: { fields } });
  it("names each field and why", () => {
    expect(promotionRefusalText(refused([{ path: "appearance.distinguishingFeatures", code: "invalid_type" }, { path: "appearance.clothing", code: "world_limit" }])))
      .toBe("Nothing was saved to the world draft. “Distinguishing features” is not in the form that a world character needs. “Typical clothing” is too long or has too many entries.");
  });
  it("finds the field in the path of the whole world, and names it once", () => {
    expect(promotionRefusalText(refused([{ path: "playableCharacters.4.profile.identity.aliases.0", code: "too_big" }, { path: "playableCharacters.4.profile.identity.aliases.7", code: "too_big" }])))
      .toBe("Nothing was saved to the world draft. “Aliases” is too long or has too many entries.");
    expect(promotionRefusalText(refused([{ path: "playableCharacters", code: "too_big" }]))).toContain("already has as many characters as a world can hold");
  });
  it("leaves an answer without fields to the server's own message", () => {
    for (const error of [refused(undefined), refused([]), new Error("offline"), null, undefined, "text"]) expect(promotionRefusalText(error)).toBeNull();
    expect(promotionRefusalText(refused(undefined, "cast_world_character_unavailable"))).toContain("no longer available");
  });
  it("has words for every reason of the contract", () => {
    expect(Object.keys(PROMOTION_REFUSALS).sort()).toEqual([...castPromotionRefusalSchema.options].sort());
  });
});
