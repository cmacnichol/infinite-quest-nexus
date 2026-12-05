import { describe, expect, it } from "vitest";
import { buildCharacterSheet, buildSubjectSheet } from "../../packages/client-core/src/characters/sheet.js";
import { campaignSubject, startingSubject, type CharacterSubject, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";
import { characterProfileSchema, type CastDetail, type CastObservation } from "../../packages/contracts/src/index.js";

const id = "10000000-0000-4000-8000-000000000001";
const fact = (id: string, field: CastObservation["field"], value: string, turn: number): CastObservation => ({ id, characterId: id, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: id, turnNumber: turn, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p", quote: value } });
const detail = (origin: CastDetail["character"]["origin"] = { kind: "manual" }): CastDetail => ({ character: { id, name: "Mira", aliases: [], origin, profile: {}, revision: 1, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 1, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null });
const protagonist = () => detail({ kind: "protagonist", selectedCharacterId: null });
const profile = (): StartingProfile => ({ name: "Mira", profile: characterProfileSchema.parse({ story: { role: "Guide", goals: "Find the map" } }), revision: 3 });
const campaign = (subject: CharacterSubject) => subject as Extract<CharacterSubject, { host: "campaign" }>;
const sheetOf = (subject: CharacterSubject) => buildSubjectSheet(campaign(subject));
const field = (sheet: ReturnType<typeof buildSubjectSheet>, path: string) => sheet.sections.flatMap(s => s.fields.map(f => ({ ...f, section: s.name }))).find(f => f.path === path)!;
const location = (turn: number) => ({ field: "state.location" as const, value: "Tavern", evidence: { kind: "user" as const, editId: id, effectiveTurnNumber: turn } });

describe("buildSubjectSheet", () => {
  it("renders the Starting Character without cast detail", () => {
    const p = profile(), sheet = sheetOf(startingSubject(p, null));
    const today = buildCharacterSheet({ kind: "protagonist", profile: { name: p.name, profile: p.profile }, revision: p.revision });
    expect(sheet.sections.map(s => [s.name, s.fields.map(f => f.path)])).toEqual(today.sections.map(s => [s.name, s.fields.map(f => f.path)]));
    expect(sheet).toMatchObject({ origin: "starting", kind: "protagonist", name: "Mira", sources: [], locks: [], attention: [] });
    expect(field(sheet, "story.goals")).toMatchObject({ value: "Find the map", origin: "user" });
  });
  it("adds dated situation provenance for the Starting Character", () => {
    const d = protagonist(); d.observations = [fact("a", "state.location", "Harbour", 12)]; d.character.profile["state.location"] = "Harbour"; d.unresolvedCandidateIds = [id];
    const sheet = sheetOf(startingSubject(profile(), d));
    expect(field(sheet, "state.location")).toMatchObject({ value: "Harbour", origin: "observed", observedTurn: 12, section: "Current situation" });
    expect(field(sheet, "story.role")).toMatchObject({ value: "Guide", origin: "user", observations: [] });
    expect(field(sheet, "story.goals")).toMatchObject({ value: "Find the map", origin: "user" });
    expect(sheet).toMatchObject({ origin: "starting", kind: "protagonist", sources: [d.observations[0]!.evidence], attention: [id] });
  });
  it("applies State Edit precedence to the Starting Character", () => {
    const d = protagonist(); d.overrides = [location(10)]; d.observations = [fact("a", "state.location", "Harbour", 10)]; d.character.profile["state.location"] = "Tavern";
    const sheet = () => sheetOf(startingSubject(profile(), d));
    expect(field(sheet(), "state.location")).toMatchObject({ value: "Tavern", origin: "user", editTurn: 10 });
    expect(sheet().locks).toEqual(["state.location"]);
    d.observations = [fact("a", "state.location", "Harbour", 11)]; d.character.profile["state.location"] = "Harbour";
    expect(field(sheet(), "state.location")).toMatchObject({ value: "Harbour", origin: "observed", replacedEditTurn: 10 });
  });
  it("lets a State Edit on goals replace the Starting Character's profile goals", () => {
    const d = protagonist(); d.overrides = [{ field: "story.goals", value: "Sail home", evidence: { kind: "user", editId: id, effectiveTurnNumber: 8 } }];
    expect(field(sheetOf(startingSubject(profile(), d)), "story.goals")).toMatchObject({ value: "Sail home", origin: "user", editTurn: 8 });
  });
  it("lets an observed goals fact replace the Starting Character's profile goals", () => {
    const d = protagonist(); d.observations = [fact("a", "story.goals", "Find the crown", 9)]; d.character.profile["story.goals"] = "Find the crown";
    expect(field(sheetOf(startingSubject(profile(), d)), "story.goals")).toMatchObject({ value: "Find the crown", origin: "observed", observedTurn: 9 });
  });
  it("shows the profile goals when the cast holds no goals value", () => {
    expect(field(sheetOf(startingSubject(profile(), protagonist())), "story.goals")).toMatchObject({ value: "Find the map", origin: "user" });
  });
  it("shows the profile goals the story receives while observed goals conflict, keeping the conflict", () => {
    // The server projects no goals for conflicting facts, so the story still gets the authored goals.
    const d = protagonist(); d.observations = [fact("a", "story.goals", "Find the crown", 9), fact("b", "story.goals", "Burn the crown", 10)];
    const goals = field(sheetOf(startingSubject(profile(), d)), "story.goals");
    expect(goals).toMatchObject({ value: "Find the map", origin: "conflicted" });
    expect(goals.observations.map(item => item.value)).toEqual(["Find the crown", "Burn the crown"]);
  });
  it("keeps the Starting Character's profile goals when the cast holds only a claim", () => {
    const d = protagonist(); d.observations = [{ ...fact("a", "story.goals", "Rule the city", 9), mode: "claim" }];
    expect(field(sheetOf(startingSubject(profile(), d)), "story.goals")).toMatchObject({ value: "Find the map", origin: "user" });
  });
  it("gives the same sheet through both entry points", () => {
    const manual = detail(); manual.observations = [fact("a", "story.role", "Smith", 4)]; manual.character.profile["story.role"] = "Smith";
    const seeded = detail({ kind: "world", worldVersionId: id, entityId: "mira" }), authored = characterProfileSchema.parse({ story: { role: "Guide" } });
    seeded.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: [], legacyCharacterText: "", profile: authored, evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } };
    seeded.character.campaignProfile = authored;
    for (const [d, expected] of [[manual, "added"], [seeded, "startingCast"]] as const) {
      const { origin, ...sheet } = sheetOf(campaignSubject(d));
      const { origin: legacyOrigin, ...legacy } = buildCharacterSheet({ kind: "supporting", detail: d });
      expect([origin, legacyOrigin]).toEqual([expected, expected]);
      expect(sheet).toEqual(legacy);
    }
  });
  it("keeps today's sheet when the Starting Character's cast record opens before its profile", () => {
    const d = protagonist(); d.character.profile["state.location"] = "Harbour";
    const sheet = buildCharacterSheet({ kind: "supporting", detail: d });
    expect(sheet).toMatchObject({ kind: "supporting", name: "Mira", origin: "starting" });
    expect(sheet.sections.flatMap(s => s.fields.map(f => f.path))).toEqual(buildCharacterSheet({ kind: "supporting", detail: { ...d, character: { ...d.character, origin: { kind: "manual" } } } }).sections.flatMap(s => s.fields.map(f => f.path)));
    expect(field(sheet, "state.location")).toMatchObject({ value: "Harbour", origin: "observed" });
  });
});
