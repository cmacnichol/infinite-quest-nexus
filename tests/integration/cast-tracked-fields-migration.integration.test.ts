import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0136 cast tracked fields migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0136_cast_tracked_fields.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  // Each case runs in a transaction that is rolled back, so the shared schema is never downgraded.
  const insert = (client: Parameters<Parameters<typeof withTransaction>[1]>[0], field: string, value: string) => client.query(
    `INSERT INTO campaign_cast_observations(id,owner_user_id,campaign_id,character_id,event_id,field,value,mode,evidence)
     VALUES($1,$2,$3,$4,$5,$6,$7,'fact',$8)`, [randomUUID(), owner, randomUUID(), randomUUID(), randomUUID(), field, value,
    JSON.stringify({ kind: "turn", turnId: randomUUID(), turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "q" })]);
  const rollback = new Error("rollback");
  async function attempt(rows: [string, string][]) {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      await client.query("SET LOCAL session_replication_role = replica");
      for (const [field, value] of rows) await insert(client, field, value);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    return outcome;
  }
  it("up: accepts a tracked field and a valid status, rejects an unknown status", async () => {
    expect(await attempt([["appearance.hair", "red"], ["state.status", "dead"]]).then(() => "ran")).toBe("ran");
    await expect(attempt([["state.status", "asleep"]])).rejects.toThrow(/status_value_check/u);
  });
  it("down succeeds when no new-field rows exist", async () => {
    expect(await attempt([["story.role", "guide"]])).toBe("ok");
  });
  it("down raises when a new-field row exists", async () => {
    expect(String(await attempt([["appearance.hair", "red"]]))).toContain("cast tracked fields in use");
  });
});
