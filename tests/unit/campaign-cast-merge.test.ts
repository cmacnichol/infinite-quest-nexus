import { describe, expect, it } from "vitest";
import { castMergeRequestSchema } from "../../packages/contracts/src/campaign-cast-merge.js";
import { castAuthoredValuesSchema, type CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { castMergeAuthoredValue, castMergeNeedsUnavailableWriter, previewCastMerge } from "../../packages/domain/src/campaign-cast-merge.js";

const id = (n: number) => `11111111-1111-4111-8111-${String(n).padStart(12, "0")}`;
function character(n: number, profile: Record<string, string> = {}, source: "observation" | "override" = "observation"): CastCharacter {
  return { id: id(n), name: `Person ${n}`, aliases: [], origin: { kind: "manual" }, profile,
    fieldSources: Object.fromEntries(Object.keys(profile).map(key => [key, source])), pinned: false, ignored: false,
    revision: 0, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null };
}

describe("cast merge tracked fields", () => {
  it("allows a lone observation to travel with an ordinary character, but blocks a conflict or source override", () => {
    const empty = character(1), observed = character(2, { "appearance.hair": "red" });
    expect(castMergeNeedsUnavailableWriter(empty, observed, previewCastMerge(empty, observed))).toBe(false);
    const conflicting = character(1, { "appearance.hair": "brown" });
    expect(castMergeNeedsUnavailableWriter(conflicting, observed, previewCastMerge(conflicting, observed))).toBe(true);
    const overridden = character(2, { "appearance.hair": "red" }, "override");
    expect(castMergeNeedsUnavailableWriter(empty, overridden, previewCastMerge(empty, overridden))).toBe(true);
  });
  it("converts a tracked feature observation to the seeded authored array shape", () => {
    const target = { ...character(1), originProfile: {} as CastCharacter["originProfile"], campaignProfile: characterProfileSchema.parse({}) };
    const source = character(2, { "appearance.distinguishingFeatures": "scar" });
    const preview = previewCastMerge(target, source);
    const field = preview.fields.find(item => item.path === "appearance.distinguishingFeatures")!;
    expect(field).toMatchObject({ source: "scar", defaultChoice: "source" });
    expect(castMergeNeedsUnavailableWriter(target, source, preview)).toBe(false);
    expect(castMergeAuthoredValue(field.path, field.source!)).toEqual(["scar"]);
    expect(castAuthoredValuesSchema.safeParse({ [field.path]: castMergeAuthoredValue(field.path, field.source!) }).success).toBe(true);
    expect(castMergeAuthoredValue(field.path, ["scar", "tattoo"])).toEqual(["scar", "tattoo"]);
  });
  it("exposes status in preview but keeps new status choices out of the public writer", () => {
    const target = character(1, { "state.status": "alive" }), source = character(2, { "state.status": "dead" });
    const preview = previewCastMerge(target, source);
    expect(preview.fields.find(field => field.path === "state.status")).toMatchObject({ target: "alive", source: "dead" });
    expect(castMergeNeedsUnavailableWriter(target, source, preview)).toBe(true);
    expect(castMergeRequestSchema.safeParse({ expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, idempotencyKey: id(10), sourceCharacterId: id(2), expectedCharacterRevision: 0, expectedSourceCharacterRevision: 0, reviewedAliases: [], choices: { "state.status": "source" } }).success).toBe(false);
  });
});
