import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { campaignTransferPreviewRequestSchema } from "../../packages/contracts/src/campaign-transfer.js";
import { systemArchiveAssetRecordV2Schema } from "../../packages/contracts/src/system-archives.js";
import { createPostgresSystemArchiveExportRepository } from "../../packages/database/src/system-archive-export-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { supportsSecureGeneratedArchiveStaging } from "../../services/api/src/archive-io.js";
import { getLatestWorldCoverJob, listCampaignImageJobs } from "../../services/runtime/src/illustration-image-job-adapter.js";
import { characterPhotoFixture } from "../helpers/character-photo-fixture.js";
import { insertImageProvider, portraitPublication, runPortraitJob } from "../helpers/character-portrait-worker.js";
import { deleteCampaign, deleteWorld, previewCampaignWorldTransfer, rewindCampaign } from "../helpers/memory-aware-services.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Character portraits", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  beforeEach(async () => { await pool.query("UPDATE image_jobs SET status='cancelled' WHERE status IN ('queued','generating','provider_pending')"); });
  afterAll(async () => { await pool?.end(); });

  async function fixture(available = true) {
    const providerProfileId = await insertImageProvider(pool, ownerUserId), asked: unknown[] = [];
    const f = await characterPhotoFixture(pool, ownerUserId, undefined, { resolveDirect: async (request: unknown) => { asked.push(request);
      return available ? { status: "resolved", providerProfileId, model: "portrait-model" } : { status: "unavailable" }; } } as never);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [f.campaignId, ownerUserId]);
    // Only the pictures that the player asks for.
    await pool.query("UPDATE campaigns SET auto_photo_new_characters=false WHERE id=$1", [f.campaignId]);
    const appearance = async (id: string, fields: Record<string, string>) => {
      const person = (await f.people()).find(item => item.id === id)!;
      const reply = await f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: person.revision, setOverrides: fields } });
      expect(reply.statusCode, reply.body).toBe(200);
    };
    return { ...f, asked, providerProfileId, appearance,
      generate: (id: string, expectedAssetId: string | null = null, idempotencyKey: string = randomUUID()) => f.app.inject({ method: "POST", url: `${f.base}/${id}/photo/generate`, payload: { expectedAssetId, idempotencyKey } }),
      generation: async (id: string) => (await f.app.inject({ url: `${f.base}/${id}/photos` })).json().generation,
      jobs: async () => (await pool.query("SELECT * FROM image_jobs WHERE campaign_id=$1 ORDER BY created_at", [f.campaignId])).rows };
  }

  it("queues one picture from the appearance, the genre and the tone, and nothing else", async () => {
    const f = await fixture(), id = await f.add();
    await f.appearance(id, { "appearance.eyes": "Sea-green", "story.role": "ROLE-CANARY" });
    const own = randomUUID();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model) VALUES($1,$2,$3,'openai_compatible','image','http://provider.invalid','own')", [own, ownerUserId, `Own ${own}`]);
    await pool.query("UPDATE campaigns SET image_provider_profile_id=$2 WHERE id=$1", [f.campaignId, own]);
    await pool.query("INSERT INTO campaign_illustration_configs(campaign_id,owner_user_id,enabled,source_policy,art_style) VALUES($1,$2,false,'off','STYLE-CANARY')", [f.campaignId, ownerUserId]);
    const reply = await f.generate(id);
    expect([reply.statusCode, reply.json().job.status]).toEqual([202, "running"]);
    expect(f.asked).toContainEqual({ ownerUserId, providerRole: "image", selectedProviderProfileId: own });
    const [job] = await f.jobs();
    expect(job).toMatchObject({ target_type: "character_portrait", character_id: id, character_name: "Mara", image_count: 1, status: "queued", size: "1024x1024" });
    for (const word of ["Mara", "Sea-green", "Mystery", "Quiet"]) expect(job.prompt).toContain(word);
    for (const word of ["STAT-CANARY", "STYLE-CANARY", "ROLE-CANARY", "drowned coast", "Ilya"]) expect(job.prompt).not.toContain(word);
  });

  it("returns the same job for a repeated request and for a second click", async () => {
    const f = await fixture(), id = await f.add(), joss = await f.add("Joss"), key = randomUUID();
    const first = (await f.generate(id, null, key)).json().job.id;
    const replies = await Promise.all([f.generate(id, null, key), f.generate(id), f.generate(id)]);
    expect(replies.map(reply => reply.json().job?.id)).toEqual([first, first, first]);
    expect((await f.jobs()).length).toBe(1);
    expect((await f.generate(joss, null, key)).json().code).toBe("cast_idempotency_conflict");
    expect((await f.generate(joss)).statusCode).toBe(202);
  });

  it("starts nothing without a provider, with a stale photo, or for a character that is not the player's", async () => {
    const without = await fixture(false), id = await without.add();
    expect((await without.generation(id))).toEqual({ available: false, hasAppearance: false, job: null });
    const refused = await without.generate(id);
    expect([refused.statusCode, refused.json().code]).toEqual([409, "cast_photo_provider_missing"]);
    expect(refused.json().message).toContain("Settings");
    expect(await without.jobs()).toEqual([]);

    const f = await fixture(), mara = await f.add();
    expect((await f.generate(mara, randomUUID())).json().code).toBe("cast_photo_conflict");
    const revision = (await f.people()).find(person => person.id === mara)!.revision;
    await f.app.inject({ method: "POST", url: `${f.base}/${mara}/remove`, payload: { ...await f.write(), expectedCharacterRevision: revision } });
    expect((await f.generate(mara)).json().code).toBe("cast_character_removed");
    f.signInAs((await pool.query<{ id: string }>("INSERT INTO users(display_name) VALUES('Other player') RETURNING id")).rows[0]!.id);
    expect((await f.generate(mara)).json().code).toBe("cast_not_found");
    expect(await f.jobs()).toEqual([]);
  });

  it("allows a character without an appearance, and says so first", async () => {
    const f = await fixture(), id = await f.add();
    expect(await f.generation(id)).toEqual({ available: true, hasAppearance: false, job: null });
    expect((await f.generate(id)).statusCode).toBe(202);
    await f.appearance(id, { "appearance.hair": "Black" });
    expect(await f.generation(id)).toMatchObject({ hasAppearance: true, job: { status: "running" } });
  });

  it("leaves the photo, the story and other pictures alone when it fails, and can be started again", async () => {
    const f = await fixture(), id = await f.add(), old = await f.insertAsset();
    await f.choose(id, old);
    await pool.query(`INSERT INTO image_jobs(owner_user_id,campaign_id,turn_id,target_type,provider_profile_id,provider_type,requested_model,prompt,prompt_hash,next_attempt_at)
      VALUES($1,$2,$3,'turn_illustration',$4,'openai_compatible','m','A pier.',$5,now()+interval '1 day')`, [ownerUserId, f.campaignId, f.turnId, f.providerProfileId, "a".repeat(64)]);
    await f.generate(id, old);
    expect(await runPortraitJob(pool, null, async () => { throw Object.assign(new Error("Refused."), { code: "refused", permanent: true }); })).toBe(true);
    expect((await f.generation(id)).job).toMatchObject({ status: "failed", assetId: null });
    expect(await f.photo(id)).toEqual({ assetId: old, source: "library" });
    expect((await f.jobs()).map(job => [job.target_type, job.status]).sort()).toEqual([["character_portrait", "failed"], ["turn_illustration", "queued"]]);
    expect((await pool.query("SELECT image_url FROM turns WHERE id=$1", [f.turnId])).rows[0].image_url).toBe("");
    expect((await f.generate(id, old)).json().job.status).toBe("running");
  });

  it("is never a story picture or a cover", async () => {
    const f = await fixture(), id = await f.add();
    await f.generate(id);
    expect(await listCampaignImageJobs(pool, f.campaignId)).toEqual([]);
    await pool.query(`INSERT INTO image_jobs(owner_user_id,world_id,target_type,character_key,character_name,provider_profile_id,provider_type,requested_model,prompt,prompt_hash)
      VALUES($1,$2,'world_character_portrait','ilya','Ilya',$3,'openai_compatible','m','Ilya.',$4)`, [ownerUserId, f.worldId, f.providerProfileId, "b".repeat(64)]);
    expect(await getLatestWorldCoverJob(pool, f.worldId)).toBeNull();
  });

  it("stops neither a rewind, a transfer nor a deletion", async () => {
    const f = await fixture(), id = await f.add();
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,'Later.')", [randomUUID(), ownerUserId, f.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.campaignId]);
    await f.generate(id);
    await rewindCampaign(pool, f.campaignId, { targetTurnNumber: 1 } as never);
    expect((await f.jobs()).map(job => job.status)).toEqual(["queued"]);
    const transfer = await previewCampaignWorldTransfer(pool, f.campaignId, campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: f.versionId })).catch(error => error);
    expect(JSON.stringify(transfer)).not.toMatch(/active_image|image job/iu);
    await pool.query("UPDATE image_jobs SET status='recoverable' WHERE campaign_id=$1", [f.campaignId]);
    const recoverable = await previewCampaignWorldTransfer(pool, f.campaignId, campaignTransferPreviewRequestSchema.parse({ targetWorldVersionId: f.versionId })).catch(error => error);
    expect(JSON.stringify(recoverable)).toBe(JSON.stringify(transfer));
    await pool.query("UPDATE image_jobs SET status='generating' WHERE campaign_id=$1", [f.campaignId]);
    await deleteCampaign(pool, f.campaignId, { confirmation: "DELETE", expectedTitle: "Flesh out" });
    expect((await pool.query("SELECT 1 FROM image_jobs WHERE campaign_id=$1 AND status='generating'", [f.campaignId])).rows).toEqual([]);
    await pool.query(`INSERT INTO image_jobs(owner_user_id,world_id,target_type,character_key,character_name,provider_profile_id,provider_type,requested_model,prompt,prompt_hash)
      VALUES($1,$2,'world_character_portrait','ilya','Ilya',$3,'openai_compatible','m','Ilya.',$4)`, [ownerUserId, f.worldId, f.providerProfileId, "b".repeat(64)]);
    await deleteWorld(pool, f.worldId, { confirmation: "DELETE", expectedTitle: "Flesh out" });
  });

  // Secure storage needs Linux, as in the other publication tests.
  describe.skipIf(!supportsSecureGeneratedArchiveStaging())("with real publication", () => {
    let root: string, publication: Awaited<ReturnType<typeof portraitPublication>>;
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "iq-portraits-"));
      await Promise.all(["archives", "assets"].map(name => mkdir(join(root, name))));
      publication = await portraitPublication(pool, root);
    });
    afterAll(async () => { await publication?.close(); await rm(root, { recursive: true, force: true }); });

    it("links the finished picture, and keeps it out of the story's pictures", async () => {
      const f = await fixture(), id = await f.add();
      await f.generate(id);
      expect(await runPortraitJob(pool, publication.coordinator)).toBe(true);
      const photo = await f.photo(id), { job } = await f.generation(id);
      expect(job).toMatchObject({ status: "completed", assetId: photo!.assetId });
      expect(photo!.source).toBe("generated");
      expect((await pool.query(`SELECT e.title,e.automatic_reuse_enabled,(SELECT jsonb_agg(g.target_type) FROM asset_generation_contexts g WHERE g.asset_id=e.asset_id) AS contexts,
        (SELECT count(*)::int FROM asset_references r WHERE r.asset_id=e.asset_id) AS uses,(SELECT image_url FROM turns WHERE id=$2) AS turn_picture FROM asset_library_entries e WHERE e.asset_id=$1`, [photo!.assetId, f.turnId])).rows[0])
        .toEqual({ title: "Portrait of Mara", automatic_reuse_enabled: false, contexts: ["other"], uses: 0, turn_picture: "" });

      // An installation that does not know portraits can read the archive.
      const record = await createPostgresSystemArchiveExportRepository(pool, { sourceApplicationVersion: "0.1.0" }).withOwnerSnapshot({ ownerUserId }, async snapshot => {
        for await (const asset of snapshot.listOriginalAssets()) if (JSON.stringify(asset).includes(photo!.assetId)) return asset.record;
      });
      expect(systemArchiveAssetRecordV2Schema.parse(record).bindings).toContainEqual(expect.objectContaining({ role: "generation_context", campaignId: f.campaignId, authority: expect.objectContaining({ targetType: "other" }) }));
    });

    it("deletes a campaign that has a finished portrait, and keeps the picture", async () => {
      const f = await fixture(), id = await f.add();
      await f.generate(id);
      await runPortraitJob(pool, publication.coordinator);
      const photo = await f.photo(id);
      await deleteCampaign(pool, f.campaignId, { confirmation: "DELETE", expectedTitle: "Flesh out" });
      expect((await pool.query("SELECT (SELECT count(*)::int FROM campaigns WHERE id=$1) AS campaigns,(SELECT count(*)::int FROM assets WHERE id=$2) AS pictures", [f.campaignId, photo!.assetId])).rows[0]).toEqual({ campaigns: 0, pictures: 1 });
    });

    it("replaces the photo it was asked to replace", async () => {
      const f = await fixture(), id = await f.add(), old = await f.insertAsset();
      await f.choose(id, old); await f.generate(id, old);
      await runPortraitJob(pool, publication.coordinator);
      expect((await f.history(id)).map(photo => [photo.source, photo.current])).toEqual([["generated", true], ["library", false]]);
    });

    it("keeps the picture in the list when another photo was chosen meanwhile", async () => {
      const f = await fixture(), id = await f.add(), chosen = await f.insertAsset();
      await f.generate(id); await f.choose(id, chosen);
      await runPortraitJob(pool, publication.coordinator);
      expect(await f.photo(id)).toEqual({ assetId: chosen, source: "library" });
      const list = await f.history(id);
      expect(list.map(photo => [photo.source, photo.current])).toEqual([["library", true], ["generated", false]]);
      expect((await f.choose(id, list[1]!.assetId, chosen)).json().photo).toMatchObject({ assetId: list[1]!.assetId, source: "generated" });
    });

    it("links nothing to a character that was removed meanwhile", async () => {
      const f = await fixture(), id = await f.add();
      await f.generate(id);
      const revision = (await f.people()).find(person => person.id === id)!.revision;
      await f.app.inject({ method: "POST", url: `${f.base}/${id}/remove`, payload: { ...await f.write(), expectedCharacterRevision: revision } });
      await runPortraitJob(pool, publication.coordinator);
      expect(await f.links(id)).toEqual([]);
      expect((await f.jobs())[0].status).toBe("completed");
    });
  });
});
