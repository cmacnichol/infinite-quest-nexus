import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0138 cast character photos migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0138_cast_character_photos.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  // Each case rolls back, so the shared schema is never downgraded.
  async function attempt(withPhoto: boolean | "history" | "two_current" | "backwards", source = "uploaded") {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID(), asset = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Photo migration')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Photo migration" } }]);
      await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title) VALUES($1,$2,$3,'Photo migration')", [campaign, owner, version]);
      await client.query(`INSERT INTO assets(id,owner_user_id,content_hash,storage_driver,storage_path,mime_type,byte_length) VALUES($1,$2,$3,'filesystem',$4,'image/png',20)`,
        [asset, owner, randomUUID().replaceAll("-", "").padEnd(64, "0"), `synthetic/${asset}.png`]);
      if (withPhoto) {
        const character = randomUUID();
        const insert = (setAt: string, supersededAt: string | null) => client.query(`INSERT INTO campaign_cast_character_photos(owner_user_id,campaign_id,character_id,asset_id,source,set_at,superseded_at)
          VALUES($1,$2,$3,$4,$5,$6,$7)`, [owner, campaign, character, asset, source, setAt, supersededAt]);
        try {
          if (withPhoto === "history") await insert("2026-11-01T00:00:00Z", "2026-11-02T00:00:00Z");
          if (withPhoto === "two_current") await insert("2026-11-01T00:00:00Z", null);
          if (withPhoto === "backwards") await insert("2026-11-02T00:00:00Z", "2026-11-01T00:00:00Z");
          else await insert("2026-11-03T00:00:00Z", null);
          if (withPhoto === "history") await client.query("DELETE FROM campaign_cast_character_photos WHERE campaign_id=$1 AND superseded_at IS NULL", [campaign]);
        } catch (error) { outcome = error; throw rollback; }
      }
      await client.query("DELETE FROM campaign_cast_character_photos WHERE campaign_id<>$1", [campaign]);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    return outcome;
  }
  it("down succeeds when no photo exists", async () => {
    expect(await attempt(false)).toBe("ok");
  });
  it("down raises when a photo exists", async () => {
    expect(String(await attempt(true))).toContain("cast character photos in use");
  });
  it("down raises when only a superseded (history) row exists", async () => {
    expect(String(await attempt("history"))).toContain("cast character photos in use");
  });
  it("allows at most one current link per character", async () => {
    expect(String(await attempt("two_current"))).toContain("campaign_cast_character_photos_current_idx");
  });
  it("rejects a link superseded before it was set", async () => {
    expect(String(await attempt("backwards"))).toContain("campaign_cast_character_photos_history_order");
  });
  it("rejects a source outside the allowed set", async () => {
    expect(String(await attempt(true, "ai"))).toContain("campaign_cast_character_photos_source_check");
  });
});
