import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { castEffectiveAliases, castPointOfViewEligible, type CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("cast v7 journal projection", () => {
  let pool: DatabasePool;
  let ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function fixture() {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Cast v7 fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ entities: [] })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Cast v7 fixture',3)",
      [campaignId, ownerUserId, worldVersionId]);
    await storeStartingProfile(pool, campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    return { scope: { ownerUserId, campaignId }, boundary: { turnNumber: 3, timelineRevision: 0 } };
  }

  /** Journal fixture data: no writer produces these commands in this release. */
  async function insertEvent(scope: { campaignId: string }, effectiveTurnNumber: number, commands: CastCommand[]) {
    const eventId = randomUUID();
    const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [scope.campaignId])).rows[0]!.revision);
    await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
      VALUES($1,$2,$3,$4,0,$5,$6,$7,$8)`, [eventId, ownerUserId, scope.campaignId, effectiveTurnNumber, `fixture:${eventId}`, "c".repeat(64),
      JSON.stringify(commands.map(command => ({ command }))), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
  }

  it("rebuilds a cast with v7 commands", async () => {
    const { scope, boundary } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    // Introduce the character at turn 1 so the historical boundary below can see it.
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [scope.campaignId]);
    const created = await repo.applyBatch(scope, { boundary: { ...boundary, turnNumber: 1 }, idempotencyKey: "create", commands: [
      { kind: "create", name: "Mara", aliases: ["The Smith"], origin: { kind: "manual" } }
    ] });
    await pool.query("UPDATE campaigns SET active_turn_number=3 WHERE id=$1", [scope.campaignId]);
    const characterId = created.characterIds[0]!;
    const protagonistId = (await repo.current(scope)).characters.find(person => person.origin.kind === "protagonist")!.id;
    const untouched = (await repo.detail(scope, characterId)).character;
    expect(untouched).not.toHaveProperty("pointOfViewEligible");
    expect(untouched).not.toHaveProperty("learnedAliases");

    await insertEvent(scope, 1, [
      { kind: "set_point_of_view_eligible", characterId, value: false },
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 1 },
      { kind: "set_point_of_view_eligible", characterId: protagonistId, value: false }
    ]);
    await insertEvent(scope, 2, [
      { kind: "learn_alias", characterId, alias: "The Widow", turnNumber: 2 },
      { kind: "learn_alias", characterId, alias: "red  HOOD", turnNumber: 2 },
      { kind: "learn_alias", characterId, alias: "the smith", turnNumber: 2 },
      { kind: "forget_alias", characterId, alias: "Never Learned" }
    ]);
    await insertEvent(scope, 3, [
      { kind: "set_point_of_view_eligible", characterId, value: true },
      { kind: "learn_alias", characterId, alias: "Gravedigger", turnNumber: 3 },
      { kind: "forget_alias", characterId, alias: "THE WIDOW" }
    ]);
    await pool.query("DELETE FROM campaign_cast_profiles WHERE campaign_id=$1", [scope.campaignId]);

    const rebuilt = await repo.rebuild(scope);
    const detail = (await repo.detail(scope, characterId)).character;
    expect(detail.pointOfViewEligible).toBe(true);
    expect(detail.learnedAliases).toEqual([{ alias: "Red Hood", learnedFromTurn: 1 }, { alias: "Gravedigger", learnedFromTurn: 3 }]);
    expect(castEffectiveAliases(detail)).toEqual(["The Smith", "Red Hood", "Gravedigger"]);
    expect(rebuilt.characters.find(person => person.id === characterId)).toMatchObject({ pointOfViewEligible: true });
    // Ruling 1: the Starting Character's stored value is ignored, and it remains a Point-of-View Candidate.
    const protagonist = rebuilt.characters.find(person => person.id === protagonistId)!;
    expect(protagonist).not.toHaveProperty("pointOfViewEligible");
    expect(castPointOfViewEligible(protagonist)).toBe(true);
    // Effective commands change the character revision (2 at turn 1, 1 at turn 2, 3 at turn 3); the four no-ops do not.
    expect(detail.revision).toBe(untouched.revision + 6);

    const historical = await repo.loadSnapshot(scope, { turnNumber: 1, timelineRevision: 0 });
    expect(historical.characters.find(person => person.id === characterId)).toMatchObject({
      pointOfViewEligible: false, learnedAliases: [{ alias: "Red Hood", learnedFromTurn: 1 }] });
  });

  it("refuses to write v7 commands through the generic batch writer", async () => {
    const { scope, boundary } = await fixture();
    const repo = createPostgresCampaignCastRepository(pool);
    const created = await repo.applyBatch(scope, { boundary, idempotencyKey: "create", commands: [
      { kind: "create", name: "Mara", aliases: [], origin: { kind: "manual" } }
    ] });
    const characterId = created.characterIds[0]!;
    for (const command of [
      { kind: "set_point_of_view_eligible", characterId, value: true },
      { kind: "learn_alias", characterId, alias: "Red Hood", turnNumber: 3 },
      { kind: "forget_alias", characterId, alias: "Red Hood" }
    ] satisfies CastCommand[]) {
      await expect(repo.applyBatch(scope, { boundary, idempotencyKey: `write:${command.kind}`, commands: [command] })).rejects.toThrow(/not available/u);
    }
  });
});
