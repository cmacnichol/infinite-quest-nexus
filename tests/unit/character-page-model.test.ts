import { describe, expect, it } from "vitest";
import { characterProfileSchema, type CastDetail, type CastObservation } from "../../packages/contracts/src/index.js";
import { buildCharacterPage, situationLine } from "../../packages/client-core/src/characters/character-page.js";
import { buildSubjectSheet } from "../../packages/client-core/src/characters/sheet.js";
import type { CharacterPolicyContext } from "../../packages/client-core/src/characters/field-policy.js";
import { startingSubject, type CampaignSubject, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";

const id = "10000000-0000-4000-8000-000000000001";
const otherId = "10000000-0000-4000-8000-000000000002";
const fact = (key: string, field: CastObservation["field"], value: string, turn: number): CastObservation => ({ id: key, characterId: id, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: id, turnNumber: turn, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p", quote: value } });
const detail = (origin: CastDetail["character"]["origin"] = { kind: "manual" }, edit: (character: CastDetail["character"]) => void = () => {}): CastDetail => {
  const d: CastDetail = { character: { id, name: "Mira", aliases: [], origin, profile: {}, revision: 1, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 1, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null };
  edit(d.character);
  return d;
};
const protagonist = () => detail({ kind: "protagonist", selectedCharacterId: null });
const profile = (): StartingProfile => ({ name: "Ada", profile: characterProfileSchema.parse({ story: { role: "Guide", goals: "Find the map" } }), revision: 3 });
const context = (overrides: Partial<CharacterPolicyContext> = {}): CharacterPolicyContext => ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, ...overrides });
const cast = (edit?: (character: CastDetail["character"]) => void): CampaignSubject => ({ host: "campaign", origin: "discovered", detail: detail(undefined, edit) });
const section = (page: ReturnType<typeof buildCharacterPage>, name: string) => page.sections.find((item) => item.name === name);

describe("buildCharacterPage", () => {
  it("badges the Starting Character as Started as and Point of view", () => {
    const page = buildCharacterPage(startingSubject(profile(), null), context());
    expect(page.summary).toEqual({ name: "Ada", origin: "starting", badges: [{ kind: "started", label: "Started as" }, { kind: "pointOfView", label: "Point of view" }], status: null, situationAsOfTurn: null });
    const pinned = protagonist(); pinned.character.pinned = true; pinned.character.profile["state.status"] = "alive";
    expect(buildCharacterPage(startingSubject(profile(), pinned), context()).summary).toMatchObject({ badges: [{ kind: "started", label: "Started as" }, { kind: "pointOfView", label: "Point of view" }, { kind: "pinned", label: "Pinned" }], status: "alive" });
  });

  it("drops Point of view when another character holds it", () => {
    expect(buildCharacterPage(startingSubject(profile(), protagonist()), context({ pointOfViewCharacterId: otherId })).summary.badges).toEqual([{ kind: "started", label: "Started as" }]);
    const flagged = cast((c) => { c.pinned = true; c.ignored = true; c.removed = true; });
    expect(buildCharacterPage(flagged, context()).summary).toMatchObject({ name: "Mira", origin: "discovered", badges: [{ kind: "pinned", label: "Pinned" }, { kind: "ignored", label: "Ignored" }, { kind: "removed", label: "Removed" }] });
    expect(buildCharacterPage(cast(), context({ pointOfViewCharacterId: id })).summary.badges).toEqual([{ kind: "pointOfView", label: "Point of view" }]);
  });

  it("omits hidden mechanics in Storyteller and shows Campaign stats section only in Game", () => {
    const subject = startingSubject(profile(), null);
    expect(section(buildCharacterPage(subject, context({ playMode: "storyteller" })), "Mechanics")).toBeUndefined();
    const game = buildCharacterPage(subject, context());
    expect(game.sections.at(-1)).toEqual({ name: "Mechanics", fields: [], editable: false, lockedReason: null });
    expect(section(buildCharacterPage(cast(), context()), "Mechanics")).toBeUndefined();
    // Hidden fields go and empty sections with them: the Starting Character's situation needs its cast record.
    const names = (page: ReturnType<typeof buildCharacterPage>) => page.sections.flatMap((item) => item.fields.map((field) => field.path));
    expect(names(game)).not.toContain("state.location");
    expect(names(buildCharacterPage(startingSubject(profile(), protagonist()), context()))).toContain("state.location");
    expect(game.sections.every((item) => item.name === "Mechanics" || item.fields.length > 0)).toBe(true);
    expect(game.sections.flatMap((item) => item.fields).every((field) => field.policy.visible && field.policy.path === field.path)).toBe(true);
  });

  it("a page section spanning two targets is editable", () => {
    const today = buildCharacterPage(startingSubject(profile(), protagonist()), context());
    expect(section(today, "Current situation")).toMatchObject({ editable: true, lockedReason: null });
    expect(section(today, "Identity")).toMatchObject({ editable: true, lockedReason: null });
    // With cast writes on, goals and the situation save to the cast record while motivations stay on the profile.
    const split = buildCharacterPage(startingSubject(profile(), protagonist()), context({ startingCharacterCastWrites: true }));
    expect(section(split, "Current situation")).toMatchObject({ editable: true, lockedReason: null });
    const locked = buildCharacterPage(cast(), context({ editing: false }));
    expect(locked.sections.every((item) => !item.editable && item.lockedReason === "Character editing is disabled. Saved characters remain available to read.")).toBe(true);
    expect(buildCharacterPage(cast(), context()).sections.map((item) => item.name)).toEqual(buildSubjectSheet(cast()).sections.map((item) => item.name));
  });

  it("renders Status in the Current situation section for characters with a cast record", () => {
    const paths = (page: ReturnType<typeof buildCharacterPage>) => section(page, "Current situation")?.fields.map((field) => field.path) ?? [];
    expect(paths(buildCharacterPage(startingSubject(profile(), protagonist()), context({ startingCharacterCastWrites: true })))).toContain("state.status");
    expect(paths(buildCharacterPage(cast(), context()))).toContain("state.status");
    expect(paths(buildCharacterPage(startingSubject(profile(), null), context()))).not.toContain("state.status");
  });

  it("dates the situation from its newest field", () => {
    const d = protagonist();
    d.observations = [fact("a", "state.location", "Harbour", 12), fact("b", "state.condition", "Tired", 9)];
    d.character.profile["state.location"] = "Harbour"; d.character.profile["state.condition"] = "Tired";
    d.overrides = [{ field: "state.clothing", value: "Cloak", evidence: { kind: "user", editId: id, effectiveTurnNumber: 15 } }];
    expect(buildCharacterPage(startingSubject(profile(), d), context()).summary.situationAsOfTurn).toBe(15);
    d.overrides = [];
    expect(buildCharacterPage(startingSubject(profile(), d), context()).summary.situationAsOfTurn).toBe(12);
    expect(buildCharacterPage(startingSubject(profile(), protagonist()), context()).summary.situationAsOfTurn).toBeNull();
  });

  it("lists only visible actions", () => {
    const actions = (subject: CampaignSubject, ctx = context()) => buildCharacterPage(subject, ctx).actions.map((item) => item.action);
    expect(actions(cast())).toEqual(["pin", "ignore", "remove", "merge", "promote", "addToWorldDraft"]);
    expect(actions(cast((c) => { c.removed = true; }))).toEqual(["restore"]);
    expect(actions(startingSubject(profile(), protagonist()))).toEqual([]);
    expect(actions(startingSubject(profile(), protagonist()), context({ pointOfViewCharacterId: otherId, startingCharacterCastWrites: true }))).toEqual([]);
    expect(buildCharacterPage(cast(), context({ generationActive: true })).actions.every((item) => item.visible && !item.enabled)).toBe(true);
  });
});

describe("situationLine", () => {
  it("situationLine joins location and condition with the turn", () => {
    const at = (values: CastDetail["character"]["profile"]) => cast((c) => { c.lastObservedTurn = 7; c.profile = values; });
    expect(situationLine(at({ "state.location": "The docks", "state.condition": "Wounded" }))).toBe("The docks · Wounded, as of turn 7");
    expect(situationLine(at({ "state.location": "  ", "state.condition": " Wounded " }))).toBe("Wounded, as of turn 7");
    expect(situationLine(at({}))).toBe("Last seen turn 7");
    // A Starting Character before its cast record loads has no situation yet.
    expect(situationLine(startingSubject(profile(), null))).toBeNull();
  });
});
