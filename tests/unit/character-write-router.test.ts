import { describe, expect, it } from "vitest";
import { characterProfileSchema, type CastDetail } from "../../packages/contracts/src/index.js";
import type { CharacterPolicyContext } from "../../packages/client-core/src/characters/field-policy.js";
import { sectionRequest, sectionRequests, sectionUndoOperations, sheetMatchesFence, sheetRequest, sheetUndoOperation, type SheetChange, type SheetTarget, type SheetUndo } from "../../packages/client-core/src/characters/sheet-changes.js";
import { campaignSubject, startingSubject, type StartingProfile } from "../../packages/client-core/src/characters/subject.js";

const id = "10000000-0000-4000-8000-000000000001";
const detail = (origin: CastDetail["character"]["origin"] = { kind: "discovered" }): CastDetail => ({ character: { id, name: "Mira", aliases: ["M"], origin, profile: {}, revision: 3, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 4, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null });
const seeded = () => { const d = detail({ kind: "manual" }), profile = characterProfileSchema.parse({ story: { role: "Guide" } }); d.character.originProfile = { seedEventId: id, worldVersionId: id, entityId: "mira", rosterName: "Mira", rosterAliases: [], legacyCharacterText: "", profile, evidence: { kind: "world", worldVersionId: id, sourcePath: "/x" } }; d.character.campaignProfile = profile; d.character.fieldSources = { "story.role": "authored" }; d.character.profile["story.role"] = "Guide"; return d; };
const profile = (): StartingProfile => ({ name: "Mira", profile: characterProfileSchema.parse({ story: { role: "Guide", goals: "Escape", background: "Sailor" } }), revision: 2 });
const context = (overrides: Partial<CharacterPolicyContext> = {}): CharacterPolicyContext => ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, ...overrides });
const permissive = context();
const base = { expectedCastRevision: 4, expectedCharacterRevision: 3, expectedBoundary: { turnNumber: 20, timelineRevision: 0 }, idempotencyKey: "k" };
const change = (path: string, value: string | string[] | null): SheetChange => ({ kind: "field", path, value });
const asChange = (undo: SheetUndo): SheetChange => undo.kind === "toggle" ? undo : change(undo.path, undo.value);

describe("sectionRequest", () => {
  it("saves a whole section in one request per write target", () => {
    const discovered = campaignSubject(detail());
    expect(sectionRequest(discovered, [change("story.role", "Guard"), change("state.location", "Port"), change("appearance.description", "Tall")], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, setOverrides: { "story.role": "Guard", "state.location": "Port", "appearance.description": "Tall" } } } });
    const p = profile();
    expect(sectionRequest(startingSubject(p), [change("story.role", "Captain"), change("story.goals", "Stay"), change("story.background", "Pirate")], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "profile", body: { name: "Mira", profile: { ...p.profile, story: { ...p.profile.story, role: "Captain", goals: "Stay", background: "Pirate" } }, expectedRevision: 2, editSource: "manual" } } });
    expect(sectionRequest(campaignSubject(seeded()), [change("story.role", "Captain"), change("state.location", "Port")], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "editAuthoredProfile", body: { ...base, set: { "story.role": "Captain" }, setOverrides: { "state.location": "Port" } } } });
  });

  it("the Starting Character's situation and status save as one State Edit request; a stable field uses the combined save", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null }), subject = startingSubject(profile(), d), on = context({ startingCharacterCastWrites: true });
    expect(sectionRequest(subject, [change("state.location", "Port"), change("state.status", "missing"), change("story.goals", "Stay")], on, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, setOverrides: { "state.location": "Port", "state.status": "missing", "story.goals": "Stay" } } } });
    expect(sectionRequest(subject, [change("state.status", "")], on, "k")).toMatchObject({ ok: true, request: { endpoint: "edit", body: { ...base, clearOverrides: ["state.status"] } } });
    expect(sectionRequest(subject, [change("story.role", "Captain")], on, "k")).toMatchObject({ ok: true, request: { endpoint: "startingProfile" } });
    expect(sheetRequest({ kind: "main", profile: profile(), detail: d }, change("state.status", "dead"), "k")).toEqual({ endpoint: "edit", body: { ...base, setOverrides: { "state.status": "dead" } } });
    expect(sheetRequest({ kind: "main", profile: profile(), detail: d }, change("story.role", "Captain"), "k")).toMatchObject({ endpoint: "profile" });
    const target: SheetTarget = { kind: "main", profile: profile(), detail: d };
    expect(sheetUndoOperation(target, change("state.status", "dead"))).toEqual({ kind: "restoreOverride", path: "state.status", value: null });
    expect(sheetMatchesFence(target, { kind: "cast", revision: 4, characterRevision: 3, boundary: d.boundary })).toBe(true);
  });

  it("an Added Character routes appearance.hair as a cast-edit correction", () => {
    expect(sectionRequest(campaignSubject(detail({ kind: "manual" })), [change("appearance.hair", "Red"), change("state.status", "dead")], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, setOverrides: { "appearance.hair": "Red", "state.status": "dead" } } } });
  });

  it("refuses a section that spans two write targets", () => {
    expect(sectionRequest(campaignSubject(seeded()), [change("story.role", "Captain"), change("state.status", "missing")], permissive, "k"))
      .toEqual({ ok: false, reason: "Save these fields separately: they are stored in different places." });
  });

  it("refuses locked fields with their reason", () => {
    const subject = campaignSubject(detail());
    expect(sectionRequest(subject, [change("story.role", "Guard")], context({ generationActive: true }), "k"))
      .toEqual({ ok: false, reason: "Finish or resolve the current generation before editing characters." });
    expect(sectionRequest(subject, [change("story.role", "Guard")], context({ editing: false }), "k"))
      .toEqual({ ok: false, reason: "Character editing is disabled. Saved characters remain available to read." });
    expect(sectionRequest(startingSubject(profile(), detail({ kind: "protagonist", selectedCharacterId: null })), [change("state.location", "Port")], permissive, "k"))
      .toEqual({ ok: false, reason: "Updated by the story." });
  });

  it("checks toggles against the action policy", () => {
    expect(sectionRequest(campaignSubject(detail()), [{ kind: "toggle", key: "pinned", value: true }], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, pinned: true } } });
    expect(sectionRequest(campaignSubject(detail()), [{ kind: "toggle", key: "ignored", value: true }], context({ generationActive: true }), "k"))
      .toEqual({ ok: false, reason: "Finish or resolve the current generation before editing characters." });
    expect(sectionRequest(campaignSubject(detail()), [{ kind: "toggle", key: "pinned", value: true }], context({ pointOfViewCharacterId: id }), "k"))
      .toEqual({ ok: false, reason: "This action isn't available for this character." });
    expect(sectionRequest(startingSubject(profile()), [{ kind: "toggle", key: "pinned", value: true }], context({ pointOfViewCharacterId: "other", startingCharacterCastWrites: true }), "k"))
      .toEqual({ ok: false, reason: "This action isn't available for this character." });
  });

  it("undoes a section in one request", () => {
    const p = profile(), changes = [change("story.role", "Captain"), change("story.goals", "Stay"), change("story.background", "Pirate")];
    const undo = sectionUndoOperations(startingSubject(p), changes, permissive);
    const after = { ...p, revision: 3, profile: { ...p.profile, story: { ...p.profile.story, role: "Captain", goals: "Stay", background: "Pirate" } } };
    expect(sectionRequest(startingSubject(after), undo.map(asChange), permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "profile", body: { name: "Mira", profile: p.profile, expectedRevision: 3, editSource: "manual" } } });
    const d = detail(); d.overrides = [{ field: "state.location", value: "Docks", evidence: { kind: "user", editId: id, effectiveTurnNumber: 10 } }];
    const castUndo = sectionUndoOperations(campaignSubject(d), [change("state.location", "Port"), change("story.role", "Guard"), { kind: "toggle", key: "pinned", value: true }], permissive);
    expect(sectionRequest(campaignSubject(d), castUndo.map(asChange), permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, pinned: false, setOverrides: { "state.location": "Docks" }, clearOverrides: ["story.role"] } } });
  });

  it("undoes a Starting Character section on the same targets its save used", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null }), p = profile();
    const undo = sectionUndoOperations(startingSubject(p, d), [change("story.goals", "Stay"), change("state.location", "Port"), change("story.role", "Captain")], context({ startingCharacterCastWrites: true }));
    expect(undo).toEqual([{ kind: "restoreOverride", path: "story.goals", value: null }, { kind: "restoreOverride", path: "state.location", value: null },
      { kind: "restoreValue", path: "story.role", value: "Guide" }]);
    for (const [index, c] of [change("story.goals", "Stay"), change("state.location", "Port"), change("story.role", "Captain")].entries()) {
      expect(undo[index]).toEqual(sheetUndoOperation({ kind: "main", profile: p, detail: d }, c));
    }
  });

  it("keeps single-field requests identical", () => {
    const cases: [SheetTarget, SheetChange][] = [];
    for (const d of [detail({ kind: "manual" }), detail()]) for (const c of [change("story.role", "Guide"), change("story.role", null), change("name", "Ada"), change("identity.aliases", ["A"]), change("state.location", ""), { kind: "toggle" as const, key: "pinned" as const, value: true }]) cases.push([{ kind: "cast", detail: d }, c]);
    for (const c of [change("story.role", "Captain"), change("story.role", null), change("state.location", "Port"), change("state.location", null), change("appearance.description", ""), { kind: "toggle" as const, key: "ignored" as const, value: true }]) cases.push([{ kind: "cast", detail: seeded() }, c]);
    for (const c of [change("story.goals", "Stay"), change("identity.aliases", ["New"]), change("name", "Ada")]) cases.push([{ kind: "main", profile: profile() }, c]);
    for (const [target, c] of cases) {
      const subject = target.kind === "main" ? startingSubject(target.profile) : campaignSubject(target.detail);
      const section = sectionRequest(subject, [c], permissive, "k");
      expect(section.ok).toBe(true);
      expect(sheetRequest(target, c, "k")).toEqual(section.ok && section.request);
    }
  });

  it("builds the Starting Character's cast record on its cast route before the profile loads", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null });
    expect(sheetRequest({ kind: "cast", detail: d }, change("state.location", "Port"), "k")).toEqual({ endpoint: "edit", body: { ...base, setOverrides: { "state.location": "Port" } } });
  });
});

describe("sectionRequests", () => {
  const starting = () => startingSubject(profile(), detail({ kind: "protagonist", selectedCharacterId: null }));
  const on = context({ startingCharacterCastWrites: true });

  it("a mixed section makes one request", () => {
    const p = profile();
    expect(sectionRequests(starting(), [change("story.goals", "Stay"), change("story.role", "Captain"), change("state.location", "Port")], on, "k")).toEqual({ ok: true, requests: [{ endpoint: "startingProfile", body: {
      expectedCastRevision: 4, expectedBoundary: base.expectedBoundary, idempotencyKey: "k", expectedProfileRevision: 2, name: "Mira", editSource: "manual",
      profile: { ...p.profile, story: { ...p.profile.story, role: "Captain" } },
      situation: [{ action: "set", field: "story.goals", value: "Stay" }, { action: "set", field: "state.location", value: "Port" }] } }] });
  });

  it("a profile-only section uses the same request, and a situation-only section stays a State Edit", () => {
    const profileOnly = sectionRequests(starting(), [change("story.role", "Captain")], on, "k");
    expect(profileOnly).toMatchObject({ ok: true, requests: [{ endpoint: "startingProfile", body: { idempotencyKey: "k" } }] });
    expect(profileOnly.ok && profileOnly.requests[0]!.body).not.toHaveProperty("situation");
    expect(sectionRequests(starting(), [change("state.location", "Port")], on, "k")).toEqual({ ok: true, requests: [{ endpoint: "edit", body: { ...base, idempotencyKey: "k:cast", setOverrides: { "state.location": "Port" } } }] });
  });

  it("Undo restores both the profile and the situation in one request", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null }), p = profile();
    d.overrides = [{ field: "state.location", value: "Docks", evidence: { kind: "user", editId: id, effectiveTurnNumber: 10 } }];
    const undo = sectionUndoOperations(startingSubject(p, d), [change("story.role", "Captain"), change("state.location", "Port"), change("story.goals", "Stay")], on);
    const after = startingSubject({ ...p, revision: 3, profile: { ...p.profile, story: { ...p.profile.story, role: "Captain" } } }, { ...d, revision: 6 });
    const result = sectionRequests(after, undo.map(asChange), on, "u");
    expect(result).toMatchObject({ ok: true, requests: [{ endpoint: "startingProfile", body: { expectedCastRevision: 6, expectedProfileRevision: 3, profile: p.profile,
      situation: [{ action: "set", field: "state.location", value: "Docks" }, { action: "clear", field: "story.goals" }] } }] });
    expect(result.ok && result.requests).toHaveLength(1);
  });

  it("with cast editing off it uses the profile route", () => {
    expect(sectionRequests(startingSubject(profile()), [change("story.role", "Captain")], permissive, "k")).toMatchObject({ ok: true, requests: [{ endpoint: "profile", body: { expectedRevision: 2 } }] });
  });

  it("the cast detail's own profile wins over a separately loaded one", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null }), own = { ...profile(), name: "Newer", revision: 7 };
    expect(campaignSubject({ ...d, startingProfile: own } as CastDetail, profile())).toMatchObject({ profile: { name: "Newer", revision: 7 } });
  });

  it("never throws on malformed values", () => {
    const invalid = "This change is not valid for this field.";
    for (const bad of [change("story.role", null), change("not.a.path", "x"), change("identity.aliases", "not-a-list"), change("name", ["x"])]) {
      expect(sectionRequests(starting(), [bad], on, "k"), JSON.stringify(bad)).toEqual({ ok: false, reason: invalid });
    }
    expect(sectionRequests(campaignSubject(detail()), [change("story.role", null), change("identity.aliases", "x")], permissive, "k")).toEqual({ ok: false, reason: invalid });
  });

  it("splits a Starting Cast Character save into authored profile then cast edit", () => {
    const result = sectionRequests(campaignSubject(seeded()), [change("state.status", "missing"), change("story.role", "Captain")], permissive, "k");
    expect(result).toEqual({ ok: true, requests: [
      { endpoint: "editAuthoredProfile", body: { ...base, idempotencyKey: "k:authored-profile", set: { "story.role": "Captain" } } },
      { endpoint: "edit", body: { ...base, idempotencyKey: "k:cast", setOverrides: { "state.status": "missing" } } }] });
  });

  it("sectionRequest keeps the raw key when one request results", () => {
    expect(sectionRequest(campaignSubject(detail()), [change("story.role", "Guard")], permissive, "k")).toMatchObject({ ok: true, request: { body: { idempotencyKey: "k" } } });
  });

  it("sectionUndoOperations never throws", () => {
    expect(sectionUndoOperations(campaignSubject(detail()), [change("not.a.path", "x")], permissive)).toEqual([]);
    expect(sectionUndoOperations(startingSubject(profile()), [{ kind: "toggle", key: "pinned", value: true }], context({ startingCharacterCastWrites: true }))).toEqual([]);
  });

  it("sectionRequest refuses when more than one request results", () => {
    expect(sectionRequest(campaignSubject(seeded()), [change("state.status", "missing"), change("story.role", "Captain")], on, "k")).toEqual({ ok: false, reason: "Save these fields separately: they are stored in different places." });
  });
});

describe("Available as point of view", () => {
  const story = context({ playMode: "storyteller", startingCharacterCastWrites: true });
  const tick = (value: boolean): SheetChange => ({ kind: "toggle", key: "pointOfViewEligible", value });
  it("routes to the cast edit for every origin but the Starting Character, even beside authored-profile fields", () => {
    expect(sectionRequest(campaignSubject(detail()), [tick(true), change("name", "Mara")], story, "k"))
      .toEqual({ ok: true, request: { endpoint: "edit", body: { ...base, name: "Mara", pointOfViewEligible: true } } });
    expect(sectionRequests(campaignSubject(seeded()), [change("name", "Mara"), tick(true)], story, "k")).toEqual({ ok: true, requests: [
      { endpoint: "editAuthoredProfile", body: { ...base, idempotencyKey: "k:authored-profile", name: "Mara" } },
      { endpoint: "edit", body: { ...base, idempotencyKey: "k:cast", pointOfViewEligible: true } }] });
  });
  it("is refused for the Starting Character, in Game mode and under the shared locks", () => {
    const starting = startingSubject(profile(), detail({ kind: "protagonist", selectedCharacterId: null }));
    expect(sectionRequests(starting, [tick(false)], story, "k")).toEqual({ ok: false, reason: "The Starting Character is always available as point of view." });
    expect(sectionRequests(campaignSubject(detail()), [tick(true)], context(), "k")).toMatchObject({ ok: false });
    expect(sectionRequests(campaignSubject(detail()), [tick(true)], context({ playMode: "storyteller", generationActive: true }), "k")).toEqual({ ok: false, reason: "Finish or resolve the current generation before editing characters." });
  });
  it("Undo restores the saved value, false for a row written before the field", () => {
    expect(sectionUndoOperations(campaignSubject(detail()), [tick(true)], story)).toEqual([{ kind: "toggle", key: "pointOfViewEligible", value: false }]);
    const eligible = detail(); eligible.character.pointOfViewEligible = true;
    expect(sectionUndoOperations(campaignSubject(eligible), [tick(false)], story)).toEqual([{ kind: "toggle", key: "pointOfViewEligible", value: true }]);
    expect(sectionUndoOperations(startingSubject(profile(), detail({ kind: "protagonist", selectedCharacterId: null })), [tick(true)], story)).toEqual([]);
  });
});

describe("sectionUndoOperations with a policy context", () => {
  it("respects the policy context", () => {
    const d = detail({ kind: "protagonist", selectedCharacterId: null }), subject = startingSubject(profile(), d);
    const changes = [change("story.role", "Captain"), change("state.location", "Port")];
    const keys = (undos: SheetUndo[]) => undos.map(undo => undo.kind === "toggle" ? undo.key : undo.path);
    expect(keys(sectionUndoOperations(subject, changes, context({ startingCharacterCastWrites: true })))).toEqual(["story.role", "state.location"]);
    // Without cast writes the situation is not editable, so it has no Undo.
    expect(keys(sectionUndoOperations(subject, changes, permissive))).toEqual(["story.role"]);
    expect(sectionUndoOperations(subject, changes, context({ generationActive: true }))).toEqual([]);
  });
});

describe("restoring a Starting Cast Character's authored values", () => {
  const edited = () => { const d = seeded(); d.character.name = "Mira Vane"; d.character.aliases = ["Vane"]; d.character.originProfile!.rosterAliases = ["The Keeper"]; d.authoredHistory = []; return d; };
  it("identity Reset to world is one resetIdentity request", () => {
    expect(sectionRequest(campaignSubject(edited()), [{ kind: "restore", path: "name" }], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "editAuthoredProfile", body: { ...base, resetIdentity: true } } });
  });
  it("Restore authored goals is one restoreAuthoredGoals request, beside other section changes", () => {
    expect(sectionRequest(campaignSubject(edited()), [{ kind: "restore", path: "story.goals" }, change("story.role", "Captain")], permissive, "k"))
      .toEqual({ ok: true, request: { endpoint: "editAuthoredProfile", body: { ...base, restoreAuthoredGoals: true, set: { "story.role": "Captain" } } } });
  });
  it("is refused outside a Starting Cast Character and under the generation lock", () => {
    expect(sectionRequests(campaignSubject(detail()), [{ kind: "restore", path: "story.goals" }], permissive, "k").ok).toBe(false);
    expect(sectionRequests(startingSubject(profile()), [{ kind: "restore", path: "name" }], permissive, "k").ok).toBe(false);
    expect(sectionRequests(campaignSubject(edited()), [{ kind: "restore", path: "name" }], context({ generationActive: true }), "k").ok).toBe(false);
  });
  it("undoes identity as the prior name and aliases, and goals as the prior goals edit", () => {
    const d = edited();
    expect(sectionUndoOperations(campaignSubject(d), [{ kind: "restore", path: "name" }], permissive))
      .toEqual([{ kind: "restoreValue", path: "name", value: "Mira Vane" }, { kind: "restoreValue", path: "identity.aliases", value: ["Vane"] }]);
    d.overrides = [{ field: "story.goals", value: "Sink the fleet", evidence: { kind: "user", editId: id, effectiveTurnNumber: 3 } }];
    expect(sectionUndoOperations(campaignSubject(d), [{ kind: "restore", path: "story.goals" }], permissive))
      .toEqual([{ kind: "restoreOverride", path: "story.goals", value: "Sink the fleet" }]);
  });
});
