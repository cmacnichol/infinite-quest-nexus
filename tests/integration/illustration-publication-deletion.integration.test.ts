import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresProviderRepositories } from "../../packages/database/src/provider-repository.js";
import { characterPhotoFixture } from "../helpers/character-photo-fixture.js";
import { insertImageProvider } from "../helpers/character-portrait-worker.js";
import { deleteCampaign, deleteWorld, rewindCampaign } from "../helpers/memory-aware-services.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const randomHash = () => randomUUID().replaceAll("-", "").padEnd(64, "0");
type Target = { campaignId?: string; turnId?: string; worldId?: string; state?: "published" | "committed_finalization_pending" };

integration("Deleting what owns a published picture", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  afterAll(async () => { await pool?.end(); });

  /** A completed image job and its publication, as rows only. Storing a real file needs Linux. */
  async function publishedPicture(target: Target) {
    const providerProfileId = await insertImageProvider(pool, ownerUserId);
    const assetId = randomUUID(), fingerprint = randomHash(), keyHash = randomHash(), contentHash = randomHash();
    const result = JSON.stringify({ assetId, mimeType: "image/png", byteLength: 20, contentHash, pixelWidth: 1, pixelHeight: 1, derivatives: [] });
    await pool.query(`INSERT INTO asset_publication_identities(asset_id,owner_user_id,idempotency_key_hash,request_fingerprint,lifecycle,result,pending_finalization)
      VALUES($1,$2,$3,$4,'attached',$5::jsonb,'{}'::jsonb)`, [assetId, ownerUserId, keyHash, fingerprint, result]);
    await pool.query(`INSERT INTO asset_publication_content_arbitrations(owner_user_id,content_hash,canonical_asset_id,verification_state) VALUES($1,$2,$3,'verified')`, [ownerUserId, contentHash, assetId]);
    await pool.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height,campaign_id,turn_id)
      VALUES($1,$2,$3,'filesystem',$4,'image/png',20,1,1,$5,$6)`, [assetId, ownerUserId, contentHash, `synthetic/${assetId}.png`, target.campaignId ?? null, target.turnId ?? null]);
    const imageJobId = (await pool.query<{ id: string }>(`INSERT INTO image_jobs(owner_user_id,provider_profile_id,requested_model,prompt,prompt_hash,provider_type,campaign_id,turn_id,world_id,target_type,status,asset_id)
      VALUES($1,$2,'m','A quiet observatory',$3,'openai_compatible',$4,$5,$6,$7,'completed',$8) RETURNING id`,
      [ownerUserId, providerProfileId, fingerprint, target.campaignId ?? null, target.turnId ?? null, target.worldId ?? null, target.worldId ? "world_cover" : "turn_illustration", assetId])).rows[0]!.id;
    const requestId = (await pool.query<{ id: string }>(`INSERT INTO asset_publication_requests(owner_user_id,idempotency_key_hash,request_fingerprint,canonical_content_hash,canonical_asset_id,lifecycle,provenance_snapshot,result)
      VALUES($1,$2,$3,$4,$5,'attached',$6::jsonb,$7::jsonb) RETURNING id`,
      [ownerUserId, keyHash, fingerprint, contentHash, assetId, JSON.stringify({ kind: "illustration", imageJobId, variantIndex: 0 }), result])).rows[0]!.id;
    await pool.query("INSERT INTO asset_publication_request_results(request_id,owner_user_id,result) VALUES($1,$2,$3::jsonb)", [requestId, ownerUserId, result]);
    await pool.query(`INSERT INTO image_job_asset_publications(image_job_id,owner_user_id,request_id,variant_index,finalization_locator,safe_result) VALUES($1,$2,$3,0,$4,$5::jsonb)`,
      [imageJobId, ownerUserId, requestId, `narp1.${fingerprint}.${keyHash}`, result]);
    if (target.state !== "committed_finalization_pending") {
      await pool.query("UPDATE asset_publication_requests SET lifecycle='published',published_at=now() WHERE id=$1", [requestId]);
      await pool.query("UPDATE image_job_asset_publications SET publication_state='published',published_at=now() WHERE image_job_id=$1", [imageJobId]);
    }
    /** The job and its mapping are gone. The picture and the record of its publication stay. */
    const expectOnlyPictureLeft = async () => expect((await pool.query(`SELECT
        (SELECT count(*)::int FROM image_jobs WHERE id=$1) AS jobs,
        (SELECT count(*)::int FROM image_job_asset_publications WHERE request_id=$2) AS mappings,
        (SELECT count(*)::int FROM assets WHERE id=$3) AS pictures,
        (SELECT count(*)::int FROM asset_publication_requests WHERE id=$2) AS requests`, [imageJobId, requestId, assetId])).rows[0])
      .toEqual({ jobs: 0, mappings: 0, pictures: 1, requests: 1 });
    return { imageJobId, providerProfileId, expectOnlyPictureLeft };
  }

  it.each(["published", "committed_finalization_pending"] as const)("deletes a campaign with a picture that is %s", async state => {
    const f = await characterPhotoFixture(pool, ownerUserId);
    const picture = await publishedPicture({ campaignId: f.campaignId, turnId: f.turnId, state });
    await deleteCampaign(pool, f.campaignId, { confirmation: "DELETE", expectedTitle: "Flesh out" });
    await picture.expectOnlyPictureLeft();
  });

  it("rewinds past a turn with a published picture", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), turnId = randomUUID();
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,'Later.')", [turnId, ownerUserId, f.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.campaignId]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [f.campaignId, ownerUserId]);
    const kept = await publishedPicture({ campaignId: f.campaignId, turnId: f.turnId });
    const discarded = await publishedPicture({ campaignId: f.campaignId, turnId });
    await rewindCampaign(pool, f.campaignId, { targetTurnNumber: 1 } as never);
    await discarded.expectOnlyPictureLeft();
    expect((await pool.query("SELECT 1 FROM image_job_asset_publications WHERE image_job_id=$1", [kept.imageJobId])).rowCount).toBe(1);
  });

  it("deletes a world with a published cover", async () => {
    const worldId = (await pool.query<{ id: string }>("INSERT INTO worlds(owner_user_id,title) VALUES($1,'Covered') RETURNING id", [ownerUserId])).rows[0]!.id;
    const picture = await publishedPicture({ worldId });
    await deleteWorld(pool, worldId, { confirmation: "DELETE", expectedTitle: "Covered" });
    await picture.expectOnlyPictureLeft();
  });

  it("deletes an image provider that made a published picture", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId);
    const picture = await publishedPicture({ campaignId: f.campaignId, turnId: f.turnId });
    await withTransaction(pool, client => createPostgresProviderRepositories(client).profiles.deleteProfile({ ownerUserId, providerProfileId: picture.providerProfileId }));
    await picture.expectOnlyPictureLeft();
  });

  it("still refuses to remove a mapping while its image job exists", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId);
    const picture = await publishedPicture({ campaignId: f.campaignId, turnId: f.turnId });
    await expect(pool.query("DELETE FROM image_job_asset_publications WHERE image_job_id=$1", [picture.imageJobId])).rejects.toMatchObject({ code: "23514" });
  });
});
