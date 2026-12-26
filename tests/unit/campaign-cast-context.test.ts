import { describe, expect, it } from "vitest";
import { castGenerationSnapshotSchema, castGenerationSnapshotFingerprint } from "../../packages/contracts/src/campaign-cast-context.js";
import { selectCastContext } from "../../packages/domain/src/campaign-cast-context.js";
import { CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { estimateTokens } from "../../packages/domain/src/text.js";

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function fixture() {
  const character = { id: id(1), name: "Mara", aliases: ["The Watcher"], origin: { kind: "discovered" as const },
    profile: { "appearance.description": "blue eyes", "state.location": "the gate" }, pinned: false, ignored: false,
    revision: 2, firstObservedTurn: 1, lastObservedTurn: 4 };
  const evidence = { kind: "turn" as const, turnId: id(10), turnNumber: 4, narrationRevision: 0,
    sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara has blue eyes and waits at the gate." };
  return { version: "cast-context-v1" as const, scope: { ownerUserId: id(100), campaignId: id(101) }, worldVersionId: id(102),
    revision: 2, boundary: { turnNumber: 4, timelineRevision: 0 }, coverageStartTurn: 1, trackedThroughTurn: 4,
    discoveryStatus: "current" as const, characters: [character], details: [{ characterId: id(1), overrides: [], observations: [
      { id: id(11), characterId: id(1), field: "appearance.description" as const, value: "blue eyes", mode: "fact" as const,
        speakerCharacterId: null, supersedesObservationId: null, evidence },
      { id: id(12), characterId: id(1), field: "state.location" as const, value: "the gate", mode: "fact" as const,
        speakerCharacterId: null, supersedesObservationId: null, evidence }
    ] }] };
}
const select = (snapshot: unknown, budgetTokens = 3000, direction = "Visit The Watcher") => selectCastContext({
  snapshot: castGenerationSnapshotSchema.parse(snapshot), budgetTokens, direction, currentScene: "", openThreads: []
});

describe("captured cast context", () => {
  it("preserves its fingerprint across JSON persistence of absent optional fields", () => {
    const input = fixture();
    const snapshot = { ...input, details: input.details.map((detail) => ({ ...detail,
      observations: detail.observations.map((observation) => ({ ...observation,
        evidence: { ...observation.evidence, invalidated: undefined } })) })) };
    expect(castGenerationSnapshotFingerprint(snapshot)).toBe(castGenerationSnapshotFingerprint(JSON.parse(JSON.stringify(snapshot))));
  });
  it("cites the later tied observation that replaced a state edit", () => {
    const input = fixture();
    const observation = input.details[0]!.observations[1]!;
    const snapshot = { ...input, details: [{ ...input.details[0],
      overrides: [{ field: "state.location", value: "the docks", evidence: { kind: "user", editId: id(20), effectiveTurnNumber: 3 } }],
      observations: [...input.details[0]!.observations, { ...observation, id: id(13) }] }] };
    const result = selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(snapshot), contextProtocol: CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      direction: "Mara", currentScene: "", openThreads: [], budgetTokens: 3000 });
    expect(result.records[0]!.fields).toContainEqual(expect.objectContaining({ field: "state.location", value: "the gate", authority: "observation", evidenceId: id(13) }));
  });
  it("keeps the snapshot closed and rejects foreign or duplicate evidence bindings", () => {
    const input = fixture();
    expect(castGenerationSnapshotSchema.safeParse({ ...input, secret: "no" }).success).toBe(false);
    input.details[0]!.observations[0]!.characterId = id(9);
    expect(castGenerationSnapshotSchema.safeParse(input).success).toBe(false);
    const duplicate = fixture(); duplicate.details.push(duplicate.details[0]!);
    expect(castGenerationSnapshotSchema.safeParse(duplicate).success).toBe(false);
    const future = fixture(); future.characters[0]!.lastObservedTurn = 5;
    expect(castGenerationSnapshotSchema.safeParse(future).success).toBe(false);
  });
  it("selects an alias with complete dated fields and exact serialized token accounting", () => {
    const result = select(fixture());
    expect(result.records.map((record) => record.characterId)).toEqual([id(1)]);
    expect(result.explanation.selected).toEqual([{ characterId: id(1), name: "Mara", reason: "direct_reference" }]);
    expect(result.records[0]!.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "appearance.description", value: "blue eyes", authority: "observation", evidenceId: id(11) }),
      expect.objectContaining({ field: "state.location", value: "the gate" })
    ]));
    expect(result.content).toContain('"turnNumber":4');
    expect(result.estimatedTokens).toBe(estimateTokens(result.content));
  });
  it("retains user portrayal authority during lag and omits stale dynamic observations", () => {
    const input = fixture();
    const snapshot = { ...input, boundary: { turnNumber: 8, timelineRevision: 0 }, discoveryStatus: "pending", details: [{
      ...input.details[0], overrides: [{ field: "appearance.description", value: "green eyes",
        evidence: { kind: "user", editId: id(20), effectiveTurnNumber: 7 } }]
    }] };
    const result = select(snapshot);
    expect(result.content).toContain("green eyes"); expect(result.content).not.toContain("blue eyes");
    expect(result.content).not.toContain("the gate"); expect(result.content).toContain("historical");
    expect(result.records[0]!.fields[0]).toMatchObject({ authority: "user", evidenceId: id(20) });
    expect(result.omittedFieldCount).toBe(1);
    const stable = select({ ...input, boundary: { turnNumber: 8, timelineRevision: 0 }, discoveryStatus: "pending" });
    expect(stable.content).toContain("blue eyes"); expect(stable.content).not.toContain("the gate");
    const correctedState = select({ ...snapshot, details: [{ ...input.details[0], overrides: [{ field: "state.location", value: "the harbor",
      evidence: { kind: "user", editId: id(21), effectiveTurnNumber: 7 } }] }] });
    expect(correctedState.content).toContain("the harbor"); expect(correctedState.content).not.toContain("the gate");
  });
  it("drops whole fields and records at budget boundaries without restoring overridden values", () => {
    const input = fixture();
    const snapshot = { ...input, details: [{ ...input.details[0], overrides: [{ field: "appearance.description", value: "green ".repeat(300),
      evidence: { kind: "user", editId: id(20), effectiveTurnNumber: 4 } }] }] };
    const result = select(snapshot, 220);
    expect(result.estimatedTokens).toBeLessThanOrEqual(220);
    expect(result.content).not.toContain("blue eyes"); expect(result.content).not.toContain("green");
    expect(result.omittedFieldCount).toBeGreaterThan(0);
    const zero = select(snapshot, 0);
    expect(zero.records).toEqual([]); expect(zero.content).toBe(""); expect(zero.estimatedTokens).toBe(0);
    expect(zero.explanation.omitted).toContainEqual({ characterId: id(1), reason: "budget" });
  });
  it("excludes ignored and duplicate protagonist cards and does not resolve a shared alias", () => {
    const input = fixture();
    input.characters.push({ ...input.characters[0]!, id: id(2), name: "Iven" });
    input.details.push({ characterId: id(2), overrides: [], observations: [] });
    expect(select(input).records).toEqual([]);
    input.characters[0]!.ignored = true;
    expect(select(input, 3000, "Mara").records.some((record) => record.characterId === id(1))).toBe(false);
    const hero = fixture();
    expect(select({ ...hero, characters: [{ ...hero.characters[0], origin: { kind: "protagonist", selectedCharacterId: null } }] }).records).toEqual([]);
  });
  it("never asserts claims, invalidated observations, future evidence or unsourced profile fields", () => {
    const input = fixture();
    const snapshot = { ...input, details: [{ ...input.details[0], observations: [
      { ...input.details[0]!.observations[0], mode: "claim", speakerCharacterId: id(1) },
      { ...input.details[0]!.observations[1], evidence: { ...input.details[0]!.observations[1]!.evidence, invalidated: true } }
    ] }] };
    expect(select(snapshot).records[0]!.fields).toEqual([]);
    const future = fixture(); future.details[0]!.observations[0]!.evidence.turnNumber = 5;
    expect(select(future).content).not.toContain("blue eyes");
  });
  it("withdraws dependent supersessions when the supporting source is invalidated", () => {
    const input = fixture();
    const prior = input.details[0]!.observations[0]!;
    const snapshot = { ...input, details: [{ ...input.details[0], observations: [
      { ...prior, evidence: { ...prior.evidence, invalidated: true } },
      { ...prior, id: id(13), value: "green eyes", supersedesObservationId: prior.id }
    ] }] };
    expect(select(snapshot).content).not.toContain("green eyes");
  });
  it("does not turn a previous world's dynamic facts into current state", () => {
    const input = fixture();
    const snapshot = { ...input, details: [{ ...input.details[0], observations: [{ ...input.details[0]!.observations[1],
      evidence: { kind: "historical_world", sourceWorldVersionId: id(99), sourcePath: "/entities/mara/location" }
    }] }] };
    expect(select(snapshot).content).not.toContain("the gate");
  });
  it("prioritizes direct scene references, active threads, pins and recent characters deterministically", () => {
    const input = fixture();
    for (const [number, name, pinned] of [[2, "Iven", true], [3, "Sela", false], [4, "Zeta", false]] as const) {
      input.characters.push({ ...input.characters[0]!, id: id(number), name, aliases: [], pinned });
      input.details.push({ characterId: id(number), observations: [], overrides: [] });
    }
    const result = selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(input), budgetTokens: 3000,
      direction: "Mara", currentScene: "", openThreads: ["Find Sela"] });
    expect(result.records.map((record) => record.characterId)).toEqual([id(1), id(3), id(2), id(4)]);
    expect(selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(input), budgetTokens: 3000,
      direction: "Mara", currentScene: "", openThreads: ["Find Sela"] })).toEqual(result);
  });
});

it("selects v2 fiction under headroom while preserving the legacy selector", () => {
  const old = fixture();
  const modern = { ...old, version: "cast-context-v2" as const,
    details: [{ characterId: id(1), observations: [], overrides: [] }],
    fiction: [{ characterId: id(1), fields: [{ field: "story.role", value: "a guardian", source: "authored", evidenceId: id(11) }] }] };
  expect(select(modern, 0).content).toBe("");
  const result = select(modern, 3000);
  expect(result.content).toContain("a guardian");
  expect(castGenerationSnapshotSchema.safeParse({ ...modern, fiction: [{ characterId: id(1), fields: [{ field: "extension.private", value: "secret", source: "authored" }] }] }).success).toBe(false);
  expect(castGenerationSnapshotSchema.safeParse({ ...modern, fiction: [{ characterId: id(1), fields: [modern.fiction[0]!.fields[0], modern.fiction[0]!.fields[0]] }] }).success).toBe(false);
  expect(result.estimatedTokens).toBeLessThanOrEqual(3000);
  expect(select(old).content).toContain("blue eyes");
});

it("prioritizes recent activity above thirty pins and explains field budget omissions", () => {
  const old = fixture();
  const characters = Array.from({ length: 30 }, (_, i) => ({ ...old.characters[0]!, id: id(200 + i), name: `Witness ${i}`, aliases: [], pinned: true,
    firstObservedTurn: 0, lastObservedTurn: i === 29 ? 4 : 0 }));
  const modern = { ...old, version: "cast-context-v2" as const, characters,
    details: characters.map(person => ({ characterId: person.id, observations: [], overrides: [] })),
    fiction: characters.map(person => ({ characterId: person.id, fields: [
      { field: "story.role", value: "r".repeat(600), source: "authored", evidenceId: `${id(50)}:story.role` },
      { field: "story.background", value: "b".repeat(600), source: "campaign_edit", evidenceId: `${id(51)}:story.background` }
    ] })) };
  const result = select(modern, 1000, "Wait");
  expect(result.estimatedTokens).toBeLessThanOrEqual(1000);
  expect(result.explanation.selected[0]).toMatchObject({ characterId: id(229), reason: "recent_observation" });
  expect(result.explanation.omittedFields?.length).toBeGreaterThan(0);
  expect(result.explanation.omittedFields?.every(item => item.reason === "budget")).toBe(true);
  expect(result.records.flatMap(record => record.fields).every(field => field.evidenceId.includes(":"))).toBe(true);
  expect(select(modern, 0, "Wait").omittedCharacterIds).toHaveLength(30);
});

describe("the evidence ID of a field", () => {
  const people = Array.from({ length: 8 }, (_, i) => ({ ...fixture().characters[0]!, id: id(400 + i), name: `Witness ${i}`, aliases: [], pinned: true, firstObservedTurn: 0, lastObservedTurn: 0 }));
  const paths = ["story.role", "state.location", "state.condition", "state.clothing"] as const;
  const snapshot = castGenerationSnapshotSchema.parse({ ...fixture(), version: "cast-context-v3", characters: people,
    details: people.map(person => ({ characterId: person.id, observations: [], overrides: [] })),
    fiction: people.map((person, i) => ({ characterId: person.id, fields: paths.map((field, n) => ({ field, value: `${field} of witness ${i}`, source: "observation", evidenceKind: "turn", evidenceId: `${id(500 + 10 * i + n)}:${field}`, effectiveTurn: 3 })) })) });
  const run = (castWireRevision?: 1 | 2, budgetTokens = 3000) => selectCastContext({ snapshot, budgetTokens, direction: "Wait.", currentScene: "", openThreads: [],
    contextProtocol: STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, ...(castWireRevision ? { castWireRevision } : {}) });

  it("is sent under revision 1, which is also what a job without a revision gets", () => {
    expect(run(1)).toEqual(run());
    expect(JSON.parse(run().content).characters[0].fields[0]).toEqual({ field: "story.role", value: "story.role of witness 0", authority: "observation", evidenceId: `${id(500)}:story.role`, source: { kind: "turn", turnNumber: 3 } });
  });

  it("is left out of the content under revision 2 and stays with the selection", () => {
    const before = run(1), after = run(2);
    expect(after.content).not.toContain("evidenceId");
    for (const [index, record] of after.records.entries()) {
      expect(record.fields).toEqual(before.records[index]!.fields);
      expect(record.fields.every(field => field.evidenceId.endsWith(`:${field.field}`))).toBe(true);
      expect(JSON.parse(record.content)).toEqual(JSON.parse(after.content).characters[index]);
    }
    const expected = JSON.parse(before.content);
    for (const character of expected.characters) for (const field of character.fields) delete field.evidenceId;
    expect(after.content).toBe(JSON.stringify(expected));
  });

  it("no longer takes the place of story facts in a small budget", () => {
    const before = run(1, 600), after = run(2, 600), count = (result: typeof before) => result.records.flatMap(record => record.fields).length;
    expect(after.estimatedTokens).toBeLessThanOrEqual(600);
    expect(count(after)).toBeGreaterThan(count(before));
    expect(after.omittedFieldCount).toBeLessThan(before.omittedFieldCount);
  });

  it("stays in a v1 snapshot, which only a job from before the revision has", () => {
    const replay = (castWireRevision?: 1 | 2) => selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(fixture()), budgetTokens: 3000, direction: "Mara", currentScene: "", openThreads: [], ...(castWireRevision ? { castWireRevision } : {}) });
    expect(replay().content).toContain(`"evidenceId":"${id(11)}"`);
    expect(replay(2)).toEqual(replay());
  });
});

it("keeps pin-first ranking and overrides first in campaigns without an active seed", () => {
  const old = fixture();
  const characters = [0, 1].map(i => ({ ...old.characters[0]!, id: id(300 + i), name: `Witness ${i}`, aliases: [], pinned: i === 0, firstObservedTurn: 0, lastObservedTurn: i === 1 ? 4 : 0 }));
  const modern = { ...old, version: "cast-context-v2" as const, characters,
    details: characters.map(person => ({ characterId: person.id, observations: [], overrides: [] })),
    fiction: characters.map(person => ({ characterId: person.id, fields: [
      { field: "story.role", value: "Observed role", source: "observation", evidenceKind: "turn", evidenceId: `${id(60)}:story.role`, effectiveTurn: 1 },
      { field: "story.background", value: "Manual history", source: "override", evidenceKind: "user", evidenceId: `${id(61)}:story.background` }
    ] })) };
  const result = select(modern, 1000, "Wait");
  expect(result.explanation.selected[0]).toMatchObject({ characterId: id(300), reason: "pinned" });
  expect(result.records[0]!.fields[0]).toMatchObject({ field: "story.background", authority: "user" });
});

it("keeps dated lower-authority state through enrollment gaps and distinguishes discovery off", () => {
  const old = fixture();
  const modern = { ...old, version: "cast-context-v2" as const, discoveryStatus: "pending" as const, trackedThroughTurn: 1,
    details: [{ characterId: id(1), observations: [], overrides: [] }],
    fiction: [{ characterId: id(1), fields: [
      { field: "story.goals", value: "find the ship", source: "observation", evidenceId: `${id(11)}:story.goals`, evidenceKind: "turn" as const, effectiveTurn: 1 },
      { field: "state.location", value: "the harbor", source: "observation", evidenceId: `${id(12)}:state.location`, evidenceKind: "turn" as const, effectiveTurn: 1 }
    ] }] };
  const gap = JSON.parse(select(modern).content);
  expect(gap.notice).toContain("incomplete");
  expect(gap.characters[0].fields).toEqual(expect.arrayContaining([
    expect.objectContaining({ field: "story.goals", authority: "observation", source: { kind: "turn", turnNumber: 1 } }),
    expect.objectContaining({ field: "state.location", authority: "observation", source: { kind: "turn", turnNumber: 1 } })
  ]));
  const off = JSON.parse(select({ ...modern, discoveryStatus: "off" }).content);
  expect(off.notice).toContain("discovery is off");
  expect(off.characters[0].fields).toEqual(gap.characters[0].fields);
});

it("selects only unretracted context contributions without reviving superseded facts", () => {
  const input = fixture();
  const prior = input.details[0]!.observations[0]!;
  const newer = { ...prior, id: id(13), value: "green eyes", supersedesObservationId: prior.id };
  const snapshot = { ...input, details: [{ ...input.details[0]!, observations: [prior, newer] }] };
  const selectWith = (ids: string[]) => selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(snapshot), budgetTokens: 3000, direction: "Mara", currentScene: "", openThreads: [], retractedObservationIds: new Set(ids) });
  expect(selectWith([]).content).toContain("green eyes");
  expect(selectWith([newer.id]).content).not.toContain("green eyes");
  expect(selectWith([newer.id]).content).not.toContain("blue eyes");
  const captured = castGenerationSnapshotSchema.parse({ ...snapshot, retractedObservationIds: [newer.id] });
  const replay = selectCastContext({ snapshot: captured, budgetTokens: 3000, direction: "Mara", currentScene: "", openThreads: [], retractedObservationIds: new Set() });
  expect(replay.content).not.toContain("green eyes");
  expect(replay.content).not.toContain("blue eyes");
  expect(castGenerationSnapshotFingerprint(captured)).not.toBe(castGenerationSnapshotFingerprint(snapshot));
});

it("reinstates ordinary static conflict in context when a fact is restored", () => {
  const input = fixture();
  const prior = input.details[0]!.observations[0]!;
  const newer = { ...prior, id: id(13), value: "brown eyes" };
  const snapshot = castGenerationSnapshotSchema.parse({ ...input, details: [{ ...input.details[0]!, observations: [prior, newer] }] });
  const context = (retractedObservationIds: ReadonlySet<string>) => selectCastContext({ snapshot, retractedObservationIds,
    budgetTokens: 3000, direction: "Mara", currentScene: "", openThreads: [] }).content;
  expect(context(new Set())).not.toContain("blue eyes");
  expect(context(new Set())).not.toContain("brown eyes");
  expect(context(new Set([newer.id]))).toContain("blue eyes");
  expect(context(new Set())).not.toContain("blue eyes");
});


it.each(["current", "pending", "failed", "off"] as const)("selects frozen notices on both cast snapshot paths: %s", (status) => {
  const old = fixture();
  const modern = { ...old, version: "cast-context-v2" as const, details: [{ characterId: id(1), observations: [], overrides: [] }],
    fiction: [{ characterId: id(1), fields: [{ field: "story.role", value: "guardian", source: "authored", evidenceId: id(11) }] }] };
  const v3 = status === "current" ? "User corrections are portrayal authority from their effective turn. User state edits are authority until later story evidence. Older conflicting facts remain historical evidence."
    : status === "off" ? "Character discovery is off. User corrections guide portrayal; state edits yield to later recorded story evidence. Observations are dated last-known state; use accepted history for later events."
      : "Tracking is incomplete. User corrections remain portrayal authority; user state edits are authority until later recorded story evidence. Other observations are dated, lower-authority last-known state; use accepted history for intervening events.";
  for (const snapshot of [old, modern]) {
    const captured = castGenerationSnapshotSchema.parse({ ...snapshot, discoveryStatus: status, trackedThroughTurn: status === "current" ? 4 : 1 });
    const run = (contextProtocol: string) => JSON.parse(selectCastContext({ snapshot: captured, direction: "Mara", currentScene: "", openThreads: [], budgetTokens: 3000, contextProtocol }).content).notice;
    expect(run(CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION)).toBe(v3);
    const expectedOld = snapshot.version === "cast-context-v1"
      ? status === "current" ? "User field overrides are current portrayal authority from their effective turn. Older conflicting facts remain historical evidence." : "Tracking is incomplete. User field overrides remain portrayal authority; stable observations are dated historical evidence. Dynamic observations are omitted. Use accepted history for intervening events."
      : status === "current" ? "Authored and user-edited fields guide portrayal. Observations are lower-authority evidence." : status === "off" ? "Character discovery is off. Observations are dated, lower-authority last-known state; use accepted history for later events." : "Character tracking is incomplete. Observations are dated, lower-authority last-known state; use accepted history for later events.";
    expect(run(CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION)).toBe(expectedOld);
  }
});

it.each(["state.location", "state.condition", "state.clothing", "story.goals"] as const)("attributes %s to the effective evidence across tracking gaps", (field) => {
  const input = fixture();
  const observation = { ...input.details[0]!.observations[1]!, field, value: "the palace", evidence: { ...input.details[0]!.observations[1]!.evidence, turnNumber: 20 } };
  const edit = { field, value: "the docks", evidence: { kind: "user" as const, editId: id(50), effectiveTurnNumber: 12 } };
  const snapshot = { ...input, boundary: { turnNumber: 21, timelineRevision: 0 }, trackedThroughTurn: 20, discoveryStatus: "pending" as const,
    details: [{ characterId: id(1), observations: [observation], overrides: [edit] }] };
  const run = (value: unknown, protocol: string) => selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(value), contextProtocol: protocol, direction: "Mara", currentScene: "", openThreads: [], budgetTokens: 3000 });
  const v3 = (value: unknown) => run(value, CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION);
  expect(v3(snapshot).records[0]!.fields).toContainEqual(expect.objectContaining({ field, value: "the palace", authority: "observation", evidenceId: observation.id }));
  expect(run(snapshot, CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION).records[0]!.fields).toContainEqual(expect.objectContaining({ field, value: "the docks", authority: "user" }));
  expect(v3({ ...snapshot, retractedObservationIds: [observation.id] }).records[0]!.fields).toContainEqual(expect.objectContaining({ field, value: "the docks", authority: "user" }));
  expect(v3({ ...snapshot, details: [{ ...snapshot.details[0], overrides: [{ ...edit, evidence: { ...edit.evidence, effectiveTurnNumber: 21 } }] }] }).records[0]!.fields).toContainEqual(expect.objectContaining({ field, value: "the docks", authority: "user" }));
  const unedited = v3({ ...snapshot, details: [{ ...snapshot.details[0], overrides: [] }] });
  expect(unedited.records[0]!.fields).not.toContainEqual(expect.objectContaining({ field }));
  expect(unedited.omittedFieldCount).toBe(1);
});


it("keeps V3 legacy last-known dynamic observations with discovery off", () => {
  const input = fixture();
  const result = selectCastContext({ snapshot: castGenerationSnapshotSchema.parse({ ...input, discoveryStatus: "off", trackedThroughTurn: null, coverageStartTurn: null }), contextProtocol: CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, budgetTokens: 3000, direction: "Mara", currentScene: "", openThreads: [] });
  expect(result.records[0]!.fields).toContainEqual(expect.objectContaining({ field: "state.location", value: "the gate", authority: "observation" }));
});

it("excludes the character named by pointOfViewCharacterId and keeps the Starting Character out when it is that id", () => {
  const input = fixture();
  const hero = { ...input.characters[0]!, id: id(2), name: "Iven", aliases: [], origin: { kind: "protagonist" as const, selectedCharacterId: null } };
  const v1 = { ...input, characters: [...input.characters, hero] as unknown as typeof input.characters,
    details: [...input.details, { characterId: id(2), overrides: [], observations: [] }] };
  const v2 = { ...v1, version: "cast-context-v2" as const, details: v1.details.map((detail) => ({ ...detail, observations: [] })),
    fiction: [id(1), id(2)].map((characterId) => ({ characterId, fields: [{ field: "story.role", value: `role of ${characterId}`, source: "authored", evidenceId: characterId }] })) };
  for (const snapshot of [v1, v2]) {
    const run = (pointOfViewCharacterId?: string) => selectCastContext({ snapshot: castGenerationSnapshotSchema.parse(snapshot), budgetTokens: 3000,
      direction: "Mara meets Iven", currentScene: "", openThreads: [], ...(pointOfViewCharacterId ? { pointOfViewCharacterId } : {}) });
    const ids = (result: ReturnType<typeof run>) => result.records.map((record) => record.characterId);
    // Without an id the existing protagonist rule applies unchanged.
    expect(ids(run())).toEqual([id(1)]);
    // The Starting Character stays out when it is the Point-of-View Character.
    expect(run(id(2))).toEqual(run());
    // The named Point-of-View Character is excluded from ranked Supporting Characters; the Starting
    // Character is never ranked, because the entity catalog has no campaign entry for it.
    const other = run(id(1));
    expect(ids(other)).toEqual([]);
    expect(other.explanation.selected).toEqual([]);
    expect(other.explanation.omitted.map((item) => item.characterId)).not.toContain(id(1));
  }
});

describe("after the point of view was switched", () => {
  const alden = id(2), mara = id(1), tomas = id(3), keela = id(4), baseTurn = 4;
  type Person = { id: string; name: string; origin?: unknown; pinned?: boolean; lastObservedTurn?: number; source?: string };
  const snapshot = (...people: Person[]) => {
    const base = fixture(), characters = people.map(({ source: _source, ...person }) => ({ ...base.characters[0]!, aliases: [], profile: {}, origin: { kind: "manual" }, firstObservedTurn: 0, lastObservedTurn: 0, ...person }));
    return castGenerationSnapshotSchema.parse({ ...base, version: "cast-context-v2", discoveryStatus: "off", coverageStartTurn: null, trackedThroughTurn: null, characters,
      details: characters.map((person) => ({ characterId: person.id, observations: [], overrides: [] })),
      fiction: people.map((person) => ({ characterId: person.id, fields: [{ field: "story.role", value: `role of ${person.name}`, evidenceId: `${person.id}:story.role`,
        ...(person.source === "observation" ? { source: "observation", evidenceKind: "turn", effectiveTurn: 1 } : { source: "authored" }) }] })) });
  };
  const starting: Person = { id: alden, name: "Alden", origin: { kind: "protagonist", selectedCharacterId: null } };
  const run = (input: ReturnType<typeof snapshot>, options: { direction?: string; contextProtocol?: string; leaders?: string[]; viewpoint?: string } = {}) => selectCastContext({
    snapshot: input, budgetTokens: 3000, direction: options.direction ?? "Wait.", currentScene: "", openThreads: [], pointOfViewCharacterId: options.viewpoint ?? mara,
    contextProtocol: options.contextProtocol ?? POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, recentLeaderIds: options.leaders ?? [] });
  const selected = (result: ReturnType<typeof run>) => result.records.map((record) => record.characterId);

  it("ranks the Starting Character by reference, pin and recency, and never before this protocol", () => {
    const person = { id: mara, name: "Mara" };
    expect(selected(run(snapshot(person, starting)))).toEqual([]);
    for (const [people, direction] of [[starting, "Ask Alden."], [{ ...starting, pinned: true }, "Wait."], [{ ...starting, lastObservedTurn: baseTurn }, "Wait."]] as const) {
      expect(selected(run(snapshot(person, people), { direction }))).toEqual([alden]);
      expect(selected(run(snapshot(person, people), { direction, contextProtocol: CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, leaders: [alden] }))).toEqual([]);
    }
  });

  it("never makes the viewpoint a cast record, also when it is named, pinned and led the last turn", () => {
    const result = run(snapshot({ id: mara, name: "Mara", pinned: true, lastObservedTurn: baseTurn }, starting), { direction: "Mara asks Alden.", leaders: [mara] });
    expect(selected(result)).toEqual([alden]);
    expect(JSON.stringify(result.explanation)).not.toContain(mara);
  });

  it("the previous leader keeps a record after a switch and after a switch back, with discovery off", () => {
    const people = snapshot({ id: mara, name: "Mara" }, starting, { id: tomas, name: "Tomas", pinned: true });
    expect(selected(run(people, { leaders: [alden, alden, alden] }))).toEqual([alden, tomas]);
    expect(selected(run(people, { leaders: [mara, alden, alden], viewpoint: alden }))).toEqual([mara, tomas]);
    // The two leaders before the base turn count as recent. Anyone earlier has to be relevant for another reason.
    expect(selected(run(people, { leaders: [mara, mara, alden] }))).toEqual([alden, tomas]);
    expect(selected(run(people, { leaders: [mara, mara, mara] }))).toEqual([tomas]);
  });

  it("the Starting Character's and the viewpoint's authored fields do not change the order of the others", () => {
    const others: Person[] = [{ id: tomas, name: "Tomas", pinned: true, source: "observation" }, { id: keela, name: "Keela", lastObservedTurn: baseTurn, source: "observation" }];
    const expected = [tomas, keela];
    expect(selected(run(snapshot({ id: mara, name: "Mara", source: "observation" }, { ...starting, source: "observation" }, ...others)))).toEqual(expected);
    expect(selected(run(snapshot({ id: mara, name: "Mara" }, starting, ...others)))).toEqual(expected);
    // An authored field of anybody else still puts recent activity first.
    expect(selected(run(snapshot({ id: mara, name: "Mara" }, starting, others[0]!, { ...others[1]!, source: "authored" })))).toEqual([keela, tomas]);
  });
});

it("a v3 snapshot uses the modern selector", () => {
  const input = fixture(), field = { source: "observation", evidenceKind: "turn", evidenceId: "e1", effectiveTurn: 4 };
  const v3 = { ...input, version: "cast-context-v3", details: [{ characterId: id(1), observations: [], overrides: [] }],
    fiction: [{ characterId: id(1), fields: [{ ...field, field: "state.location", value: "the gate" }, { ...field, field: "state.status", value: "missing" }] }] };
  // The v1 selector reads `details`, which is empty here.
  expect(select(v3).records[0]!.fields.map(item => [item.field, item.value])).toEqual([["state.status", "missing"], ["state.location", "the gate"]]);
});

describe("a character who is dead or gone", () => {
  const status = [STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION];
  const earlier = [CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION];
  function run(value: string, contextProtocol: string, options: { direction?: string; currentScene?: string; openThreads?: string[]; leaders?: string[]; pinned?: boolean; version?: string } = {}) {
    const input = fixture(), field = { source: "observation", evidenceKind: "turn", evidenceId: "e1", effectiveTurn: 4 };
    const starting = { ...input.characters[0]!, id: id(2), name: "Alden", aliases: [], profile: {}, origin: { kind: "protagonist", selectedCharacterId: null } };
    const snapshot = castGenerationSnapshotSchema.parse({ ...input, version: options.version ?? "cast-context-v3", characters: [{ ...input.characters[0]!, pinned: options.pinned ?? true }, starting],
      details: [id(1), id(2)].map(characterId => ({ characterId, observations: [], overrides: [] })),
      fiction: [{ characterId: id(1), fields: [{ ...field, field: "state.location", value: "the gate" }, ...(options.version ? [] : [{ ...field, field: "state.status", value }])] }, { characterId: id(2), fields: [] }] });
    return selectCastContext({ snapshot, budgetTokens: 3000, direction: options.direction ?? "Wait.", currentScene: options.currentScene ?? "", openThreads: options.openThreads ?? [],
      contextProtocol, pointOfViewCharacterId: id(2), recentLeaderIds: options.leaders ?? [] });
  }

  it.each(status)("omits a dead pinned character and includes one named in the direction (%s)", (protocol) => {
    for (const value of ["dead", "departed"]) {
      const omitted = run(value, protocol);
      expect(omitted.records).toEqual([]);
      expect(omitted.content).toBe("");
      expect(omitted.explanation).toMatchObject({ selected: [], omitted: [{ characterId: id(1), reason: "status" }] });
      for (const named of [{ direction: "Bury Mara." }, { currentScene: "Mara lies by the gate." }, { openThreads: ["Who killed Mara?"] }, { leaders: [id(1)] }]) {
        const sent = run(value, protocol, { ...named, pinned: false });
        expect(sent.explanation.omitted).toEqual([]);
        // The status is first, so a small budget keeps it.
        expect(sent.records[0]!.fields[0]).toEqual({ field: "state.status", value, authority: "observation", evidenceId: "e1", source: { kind: "turn", turnNumber: 4 } });
      }
      // They led an earlier turn. That is recency, not a mention.
      expect(run(value, protocol, { leaders: [id(2), id(1)] }).records).toEqual([]);
    }
  });

  it.each(status)("ranks a missing or living character as any other (%s)", (protocol) => {
    for (const value of ["missing", "alive"]) expect(run(value, protocol).records.map(record => record.characterId)).toEqual([id(1)]);
  });

  it.each(earlier)("v19 and v20 jobs select as before (%s)", (protocol) => {
    expect(run("dead", protocol, { version: "cast-context-v2" }).records.map(record => record.characterId)).toEqual([id(1)]);
  });
});
