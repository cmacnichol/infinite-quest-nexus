import { describe, expect, it } from "vitest";
import { castFieldSchema, type CastField } from "../../packages/contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { authoredPathForCastField, isLastingFieldFor, partitionAuthoredObservations, PROFILE_EDIT_PROPOSAL_REASON } from "../../packages/domain/src/campaign-cast-profile-proposals.js";

const observation = (field: CastField, value = "v") => ({ field, value });
const protagonist = { origin: { kind: "protagonist" as const, selectedCharacterId: null } };
const seeded = (profile: Record<string, any>) => ({ origin: { kind: "world" as const, worldVersionId: "11111111-1111-4111-8111-111111111111", entityId: "mara" },
  campaignProfile: characterProfileSchema.parse(profile) });

describe("profile edit proposals", () => {
  it("uses the reason the review inbox reads", () => expect(PROFILE_EDIT_PROPOSAL_REASON).toBe("profile_edit_proposal"));
  it("the Starting Character observes only situation fields and proposes every other field", () => {
    const all = castFieldSchema.options.map(field => observation(field));
    const { observe, propose } = partitionAuthoredObservations(protagonist, all, () => undefined);
    expect(observe.map(item => item.field)).toEqual(["story.goals", "state.location", "state.condition", "state.clothing"]);
    expect(propose.map(item => item.field)).toEqual(["identity.pronouns", "story.role", "story.background", "story.personality",
      "story.motivations", "story.voiceAndMannerisms", "appearance.description"]);
  });
  it("a Starting Cast Character proposes fixed fields that have an authored value and observes the rest", () => {
    const subject = seeded({ story: { role: "the guard" }, appearance: { otherVisualDetails: "a scar" } });
    const { observe, propose } = partitionAuthoredObservations(subject, [observation("story.role"), observation("story.background"),
      observation("state.location"), observation("appearance.description")], () => undefined);
    expect(propose.map(item => item.field)).toEqual(["story.role"]);
    expect(observe.map(item => item.field)).toEqual(["story.background", "state.location", "appearance.description"]);
  });
  it("Discovered and Added Characters observe everything", () => {
    for (const origin of [{ kind: "discovered" as const }, { kind: "manual" as const }]) {
      const all = castFieldSchema.options.map(field => observation(field));
      expect(partitionAuthoredObservations({ origin }, all, () => "same")).toEqual({ observe: all, propose: [] });
      expect(isLastingFieldFor({ origin }, "story.role")).toBe(false);
    }
  });
  it("a proposal equal to the current authored value is dropped", () => {
    const { observe, propose } = partitionAuthoredObservations(protagonist, [observation("story.role", "  The Guard "), observation("story.background", "new")],
      field => field === "story.role" ? "the guard" : "old");
    expect(observe).toEqual([]);
    expect(propose).toEqual([observation("story.background", "new")]);
  });
  it("appearance.description maps to appearance.otherVisualDetails", () => {
    expect(authoredPathForCastField("appearance.description")).toBe("appearance.otherVisualDetails");
    expect(authoredPathForCastField("story.background")).toBe("story.background");
  });
});
