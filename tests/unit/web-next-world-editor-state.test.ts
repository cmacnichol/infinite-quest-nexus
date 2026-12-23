import { describe, expect, it } from "vitest";
import type { WorldAggregate } from "../../apps/web-next/src/world-editor-model.js";
import {
  addCollectionItem,
  beginDraftSave,
  completeDraftSave,
  createWorldEditorState,
  draftReadiness,
  editWorldDraft,
  failDraftSave,
  removeCollectionItem,
  replaceWorldDraft,
  restoreCollectionItem,
  setWorldCharacterPhoto,
  updateCollectionItem,
  validateWorldDraft
} from "../../apps/web-next/src/world-editor-state.js";

const worldAggregateFixture: WorldAggregate = {
  id: "22222222-2222-4222-8222-222222222222",
  title: "The Glass Observatory",
  status: "draft",
  imageUrl: "",
  forkedFromWorldId: null,
  forkedFromWorldVersionId: null,
  createdAt: "2026-08-11T12:00:00.000Z",
  updatedAt: "2026-08-11T12:30:00.000Z",
  draftRevision: 8,
  draftContent: {
    schemaVersion: 5,
    world: {
      title: "The Glass Observatory",
      genre: "Science fantasy",
      tone: "Numinous",
      premise: "A glass observatory watches impossible stars.",
      backgroundStory: "Its astronomers vanished.",
      firstAction: "Open the western dome.",
      rules: "Reflections remember.",
      customLore: { constellation: "The Pilgrim" }
    },
    playableCharacters: [{ id: "character-1", name: "Mara" }],
    entities: [{ id: "entity-1", name: "Western Dome" }],
    relationships: [],
    rpgStats: [],
    defaultTriggers: [],
    eventTriggers: [],
    assets: [],
    defaults: {},
    importedLore: { source: "portable-export" }
  },
  draftBasedOnWorldVersionId: null,
  draftUpdatedAt: "2026-08-11T12:30:00.000Z",
  versions: [],
  campaigns: []
};

describe("World Editor draft state", () => {
  it("edits a cloned draft without changing the authoritative aggregate or prior state", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const edited = editWorldDraft(state, ["world", "premise"], "A changed premise");

    expect(edited.status).toBe("unsaved");
    expect(edited.draft.world.premise).toBe("A changed premise");
    expect(state.draft.world.premise).not.toBe("A changed premise");
    expect(worldAggregateFixture.draftContent?.world.premise).not.toBe("A changed premise");
  });

  it("replaces the complete draft immutably for scoped extras edits", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const replacement = structuredClone(state.draft);
    replacement.importedLore = { source: "edited" };

    const edited = replaceWorldDraft(state, replacement);

    expect(edited.status).toBe("unsaved");
    expect(edited.draft.importedLore).toEqual({ source: "edited" });
    expect(state.draft.importedLore).toEqual({ source: "portable-export" });
  });

  it("adds and updates cloned collection records without mutating prior state", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const added = addCollectionItem(state, "entities", { id: "entity-2", title: "Eastern Dome" });
    const updated = updateCollectionItem(added, "entities", 1, {
      id: "entity-2",
      title: "Northern Dome",
      importedExtension: { keep: true }
    });

    expect(state.draft.entities).toEqual([{ id: "entity-1", name: "Western Dome" }]);
    expect(added.draft.entities).toHaveLength(2);
    expect(updated.draft.entities[1]).toEqual({
      id: "entity-2",
      title: "Northern Dome",
      importedExtension: { keep: true }
    });
    expect(updated.status).toBe("unsaved");
  });

  it("rejects collection updates outside the current local collection", () => {
    const state = createWorldEditorState(worldAggregateFixture);

    expect(() => updateCollectionItem(state, "entities", 2, {})).toThrow(RangeError);
  });

  it("clears entity links when a character is removed and restores them on undo", () => {
    const base = createWorldEditorState(worldAggregateFixture);
    const character = { ...(base.draft.playableCharacters[0] as object), id: "linked-character" };
    const entity = { ...(base.draft.entities[0] as object), id: "linked-entity", linkedCharacterId: "linked-character" };
    const state = { ...base, draft: { ...base.draft, playableCharacters: [character], entities: [entity] } } as typeof base;
    const removed = removeCollectionItem(state, "playableCharacters", 0);
    expect(removed.draft.entities[0]).not.toHaveProperty("linkedCharacterId");
    const restored = restoreCollectionItem(removed, removed.pendingRemovals[0]!.id);
    expect(restored.draft.entities[0]).toMatchObject({ linkedCharacterId: "linked-character" });
  });

  it("records a reversible collection removal with its original position and value", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const removed = removeCollectionItem(state, "entities", 0);

    expect(removed.draft.entities).toHaveLength(0);
    expect(removed.pendingRemovals).toHaveLength(1);
    expect(removed.pendingRemovals[0]).toMatchObject({
      collection: "entities",
      originalIndex: 0,
      value: { id: "entity-1", name: "Western Dome" }
    });

    const restored = restoreCollectionItem(removed, removed.pendingRemovals[0]!.id);
    expect(restored.draft.entities).toEqual([{ id: "entity-1", name: "Western Dome" }]);
    expect(restored.pendingRemovals).toHaveLength(0);
    expect(removed.draft.entities).toHaveLength(0);
  });

  it("allocates monotonic removal ids that are not reused after undo", () => {
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["entities"], [
      { id: "a" }, { id: "b" }
    ]);
    const firstRemoval = removeCollectionItem(state, "entities", 0);
    const firstId = firstRemoval.pendingRemovals[0]!.id;
    const restored = restoreCollectionItem(firstRemoval, firstId);
    const secondRemoval = removeCollectionItem(restored, "entities", 0);

    expect(firstId).toBe("draft-removal-1");
    expect(secondRemoval.pendingRemovals[0]!.id).toBe("draft-removal-2");
    expect(restoreCollectionItem(secondRemoval, firstId)).toBe(secondRemoval);
  });

  it.each(["first-then-second", "second-then-first"] as const)(
    "restores four-item removals in exact original order when undoing %s",
    (restorationOrder) => {
      const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["entities"], [
        { id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }
      ]);
      const withoutB = removeCollectionItem(state, "entities", 1);
      const withoutBOrC = removeCollectionItem(withoutB, "entities", 1);
      const [first, second] = withoutBOrC.pendingRemovals;
      const ids = restorationOrder === "first-then-second"
        ? [first!.id, second!.id]
        : [second!.id, first!.id];

      const partiallyRestored = restoreCollectionItem(withoutBOrC, ids[0]!);
      const restored = restoreCollectionItem(partiallyRestored, ids[1]!);

      expect(restored.draft.entities).toEqual([
        { id: "a" }, { id: "b" }, { id: "c" }, { id: "d" }
      ]);
    }
  );

  it("returns a stable title path when the required title is blank", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const validation = validateWorldDraft(editWorldDraft(state, ["world", "title"], "  "));

    expect(validation.issues).toEqual([
      { path: "world.title", severity: "error", message: "World title is required." }
    ]);
  });

  it("rejects malformed advanced JSON before changing draft state", () => {
    const state = createWorldEditorState(worldAggregateFixture);

    expect(() => editWorldDraft(state, ["defaults"], '{"startingLocation":')).toThrow("valid JSON");
    expect(state.draft.defaults).toEqual({});
  });

  it("parses valid advanced JSON into an immutable draft edit", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const edited = editWorldDraft(state, ["defaults"], '{"startingLocation":"western-dome"}');

    expect(edited.draft.defaults).toEqual({ startingLocation: "western-dome" });
    expect(state.draft.defaults).toEqual({});
  });

  it.each([
    ["defaults", "[]", "JSON object"],
    ["playableCharacters", "{}", "JSON array"],
    ["entities", "{}", "JSON array"],
    ["relationships", "{}", "JSON array"],
    ["rpgStats", "{}", "JSON array"],
    ["defaultTriggers", "{}", "JSON array"],
    ["eventTriggers", "{}", "JSON array"],
    ["assets", "null", "JSON array"]
  ])("rejects valid JSON with the wrong %s root shape before changing state", (root, json, message) => {
    const state = createWorldEditorState(worldAggregateFixture);

    expect(() => editWorldDraft(state, [root], json)).toThrow(message);
    expect(state.draft).toEqual(worldAggregateFixture.draftContent);
  });

  it("reports all five readiness sections, warning counts, and preserved-data notices", () => {
    const state = createWorldEditorState(worldAggregateFixture);
    const readiness = draftReadiness(state);

    expect(readiness.sections).toEqual([
      { section: "Overview", ready: true, issueCount: 0 },
      { section: "Characters", ready: true, issueCount: 0 },
      { section: "Canon", ready: true, issueCount: 0 },
      { section: "Mechanics", ready: true, issueCount: 0 },
      { section: "Assets", ready: true, issueCount: 0 }
    ]);
    expect(readiness.warningCount).toBe(2);
    expect(readiness.notices).toEqual([
      { path: "world.customLore", message: "Preserved unknown data will be saved unchanged." },
      { path: "importedLore", message: "Preserved unknown data will be saved unchanged." }
    ]);
  });

  it("marks Overview not ready when title validation fails", () => {
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["world", "title"], "");

    expect(draftReadiness(state).sections[0]).toEqual({ section: "Overview", ready: false, issueCount: 1 });
  });

  it("keeps a section ready when its only validation issue is a warning", () => {
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["world", "premise"], "");

    expect(validateWorldDraft(state).issues).toContainEqual({
      path: "world.premise",
      severity: "warning",
      message: "A world premise is recommended."
    });
    expect(draftReadiness(state).sections[0]).toEqual({ section: "Overview", ready: true, issueCount: 1 });
  });

  it("reports event rules that campaigns cannot use without blocking the draft save", () => {
    const rule = { id: "arrival", name: "Arrival", condition: "The gate opens." };
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["eventTriggers"], [
      { ...rule, action: "The keeper waves." }, rule, { ...rule, name: "", effect: "The keeper waves." }, {}, null
    ]);

    const readiness = draftReadiness(state);
    expect(readiness.sections[3]).toEqual({ section: "Mechanics", ready: false, issueCount: 4 });
    expect(readiness.campaignIssues).toEqual(["Event rule 2 needs a valid effect.", "Event rule 3 needs a valid name.",
      "Event rule 4 needs a valid name, condition, effect.", "Event rule 5 is invalid."]);
    expect(validateWorldDraft(state).issues).toEqual([]);
  });

  it("reports more event rules than a campaign accepts, also when one of them is invalid", () => {
    const rules = Array.from({ length: 201 }, (_, index) => ({ id: `rule-${index}`, name: "Arrival", condition: "The gate opens.", effect: "The keeper waves." }));
    const readinessFor = (eventTriggers: unknown[]) =>
      draftReadiness(editWorldDraft(createWorldEditorState(worldAggregateFixture), ["eventTriggers"], eventTriggers));
    const tooMany = "This world version has too many event rules (maximum 200).";

    expect(readinessFor(rules.slice(0, 200)).campaignIssues).toEqual([]);
    expect(readinessFor(rules).campaignIssues).toEqual([tooMany]);
    expect(readinessFor(rules).sections[3]).toEqual({ section: "Mechanics", ready: false, issueCount: 1 });
    expect(readinessFor([{ ...rules[0], effect: "" }, ...rules.slice(1)]).campaignIssues).toEqual([tooMany, "Event rule 1 needs a valid effect."]);
  });

  it("says how long an event rule field is when it is over the campaign limit", () => {
    const rule = { id: "arrival", name: "Arrival", condition: "The gate opens.", effect: "The keeper waves." };
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["eventTriggers"], [
      { ...rule, effect: "x".repeat(4649) }, { ...rule, name: "x".repeat(301), condition: "", effect: "x".repeat(4001) }
    ]);

    const readiness = draftReadiness(state);
    expect(readiness.sections[3]).toEqual({ section: "Mechanics", ready: false, issueCount: 2 });
    expect(readiness.campaignIssues).toEqual(["Event rule 1's effect is 4,649 characters; the limit is 4,000.",
      "Event rule 2 needs a valid condition. Its name is 301 characters; the limit is 300. Its effect is 4,001 characters; the limit is 4,000."]);
  });

  it("follows a saved photo without changing the other edits or the status", () => {
    const photo = "aaaaaaaa-1111-4111-8111-111111111111";
    let state = createWorldEditorState({ ...worldAggregateFixture, draftContent: { ...worldAggregateFixture.draftContent!, playableCharacters: [{ id: "a", name: "Ada" }, { id: "b", name: "Bo" }] } });
    state = setWorldCharacterPhoto(state, "a", photo, 9);
    expect([state.status, state.revision]).toEqual(["saved", 9]);
    expect(state.draft.playableCharacters).toEqual([{ id: "a", name: "Ada", photoAssetId: photo }, { id: "b", name: "Bo" }]);
    state = setWorldCharacterPhoto(updateCollectionItem(state, "playableCharacters", 0, { id: "a", name: "Ada V", photoAssetId: photo }), "a", null, 10);
    expect([state.status, state.revision, state.draft.playableCharacters[0]]).toEqual(["unsaved", 10, { id: "a", name: "Ada V" }]);
    // A removed character that comes back has the photo that the server has.
    state = setWorldCharacterPhoto(removeCollectionItem(state, "playableCharacters", 0), "a", photo, 11);
    expect(restoreCollectionItem(state, state.pendingRemovals[0]!.id).draft.playableCharacters[0]).toEqual({ id: "a", name: "Ada V", photoAssetId: photo });
  });

  it("transitions through saving and completes with the server revision and content", () => {
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["world", "premise"], "Changed");
    const saving = beginDraftSave(state);
    const savedContent = { ...saving.draft, world: { ...saving.draft.world, title: "Saved title" } };
    const saved = completeDraftSave(saving, { title: "Saved title", revision: 9, content: savedContent });

    expect(saving.status).toBe("saving");
    expect(saved.status).toBe("saved");
    expect(saved.revision).toBe(9);
    expect(saved.draft.world.title).toBe("Saved title");
    expect(saved.authoritativeWorld.title).toBe("Saved title");
    expect(saved.pendingRemovals).toEqual([]);
    expect(state.status).toBe("unsaved");
  });

  it("preserves the local draft when a save fails", () => {
    const state = editWorldDraft(createWorldEditorState(worldAggregateFixture), ["world", "premise"], "Changed");
    const saving = beginDraftSave(state);
    const failed = failDraftSave(saving, "conflict", "Reload required");

    expect(failed.status).toBe("error");
    expect(failed.saveError).toEqual({ kind: "conflict", message: "Reload required" });
    expect(failed.draft).toEqual(state.draft);
    expect(saving.status).toBe("saving");
  });
});
