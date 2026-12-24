import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0139 campaign character settings migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0139_campaign_character_settings.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  type Values = { tracking?: string | null; flesh?: boolean; photo?: boolean };
  // Each case rolls back, so the shared schema is never downgraded. Other campaigns are removed so only this one is judged.
  async function attempt(values: Values) {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Settings migration')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Settings migration" } }]);
      try {
        await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,character_tracking,auto_flesh_out_new_characters,auto_photo_new_characters) VALUES($1,$2,$3,'Settings migration',$4,$5,$6)",
          [campaign, owner, version, values.tracking ?? null, values.flesh ?? false, values.photo ?? false]);
      } catch (error) { outcome = error; throw rollback; }
      await client.query("DELETE FROM campaigns WHERE id<>$1", [campaign]);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    return outcome;
  }
  it("defaults to null tracking, no Flesh out and a portrait", async () => {
    let row: Record<string, unknown> | undefined;
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Defaults')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Defaults" } }]);
      await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title) VALUES($1,$2,$3,'Defaults')", [campaign, owner, version]);
      row = (await client.query("SELECT character_tracking,auto_flesh_out_new_characters,auto_photo_new_characters FROM campaigns WHERE id=$1", [campaign])).rows[0];
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    expect(row).toEqual({ character_tracking: null, auto_flesh_out_new_characters: false, auto_photo_new_characters: true });
  });
  it("down succeeds when every campaign holds the defaults", async () => {
    expect(await attempt({})).toBe("ok");
  });
  it.each([[{ tracking: "track" }], [{ flesh: true }], [{ photo: true }]])("down raises when a setting is in use (%j)", async values => {
    expect(String(await attempt(values))).toContain("campaign character settings in use");
  });
  it("rejects a tracking value outside the allowed set", async () => {
    expect(String(await attempt({ tracking: "always" }))).toContain("campaigns_character_tracking_check");
  });
});
