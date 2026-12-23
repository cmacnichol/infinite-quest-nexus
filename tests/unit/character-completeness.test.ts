import { describe, expect, it } from "vitest";
import { characterCompleteness } from "../../packages/contracts/src/character-completeness.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";

const all = ["background", "personality", "motivation", "appearance"];
const profile = (value: unknown) => characterProfileSchema.parse(value);

describe("character completeness", () => {
  it.each([
    ["a name alone", { characterText: "" }, "name_only", all],
    ["the name repeated as text", { characterText: " Ansel " }, "name_only", all],
    ["an empty profile", { characterText: "", profile: profile({}) }, "name_only", all],
    ["text alone", { characterText: "A clerk who counts lanterns." }, "needs_expansion", all],
    ["unsorted notes alone", { characterText: "", profile: profile({ unclassifiedNotes: "A clerk." }) }, "needs_expansion", all],
    ["a relationship alone", { characterText: "", profile: profile({ story: { relationships: "Trusts Mira." } }) }, "needs_expansion", all],
    ["appearance alone", { characterText: "", profile: profile({ appearance: { distinguishingFeatures: ["a scar"] } }) }, "needs_expansion", ["background", "personality", "motivation"]],
    ["background and appearance", { characterText: "", profile: profile({ story: { background: "A clerk." }, appearance: { eyes: "grey" } }) }, "needs_expansion", ["personality", "motivation"]],
    ["every section", { characterText: "", profile: profile({ story: { role: "Clerk", voiceAndMannerisms: "Dry", goals: "Sleep" }, appearance: { hair: "white" } }) }, "complete", []]
  ])("reads %s", (_label, entry, level, missing) => {
    expect(characterCompleteness({ name: "Ansel", ...entry })).toEqual({ level, missing });
  });
});
