import { describe, expect, it } from "vitest";
import { castAuthoredValuesSchema, castBoundarySchema, castCharacterSchema, castEvidenceSchema, castObservationSchema, castProfileSchema, castScopeSchema, castCommandSchema, castDetailProfileSchema, castOverrideProfileSchema, castOverrideSchema, castTrackedFieldSchema, CAST_STATUS_VALUES, editCastCharacterSchema, portableCampaignCastSchema, SUPPORTED_CAST_ARCHIVE_VERSIONS, castArchiveNeedsV7 } from "../../packages/contracts/src/campaign-cast.js";
import { Ajv } from "ajv";
import { castContextFictionFieldSchema, castGenerationSnapshotSchema } from "../../packages/contracts/src/campaign-cast-context.js";
import { castDiscoveryFrozenIdentitySchema, castDiscoveryOutputSchemaFor, castFactPolicyOutputSchemaVersion } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { sha256Hex } from "../../packages/contracts/src/hash.js";
import { castDiscoveryTrustedPrompt } from "../../packages/contracts/src/prompt-library.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { validateCampaignArchiveCast } from "../../packages/contracts/src/archives.js";

const id = "11111111-1111-4111-8111-111111111111";
const evidence = { kind: "turn", turnId: id, turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "Mara arrived." };

describe("campaign cast contracts", () => {
  it("accepts sparse profiles and preserves explicit blank overrides", () => {
    expect(castProfileSchema.parse({ "appearance.description": "" })).toEqual({ "appearance.description": "" });
    expect(castProfileSchema.parse({})).toEqual({});
  });
  it("rejects unsupported profile fields, extra authority, and malformed scope", () => {
    expect(castProfileSchema.safeParse({ "stats.strength": "20" }).success).toBe(false);
    expect(castScopeSchema.safeParse({ ownerUserId: id, campaignId: "foreign" }).success).toBe(false);
    expect(castBoundarySchema.safeParse({ turnNumber: -1, timelineRevision: 0 }).success).toBe(false);
    expect(castEvidenceSchema.safeParse({ ...evidence, ownerUserId: id }).success).toBe(false);
    expect(castEvidenceSchema.safeParse({ ...evidence, sourceHash: "unverified" }).success).toBe(false);
  });
  it("bounds character fields and requires explicit protagonist linkage", () => {
    const character = { id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 0 };
    expect(castCharacterSchema.safeParse(character).success).toBe(true);
    expect(castCharacterSchema.safeParse({ ...character, name: "x".repeat(201) }).success).toBe(false);
    expect(castCharacterSchema.safeParse({ ...character, aliases: Array(21).fill("M") }).success).toBe(false);
    expect(castCharacterSchema.safeParse({ ...character, origin: { kind: "protagonist", selectedCharacterId: null } }).success).toBe(true);
    expect(castCharacterSchema.safeParse({ ...character, origin: { kind: "protagonist" } }).success).toBe(false);
    expect(castProfileSchema.safeParse({ "story.role": "x".repeat(2001) }).success).toBe(false);
    expect(castCharacterSchema.safeParse({ ...character, firstObservedTurn: 2, lastObservedTurn: 1 }).success).toBe(false);
  });
  it("requires claims to retain their mode and validates observation evidence", () => {
    const observation = { id, characterId: id, field: "story.role", value: "queen", mode: "claim", speakerCharacterId: null, evidence, supersedesObservationId: null };
    expect(castObservationSchema.parse(observation).mode).toBe("claim");
    expect(castObservationSchema.safeParse({ ...observation, mode: "inferred" }).success).toBe(false);
    expect(castObservationSchema.safeParse({ ...observation, evidence: { ...evidence, quote: "" } }).success).toBe(false);
  });
});


it("rejects v2 attachments that claim another character's observation", () => {
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
  const event = "33333333-3333-4333-8333-333333333333", obs = "44444444-4444-4444-8444-444444444444";
  const origin = { kind: "manual" };
  const payload = { formatVersion: 2, revision: 3, characters: [a, b].map((id) => ({ id, origin, firstObservedTurn: 0 })), events: [
    ...[a, b].map((characterId, i) => ({ id: i ? "66666666-6666-4666-8666-666666666666" : "55555555-5555-4555-8555-555555555555", effectiveTurnNumber: 0, revision: i + 1,
      commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin } }] })),
    { id: event, effectiveTurnNumber: 1, revision: 3, commands: [{ observationId: obs, command: { kind: "observe", characterId: b,
      field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } }],
      attachment: { eventId: event, characterId: a, basis: "unique_name", sourceRanges: [{ turnId: id, narrationRevision: 0,
        sourceHash: "a".repeat(64), paragraphId: "p1", start: 0, end: 4 }], observationIds: [obs] } }
  ] };
  expect(portableCampaignCastSchema.safeParse(payload).success).toBe(false);
});


it("keeps full detail and goal overrides separate from observation limits", () => {
  expect(castDetailProfileSchema.safeParse({ "story.background": "x".repeat(3000), "story.goals": "g".repeat(20000) }).success).toBe(true);
  expect(castDetailProfileSchema.safeParse({ "state.location": "x".repeat(2001) }).success).toBe(false);
  expect(castOverrideProfileSchema.safeParse({ "story.goals": "x".repeat(20000) }).success).toBe(true);
  expect(castOverrideProfileSchema.safeParse({ "story.role": "x".repeat(2001) }).success).toBe(false);
  expect(castCommandSchema.safeParse({ kind: "edit_authored_profile", characterId: id, seedEventId: id, set: { "identity.aliases": ["alias"] }, reset: [] }).success).toBe(false);
});

it("validates authored edits as one non-overlapping atomic request", async () => {
  const { editAuthoredCastProfileSchema } = await import("../../packages/contracts/src/campaign-cast-authored.js");
  const base = { expectedCastRevision: 1, expectedCharacterRevision: 1, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "edit" };
  expect(editAuthoredCastProfileSchema.safeParse({ ...base, set: { "story.background": "x".repeat(3000) }, setOverrides: { "story.goals": "y".repeat(20000) } }).success).toBe(true);
  expect(editAuthoredCastProfileSchema.safeParse({ ...base, set: { "story.role": "one" }, reset: ["story.role"] }).success).toBe(false);
  expect(editAuthoredCastProfileSchema.safeParse({ ...base, resetIdentity: true, name: "Mara" }).success).toBe(false);
  expect(editAuthoredCastProfileSchema.safeParse({ ...base }).success).toBe(false);
});

it("rejects a second active seed for the same character", () => {
  const seedId = "22222222-2222-4222-8222-222222222222", laterId = "33333333-3333-4333-8333-333333333333";
  const world = "44444444-4444-4444-8444-444444444444", origin = { kind: "manual" };
  const seed = { kind: "seed_profile", characterId: id, worldVersionId: world, entityId: "mara", rosterName: "Mara", rosterAliases: [],
    legacyCharacterText: "", profile: {}, evidence: { kind: "world", worldVersionId: world, sourcePath: "/playableCharacters/0" } };
  const payload = { formatVersion: 3, revision: 2, characters: [{ id, origin, firstObservedTurn: 0 }], events: [
    { id: seedId, effectiveTurnNumber: 0, revision: 1, commands: [{ characterId: id, command: { kind: "create", name: "Mara", aliases: [], origin } }, { command: seed }] },
    { id: laterId, effectiveTurnNumber: 0, revision: 2, commands: [{ command: seed }] }
  ] };
  expect(portableCampaignCastSchema.safeParse(payload).success).toBe(false);
});

it("rejects authored text that cannot be represented in stored JSON", () => {
  expect(castAuthoredValuesSchema.safeParse({ "story.role": "A\u0000B" }).success).toBe(false);
  expect(castAuthoredValuesSchema.safeParse({ "story.role": "\ud800" }).success).toBe(false);
  expect(castAuthoredValuesSchema.safeParse({ "story.role": "Keeper 🌙" }).success).toBe(true);
});

it("accepts ordered v4 lifecycle events and rejects earlier format or stale undo", () => {
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
  const ids = ["33333333-3333-4333-8333-333333333333", "44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666"];
  const origin = { kind: "manual" };
  const payload = { formatVersion: 4, revision: 4, characters: [a,b].map(id => ({ id, origin, firstObservedTurn: 0 })), events: [
    ...[a,b].map((characterId,i) => ({ id: ids[i], effectiveTurnNumber: 0, revision: i+1, commands: [{ characterId, command: { kind:"create", name: "Mara", aliases: [], origin } }] })),
    { id: ids[2], effectiveTurnNumber: 0, revision: 3, commands: [{ command: { kind: "merge", characterId:a, sourceCharacterId:b, reviewedAliases: [], choices: {}, aliasChanges: { priorTargetAliases: [], added: [], removed: [] } } }, { command: { kind: "identity", characterId: a, name: "Mara", aliases: [] } }] },
    { id: ids[3], effectiveTurnNumber: 0, revision: 4, commands: [{ command: { kind: "unmerge", characterId:a, mergeEventId:ids[2] } }] }
  ] };
  expect(portableCampaignCastSchema.safeParse(payload).success).toBe(true);
  expect(portableCampaignCastSchema.safeParse({ ...payload, formatVersion: 3 }).success).toBe(false);
  expect(portableCampaignCastSchema.safeParse({ ...payload, events: [...payload.events.slice(0,3), { ...payload.events[3], commands: [{ command: { kind: "unmerge", characterId:b, mergeEventId:ids[2] } }] }] }).success).toBe(false);
  expect(portableCampaignCastSchema.safeParse({ ...payload, events: [...payload.events.slice(0,3), { ...payload.events[3], commands: [{ command: { kind: "remove", characterId:b } }] }] }).success).toBe(false);
  const mixed = { ...payload.events[2], commands: [...payload.events[2]!.commands, { command: { kind: "identity", characterId: b, name: "Other", aliases: [] } }] };
  expect(portableCampaignCastSchema.safeParse({ ...payload, events: [...payload.events.slice(0,2), mixed, payload.events[3]] }).success).toBe(false);
  const identityId = "77777777-7777-4777-8777-777777777777";
  const edited = { ...payload, revision: 5, events: [...payload.events.slice(0,3),
    { id: identityId, effectiveTurnNumber: 0, revision: 4, commands: [{ command: { kind: "identity", characterId: a, name: "Mara", aliases: ["M"], aliasChanges: { added: ["M"], removed: [] } } }] },
    { ...payload.events[3], revision: 5 }] };
  expect(portableCampaignCastSchema.safeParse(edited).success).toBe(true);
  const tampered = { ...edited, events: [...edited.events.slice(0, 3), { ...edited.events[3]!, commands: [{ command: { kind: "identity", characterId: a, name: "Mara", aliases: ["M"], aliasChanges: { added: [], removed: [] } } }] }, edited.events[4]!] };
  expect(portableCampaignCastSchema.safeParse(tampered).success).toBe(false);
  const afterUndo = { ...edited, revision: 6, events: [...edited.events,
    { id: "88888888-8888-4888-8888-888888888888", effectiveTurnNumber: 0, revision: 6, commands: [
      { command: { kind: "merge", characterId: a, sourceCharacterId: b, reviewedAliases: ["M"], choices: {}, aliasChanges: { priorTargetAliases: ["M"], added: [], removed: [] } } },
      { command: { kind: "identity", characterId: a, name: "Mara", aliases: ["M"] } }
    ] }] };
  expect(portableCampaignCastSchema.safeParse(afterUndo).success).toBe(true);
  const invalidPrior = { ...afterUndo, events: [...afterUndo.events.slice(0, -1), {
    id: "88888888-8888-4888-8888-888888888888", effectiveTurnNumber: 0, revision: 6, commands: [
      { command: { kind: "merge", characterId: a, sourceCharacterId: b, reviewedAliases: ["M"], choices: {}, aliasChanges: { priorTargetAliases: [], added: [], removed: [] } } },
      { command: { kind: "identity", characterId: a, name: "Mara", aliases: ["M"] } }
    ] }] };
  expect(portableCampaignCastSchema.safeParse(invalidPrior).success).toBe(false);
});

it("allows undoing the latest merge while an earlier merge into the same target remains active", () => {
  const people = ["11111111-1111-4111-8111-111111111111", "22222222-2222-4222-8222-222222222222", "33333333-3333-4333-8333-333333333333"];
  const ids = ["44444444-4444-4444-8444-444444444444", "55555555-5555-4555-8555-555555555555", "66666666-6666-4666-8666-666666666666", "77777777-7777-4777-8777-777777777777", "88888888-8888-4888-8888-888888888888", "99999999-9999-4999-8999-999999999999"];
  const origin = { kind: "manual" };
  const merge = (sourceCharacterId: string) => ({ kind: "merge", characterId: people[0], sourceCharacterId, reviewedAliases: [], choices: {}, aliasChanges: { priorTargetAliases: [], added: [], removed: [] } });
  const events = people.map((characterId, i) => ({ id: ids[i], effectiveTurnNumber: 0, revision: i + 1, commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin } }] }));
  const payload = { formatVersion: 4, revision: 6, characters: people.map(id => ({ id, origin, firstObservedTurn: 0 })), events: [
    ...events,
    { id: ids[3], effectiveTurnNumber: 0, revision: 4, commands: [{ command: merge(people[1]!) }, { command: { kind: "identity", characterId: people[0], name: "Mara", aliases: [] } }] },
    { id: ids[4], effectiveTurnNumber: 0, revision: 5, commands: [{ command: merge(people[2]!) }, { command: { kind: "identity", characterId: people[0], name: "Mara", aliases: [] } }] },
    { id: ids[5], effectiveTurnNumber: 0, revision: 6, commands: [{ command: { kind: "unmerge", characterId: people[0], mergeEventId: ids[4] } }] }
  ] };
  expect(portableCampaignCastSchema.safeParse(payload).success).toBe(true);
});

it("validates v5 correction provenance through merge and unmerge", () => {
  const a = "11111111-1111-4111-8111-111111111111", b = "22222222-2222-4222-8222-222222222222";
  const ids = Array.from({ length: 8 }, (_, n) => `${(n + 3).toString(16).repeat(8)}-${(n + 3).toString(16).repeat(4)}-4${(n + 3).toString(16).repeat(3)}-8${(n + 3).toString(16).repeat(3)}-${(n + 3).toString(16).repeat(12)}`);
  const origin = { kind: "manual" };
  const make = (index: number, command: object, extra: object = {}) => ({ id: ids[index], effectiveTurnNumber: 1, revision: index + 1, commands: [{ command, ...extra }] });
  const payload = { formatVersion: 5, revision: 7, characters: [a,b].map(id => ({ id, origin, firstObservedTurn: 0 })), events: [
    ...[a,b].map((characterId, i) => ({ id: ids[i], effectiveTurnNumber: 0, revision: i + 1, commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin } }] })),
    make(2, { kind: "observe", characterId: b, field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null }, { observationId: ids[7] }),
    { ...make(3, { kind: "merge", characterId: a, sourceCharacterId: b, reviewedAliases: [], choices: {}, aliasChanges: { priorTargetAliases: [], added: [], removed: [] } }), commands: [
      { command: { kind: "merge", characterId: a, sourceCharacterId: b, reviewedAliases: [], choices: {}, aliasChanges: { priorTargetAliases: [], added: [], removed: [] } } },
      { command: { kind: "identity", characterId: a, name: "Mara", aliases: [] } }] },
    make(4, { kind: "retract_observation", characterId: a, observationId: ids[7] }),
    make(5, { kind: "unmerge", characterId: a, mergeEventId: ids[3] }),
    make(6, { kind: "restore_observation", characterId: b, observationId: ids[7], retractionEventId: ids[4] })
  ] };
  expect(portableCampaignCastSchema.safeParse(payload).success).toBe(true);
  expect(portableCampaignCastSchema.safeParse({ ...payload, formatVersion: 4 }).success).toBe(false);
  expect(portableCampaignCastSchema.safeParse({ ...payload, formatVersion: 8 }).success).toBe(false);
  const bad =structuredClone(payload);
  (bad.events[4]!.commands[0]!.command as any).observationId = ids[0];
  expect(portableCampaignCastSchema.safeParse(bad).success).toBe(false);
  const wrong = structuredClone(payload);
  (wrong.events[6]!.commands[0]!.command as any).retractionEventId = ids[3];
  expect(portableCampaignCastSchema.safeParse(wrong).success).toBe(false);
  const foreign = structuredClone(payload);
  (foreign.events[6]!.commands[0]!.command as any).characterId = a;
  expect(portableCampaignCastSchema.safeParse(foreign).success).toBe(false);
  const fromFuture = structuredClone(payload);
  fromFuture.events[2]!.effectiveTurnNumber = 2;
  expect(portableCampaignCastSchema.safeParse(fromFuture).success).toBe(false);
  const mixed = structuredClone(payload);
  mixed.events[4]!.commands.push({ command: { kind: "pin", characterId: a, value: true } });
  expect(portableCampaignCastSchema.safeParse(mixed).success).toBe(false);
});

describe("cast archive format v6", () => {
  const manual = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", pov = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const createEvent = "cccccccc-cccc-4ccc-8ccc-cccccccccccc", second = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const observation = (characterId: string, field: string, value: string) => ({ observationId: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
    command: { kind: "observe", characterId, field, value, mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } });
  const archive = (formatVersion: number, ...commands: unknown[]) => ({ formatVersion, revision: 2,
    characters: [{ id: manual, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: pov, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 }],
    events: [{ id: createEvent, effectiveTurnNumber: 0, revision: 1, commands: [{ characterId: manual, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }] },
      { id: second, effectiveTurnNumber: 1, revision: 2, commands }] });
  it("v6 accepts a state.status fact with value dead and rejects an unknown status", () => {
    expect(portableCampaignCastSchema.safeParse(archive(6, observation(manual, "state.status", "dead"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(6, observation(manual, "state.status", "asleep"))).success).toBe(false);
    expect(portableCampaignCastSchema.safeParse(archive(5, observation(manual, "state.status", "dead"))).success).toBe(false);
  });
  it("v6 accepts an appearance.hair observation and v5 rejects it", () => {
    expect(portableCampaignCastSchema.safeParse(archive(6, observation(manual, "appearance.hair", "red"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(5, observation(manual, "appearance.hair", "red"))).success).toBe(false);
  });
  it("accepts protagonist observe on any legacy field at v5 and v6 (the situation-field limit is a writer rule)", () => {
    expect(portableCampaignCastSchema.safeParse(archive(5, observation(pov, "state.location", "harbor"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(6, observation(pov, "state.status", "alive"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(5, observation(pov, "story.background", "orphan"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(6, observation(pov, "story.background", "orphan"))).success).toBe(true);
  });
  it("v6 accepts set_automation, v5 rejects it, and it needs at least one flag", () => {
    const set = { command: { kind: "set_automation", characterId: manual, autoFleshOut: true } };
    expect(portableCampaignCastSchema.safeParse(archive(6, set)).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(5, set)).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "set_automation", characterId: manual }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "set_automation", characterId: manual, autoPhoto: false }).success).toBe(true);
  });
  it("accepts tracked fields in State Edits, validates status values, and reads automation when present", () => {
    const base = { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, idempotencyKey: "k", expectedCharacterRevision: 0 };
    expect(castOverrideProfileSchema.safeParse({ "appearance.hair": "red" }).success).toBe(true);
    expect(editCastCharacterSchema.safeParse({ ...base, setOverrides: { "state.status": "dead" } }).success).toBe(true);
    expect(editCastCharacterSchema.safeParse({ ...base, setOverrides: { "appearance.hair": "red", "appearance.eyes": "grey" } }).success).toBe(true);
    expect(editCastCharacterSchema.safeParse({ ...base, clearOverrides: ["appearance.hair"] }).success).toBe(true);
    expect(editCastCharacterSchema.safeParse({ ...base, clearOverrides: [...castTrackedFieldSchema.options] }).success).toBe(true);
    expect(editCastCharacterSchema.safeParse({ ...base, clearOverrides: [...castTrackedFieldSchema.options, "state.location"] }).success).toBe(false);
    expect(editCastCharacterSchema.safeParse({ ...base, clearOverrides: ["story.nonsense"] }).success).toBe(false);
    for (const status of CAST_STATUS_VALUES) expect(editCastCharacterSchema.safeParse({ ...base, setOverrides: { "state.status": status } }).success).toBe(true);
    // An invalid status value is a 400 at the HTTP boundary because the request schema rejects it.
    expect(editCastCharacterSchema.safeParse({ ...base, setOverrides: { "state.status": "asleep" } }).success).toBe(false);
    expect(editCastCharacterSchema.safeParse({ ...base, setOverrides: { "state.status": "" } }).success).toBe(false);
    expect(castOverrideProfileSchema.safeParse({ "state.status": "Dead" }).success).toBe(false);
    expect(castDetailProfileSchema.safeParse({ "state.status": "dead" }).success).toBe(true);
    const character = { id: manual, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 0, firstObservedTurn: 0, lastObservedTurn: 0 };
    expect(castCharacterSchema.parse(character).automation).toBeUndefined();
    expect(castCharacterSchema.parse({ ...character, automation: { autoFleshOut: true, autoPhoto: false } }).automation).toEqual({ autoFleshOut: true, autoPhoto: false });
  });
  it("reads stored override and clear_override commands on tracked fields, checking status values", () => {
    expect(castCommandSchema.safeParse({ kind: "override", characterId: manual, field: "state.status", value: "dead" }).success).toBe(true);
    expect(castCommandSchema.safeParse({ kind: "override", characterId: manual, field: "state.status", value: "asleep" }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "override", characterId: manual, field: "appearance.hair", value: "x".repeat(2001) }).success).toBe(false);
    expect(castCommandSchema.safeParse({ kind: "clear_override", characterId: manual, field: "appearance.hair" }).success).toBe(true);
    const evidence = { kind: "user", editId: manual, effectiveTurnNumber: 1 };
    expect(castOverrideSchema.safeParse({ field: "appearance.eyes", value: "grey", evidence }).success).toBe(true);
    expect(castOverrideSchema.safeParse({ field: "state.status", value: "asleep", evidence }).success).toBe(false);
  });
  it("accepts tracked-field overrides only at format v6", () => {
    const override = { command: { kind: "override", characterId: manual, field: "state.status", value: "missing" } };
    const clear = { command: { kind: "clear_override", characterId: manual, field: "appearance.hair" } };
    expect(portableCampaignCastSchema.safeParse(archive(6, override, clear)).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(5, override)).success).toBe(false);
    expect(portableCampaignCastSchema.safeParse(archive(5, clear)).success).toBe(false);
    expect(portableCampaignCastSchema.safeParse(archive(5, { command: { kind: "override", characterId: manual, field: "state.location", value: "dock" } })).success).toBe(true);
  });
  it("permits Starting Character situation edits but retains identity restrictions", () => {
    const edit = (field: string, kind = "override") => ({ command: { kind, characterId: pov, field, ...(kind === "override" ? { value: "harbor" } : {}) } });
    expect(portableCampaignCastSchema.safeParse(archive(6, edit("state.location"), edit("state.location"), edit("state.location", "clear_override"))).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse(archive(5, edit("state.location"))).success).toBe(false);
    expect(portableCampaignCastSchema.safeParse(archive(6, edit("story.background"))).success).toBe(false);
    expect(portableCampaignCastSchema.safeParse(archive(6, { command: { kind: "identity", characterId: pov, name: "Changed", aliases: [] } })).success).toBe(false);
  });
  it("requires v6 for receipt-only photo and status source data", () => {
    const value = archive(6, { command: { kind: "pin", characterId: manual, value: true } });
    const character = { id: manual, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 2, firstObservedTurn: 0, lastObservedTurn: 0 };
    for (const extension of [{ photo: { assetId: pov, source: "uploaded" } }, { fieldSources: { "state.status": "observation" } }]) {
      const receipt = { eventId: second, revision: 2, characterIds: [manual], observationIds: [], result: { revision: 2, boundary: { turnNumber: 1, timelineRevision: 0 }, character: { ...character, ...extension } } };
      const payload = { ...value, events: [value.events[0], { ...value.events[1], receipt }] };
      expect(portableCampaignCastSchema.safeParse(payload).success).toBe(true);
      expect(portableCampaignCastSchema.safeParse({ ...payload, formatVersion: 5 }).success).toBe(false);
      if ("photo" in extension) {
        expect(() => validateCampaignArchiveCast(payload, new Set(), new Set())).toThrow("cast_archive_reference_invalid");
        expect(() => validateCampaignArchiveCast(payload, new Set(), new Set([pov]))).not.toThrow();
      }
    }
  });
  it("parses every supported cast archive version and no other", () => {
    for (const formatVersion of SUPPORTED_CAST_ARCHIVE_VERSIONS) {
      expect(portableCampaignCastSchema.safeParse({ formatVersion, revision: 0, characters: [], events: [] }).success).toBe(true);
    }
    expect(portableCampaignCastSchema.safeParse({ formatVersion: 8, revision: 0, characters: [], events: [] }).success).toBe(false);
  });
  it("reports formatVersion 8 as cast_archive_version_unsupported", () => {
    expect(() => validateCampaignArchiveCast({ formatVersion: 8, revision: 0, characters: [], events: [] }, new Set())).toThrow("cast_archive_version_unsupported");
  });
  it("requires formatVersion 7 for the new commands", () => {
    const commands = [
      { command: { kind: "set_point_of_view_eligible", characterId: manual, value: true } },
      { command: { kind: "learn_alias", characterId: manual, alias: "the Ferrywoman", turnNumber: 1 } },
      { command: { kind: "forget_alias", characterId: manual, alias: "the Ferrywoman" } }
    ];
    expect(portableCampaignCastSchema.safeParse(archive(7, ...commands)).success).toBe(true);
    expect(() => validateCampaignArchiveCast(archive(7, ...commands), new Set())).not.toThrow();
    for (const command of commands) {
      expect(portableCampaignCastSchema.safeParse(archive(7, command)).success).toBe(true);
      expect(portableCampaignCastSchema.safeParse(archive(6, command)).success).toBe(false);
    }
    expect(castArchiveNeedsV7(portableCampaignCastSchema.parse(archive(7, ...commands)).events, [])).toBe(true);
    expect(castArchiveNeedsV7(portableCampaignCastSchema.parse(archive(6, { command: { kind: "pin", characterId: manual, value: true } })).events, [])).toBe(false);
  });
  it("reads the Starting Character's Learned alias commands at v7 only", () => {
    for (const command of [{ command: { kind: "learn_alias", characterId: pov, alias: "the Courier", turnNumber: 1 } }, { command: { kind: "forget_alias", characterId: pov, alias: "the Courier" } }]) {
      expect(portableCampaignCastSchema.safeParse(archive(7, command)).success).toBe(true);
      expect(portableCampaignCastSchema.safeParse(archive(6, command)).success).toBe(false);
    }
  });
  it("refuses a stored eligibility value for the Starting Character at every version", () => {
    for (const formatVersion of SUPPORTED_CAST_ARCHIVE_VERSIONS) {
      for (const value of [true, false]) {
        const cast = archive(formatVersion, { command: { kind: "set_point_of_view_eligible", characterId: pov, value } });
        expect(portableCampaignCastSchema.safeParse(cast).success).toBe(false);
        expect(() => validateCampaignArchiveCast(cast, new Set())).toThrow("cast_archive_reference_invalid");
      }
    }
  });
});

describe("set_starting_profile", () => {
  const startingId = "00000000-0000-4000-8000-0000000000a1", otherId = "00000000-0000-4000-8000-0000000000a2";
  const command = (characterId: string) => ({ kind: "set_starting_profile", characterId, profileRevision: 2,
    campaignProfile: { name: "Mara", profile: { story: { role: "courier" } } }, editSource: "manual" });
  it("parses the whole profile with every edit source the database allows", () => {
    for (const editSource of ["world_version_seed", "manual", "ai_organized", "imported", "branch", "transfer"]) {
      expect(castCommandSchema.parse({ ...command(startingId), editSource })).toMatchObject({ profileRevision: 2, campaignProfile: { name: "Mara", profile: { story: { role: "courier" } } }, editSource });
    }
    expect(castCommandSchema.safeParse({ ...command(startingId), editSource: "other" }).success).toBe(false);
    expect(castCommandSchema.safeParse({ ...command(startingId), profileRevision: 0 }).success).toBe(false);
    expect(castCommandSchema.safeParse({ ...command(startingId), campaignProfile: null }).success).toBe(false);
  });
  it.each(SUPPORTED_CAST_ARCHIVE_VERSIONS.flatMap(version => [[version, startingId], [version, otherId]] as const))("an archive of format %i with the command for %s is refused", (formatVersion, characterId) => {
    const event = (index: number, commands: object[]) => ({ id: `00000000-0000-4000-8000-00000000000${index}`, effectiveTurnNumber: 0, revision: index, commands });
    const archive = { formatVersion, revision: 2, characters: [
      { id: startingId, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 },
      { id: otherId, origin: { kind: "manual" }, firstObservedTurn: 0 }],
      events: [event(1, [{ characterId: otherId, command: { kind: "create", name: "Iven", aliases: [], origin: { kind: "manual" } } }])] };
    expect(portableCampaignCastSchema.safeParse(archive).success).toBe(true);
    expect(portableCampaignCastSchema.safeParse({ ...archive, events: [...archive.events, event(2, [{ command: command(characterId) }])] }).success).toBe(false);
  });
});

it("cast-context-v2 fiction fields still refuse status", () => {
  expect(castContextFictionFieldSchema.safeParse("state.status").success).toBe(false);
  const snapshot = (version: string) => ({ version, scope: { ownerUserId: id, campaignId: id }, worldVersionId: id, revision: 1, boundary: { turnNumber: 1, timelineRevision: 0 },
    coverageStartTurn: 1, trackedThroughTurn: 1, discoveryStatus: "current", details: [{ characterId: id, observations: [], overrides: [] }],
    characters: [{ id, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 1, lastObservedTurn: 1 }],
    fiction: [{ characterId: id, fields: [{ field: "state.status", value: "dead", source: "observation", evidenceKind: "turn", evidenceId: "e1", effectiveTurn: 1 }] }] });
  expect(castGenerationSnapshotSchema.safeParse(snapshot("cast-context-v3")).success).toBe(true);
  expect(castGenerationSnapshotSchema.safeParse(snapshot("cast-context-v2")).success).toBe(false);
  expect(castGenerationSnapshotSchema.safeParse(snapshot("cast-context-v1")).success).toBe(false);
  const { fiction: _fiction, ...without } = snapshot("cast-context-v3");
  expect(castGenerationSnapshotSchema.safeParse(without).success).toBe(false);
});

it("the three identity prompts are byte-identical to the recorded text", () => {
  // Recorded on the release before fact policies. A frozen job binds its plan hash to these bytes.
  expect((["cast-discovery-prompt-v1", "cast-discovery-prompt-v2", "cast-discovery-prompt-v3"] as const).map(name => sha256Hex(castDiscoveryTrustedPrompt(name)))).toEqual([
    "4ed8cdd9301f58675fc626d315571b1a97e77e8550735ea1bbf6b0db40222b68",
    "dae6f6fd0fa232dc9bb51751aeff8104b12968e1cc5872f4e37958bd473450ec",
    "fd168e4f01cadc6e91db4df651b684a9548dab02c68d6e4419b74627455bbbb6"
  ]);
});

it("chooses the discovery output by fact policy and never adds the policy to a strict admission", () => {
  const strict = castDiscoveryFrozenIdentitySchema.parse({ identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v3" });
  // A build from before fact policies refuses an admission with the extra key.
  expect(Object.keys(strict)).not.toContain("factPolicy");
  expect(castDiscoveryFrozenIdentitySchema.safeParse({ ...strict, factPolicy: "sentence_v3" }).success).toBe(false);
  const output = (version: number, field: string) => ({ version, characters: [{ localKey: "a", name: "Mara", aliases: [], existingCharacterId: null,
    identityEvidence: [{ paragraphId: "p1", quote: "Mara" }], observations: [{ paragraphId: "p1", quote: "Mara is dead", field, value: "dead", mode: "fact", speakerCharacterId: null }] }] });
  for (const policy of ["strict", "sentence_v2"] as const) {
    const schema = castDiscoveryOutputSchemaFor(policy), version = policy === "strict" ? 1 : 2;
    const wire = new Ajv({ strict: false, formats: { uuid: true } }).compile(getProviderOutputSchemaV2("cast_discovery", castFactPolicyOutputSchemaVersion[policy]).schema);
    for (const [value, accepted] of [[output(version, "state.location"), true], [output(version, "state.status"), policy === "sentence_v2"], [output(3 - version, "state.location"), false]] as const) {
      expect(schema.safeParse(value).success).toBe(accepted);
      expect(wire(value)).toBe(accepted);
    }
  }
  // Presets and probes take the first version, so it stays v1.
  expect(getProviderOutputSchemaV2("cast_discovery").version).toBe("cast-discovery-v1");
});
it("allows fewer facts for one person in an outfit answer, and keeps the limit of the older formats", () => {
  const output = (version: number, facts: number) => ({ version, characters: [{ localKey: "a", name: "Mara", aliases: [], existingCharacterId: null,
    identityEvidence: [{ paragraphId: "p1", quote: "Mara" }], ...(version === 3 ? { clothing: null } : {}),
    observations: Array.from({ length: facts }, () => ({ paragraphId: "p1", quote: "Mara limps", field: "state.condition", value: "limps", mode: "fact", speakerCharacterId: null })) }] });
  for (const [policy, version, most] of [["strict", 1, 20], ["sentence_v2", 2, 20], ["outfit_v3", 3, 12]] as const) {
    const wire = new Ajv({ strict: false, formats: { uuid: true } }).compile(getProviderOutputSchemaV2("cast_discovery", castFactPolicyOutputSchemaVersion[policy]).schema);
    for (const [facts, accepted] of [[most, true], [most + 1, false]] as const) {
      expect(castDiscoveryOutputSchemaFor(policy).safeParse(output(version, facts)).success, `${policy} ${facts}`).toBe(accepted);
      expect(wire(output(version, facts)), `${policy} ${facts}`).toBe(accepted);
    }
  }
});
