import { describe, expect, it } from "vitest";
import { castComparisonFieldLabel } from "../../packages/client-core/src/characters/profile-fields.js";
import { castTrackedFieldSchema, castAuthoredPathSchema } from "../../packages/contracts/src/campaign-cast.js";

describe("cast comparison field labels", () => {
  const paths = [...new Set([...castTrackedFieldSchema.options, ...castAuthoredPathSchema.options])];

  it("gives every merge preview path a readable label", () => {
    for (const path of paths) expect(castComparisonFieldLabel(path), path).not.toMatch(/^[a-z]+\.[a-zA-Z.]+$/u);
    expect(castComparisonFieldLabel("state.status")).toBe("Status");
  });

  it("keeps labels unique so two fields never read the same", () => {
    const labels = paths.map(castComparisonFieldLabel);
    expect(labels.filter((label, index) => labels.indexOf(label) !== index)).toEqual([]);
    expect(castComparisonFieldLabel("state.clothing")).toBe("Current clothing");
    expect(castComparisonFieldLabel("appearance.clothing")).toBe("Typical clothing");
  });

  it("falls back to the shared descriptor label", () => {
    expect(castComparisonFieldLabel("story.role")).toBe("Role");
  });
});
