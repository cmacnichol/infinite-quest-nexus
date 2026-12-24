import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import fastifyMultipart from "@fastify/multipart";
import Fastify, { type FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { campaignCreateSchema, characterProfileSchema, worldContentSchema, type WorldContent } from "../../packages/contracts/src/world-library.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { supportsSecureGeneratedArchiveStaging } from "../../services/api/src/archive-io.js";
import { registerCharacterPhotoRoutes } from "../../services/api/src/character-photo-routes.js";
import { createCharacterPhotoApplication, createWorldCharacterPhotoApplication } from "../../services/runtime/src/character-photo-composition.js";
import type { CharacterPhotoPublication } from "../../services/runtime/src/character-photo-publication.js";
import { createPrivateCharacterPhotoPublicationComposition } from "../../services/runtime/src/character-photo-publication-composition.js";
import { insertImageProvider, portraitPublication, runPortraitJob } from "../helpers/character-portrait-worker.js";
import { branchCampaign, createWorld, previewCampaignWorldTransfer, publishWorld, transferCampaignWorld, updateWorldDraft } from "../helpers/memory-aware-services.js";
import { campaignTransferCommitRequestSchema, campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import type { SystemRecordEnvelope } from "../../packages/contracts/src/system-archives.js";
import { loadCampaignArchiveExportSnapshot } from "../../packages/database/src/campaign-archive-export-repository.js";
import { createPostgresPortableFamilyMutationRepository } from "../../packages/database/src/portable-import-family-repository.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { campaignArchivePayloads } from "../../services/runtime/src/campaign-archive-export-composition.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { createPostgresWorldRepositoryAdapters } from "../../packages/database/src/world-repository.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("World character photos", () => {
  let pool: DatabasePool, ownerUserId: string, providerProfileId: string, owner: string;
  const apps: FastifyInstance[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool); providerProfileId = await insertImageProvider(pool, ownerUserId);
  }, 60_000);
  beforeEach(async () => { owner = ownerUserId; await pool.query("UPDATE image_jobs SET status='cancelled' WHERE status IN ('queued','generating','provider_pending')"); });
  afterAll(async () => { await Promise.all(apps.map(app => app.close())); await pool?.end(); });

  async function asset(reuseScope = "owner_library", assetOwner = ownerUserId) {
    const id = randomUUID();
    await pool.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height)
      VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1)`, [id, assetOwner, randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/${id}.png`]);
    await pool.query("UPDATE asset_library_entries SET reuse_scope=$2 WHERE asset_id=$1", [id, reuseScope]);
    return id;
  }
  async function world(publication?: Pick<CharacterPhotoPublication, "publish">) {
    const app = Fastify(); apps.push(app);
    const options = { editingEnabled: true, ...(publication ? { publication: async () => publication } : {}),
      imageProvider: { resolveDirect: async () => ({ status: "resolved", providerProfileId, model: "portrait-model" }) } as never };
    await app.register(fastifyMultipart);
    await app.register(registerCharacterPhotoRoutes, { application: createCharacterPhotoApplication(pool, options), worldApplication: createWorldCharacterPhotoApplication(pool, options), resolveOwner: async () => ({ ownerUserId: owner }) });
    const person = (id: string, name: string, campaignUse: string) => ({ id, name, campaignUse, characterText: `${name} is here.`, profile: characterProfileSchema.parse({ appearance: { eyes: `${name}-eyes` } }) });
    const title = `Photo world ${randomUUID()}`;
    const content = worldContentSchema.parse({ world: { title, premise: "A coast.", firstAction: "Wait.", genre: "Mystery", tone: "Quiet" },
      playableCharacters: [person("hero", "Hero", "playable"), person("ilya", "Ilya", "supporting"), person("joss", "Joss", "supporting")] });
    const created = await createWorld(pool, { title, content } as never);
    const base = (id: string) => `/api/v1/worlds/${created.id}/characters/${id}`;
    const draft = async () => (await pool.query<{ revision: number; content: WorldContent }>("SELECT revision,content FROM world_drafts WHERE world_id=$1", [created.id])).rows[0]!;
    const send = async (method: "PUT" | "DELETE" | "POST", id: string, payload: object, path = "photo") => app.inject({ method, url: `${base(id)}/${path}`, payload: { expectedRevision: (await draft()).revision, ...payload } });
    const photos = async () => Object.fromEntries((await draft()).content.playableCharacters.map(entry => [entry.id, entry.photoAssetId]));
    return { app, worldId: created.id, title, base, draft, send, photos, choose: (id: string, assetId: string) => send("PUT", id, { assetId }),
      list: async (id: string) => (await app.inject({ url: `${base(id)}/photos` })).json(),
      publish: async () => (await publishWorld(pool, created.id, { expectedRevision: (await draft()).revision, releaseNotes: "" } as never)).worldVersionId as string };
  }
  async function campaign(worldVersionId: string, startingCast: string[] = []) {
    const adapters = createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool), castPresetsEnabled: true } as never);
    const result = await adapters.transaction.command(transaction => adapters.campaigns.createCampaign(transaction, { ownerUserId }, campaignCreateSchema.parse({ worldVersionId, title: `Photo campaign ${randomUUID()}`, selectedCharacterId: "hero",
      startingCast: startingCast.map(characterId => ({ characterId, alwaysInContext: false })) })));
    if (!result.ok) throw new Error(JSON.stringify(result.failure));
    const scope = { ownerUserId, campaignId: result.value.id }, repository = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true, lifecycleEnabled: true });
    return { scope, repository, photos: async () => Object.fromEntries((await repository.current(scope)).characters.map(person => [person.name, person.photo])) };
  }

  it("changes the photo in the draft, and lists each picture once", async () => {
    const w = await world(), first = await asset(), second = await asset(), before = (await w.draft()).revision;
    const chosen = await w.choose("ilya", first);
    expect([chosen.statusCode, chosen.json()]).toEqual([200, { photoAssetId: first, draftRevision: before + 1 }]);
    await w.choose("joss", first); await w.choose("ilya", second);
    expect(await w.photos()).toEqual({ hero: undefined, ilya: second, joss: first });
    expect((await w.draft()).content.assets).toEqual([{ assetId: first, role: "world_version_asset" }, { assetId: second, role: "world_version_asset" }]);
    expect((await w.send("DELETE", "joss", {})).json()).toMatchObject({ photoAssetId: null });
    expect((await w.draft()).content.assets).toEqual([{ assetId: second, role: "world_version_asset" }]);
    expect((await w.list("ilya"))).toMatchObject({ photos: [{ assetId: second, current: true }, { assetId: first, current: false }], generation: { available: true, hasAppearance: true, job: null } });
  });

  it("keeps a photo that was never published among the earlier ones, whichever way it was replaced", async () => {
    const w = await world(), first = await asset(), second = await asset(), third = await asset();
    const earlier = async (id = "ilya") => (await w.list(id)).photos.filter((photo: { current: boolean }) => !photo.current).map((photo: { assetId: string }) => photo.assetId).sort();
    await w.choose("ilya", first); await w.choose("ilya", second); expect(await earlier()).toEqual([first]);
    await w.send("DELETE", "ilya", {}); expect(await earlier()).toEqual([first, second].sort());
    // A picture the library has since limited to another campaign can still be chosen again.
    await pool.query("UPDATE asset_library_entries SET reuse_scope='campaign' WHERE asset_id=$1", [first]);
    expect((await w.choose("ilya", first)).statusCode).toBe(200); expect(await earlier()).toEqual([second]);
    const { content, revision } = await w.draft();
    await updateWorldDraft(pool, w.worldId, { expectedRevision: revision, title: w.title, content: { ...content, playableCharacters: content.playableCharacters.map(entry => entry.id === "ilya" ? { ...entry, photoAssetId: third } : entry) } } as never);
    expect((await w.photos()).ilya).toBe(third); expect(await earlier()).toEqual([first, second].sort()); expect(await earlier("joss")).toEqual([]);
    await pool.query("DELETE FROM worlds WHERE id=$1", [w.worldId]);
    expect((await pool.query("SELECT 1 FROM world_character_photo_history WHERE world_id=$1", [w.worldId])).rows).toEqual([]);
  });

  it("refuses an old revision, an unsaved character, another owner's picture and another owner's world", async () => {
    const w = await world(), photo = await asset(), stranger = (await pool.query<{ id: string }>("INSERT INTO users(display_name) VALUES('Other player') RETURNING id")).rows[0]!.id;
    const stale = await w.send("PUT", "ilya", { assetId: photo, expectedRevision: 99 });
    expect([stale.statusCode, stale.json().code]).toEqual([409, "cast_photo_draft_conflict"]);
    expect((await w.choose("new-person", photo)).json()).toMatchObject({ code: "cast_photo_character_unsaved", message: expect.stringContaining("Save the world") });
    expect((await w.choose("ilya", await asset("owner_library", stranger))).json().code).toBe("cast_photo_not_found");
    expect((await w.choose("ilya", await asset("campaign"))).json().code).toBe("cast_photo_not_found");
    owner = stranger;
    expect((await w.choose("ilya", photo)).statusCode).toBe(404);
    owner = ownerUserId;
    expect(await w.photos()).toEqual({ hero: undefined, ilya: undefined, joss: undefined });
  });

  it("accepts a photo in a draft save, and an editor that does not send photos keeps them", async () => {
    const w = await world(), photo = await asset();
    const current = await w.draft(), roster = current.content.playableCharacters;
    const save = (playableCharacters: unknown[], expectedRevision: number) => updateWorldDraft(pool, w.worldId, { expectedRevision, title: w.title, content: { ...current.content, playableCharacters } } as never);
    const saved = await save(roster.map(entry => entry.id === "ilya" ? { ...entry, photoAssetId: photo } : entry), current.revision);
    expect((await w.draft()).content.assets).toEqual([{ assetId: photo, role: "world_version_asset" }]);
    const again = await save(roster, saved.revision);
    expect((await w.photos()).ilya).toBe(photo);
    await save(roster.filter(entry => entry.id !== "ilya"), again.revision);
    expect((await w.draft()).content.assets).toEqual([]);
  });

  it("freezes the photo in a published version, and copies it to the campaign's characters once", async () => {
    const w = await world(), hero = await asset(), ilya = await asset(), joss = await asset(), later = await asset();
    await w.choose("hero", hero); await w.choose("ilya", ilya); await w.choose("joss", joss);
    const version = await w.publish();
    const c = await campaign(version, ["ilya"]);
    expect(await c.photos()).toEqual({ Hero: { assetId: hero, source: "library" }, Ilya: { assetId: ilya, source: "library" } });
    const preview = await c.repository.fromWorldPreview!(c.scope, { characterId: "joss" });
    await c.repository.fromWorld!(c.scope, { characterId: "joss", expectedWorldVersionId: version, previewFingerprint: preview.previewFingerprint, expectedCastRevision: preview.castRevision, expectedBoundary: preview.boundary, idempotencyKey: randomUUID() });
    expect((await c.photos()).Joss).toEqual({ assetId: joss, source: "library" });
    expect((await pool.query("SELECT id FROM image_jobs WHERE campaign_id=$1", [c.scope.campaignId])).rows).toEqual([]);

    await w.choose("ilya", later); await w.publish();
    expect((await c.photos()).Ilya).toEqual({ assetId: ilya, source: "library" });
    expect((await pool.query("SELECT content FROM world_versions WHERE id=$1", [version])).rows[0].content.playableCharacters[1].photoAssetId).toBe(ilya);
    expect((await w.list("ilya")).photos.map((photo: { assetId: string; current: boolean }) => [photo.assetId, photo.current])).toEqual([[later, true], [ilya, false]]);
    // The campaign can replace or clear its own link.
    const id = (await c.repository.current(c.scope)).characters.find(person => person.name === "Ilya")!.id;
    expect((await w.app.inject({ method: "DELETE", url: `/api/v1/campaigns/${c.scope.campaignId}/cast/${id}/photo`, payload: { expectedAssetId: ilya } })).statusCode).toBe(200);
    expect((await c.photos()).Ilya).toBeUndefined();
    expect((await w.photos()).ilya).toBe(later);
  });

  it("starts a portrait for each character of a new campaign that the world has no photo for", async () => {
    const w = await world(), ilya = await asset(); await w.choose("ilya", ilya);
    const version = await w.publish(), c = await campaign(version, ["ilya", "joss"]);
    const wanted = async (campaignId: string) => (await pool.query("SELECT prompt,portrait_request_key FROM image_jobs WHERE campaign_id=$1 ORDER BY prompt", [campaignId])).rows;
    expect(await wanted(c.scope.campaignId)).toEqual(["Hero", "Joss"].map(name => ({ prompt: expect.stringMatching(new RegExp(`of ${name}:[\\s\\S]*Eyes: ${name}-eyes`)), portrait_request_key: null })));
    expect(await c.photos()).toMatchObject({ Ilya: { assetId: ilya } });
    // A Starting Character that has only free text gets one from that text.
    await pool.query("UPDATE world_drafts SET content=content #- '{playableCharacters,0,profile}' WHERE world_id=$1", [w.worldId]);
    const text = await campaign(await w.publish()); expect(await wanted(text.scope.campaignId)).toEqual([{ prompt: expect.stringContaining("Description: Hero is here."), portrait_request_key: null }]);
  });

  it("takes a campaign character's photo along to the world draft", async () => {
    const w = await world(), c = await campaign(await w.publish()), photo = await asset("campaign"), kept = await asset();
    const initial = await c.repository.current(c.scope);
    const { character } = await c.repository.create(c.scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await pool.query("INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source) VALUES($1,$2,$3,$4,'uploaded')", [ownerUserId, c.scope.campaignId, character.id, photo]);
    await w.choose("ilya", kept);
    const preview = await c.repository.promotionPreview!(c.scope, character.id, w.worldId);
    const promoted = await c.repository.promote!(c.scope, character.id, { mode: "add", worldId: w.worldId, expectedDraftRevision: preview.draftRevision, expectedCastRevision: preview.castRevision, expectedCharacterRevision: preview.characterRevision,
      expectedBoundary: preview.boundary, idempotencyKey: randomUUID(), selections: [{ destinationPath: "name", sourcePath: "name" }] } as never);
    expect(await w.photos()).toMatchObject({ ilya: kept, [promoted.characterId]: photo });
    expect((await w.draft()).content.assets).toEqual([{ assetId: kept, role: "world_version_asset" }, { assetId: photo, role: "world_version_asset" }]);
  });

  it("queues a portrait from the saved draft without changing the draft", async () => {
    const w = await world(), before = await w.draft(), idempotencyKey = randomUUID();
    const reply = await w.send("POST", "ilya", { idempotencyKey }, "photo/generate");
    expect([reply.statusCode, reply.json().job.status]).toEqual([202, "running"]);
    expect((await w.send("POST", "ilya", { idempotencyKey: randomUUID() }, "photo/generate")).json()).toEqual(reply.json());
    const [job] = (await pool.query("SELECT * FROM image_jobs WHERE world_id=$1", [w.worldId])).rows;
    expect(job).toMatchObject({ target_type: "world_character_portrait", character_key: "ilya", character_name: "Ilya" });
    for (const word of ["Ilya-eyes", "Mystery", "Quiet"]) expect(job.prompt).toContain(word);
    expect(await w.draft()).toEqual(before);
  });

  // Secure storage needs Linux, as in the other publication tests.
  describe.skipIf(!supportsSecureGeneratedArchiveStaging())("with real storage", () => {
    let root: string, uploads: CharacterPhotoPublication, portraits: Awaited<ReturnType<typeof portraitPublication>>;
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "iq-world-photos-"));
      await Promise.all(["archives", "assets"].map(name => mkdir(join(root, name))));
      uploads = await createPrivateCharacterPhotoPublicationComposition(pool, { archiveRoot: join(root, "archives"), assetRoot: join(root, "assets") });
      portraits = await portraitPublication(pool, root);
    });
    afterAll(async () => { await uploads?.close(); await portraits?.close(); await rm(root, { recursive: true, force: true }); });

    it("uploads a photo, and offers a finished portrait in the list", async () => {
      const w = await world(uploads), form = new FormData();
      form.append("file", new Blob([await sharp({ create: { width: 64, height: 48, channels: 3, background: "#123456" } }).png().toBuffer() as never]), "photo.png");
      form.append("expectedRevision", String((await w.draft()).revision));
      const body = new Response(form);
      const reply = await w.app.inject({ method: "POST", url: `${w.base("ilya")}/photo/upload`, headers: { "content-type": body.headers.get("content-type")! }, payload: Buffer.from(await body.arrayBuffer()) });
      expect(reply.statusCode, reply.body).toBe(201);
      const uploaded = reply.json().photoAssetId;
      expect((await w.photos()).ilya).toBe(uploaded);
      await w.send("POST", "ilya", { idempotencyKey: randomUUID() }, "photo/generate");
      await runPortraitJob(pool, portraits.coordinator);
      const { photos, generation } = await w.list("ilya");
      expect(photos.map((photo: { source: string; current: boolean }) => [photo.source, photo.current])).toEqual([["uploaded", true], ["generated", false]]);
      expect(generation.job).toMatchObject({ status: "completed", assetId: photos[1].assetId });
      expect((await w.choose("ilya", photos[1].assetId)).statusCode).toBe(200);
      expect((await pool.query("SELECT cover_asset_id FROM worlds WHERE id=$1", [w.worldId])).rows[0].cover_asset_id).toBeNull();
    });

    it("carries photos from every writer into a branch, a transfer and both archives, also for another user", async () => {
      const w = await world(uploads), hero = await asset(); await w.choose("hero", hero);
      const version = await w.publish(), c = await campaign(version);
      await pool.query("UPDATE campaigns SET auto_photo_new_characters=false WHERE id=$1", [c.scope.campaignId]);
      const base = `/api/v1/campaigns/${c.scope.campaignId}/cast`;
      const add = async (name: string) => { const { revision, boundary } = await c.repository.current(c.scope);
        return (await c.repository.create(c.scope, { expectedCastRevision: revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name, aliases: [], profile: { "appearance.eyes": "grey" } })).character.id; };
      const uploaded = await add("Uploaded"), generated = await add("Generated"), library = await add("Library"), picture = await asset();
      const form = new FormData(); form.append("expectedAssetId", "");
      form.append("file", new Blob([await sharp({ create: { width: 32, height: 32, channels: 3, background: "#654321" } }).png().toBuffer() as never]), "photo.png");
      const body = new Response(form);
      expect((await w.app.inject({ method: "POST", url: `${base}/${uploaded}/photo/upload`, headers: { "content-type": body.headers.get("content-type")! }, payload: Buffer.from(await body.arrayBuffer()) })).statusCode).toBe(201);
      expect((await w.app.inject({ method: "POST", url: `${base}/${generated}/photo/generate`, payload: { expectedAssetId: null, idempotencyKey: randomUUID() } })).statusCode).toBe(202);
      await runPortraitJob(pool, portraits.coordinator);
      expect((await w.app.inject({ method: "PUT", url: `${base}/${library}/photo`, payload: { assetId: picture, expectedAssetId: null } })).statusCode).toBe(200);
      const photos = await c.photos();
      expect(Object.fromEntries(Object.entries(photos).map(([name, photo]) => [name, photo?.source]))).toEqual({ Hero: "library", Uploaded: "uploaded", Generated: "generated", Library: "library" });
      expect([photos.Hero!.assetId, photos.Library!.assetId]).toEqual([hero, picture]);
      const named = async (campaignId: string, ownerId = ownerUserId) => Object.fromEntries((await c.repository.current({ ownerUserId: ownerId, campaignId })).characters.map(person => [person.name, person.photo]));

      expect(await named((await branchCampaign(pool, c.scope.campaignId, { targetTurnNumber: (await c.repository.current(c.scope)).boundary.turnNumber, title: "Photo branch" })).id)).toEqual(photos);
      const request = campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: await (await world()).publish() }), preview = await previewCampaignWorldTransfer(pool, c.scope.campaignId, request);
      const transfer = await transferCampaignWorld(pool, c.scope.campaignId, campaignTransferCommitRequestSchema.parse({ ...request, idempotencyKey: randomUUID(), expectedActiveTurnNumber: preview.expectedActiveTurnNumber,
        expectedStateRevision: preview.expectedStateRevision, sourceFingerprint: preview.sourceFingerprint }));
      expect(await named(transfer.targetCampaignId)).toMatchObject({ Uploaded: photos.Uploaded, Generated: photos.Generated, Library: photos.Library });

      const snapshot = await loadCampaignArchiveExportSnapshot(pool, ownerUserId, c.scope.campaignId), payload = JSON.parse(JSON.stringify(campaignArchivePayloads(snapshot)));
      const ids = Object.values(photos).map(photo => photo!.assetId);
      expect(payload.campaign.archiveRecords.castPhotos.photos.map((photo: { assetId: string }) => photo.assetId).sort()).toEqual([...ids].sort());
      const other = randomUUID(); await pool.query("INSERT INTO users(id,display_name) VALUES($1,'Second user')", [other]);
      const restoredIds = new Map(await Promise.all(ids.map(async id => [id, await asset("campaign", other)] as const)));
      const published = ids.map(id => { const record = snapshot.assets.records.find(candidate => candidate.sourceAssetId === id)!;
        return { sourceAssetIds: [id], records: [{ ...record, archivePath: undefined }], result: { assetId: restoredIds.get(id)!, contentHash: record.contentHash, byteLength: record.byteLength, mimeType: record.mimeType } }; });
      const mutations = createPostgresPortableFamilyMutationRepository(createPostgresWorldRepositoryAdapters(pool, { memory: memoryGeneration(pool) }).worlds);
      const restored = await withTransaction(pool, client => mutations.commitCampaignZip(client, { owner: { ownerUserId: other }, destination: { kind: "embedded" }, authorityFingerprint: randomUUID().replaceAll("-", "").repeat(2), publishedAssets: published,
        payload: { archiveFormat: "manifest_v1", sourceName: "photos.zip", ...payload, embeddedWorldImportRequest: { sourceName: "photos.zip", worldExport: { format: "infinite-quest-world", formatVersion: 1, title: w.title, content: payload.world.content } } } } as never));
      expect(await named(restored.campaignId!, other)).toEqual(Object.fromEntries(Object.entries(photos).map(([name, photo]) => [name, { assetId: restoredIds.get(photo!.assetId), source: photo!.source }])));

      const exported = async (id: string) => { const found: SystemRecordEnvelope[] = [];
        await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId: id }, async view => { for await (const record of view.streamDomain("campaigns")) found.push(record); });
        return found.flatMap(({ sourceId, record }) => ((record as { castPhotos?: { photos: { assetId: string }[] } }).castPhotos?.photos ?? []).map(photo => ({ sourceId, assetId: photo.assetId }))); };
      expect((await exported(ownerUserId)).filter(item => item.sourceId === c.scope.campaignId).map(item => item.assetId).sort()).toEqual([...ids].sort());
      expect((await exported(other)).map(item => item.assetId).sort()).toEqual([...restoredIds.values()].sort());
    });
  });
});
