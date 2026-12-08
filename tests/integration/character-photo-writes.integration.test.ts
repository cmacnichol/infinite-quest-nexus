import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { exportCastPhotos } from "../../packages/database/src/campaign-cast-photo-repository.js";
import { characterPhotoFixture } from "../helpers/character-photo-fixture.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Character photo writes", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const stranger = async () => (await pool.query<{ id: string }>("INSERT INTO users(display_name) VALUES('Other player') RETURNING id")).rows[0]!.id;

  it("sets, replaces and clears a photo, and keeps the history", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), first = await f.insertAsset(), second = await f.insertAsset();
    expect((await f.choose(id, first)).json()).toMatchObject({ photo: { characterId: id, assetId: first, source: "library" } });
    expect(await f.photo(id)).toEqual({ assetId: first, source: "library" });
    expect((await f.choose(id, second, first)).statusCode).toBe(200);
    expect((await f.history(id)).map(photo => [photo.assetId, photo.current])).toEqual([[second, true], [first, false]]);
    expect((await f.clear(id, second)).json()).toEqual({ photo: null });
    expect(await f.photo(id)).toBeUndefined();
    expect((await f.choose(id, first, null)).statusCode).toBe(200);
    expect((await f.history(id)).map(photo => [photo.assetId, photo.current])).toEqual([[first, true], [second, false]]);
    // The archive contract refuses equal or overlapping times, so the export proves their order.
    expect((await withTransaction(pool, client => exportCastPhotos(client, f.scope)))!.photos).toHaveLength(3);
  });

  it("refuses a write that did not see the current photo, and repeats the same write safely", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), first = await f.insertAsset(), second = await f.insertAsset();
    await f.choose(id, first);
    expect((await f.choose(id, first)).statusCode).toBe(200);
    for (const reply of [await f.choose(id, second), await f.clear(id, null), await f.clear(id, second)]) {
      expect(reply.statusCode).toBe(409);
      expect(reply.json().code).toBe("cast_photo_conflict");
    }
    expect(await f.links(id)).toHaveLength(1);
    await f.clear(id, first);
    expect((await f.clear(id, first)).statusCode).toBe(200);
  });

  it("refuses another owner's asset as not found", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), other = await stranger();
    for (const assetId of [await f.insertAsset({ owner: other }), randomUUID()]) {
      const reply = await f.choose(id, assetId);
      expect(reply.statusCode).toBe(404);
      expect(reply.json().code).toBe("cast_photo_not_found");
    }
    f.signInAs(other);
    expect((await f.choose(id, await f.insertAsset({ owner: other }))).json().code).toBe("cast_not_found");
    expect((await f.app.inject({ url: `${f.base}/${id}/photos` })).statusCode).toBe(404);
  });

  it("accepts pictures from the library, this campaign and this world, but not from another campaign", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), elsewhere = await characterPhotoFixture(pool, ownerUserId), id = await f.add();
    const own = await f.insertAsset({ reuseScope: "campaign", campaignId: f.campaignId }), foreign = await f.insertAsset({ reuseScope: "campaign", campaignId: elsewhere.campaignId });
    const cover = await f.insertAsset({ reuseScope: "world" });
    await pool.query("UPDATE worlds SET cover_asset_id=$2 WHERE id=$1", [f.worldId, cover]);
    expect((await f.choose(id, own)).statusCode).toBe(200);
    expect((await f.choose(id, cover, own)).statusCode).toBe(200);
    expect((await f.choose(id, foreign, cover)).json().code).toBe("cast_photo_not_found");
  });

  it("leaves one current link after a concurrent pair of sets", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), assets = [await f.insertAsset(), await f.insertAsset()];
    const replies = await Promise.all(assets.map(asset => f.choose(id, asset)));
    expect(replies.map(reply => reply.statusCode).sort()).toEqual([200, 409]);
    expect((await f.links(id)).filter(link => !link.superseded_at)).toHaveLength(1);
  });

  it("works while a turn is generating and does not change the cast revision", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), before = await f.fences(), events = await f.events();
    const provider = (await pool.query<{ id: string }>("INSERT INTO provider_profiles(owner_user_id,name,provider_type,base_url) VALUES($1,$2,'openai_compatible','http://fixture.invalid') RETURNING id", [ownerUserId, `Photo ${randomUUID()}`])).rows[0]!.id;
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status) VALUES($1,$2,$3,$4,2,'Wait','generating')`, [ownerUserId, f.campaignId, provider, randomUUID()]);
    expect((await f.choose(id, await f.insertAsset())).statusCode).toBe(200);
    expect((await f.fences()).expectedCastRevision).toBe(before.expectedCastRevision);
    expect(await f.events()).toBe(events);
  });

  it("gives the Starting Character a photo", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), starting = (await f.people()).find(person => person.origin.kind === "protagonist")!;
    expect((await f.choose(starting.id, await f.insertAsset())).statusCode).toBe(200);
  });

  it("refuses a removed character, and shows the photo again after restore", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), id = await f.add(), asset = await f.insertAsset();
    await f.choose(id, asset);
    const change = async (operation: string) => { const person = (await f.detail(id)).character; return f.app.inject({ method: "POST", url: `${f.base}/${id}/${operation}`, payload: { ...await f.write(), expectedCharacterRevision: person.revision } }); };
    expect((await change("remove")).statusCode).toBe(200);
    expect((await f.choose(id, await f.insertAsset(), asset)).json().code).toBe("cast_character_removed");
    expect((await f.clear(id, asset)).json().code).toBe("cast_character_removed");
    expect((await change("restore")).statusCode).toBe(200);
    expect(await f.photo(id)).toEqual({ assetId: asset, source: "library" });
  });

  it("refuses a merged character and shows its target's photo", async () => {
    const f = await characterPhotoFixture(pool, ownerUserId), target = await f.add("Mara"), source = await f.add("Mara Voss");
    const own = await f.insertAsset(), kept = await f.insertAsset();
    await f.choose(target, kept);
    await f.choose(source, own);
    const preview = (await f.app.inject({ url: `${f.base}/${target}/merge-preview?sourceCharacterId=${source}` })).json();
    const merged = await f.app.inject({ method: "POST", url: `${f.base}/${target}/merge`, payload: { ...await f.write(), sourceCharacterId: source, expectedCharacterRevision: preview.target.character.revision, expectedSourceCharacterRevision: preview.source.character.revision, reviewedAliases: ["Mara Voss"], choices: {} } });
    expect(merged.statusCode, merged.body).toBe(200);
    expect((await f.choose(source, kept, own)).json().code).toBe("cast_character_merged");
    expect((await f.detail(source)).character.photo).toEqual({ assetId: kept, source: "library" });
    expect((await f.links(source))[0].superseded_at).toBeNull();
  });
});
