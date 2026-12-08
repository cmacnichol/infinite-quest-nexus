import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { CastScope } from "../../packages/contracts/src/campaign-cast.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { SYSTEM_ARCHIVE_DOMAINS, type SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { campaignCharacterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { exportCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { readStartingProfile } from "../../packages/database/src/starting-profile-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { branchCampaign, importLegacyStory, previewCampaignWorldTransfer, transferCampaignWorld, updateCampaignCharacterProfile } from "../helpers/memory-aware-services.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Starting Character profile portability", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const person = (name: string, role = "courier") => campaignCharacterProfileSchema.parse({ name, profile: { story: { role } } });
  type Source = { scope: CastScope; campaignId: string; worldId: string; worldVersionId: string; activeTurn: number };
  /** A campaign whose profile was saved `edits` times, through the one writer. With none, it has no stored profile. */
  async function campaign(edits = 0): Promise<Source> {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Starting profile portability ${randomUUID()}`;
    const { campaignId, worldId, worldVersionId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "portability.story", story }));
    await pool.query("DELETE FROM campaign_character_profile_edits WHERE campaign_id=$1", [campaignId]);
    await pool.query("DELETE FROM campaign_cast_events WHERE campaign_id=$1", [campaignId]);
    await pool.query("UPDATE campaigns SET character_profile=NULL,character_profile_revision=0 WHERE id=$1", [campaignId]);
    for (let revision = 0; revision < edits; revision++)
      await updateCampaignCharacterProfile(pool, campaignId, { ...person(`Edit ${revision + 1}`), expectedRevision: revision, editSource: "manual" });
    const activeTurn = (await pool.query("SELECT active_turn_number AS n FROM campaigns WHERE id=$1", [campaignId])).rows[0].n as number;
    return { scope: { ownerUserId, campaignId }, campaignId, worldId, worldVersionId, activeTurn };
  }
  /** Everything the profile's authority consists of, without ids. */
  const authority = async (database: DatabasePool, campaignId: string) => ({
    row: (await database.query("SELECT character_profile->>'name' AS name,character_profile_revision AS revision FROM campaigns WHERE id=$1", [campaignId])).rows[0],
    journal: (await database.query(`SELECT item->'command'->'campaignProfile'->>'name' AS name,(item->'command'->>'profileRevision')::int AS revision,
        item->'command'->>'editSource' AS source,e.effective_turn_number AS turn
      FROM campaign_cast_events e CROSS JOIN LATERAL jsonb_array_elements(e.payload) item
      WHERE e.campaign_id=$1 AND item->'command'->>'kind'='set_starting_profile' ORDER BY e.sequence`, [campaignId])).rows,
    history: (await database.query("SELECT next_profile->>'name' AS name,revision,edit_source AS source FROM campaign_character_profile_edits WHERE campaign_id=$1 ORDER BY revision", [campaignId])).rows
  });
  const inheritedAuthority = { row: { name: null, revision: 0 }, journal: [], history: [] };
  const importedAuthority = (edits: number) => ({ row: { name: `Edit ${edits}`, revision: edits },
    journal: [{ name: `Edit ${edits}`, revision: edits, source: "manual", turn: 0 }],
    history: Array.from({ length: edits }, (_, index) => ({ name: `Edit ${index + 1}`, revision: index + 1, source: "manual" })) });
  const copiedAuthority = (name: string, source: string) => ({ row: { name, revision: 1 }, journal: [{ name, revision: 1, source, turn: 0 }], history: [{ name, revision: 1, source }] });
  const startingName = async (database: DatabasePool, scope: CastScope) =>
    (await createPostgresCampaignCastRepository(database).current(scope)).characters.find(item => item.origin.kind === "protagonist")?.name;

  const campaignArchive = async (source: Source) => JSON.parse(JSON.stringify(campaignArchivePayloads(await loadCampaignArchiveExportSnapshot(pool, ownerUserId, source.campaignId))));
  async function importArchive(source: Source, payload: Record<string, unknown>) {
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, { owner: { ownerUserId },
      destination: { kind: "existing_world_version", worldId: source.worldId, worldVersionId: source.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [], payload: { archiveFormat: "manifest_v1", sourceName: "profile.zip", ...payload } }));
    return (restored as { campaignId: string }).campaignId;
  }
  async function systemRecords() {
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    return records;
  }
  async function withSystemRestore(records: SystemRecordEnvelope[], check: (database: DatabasePool, owner: string) => Promise<void>) {
    const name = `starting_profile_${randomUUID().replaceAll("-", "")}`, url = new URL(process.env.TEST_DATABASE_URL!);
    url.pathname = `/${name}`;
    await pool.query(`CREATE DATABASE ${name}`);
    const database = createDatabasePool(url.toString(), 4);
    try {
      await migrateDatabase(database, resolve("database/migrations"));
      const target = { ownerUserId: await initialOwnerId(database) }, imports = createPostgresSystemArchiveImportRepository(database);
      await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async transaction => { await transaction.insertLogicalDomains(records); });
      await check(database, target.ownerUserId);
    } finally { await database.end(); await pool.query(`DROP DATABASE ${name}`); }
  }
  async function copyOf(operation: "branch" | "transfer", source: Source) {
    if (operation === "branch") return (await branchCampaign(pool, source.campaignId, { targetTurnNumber: source.activeTurn, title: "Portability branch" })).id;
    const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: (await campaign()).worldVersionId });
    const preview = await previewCampaignWorldTransfer(pool, source.campaignId, request);
    return (await transferCampaignWorld(pool, source.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }))).targetCampaignId;
  }

  it("a Campaign Archive keeps the profile, revision and history", async () => {
    const source = await campaign(7), campaignId = await importArchive(source, await campaignArchive(source));
    expect(await authority(pool, campaignId)).toEqual(importedAuthority(7));
    expect(await startingName(pool, { ownerUserId, campaignId })).toBe("Edit 7");
    // The next edit continues from the imported number.
    await updateCampaignCharacterProfile(pool, campaignId, { ...person("After import"), expectedRevision: 7, editSource: "manual" });
    expect(await withTransaction(pool, client => readStartingProfile(client, { ownerUserId, campaignId }))).toMatchObject({ revision: 8, stored: { name: "After import" } });
  });

  it("a System Archive keeps the profile, revision and history, also for an inherited profile and a branch", async () => {
    const edited = await campaign(3), inherited = await campaign(), branchId = await copyOf("branch", edited);
    await withSystemRestore(await systemRecords(), async (database, owner) => {
      expect(await authority(database, edited.campaignId)).toEqual(importedAuthority(3));
      expect(await startingName(database, { ownerUserId: owner, campaignId: edited.campaignId })).toBe("Edit 3");
      expect(await authority(database, inherited.campaignId)).toEqual(inheritedAuthority);
      expect(await authority(database, branchId)).toEqual(copiedAuthority("Edit 3", "branch"));
    });
  }, 60_000);

  it.each(["branch", "transfer"] as const)("a %s keeps the profile and restarts at revision 1 with one edit record", async operation => {
    const campaignId = await copyOf(operation, await campaign(7));
    expect(await authority(pool, campaignId)).toEqual(copiedAuthority("Edit 7", operation));
    expect(await startingName(pool, { ownerUserId, campaignId })).toBe("Edit 7");
  });

  it("a branch of a campaign at revision 7 shows an edit made afterwards on the column only, as an older release makes it", async () => {
    const campaignId = await copyOf("branch", await campaign(7));
    await pool.query("UPDATE campaigns SET character_profile=$2,character_profile_revision=2 WHERE id=$1", [campaignId, JSON.stringify(person("Edited by 9a"))]);
    expect(await withTransaction(pool, client => readStartingProfile(client, { ownerUserId, campaignId }))).toMatchObject({ revision: 2, stored: { name: "Edited by 9a" } });
    expect(await startingName(pool, { ownerUserId, campaignId })).toBe("Edited by 9a");
  });

  it("an archive without a cast block gets its profile in the journal", async () => {
    const source = await campaign(2), payload = await campaignArchive(source);
    delete payload.campaign.archiveRecords.cast;
    expect(await authority(pool, await importArchive(source, payload))).toEqual(importedAuthority(2));
    const records = await systemRecords();
    for (const record of records) if (record.domain === "campaigns") delete (record.record as { cast?: unknown }).cast;
    await withSystemRestore(records, async database => { expect(await authority(database, source.campaignId)).toEqual(importedAuthority(2)); });
  }, 60_000);

  it("a campaign with an inherited profile stays inherited", async () => {
    const source = await campaign();
    for (const campaignId of [await importArchive(source, await campaignArchive(source)), await copyOf("branch", source), await copyOf("transfer", source)])
      expect(await authority(pool, campaignId)).toEqual(inheritedAuthority);
  });

  it("the cast block has format 7 or lower, no new command, and the shape release 9a reads", async () => {
    // Generated from release 9a's portableCampaignCastSchema.
    const released = new Ajv2020({ strict: false, validateFormats: false }).compile(JSON.parse(await readFile(resolve("tests/fixtures/starting-profile/cast-archive-9a.schema.json"), "utf8")));
    const source = await campaign(2), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    // The campaign record carries the profile, so there are no events to export yet.
    expect((await withTransaction(pool, client => exportCampaignCast(client, source.scope)))?.events ?? []).toEqual([]);
    const cast = await repo.current(source.scope), starting = cast.characters.find(item => item.origin.kind === "protagonist")!;
    await repo.editStartingProfile!(source.scope, starting.id, { ...person("Combined"), expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID(),
      expectedProfileRevision: 2, editSource: "manual", situation: [{ action: "set", field: "state.location", value: "Harbor" }] });
    const block = (await withTransaction(pool, client => exportCampaignCast(client, source.scope)))!;
    expect(block.formatVersion).toBeLessThanOrEqual(7);
    expect(block.events.flatMap(event => event.commands).map(item => item.command.kind)).toEqual(["override"]);
    expect(JSON.stringify(block)).not.toContain("set_starting_profile");
    released(JSON.parse(JSON.stringify(block)));
    expect(released.errors ?? []).toEqual([]);
    expect(released({ ...block, newField: true })).toBe(false);
    const campaignId = await importArchive(source, await campaignArchive(source));
    expect((await repo.current({ ownerUserId, campaignId })).characters.find(item => item.origin.kind === "protagonist")).toMatchObject({ name: "Combined", profile: { "state.location": "Harbor" } });
  });

  it("an archive from before this phase imports into the journal", async () => {
    const source = await campaign(), profile = JSON.stringify(person("Edit 1"));
    // The profile is on the campaign row only, as every earlier release wrote it.
    await pool.query("UPDATE campaigns SET character_profile=$2,character_profile_revision=1 WHERE id=$1", [source.campaignId, profile]);
    await pool.query("INSERT INTO campaign_character_profile_edits(owner_user_id,campaign_id,revision,next_profile,edit_source) VALUES($1,$2,1,$3,'manual')", [ownerUserId, source.campaignId, profile]);
    expect(await authority(pool, await importArchive(source, await campaignArchive(source)))).toEqual(importedAuthority(1));
    await withSystemRestore(await systemRecords(), async database => { expect(await authority(database, source.campaignId)).toEqual(importedAuthority(1)); });
  }, 60_000);

  it("a legacy story with a stored profile imports into the journal", async () => {
    const source = await campaign(), story = { ...JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8")), turns: [] }, name = "From a story file";
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restored = await withTransaction(pool, client => mutations.commitLegacyStory(client, { owner: { ownerUserId },
      destination: { kind: "existing_world_version", worldId: source.worldId, worldVersionId: source.worldVersionId }, authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { sourceName: "profile.story", story, normalizedCampaign: { turns: [], campaignSeed: { title: "Legacy story", characterProfile: person(name), characterProfileRevision: 4 } } } } as never));
    expect(await authority(pool, (restored as { campaignId: string }).campaignId)).toEqual({ row: { name, revision: 4 },
      journal: [{ name, revision: 4, source: "imported", turn: 0 }], history: [{ name, revision: 4, source: "imported" }] });
  });

  it("two imports of one archive do not share ids", async () => {
    const source = await campaign(2), payload = await campaignArchive(source);
    const ids = async (campaignId: string) => (await pool.query(`SELECT e.id,e.payload->0->'command'->>'characterId' AS person,c.id AS own FROM campaign_cast_events e
      JOIN campaign_cast_characters c ON c.campaign_id=e.campaign_id AND c.origin->>'kind'='protagonist' WHERE e.campaign_id=$1`, [campaignId])).rows;
    const [first, second] = [await ids(await importArchive(source, payload)), await ids(await importArchive(source, payload))];
    for (const rows of [first, second]) { expect(rows).toHaveLength(1); expect(rows[0].person).toBe(rows[0].own); }
    expect(first[0].id).not.toBe(second[0].id);
    expect(first[0].person).not.toBe(second[0].person);
  });
});
