import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { storyOnlyPromptSnapshot } from "../../packages/story-engine/src/index.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0143 story-only-v2 migration", () => {
  let pool: DatabasePool, owner: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    down = (await readFile(resolve("database/migrations/0143_story_only_v2.sql"), "utf8")).split("-- Down Migration")[1]!;
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  const policy = (protocolVersion: string) => ({ version: 1, playMode: "story_only", turnControlStyle: "flexible_scene", protocolVersion, prompts: storyOnlyPromptSnapshot("story-only-v1") });

  it("0143 accepts v2 policies and its down migration refuses while they exist", async () => {
    const results: Record<string, unknown> = {};
    await withTransaction(pool, async client => {
      // Foreign keys are not the subject; the CHECK constraints are.
      await client.query("SET LOCAL session_replication_role = replica");
      await client.query("DELETE FROM generation_jobs WHERE generation_policy->>'protocolVersion'='story-only-v2'");
      await client.query("DELETE FROM turns WHERE generation_policy->>'protocolVersion'='story-only-v2'");
      const insert = async (protocolVersion: string) => {
        await client.query("SAVEPOINT attempt");
        try {
          await client.query("INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,generation_policy) VALUES($1,$2,$3,$4,1,'v2 fixture',$5::jsonb)",
            [owner, randomUUID(), randomUUID(), randomUUID(), JSON.stringify(policy(protocolVersion))]);
          await client.query("RELEASE SAVEPOINT attempt");
          return "ok";
        } catch (error) { await client.query("ROLLBACK TO SAVEPOINT attempt"); return error; }
      };
      const runDown = async () => {
        await client.query("SAVEPOINT down");
        try { await client.query(down); await client.query("RELEASE SAVEPOINT down"); return "ok"; }
        catch (error) { await client.query("ROLLBACK TO SAVEPOINT down"); return error; }
      };
      results.v1 = await insert("story-only-v1");
      results.v2 = await insert("story-only-v2");
      results.v3 = await insert("story-only-v3");
      results.refused = await runDown();
      await client.query("DELETE FROM generation_jobs WHERE generation_policy->>'protocolVersion'='story-only-v2'");
      results.downOk = await runDown();
      results.v2AfterDown = await insert("story-only-v2");
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    expect(results.v1).toBe("ok");
    expect(results.v2).toBe("ok");
    expect(results.v3).toMatchObject({ code: "23514" });
    expect(results.refused).toMatchObject({ message: expect.stringContaining("story-only-v2 policies in use") });
    expect(results.downOk).toBe("ok");
    expect(results.v2AfterDown).toMatchObject({ code: "23514" });
  });
});
