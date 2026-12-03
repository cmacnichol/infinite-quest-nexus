import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0141 campaign character matching migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0141_campaign_character_matching.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  type Values = { matching?: string | null; rules?: unknown };
  // Each case rolls back, so the shared schema is never downgraded. Other campaigns are removed so only this one is judged.
  async function attempt(values: Values) {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Matching migration')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Matching migration" } }]);
      try {
        await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,character_matching,non_character_rules) VALUES($1,$2,$3,'Matching migration',$4,$5::jsonb)",
          [campaign, owner, version, values.matching ?? null, JSON.stringify(values.rules ?? [])]);
      } catch (error) { outcome = error; throw rollback; }
      await client.query("DELETE FROM campaigns WHERE id<>$1", [campaign]);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    return outcome;
  }
  it("defaults to null matching and no Non-character rules", async () => {
    let row: Record<string, unknown> | undefined;
    await withTransaction(pool, async client => {
      const world = randomUUID(), version = randomUUID(), campaign = randomUUID();
      await client.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Defaults')", [world, owner]);
      await client.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [version, world, owner, { world: { title: "Defaults" } }]);
      await client.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title) VALUES($1,$2,$3,'Defaults')", [campaign, owner, version]);
      row = (await client.query("SELECT character_matching,non_character_rules FROM campaigns WHERE id=$1", [campaign])).rows[0];
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    expect(row).toEqual({ character_matching: null, non_character_rules: [] });
  });
  it("down succeeds when every campaign holds the defaults", async () => {
    expect(await attempt({})).toBe("ok");
  });
  it.each([[{ matching: "confident_v3" }], [{ matching: "strict" }], [{ rules: ["the crowd"] }]])("down migration refuses while matching data exists (%j)", async values => {
    expect(String(await attempt(values))).toContain("campaign matching settings in use");
  });
  it("rejects a matching value outside the allowed set", async () => {
    expect(String(await attempt({ matching: "loose" }))).toContain("campaigns_character_matching_check");
  });
  it("rejects Non-character rules that are not an array", async () => {
    expect(String(await attempt({ rules: { crowd: true } }))).toContain("campaigns_non_character_rules_check");
  });
});
