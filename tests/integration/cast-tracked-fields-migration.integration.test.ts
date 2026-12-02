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
  const insertEvent = (client: Parameters<Parameters<typeof withTransaction>[1]>[0], event: { payload: unknown[]; receipt: unknown }) => client.query(
    `INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
     VALUES($1,$2,$3,0,0,$4,$5,$6,$7)`, [randomUUID(), owner, randomUUID(), randomUUID(), "b".repeat(64),
    JSON.stringify(event.payload), JSON.stringify(event.receipt)]);
  const rollback = new Error("rollback");
  async function attempt(rows: [string, string][], events: { payload: unknown[]; receipt: unknown }[] = []) {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      await client.query("SET LOCAL session_replication_role = replica");
      for (const [field, value] of rows) await insert(client, field, value);
      for (const event of events) await insertEvent(client, event);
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
  it("down rejects a Starting Character state edit on a legacy field", async () => {
    let outcome: unknown = "ok";
    await withTransaction(pool, async client => {
      await client.query("SET LOCAL session_replication_role = replica");
      const campaignId = randomUUID(), characterId = randomUUID();
      await client.query(`INSERT INTO campaign_cast_characters(id,owner_user_id,campaign_id,origin,first_observed_turn)
        VALUES($1,$2,$3,$4,0)`, [characterId, owner, campaignId, JSON.stringify({ kind: "protagonist", selectedCharacterId: null })]);
      await client.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
        VALUES($1,$2,$3,0,0,$4,$5,$6,$7)`, [randomUUID(), owner, campaignId, randomUUID(), "b".repeat(64),
        JSON.stringify([{ command: { kind: "clear_override", characterId, field: "state.location" } }]), JSON.stringify({})]);
      try { await client.query(down); } catch (error) { outcome = error; }
      throw rollback;
    }).catch(error => { if (error !== rollback) throw error; });
    expect(String(outcome)).toContain("cast tracked fields in use");
  });
  describe("event journal", () => {
    const characterId = randomUUID();
    const evidence = { kind: "turn", turnId: randomUUID(), turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p1", quote: "q" };
    const observe = (field: string) => ({ command: { kind: "observe", characterId, field, value: "v", mode: "fact", speakerCharacterId: null, evidence, supersedesObservationId: null }, observationId: randomUUID() });
    const receipt = (character: Record<string, unknown> = {}) => ({ eventId: randomUUID(), revision: 1, characterIds: [characterId], observationIds: [],
      result: { character: { id: characterId, name: "Ana", aliases: [], profile: { "story.role": "guide" }, pinned: false, ignored: false, ...character }, revision: 1, boundary: { turnNumber: 1, timelineRevision: 0 } } });
    it("down succeeds when the journal holds only v5 commands and receipts", async () => {
      expect(await attempt([], [{ payload: [observe("story.role"), { command: { kind: "override", characterId, field: "state.location", value: "inn" } }],
        receipt: receipt({ fieldSources: { "story.role": "observation", "appearance.hair": "authored" } }) }, { payload: [observe("state.condition")], receipt: {} }])).toBe("ok");
    });
    it.each([
      ["a set_automation command", { payload: [{ command: { kind: "set_automation", characterId, autoPhoto: true } }], receipt: {} }],
      ["an observe command on a tracked field", { payload: [observe("appearance.hair")], receipt: {} }],
      ["an override command on a tracked field", { payload: [{ command: { kind: "override", characterId, field: "state.status", value: "dead" } }], receipt: {} }],
      ["a clear_override command on a tracked field", { payload: [{ command: { kind: "clear_override", characterId, field: "appearance.eyes" } }], receipt: {} }],
      ["a receipt character with automation", { payload: [observe("story.role")], receipt: receipt({ automation: { autoFleshOut: true, autoPhoto: false } }) }],
      ["a receipt profile with a tracked field", { payload: [observe("story.role")], receipt: receipt({ profile: { "state.status": "dead" } }) }],
      ["a receipt field source for state.status", { payload: [observe("story.role")], receipt: receipt({ fieldSources: { "state.status": "observation" } }) }],
      ["a receipt character with a photo", { payload: [observe("story.role")], receipt: receipt({ photo: { assetId: randomUUID(), source: "uploaded" } }) }],
      ["a receipt seed profile with a photo asset id", { payload: [observe("story.role")], receipt: receipt({ originProfile: { photoAssetId: randomUUID() } }) }]
    ])("down raises when the journal holds %s", async (_label, event) => {
      expect(String(await attempt([], [event]))).toContain("cast tracked fields in use");
    });
  });
});
