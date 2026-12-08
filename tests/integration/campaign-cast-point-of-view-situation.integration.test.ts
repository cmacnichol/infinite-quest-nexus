import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captureCastGenerationSnapshotWithClient, createPostgresCampaignCastRepository, readPointOfViewSituationWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { POINT_OF_VIEW_SITUATION_VERSION } from "../../packages/contracts/src/campaign-cast-context.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { removeCast, storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("Point-of-View situation read", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function campaign() {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Point-of-View situation')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Point-of-View situation" } })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Point-of-View situation',1)",
      [campaignId, ownerUserId, worldVersionId]);
    await storeStartingProfile(pool, campaignId, { name: "Iven", profile: { story: { role: "courier" } } });
    return { ownerUserId, campaignId };
  }

  async function fixture() {
    const scope = await campaign();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const turns = new Map<number, { turnId: string; narration: string }>();
    /** Makes `turnNumber` the active turn, adding its narration. */
    const advance = async (turnNumber: number) => {
      const turnId = randomUUID(), narration = `Iven acts on turn ${turnNumber}.`;
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [turnId, ownerUserId, scope.campaignId, turnNumber, narration]);
      await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [scope.campaignId, turnNumber]);
      turns.set(turnNumber, { turnId, narration });
    };
    await advance(1);
    const hero = (await repo.current(scope)).characters.find(item => item.origin.kind === "protagonist")!;
    const observe = async (field: "state.location" | "state.condition" | "state.clothing" | "story.goals" | "state.status", value: string, turnNumber: number) => {
      const { turnId, narration } = turns.get(turnNumber)!;
      await repo.applyBatch(scope, { boundary: { turnNumber, timelineRevision: 0 }, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: hero.id, field, value,
        mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId, turnNumber, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] });
    };
    const edit = async (setOverrides: Record<string, string>) => {
      const current = await repo.current(scope);
      return repo.edit(scope, hero.id, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find(item => item.id === hero.id)!.revision, idempotencyKey: randomUUID(), setOverrides });
    };
    const read = (turnNumber: number) => withTransaction(pool, client => readPointOfViewSituationWithClient(client, scope, { boundary: { turnNumber, timelineRevision: 0 } }));
    return { scope, repo, hero, advance, observe, edit, read };
  }

  it("returns the Starting Character with location from a fact Observation dated by its turn", async () => {
    const f = await fixture();
    await f.observe("state.location", "the harbor", 1);
    expect(await f.read(1)).toEqual({ version: POINT_OF_VIEW_SITUATION_VERSION, characterId: f.hero.id, name: f.hero.name, asOfTurn: 1,
      fields: [{ field: "state.location", value: "the harbor", source: "observation", turnNumber: 1 }] });
  });

  it("a State Edit holds until a later turn's Observation replaces it", async () => {
    const f = await fixture();
    await f.advance(2);
    await f.edit({ "state.location": "the docks" });
    await f.advance(3);
    expect((await f.read(3))!.fields).toEqual([{ field: "state.location", value: "the docks", source: "user_edit", turnNumber: 2 }]);
    await f.observe("state.location", "the palace", 3);
    const block = (await f.read(3))!;
    expect(block.asOfTurn).toBe(3);
    expect(block.fields).toEqual([{ field: "state.location", value: "the palace", source: "observation", turnNumber: 3 }]);
  });

  it("includes state.status dead", async () => {
    const f = await fixture();
    await f.observe("state.condition", "wounded", 1);
    await f.edit({ "state.status": "dead" });
    const block = await f.read(1);
    expect(block).not.toBeNull();
    expect(block!.fields).toEqual([
      { field: "state.condition", value: "wounded", source: "observation", turnNumber: 1 },
      { field: "state.status", value: "dead", source: "user_edit", turnNumber: 1 }
    ]);
  });

  it("returns null when the campaign has no Starting Character cast row", async () => {
    const scope = await campaign();
    await removeCast(pool, scope.campaignId);
    expect(await withTransaction(pool, client => readPointOfViewSituationWithClient(client, scope, { boundary: { turnNumber: 1, timelineRevision: 0 } }))).toBeNull();
  });

  it("ignores evidence after the boundary turn", async () => {
    const f = await fixture();
    await f.observe("story.goals", "Deliver the letter", 1);
    await f.advance(2);
    await f.observe("story.goals", "Find the ferryman", 2);
    await f.observe("state.clothing", "a grey cloak", 2);
    await f.edit({ "state.condition": "winded" });
    expect((await f.read(1))!.fields).toEqual([{ field: "story.goals", value: "Deliver the letter", source: "observation", turnNumber: 1 }]);
    expect((await f.read(2))!.fields).toEqual([
      { field: "state.condition", value: "winded", source: "user_edit", turnNumber: 2 },
      { field: "state.clothing", value: "a grey cloak", source: "observation", turnNumber: 2 },
      { field: "story.goals", value: "Find the ferryman", source: "observation", turnNumber: 2 }
    ]);
  });

  it("rejects a Starting Character goals State Edit longer than the 600 characters the block sends", async () => {
    const f = await fixture();
    await expect(f.edit({ "story.goals": "g".repeat(601) })).rejects.toMatchObject({ code: "cast_invalid_request", fields: [{ path: "story.goals", code: "too_big" }] });
    await f.edit({ "story.goals": "g".repeat(600) });
    expect((await f.read(1))!.fields).toEqual([{ field: "story.goals", value: "g".repeat(600), source: "user_edit", turnNumber: 1 }]);
  });

  it("cast-context-v2 capture does not throw when a character has a state.status State Edit", async () => {
    const f = await fixture();
    await f.observe("state.location", "the harbor", 1);
    await f.edit({ "state.status": "missing" });
    const { snapshot } = await withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: false, version: "cast-context-v2" }));
    const fiction = snapshot.fiction!.find(item => item.characterId === f.hero.id)!;
    expect(fiction.fields).toContainEqual(expect.objectContaining({ field: "state.location", value: "the harbor" }));
    expect(snapshot.fiction!.flatMap(item => item.fields).some(item => (item.field as string) === "state.status")).toBe(false);
  });
});
