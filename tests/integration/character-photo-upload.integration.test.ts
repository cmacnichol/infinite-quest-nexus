import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CampaignCastError } from "../../packages/application/src/campaign-cast/index.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { supportsSecureGeneratedArchiveStaging } from "../../services/api/src/archive-io.js";
import type { CharacterPhotoPublication } from "../../services/runtime/src/character-photo-publication.js";
import { createPrivateCharacterPhotoPublicationComposition } from "../../services/runtime/src/character-photo-publication-composition.js";
import { characterPhotoFixture } from "../helpers/character-photo-fixture.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Character photo upload", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const picture = (seed = Math.floor(Math.random() * 0xffffff)) => sharp({ create: { width: 64, height: 48, channels: 3, background: `#${seed.toString(16).padStart(6, "0")}` } }).jpeg().withExif({ IFD0: { Make: "CAMERA-CANARY" } }).toBuffer();
  const stranger = async () => (await pool.query<{ id: string }>("INSERT INTO users(display_name) VALUES('Other player') RETURNING id")).rows[0]!.id;

  it("leaves the old photo when the storage fails", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId, { publish: async () => { throw new CampaignCastError("cast_photo_storage_failed"); } });
    const id = await f.add(), old = await f.insertAsset();
    await f.choose(id, old);
    const reply = await f.upload(id, await picture(), old);
    expect([reply.statusCode, reply.json().code]).toEqual([503, "cast_photo_storage_failed"]);
    expect(await f.photo(id)).toEqual({ assetId: old, source: "library" });
  });

  it("stores nothing for a bad file, a stale photo, or a character that is not the player's", async () => {
    let published = 0;
    const f = await characterPhotoFixture(pool, ownerUserId, { publish: async () => { published++; return randomUUID(); } }), id = await f.add(), other = await stranger();
    expect((await f.upload(id, Buffer.from("<html>"))).json().code).toBe("cast_photo_type");
    expect((await f.upload(id, await picture(), randomUUID())).json().code).toBe("cast_photo_conflict");
    expect((await f.upload(randomUUID(), await picture())).json().code).toBe("cast_not_found");
    f.signInAs(other);
    expect((await f.upload(id, await picture())).json().code).toBe("cast_not_found");
    expect(published).toBe(0);
  });

  it("keeps a picture the player can choose when the photo changed during the upload", async () => {
    let finish = async () => "";
    const f = await characterPhotoFixture(pool, ownerUserId, { publish: () => finish() }), id = await f.add(), chosen = await f.insertAsset();
    const stored = await f.insertAsset({ reuseScope: "campaign", campaignId: f.campaignId });
    finish = async () => { await f.choose(id, chosen); return stored; };
    expect((await f.upload(id, await picture())).json().code).toBe("cast_photo_conflict");
    expect(await f.photo(id)).toEqual({ assetId: chosen, source: "library" });
    expect((await f.choose(id, stored, chosen)).statusCode).toBe(200);
  });

  // Secure storage needs Linux, as in the other publication tests.
  describe.skipIf(!supportsSecureGeneratedArchiveStaging())("with real storage", () => {
    let root: string, publication: CharacterPhotoPublication;
    beforeAll(async () => {
      root = await mkdtemp(join(tmpdir(), "iq-character-photo-"));
      await Promise.all(["archives", "assets"].map(name => mkdir(join(root, name))));
      publication = await createPrivateCharacterPhotoPublicationComposition(pool, { archiveRoot: join(root, "archives"), assetRoot: join(root, "assets") });
    });
    afterAll(async () => { await publication?.close(); await rm(root, { recursive: true, force: true }); });

    it("publishes the picture without its metadata, and links it", async () => {
      const f = await characterPhotoFixture(pool, ownerUserId, publication), id = await f.add();
      const reply = await f.upload(id, await picture());
      expect(reply.statusCode, reply.body).toBe(201);
      const { assetId } = reply.json().photo;
      expect(await f.photo(id)).toEqual({ assetId, source: "uploaded" });
      const row = (await pool.query(`SELECT a.storage_path,a.mime_type,e.title,e.origin,e.reuse_scope,e.automatic_reuse_enabled,
        (SELECT count(*)::int FROM asset_derivatives d WHERE d.source_asset_id=a.id) AS thumbnails,
        (SELECT jsonb_agg(jsonb_build_array(g.target_type,g.campaign_id)) FROM asset_generation_contexts g WHERE g.asset_id=a.id) AS contexts,
        (SELECT count(*)::int FROM asset_references r WHERE r.asset_id=a.id) AS uses
        FROM assets a JOIN asset_library_entries e ON e.asset_id=a.id WHERE a.id=$1`, [assetId])).rows[0];
      expect(row).toMatchObject({ mime_type: "image/jpeg", title: "Photo of Mara", origin: "uploaded", reuse_scope: "campaign", automatic_reuse_enabled: false, thumbnails: 1, contexts: [["other", f.campaignId]], uses: 0 });
      expect((await readFile(join(root, "assets", row.storage_path))).includes("CAMERA-CANARY")).toBe(false);
    });

    it("accepts the same picture twice, and for another character", async () => {
      const f = await characterPhotoFixture(pool, ownerUserId, publication), mara = await f.add("Mara"), joss = await f.add("Joss"), file = await picture();
      const first = (await f.upload(mara, file)).json().photo.assetId;
      expect((await f.upload(joss, file)).statusCode).toBe(201);
      expect((await f.upload(mara, file, first)).statusCode).toBe(201);
      expect((await f.history(mara)).filter(photo => photo.current)).toHaveLength(1);
    });
  });
});
