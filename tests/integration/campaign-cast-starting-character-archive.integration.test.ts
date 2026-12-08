import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyValidatedCastDiscovery } from "../../packages/database/src/campaign-cast-discovery-publication.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT } from "../../packages/contracts/src/prompt-library.js";
import { castArchiveNeedsV7, type CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { castDiscoveryOutputSchema } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { captureCastDiscoveryIdentities } from "../../packages/database/src/campaign-cast-discovery-publication.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { removeCast, storeStartingProfile, storedStartingProfile } from "../helpers/starting-profile.js";

// "Starting Character" is the protagonist-origin cast character.
describe("Starting Character cast archive readers", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  afterEach(async () => { await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]); });

  const narrations = ["Mara wears a red coat.", "Mara waits at the harbor.", "Mara walks to the market."];
  async function fixture(initialize = true, texts = narrations) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), providerProfileId = randomUUID();
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Starting Character fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Starting Character fixture',$4)",
      [campaignId, ownerUserId, versionId, texts.length]);
    await storeStartingProfile(pool, campaignId, { name: "Mara", profile: { story: { role: "courier" } } });
    const turnIds: string[] = [];
    for (const [index, narration] of texts.entries()) {
      const id = randomUUID(); turnIds.push(id);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [id, ownerUserId, campaignId, index + 1, narration]);
    }
    const scope = { ownerUserId, campaignId };
    const repo = createPostgresCampaignCastRepository(pool);
    const protagonistId = initialize ? (await repo.initialize(scope)).characters.find(person => person.origin.kind === "protagonist")!.id : "";
    const evidence = (index: number) => ({ kind: "turn" as const, turnId: turnIds[index]!, turnNumber: index + 1, narrationRevision: 0,
      sourceHash: sha256(texts[index]!), paragraphId: "p1", quote: texts[index]! });
    const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "fixture" }, preset: null,
      candidates: [{ modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
      presetSystemPrompt: "", parameters: {}, endpointReference: "fixture-endpoint", credentialReference: providerProfileId,
      profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
    const execution = { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) };
    return { texts, scope, repo, protagonistId, turnIds, evidence, execution, boundary: { turnNumber: texts.length, timelineRevision: 0 } };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;

  /** Publishes an Automatic (`unique_name`) match of turn 1 to the Starting Character through the discovery publication path. */
  async function publishAutomaticMatch(f: Fixture) {
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim(`starting-character-${randomUUID()}`))!;
    job.output = { version: 1, characters: [{ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: f.protagonistId,
      identityEvidence: [{ paragraphId: "p1", quote: narrations[0]! }],
      observations: [{ field: "state.clothing", value: "a red coat", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: narrations[0]! }] }] };
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    const publication = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect(publication.validationSummary.accepted).toBe(1);
    const attachment = (await pool.query("SELECT id,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND attachment IS NOT NULL", [f.scope.campaignId])).rows;
    expect(attachment).toHaveLength(1);
    expect(attachment[0].attachment).toMatchObject({ characterId: f.protagonistId, basis: "unique_name" });
    return { attachmentEventId: attachment[0].id as string, observationIds: publication.observationIds };
  }

  /** Journal fixture data: no repository writer emits these Starting Character commands in Part 3a. */
  async function insertEvent(f: Fixture, effectiveTurnNumber: number, commands: CastCommand[]) {
    const eventId = randomUUID();
    const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [f.scope.campaignId])).rows[0]!.revision);
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      VALUES($1,$2,$3,$4,0,$5,$6,$7,$8)`, [eventId, ownerUserId, f.scope.campaignId, effectiveTurnNumber, `fixture:${eventId}`, "c".repeat(64),
      JSON.stringify(commands.map(command => ({ command }))), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
    await f.repo.rebuild(f.scope);
    return eventId;
  }

  async function roundTrip(source: Fixture) {
    const destination = await fixture(false, source.texts);
    await removeCast(pool, destination.scope.campaignId);
    const payload = await withTransaction(pool, client => exportCampaignCast(client, source.scope));
    await withTransaction(pool, client => importCampaignCast(client, destination.scope, payload,
      { turns: new Map(source.turnIds.map((id, index) => [id, destination.turnIds[index]!])), worlds: new Map() }));
    // The profile is not part of the cast payload; an import stores it after the cast.
    await storeStartingProfile(pool, destination.scope.campaignId, { name: "Mara", profile: { story: { role: "courier" } } });
    // The importer initializes the destination cast; read its Starting Character afterwards.
    destination.protagonistId = (await destination.repo.current(destination.scope)).characters.find(person => person.origin.kind === "protagonist")!.id;
    return { payload: payload!, destination };
  }

  it("exports and re-imports a campaign whose Starting Character holds an Automatic match", async () => {
    const f = await fixture();
    await publishAutomaticMatch(f);
    const before = await f.repo.detail(f.scope, f.protagonistId);
    expect(before.observations.map(item => item.value)).toEqual(["a red coat"]);
    const { payload, destination } = await roundTrip(f);
    expect(payload.formatVersion).toBe(7);
    const characters = (await f.repo.current(f.scope)).characters, restoredCharacters = (await destination.repo.current(destination.scope)).characters;
    expect(restoredCharacters.map(person => [person.name, person.origin.kind])).toEqual(characters.map(person => [person.name, person.origin.kind]));
    const after = await destination.repo.detail(destination.scope, destination.protagonistId);
    const comparable = (items: typeof before.observations) => items.map(({ id: _id, characterId: _characterId, evidence, ...rest }) => ({ ...rest, quote: evidence.kind === "turn" ? evidence.quote : null }));
    expect(comparable(after.observations)).toEqual(comparable(before.observations));
    expect(after.character.profile).toEqual(before.character.profile);
    expect(after.autoMatches).toHaveLength(1);
  });

  it("projects a retracted Starting Character situation fact as the earlier fact, and restores it", async () => {
    const f = await fixture();
    const observe = (index: number, value: string): CastCommand => ({ kind: "observe", characterId: f.protagonistId, field: "state.location", value,
      mode: "fact", speakerCharacterId: null, evidence: f.evidence(index), supersedesObservationId: null });
    await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "harbor", commands: [observe(1, "harbor")] });
    const market = await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "market", commands: [observe(2, "market")] });
    const profile = async () => (await f.repo.detail(f.scope, f.protagonistId)).character.profile["state.location"];
    expect(await profile()).toBe("market");
    const observationId = market.observationIds[0]!;
    const retraction = await insertEvent(f, 3, [{ kind: "retract_observation", characterId: f.protagonistId, observationId }]);
    expect(await profile()).toBe("harbor");
    expect((await f.repo.detail(f.scope, f.protagonistId)).character.profile["story.role"]).toBe("courier");
    const retracted = await roundTrip(f);
    expect(retracted.payload.formatVersion).toBe(7);
    expect((await retracted.destination.repo.detail(retracted.destination.scope, retracted.destination.protagonistId)).character.profile["state.location"]).toBe("harbor");
    await insertEvent(f, 3, [{ kind: "restore_observation", characterId: f.protagonistId, observationId, retractionEventId: retraction }]);
    expect(await profile()).toBe("market");
  });

  it("exports and re-imports a live Starting Character retraction and its restore", async () => {
    const f = await fixture(), editing = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const observe = (index: number, value: string): CastCommand => ({ kind: "observe", characterId: f.protagonistId, field: "state.location", value,
      mode: "fact", speakerCharacterId: null, evidence: f.evidence(index), supersedesObservationId: null });
    await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "harbor", commands: [observe(1, "harbor")] });
    const observationId = (await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "market", commands: [observe(2, "market")] })).observationIds[0]!;
    const location = async (target: Fixture) => (await target.repo.detail(target.scope, target.protagonistId)).character.profile["state.location"];
    const detail = await editing.detail(f.scope, f.protagonistId);
    const retraction = await editing.applyObservationDecision(f.scope, f.protagonistId, observationId, { action: "retract", expectedCastRevision: detail.revision,
      expectedCharacterRevision: detail.character.revision, expectedBoundary: f.boundary, idempotencyKey: randomUUID() });
    expect(await location(f)).toBe("harbor");
    const retracted = await roundTrip(f);
    expect(retracted.payload.formatVersion).toBe(7);
    expect(retracted.payload.events.flatMap(event => event.commands).some(item => item.command.kind === "retract_observation")).toBe(true);
    expect(await location(retracted.destination)).toBe("harbor");
    await editing.applyObservationDecision(f.scope, f.protagonistId, observationId, { action: "restore", retractionEventId: retraction.decisionEventId,
      expectedCastRevision: retraction.revision, expectedCharacterRevision: retraction.character.revision, expectedBoundary: f.boundary, idempotencyKey: randomUUID() });
    expect(await location(f)).toBe("market");
    const restored = await roundTrip(f);
    expect(restored.payload.formatVersion).toBe(7);
    expect(restored.payload.events.flatMap(event => event.commands).some(item => item.command.kind === "restore_observation")).toBe(true);
    expect(await location(restored.destination)).toBe("market");
    expect((await restored.destination.repo.detail(restored.destination.scope, restored.destination.protagonistId)).character.profile["story.role"]).toBe("courier");
  });

  it("projects a detached Automatic match without its observations", async () => {
    const f = await fixture();
    const { attachmentEventId, observationIds } = await publishAutomaticMatch(f);
    expect(observationIds).toHaveLength(1);
    await insertEvent(f, 1, [{ kind: "detach", characterId: f.protagonistId, eventId: attachmentEventId }]);
    const detail = await f.repo.detail(f.scope, f.protagonistId);
    expect(detail.observations).toEqual([]);
    expect(detail.autoMatches).toEqual([]);
    expect(detail.character.profile["state.clothing"]).toBeUndefined();
    expect(detail.character.profile["story.role"]).toBe("courier");
    const { payload, destination } = await roundTrip(f);
    expect(payload.formatVersion).toBe(7);
    expect((await destination.repo.detail(destination.scope, destination.protagonistId)).observations).toEqual([]);
  });

  it("detaches an Automatic match from the Starting Character", async () => {
    const f = await fixture();
    const { attachmentEventId } = await publishAutomaticMatch(f);
    const campaignProfile = async () => (await storedStartingProfile(pool, f.scope.campaignId));
    const profileBefore = await campaignProfile();
    const before = await f.repo.detail(f.scope, f.protagonistId);
    expect(before.observations.map(item => item.value)).toEqual(["a red coat"]);
    const editing = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    // detachAttachment is the only admission for a detach: the generic batch port refuses it.
    await expect(editing.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: `generic-detach-${randomUUID()}`,
      commands: [{ kind: "detach", characterId: f.protagonistId, eventId: attachmentEventId }] })).rejects.toThrow(/dedicated workflow/);
    expect((await f.repo.detail(f.scope, f.protagonistId)).observations.map(item => item.value)).toEqual(["a red coat"]);
    const state = await f.repo.current(f.scope);
    const result = await editing.detachAttachment(f.scope, f.protagonistId, attachmentEventId, { idempotencyKey: `detach-${randomUUID()}`,
      expectedCastRevision: state.revision, expectedBoundary: f.boundary, expectedCharacterRevision: before.character.revision });
    expect(result.detachedEventId).toBe(attachmentEventId);
    const detail = await f.repo.detail(f.scope, f.protagonistId);
    expect(detail.observations).toEqual([]);
    expect(detail.autoMatches).toEqual([]);
    expect(detail.character.profile["state.clothing"]).toBeUndefined();
    // The identity returns to review as an identity-only candidate, as for other characters.
    const candidates = (await pool.query("SELECT proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND reason='detached_attachment'", [f.scope.campaignId])).rows;
    expect(candidates).toHaveLength(1);
    expect(candidates[0].proposal).toMatchObject({ name: "Mara", existingCharacterId: null, observations: [] });
    // The Starting Character's campaign profile and its revision are untouched.
    expect(await campaignProfile()).toEqual(profileBefore);
    const { payload } = await roundTrip(f);
    expect(payload.formatVersion).toBe(7);
  });

  /** A lasting story change for the Starting Character, published through discovery, is held as a Profile Edit Proposal. */
  async function publishProposal(f: Fixture, turnIndex: number, field: string, value: string) {
    const quote = f.texts[turnIndex]!;
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[turnIndex]!, execution: f.execution, enabled: true }));
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim(`proposal-${randomUUID()}`))!;
    job.output = castDiscoveryOutputSchema.parse({ version: 1, characters: [{ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: f.protagonistId,
      identityEvidence: [{ paragraphId: "p1", quote }], observations: [{ field, value, mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote }] }] });
    job.execution.admission = { castPresetsEnabled: true, identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, true));
  }

  it("a pending profile_edit_proposal is not carried by export and import, and the source keeps it", async () => {
    const f = await fixture(true, ["Mara was born a noble.", ...narrations.slice(1)]), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await publishProposal(f, 0, "story.background", "born a noble");
    const before = await editor.candidates(f.scope, { view: "review" });
    expect(before.candidates).toHaveLength(1);
    expect(before.candidates[0]!.details).toMatchObject([{ field: "story.background", value: "born a noble", reason: "profile_edit_proposal" }]);
    const { destination } = await roundTrip(f);
    // A pending proposal is operational review state, like jobs and leases: archives omit it and import creates none.
    const restored = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    expect((await restored.candidates(destination.scope, { view: "review" })).candidates).toEqual([]);
    expect((await restored.detail(destination.scope, destination.protagonistId)).character.profile["story.background"]).toBeUndefined();
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toHaveLength(1);
  });

  it("exports a campaign without the new shapes byte-identically, with the same version as before", async () => {
    const f = await fixture();
    const created = await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "manual", commands: [{ kind: "create", name: "Tomas", aliases: [], origin: { kind: "manual" } }] });
    await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "evidence", commands: [
      { kind: "observe", characterId: f.protagonistId, field: "state.location", value: "harbor", mode: "fact", speakerCharacterId: null, evidence: f.evidence(1), supersedesObservationId: null },
      { kind: "mention", characterId: f.protagonistId, evidence: f.evidence(2) }
    ] });
    await f.repo.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: "pin", commands: [{ kind: "pin", characterId: created.characterIds[0]!, value: true }] });
    await insertEvent(f, 3, [{ kind: "override", characterId: f.protagonistId, field: "state.location", value: "dock" }]);
    // The Starting Character's profile is exported with the campaign, not with the cast.
    const stored = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [f.scope.campaignId])).rows.map(row => row.payload)
      .filter(commands => commands[0].command.kind !== "set_starting_profile");
    const first = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
    const second = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
    // A Starting Character situation override already required v6 before these readers; nothing here needs v7.
    expect(first!.formatVersion).toBe(6);
    expect(castArchiveNeedsV7(first!.events, first!.characters)).toBe(false);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    expect(first!.events.map(event => event.commands)).toEqual(stored);
  });
});
