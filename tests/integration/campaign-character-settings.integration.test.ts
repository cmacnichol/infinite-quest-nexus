import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { createPostgresCampaignAuthorityAdapters } from "../../packages/database/src/campaign-state-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { createPostgresProviderRepositories } from "../../packages/database/src/provider-repository.js";
import { campaignUpdateSchema } from "../../packages/contracts/src/world-library.js";
import { SYSTEM_ARCHIVE_DOMAINS, type SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { campaignTransferPreviewRequestSchema, campaignTransferCommitRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { importLegacyStory, branchCampaign, previewCampaignWorldTransfer, transferCampaignWorld, listCampaigns, createCampaign, updateCampaign } from "../helpers/memory-aware-services.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { sha256 } from "../../packages/domain/src/text.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign character settings", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  const columns = async (campaignId: string) => (await pool.query(
    "SELECT character_tracking,auto_flesh_out_new_characters,auto_photo_new_characters FROM campaigns WHERE id=$1", [campaignId])).rows[0];
  async function fixture(settings?: { tracking: string | null; flesh: boolean; photo: boolean }) {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Character settings ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "settings.story", story }));
    if (settings) await pool.query("UPDATE campaigns SET character_tracking=$2,auto_flesh_out_new_characters=$3,auto_photo_new_characters=$4 WHERE id=$1",
      [imported.campaignId, settings.tracking, settings.flesh, settings.photo]);
    return { scope: { ownerUserId, campaignId: imported.campaignId }, imported };
  }
  const SET = { tracking: "track_and_use", flesh: true, photo: true };
  const SET_COLUMNS = { character_tracking: "track_and_use", auto_flesh_out_new_characters: true, auto_photo_new_characters: true };
  const DEFAULT_COLUMNS = { character_tracking: null, auto_flesh_out_new_characters: false, auto_photo_new_characters: true };

  async function archive(settings?: typeof SET, prepare?: (campaignId: string) => Promise<void>) {
    const { scope, imported } = await fixture(settings);
    await prepare?.(scope.campaignId);
    const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(snapshot)));
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restore = (candidate: unknown) => withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { archiveFormat: "manifest_v1", sourceName: "settings.zip", ...(candidate as object) }
    }));
    return { scope, payload, restore };
  }

  const trackingProvider = async (campaignId: string) => (await pool.query<{ id: string | null }>(
    "SELECT character_tracking_provider_profile_id AS id FROM campaigns WHERE id=$1", [campaignId])).rows[0]!.id;
  const profileIds: string[] = [];
  const profile = async (role = "text", enabled = true, type = "openai_compatible") => {
    const id = (await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model,enabled) VALUES ($1,$2,$5,$3,'http://fixture.invalid','fixture-model',$4) RETURNING id`,
      [ownerUserId, `Tracking ${randomUUID()}`, role, enabled, type])).rows[0]!.id;
    profileIds.push(id); return id;
  };
  // Other tests in this file resolve the owner's enabled text providers; leave none of these usable.
  afterEach(async () => {
    const ids = profileIds.splice(0);
    if (ids.length) await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=ANY($1::uuid[])", [ids]);
  });
  describe("tracking provider", () => {
    it.each(["openai", "openai_compatible", "openrouter"])("stores and clears a %s tracking provider, and the campaign list reads it", async type => {
      const { scope } = await fixture(), id = await profile("text", true, type);
      expect(await trackingProvider(scope.campaignId)).toBeNull();
      expect((await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId)).toMatchObject({ characterTrackingProviderProfileId: null });
      await updateCampaign(pool, scope.campaignId, { characterTrackingProviderProfileId: id });
      expect(await trackingProvider(scope.campaignId)).toBe(id);
      expect((await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId)).toMatchObject({ characterTrackingProviderProfileId: id });
      await updateCampaign(pool, scope.campaignId, { title: "Unrelated change" });
      expect(await trackingProvider(scope.campaignId)).toBe(id);
      await updateCampaign(pool, scope.campaignId, { characterTrackingProviderProfileId: null });
      expect(await trackingProvider(scope.campaignId)).toBeNull();
    });
    it("refuses unsupported tracking types, disabled profiles and non-text profiles", async () => {
      const { scope } = await fixture();
      for (const id of [await profile("image"), await profile("text", false), await profile("text", true, "lmstudio"), randomUUID()]) {
        await expect(updateCampaign(pool, scope.campaignId, { characterTrackingProviderProfileId: id })).rejects.toThrow();
        expect(await trackingProvider(scope.campaignId)).toBeNull();
      }
    });
    it("counts as a change on its own", () => {
      expect(campaignUpdateSchema.safeParse({ characterTrackingProviderProfileId: null }).success).toBe(true);
      expect(campaignUpdateSchema.safeParse({ characterTrackingProviderProfileId: "not-a-uuid" }).success).toBe(false);
    });
    it("branch and transfer copy the tracking provider", async () => {
      const { scope } = await fixture(), id = await profile();
      await updateCampaign(pool, scope.campaignId, { characterTrackingProviderProfileId: id });
      const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: 0, title: "Tracking provider branch" });
      expect(await trackingProvider(branch.id)).toBe(id);
      const destination = await fixture();
      const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [destination.scope.campaignId])).rows[0].world_version_id;
      const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: version });
      const preview = await previewCampaignWorldTransfer(pool, scope.campaignId, request);
      const transfer = await transferCampaignWorld(pool, scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
        expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
      expect(await trackingProvider(transfer.targetCampaignId)).toBe(id);
    });
    it("a Campaign Archive does not carry the tracking provider", async () => {
      const id = await profile();
      const { payload, restore } = await archive(SET, campaignId => updateCampaign(pool, campaignId, { characterTrackingProviderProfileId: id }).then(() => undefined));
      expect(JSON.stringify(payload)).not.toContain(id);
      const restored = await restore(payload);
      expect(await trackingProvider(restored.campaignId!)).toBeNull();
    });
    it("a System Archive carries the tracking provider and drops one whose profile is not restored", async () => {
      const kept = await fixture(), lost = await fixture(), plain = await fixture(SET), id = await profile(), missing = randomUUID();
      await updateCampaign(pool, kept.scope.campaignId, { characterTrackingProviderProfileId: id });
      await updateCampaign(pool, lost.scope.campaignId, { characterTrackingProviderProfileId: id });
      const records: SystemRecordEnvelope[] = [];
      await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
        for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
      });
      const exported = (campaignId: string) => records.find(record => record.domain === "campaigns" && record.sourceId === campaignId)!.record as { authority: object; characterSettings?: Record<string, unknown> };
      expect(exported(kept.scope.campaignId).characterSettings).toEqual({ characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: true, characterTrackingProviderProfileId: id });
      expect(exported(kept.scope.campaignId).authority).not.toHaveProperty("characterTrackingProviderProfileId");
      // A campaign without the setting keeps the record it had before the setting existed.
      expect(exported(plain.scope.campaignId).characterSettings).toEqual({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
      exported(lost.scope.campaignId).characterSettings!.characterTrackingProviderProfileId = missing;
      const databaseName = `char_settings_${randomUUID().replaceAll("-", "")}`;
      await pool.query(`CREATE DATABASE ${databaseName}`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
      const destination = createDatabasePool(url.toString(), 4);
      try {
        await migrateDatabase(destination, resolve("database/migrations"));
        const target = { ownerUserId: await initialOwnerId(destination) }, imports = createPostgresSystemArchiveImportRepository(destination);
        await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async transaction => {
          const photoAssets = records.flatMap(record => record.domain === "campaigns"
            ? ((record.record as { castPhotos?: { photos: { assetId: string }[] } }).castPhotos?.photos ?? []).map(photo => photo.assetId) : []);
          for (const assetId of new Set(photoAssets)) await transaction.database.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
            VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [assetId, target.ownerUserId, randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/restored-${assetId}.png`]);
          for (const domain of SYSTEM_ARCHIVE_DOMAINS) await transaction.insertLogicalDomains(records.filter(record => record.domain === domain));
        });
        const restored = async (campaignId: string) => (await destination.query("SELECT character_tracking_provider_profile_id AS id FROM campaigns WHERE id=$1", [campaignId])).rows[0].id;
        expect(await restored(kept.scope.campaignId)).toBe(id);
        expect(await restored(lost.scope.campaignId)).toBeNull();
        expect(await restored(plain.scope.campaignId)).toBeNull();
      } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
    }, 60_000);
    it("returns to the story provider when the profile is deleted", async () => {
      const { scope } = await fixture(), id = await profile();
      await updateCampaign(pool, scope.campaignId, { characterTrackingProviderProfileId: id });
      await withTransaction(pool, client => createPostgresProviderRepositories(client).profiles.deleteProfile({ ownerUserId, providerProfileId: id }));
      expect(await trackingProvider(scope.campaignId)).toBeNull();
    });
  });
  it("imported campaigns leave the settings at their defaults and new campaigns track and use characters", async () => {
    const { scope } = await fixture();
    expect(await columns(scope.campaignId)).toEqual(DEFAULT_COLUMNS);
    const campaign = (await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId)!;
    expect(campaign).toMatchObject({ characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: true });
    const created = await createCampaign(pool, { worldVersionId: (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].world_version_id,
      title: "Created settings", storyLengthProfile: "standard", storyContextBudgetTokens: 32_000, turnControlStyle: "flexible_action" } as never);
    expect(await columns((created as { id: string }).id)).toEqual({ ...DEFAULT_COLUMNS, character_tracking: "track_and_use" });
  });
  it("update sets off and the campaign summary reads off", async () => {
    const { scope } = await fixture(SET);
    const before = (await pool.query("SELECT updated_at FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].updated_at as Date;
    await updateCampaign(pool, scope.campaignId, { characterTracking: "off" });
    expect(await columns(scope.campaignId)).toEqual({ ...SET_COLUMNS, character_tracking: "off" });
    const after = (await pool.query("SELECT updated_at FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0].updated_at as Date;
    expect(after.getTime()).toBeGreaterThan(before.getTime());
    expect((await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId)).toMatchObject({ characterTracking: "off" });
  });
  it("an existing campaign with null stays null after an unrelated update", async () => {
    const { scope } = await fixture();
    await updateCampaign(pool, scope.campaignId, { title: "Renamed legacy campaign" });
    expect(await columns(scope.campaignId)).toEqual(DEFAULT_COLUMNS);
  });
  it("campaign list and sync snapshot read the stored settings", async () => {
    const { scope } = await fixture(SET);
    expect((await listCampaigns(pool)).find(candidate => candidate.id === scope.campaignId))
      .toMatchObject({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
    const adapters = createPostgresCampaignAuthorityAdapters(pool, { memory: memoryGeneration(pool) } as never);
    const snapshot = await adapters.transaction.read(transaction => adapters.sync.readCampaignSyncSnapshot(transaction, scope));
    expect(snapshot.projection).toMatchObject({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
  });
  it("branch and transfer copy the settings", async () => {
    const { scope } = await fixture(SET);
    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: 0, title: "Settings branch" });
    expect(await columns(branch.id)).toEqual(SET_COLUMNS);
    const destination = await fixture();
    const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [destination.scope.campaignId])).rows[0].world_version_id;
    const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: version });
    const preview = await previewCampaignWorldTransfer(pool, scope.campaignId, request);
    const transfer = await transferCampaignWorld(pool, scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
    expect(await columns(transfer.targetCampaignId)).toEqual(SET_COLUMNS);
  });
  it("branch and transfer keep a legacy null", async () => {
    const { scope } = await fixture();
    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: 0, title: "Legacy branch" });
    expect(await columns(branch.id)).toEqual(DEFAULT_COLUMNS);
  });

  it("export writes the settings and import with track_and_use preserves them", async () => {
    const { scope, payload, restore } = await archive(SET);
    expect(payload.campaign.settings).toMatchObject({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
    const restored = await restore(payload);
    expect(restored.campaignId).not.toBe(scope.campaignId);
    expect(await columns(restored.campaignId!)).toEqual(SET_COLUMNS);
    // The settings live in columns, not duplicated into the free-form legacy settings.
    const legacy = (await pool.query("SELECT legacy_settings FROM campaigns WHERE id=$1", [restored.campaignId])).rows[0].legacy_settings;
    expect(Object.keys(legacy)).not.toEqual(expect.arrayContaining(["characterTracking"]));
  });
  it("import without the settings yields the defaults", async () => {
    const { payload, restore } = await archive(SET);
    for (const key of ["characterTracking", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"]) delete payload.campaign.settings[key];
    expect(await columns((await restore(payload)).campaignId!)).toEqual(DEFAULT_COLUMNS);
  });
  it("a portrait setting that is off travels alone", async () => {
    const { payload, restore } = await archive({ tracking: null, flesh: false, photo: false } as never);
    expect(payload.campaign.settings).toMatchObject({ characterTracking: null, autoFleshOutNewCharacters: false, autoPhotoNewCharacters: false });
    expect(await columns((await restore(payload)).campaignId!)).toEqual({ ...DEFAULT_COLUMNS, auto_photo_new_characters: false });
  });
  it("import rejects characterTracking always", async () => {
    const { payload, restore } = await archive();
    payload.campaign.settings.characterTracking = "always";
    await expect(restore(payload)).rejects.toThrow();
  });

  it("exports omit the settings for a legacy campaign", async () => {
    const { payload } = await archive();
    for (const key of ["characterTracking", "autoFleshOutNewCharacters", "autoPhotoNewCharacters"]) expect(Object.hasOwn(payload.campaign.settings, key)).toBe(false);
    const { scope } = await fixture();
    let legacy: SystemRecordEnvelope | undefined;
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for await (const record of snapshot.streamDomain("campaigns")) if (record.sourceId === scope.campaignId) legacy = record;
    });
    expect(legacy).toBeDefined();
    expect(Object.hasOwn(legacy!.record as object, "characterSettings")).toBe(false);
  }, 60_000);
  it("system archive round-trips the settings", async () => {
    const { scope } = await fixture(SET);
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    const campaign = records.find(record => record.domain === "campaigns" && record.sourceId === scope.campaignId)!;
    expect((campaign.record as { characterSettings?: unknown }).characterSettings)
      .toEqual({ characterTracking: "track_and_use", autoFleshOutNewCharacters: true, autoPhotoNewCharacters: true });
    const databaseName = `char_settings_${randomUUID().replaceAll("-", "")}`;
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
      expect((await destination.query("SELECT character_tracking,auto_flesh_out_new_characters,auto_photo_new_characters FROM campaigns WHERE id=$1", [scope.campaignId])).rows[0]).toEqual(SET_COLUMNS);
    } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
  }, 60_000);
});
