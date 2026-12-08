import { randomUUID } from "node:crypto";
import type { DatabasePool } from "../../packages/database/src/pool.js";
import { registerCharacterPhotoRoutes } from "../../services/api/src/character-photo-routes.js";
import { createCharacterPhotoApplication } from "../../services/runtime/src/character-photo-composition.js";
import { castFleshOutFixture } from "./cast-flesh-out-fixture.js";

export type PhotoAnswer = { assetId: string; source: string; setAt: string; current: boolean };

/** The cast fixture with the photo routes, and pictures that exist only as rows. */
export async function characterPhotoFixture(pool: DatabasePool, ownerUserId: string) {
  const fixture = await castFleshOutFixture(pool, ownerUserId, async (app, resolveOwner) => {
    await app.register(registerCharacterPhotoRoutes, { application: createCharacterPhotoApplication(pool, { editingEnabled: true }), resolveOwner });
  });
  const { app, base, scope } = fixture;
  async function insertAsset(input: { owner?: string; reuseScope?: string; campaignId?: string | null; mimeType?: string } = {}) {
    const id = randomUUID(), owner = input.owner ?? ownerUserId;
    await pool.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length,pixel_width,pixel_height,campaign_id)
      VALUES($1,$2,$3,'filesystem',$4,$5,20,1,1,$6)`, [id, owner, randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/${id}.png`, input.mimeType ?? "image/png", input.campaignId ?? null]);
    await pool.query("UPDATE asset_library_entries SET reuse_scope=$2 WHERE asset_id=$1", [id, input.reuseScope ?? "owner_library"]);
    return id;
  }
  return { ...fixture, insertAsset,
    choose: (id: string, assetId: string, expectedAssetId: string | null = null) => app.inject({ method: "PUT", url: `${base}/${id}/photo`, payload: { assetId, expectedAssetId } }),
    clear: (id: string, expectedAssetId: string | null) => app.inject({ method: "DELETE", url: `${base}/${id}/photo`, payload: { expectedAssetId } }),
    history: async (id: string) => (await app.inject({ url: `${base}/${id}/photos` })).json().photos as PhotoAnswer[],
    photo: async (id: string) => (await app.inject({ url: base })).json().characters.find((person: { id: string }) => person.id === id)?.photo as { assetId: string; source: string } | undefined,
    links: async (id: string) => (await pool.query("SELECT asset_id,superseded_at FROM campaign_cast_character_photos WHERE campaign_id=$1 AND character_id=$2 ORDER BY set_at", [scope.campaignId, id])).rows };
}
