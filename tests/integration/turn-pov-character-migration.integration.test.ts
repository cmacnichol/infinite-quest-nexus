import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0137 turn point-of-view character migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0137_turn_pov_character.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  // Each case rolls back, so the shared schema is never downgraded.
  async function attempt(povCharacterId: string | null) {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Pov migration')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Pov migration" } }]);
      await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title) VALUES($1,$2,$3,'Pov migration')", [campaign, owner, version]);
      await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,action,narration,pov_character_id) VALUES($1,$2,$3,1,'a','n',$4)", [randomUUID(), owner, campaign, povCharacterId]);
      await client.query("UPDATE turns SET pov_character_id=NULL WHERE pov_character_id IS NOT NULL AND campaign_id<>$1", [campaign]);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    return outcome;
  }
  it("down succeeds when every pov_character_id is null", async () => {
    expect(await attempt(null)).toBe("ok");
  });
  it("down raises when a pov_character_id exists", async () => {
    expect(String(await attempt(randomUUID()))).toContain("turn point-of-view characters in use");
  });
});
