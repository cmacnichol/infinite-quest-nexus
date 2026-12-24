import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { createPostgresSystemArchiveImportRepository } from "../../packages/database/src/system-archive-import-repository.js";
import { SYSTEM_ARCHIVE_DOMAINS, type SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { validateCampaignArchiveCastPhotos } from "../../packages/contracts/src/campaign-cast-photos.js";
import { importLegacyStory, branchCampaign, previewCampaignWorldTransfer, transferCampaignWorld } from "../helpers/memory-aware-services.js";
import { campaignTransferPreviewRequestSchema, campaignTransferCommitRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { exportCastPhotos, importCastPhotos, readCastPhotoHistory, readCastPhotos } from "../../packages/database/src/campaign-cast-photo-repository.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("campaign cast character photo links", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function fixture() {
    const story = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    story.world.title = `Cast photos ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "photos.story", story }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    return { scope, imported, repo };
  }
  const photosOf = (scope: { ownerUserId: string; campaignId: string }) => withTransaction(pool, client => readCastPhotos(client, scope));
  // PostgreSQL keeps microseconds; a round trip must not truncate them.
  const MICRO = "2026-08-25T12:34:56.123456Z";
  const setAtText = async (db: { query: DatabasePool["query"] }, campaignId: string) => (await db.query(
    `SELECT to_char(set_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS text FROM campaign_cast_character_photos WHERE campaign_id=$1`, [campaignId])).rows.map(row => row.text as string);
  const contentHash = () => randomUUID().replaceAll("-", "").padEnd(64, "0");
  async function insertAsset(id: string = randomUUID(), client: { query: DatabasePool["query"] } = pool) {
    const hash = contentHash();
    await client.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
      VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [id, ownerUserId, hash, `synthetic/${id}.png`]);
    return { id, hash };
  }
  async function setPhoto(scope: { campaignId: string }, characterId: string, assetId: string, source = "uploaded") {
    await pool.query("INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source) VALUES($1,$2,$3,$4,$5)",
      [ownerUserId, scope.campaignId, characterId, assetId, source]);
  }
  // An earlier link, superseded exactly when the current one was set (how an R4 writer replaces a photo).
  const EARLIER = "2026-08-20T08:00:00.654321Z";
  async function castWithPhoto(options: { history?: boolean } = {}) {
    const { scope, imported, repo } = await fixture();
    const initial = await repo.current(scope);
    const mara = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const asset = await insertAsset();
    await setPhoto(scope, mara.character.id, asset.id, "library");
    await pool.query("UPDATE campaign_cast_character_photos SET set_at=$2 WHERE campaign_id=$1", [scope.campaignId, MICRO]);
    const earlier = options.history ? await insertAsset() : undefined;
    if (earlier) await pool.query(`INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at,superseded_at)
      VALUES($1,$2,$3,$4,'uploaded',$5,$6)`, [ownerUserId, scope.campaignId, mara.character.id, earlier.id, EARLIER, MICRO]);
    return { scope, imported, repo, mara, asset, earlier };
  }

  it("round-trips representable precision and rejects finer instants before insertion", async () => {
    const { scope, repo } = await fixture();
    const initial = await repo.current(scope);
    const character = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Precision", aliases: [], profile: {} });
    const first = await insertAsset(), second = await insertAsset();
    const start = "2026-08-25T12:34:56.000001000Z", next = "2026-08-25T12:34:56.000002Z";
    const block = { formatVersion: 1, photos: [
      { characterId: character.character.id, assetId: first.id, source: "uploaded", setAt: start, supersededAt: next },
      { characterId: character.character.id, assetId: second.id, source: "library", setAt: next }
    ] };
    const maps = { characters: new Map([[character.character.id, character.character.id]]), assets: new Map([[first.id, first.id], [second.id, second.id]]) };
    const invalid = structuredClone(block);
    invalid.photos[0]!.setAt = "2026-08-25T12:34:56.0000001Z";
    await expect(withTransaction(pool, client => importCastPhotos(client, scope, invalid, maps))).rejects.toThrow();
    await withTransaction(pool, client => importCastPhotos(client, scope, block, maps));
    const exported = await withTransaction(pool, client => exportCastPhotos(client, scope));
    expect(exported?.photos.map(({ setAt }) => setAt)).toEqual(["2026-08-25T12:34:56.000001Z", "2026-08-25T12:34:56.000002Z"]);
  });

  it("projection exposes photo on castCharacter", async () => {
    const { scope, repo, mara, asset } = await castWithPhoto();
    const current = await repo.current(scope);
    expect(current.characters.find(person => person.id === mara.character.id)?.photo).toEqual({ assetId: asset.id, source: "library" });
    expect((await repo.detail(scope, mara.character.id)).character.photo).toEqual({ assetId: asset.id, source: "library" });
    // A write receipt is part of the journal and never carries the link.
    const edited = await repo.edit(scope, mara.character.id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      expectedCharacterRevision: mara.character.revision, idempotencyKey: randomUUID(), pinned: true });
    expect(edited.character.photo).toBeUndefined();
  });
  it("photo for a character absent from the projection is ignored", async () => {
    const { scope, repo, mara, asset } = await castWithPhoto();
    const ghost = randomUUID();
    await setPhoto(scope, ghost, asset.id);
    const current = await repo.current(scope);
    expect(current.characters.some(person => person.id === ghost)).toBe(false);
    expect(current.characters.find(person => person.id === mara.character.id)?.photo?.assetId).toBe(asset.id);
    expect((await photosOf(scope)).length).toBe(2);
  });
  it("reads the current link and lists history; the database refuses a second current link", async () => {
    const { scope, repo, mara, asset, earlier } = await castWithPhoto({ history: true });
    expect((await repo.current(scope)).characters.find(person => person.id === mara.character.id)?.photo).toEqual({ assetId: asset.id, source: "library" });
    expect(await photosOf(scope)).toEqual([{ characterId: mara.character.id, assetId: asset.id, source: "library", setAt: MICRO }]);
    expect(await withTransaction(pool, client => readCastPhotoHistory(client, scope, mara.character.id))).toEqual([
      { characterId: mara.character.id, assetId: earlier!.id, source: "uploaded", setAt: EARLIER, supersededAt: MICRO },
      { characterId: mara.character.id, assetId: asset.id, source: "library", setAt: MICRO }]);
    await expect(setPhoto(scope, mara.character.id, earlier!.id)).rejects.toThrow(/campaign_cast_character_photos_current_idx/u);
  });
  it("branch and campaign archive carry photo history; an archive with two current links is refused", async () => {
    const { scope, imported, repo, mara, asset, earlier } = await castWithPhoto({ history: true });
    const history = (campaignId: string) => withTransaction(pool, client => readCastPhotoHistory(client, { ownerUserId, campaignId }));
    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: mara.boundary.turnNumber, title: "Photo history branch" });
    const branched = (await repo.current({ ownerUserId, campaignId: branch.id })).characters.find(person => person.name === "Mara")!;
    expect((await history(branch.id)).map(({ characterId, ...link }) => [characterId, link])).toEqual([
      [branched.id, { assetId: earlier!.id, source: "uploaded", setAt: EARLIER, supersededAt: MICRO }],
      [branched.id, { assetId: asset.id, source: "library", setAt: MICRO }]]);
    const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(snapshot)));
    expect(payload.campaign.archiveRecords.castPhotos.photos).toEqual([
      { characterId: mara.character.id, assetId: earlier!.id, source: "uploaded", setAt: EARLIER, supersededAt: MICRO },
      { characterId: mara.character.id, assetId: asset.id, source: "library", setAt: MICRO }]);
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const published = await Promise.all([earlier!.id, asset.id].map(async id => {
      const record = snapshot.assets.records.find(candidate => candidate.sourceAssetId === id)!;
      const restored = await insertAsset();
      return { restored: restored.id, entry: { sourceAssetIds: [id], records: [{ ...record, archivePath: undefined }], result: { assetId: restored.id,
        contentHash: record.contentHash, byteLength: record.byteLength, mimeType: record.mimeType } } };
    }));
    const restore = (archive: unknown) => withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: published.map(item => item.entry) as never,
      payload: { archiveFormat: "manifest_v1", sourceName: "photos.zip", ...(archive as object) }
    }));
    expect(payload.campaign.formatVersion).toBe(6);
    const olderDeclaration = structuredClone(payload);
    olderDeclaration.campaign.formatVersion = 5;
    await expect(restore(olderDeclaration)).rejects.toThrow("campaign_archive_character_tracking_version_invalid");
    const twoCurrent = structuredClone(payload);
    delete twoCurrent.campaign.archiveRecords.castPhotos.photos[0].supersededAt;
    await expect(restore(twoCurrent)).rejects.toThrow();
    const restored = await restore(payload);
    const copied = (await repo.current({ ownerUserId, campaignId: restored.campaignId! })).characters.find(person => person.name === "Mara")!;
    expect(copied.photo).toEqual({ assetId: published[1]!.restored, source: "library" });
    expect((await history(restored.campaignId!)).map(({ characterId, ...link }) => [characterId, link])).toEqual([
      [copied.id, { assetId: published[0]!.restored, source: "uploaded", setAt: EARLIER, supersededAt: MICRO }],
      [copied.id, { assetId: published[1]!.restored, source: "library", setAt: MICRO }]]);
  });
  it("characters without a photo keep today's shape", async () => {
    const { scope, repo } = await fixture();
    const initial = await repo.current(scope);
    const lone = await repo.create(scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Lone", aliases: [], profile: {} });
    expect("photo" in (await repo.current(scope)).characters.find(person => person.id === lone.character.id)!).toBe(false);
  });

  it("branch copies photos for copied characters only", async () => {
    const { scope, repo, mara, asset } = await castWithPhoto();
    const later = mara.boundary.turnNumber + 1;
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,'Mary arrives.')", [randomUUID(), ownerUserId, scope.campaignId, later]);
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [scope.campaignId, later]);
    const now = await repo.current(scope);
    const mary = await repo.create(scope, { expectedCastRevision: now.revision, expectedBoundary: now.boundary, idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: {} });
    await setPhoto(scope, mary.character.id, (await insertAsset()).id);
    const branch = await branchCampaign(pool, scope.campaignId, { targetTurnNumber: mara.boundary.turnNumber, title: "Photo branch" });
    const branched = await repo.current({ ownerUserId, campaignId: branch.id });
    expect(branched.characters.some(person => person.name === "Mary")).toBe(false);
    const copied = branched.characters.find(person => person.name === "Mara")!;
    expect(copied.id).not.toBe(mara.character.id);
    expect(copied.photo).toEqual({ assetId: asset.id, source: "library" });
    const rows = await photosOf({ ownerUserId, campaignId: branch.id });
    expect(rows.map(row => row.characterId)).toEqual([copied.id]);
    expect((await photosOf(scope)).length).toBe(2);
  });
  it("transfer copies photos with remapped characters", async () => {
    const { scope, repo, mara, asset } = await castWithPhoto();
    const destination = await fixture();
    const version = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [destination.scope.campaignId])).rows[0].world_version_id;
    const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: version });
    const preview = await previewCampaignWorldTransfer(pool, scope.campaignId, request);
    const transfer = await transferCampaignWorld(pool, scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(),
      expectedActiveTurnNumber: preview.expectedActiveTurnNumber, expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
    const copied = (await repo.current({ ownerUserId, campaignId: transfer.targetCampaignId })).characters.find(person => person.name === "Mara")!;
    expect(copied.id).not.toBe(mara.character.id);
    expect(copied.photo).toEqual({ assetId: asset.id, source: "library" });
  });

  async function photoArchive() {
    const { scope, imported, repo, mara, asset } = await castWithPhoto();
    const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId);
    const payload = JSON.parse(JSON.stringify(campaignArchivePayloads(snapshot)));
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    const restore = (archive: unknown, publishedAssets: unknown[]) => withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "existing_world_version", worldId: imported.worldId, worldVersionId: imported.worldVersionId },
      authorityFingerprint: sha256(randomUUID()), publishedAssets: publishedAssets as never,
      payload: { archiveFormat: "manifest_v1", sourceName: "photos.zip", ...(archive as object) }
    }));
    return { scope, repo, mara, asset, snapshot, payload, restore };
  }
  it("campaign archive round-trips photos with remapped character and asset ids", async () => {
    const { repo, mara, asset, snapshot, payload, restore } = await photoArchive();
    expect(payload.campaign.archiveRecords.castPhotos).toEqual({ formatVersion: 1,
      photos: [{ characterId: mara.character.id, assetId: asset.id, source: "library", setAt: MICRO }] });
    const record = snapshot.assets.records.find(candidate => candidate.sourceAssetId === asset.id);
    expect(record?.bindings).toContainEqual({ role: "campaign_asset", campaignId: payload.campaign.campaign.sourceCampaignId });
    const restoredAsset = await insertAsset();
    const published = { sourceAssetIds: [asset.id], records: [{ ...record!, archivePath: undefined }], result: { assetId: restoredAsset.id, contentHash: record!.contentHash,
      byteLength: record!.byteLength, mimeType: record!.mimeType } };
    const restored = await restore(payload, [published]);
    const copied = (await repo.current({ ownerUserId, campaignId: restored.campaignId! })).characters.find(person => person.name === "Mara")!;
    expect(copied.id).not.toBe(mara.character.id);
    expect(copied.photo).toEqual({ assetId: restoredAsset.id, source: "library" });
    expect(await setAtText(pool, restored.campaignId!)).toEqual([MICRO]);
    expect((await photosOf({ ownerUserId, campaignId: restored.campaignId! })).map(row => row.characterId)).toEqual([copied.id]);
  });
  it("archive photo referencing an asset missing from assets.json is rejected", async () => {
    const { payload, restore } = await photoArchive();
    const characterIds = new Set<string>(payload.campaign.archiveRecords.cast.characters.map((person: { id: string }) => person.id));
    expect(() => validateCampaignArchiveCastPhotos(payload.campaign.archiveRecords.castPhotos, characterIds, new Set())).toThrow("cast_photos_reference_invalid");
    await expect(restore(payload, [])).rejects.toThrow("cast_photos_reference_invalid");
  });
  it("archive photo with an unsupported version fails explicitly and an old archive imports unchanged", async () => {
    const { payload, restore, repo } = await photoArchive();
    const newer = structuredClone(payload);
    newer.campaign.archiveRecords.castPhotos.formatVersion = 2;
    await expect(restore(newer, [])).rejects.toThrow("cast_photos_version_unsupported");
    delete payload.campaign.archiveRecords.castPhotos;
    const restored = await restore(payload, []);
    const copied = (await repo.current({ ownerUserId, campaignId: restored.campaignId! })).characters.find(person => person.name === "Mara")!;
    expect("photo" in copied).toBe(false);
  });
  it("campaign archive import strips world photoAssetId from world content and the character snapshot (R7)", async () => {
    const { payload } = await photoArchive();
    const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
    delete payload.campaign.archiveRecords.castPhotos;
    payload.world.content.world.title = `Photo world ${randomUUID()}`;
    payload.world.content.playableCharacters = payload.world.content.playableCharacters.map((character: object) => ({ ...character, photoAssetId: randomUUID() }));
    expect(payload.campaign.campaign.characterSnapshot).toBeTruthy();
    payload.campaign.campaign.characterSnapshot.photoAssetId = randomUUID();
    const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, {
      owner: { ownerUserId }, destination: { kind: "embedded" }, authorityFingerprint: sha256(randomUUID()), publishedAssets: [],
      payload: { archiveFormat: "manifest_v1", sourceName: "photos.zip", ...payload,
        embeddedWorldImportRequest: { sourceName: "photos.zip", worldExport: { format: "infinite-quest-world", formatVersion: 1,
          title: payload.world.content.world.title, content: payload.world.content } } }
    } as never));
    const stored = (await pool.query(`SELECT c.character_snapshot, wv.content FROM campaigns c JOIN world_versions wv ON wv.id=c.world_version_id WHERE c.id=$1`,
      [restored.campaignId])).rows[0];
    expect(stored.content.playableCharacters.length).toBeGreaterThan(0);
    for (const character of stored.content.playableCharacters) expect(character).not.toHaveProperty("photoAssetId");
    expect(stored.character_snapshot).not.toHaveProperty("photoAssetId");
    const draft = (await pool.query("SELECT content FROM world_drafts WHERE world_id=(SELECT world_id FROM world_versions WHERE id=(SELECT world_version_id FROM campaigns WHERE id=$1))",
      [restored.campaignId])).rows[0].content;
    for (const character of draft.playableCharacters) expect(character).not.toHaveProperty("photoAssetId");
  });
  it("export omits photos for a character that left the cast", async () => {
    const { scope, asset } = await castWithPhoto();
    await setPhoto(scope, randomUUID(), asset.id);
    const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, scope.campaignId);
    expect(snapshot.castPhotos?.photos.length).toBe(1);
  });

  it("system archive round-trips photos with history across per-domain calls and rejects a photo whose asset is absent", async () => {
    const { scope, mara, asset, earlier } = await castWithPhoto({ history: true }), other = (await fixture()).scope;
    // Whether portraits go with picture requests travels too. The key is left out while it is off, because an older Nexus refuses it.
    for (const [campaignId, on] of [[scope.campaignId, true], [other.campaignId, false]] as const) await pool.query(
      "INSERT INTO campaign_illustration_configs(campaign_id,owner_user_id,enabled,reference_photos) VALUES($1,$2,false,$3)", [campaignId, ownerUserId, on]);
    const records: SystemRecordEnvelope[] = [];
    await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
      for (const domain of SYSTEM_ARCHIVE_DOMAINS) for await (const record of snapshot.streamDomain(domain)) records.push(record);
    });
    const campaign = records.find(record => record.domain === "campaigns" && record.sourceId === scope.campaignId)!;
    expect((campaign.record as { castPhotos?: unknown }).castPhotos).toEqual({ formatVersion: 1, photos: [
      { characterId: mara.character.id, assetId: earlier!.id, source: "uploaded", setAt: EARLIER, supersededAt: MICRO },
      { characterId: mara.character.id, assetId: asset.id, source: "library", setAt: MICRO }] });
    const exportedSetting = (campaignId: string) => records.map(record => record.record as { eventType?: string; campaignId?: string; content?: string })
      .filter(record => record.eventType === "illustration-config" && record.campaignId === campaignId).map(record => JSON.parse(record.content!).referencePhotos);
    expect([exportedSetting(scope.campaignId), exportedSetting(other.campaignId)]).toEqual([[true], [undefined]]);
    const restore = async (withAsset: boolean) => {
      const databaseName = `cast_photo_${randomUUID().replaceAll("-", "")}`;
      await pool.query(`CREATE DATABASE ${databaseName}`);
      const url = new URL(process.env.TEST_DATABASE_URL!); url.pathname = `/${databaseName}`;
      const destination = createDatabasePool(url.toString(), 4);
      try {
        await migrateDatabase(destination, resolve("database/migrations"));
        const target = { ownerUserId: await initialOwnerId(destination) }, imports = createPostgresSystemArchiveImportRepository(destination);
        await imports.withAtomicImport(target, { destination: await imports.destinationFingerprint(target, {}), ignore: {} }, async transaction => {
          // The original asset is persisted by its own call before the deferred cast photos run.
          // Every photo in the shared owner's export needs its asset; the target alone is dropped when withAsset is false.
          const photoAssets = records.flatMap(record => record.domain === "campaigns"
            ? ((record.record as { castPhotos?: { photos: { assetId: string }[] } }).castPhotos?.photos ?? []).map(photo => photo.assetId) : [])
            .filter(id => withAsset || id !== asset.id);
          for (const id of new Set(photoAssets)) await transaction.database.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
            VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [id, target.ownerUserId, contentHash(), `synthetic/restored-${id}.png`]);
          // Mirror insertLogicalShards: one call per domain, in domain order.
          for (const domain of SYSTEM_ARCHIVE_DOMAINS) await transaction.insertLogicalDomains(records.filter(record => record.domain === domain));
        });
        const copied = (await createPostgresCampaignCastRepository(destination).current({ ...target, campaignId: scope.campaignId })).characters.find(person => person.name === "Mara")!;
        const settings = new Map((await destination.query<{ campaign_id: string; reference_photos: boolean }>("SELECT campaign_id,reference_photos FROM campaign_illustration_configs")).rows
          .map(row => [row.campaign_id, row.reference_photos]));
        return { copied, sendsPortraits: [settings.get(scope.campaignId), settings.get(other.campaignId)], setAt: await setAtText(destination, scope.campaignId),
          history: await withTransaction(destination, client => readCastPhotoHistory(client, { ...target, campaignId: scope.campaignId })) };
      } finally { await destination.end(); await pool.query(`DROP DATABASE ${databaseName}`); }
    };
    const restored = await restore(true);
    expect(restored.copied.id).not.toBe(mara.character.id);
    expect(restored.sendsPortraits).toEqual([true, false]);
    expect(restored.copied.photo).toEqual({ assetId: asset.id, source: "library" });
    expect(restored.setAt.sort()).toEqual([EARLIER, MICRO]);
    expect(restored.history.map(({ characterId, ...link }) => [characterId, link])).toEqual([
      [restored.copied.id, { assetId: earlier!.id, source: "uploaded", setAt: EARLIER, supersededAt: MICRO }],
      [restored.copied.id, { assetId: asset.id, source: "library", setAt: MICRO }]]);
    await expect(restore(false)).rejects.toThrow(/photo asset/u);
  });
});
