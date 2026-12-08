import { describe, expect, it } from "vitest";
import { POINT_OF_VIEW_SITUATION_VERSION, pointOfViewSituationSchema } from "../../packages/contracts/src/campaign-cast-context.js";

const block = {
  version: POINT_OF_VIEW_SITUATION_VERSION, characterId: "7c0b6b0e-4c6f-4d8f-9a55-1f2f3c4d5e6f", name: "Iven", asOfTurn: 4,
  fields: [
    { field: "state.location", value: "the square", source: "observation", turnNumber: 3 },
    { field: "state.condition", value: "winded", source: "user_edit", turnNumber: 2 },
    { field: "state.clothing", value: "a grey cloak", source: "observation", turnNumber: 1 },
    { field: "story.goals", value: "Find the ferryman", source: "observation", turnNumber: 3 },
    { field: "state.status", value: "alive", source: "user_edit", turnNumber: 0 }
  ]
};

describe("pointOfViewSituationSchema", () => {
  it("accepts a block with all five situation fields", () => {
    expect(pointOfViewSituationSchema.parse(block)).toEqual(block);
  });
  it("rejects a stable field such as story.personality", () => {
    expect(pointOfViewSituationSchema.safeParse({ ...block, fields: [{ field: "story.personality", value: "wry", source: "observation", turnNumber: 1 }] }).success).toBe(false);
  });
  it("rejects extra keys", () => {
    expect(pointOfViewSituationSchema.safeParse({ ...block, extra: true }).success).toBe(false);
    expect(pointOfViewSituationSchema.safeParse({ ...block, fields: [{ ...block.fields[0], evidenceId: "x" }] }).success).toBe(false);
  });
});
