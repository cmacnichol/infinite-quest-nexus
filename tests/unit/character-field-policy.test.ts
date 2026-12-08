import { describe, expect, it } from "vitest";
import { castTrackedFieldSchema, characterProfileSchema, playableCharacterSchema, type CastDetail } from "../../packages/contracts/src/index.js";
import { fieldPolicy, MECHANICS_PATH, POINT_OF_VIEW_PATH, STARTING_POINT_OF_VIEW_REASON, playModeForTurnControl, subjectFieldPolicies, subjectFields, type CharacterPolicyContext } from "../../packages/client-core/src/characters/field-policy.js";
import { actionPolicy } from "../../packages/client-core/src/characters/action-policy.js";
import { PROFILE_FIELDS, STATUS_FIELD, SUPPORTING_FIELDS } from "../../packages/client-core/src/characters/profile-fields.js";
import { startingSubject, type CharacterSubject, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";

const id = "10000000-0000-4000-8000-000000000001";
const detail = (): CastDetail => ({ character: { id, name: "Mira", aliases: ["M"], origin: { kind: "manual" }, profile: {}, revision: 3, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 4, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null });
const profile = (): StartingProfile => ({ name: "Mira", profile: characterProfileSchema.parse({}), revision: 1 });
const context = (overrides: Partial<CharacterPolicyContext> = {}): CharacterPolicyContext => ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, ...overrides });
const world = (campaignUse?: "playable" | "supporting" | "both"): CharacterSubject => {
  const entry = playableCharacterSchema.parse({ id: "mira", name: "Mira", characterText: "" });
  if (campaignUse) entry.campaignUse = campaignUse; else delete (entry as { campaignUse?: string }).campaignUse;
  return { host: "world", entry };
};
const starting = (withDetail = true): CharacterSubject => startingSubject(profile(), withDetail ? detail() : null);
const cast = (origin: "startingCast" | "discovered" | "added", edit: (d: CastDetail) => void = () => {}): CharacterSubject => { const d = detail(); edit(d); return { host: "campaign", origin, detail: d }; };
const review: CharacterSubject = { host: "review", origin: "added" };
const campaignSubjects = (): CharacterSubject[] => [starting(), cast("startingCast"), cast("discovered"), cast("added")];
const STATE_PATHS = ["state.location", "state.condition", "state.clothing"];
const pick = (policy: ReturnType<typeof fieldPolicy>) => ({ kind: policy.kind, writeTarget: policy.writeTarget, visible: policy.visible, editable: policy.editable, lockedReason: policy.lockedReason });

describe("fieldPolicy", () => {
  it("derives Play Mode from turn control", () => {
    expect(playModeForTurnControl("flexible_scene")).toBe("storyteller");
    expect(playModeForTurnControl("action_only")).toBe("game");
    expect(playModeForTurnControl("flexible_action")).toBe("game");
  });

  it("writes every world field to the world draft", () => {
    for (const field of subjectFields(world())) {
      const kind = field.path === "name" || field.path === "identity.aliases" ? "identity" : "authored";
      expect(pick(fieldPolicy(world(), field.path, context())), field.path).toEqual({ kind, writeTarget: "world-draft", visible: true, editable: true, lockedReason: null });
    }
  });

  it("shows world mechanics only for Playable Characters", () => {
    for (const use of ["playable", "both", undefined] as const) expect(fieldPolicy(world(use), MECHANICS_PATH, context())).toMatchObject({ kind: "mechanics", writeTarget: "world-draft", visible: true, editable: true, lockedReason: null });
    expect(fieldPolicy(world("supporting"), MECHANICS_PATH, context())).toMatchObject({ kind: "mechanics", writeTarget: "world-draft", visible: false, editable: false });
  });

  it("routes Starting Character identity and stable fields to the profile", () => {
    expect(pick(fieldPolicy(starting(), "name", context()))).toEqual({ kind: "identity", writeTarget: "profile", visible: true, editable: true, lockedReason: null });
    expect(fieldPolicy(starting(), "identity.aliases", context())).toMatchObject({ kind: "identity", writeTarget: "profile" });
    expect(pick(fieldPolicy(starting(), "story.role", context()))).toEqual({ kind: "authored", writeTarget: "profile", visible: true, editable: true, lockedReason: null });
    expect(fieldPolicy(starting(), "unclassifiedNotes", context())).toMatchObject({ kind: "authored", writeTarget: "profile" });
    expect(fieldPolicy(starting(), "story.goals", context())).toMatchObject({ kind: "state", writeTarget: "profile", visible: true, editable: true });
  });

  it("keeps today's Starting Character routing when cast writes are off", () => {
    for (const field of PROFILE_FIELDS) expect(fieldPolicy(starting(), field.path, context()).writeTarget, field.path).toBe("profile");
  });

  it("shows Starting Character situation from the story only when the cast detail is present", () => {
    for (const path of STATE_PATHS) {
      expect(pick(fieldPolicy(starting(), path, context())), path).toEqual({ kind: "state", writeTarget: "none", visible: true, editable: false, lockedReason: "Updated by the story." });
      expect(fieldPolicy(starting(false), path, context()), path).toMatchObject({ kind: "state", visible: false, editable: false });
    }
  });

  it("routes Starting Character situation to cast once the server allows it", () => {
    const allowed = context({ startingCharacterCastWrites: true });
    expect(pick(fieldPolicy(starting(), "story.goals", allowed))).toEqual({ kind: "state", writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
    expect(pick(fieldPolicy(starting(), "state.location", allowed))).toEqual({ kind: "state", writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
    expect(fieldPolicy(starting(), "story.role", allowed).writeTarget).toBe("profile");
  });

  it("Starting Character without cast detail routes story.goals to profile, and Pin is not visible", () => {
    const allowed = context({ startingCharacterCastWrites: true });
    expect(fieldPolicy(starting(false), "story.goals", allowed)).toMatchObject({ writeTarget: "profile", editable: true });
    expect(actionPolicy(starting(false), "pin", allowed).visible).toBe(false);
  });

  it("the Starting Character's situation fields and status are editable State Edits routed to cast-edit", () => {
    const allowed = context({ startingCharacterCastWrites: true });
    for (const path of [...STATE_PATHS, "state.status", "story.goals"]) expect(pick(fieldPolicy(starting(), path, allowed)), path).toEqual({ kind: "state", writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
    expect(subjectFields(starting()).map((field) => field.path)).toContain("state.status");
    expect(fieldPolicy(starting(), "state.status", context())).toMatchObject({ writeTarget: "none", editable: false, lockedReason: "Updated by the story." });
  });

  it("keeps the Starting Character's stable fields on the profile", () => {
    const allowed = context({ startingCharacterCastWrites: true });
    for (const path of ["name", "identity.aliases", "story.role", "story.background", "appearance.hair", "unclassifiedNotes"]) expect(fieldPolicy(starting(), path, allowed).writeTarget, path).toBe("profile");
  });

  it("the status field offers exactly Alive, Dead, Missing and Departed", () => {
    expect(STATUS_FIELD).toMatchObject({ path: "state.status", label: "Status", section: "Current situation", input: "select" });
    expect(STATUS_FIELD.options).toEqual([{ value: "alive", label: "Alive" }, { value: "dead", label: "Dead" }, { value: "missing", label: "Missing" }, { value: "departed", label: "Departed" }]);
    for (const origin of ["startingCast", "discovered", "added"] as const) expect(subjectFields(cast(origin)).map((field) => field.path), origin).toContain("state.status");
    expect(fieldPolicy(cast("startingCast"), "state.status", context())).toMatchObject({ kind: "state", writeTarget: "cast-edit", editable: true });
    expect(fieldPolicy(cast("discovered"), "state.status", context())).toMatchObject({ kind: "state", writeTarget: "cast-edit", editable: true });
  });

  it("offers Discovered and Added Characters only fields the cast edit can save", () => {
    for (const origin of ["added", "discovered"] as const) for (const field of subjectFields(cast(origin)))
      if (field.path !== "name" && field.path !== "identity.aliases") expect(castTrackedFieldSchema.safeParse(field.path).success, `${origin} ${field.path}`).toBe(true);
    for (const path of ["appearance.clothing", "appearance.equipmentAndAccessories"]) expect(subjectFields(cast("added")).map((field) => field.path)).not.toContain(path);
  });

  it("every campaign character takes structured appearance, and older text can only be read or removed", () => {
    for (const origin of ["discovered", "added", "startingCast"] as const) {
      expect(subjectFields(cast(origin)).map((field) => field.path), origin).toContain("appearance.distinguishingFeatures");
      expect(fieldPolicy(cast(origin), "appearance.description", context()), origin).toMatchObject({ editable: true, removeOnly: true });
      expect(fieldPolicy(cast(origin), "appearance.eyes", context()), origin).not.toHaveProperty("removeOnly");
    }
  });

  it("an Added Character shows and routes appearance.hair as a cast-edit correction", () => {
    for (const origin of ["added", "discovered"] as const) {
      expect(subjectFields(cast(origin)).map((field) => field.path), origin).toEqual(expect.arrayContaining(["appearance.hair", "appearance.eyes"]));
      expect(pick(fieldPolicy(cast(origin), "appearance.hair", context())), origin).toEqual({ kind: "correction", writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
    }
    expect(subjectFields(cast("startingCast")).filter((field) => field.path === "appearance.hair")).toHaveLength(1);
    expect(fieldPolicy(cast("startingCast"), "appearance.hair", context()).writeTarget).toBe("authored-profile");
  });

  it("maps Starting Cast fields through the seeded field policy", () => {
    const subject = cast("startingCast");
    const expected: Record<string, string> = { name: "identity", "identity.aliases": "identity", "story.role": "authored", unclassifiedNotes: "authored", "story.goals": "state", "state.location": "state", "appearance.description": "correction", "something.else": "correction" };
    for (const [path, kind] of Object.entries(expected)) expect(pick(fieldPolicy(subject, path, context())), path).toEqual({ kind, writeTarget: "authored-profile", visible: true, editable: true, lockedReason: null });
  });

  it("routes Discovered and Added fields to cast edits", () => {
    for (const origin of ["discovered", "added"] as const) {
      const subject = cast(origin);
      for (const [path, kind] of [["name", "identity"], ["identity.aliases", "identity"], ["story.goals", "state"], ["state.location", "state"], ["state.condition", "state"], ["state.clothing", "state"], ["story.role", "correction"], ["appearance.description", "correction"]] as const) {
        expect(pick(fieldPolicy(subject, path, context())), `${origin} ${path}`).toEqual({ kind, writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
      }
    }
  });

  it("hides mechanics in Storyteller and on everyone but the Starting Character", () => {
    for (const subject of campaignSubjects()) for (const playMode of ["game", "storyteller"] as const) {
      const policy = fieldPolicy(subject, MECHANICS_PATH, context({ playMode }));
      const origin = subject.host === "campaign" ? subject.origin : null;
      expect(policy, `${origin} ${playMode}`).toMatchObject({ kind: "mechanics", writeTarget: "none", visible: origin === "starting" && playMode === "game", editable: false });
    }
    expect(pick(fieldPolicy(starting(), MECHANICS_PATH, context({ playMode: "game" })))).toEqual({ kind: "mechanics", writeTarget: "none", visible: true, editable: false, lockedReason: null });
    expect(fieldPolicy(starting(), MECHANICS_PATH, context({ generationActive: true }))).toMatchObject({ editable: false, lockedReason: "Finish or resolve the current generation before editing characters." });
  });

  it("treats a review candidate as a new Added Character", () => {
    for (const field of subjectFields(review)) {
      const policy = fieldPolicy(review, field.path, context({ editing: false, generationActive: true }));
      expect(policy, field.path).toMatchObject({ kind: fieldPolicy(cast("added"), field.path, context()).kind, writeTarget: "none", visible: true, editable: true, lockedReason: null });
    }
    expect(fieldPolicy(review, MECHANICS_PATH, context()).visible).toBe(false);
  });

  it("locks every campaign write while generation is active", () => {
    const generating = context({ generationActive: true });
    for (const subject of campaignSubjects()) for (const policy of subjectFieldPolicies(subject, generating)) {
      expect(policy, policy.path).toMatchObject({ editable: false, lockedReason: "Finish or resolve the current generation before editing characters." });
      expect(policy.writeTarget, policy.path).toBe(fieldPolicy(subject, policy.path, context()).writeTarget);
    }
    for (const policy of subjectFieldPolicies(world(), generating)) expect(policy, policy.path).toMatchObject({ editable: true, lockedReason: null });
  });

  it("explains locks for disabled editing, removed and merged characters", () => {
    const disabled = "Character editing is disabled. Saved characters remain available to read.";
    expect(fieldPolicy(cast("added"), "name", context({ editing: false, generationActive: true }))).toMatchObject({ editable: false, writeTarget: "cast-edit", lockedReason: disabled });
    expect(fieldPolicy(starting(false), "name", context({ editing: false }))).toMatchObject({ editable: false, writeTarget: "profile", lockedReason: disabled });
    expect(fieldPolicy(world(), "name", context({ editing: false }))).toMatchObject({ editable: true, lockedReason: null });
    const removed = cast("discovered", (d) => { d.character.removed = true; });
    expect(fieldPolicy(removed, "story.role", context({ generationActive: true }))).toMatchObject({ editable: false, lockedReason: "This character was removed. Restore it to edit." });
    const merged = cast("startingCast", (d) => { d.character.mergedIntoCharacterId = id; });
    expect(fieldPolicy(merged, "story.role", context())).toMatchObject({ editable: false, writeTarget: "authored-profile", lockedReason: "This character was merged into another character." });
  });

  it("Available as point of view has its own entry: a cast edit, locked on for the Starting Character, hidden in Game", () => {
    const story = context({ playMode: "storyteller" });
    for (const subject of [cast("startingCast"), cast("discovered"), cast("added")])
      expect(pick(fieldPolicy(subject, POINT_OF_VIEW_PATH, story))).toEqual({ kind: "identity", writeTarget: "cast-edit", visible: true, editable: true, lockedReason: null });
    // With or without its cast record (Cast editing off), the Starting Character's box is shown, locked on and never written.
    for (const subject of [starting(), starting(false)])
      expect(pick(fieldPolicy(subject, POINT_OF_VIEW_PATH, story))).toEqual({ kind: "identity", writeTarget: "none", visible: true, editable: false, lockedReason: STARTING_POINT_OF_VIEW_REASON });
    // Game campaigns hide it (D-R26); the world editor and review keep their own handling.
    for (const subject of campaignSubjects()) expect(fieldPolicy(subject, POINT_OF_VIEW_PATH, context()).visible).toBe(false);
    expect(fieldPolicy(review, POINT_OF_VIEW_PATH, story).visible).toBe(false);
    expect(fieldPolicy(world("supporting"), POINT_OF_VIEW_PATH, context())).toMatchObject({ visible: true, editable: true, writeTarget: "world-draft" });
    // The shared locks disable it.
    expect(fieldPolicy(cast("discovered"), POINT_OF_VIEW_PATH, context({ playMode: "storyteller", generationActive: true }))).toMatchObject({ editable: false, lockedReason: "Finish or resolve the current generation before editing characters." });
    expect(fieldPolicy(cast("added"), POINT_OF_VIEW_PATH, context({ playMode: "storyteller", editing: false }))).toMatchObject({ editable: false, lockedReason: "Character editing is disabled. Saved characters remain available to read." });
    expect(fieldPolicy(cast("discovered", (d) => { d.character.removed = true; }), POINT_OF_VIEW_PATH, story)).toMatchObject({ editable: false, lockedReason: "This character was removed. Restore it to edit." });
    expect(fieldPolicy(cast("startingCast", (d) => { d.character.mergedIntoCharacterId = id; }), POINT_OF_VIEW_PATH, story)).toMatchObject({ editable: false, lockedReason: "This character was merged into another character." });
  });
});

describe("subjectFields", () => {
  it("adds the Starting Character's situation only when the cast detail is present", () => {
    const situation = SUPPORTING_FIELDS.filter((field) => STATE_PATHS.includes(field.path));
    expect(subjectFields(starting(false))).toEqual(PROFILE_FIELDS);
    expect(subjectFields(starting())).toEqual([...PROFILE_FIELDS, ...situation, STATUS_FIELD]);
    expect(situation.map((field) => field.path)).toEqual(STATE_PATHS);
  });

  it("lists policies in field order, then mechanics", () => {
    const policies = subjectFieldPolicies(cast("discovered"), context());
    expect(policies.map((policy) => policy.path)).toEqual([...subjectFields(cast("discovered")).map((field) => field.path), MECHANICS_PATH]);
  });
});
