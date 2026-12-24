import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { castArchiveLifecycle, invalidCastArchiveSequences } from "../fixtures/cast-archive-lifecycle.js";
import { createDatabasePool, initialOwnerId, type DatabasePool, withTransaction } from "../../packages/database/src/pool.js";
import { readTurnPage } from "../../packages/database/src/play-loop-read-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { applyCastBatchWithClient, createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { branchCampaign, importLegacyStory } from "../helpers/memory-aware-services.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { SYSTEM_ARCHIVE_DOMAINS, type SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { sha256 } from "../../packages/domain/src/text.js";
import type { CastCommand, PortableCampaignCast } from "../../packages/contracts/src/campaign-cast.js";
import { applyCastBoundaryChange, copyCampaignCast } from "../../packages/database/src/campaign-cast-lifecycle.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign cast portable authority", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  async function fixture() {
    const world = randomUUID(), version = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Cast portable')", [world, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, ownerUserId, { world: { title: "Cast portable" } }]);
    // Without automatic portraits, whose switch needs the newest format. The formats below are chosen by what each test does.
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,auto_photo_new_characters) VALUES($1,$2,$3,'Cast portable',false)", [campaignId, ownerUserId, version]);
    return { ownerUserId, campaignId };
  }
  it("retains and remaps a receipt-only photo through cast export and import", async () => {
    const source = await fixture(), destination = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(source);
    const created = await repo.create(source, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: randomUUID(), name: "Receipt photo", aliases: [], profile: {} });
    const photo = randomUUID(), mapped = randomUUID();
    await pool.query(`UPDATE campaign_cast_events SET receipt=jsonb_set(receipt, '{result,character,photo}', $1::jsonb)
      WHERE campaign_id=$2 AND receipt->'result'->'character'->>'id'=$3`, [JSON.stringify({ assetId: photo, source: "uploaded" }), source.campaignId, created.character.id]);
    const archive = (await withTransaction(pool, client => exportCampaignCast(client, source)))!;
    expect(archive.formatVersion).toBe(6);
    expect(archive.events[0]!.receipt!.result!.character.photo!.assetId).toBe(photo);
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, archive, { turns: new Map(), worlds: new Map() }))).rejects.toThrow("cast_archive_reference_invalid");
    await withTransaction(pool, client => importCampaignCast(client, destination, archive, { turns: new Map(), worlds: new Map(), assets: new Map([[photo, mapped]]) }));
    const restored = (await withTransaction(pool, client => exportCampaignCast(client, destination)))!;
    expect(restored.formatVersion).toBe(6);
    expect(restored.events[0]!.receipt!.result!.character.photo!.assetId).toBe(mapped);
    // The planted receipts name assets that exist nowhere, which no real writer can produce. Remove both
    // campaigns so owner-wide System Archive round trips later in this file do not inherit them.
    await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [[source.campaignId, destination.campaignId]]);
  });
  it("re-exports and branches Starting Character state edits", async () => {
    const source = await fixture(), branch = await fixture(), destination = await fixture();
    const characterId = randomUUID(), eventIds = [randomUUID(), randomUUID(), randomUUID()];
    const cast: PortableCampaignCast = { formatVersion: 6, revision: 3,
      characters: [{ id: characterId, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 }],
      events: eventIds.map((id, index) => ({ id, revision: index + 1, effectiveTurnNumber: 0,
        commands: [{ command: index === 2 ? { kind: "clear_override" as const, characterId, field: "state.location" as const }
          : { kind: "override" as const, characterId, field: "state.location" as const, value: index ? "square" : "harbor" } }] })) };
    await withTransaction(pool, client => importCampaignCast(client, source, cast, { turns: new Map(), worlds: new Map() }));
    const archived = (await withTransaction(pool, client => exportCampaignCast(client, source)))!;
    expect(archived.formatVersion).toBe(6);
    expect(archived.events.map(event => event.commands[0]!.command.kind)).toEqual(["override", "override", "clear_override"]);
    await withTransaction(pool, client => importCampaignCast(client, destination, archived, { turns: new Map(), worlds: new Map() }));
    await withTransaction(pool, client => copyCampaignCast(client, source, branch, 0, new Map()));
    for (const scope of [destination, branch]) {
      const copied = (await withTransaction(pool, client => exportCampaignCast(client, scope)))!;
      expect(copied.formatVersion).toBe(6);
      expect(copied.events.map(event => event.commands[0]!.command.kind)).toEqual(["override", "override", "clear_override"]);
    }
  });
  it("round-trips v4 merge receipts and preserves later alias edits through undo", async () => {
    const source = await fixture(), destination = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const initial = await repo.current(source);
    const target = await repo.create(source, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: ["First"], profile: {} });
    const other = await repo.create(source, { expectedCastRevision: target.revision, expectedBoundary: target.boundary,
      idempotencyKey: randomUUID(), name: "Mara Two", aliases: [], profile: {} });
    const beforeArchive = await withTransaction(pool, client => exportCampaignCast(client, source));
    const before = await repo.current(source), a = before.characters.find(person => person.id === target.character.id)!, b = before.characters.find(person => person.id === other.character.id)!;
    const merged = await repo.merge!(source, a.id, { expectedCastRevision: before.revision, expectedBoundary: before.boundary,
      expectedCharacterRevision: a.revision, expectedSourceCharacterRevision: b.revision, sourceCharacterId: b.id,
      reviewedAliases: ["First", "Mara Two"], choices: {}, idempotencyKey: randomUUID() });
    await repo.edit(source, a.id, { expectedCastRevision: merged.revision, expectedBoundary: merged.boundary,
      expectedCharacterRevision: merged.character.revision, aliases: ["Mara Two", "Later"], idempotencyKey: randomUUID() });
    const archive = await withTransaction(pool, client => exportCampaignCast(client, source));
    expect(archive?.formatVersion).toBe(4);
    const malformed = structuredClone(archive!);
    const laterIdentity = malformed.events.flatMap(event => event.commands).find(item => item.command.kind === "identity" && item.command.aliasChanges);
    if (!laterIdentity || laterIdentity.command.kind !== "identity" || !laterIdentity.command.aliasChanges) throw new Error("Expected later alias edit");
    laterIdentity.command.aliasChanges.added = [];
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, malformed, { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int AS n FROM campaign_cast_state WHERE campaign_id=$1", [destination.campaignId])).rows[0].n).toBe(0);
    if (process.env.IQ_PHASE6_BASELINE) {
      const oldReader = await import(`${process.env.IQ_PHASE6_BASELINE}/packages/contracts/src/campaign-cast.ts`);
      expect(oldReader.portableCampaignCastSchema.safeParse(beforeArchive).success).toBe(true);
      expect(oldReader.portableCampaignCastSchema.safeParse(archive).success).toBe(false);
    }
    await withTransaction(pool, client => importCampaignCast(client, destination, archive, { turns: new Map(), worlds: new Map() }));
    const restored = await repo.current(destination), restoredTarget = restored.characters.find(person => person.name === "Mara")!;
    const restoredSource = restored.characters.find(person => person.name === "Mara Two")!;
    expect(restoredSource.mergedIntoCharacterId).toBe(restoredTarget.id);
    expect(restoredTarget.activeMerges?.[0]?.sourceCharacterId).toBe(restoredSource.id);
    const imported = await withTransaction(pool, client => exportCampaignCast(client, destination));
    const receipt = imported!.events.at(-1)!.receipt!.result!.character;
    expect(receipt.activeMerges?.[0]?.sourceCharacterId).toBe(restoredSource.id);
    expect(receipt.activeMerges?.[0]?.mergeEventId).toBe(restoredTarget.activeMerges![0]!.mergeEventId);
    const branch = await fixture();
    await withTransaction(pool, client => copyCampaignCast(client, source, branch, 0, new Map()));
    const branchCast = await repo.current(branch), branchTarget = branchCast.characters.find(person => person.name === "Mara")!;
    const branchSource = branchCast.characters.find(person => person.name === "Mara Two")!;
    expect(branchSource.mergedIntoCharacterId).toBe(branchTarget.id);
    expect(branchTarget.activeMerges?.[0]?.sourceCharacterId).toBe(branchSource.id);
    expect(branchTarget.activeMerges?.[0]?.mergeEventId).not.toBe(restoredTarget.activeMerges?.[0]?.mergeEventId);
    const undone = await repo.unmerge!(destination, restoredTarget.id, { expectedCastRevision: restored.revision,
      expectedBoundary: restored.boundary, expectedCharacterRevision: restoredTarget.revision,
      expectedSourceCharacterRevision: restoredSource.revision, mergeEventId: restoredTarget.activeMerges![0]!.mergeEventId, idempotencyKey: randomUUID() });
    expect(undone.character.aliases).toEqual(["Later"]);
  });
  it("round-trips empty-cast eligibility in both archive families and defaults historical records to false", async () => {
    const samples: Array<{ campaignId: string; worldId: string; worldVersionId: string; selectedWorldId: string | null; marker: boolean | undefined }> = [];
    for (const marker of [true, false, undefined]) {
      const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
      story.world.title = `Empty eligibility ${randomUUID()}`;
      const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "empty.story", story }));
      const selectedWorldId = marker === true ? imported.worldId : marker === false ? randomUUID() : null;
      await pool.query("UPDATE campaigns SET first_appearance_eligible=$2,selected_character_world_id=$3 WHERE id=$1", [imported.campaignId, marker === true, selectedWorldId]);
      expect((await pool.query("SELECT count(*)::int AS n FROM campaign_cast_events WHERE campaign_id=$1", [imported.campaignId])).rows[0].n).toBe(0);
      samples.push({ ...imported, marker, selectedWorldId });
    }
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    for (const sample of samples) {
      const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, sample.campaignId))));
      expect(payload.campaign.archiveRecords.cast).toBeUndefined();
      if (sample.marker === undefined) { delete payload.campaign.campaign.firstAppearanceEligible; delete payload.campaign.campaign.selectedCharacterWorldId; payload.campaign.formatVersion = 4; }
      const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, {
        owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: sample.worldId, worldVersionId: sample.worldVersionId },
        authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
        payload: { archiveFormat: "manifest_v1", sourceName: "empty.zip", ...payload }
      }));
      expect((await pool.query("SELECT first_appearance_eligible,selected_character_world_id FROM campaigns WHERE id=$1", [restored.campaignId])).rows[0]).toEqual({ first_appearance_eligible: sample.marker === true, selected_character_world_id: sample.selectedWorldId });
      expect((await pool.query("SELECT count(*)::int AS n FROM campaign_cast_events WHERE campaign_id=$1", [restored.campaignId])).rows[0].n).toBe(0);
    }
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    const historical = records.find(record => record.domain === "campaigns" && record.sourceId === samples[2]!.campaignId)!;
    delete (historical.record as { selectedCharacterWorldId?: string | null }).selectedCharacterWorldId;
    delete (historical.record as { firstAppearanceEligible?: boolean }).firstAppearanceEligible;
    delete (historical.record as { campaignRecordVersion?: number }).campaignRecordVersion;
    const databaseName = `cast_empty_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE DATABASE ${databaseName}`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
    const destination = createDatabasePool(url.toString(), 4);
    try {
      await migrateDatabase(destination, resolve("database/migrations"));
      const target = { ownerUserId: await initialOwnerId(destination) }, imports = createPostgresSystemArchiveImportRepository(destination);
      await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, transaction => transaction.insertLogicalDomains(records));
      for (const sample of samples) {
        expect((await destination.query("SELECT first_appearance_eligible,selected_character_world_id FROM campaigns WHERE id=$1", [sample.campaignId])).rows[0]).toEqual({ first_appearance_eligible: sample.marker === true, selected_character_world_id: sample.selectedWorldId });
        expect((await destination.query("SELECT count(*)::int AS n FROM campaign_cast_events WHERE campaign_id=$1", [sample.campaignId])).rows[0].n).toBe(0);
      }
    } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
  });
  it("restores cast through the real System Archive transaction after turns are restored", async () => {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast system restore ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "cast.story", story }));
    await pool.query("UPDATE campaigns SET auto_photo_new_characters=false WHERE id=$1", [imported.campaignId]);
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const initial = await repo.current(scope);
    const created = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: "system",
      name: "Mara", aliases: [], profile: { "appearance.description": "" } });
    const turn = (await pool.query("SELECT turn_id,turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE campaign_id=$1 ORDER BY turn_number LIMIT 1", [scope.campaignId])).rows[0];
    const quote = turn.effective_narration.slice(0, 10), sourceHash = sha256(turn.effective_narration);
    const fact = await withTransaction(pool, client => applyCastBatchWithClient(client, scope, { boundary: initial.boundary, idempotencyKey: "system-attachment",
      commands: [{ kind: "observe", characterId: created.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId: turn.turn_id, turnNumber: turn.turn_number, narrationRevision: turn.correction_revision, sourceHash, paragraphId: "p1", quote } }] },
      { attachment: { characterId: created.character.id, basis: "unique_name", sourceRanges: [{ turnId: turn.turn_id, narrationRevision: turn.correction_revision, sourceHash, paragraphId: "p1", start: 0, end: quote.length }] } }));
    const beforeCorrection = await repo.detail(scope, created.character.id);
    await repo.applyObservationDecision(scope, created.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: beforeCorrection.revision,
      expectedCharacterRevision: beforeCorrection.character.revision, expectedBoundary: beforeCorrection.boundary, idempotencyKey: "system-retract" });
    const current = await repo.current(scope);
    const second = await repo.create(scope, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      idempotencyKey: "system-second", name: "Mary", aliases: [], profile: {} });
    const targetBefore = (await repo.current(scope)).characters.find(person => person.id === created.character.id)!;
    await repo.merge!(scope, created.character.id, { expectedCastRevision: second.revision, expectedBoundary: second.boundary,
      expectedCharacterRevision: targetBefore.revision, expectedSourceCharacterRevision: second.character.revision,
      sourceCharacterId: second.character.id, reviewedAliases: ["Mary"], choices: {}, idempotencyKey: "system-merge" });
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [scope.campaignId]);
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async (snapshot) => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    const databaseName = `cast_restore_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE DATABASE ${databaseName}`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
    const destination = createDatabasePool(url.toString(), 4);
    try {
      await migrateDatabase(destination, resolve("database/migrations"));
      const target = { ownerUserId: await initialOwnerId(destination) };
      const imports = createPostgresSystemArchiveImportRepository(destination);
      await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async (transaction) => {
        await transaction.insertLogicalDomains(records);
      });
      expect((await destination.query("SELECT first_appearance_eligible FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].first_appearance_eligible).toBe(true);
      const value = await createPostgresCampaignCastRepository(destination).current({ ...target, campaignId: scope.campaignId });
      const person = value.characters.find(character => character.name === "Mara")!;
      const hidden = value.characters.find(character => character.name === "Mary")!;
      expect(person.profile).toEqual({ "appearance.description": "" });
      expect(hidden.mergedIntoCharacterId).toBe(person.id);
      expect(person.activeMerges?.[0]?.sourceCharacterId).toBe(hidden.id);
      const restoredRepository = createPostgresCampaignCastRepository(destination, { editingEnabled: true });
      const restoredScope = { ...target, campaignId: scope.campaignId };
      const detail = await restoredRepository.detail(restoredScope, person.id);
      expect(detail.autoMatches).toHaveLength(1);
      const archive = await withTransaction(destination, client => exportCampaignCast(client, restoredScope));
      expect(archive?.formatVersion).toBe(5);
      const retract = archive!.events.find(event => event.commands.some(item => item.command.kind === "retract_observation"))!;
      const observationId = detail.observations[0]!.id;
      const restored = await restoredRepository.applyObservationDecision(restoredScope, person.id, observationId, { action: "restore", retractionEventId: retract.id,
        expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey: "system-restore-fact" });
      expect(restored.character.id).toBe(person.id);
      const refreshed = await restoredRepository.detail(restoredScope, person.id);
      await restoredRepository.detachAttachment(restoredScope, person.id, detail.autoMatches[0]!.eventId, {
        expectedCastRevision: refreshed.revision, expectedBoundary: refreshed.boundary, expectedCharacterRevision: refreshed.character.revision, idempotencyKey: "restore-undo" });
      expect((await restoredRepository.detail(restoredScope, person.id)).observations).toEqual([]);
    } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
  });
  async function povArchive() {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast pov ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "pov.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(scope);
    const mara = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE campaign_id=$1 AND turn_number=1", [scope.campaignId, mara.character.id]);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId))));
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restore = (archive: unknown) => withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { archiveFormat: "manifest_v1", sourceName: "pov.zip", ...(archive as object) }
    }));
    return { mara, scope, payload, restore };
  }
  it("archive import remaps povCharacterId to the new cast character id", async () => {
    const { mara, payload, restore } = await povArchive();
    expect(payload.campaign.turns[0].povCharacterId).toBe(mara.character.id);
    const restored = await restore(payload);
    const cast = await createPostgresCampaignCastRepository(pool).current({ ownerUserId, campaignId: restored.campaignId! });
    const copied = cast.characters.find(person => person.name === "Mara")!;
    expect(copied.id).not.toBe(mara.character.id);
    const rows = (await pool.query("SELECT turn_number,pov_character_id FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [restored.campaignId])).rows;
    expect(rows[0]).toMatchObject({ turn_number: 1, pov_character_id: copied.id });
    expect(rows.slice(1).every(row => row.pov_character_id === null)).toBe(true);
  });
  it("a switched campaign keeps each turn's character through export, import and branch", async () => {
    const { mara, scope, restore } = await povArchive();
    await pool.query(`UPDATE turns SET pov_character_id=(SELECT id FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist') WHERE campaign_id=$1 AND turn_number=2`, [scope.campaignId]);
    /** The character of each turn, as the clients read it. */
    const leaders = async (campaignId: string) => {
      const people = (await createPostgresCampaignCastRepository(pool).current({ ownerUserId, campaignId })).characters;
      return (await readTurnPage(pool, ownerUserId, campaignId, undefined, 50)).turns.map(turn => {
        const person = people.find(item => item.id === turn.pointOfViewCharacterId);
        return person?.origin.kind === "protagonist" ? "Starting Character" : person?.name;
      });
    };
    const expected = ["Mara", "Starting Character"];
    expect((await leaders(scope.campaignId)).slice(0, 2)).toEqual(expected);
    const archive = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId))));
    const restored = await restore(archive);
    expect((await leaders(restored.campaignId!)).slice(0, 2)).toEqual(expected);
    const branch = await branchCampaign(pool, restored.campaignId!, { targetTurnNumber: 2, title: "Switched branch" });
    expect(await leaders(branch.id)).toEqual(expected);
    const ids = (await pool.query("SELECT pov_character_id AS id FROM turns WHERE campaign_id=ANY($1) AND turn_number=1", [[scope.campaignId, restored.campaignId, branch.id]])).rows.map(row => row.id);
    expect(ids).toContain(mara.character.id);
    expect(new Set(ids).size).toBe(3);
  });
  it("a Campaign Archive of an R1b campaign carries turn Point-of-View ids as payload v6, and Starting Character State Edits and status overrides as cast v6, and re-imports with remapped ids", async () => {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast R1b archive ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "r1b.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(scope);
    const hero = initial.characters.find(person => person.origin.kind === "protagonist")!;
    await repo.applyBatch(scope, { boundary: initial.boundary, idempotencyKey: randomUUID(), commands: [
      { kind: "override", characterId: hero.id, field: "state.location", value: "the harbor" },
      { kind: "override", characterId: hero.id, field: "state.status", value: "missing" }] });
    // The generation commit writes the column; set it here so the fixture does not depend on a provider.
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE campaign_id=$1", [scope.campaignId, hero.id]);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId))));
    expect(payload.campaign.formatVersion).toBe(6);
    expect(payload.campaign.archiveRecords.cast.formatVersion).toBe(6);
    expect(payload.campaign.turns.every((turn: { povCharacterId?: string }) => turn.povCharacterId === hero.id)).toBe(true);
    const commands = payload.campaign.archiveRecords.cast.events.flatMap((event: { commands: Array<{ command: { kind: string; field?: string } }> }) => event.commands.map(item => item.command));
    expect(commands.filter((command: { kind: string }) => command.kind === "override").map((command: { field: string }) => command.field).sort()).toEqual(["state.location", "state.status"]);
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { archiveFormat: "manifest_v1", sourceName: "r1b.zip", ...payload }
    }));
    const restoredScope = { ownerUserId, campaignId: restored.campaignId! };
    const copied = (await repo.current(restoredScope)).characters.find(person => person.origin.kind === "protagonist")!;
    expect(copied.id).not.toBe(hero.id);
    expect(copied.profile).toMatchObject({ "state.location": "the harbor", "state.status": "missing" });
    expect(copied.fieldSources).toMatchObject({ "state.location": "override", "state.status": "override" });
    const rows = (await pool.query("SELECT pov_character_id FROM turns WHERE campaign_id=$1", [restoredScope.campaignId])).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every(row => row.pov_character_id === copied.id)).toBe(true);
  });
  it("archive import rejects povCharacterId absent from the cast", async () => {
    const { payload, restore } = await povArchive();
    payload.campaign.turns[0].povCharacterId = randomUUID();
    await expect(restore(payload)).rejects.toThrow("archive_format_invalid");
    const { validateCampaignArchiveTurnPov } = await import("../../packages/contracts/src/archives.js");
    expect(() => validateCampaignArchiveTurnPov(payload.campaign.turns, payload.campaign.archiveRecords.cast)).toThrow("archive_format_invalid");
  });
  it("system archive round-trips a turn povCharacterId across per-domain calls and rejects one absent from the cast", async () => {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast system pov ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "pov.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(scope);
    const mara = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    // No production path writes the column yet, so set it directly.
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE campaign_id=$1 AND turn_number=1", [scope.campaignId, mara.character.id]);
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    const turnRecords = records.filter(record => record.domain === "turns" && record.record.campaignId === scope.campaignId);
    expect(turnRecords.map(record => (record.record as { povCharacterId?: string }).povCharacterId).filter(Boolean)).toEqual([mara.character.id]);
    const restore = async (input: SystemRecordEnvelope[]) => {
      const databaseName = `cast_pov_${randomUUID().replaceAll("-", "")}`;
      await pool.query(`CREATE DATABASE ${databaseName}`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
      const destination = createDatabasePool(url.toString(), 4);
      try {
        await migrateDatabase(destination, resolve("database/migrations"));
        const target = { ownerUserId: await initialOwnerId(destination) }, imports = createPostgresSystemArchiveImportRepository(destination);
        await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async transaction => {
          // Mirror insertLogicalShards: one call per domain, in domain order.
          for (const domain of SYSTEM_ARCHIVE_DOMAINS) await transaction.insertLogicalDomains(input.filter(record => record.domain === domain));
        });
        const copied = (await createPostgresCampaignCastRepository(destination).current({ ...target, campaignId: scope.campaignId })).characters.find(person => person.name === "Mara")!;
        const turn = (await destination.query("SELECT pov_character_id FROM turns WHERE campaign_id=$1 AND turn_number=1", [scope.campaignId])).rows[0];
        return { copiedId: copied.id, pov: turn.pov_character_id as string | null };
      } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
    };
    const restored = await restore(records);
    expect(restored.pov).toBe(restored.copiedId);
    expect(restored.pov).not.toBe(mara.character.id);
    const forged = structuredClone(records);
    (forged.find(record => record.domain === "turns" && (record.record as { povCharacterId?: string }).povCharacterId)!.record as { povCharacterId?: string }).povCharacterId = randomUUID();
    await expect(restore(forged)).rejects.toThrow(/point-of-view/u);
  });
  it("selects v3 for a long ordinary goal and rejects an invalid v2 declaration atomically", async () => {
    const source = await fixture(), destination = await fixture(), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const character = await repo.create(source, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 },
      idempotencyKey: "long-goal", name: "Mara", aliases: [], profile: { "story.goals": "g".repeat(20_000) } });
    const payload = await withTransaction(pool, client => exportCampaignCast(client, source));
    expect(payload?.formatVersion).toBe(3);
    expect(payload?.events[0]?.receipt?.result?.character.profile).toEqual(character.character.profile);
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, { ...payload, formatVersion: 2 },
      { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    expect((await pool.query("SELECT id FROM campaign_cast_events WHERE campaign_id=$1", [destination.campaignId])).rowCount).toBe(0);
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, { turns: new Map(), worlds: new Map() }));
    expect((await repo.current(destination)).characters.find(person => person.name === "Mara")?.profile).toEqual(character.character.profile);
  });
  it("remaps archived seed activations, edits and receipts and rejects a dangling activation before restore", async () => {
    const source = await fixture(), destination = await fixture();
    const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [source.campaignId])).rows[0].world_version_id;
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [version, JSON.stringify({ world: { title: "Test world" },
      playableCharacters: [{ id: "keeper", name: "Keeper", characterText: "Original note", campaignUse: "supporting", profile: { story: { background: "b".repeat(3000) } } }] })]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const preview = await repo.fromWorldPreview!(source, { characterId: "keeper" });
    const added = await repo.fromWorld!(source, { characterId: "keeper", expectedWorldVersionId: version, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "add", previewFingerprint: preview.previewFingerprint });
    const edited = await repo.editAuthoredProfile!(source, added.character.id, { expectedCastRevision: added.revision, expectedBoundary: added.boundary,
      expectedCharacterRevision: added.character.revision, idempotencyKey: "edit", set: { "story.role": "Warden" }, setOverrides: { "story.goals": "g".repeat(20000) } });
    const payload = (await withTransaction(pool, client => exportCampaignCast(client, source)))!;
    const forgedReceipt = structuredClone(payload);
    forgedReceipt.events.at(-1)!.receipt!.result!.character.originProfile!.rosterName = "Forged origin";
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, forgedReceipt,
      { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [destination.campaignId])).rows[0].n).toBe(0);
    const mappedDestination = await fixture();
    const mappedVersion = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [mappedDestination.campaignId])).rows[0].world_version_id;
    await expect(withTransaction(pool, client => importCampaignCast(client, mappedDestination, payload,
      { turns: new Map(), worlds: new Map([[version, mappedVersion]]) }))).rejects.toThrow("cast_archive_reference_invalid");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [mappedDestination.campaignId])).rows[0].n).toBe(0);
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [mappedVersion,
      JSON.stringify({ world: { title: "Other" }, playableCharacters: [{ id: "different", name: "Different", characterText: "" }] })]);
    await expect(withTransaction(pool, client => importCampaignCast(client, mappedDestination, payload,
      { turns: new Map(), worlds: new Map([[version, mappedVersion]]) }))).rejects.toThrow("cast_archive_reference_invalid");
    const sourceContent = (await pool.query("SELECT content FROM world_versions WHERE id=$1", [version])).rows[0].content;
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [mappedVersion, JSON.stringify(sourceContent)]);
    await withTransaction(pool, client => importCampaignCast(client, mappedDestination, payload, { turns: new Map(), worlds: new Map([[version, mappedVersion]]) }));
    const mappedPerson = (await repo.current(mappedDestination)).characters.find(person => person.name === "Keeper")!;
    expect(mappedPerson.originProfile).toMatchObject({ worldVersionId: mappedVersion, evidence: { kind: "world", worldVersionId: mappedVersion } });
    const broken = structuredClone(payload);
    const command = broken.events.flatMap(event => event.commands).find(item => item.command.kind === "edit_authored_profile")!.command;
    if (command.kind === "edit_authored_profile") command.seedEventId = randomUUID();
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, broken, { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, { turns: new Map(), worlds: new Map() }));
    const restored = (await repo.current(destination)).characters.find(person => person.name === "Keeper")!;
    expect(restored.profile).toEqual(edited.character.profile);
    expect(restored.originProfile).toMatchObject({ legacyCharacterText: "Original note", evidence: { kind: "historical_world", sourceWorldVersionId: version } });
    expect(restored.originProfile?.seedEventId).not.toBe(added.character.originProfile?.seedEventId);
    const saved = (await withTransaction(pool, client => exportCampaignCast(client, destination)))!;
    const { removed: _removed, mergedIntoCharacterId: _merged, activeMerges: _merges, ...preLifecycle } = restored;
    expect(saved.events.at(-1)?.receipt?.result?.character).toEqual(preLifecycle);
  });
  it("round-trips separate identities and user blanks with new IDs and no profile caches", async () => {
    const source = await fixture(), destination = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const first = await repo.create(source, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, idempotencyKey: "first", name: "Mara", aliases: [], profile: { "appearance.description": "" } });
    await repo.create(source, { expectedCastRevision: first.revision, expectedBoundary: first.boundary, idempotencyKey: "second", name: "Mara", aliases: [], profile: { "story.role": "guide" } });
    await withTransaction(pool, async (client) => {
      const payload = await exportCampaignCast(client, source);
      expect(payload).not.toHaveProperty("profiles");
      expect(JSON.stringify(payload)).not.toContain("owner_user_id");
      await importCampaignCast(client, destination, payload, { turns: new Map(), worlds: new Map() });
    });
    const restored = (await repo.current(destination)).characters.filter((c) => c.origin.kind !== "protagonist");
    expect(restored).toHaveLength(2);
    expect(restored.map((c) => c.name)).toEqual(["Mara", "Mara"]);
    expect(restored.map((c) => c.profile)).toContainEqual({ "appearance.description": "" });
    expect(restored.map((c) => c.id)).not.toContain(first.character.id);
  });

  it.each([1, 2] as const)("imports and re-exports historical format %s without changing cast behavior", async formatVersion => {
    const source = await fixture(), destination = await fixture(), final = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await repo.create(source, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 }, idempotencyKey: randomUUID(),
      name: "Mara", aliases: ["M"], profile: { "story.role": "guide", "appearance.description": "" } });
    const current = (await withTransaction(pool, client => exportCampaignCast(client, source)))!;
    expect(current.formatVersion).toBe(2);
    await withTransaction(pool, client => importCampaignCast(client, destination, { ...current, formatVersion }, { turns: new Map(), worlds: new Map() }));
    const once = (await repo.current(destination)).characters.find(person => person.name === "Mara")!;
    expect(once).toMatchObject({ aliases: ["M"], profile: { "story.role": "guide", "appearance.description": "" } });
    const exported = await withTransaction(pool, client => exportCampaignCast(client, destination));
    expect(exported?.formatVersion).toBe(2);
    await withTransaction(pool, client => importCampaignCast(client, final, exported, { turns: new Map(), worlds: new Map() }));
    const twice = (await repo.current(final)).characters.find(person => person.name === "Mara")!;
    expect(twice).toMatchObject({ aliases: once.aliases, profile: once.profile });
    expect(twice.id).not.toBe(once.id);
  });
  it("rejects newer formats, forged ownership and foreign references before inserting cast rows", async () => {
    const scope = await fixture();
    for (const payload of [ { formatVersion: 99 }, { formatVersion: 1, revision: 0, characters: [], events: [], ownerUserId: randomUUID() } ]) {
      await expect(withTransaction(pool, (client) => importCampaignCast(client, scope, payload, { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    }
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0].n).toBe(0);
  });
  it.each(invalidCastArchiveSequences)("rejects %s before issuing any cast import SQL", async sequence => {
    const target = await fixture();
    const payload = castArchiveLifecycle(sequence, { worldVersionId: randomUUID(), rosterId: "guide", turnId: randomUUID(),
      narration: "Guide arrives.", narrationRevision: 0 });
    await withTransaction(pool, async client => {
      const query = vi.spyOn(client, "query");
      try {
        await expect(importCampaignCast(client, target, payload, { turns: new Map(), worlds: new Map() }))
          .rejects.toThrow("Invalid cast archive relationships");
        expect(query).not.toHaveBeenCalled();
      } finally { query.mockRestore(); }
    });
  });
  it("restores an earlier-turn mention published after a later Undo", async () => {
    const scope = await fixture(), turnId = randomUUID(), narration = "Guide arrives.";
    const { world_version_id: worldVersionId } = (await pool.query(
      "UPDATE campaigns SET active_turn_number=3 WHERE id=$1 RETURNING world_version_id", [scope.campaignId])).rows[0];
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [worldVersionId, {
      world: { title: "Cast portable" }, playableCharacters: [{ id: "guide", name: "Guide" }],
    }]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,$4)",
      [turnId, ownerUserId, scope.campaignId, narration]);
    const cast = castArchiveLifecycle("late-mention", { worldVersionId, rosterId: "guide", turnId, narration, narrationRevision: 0 });
    await withTransaction(pool, client => importCampaignCast(client, scope, cast, {
      turns: new Map([[turnId, turnId]]), worlds: new Map([[worldVersionId, worldVersionId]]),
    }));
    const repo = createPostgresCampaignCastRepository(pool);
    const current = await repo.current(scope);
    const prior = await repo.loadSnapshot(scope, { ...current.boundary, turnNumber: 2 });
    expect(prior.characters.some(person => person.mergedIntoCharacterId)).toBe(true);
    expect(current.characters.some(person => person.mergedIntoCharacterId)).toBe(false);
    const restored = await withTransaction(pool, client => exportCampaignCast(client, scope));
    expect(restored?.events.slice(-2).map(event => [event.commands[0]!.command.kind, event.effectiveTurnNumber]))
      .toEqual([["unmerge", 3], ["mention", 1]]);
  });
  it("rejects forged attachment ranges before writing cast authority", async () => {
    const scope = await fixture(), characterId = randomUUID(), turnId = randomUUID(), createId = randomUUID(), eventId = randomUUID(), observationId = randomUUID();
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara waits.')", [turnId, scope.ownerUserId, scope.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [scope.campaignId]);
    const origin = { kind: "manual" }, evidence = { kind: "turn", turnId, turnNumber: 1, narrationRevision: 0,
      sourceHash: sha256("Mara waits."), paragraphId: "p1", quote: "Mara" };
    const payload = { formatVersion: 2, revision: 2, characters: [{ id: characterId, origin, firstObservedTurn: 0 }], events: [
      { id: createId, effectiveTurnNumber: 0, revision: 1, commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin } }] },
      { id: eventId, effectiveTurnNumber: 1, revision: 2, commands: [{ observationId, command: { kind: "observe", characterId,
        field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } }],
        attachment: { eventId, characterId, basis: "unique_name", sourceRanges: [{ turnId, narrationRevision: 0,
          sourceHash: evidence.sourceHash, paragraphId: "p1", start: 5, end: 10 }], observationIds: [observationId] } }
    ] };
    await expect(withTransaction(pool, (client) => importCampaignCast(client, scope, payload, { turns: new Map([[turnId, turnId]]), worlds: new Map() }))).rejects.toThrow("cast_archive_reference_invalid");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0].n).toBe(0);
  });
  it("rejects forged identity chronology before writing authority", async () => {
    const scope = await fixture(), characterId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [scope.campaignId]);
    const payload = { formatVersion: 1, revision: 1, characters: [{ id: characterId, origin: { kind: "manual" }, firstObservedTurn: 2 }],
      events: [{ id: randomUUID(), effectiveTurnNumber: 1, revision: 1, commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }] }] };
    await expect(withTransaction(pool, (client) => importCampaignCast(client, scope, payload, { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    const futureIntroduction = { ...payload, characters: [{ id: characterId, origin: { kind: "discovered" }, firstObservedTurn: 2 }],
      events: [{ ...payload.events[0], commands: [{ characterId, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "discovered" },
        evidence: { kind: "turn", turnId: randomUUID(), turnNumber: 2, invalidated: true, narrationRevision: 0,
          sourceHash: sha256("Mara arrives."), paragraphId: "p1", quote: "Mara arrives." } } }] }] };
    await expect(withTransaction(pool, (client) => importCampaignCast(client, scope, futureIntroduction, { turns: new Map(), worlds: new Map() }))).rejects.toThrow();
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0].n).toBe(0);
  });
  it("accepts old archives without cast", async () => {
    const scope = await fixture();
    await withTransaction(pool, (client) => importCampaignCast(client, scope, undefined, { turns: new Map(), worlds: new Map() }));
    const view = await createPostgresCampaignCastRepository(pool).current(scope);
    expect(view.characters.filter((c) => c.origin.kind !== "protagonist")).toEqual([]);
  });
  it("preserves historical world provenance when the source world is not part of a campaign import", async () => {
    const source = await fixture(), destination = await fixture();
    const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [source.campaignId])).rows[0].world_version_id;
    await pool.query(`UPDATE world_versions SET content='{"entities":[{"id":"mara","name":"Mara"}]}' WHERE id=$1`, [version]);
    const repo = createPostgresCampaignCastRepository(pool);
    const boundary = { turnNumber: 0, timelineRevision: 0 };
    const evidence = { kind: "world" as const, worldVersionId: version, sourcePath: "/entities/0" };
    const created = await repo.applyBatch(source, { boundary, idempotencyKey: "world-person", commands: [{ kind: "create", name: "Mara", aliases: [],
      origin: { kind: "world", worldVersionId: version, entityId: "mara" }, evidence }] });
    await repo.applyBatch(source, { boundary, idempotencyKey: "world-fact", commands: [{ kind: "observe", characterId: created.characterIds[0]!,
      field: "story.role", value: "guide", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    await withTransaction(pool, async (client) => importCampaignCast(client, destination, await exportCampaignCast(client, source), { turns: new Map(), worlds: new Map() }));
    expect((await repo.current(destination)).characters.filter((c) => c.origin.kind !== "protagonist")).toEqual([
      expect.objectContaining({ name: "Mara", profile: { "story.role": "guide" }, origin: { kind: "historical_world", sourceWorldVersionId: version, entityId: "mara" } })
    ]);
  });
  it("preserves a user-corrected identity after its introduction turn has been replaced", async () => {
    const source = await fixture(), destination = await fixture();
    const oldTurnId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id IN ($1,$2)", [source.campaignId, destination.campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara arrives.')", [oldTurnId, ownerUserId, source.campaignId]);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const created = await repo.applyBatch(source, { boundary, idempotencyKey: "intro", commands: [{ kind: "create", name: "Mara", aliases: [], origin: { kind: "discovered" },
      evidence: { kind: "turn", turnId: oldTurnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara arrives."), paragraphId: "p1", quote: "Mara arrives." } }] });
    await repo.edit(source, created.characterIds[0]!, { expectedCastRevision: created.revision, expectedCharacterRevision: 1, expectedBoundary: boundary, idempotencyKey: "user-retain", name: "Mara Reed" });
    await withTransaction(pool, async (client) => {
      await client.query("DELETE FROM turns WHERE id=$1", [oldTurnId]);
      await client.query("INSERT INTO turns(owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,1,'The empty road curves away.')", [ownerUserId, source.campaignId]);
      await applyCastBoundaryChange(client, source, { turnNumber: 1, changeKey: "replacement:test" });
      const payload = await exportCampaignCast(client, source);
      await importCampaignCast(client, destination, payload, { turns: new Map(), worlds: new Map() });
    });
    expect((await repo.current(destination)).characters.filter((c) => c.origin.kind !== "protagonist")).toEqual([
      expect.objectContaining({ name: "Mara Reed", profile: {} })
    ]);
  });
  it("includes cast in the actual Campaign and System Archive export projections", async () => {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast export ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "cast.story", story }));
    await pool.query("UPDATE campaigns SET auto_photo_new_characters=false WHERE id=$1", [imported.campaignId]);
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const initial = await repo.current(scope);
    const created = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: "cast-export",
      name: "Mara", aliases: [], profile: { "appearance.description": "" } });
    const turn = (await pool.query("SELECT turn_id,turn_number,correction_revision,effective_narration FROM effective_turn_narrations WHERE campaign_id=$1 ORDER BY turn_number LIMIT 1", [scope.campaignId])).rows[0];
    const quote = turn.effective_narration.slice(0, 10);
    const fact = await repo.applyBatch(scope, { boundary: initial.boundary, idempotencyKey: "campaign-fact", commands: [{ kind: "observe", characterId: created.character.id,
      field: "state.location", value: "harbor", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
      evidence: { kind: "turn", turnId: turn.turn_id, turnNumber: turn.turn_number, narrationRevision: turn.correction_revision, sourceHash: sha256(turn.effective_narration), paragraphId: "p1", quote } }] });
    const detail = await repo.detail(scope, created.character.id);
    await repo.applyObservationDecision(scope, created.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: detail.revision,
      expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey: "campaign-retract" });
    const projected = campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId));
    expect(projected.campaign.archiveRecords).toHaveProperty("cast.formatVersion", 5);
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restored = await withTransaction(pool, (client) => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: randomUUID().replaceAll("-", ""), publishedAssets: [],
      payload: JSON.parse(JSON.stringify({ archiveFormat: "manifest_v1", sourceName: "cast.zip", ...projected }))
    }));
    expect((await repo.current({ ownerUserId, campaignId: restored.campaignId! })).characters.filter((c) => c.origin.kind !== "protagonist"))
      .toEqual([expect.objectContaining({ name: "Mara", profile: { "appearance.description": "" } })]);
    const restoredScope = { ownerUserId, campaignId: restored.campaignId! };
    const restoredCast = await withTransaction(pool, client => exportCampaignCast(client, restoredScope));
    expect(restoredCast?.formatVersion).toBe(5);
    expect(restoredCast?.events.flatMap(event => event.commands).some(item => item.command.kind === "retract_observation")).toBe(true);
    const system = createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" });
    await system.withOwnerSnapshot({ ownerUserId }, async (snapshot) => {
      let found = false;
      for await (const envelope of snapshot.streamDomain("campaigns")) if (envelope.sourceId === scope.campaignId) {
        expect(envelope.record).toHaveProperty("cast.formatVersion", 5);
        found = true;
      }
      expect(found).toBe(true);
    });
  });
  async function v6Fixture() {
    const destination = await fixture(), turnId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [destination.campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara arrives.')", [turnId, ownerUserId, destination.campaignId]);
    const mara = randomUUID(), pov = randomUUID();
    const evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara arrives."), paragraphId: "p1", quote: "Mara arrives." };
    const observe = (characterId: string, field: "state.status" | "appearance.hair" | "state.location", value: string) => ({ observationId: randomUUID(),
      command: { kind: "observe" as const, characterId, field, value, mode: "fact" as const, speakerCharacterId: null, evidence, supersedesObservationId: null } });
    const event = (revision: number, ...commands: PortableCampaignCast["events"][number]["commands"]) =>
      ({ id: randomUUID(), effectiveTurnNumber: revision === 1 ? 0 : 1, revision, commands });
    const payload: PortableCampaignCast = { formatVersion: 6, revision: 4,
      characters: [{ id: mara, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: pov, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 }],
      events: [
        event(1, { characterId: mara, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }),
        event(2, observe(mara, "state.status", "dead"), observe(mara, "appearance.hair", "red")),
        event(3, observe(pov, "state.location", "harbor")),
        event(4, { command: { kind: "set_automation", characterId: mara, autoFleshOut: true } })
      ] };
    const maps = { turns: new Map([[turnId, turnId]]), worlds: new Map<string, string>() };
    return { destination, payload, maps };
  }
  /** Canonical JSON with UUIDs renumbered by first appearance, so remapped archives compare equal. */
  function canonicalWithoutIds(value: unknown, omit: readonly string[] = []) {
    const sorted = (item: unknown): unknown => Array.isArray(item) ? item.map(sorted)
      : item && typeof item === "object" ? Object.fromEntries(Object.entries(item).filter(([key]) => !omit.includes(key)).sort(([a], [b]) => a.localeCompare(b)).map(([key, entry]) => [key, sorted(entry)])) : item;
    const ids = new Map<string, string>();
    return JSON.stringify(sorted(value))
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, id => ids.get(id) ?? (ids.set(id, `id${ids.size}`), `id${ids.size - 1}`));
  }
  /** Journal fixture data: no writer produces the v7 commands in this release. */
  async function insertCastEvent(scope: { campaignId: string }, effectiveTurnNumber: number, commands: CastCommand[]) {
    const eventId = randomUUID();
    const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [scope.campaignId])).rows[0]!.revision);
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      VALUES($1,$2,$3,$4,0,$5,$6,$7,$8)`, [eventId, ownerUserId, scope.campaignId, effectiveTurnNumber, `fixture:${eventId}`, "c".repeat(64),
      JSON.stringify(commands.map(command => ({ command }))), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
  }
  it("round-trips v7 commands through Campaign Archive cast export and import", async () => {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast v7 ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "v7.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(scope), turn = initial.boundary.turnNumber;
    const mara = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(),
      name: "Mara", aliases: [], profile: {} });
    const characterId = mara.character.id;
    await insertCastEvent(scope, turn, [
      { kind: "set_point_of_view_eligible", characterId, value: true },
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: turn },
      { kind: "learn_alias", characterId, alias: "The Widow", turnNumber: turn },
      { kind: "forget_alias", characterId, alias: "The Widow" }
    ]);
    const source = (await withTransaction(pool, client => exportCampaignCast(client, scope)))!;
    expect(source.formatVersion).toBe(7);
    const projected = campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId));
    expect(projected.campaign.archiveRecords).toHaveProperty("cast.formatVersion", 7);
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: JSON.parse(JSON.stringify({ archiveFormat: "manifest_v1", sourceName: "v7.zip", ...projected }))
    }));
    const restoredScope = { ownerUserId, campaignId: restored.campaignId! };
    const person = (await repo.current(restoredScope)).characters.find(character => character.name === "Mara")!;
    expect(person.id).not.toBe(characterId);
    expect(person).toMatchObject({ pointOfViewEligible: true, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: turn }] });
    const commands = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence", [restored.campaignId]))
      .rows.flatMap(row => row.payload).filter((item: { command: CastCommand }) => ["set_point_of_view_eligible", "learn_alias", "forget_alias"].includes(item.command.kind));
    expect(commands.map((item: { command: { characterId: string } }) => item.command.characterId)).toEqual([person.id, person.id, person.id, person.id]);
    const roundTripped = (await withTransaction(pool, client => exportCampaignCast(client, restoredScope)))!;
    expect(roundTripped.formatVersion).toBe(7);
    expect(canonicalWithoutIds(roundTripped)).toBe(canonicalWithoutIds(source));
  });
  it("keeps a v6 export byte-identical when no v7 command exists", async () => {
    const { destination, payload, maps } = await v6Fixture();
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, maps));
    const exported = (await withTransaction(pool, client => exportCampaignCast(client, destination)))!;
    expect(exported.formatVersion).toBe(6);
    const bytes = JSON.stringify(exported);
    expect(bytes).not.toMatch(/pointOfViewEligible|learnedAliases|set_point_of_view_eligible|learn_alias|forget_alias/u);
    expect(JSON.stringify((await withTransaction(pool, client => exportCampaignCast(client, destination)))!)).toBe(bytes);
    // A re-import and re-export of the same archive yields the same bytes apart from remapped identifiers.
    const copy = await fixture();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [copy.campaignId]);
    const turnId = maps.turns.keys().next().value!, copyTurnId = randomUUID();
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara arrives.')", [copyTurnId, ownerUserId, copy.campaignId]);
    await withTransaction(pool, client => importCampaignCast(client, copy, exported, { turns: new Map([[turnId, copyTurnId]]), worlds: new Map() }));
    const reexported = (await withTransaction(pool, client => exportCampaignCast(client, copy)))!;
    expect(reexported.formatVersion).toBe(6);
    expect(canonicalWithoutIds(reexported)).toBe(canonicalWithoutIds(exported));
  });
  it("imports and re-exports a v6 cast with status, structured appearance, protagonist situation and automation", async () => {
    const { destination, payload, maps } = await v6Fixture();
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, maps));
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    expect((await repo.current(destination)).characters.find(person => person.name === "Mara")).toMatchObject({
      profile: { "state.status": "dead", "appearance.hair": "red" }, automation: { autoFleshOut: true, autoPhoto: false } });
    const povPerson = (await repo.current(destination)).characters.find(person => person.origin.kind === "protagonist")!;
    expect(povPerson.profile).toMatchObject({ "state.location": "harbor" });
    expect((await repo.detail(destination, povPerson.id)).character).toMatchObject({ profile: { "state.location": "harbor" }, fieldSources: { "state.location": "observation" } });
    const exported = (await withTransaction(pool, client => exportCampaignCast(client, destination)))!;
    expect(exported.formatVersion).toBe(6);
    const sorted = (value: unknown): unknown => Array.isArray(value) ? value.map(sorted)
      : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => key !== "receipt").sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, sorted(item)])) : value;
    const canonical = (value: unknown) => {
      const ids = new Map<string, string>();
      return JSON.stringify(sorted(value))
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, id => ids.get(id) ?? (ids.set(id, `id${ids.size}`), `id${ids.size - 1}`));
    };
    expect(canonical(exported.events)).toBe(canonical(payload.events));
    // The read-side decision preview must accept tracked-field observations after a v6 import.
    const imported = (await repo.current(destination)).characters.find(person => person.name === "Mara")!;
    const detail = await repo.detail(destination, imported.id);
    for (const field of ["state.status", "appearance.hair"]) {
      const observation = detail.observations.find(item => item.field === field)!;
      const preview = await repo.previewObservationDecision!(destination, imported.id, observation.id, { action: "retract",
        expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey: `preview-${field}` });
      expect(preview).toMatchObject({ field, source: { id: observation.id } });
    }
  });
  it("rejects unsafe tracked-field merges at preview and commit while permitting safe manual merges", async () => {
    const destination = await fixture(), turnId = randomUUID(), targetId = randomUUID(), sourceId = randomUUID(), emptyId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [destination.campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mary arrives.')", [turnId, ownerUserId, destination.campaignId]);
    const evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mary arrives."), paragraphId: "p1", quote: "Mary arrives." };
    const payload: PortableCampaignCast = { formatVersion: 6, revision: 2, characters: [
      { id: targetId, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: sourceId, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: emptyId, origin: { kind: "manual" }, firstObservedTurn: 0 }
    ], events: [
      { id: randomUUID(), effectiveTurnNumber: 0, revision: 1, commands: [
        { characterId: targetId, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } },
        { characterId: sourceId, command: { kind: "create", name: "Mary", aliases: [], origin: { kind: "manual" } } },
        { characterId: emptyId, command: { kind: "create", name: "Other", aliases: [], origin: { kind: "manual" } } }
      ] },
      { id: randomUUID(), effectiveTurnNumber: 1, revision: 2, commands: [{ observationId: randomUUID(), command: { kind: "observe", characterId: targetId, field: "appearance.hair", value: "brown", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } }, { observationId: randomUUID(), command: { kind: "observe", characterId: sourceId, field: "appearance.hair", value: "red", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } }] }
    ] };
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, { turns: new Map([[turnId, turnId]]), worlds: new Map(), assets: new Map() }));
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const current = await repo.current(destination), target = current.characters.find(person => person.name === "Mara")!, source = current.characters.find(person => person.name === "Mary")!, empty = current.characters.find(person => person.name === "Other")!;
    const request = { expectedCastRevision: current.revision, expectedBoundary: current.boundary, expectedCharacterRevision: target.revision, expectedSourceCharacterRevision: source.revision, sourceCharacterId: source.id, reviewedAliases: ["Mary"], choices: {}, idempotencyKey: randomUUID() };
    await expect(repo.mergePreview!(destination, target.id, source.id)).rejects.toMatchObject({ code: "cast_merge_invalid" });
    await expect(repo.merge!(destination, target.id, request)).rejects.toMatchObject({ code: "cast_merge_invalid" });
    const preview = await repo.mergePreview!(destination, source.id, empty.id);
    expect(preview.fields.find(field => field.path === "state.status")).toBeDefined();
    const merged = await repo.merge!(destination, source.id, { ...request, expectedCharacterRevision: source.revision, expectedSourceCharacterRevision: empty.revision, sourceCharacterId: empty.id, reviewedAliases: ["Other"], idempotencyKey: randomUUID() });
    expect(merged.character.profile["appearance.hair"]).toBe("red");
  });
  it("previews and commits a manual merge whose source alone holds a newer hair observation (review I6)", async () => {
    const destination = await fixture(), turnId = randomUUID(), targetId = randomUUID(), sourceId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [destination.campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mary arrives.')", [turnId, ownerUserId, destination.campaignId]);
    const evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mary arrives."), paragraphId: "p1", quote: "Mary arrives." };
    const payload: PortableCampaignCast = { formatVersion: 6, revision: 2, characters: [
      { id: targetId, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: sourceId, origin: { kind: "manual" }, firstObservedTurn: 0 }
    ], events: [
      { id: randomUUID(), effectiveTurnNumber: 0, revision: 1, commands: [
        { characterId: targetId, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } },
        { characterId: sourceId, command: { kind: "create", name: "Mary", aliases: [], origin: { kind: "manual" } } }
      ] },
      { id: randomUUID(), effectiveTurnNumber: 1, revision: 2, commands: [{ observationId: randomUUID(), command: { kind: "observe", characterId: sourceId, field: "appearance.hair", value: "red", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null } }] }
    ] };
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, { turns: new Map([[turnId, turnId]]), worlds: new Map(), assets: new Map() }));
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const current = await repo.current(destination), target = current.characters.find(person => person.name === "Mara")!, source = current.characters.find(person => person.name === "Mary")!;
    expect(target.profile["appearance.hair"]).toBeUndefined();
    const preview = await repo.mergePreview!(destination, target.id, source.id);
    expect(preview.fields.find(field => field.path === "appearance.hair")).toMatchObject({ target: null, source: "red", defaultChoice: "source" });
    // Preview and commit agree: the commit succeeds and keeps the hair as the observation it was, not an R0 override.
    const merged = await repo.merge!(destination, target.id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      expectedCharacterRevision: target.revision, expectedSourceCharacterRevision: source.revision, sourceCharacterId: source.id,
      reviewedAliases: ["Mary"], choices: {}, idempotencyKey: randomUUID() });
    expect(merged.character.profile["appearance.hair"]).toBe("red");
    expect(merged.character.fieldSources?.["appearance.hair"]).toBe("observation");
    const archived = (await withTransaction(pool, client => exportCampaignCast(client, destination)))!;
    expect(archived.events.flatMap(event => event.commands).some(item => item.command.kind === "override")).toBe(false);
  });
  it("previews and commits an ordinary merge of two pre-R0-shaped manual characters", async () => {
    const scope = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const initial = await repo.current(scope);
    const target = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: { "story.role": "Captain" } });
    const source = await repo.create(scope, { expectedCastRevision: target.revision, expectedBoundary: target.boundary,
      idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: { "state.location": "harbor" } });
    const preview = await repo.mergePreview!(scope, target.character.id, source.character.id);
    expect(preview.fields.find(field => field.path === "state.location")).toMatchObject({ target: null, source: "harbor", defaultChoice: "source" });
    const current = await repo.current(scope);
    const before = current.characters.find(person => person.id === target.character.id)!;
    const merged = await repo.merge!(scope, target.character.id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      expectedCharacterRevision: before.revision, expectedSourceCharacterRevision: source.character.revision, sourceCharacterId: source.character.id,
      reviewedAliases: ["Mary"], choices: {}, idempotencyKey: randomUUID() });
    expect(merged.character.profile).toMatchObject({ "story.role": "Captain", "state.location": "harbor" });
    expect((await withTransaction(pool, client => exportCampaignCast(client, scope)))!.formatVersion).toBeLessThan(6);
  });
  it("reads R1-shaped override journal rows on state.status and appearance fields, and refuses them below format 6", async () => {
    const destination = await fixture();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [destination.campaignId]);
    const mara = randomUUID();
    const payload = (formatVersion: number): PortableCampaignCast => ({ formatVersion, revision: 2,
      characters: [{ id: mara, origin: { kind: "manual" }, firstObservedTurn: 0 }],
      events: [
        { id: randomUUID(), effectiveTurnNumber: 0, revision: 1, commands: [{ characterId: mara, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }] },
        { id: randomUUID(), effectiveTurnNumber: 1, revision: 2, commands: [
          { command: { kind: "override", characterId: mara, field: "state.status", value: "missing" } },
          { command: { kind: "override", characterId: mara, field: "appearance.eyes", value: "grey" } }] }
      ] });
    const maps = { turns: new Map<string, string>(), worlds: new Map<string, string>() };
    await expect(withTransaction(pool, client => importCampaignCast(client, destination, payload(5), maps))).rejects.toThrow();
    await withTransaction(pool, client => importCampaignCast(client, destination, payload(6), maps));
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const imported = (await repo.current(destination)).characters.find(person => person.name === "Mara")!;
    expect(imported.profile).toMatchObject({ "state.status": "missing", "appearance.eyes": "grey" });
    const detail = await repo.detail(destination, imported.id);
    expect(detail.overrides.map(item => item.field).sort()).toEqual(["appearance.eyes", "state.status"]);
    expect((await withTransaction(pool, client => exportCampaignCast(client, destination)))?.formatVersion).toBe(6);
    // The HTTP writer now accepts a State Edit on a tracked-only field.
    const edited = await repo.edit(destination, imported.id, { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary,
      expectedCharacterRevision: detail.character.revision, idempotencyKey: "r0-status-edit", setOverrides: { "state.status": "dead" } });
    expect(edited.character.profile["state.status"]).toBe("dead");
  });
  it("a campaign with a Starting Character State Edit or a status override exports cast archive v6 and re-imports to the same projection", async () => {
    const source = await fixture(), destination = await fixture();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await repo.current(source);
    const hero = initial.characters.find(person => person.origin.kind === "protagonist")!;
    const edited = await repo.edit(source, hero.id, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      expectedCharacterRevision: hero.revision, idempotencyKey: randomUUID(), setOverrides: { "state.location": "the harbor", "state.status": "missing" } });
    const created = await repo.create(source, { expectedCastRevision: edited.revision, expectedBoundary: edited.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const mara = await repo.edit(source, created.character.id, { expectedCastRevision: created.revision, expectedBoundary: created.boundary,
      expectedCharacterRevision: created.character.revision, idempotencyKey: randomUUID(), setOverrides: { "state.status": "dead", "appearance.hair": "red" } });
    const archive = (await withTransaction(pool, client => exportCampaignCast(client, source)))!;
    expect(archive.formatVersion).toBe(6);
    await withTransaction(pool, client => importCampaignCast(client, destination, archive, { turns: new Map(), worlds: new Map() }));
    const restored = await repo.current(destination);
    const project = (people: { name: string; origin: { kind: string }; profile: Record<string, string> }[]) =>
      people.filter(person => person.origin.kind === "protagonist" || person.name === "Mara").map(person => ({ kind: person.origin.kind, name: person.name, profile: person.profile }))
        .sort((a, b) => a.kind.localeCompare(b.kind));
    expect(project(restored.characters)).toEqual(project((await repo.current(source)).characters));
    const restoredHero = restored.characters.find(person => person.origin.kind === "protagonist")!;
    expect(restoredHero.profile).toMatchObject({ "state.location": "the harbor", "state.status": "missing" });
    expect(mara.character.profile).toMatchObject({ "state.status": "dead", "appearance.hair": "red" });
    expect((await withTransaction(pool, client => exportCampaignCast(client, destination)))!.formatVersion).toBe(6);
  });
  it("keeps a legacy protagonist observe on a v5 field exporting as format 5", async () => {
    const destination = await fixture(), turnId = randomUUID();
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [destination.campaignId]);
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,1,'Mara arrives.')", [turnId, ownerUserId, destination.campaignId]);
    const mara = randomUUID(), pov = randomUUID(), roleObservation = randomUUID(), retraction = randomUUID();
    const evidence = { kind: "turn" as const, turnId, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara arrives."), paragraphId: "p1", quote: "Mara arrives." };
    const observe = (observationId: string, characterId: string, field: "story.role" | "story.background", value: string) => ({ observationId,
      command: { kind: "observe" as const, characterId, field, value, mode: "fact" as const, speakerCharacterId: null, evidence, supersedesObservationId: null } });
    const payload: PortableCampaignCast = { formatVersion: 5, revision: 4,
      characters: [{ id: mara, origin: { kind: "manual" }, firstObservedTurn: 0 }, { id: pov, origin: { kind: "protagonist", selectedCharacterId: null }, firstObservedTurn: 0 }],
      events: [
        { id: randomUUID(), effectiveTurnNumber: 0, revision: 1, commands: [{ characterId: mara, command: { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } } }] },
        { id: randomUUID(), effectiveTurnNumber: 1, revision: 2, commands: [observe(roleObservation, mara, "story.role", "guide")] },
        { id: randomUUID(), effectiveTurnNumber: 1, revision: 3, commands: [observe(randomUUID(), pov, "story.background", "orphan")] },
        { id: retraction, effectiveTurnNumber: 1, revision: 4, commands: [{ command: { kind: "retract_observation", characterId: mara, observationId: roleObservation } }] }
      ] };
    await withTransaction(pool, client => importCampaignCast(client, destination, payload, { turns: new Map([[turnId, turnId]]), worlds: new Map<string, string>() }));
    expect((await withTransaction(pool, client => exportCampaignCast(client, destination)))?.formatVersion).toBe(5);
  });
});
