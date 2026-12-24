import { describe, expect, it } from "vitest";
import { characterProfileSchema } from "../../packages/contracts/src/index.js";
import { checkFleshOutProposal, fleshOutEligiblePaths, fleshOutMissingPaths } from "../../packages/domain/src/cast-flesh-out.js";

const profile = (value: object = {}) => characterProfileSchema.parse(value);
const world = (campaignProfile: object = {}, tracked = {}) => ({ origin: { kind: "starting_cast", worldCharacterId: "w", worldVersionId: "v" }, campaignProfile: profile(campaignProfile), profile: tracked }) as never;
const person = (kind: string, tracked = {}) => ({ origin: { kind, selectedCharacterId: null }, profile: tracked }) as never;
const NEVER = ["name", "identity.aliases", "state.location", "state.condition", "state.status", "appearance.description", "unclassifiedNotes"];

describe("which fields Flesh out offers", () => {
  it.each([["Starting", person("protagonist"), profile()], ["world", world(), null], ["Discovered", person("discovered"), null], ["Added", person("manual"), null]])("never offers a name, where they are, their condition or notes of a %s Character", (_name, who, starting) => {
    const paths = fleshOutEligiblePaths(who, starting);
    expect(paths).toContain("story.role"); expect(paths).toContain("appearance.eyes");
    for (const path of NEVER) expect(paths).not.toContain(path);
  });
  it("offers goals to everyone, and the current clothing to a character that has no usual clothing", () => {
    expect(fleshOutEligiblePaths(person("protagonist"), profile())).toEqual(expect.arrayContaining(["story.goals", "appearance.clothing"])); expect(fleshOutEligiblePaths(person("protagonist"), profile())).not.toContain("state.clothing");
    expect(fleshOutEligiblePaths(world(), null)).toEqual(expect.arrayContaining(["story.goals", "appearance.clothing"])); expect(fleshOutEligiblePaths(world({ story: { goals: "Win the race" } }), null)).not.toContain("story.goals");
    expect(fleshOutEligiblePaths(person("manual"), null)).toEqual(expect.arrayContaining(["story.goals", "state.clothing"]));
  });
  it("needs a value for every field but goals and the two open-ended ones", () => {
    const paths = fleshOutEligiblePaths(person("manual"), null);
    expect(fleshOutMissingPaths(paths, ["story.role"])).toEqual(paths.filter(path => !["story.role", "story.goals", "story.otherGuidance", "appearance.otherVisualDetails"].includes(path)));
    expect(fleshOutMissingPaths(paths, [])).toEqual(expect.arrayContaining(["story.personality", "story.background", "appearance.eyes", "appearance.hair", "state.clothing"]));
  });
  it("leaves out a field that has a value, in the profile or as a tracked value", () => {
    const filled = { story: { role: "Guard" }, appearance: { distinguishingFeatures: ["A scar"] } };
    for (const paths of [fleshOutEligiblePaths(world(filled, { "appearance.eyes": "blue" }), null), fleshOutEligiblePaths(person("protagonist", { "appearance.eyes": "blue" }), profile(filled))]) {
      for (const path of ["story.role", "appearance.distinguishingFeatures", "appearance.eyes"]) expect(paths).not.toContain(path);
      expect(paths).toContain("appearance.hair");
    }
    expect(fleshOutEligiblePaths(person("discovered", { "story.role": "Guard", "appearance.hair": " " }), null)).not.toContain("story.role");
    expect(fleshOutEligiblePaths(person("discovered", { "appearance.hair": " " }), null)).toContain("appearance.hair");
  });
  it("leaves out a field the story speaks about, also without one agreed value", () => {
    expect(fleshOutEligiblePaths(person("discovered"), null, ["appearance.eyes"])).not.toContain("appearance.eyes");
  });
  it("offers nothing for a Starting Character whose profile is not known", () => { expect(fleshOutEligiblePaths(person("protagonist"), null)).toEqual([]); });
});

describe("whether a proposal may be shown", () => {
  const check = (input: Partial<Parameters<typeof checkFleshOutProposal>[0]>) => checkFleshOutProposal({ path: "appearance.eyes", value: "blue eyes", eligiblePaths: ["appearance.eyes", "story.background", "appearance.distinguishingFeatures"], hasProfile: false, names: ["Mara"], pronouns: undefined, evidence: [], ...input });
  it("sets the tag from the evidence", () => {
    expect(check({ evidence: [{ quote: "Mara has blue eyes." }] })).toEqual({ ok: true, tag: "story", value: "blue eyes" });
    expect(check({})).toEqual({ ok: true, tag: "suggested", value: "blue eyes" });
  });
  it("drops a value whose quote does not support it, and does not turn it into a suggestion", () => {
    for (const evidence of [[{ quote: "Mara has green eyes." }], [{ quote: "Ilya has blue eyes." }], [undefined], [{ quote: "Mara has blue eyes." }, undefined]]) expect(check({ evidence })).toEqual({ ok: false, reason: "unsupported" });
  });
  it("drops a field that is not offered, an empty value and one that is too long", () => {
    expect(check({ path: "story.goals" })).toMatchObject({ reason: "unavailable" });
    expect(check({ value: "  " })).toMatchObject({ ok: false });
    expect(check({ value: "a".repeat(2001) })).toEqual({ ok: false, reason: "too_long" });
  });
  it("keeps a value that has line breaks or speaks of a secret", () => {
    expect(check({ path: "story.background", value: "Raised at sea.\n\nNow  a secret replacement rower. " })).toEqual({ ok: true, tag: "suggested", value: "Raised at sea. Now a secret replacement rower." });
    expect(check({ path: "appearance.distinguishingFeatures", value: "A scar\nA limp", hasProfile: true })).toMatchObject({ value: ["A scar", "A limp"] });
  });
  it("takes goals and clothing as suggestions only, and as short as a turn sends them", () => {
    const goals = (value: string, evidence: { quote: string }[] = []) => check({ path: "story.goals", eligiblePaths: ["story.goals"], value, evidence });
    expect(goals("To win the race.")).toMatchObject({ tag: "suggested" }); expect(goals("a".repeat(601))).toEqual({ ok: false, reason: "too_long" });
    expect(goals("To win the race.", [{ quote: "Mara wants to win the race." }])).toEqual({ ok: false, reason: "unsupported" });
  });
  it("drops hidden reasoning", () => { expect(check({ value: "blue <think>canary</think>" })).toEqual({ ok: false, reason: "unsafe" }); });
  it("stores distinguishing features the way the character does", () => {
    const features = { path: "appearance.distinguishingFeatures", value: "A scar; a limp" };
    expect(check({ ...features, hasProfile: true })).toMatchObject({ value: ["A scar", "a limp"] }); expect(check(features)).toMatchObject({ value: "A scar; a limp" });
  });
  it("drops a suggestion that uses other pronouns than the recorded ones", () => {
    const background = (value: string, pronouns: string | undefined) => check({ path: "story.background", value, pronouns }).ok;
    expect(background("He was raised at sea.", "she/her")).toBe(false); expect(background("She was raised at sea.", "she/her")).toBe(true);
    expect(background("Her brother left when he was twelve.", "she/her")).toBe(true); expect(background("He was raised at sea.", undefined)).toBe(true);
  });
});
