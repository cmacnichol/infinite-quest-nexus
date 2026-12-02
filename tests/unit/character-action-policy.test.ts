import { describe, expect, it } from "vitest";
import { characterProfileSchema, type CastDetail } from "../../packages/contracts/src/index.js";
import { actionPolicy, isPointOfViewCharacter, type CharacterAction } from "../../packages/client-core/src/characters/action-policy.js";
import type { CharacterPolicyContext } from "../../packages/client-core/src/characters/field-policy.js";
import { startingSubject, type CharacterSubject } from "../../packages/client-core/src/characters/subject.js";

const id = "10000000-0000-4000-8000-000000000001";
const otherId = "10000000-0000-4000-8000-000000000002";
const ACTIONS: CharacterAction[] = ["pin", "ignore", "remove", "restore", "merge", "undoMerge", "promote", "addToWorldDraft"];
const detail = (edit: (character: CastDetail["character"]) => void = () => {}): CastDetail => {
  const d: CastDetail = { character: { id, name: "Mira", aliases: [], origin: { kind: "manual" }, profile: {}, revision: 3, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null }, revision: 4, boundary: { turnNumber: 20, timelineRevision: 0 }, observations: [], overrides: [], identityEvents: [], autoMatches: [], unresolvedCandidateIds: [], editorDestination: null };
  edit(d.character);
  return d;
};
const context = (overrides: Partial<CharacterPolicyContext> = {}): CharacterPolicyContext => ({ playMode: "game", editing: true, generationActive: false, pointOfViewCharacterId: null, ...overrides });
const starting = (withDetail = true): CharacterSubject => startingSubject({ name: "Mira", profile: characterProfileSchema.parse({}), revision: 1 }, withDetail ? detail() : null);
const cast = (edit?: (character: CastDetail["character"]) => void, origin: "startingCast" | "discovered" | "added" = "discovered"): CharacterSubject => ({ host: "campaign", origin, detail: detail(edit) });
const visibleActions = (subject: CharacterSubject, ctx = context()) => ACTIONS.filter((action) => actionPolicy(subject, action, ctx).visible);

describe("actionPolicy", () => {
  it("hides every lifecycle action for the Starting Character", () => {
    for (const subject of [starting(), starting(false)]) for (const action of ACTIONS.filter((a) => a !== "pin")) expect(actionPolicy(subject, action, context({ pointOfViewCharacterId: otherId, startingCharacterCastWrites: true })).visible, action).toBe(false);
  });

  it("shows Pin on the Starting Character only when another character has the point of view and the server allows it", () => {
    expect(actionPolicy(starting(), "pin", context({ pointOfViewCharacterId: otherId, startingCharacterCastWrites: true }))).toMatchObject({ visible: true, enabled: true, reason: null });
    expect(actionPolicy(starting(), "pin", context({ pointOfViewCharacterId: otherId })).visible).toBe(false);
    expect(actionPolicy(starting(), "pin", context({ pointOfViewCharacterId: otherId, startingCharacterCastWrites: false })).visible).toBe(false);
    expect(actionPolicy(starting(), "pin", context({ startingCharacterCastWrites: true })).visible).toBe(false);
  });

  it("hides Pin on the current Point-of-View Character", () => {
    expect(actionPolicy(cast(), "pin", context({ pointOfViewCharacterId: id })).visible).toBe(false);
    expect(actionPolicy(cast(), "pin", context({ pointOfViewCharacterId: otherId })).visible).toBe(true);
    expect(isPointOfViewCharacter(cast(), context({ pointOfViewCharacterId: id }))).toBe(true);
    expect(isPointOfViewCharacter(cast(), context())).toBe(false);
    expect(isPointOfViewCharacter(starting(), context())).toBe(true);
    expect(isPointOfViewCharacter(starting(), context({ pointOfViewCharacterId: id }))).toBe(true);
    expect(isPointOfViewCharacter(starting(), context({ pointOfViewCharacterId: otherId }))).toBe(false);
    expect(isPointOfViewCharacter(starting(false), context({ pointOfViewCharacterId: id }))).toBe(false);
    expect(isPointOfViewCharacter(starting(false), context())).toBe(true);
  });

  it("offers every lifecycle action on an ordinary Cast member except Restore and Undo merge", () => {
    for (const origin of ["startingCast", "discovered", "added"] as const) expect(visibleActions(cast(undefined, origin))).toEqual(["pin", "ignore", "remove", "merge", "promote", "addToWorldDraft"]);
  });

  it("offers only Restore or Undo merge after removal or merge", () => {
    expect(visibleActions(cast((c) => { c.removed = true; }))).toEqual(["restore"]);
    expect(visibleActions(cast((c) => { c.mergedIntoCharacterId = otherId; }))).toEqual(["undoMerge"]);
    expect(actionPolicy(cast((c) => { c.removed = true; }), "restore", context()).enabled).toBe(true);
    expect(actionPolicy(cast((c) => { c.mergedIntoCharacterId = otherId; }), "undoMerge", context()).enabled).toBe(true);
  });

  it("hides all actions outside the campaign host", () => {
    const world = { host: "world", entry: { id: "mira", name: "Mira", characterText: "" } } as unknown as CharacterSubject;
    for (const subject of [world, { host: "review", origin: "added" } as CharacterSubject]) expect(visibleActions(subject)).toEqual([]);
  });

  it("disables visible actions under the same locks as fields", () => {
    const editingOff = actionPolicy(cast(), "ignore", context({ editing: false, generationActive: true }));
    expect(editingOff).toEqual({ action: "ignore", visible: true, enabled: false, reason: "Character editing is disabled. Saved characters remain available to read." });
    expect(actionPolicy(cast(), "merge", context({ generationActive: true }))).toMatchObject({ enabled: false, reason: "Finish or resolve the current generation before editing characters." });
    expect(actionPolicy(cast((c) => { c.removed = true; }), "restore", context({ generationActive: true })).enabled).toBe(false);
    expect(actionPolicy(cast(), "restore", context({ editing: false }))).toMatchObject({ visible: false, enabled: false, reason: null });
  });
});
