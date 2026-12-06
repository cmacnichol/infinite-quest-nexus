import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { createPostgresCampaignAuthorityAdapters } from "../../packages/database/src/campaign-state-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { canonicalArchiveJson } from "../../packages/contracts/src/archives.js";
import { SYSTEM_ARCHIVE_DOMAINS, type SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignCreateSchema } from "../../packages/contracts/src/world-library.js";
import { campaignTransferPreviewRequestSchema, campaignTransferCommitRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { importLegacyStory, branchCampaign, previewCampaignWorldTransfer, transferCampaignWorld, listCampaigns, createCampaign, updateCampaign } from "../helpers/memory-aware-services.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { sha256 } from "../../packages/domain/src/text.js";

type Matching = { matching: string | null; rules: string[] };

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign matching setting and Non-character rules", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const SET: Matching = { matching: "strict", rules: ["The Manager", "old guard"] };
  const SET_COLUMNS = { character_matching: "strict", non_character_rules: ["The Manager", "old guard"] };
  const DEFAULT_COLUMNS = { character_matching: null, non_character_rules: [] };
  const columns = async (database: DatabasePool, campaignId: string) => (await database.query(
    "SELECT character_matching,non_character_rules FROM campaigns WHERE id=$1", [campaignId])).rows[0];
  async function fixture(settings?: Matching, tracking?: string) {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Matching settings ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "matching.story", story }));
    if (settings) await pool.query("UPDATE campaigns SET character_matching=$2,non_character_rules=$3::jsonb WHERE id=$1",
      [imported.campaignId, settings.matching, JSON.stringify(settings.rules)]);
    if (tracking) await pool.query("UPDATE campaigns SET character_tracking=$2 WHERE id=$1", [imported.campaignId, tracking]);
    return { scope: { ownerUserId, campaignId: imported.campaignId }, imported };
  }
  async function archive(settings?: Matching, tracking?: string) {
    const { scope, imported } = await fixture(settings, tracking);
    const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(snapshot)));
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restore = (candidate: unknown) => withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { archiveFormat: "manifest_v1", sourceName: "matching.zip", ...(candidate as object) }
    }));
    return { scope, snapshot, payload, restore };
  }
  async function systemRecords() {
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    return records;
  }
  const campaignRecord = (records: SystemRecordEnvelope[], campaignId: string) =>
    records.find(record => record.domain === "campaigns" && record.sourceId === campaignId)!.record as { characterSettings?: Record<string, unknown> };

  it("sync and the campaign list return matching settings", async () => {
    const adapters = createPostgresCampaignAuthorityAdapters(pool, { memory: memoryGeneration(pool) } as never);
    const sync = async (scope: { ownerUserId: string; campaignId: string }) =>
      (await adapters.transaction.read(transaction => adapters.sync.readCampaignSyncSnapshot(transaction, scope))).projection;
    const stored = await fixture(SET);
    const unset = await fixture();
    const list = await listCampaigns(pool);
    expect(list.find(candidate => candidate.id === stored.scope.campaignId))
      .toMatchObject({ characterMatching: "strict", nonCharacterRules: ["The Manager", "old guard"] });
    expect(list.find(candidate => candidate.id === unset.scope.campaignId)).toMatchObject({ characterMatching: null, nonCharacterRules: [] });
    expect(await sync(stored.scope)).toMatchObject({ characterMatching: "strict", nonCharacterRules: ["The Manager", "old guard"] });
    expect(await sync(unset.scope)).toMatchObject({ characterMatching: null, nonCharacterRules: [] });
  });

  it("a new campaign stores Automatic when confident", async () => {
    const { imported } = await fixture();
    const create = async (extra: { characterMatching?: "confident_v3" | "strict" }) => (await createCampaign(pool, campaignCreateSchema.parse({
      worldVersionId: imported.worldVersionId, title: "Matching create", ...extra }))).id;
    expect(await columns(pool, await create({}))).toEqual({ ...DEFAULT_COLUMNS, character_matching: "confident_v3" });
    expect(await columns(pool, await create({ characterMatching: "strict" }))).toEqual({ ...DEFAULT_COLUMNS, character_matching: "strict" });
  });

  it("update changes only the named setting and an unrelated update keeps it", async () => {
    const { scope } = await fixture();
    const matching = async () => (await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId)!.characterMatching;
    await updateCampaign(pool, scope.campaignId, { title: "Renamed" });
    expect(await matching()).toBeNull();
    await updateCampaign(pool, scope.campaignId, { characterMatching: "strict" });
    expect(await matching()).toBe("strict");
    await updateCampaign(pool, scope.campaignId, { characterTracking: "track" });
    expect(await matching()).toBe("strict");
    await updateCampaign(pool, scope.campaignId, { characterMatching: "confident_v3" });
    expect(await columns(pool, scope.campaignId)).toEqual({ ...DEFAULT_COLUMNS, character_matching: "confident_v3" });
  });

  it("branch and transfer copy matching settings", async () => {
    const { scope } = await fixture(SET);
    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: 0, title: "Matching branch" });
    expect(await columns(pool, branch.id)).toEqual(SET_COLUMNS);
    const legacy = await fixture();
    expect(await columns(pool, (await branchCampaign(pool, legacy.scope.campaignId, { targetTurnNumber: 0, title: "Default branch" })).id)).toEqual(DEFAULT_COLUMNS);
    const destination = await fixture();
    const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [destination.scope.campaignId])).rows[0].world_version_id;
    const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: version });
    const preview = await previewCampaignWorldTransfer(pool, scope.campaignId, request);
    const transfer = await transferCampaignWorld(pool, scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
    expect(await columns(pool, transfer.targetCampaignId)).toEqual(SET_COLUMNS);
  });

  it("round-trips matching settings through Campaign Archive and System Archive", async () => {
    const { scope, payload, restore } = await archive(SET);
    expect(payload.campaign.formatVersion).toBe(7);
    expect(payload.campaign.settings).toMatchObject({ characterMatching: "strict", nonCharacterRules: ["The Manager", "old guard"] });
    expect(Object.hasOwn(payload.campaign.settings, "characterTracking")).toBe(false);
    const restored = await restore(payload);
    expect(await columns(pool, restored.campaignId!)).toEqual(SET_COLUMNS);
    const legacy = (await pool.query("SELECT legacy_settings FROM campaigns WHERE id=$1", [restored.campaignId])).rows[0].legacy_settings;
    expect(Object.keys(legacy)).not.toEqual(expect.arrayContaining(["characterMatching"]));
    expect(Object.keys(legacy)).not.toEqual(expect.arrayContaining(["nonCharacterRules"]));

    // An older declaration carrying the keys is refused with the character tracking version code.
    await expect(restore({ ...payload, campaign: { ...payload.campaign, formatVersion: 6 } })).rejects.toThrow("campaign_archive_character_tracking_version_invalid");
    const duplicate = structuredClone(payload);
    duplicate.campaign.settings.nonCharacterRules = ["The Manager", "manager"];
    await expect(restore(duplicate)).rejects.toThrow("portable_import_payload_invalid");

    const records = await systemRecords();
    expect(campaignRecord(records, scope.campaignId).characterSettings).toEqual({ characterTracking: null, autoFleshOutNewCharacters: false,
      autoPhotoNewCharacters: false, characterMatching: "strict", nonCharacterRules: ["The Manager", "old guard"] });
    const databaseName = `matching_settings_${randomUUID().replaceAll("-", "")}`;
    await pool.query(`CREATE DATABASE ${databaseName}`);
    const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
    const destination = createDatabasePool(url.toString(), 4);
    try {
      await migrateDatabase(destination, resolve("database/migrations"));
      const target = { ownerUserId: await initialOwnerId(destination) }, imports = createPostgresSystemArchiveImportRepository(destination);
      await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async transaction => {
        // Cast photos of other campaigns in the shared owner's export need their assets present.
        const photoAssets = records.flatMap(record => record.domain === "campaigns"
          ? ((record.record as { castPhotos?: { photos: { assetId: string }[] } }).castPhotos?.photos ?? []).map(photo => photo.assetId) : []);
        for (const id of new Set(photoAssets)) await transaction.database.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
          VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [id, target.ownerUserId, randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/restored-${id}.png`]);
        for (const domain of SYSTEM_ARCHIVE_DOMAINS) await transaction.insertLogicalDomains(records.filter(record => record.domain === domain));
      });
      expect(await columns(destination, scope.campaignId)).toEqual(SET_COLUMNS);
    } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
  }, 120_000);

  it("keeps payload version and settings unchanged when matching settings are default", async () => {
    const plain = await archive();
    expect(plain.payload.campaign.formatVersion).toBe(5);
    for (const key of ["characterMatching", "nonCharacterRules"]) expect(Object.hasOwn(plain.payload.campaign.settings, key)).toBe(false);
    // The stored defaults leave the bytes as they were before the columns existed.
    const { character_matching: _matching, non_character_rules: _rules, ...withoutColumns } = plain.snapshot.campaign;
    expect(canonicalArchiveJson(campaignArchivePayloads({ ...plain.snapshot, campaign: withoutColumns as typeof plain.snapshot.campaign }).campaign))
      .toBe(canonicalArchiveJson(campaignArchivePayloads(plain.snapshot).campaign));
    expect(await columns(pool, (await plain.restore(plain.payload)).campaignId!)).toEqual(DEFAULT_COLUMNS);

    const tracked = await archive(undefined, "track");
    expect(tracked.payload.campaign.formatVersion).toBe(6);
    expect(Object.keys(tracked.payload.campaign.settings)).not.toEqual(expect.arrayContaining(["characterMatching"]));

    const records = await systemRecords();
    expect(Object.hasOwn(campaignRecord(records, plain.scope.campaignId), "characterSettings")).toBe(false);
    expect(campaignRecord(records, tracked.scope.campaignId).characterSettings)
      .toEqual({ characterTracking: "track", autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false });
  }, 120_000);
});
