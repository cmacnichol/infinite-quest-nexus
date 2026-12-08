import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabaseClient, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("0144 Starting Character cast rows migration", () => {
  let pool: DatabasePool, owner: string, up: string, down: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 2);
    await migrateDatabase(pool, resolve("database/migrations"));
    owner = await initialOwnerId(pool);
    const sql = await readFile(resolve("database/migrations/0144_starting_character_cast_rows.sql"), "utf8");
    [up, down] = [sql.split("-- Down Migration")[0]!, sql.split("-- Down Migration")[1]!];
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  const rollback = new Error("rollback");
  const inRollback = (run: (client: DatabaseClient) => Promise<void>) =>
    withTransaction(pool, run).catch(error => { if (error !== rollback) throw error; });

  async function seedCampaign(client: DatabaseClient, selectedCharacterId: string | null) {
    const world = (await client.query<{ id: string }>("INSERT INTO worlds(owner_user_id,title) VALUES ($1,'0144 test') RETURNING id", [owner])).rows[0]!;
    const version = (await client.query<{ id: string }>("INSERT INTO world_versions(world_id,owner_user_id,version_number,content) VALUES ($1,$2,1,'{}') RETURNING id", [world.id, owner])).rows[0]!;
    const campaign = (await client.query<{ id: string }>("INSERT INTO campaigns(owner_user_id,world_version_id,title,selected_character_id) VALUES ($1,$2,'0144 test',$3) RETURNING id", [owner, version.id, selectedCharacterId])).rows[0]!;
    // Models a campaign created before every campaign owned its cast rows.
    await client.query("DELETE FROM campaign_cast_characters WHERE campaign_id=$1", [campaign.id]);
    await client.query("DELETE FROM campaign_cast_state WHERE campaign_id=$1", [campaign.id]);
    return campaign.id;
  }
  async function seedTurn(client: DatabaseClient, campaignId: string, turnNumber: number, pov: string | null) {
    return (await client.query<{ id: string }>("INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,pov_character_id) VALUES ($1,$2,$3,'a','n',$4) RETURNING id", [owner, campaignId, turnNumber, pov])).rows[0]!.id;
  }
  const protagonists = async (client: DatabaseClient, campaignId: string) =>
    (await client.query<{ id: string; origin: unknown; first_observed_turn: number }>("SELECT id,origin,first_observed_turn FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'", [campaignId])).rows;
  const stateCount = async (client: DatabaseClient, campaignId: string) =>
    (await client.query<{ count: number }>("SELECT count(*)::int AS count FROM campaign_cast_state WHERE campaign_id=$1", [campaignId])).rows[0]!.count;

  it("0144 backfills the cast state and Starting Character row for campaigns without them", async () => {
    await inRollback(async client => {
      const withSelection = await seedCampaign(client, "hero");
      const withoutSelection = await seedCampaign(client, null);
      expect(await stateCount(client, withSelection)).toBe(0);
      expect(await protagonists(client, withSelection)).toHaveLength(0);
      await client.query(up);
      for (const [id, selected] of [[withSelection, "hero"], [withoutSelection, null]] as const) {
        expect(await stateCount(client, id)).toBe(1);
        const rows = await protagonists(client, id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ origin: { kind: "protagonist", selectedCharacterId: selected }, first_observed_turn: 0 });
      }
      throw rollback;
    });
  });

  it("0144 fills null turn Point-of-View ids with the Starting Character's cast id and keeps non-null ids", async () => {
    await inRollback(async client => {
      const campaignId = await seedCampaign(client, "hero");
      const keptPov = randomUUID();
      const nullTurn = await seedTurn(client, campaignId, 1, null);
      const keptTurn = await seedTurn(client, campaignId, 2, keptPov);
      await client.query(up);
      const startingId = (await protagonists(client, campaignId))[0]!.id;
      const povOf = async (id: string) => (await client.query<{ pov_character_id: string | null }>("SELECT pov_character_id FROM turns WHERE id=$1", [id])).rows[0]!.pov_character_id;
      expect(await povOf(nullTurn)).toBe(startingId);
      expect(await povOf(keptTurn)).toBe(keptPov);
      throw rollback;
    });
  });

  it("0144 is idempotent when the rows already exist", async () => {
    await inRollback(async client => {
      const campaignId = await seedCampaign(client, "hero");
      const turn = await seedTurn(client, campaignId, 1, null);
      await client.query(up);
      const first = await protagonists(client, campaignId);
      await client.query(up);
      expect(await protagonists(client, campaignId)).toEqual(first);
      expect(await stateCount(client, campaignId)).toBe(1);
      expect((await client.query("SELECT pov_character_id FROM turns WHERE id=$1", [turn])).rows[0].pov_character_id).toBe(first[0]!.id);
      throw rollback;
    });
  });

  it("0144 down leaves the backfilled rows and ids in place", async () => {
    await inRollback(async client => {
      const campaignId = await seedCampaign(client, "hero");
      const turn = await seedTurn(client, campaignId, 1, null);
      await client.query(up);
      const rows = await protagonists(client, campaignId);
      await client.query(down);
      expect(await protagonists(client, campaignId)).toEqual(rows);
      expect(await stateCount(client, campaignId)).toBe(1);
      expect((await client.query("SELECT pov_character_id FROM turns WHERE id=$1", [turn])).rows[0].pov_character_id).toBe(rows[0]!.id);
      throw rollback;
    });
  });
});
