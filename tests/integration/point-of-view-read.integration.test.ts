import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { applyCastBoundaryChange, copyCampaignCast, copyTurnPovCharacters } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import Fastify from "fastify";
import type { PointOfViewSelection } from "../../packages/contracts/src/point-of-view.js";
import { readTurnPage } from "../../packages/database/src/play-loop-read-repository.js";
import { createPostgresReaderHistoryRepository } from "../../packages/database/src/reader-history-repository.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { assertPointOfViewCharacter, hasSwitchedPointOfView, readPointOfViewContext, readTurnLeaders, resolvePointOfViewDefault,
  type PointOfViewCheck } from "../../packages/database/src/point-of-view-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { removeCast, storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("who a turn belongs to", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  async function emptyCampaign(activeTurnNumber = 0) {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID();
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Point of view')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Point of view" } })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Point of view',$4)",
      [campaignId, ownerUserId, worldVersionId, activeTurnNumber]);
    await storeStartingProfile(pool, campaignId, { name: "Alden", profile: { story: { role: "courier" } } });
    return { ownerUserId, campaignId };
  }

  async function fixture() {
    const scope = await emptyCampaign();
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const alden = await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
    const turnIds: string[] = [];
    const fences = async () => { const current = await repo.current(scope); return { current, base: { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() } }; };
    const revision = async (id: string) => (await repo.detail(scope, id)).character.revision;
    const edit = async (id: string, change: Record<string, unknown>) => repo.edit(scope, id, { ...(await fences()).base, expectedCharacterRevision: await revision(id), ...change } as never);
    return {
      scope, repo, alden, turnIds, edit,
      async create(name: string, eligible = true) {
        const id = (await repo.create(scope, { ...(await fences()).base, name, aliases: [], profile: {} })).character.id;
        if (eligible) await edit(id, { pointOfViewEligible: true });
        return id;
      },
      /** Adds the next accepted turn, led by this Cast id. Null is a turn from before the id was recorded. */
      async turn(leader: string | null) {
        const id = randomUUID(), number = turnIds.length + 1, narration = `You act in turn ${number}.`;
        await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration,pov_character_id) VALUES($1,$2,$3,$4,$5,$6)",
          [id, ownerUserId, scope.campaignId, number, narration, leader]);
        await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [scope.campaignId, number]);
        turnIds.push(id);
        return id;
      },
      async observe(characterId: string, field: "story.role", value: string, turnNumber: number) {
        const narration = `You act in turn ${turnNumber}.`;
        await repo.applyBatch(scope, { boundary: { turnNumber, timelineRevision: (await repo.current(scope)).boundary.timelineRevision }, idempotencyKey: randomUUID(),
          commands: [{ kind: "observe", characterId, field, value, mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
            evidence: { kind: "turn", turnId: turnIds[turnNumber - 1]!, turnNumber, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration } }] });
      },
      async merge(sourceCharacterId: string, targetId: string) {
        const merged = await repo.merge!(scope, targetId, { ...(await fences()).base, expectedCharacterRevision: await revision(targetId),
          expectedSourceCharacterRevision: await revision(sourceCharacterId), sourceCharacterId, reviewedAliases: [], choices: {} });
        return merged.character.activeMerges!.at(-1)!.mergeEventId;
      },
      async undoMerge(sourceCharacterId: string, targetId: string, mergeEventId: string) {
        const { current, base } = await fences();
        await repo.unmerge!(scope, targetId, { ...base, mergeEventId, expectedCharacterRevision: await revision(targetId),
          expectedSourceCharacterRevision: current.characters.find((person) => person.id === sourceCharacterId)!.revision });
      },
      async remove(id: string) { await repo.changeRemoval!(scope, id, "remove", { ...(await fences()).base, expectedCharacterRevision: await revision(id) }); },
      default: (throughTurn = turnIds.length, contextAvailable = true) => withTransaction(pool, (client) => resolvePointOfViewDefault(client, scope, { throughTurn, contextAvailable })),
      check: (characterId: string, check: PointOfViewCheck = "submission", options: { playMode?: "game" | "story_only"; contextAvailable?: boolean; baseTurnNumber?: number; skipEligibility?: boolean } = {}) =>
        withTransaction(pool, (client) => assertPointOfViewCharacter(client, scope, { characterId, check, playMode: "story_only", contextAvailable: true, ...options })),
      context: (characterId: string, baseTurnNumber = turnIds.length) => withTransaction(pool, (client) => readPointOfViewContext(client, scope, { characterId, baseTurnNumber })),
      history: async (baseTurnNumber = turnIds.length) => (await withTransaction(pool, (client) => readPointOfViewContext(client, scope, { characterId: alden, baseTurnNumber }))).history,
      switched: (throughTurn = turnIds.length) => withTransaction(pool, (client) => hasSwitchedPointOfView(client, scope, throughTurn)),
      led: (characterIds: string[], throughTurn = turnIds.length) => withTransaction(pool, async (client) => (await readTurnLeaders(client, scope, throughTurn)).ledTurnIds(characterIds))
    };
  }

  it("defaults to the latest accepted turn's character, and a null id is the Starting Character", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    expect(await f.default()).toEqual({ characterId: f.alden, startingCharacterId: f.alden, recordedCharacterId: null, fallback: null });
    await f.turn(null);
    expect(await f.default()).toMatchObject({ characterId: f.alden, recordedCharacterId: null, fallback: null });
    expect(await f.switched()).toBe(false);
    await f.turn(mara);
    expect(await f.default()).toEqual({ characterId: mara, startingCharacterId: f.alden, recordedCharacterId: mara, fallback: null });
    expect(await f.default(1)).toMatchObject({ characterId: f.alden });
    expect(await f.switched()).toBe(true);
    expect(await f.switched(1)).toBe(false);
    await f.turn(f.alden);
    expect(await f.default()).toMatchObject({ characterId: f.alden, fallback: null });
    expect(await f.switched()).toBe(true);
  });

  it("follows a merge when the target is eligible, otherwise uses the Starting Character", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin"), plain = await f.create("Plain", false);
    await f.turn(mara);
    const event = await f.merge(mara, marin);
    expect(await f.default()).toMatchObject({ characterId: marin, recordedCharacterId: mara, fallback: { reason: "merged", previousName: "Mara" } });
    await f.undoMerge(mara, marin, event);
    expect(await f.default()).toMatchObject({ characterId: mara, fallback: null });
    await f.merge(mara, plain);
    // A merge does not pass the tick on to its target.
    expect(await f.default()).toMatchObject({ characterId: f.alden, fallback: { reason: "not_eligible", previousName: "Mara" } });
  });

  it("falls back to the Starting Character and names the previous one", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    await f.turn(mara);
    expect(await f.default(1, false)).toMatchObject({ characterId: f.alden, fallback: { reason: "context_off", previousName: "Mara" } });
    await f.edit(mara, { pointOfViewEligible: false });
    expect(await f.default()).toMatchObject({ characterId: f.alden, fallback: { reason: "not_eligible", previousName: "Mara" } });
    await f.remove(mara);
    expect(await f.default()).toMatchObject({ characterId: f.alden, fallback: { reason: "unavailable", previousName: "Mara" } });
  });

  it("refuses another campaign's character id and another owner's", async () => {
    const f = await fixture(), other = await fixture(), stranger = await other.create("Stranger");
    await expect(f.check(stranger)).rejects.toMatchObject({ code: "pov_not_in_cast" });
    await expect(f.check(other.alden)).rejects.toMatchObject({ code: "pov_not_in_cast" });
    await expect(f.check(randomUUID())).rejects.toMatchObject({ code: "pov_not_in_cast" });
    const foreign = { ...f.scope, ownerUserId: randomUUID() };
    await expect(withTransaction(pool, (client) => assertPointOfViewCharacter(client, foreign,
      { characterId: f.alden, check: "submission", playMode: "story_only", contextAvailable: true }))).rejects.toThrow();
  });

  it("refuses removed, merged, unticked, Game mode and missing context with their codes, in that order", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin"), plain = await f.create("Plain", false), gone = await f.create("Gone");
    expect(await f.check(mara)).toEqual({ characterId: mara, isStartingCharacter: false });
    await expect(f.check(mara, "submission", { contextAvailable: false })).rejects.toMatchObject({ code: "pov_context_unavailable" });
    await expect(f.check(mara, "submission", { playMode: "game", contextAvailable: false })).rejects.toMatchObject({ code: "pov_game_mode" });
    await expect(f.check(plain, "submission", { playMode: "game" })).rejects.toMatchObject({ code: "pov_not_eligible" });
    await f.remove(gone);
    await expect(f.check(gone, "submission", { playMode: "game" })).rejects.toMatchObject({ code: "pov_character_unavailable" });
    await f.merge(mara, marin);
    await expect(f.check(mara)).rejects.toMatchObject({ code: "pov_character_unavailable" });
  });

  it("checks less for a replacement and at commit", async () => {
    const f = await fixture(), mara = await f.create("Mara"), plain = await f.create("Plain", false);
    expect(await f.check(plain, "replacement")).toMatchObject({ characterId: plain });
    await expect(f.check(plain, "commit")).rejects.toMatchObject({ code: "pov_not_eligible" });
    expect(await f.check(plain, "commit", { skipEligibility: true })).toMatchObject({ characterId: plain });
    expect(await f.check(mara, "commit", { contextAvailable: false })).toMatchObject({ characterId: mara });
    await expect(f.check(mara, "commit", { playMode: "game" })).rejects.toMatchObject({ code: "pov_game_mode" });
    await expect(f.check(mara, "replacement", { contextAvailable: false })).rejects.toMatchObject({ code: "pov_context_unavailable" });
  });

  it("the Starting Character passes every check, in Game mode and without context", async () => {
    const f = await fixture();
    for (const check of ["submission", "replacement", "commit"] as const) {
      expect(await f.check(f.alden, check, { playMode: "game", contextAvailable: false })).toEqual({ characterId: f.alden, isStartingCharacter: true });
    }
  });

  it("accepts a dead or departed candidate", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    await f.turn(null);
    for (const status of ["dead", "departed"]) {
      await f.edit(mara, { setOverrides: { "state.status": status } });
      expect(await f.check(mara)).toMatchObject({ characterId: mara });
    }
  });

  it("a replacement follows a merge made at the replaced turn when the target existed at the base turn", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin");
    await f.turn(null); await f.turn(mara);
    await f.merge(mara, marin);
    expect(await f.check(mara, "replacement", { baseTurnNumber: 1 })).toEqual({ characterId: marin, isStartingCharacter: false });
  });

  it("refuses a replacement whose merge target first appeared in the replaced turn", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    await f.turn(null); await f.turn(mara);
    const late = await f.create("Late arrival");
    await f.merge(mara, late);
    await expect(f.check(mara, "replacement", { baseTurnNumber: 1 })).rejects.toMatchObject({ code: "pov_character_unavailable" });
  });

  it("lists runs, and they survive a merge and Undo merge and end at the rewound turn", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin");
    for (const leader of [null, f.alden, mara, marin, f.alden]) await f.turn(leader);
    const alden = (fromTurn: number, toTurn: number) => ({ name: "Alden", fromTurn, toTurn });
    const before = { version: "point-of-view-history-v1", latestTurnCharacter: "Alden", earlier: null,
      runs: [alden(1, 2), { name: "Mara", fromTurn: 3, toTurn: 3 }, { name: "Marin", fromTurn: 4, toTurn: 4 }, alden(5, 5)] };
    expect(await f.history()).toEqual(before);
    const event = await f.merge(mara, marin);
    expect(await f.history()).toEqual({ ...before, runs: [alden(1, 2), { name: "Marin", fromTurn: 3, toTurn: 4 }, alden(5, 5)] });
    await f.undoMerge(mara, marin, event);
    expect(await f.history()).toEqual(before);
    await withTransaction(pool, async (client) => {
      await client.query("DELETE FROM turns WHERE campaign_id=$1 AND turn_number>3", [f.scope.campaignId]);
      await client.query("UPDATE campaigns SET active_turn_number=3 WHERE id=$1", [f.scope.campaignId]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 3, changeKey: randomUUID() });
    });
    expect(await f.history(3)).toEqual({ ...before, latestTurnCharacter: "Mara", runs: before.runs.slice(0, 2) });
    expect(await f.history(0)).toEqual({ ...before, runs: [] });
  });

  it("reports a switch against the base turn and the last three leaders, newest first", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin");
    expect(await f.context(f.alden, 0)).toMatchObject({ switch: null, recentLeaderIds: [] });
    expect(await f.context(mara, 0)).toMatchObject({ switch: { name: "Mara" } });
    for (const leader of [null, mara, marin, f.alden]) await f.turn(leader);
    expect(await f.context(f.alden)).toMatchObject({ switch: null, recentLeaderIds: [f.alden, marin, mara] });
    expect(await f.context(mara, 3)).toMatchObject({ switch: { name: "Mara" }, recentLeaderIds: [marin, mara, f.alden] });
    await f.merge(mara, marin);
    expect(await f.context(marin, 2)).toMatchObject({ switch: null, recentLeaderIds: [marin, f.alden] });
  });

  it("keeps the 24 latest runs and reduces older ones to names", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    for (let index = 0; index < 27; index++) await f.turn(index % 2 ? mara : f.alden);
    const history = await f.history();
    expect(history.runs).toHaveLength(24);
    expect(history.runs[0]).toEqual({ name: "Mara", fromTurn: 4, toTurn: 4 });
    expect(history.earlier).toEqual({ toTurn: 3, names: ["Alden", "Mara"] });
  });

  it("a branch keeps its runs", async () => {
    const f = await fixture(), mara = await f.create("Mara");
    for (const leader of [null, mara, f.alden]) await f.turn(leader);
    const branch = await emptyCampaign(2), copies = new Map([[f.turnIds[0]!, randomUUID()], [f.turnIds[1]!, randomUUID()]]);
    await removeCast(pool, branch.campaignId);
    await withTransaction(pool, async (client) => {
      for (const [index, id] of [...copies.values()].entries()) await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)",
        [id, ownerUserId, branch.campaignId, index + 1, `You act in turn ${index + 1}.`]);
      const { characterIds } = await copyCampaignCast(client, f.scope, branch, 2, copies);
      await copyTurnPovCharacters(client, f.scope, branch, copies, characterIds);
    });
    // The profile is not part of the cast copy; a branch stores it after the cast.
    await storeStartingProfile(pool, branch.campaignId, { name: "Alden", profile: { story: { role: "courier" } } });
    expect((await withTransaction(pool, (client) => readPointOfViewContext(client, branch, { characterId: randomUUID(), baseTurnNumber: 2 }))).history.runs)
      .toEqual([{ name: "Alden", fromTurn: 1, toTurn: 1 }, { name: "Mara", fromTurn: 2, toTurn: 2 }]);
  });

  it("finds led turns through a merge, reads null as the Starting Character and stops at the cutoff", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin");
    const [first, second, third, fourth] = [await f.turn(null), await f.turn(mara), await f.turn(marin), await f.turn(f.alden)];
    expect(await f.led([f.alden])).toEqual([first, fourth]);
    expect(await f.led([f.alden], 3)).toEqual([first]);
    expect(await f.led([marin])).toEqual([third]);
    await f.merge(mara, marin);
    expect(await f.led([marin])).toEqual([second, third]);
    expect(await f.led([mara])).toEqual([second, third]);
    expect(await f.led([])).toEqual([]);
  });

  it("says whether somebody else led, through a merge", async () => {
    const f = await fixture(), mara = await f.create("Mara"), marin = await f.create("Marin");
    const othersLed = (characterId: string, throughTurn: number) => withTransaction(pool, async (client) => (await readTurnLeaders(client, f.scope, throughTurn)).othersLed(characterId));
    for (const leader of [null, mara, marin]) await f.turn(leader);
    expect([await othersLed(f.alden, 0), await othersLed(f.alden, 1), await othersLed(mara, 1), await othersLed(f.alden, 2)]).toEqual([false, false, true, true]);
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnIds[0], marin]);
    expect(await othersLed(marin, 3)).toBe(true);
    await f.merge(mara, marin);
    expect(await othersLed(marin, 3)).toBe(false);
  });

  it("never returns led turns of another campaign or owner", async () => {
    const f = await fixture(), other = await fixture();
    await f.turn(null); await other.turn(null);
    expect(await f.led([other.alden])).toEqual([]);
    await expect(withTransaction(pool, (client) => readTurnLeaders(client, { ...f.scope, ownerUserId: randomUUID() }, 1))).rejects.toThrow();
  });

  describe("what the clients read", () => {
    type Config = Parameters<typeof createApiCampaignCastApplication>[1];
    const everything = { castEditingEnabled: true, castContextEnabled: true, storyMemoryCapability: "r3" } as Config;
    async function read(campaignId: string, config: Config = everything, owner = ownerUserId) {
      const app = Fastify();
      await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool, config), enabled: config.castEditingEnabled === true, resolveOwner: async () => ({ ownerUserId: owner }) });
      try {
        const response = await app.inject({ url: `/api/v1/campaigns/${campaignId}/cast/point-of-view` });
        return { status: response.statusCode, body: response.json() };
      } finally { await app.close(); }
    }
    const storyteller = async (scope: { campaignId: string }, tracking: string | null = "track_and_use", memory = true) => {
      await pool.query("UPDATE campaigns SET turn_control_style='flexible_scene',character_tracking=$2 WHERE id=$1", [scope.campaignId, tracking]);
      await pool.query("DELETE FROM campaign_story_memory_enrollments WHERE campaign_id=$1", [scope.campaignId]);
      if (memory) await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off')", [scope.campaignId, ownerUserId]);
    };
    const names = (body: PointOfViewSelection) => body.candidates.map((item) => item.name);

    it("lists eligible characters with status, location and thinness", async () => {
      const f = await fixture();
      await storyteller(f.scope);
      const tomas = await f.create("Tomas"), mara = await f.create("Mara"), gone = await f.create("Gone"), double = await f.create("Double");
      await f.create("Plain", false);
      await f.turn(f.alden); await f.turn(mara);
      await f.edit(mara, { setOverrides: { "story.role": "harbor keeper", "state.location": "the lighthouse", "state.status": "missing" } });
      await f.edit(tomas, { setOverrides: { "state.location": "the mill" } });
      await f.merge(double, tomas);
      await f.remove(gone);
      const { status, body } = await read(f.scope.campaignId);
      expect(status).toBe(200);
      expect(body).toEqual({ playMode: "story_only", available: true, unavailableReason: null, startingCharacterId: f.alden, selectedCharacterId: mara, fallback: null, candidates: [
        { characterId: f.alden, name: "Alden", startingCharacter: true, photoAssetId: null, status: null, thin: false, lastKnownLocation: null },
        { characterId: mara, name: "Mara", startingCharacter: false, photoAssetId: null, status: "missing", thin: false, lastKnownLocation: { value: "the lighthouse", turnNumber: 2 } },
        // A recorded situation is not guidance.
        { characterId: tomas, name: "Tomas", startingCharacter: false, photoAssetId: null, status: null, thin: true, lastKnownLocation: { value: "the mill", turnNumber: 2 } }
      ] });
      await f.edit(mara, { pointOfViewEligible: false });
      expect((await read(f.scope.campaignId)).body).toMatchObject({ selectedCharacterId: f.alden, fallback: { reason: "not_eligible", previousName: "Mara" } });
    });

    it("gives the reason when Story Memory, tracking or the installation stops it", async () => {
      const f = await fixture(), mara = await f.create("Mara");
      await f.turn(mara);
      const stopped = async (reason: string, config = everything) => {
        const { body } = await read(f.scope.campaignId, config);
        expect(body).toMatchObject({ playMode: "story_only", available: false, unavailableReason: reason, selectedCharacterId: f.alden, fallback: { reason: "context_off", previousName: "Mara" } });
        expect(names(body)).toEqual(["Alden"]);
      };
      await storyteller(f.scope, "track_and_use", false);
      await stopped("story_memory_off");
      for (const tracking of ["track", "off"]) { await storyteller(f.scope, tracking); await stopped("tracking_off"); }
      await storyteller(f.scope, null);
      expect((await read(f.scope.campaignId)).body).toMatchObject({ available: true, selectedCharacterId: mara });
      for (const off of [{ castEditingEnabled: false }, { castContextEnabled: false }, { storyMemoryCapability: null }]) await stopped("installation_context_off", { ...everything, ...off } as Config);
    });

    it("Game mode lists only the Starting Character, and another owner gets 404", async () => {
      const f = await fixture();
      await storyteller(f.scope);
      await f.create("Mara");
      await pool.query("UPDATE campaigns SET turn_control_style='flexible_action' WHERE id=$1", [f.scope.campaignId]);
      const { body } = await read(f.scope.campaignId);
      expect(body).toMatchObject({ playMode: "game", available: false, unavailableReason: null, selectedCharacterId: f.alden, fallback: null });
      expect(names(body)).toEqual(["Alden"]);
      expect((await read(f.scope.campaignId, everything, randomUUID())).status).toBe(404);
    });

    it("answers a campaign without cast rows and creates none", async () => {
      const scope = await emptyCampaign();
      await removeCast(pool, scope.campaignId);
      // Without a stored profile, the campaign reads the character it started with.
      await pool.query("UPDATE campaigns SET character_snapshot=$2 WHERE id=$1", [scope.campaignId, JSON.stringify({ id: "alden", name: "Alden", characterText: "", profile: { story: { role: "courier" } } })]);
      await storyteller(scope);
      const rows = async () => (await pool.query("SELECT (SELECT count(*) FROM campaign_cast_characters WHERE campaign_id=$1) AS people,(SELECT count(*) FROM campaign_cast_state WHERE campaign_id=$1) AS state", [scope.campaignId])).rows[0];
      const before = await rows();
      expect((await read(scope.campaignId)).body).toMatchObject({ available: true, startingCharacterId: null, selectedCharacterId: null, fallback: null, candidates: [{ characterId: null, name: "Alden", startingCharacter: true, thin: false }] });
      expect(await rows()).toEqual(before);
    });

    it("turn lists resolve a merged id and restore it on Undo merge", async () => {
      const f = await fixture(), double = await f.create("Double"), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(null); await f.turn(f.alden); await f.turn(double);
      const reader = createPostgresReaderHistoryRepository(pool, { turnReportedCosts: async () => new Map() });
      const led = async () => {
        const page = (await readTurnPage(pool, ownerUserId, f.scope.campaignId, undefined, 50)).turns.map((turn) => turn.pointOfViewCharacterId);
        expect((await reader.getEffectiveTurn(f.scope, 3))!.pointOfViewCharacterId).toBe(page[2]);
        const window = await reader.getSceneWindow(f.scope, { anchorTurnNumber: 3, anchorTurnId: f.turnIds[2]!, direction: "older", neighborLimit: 3 } as never);
        expect(window!.turns.map((turn) => turn.pointOfViewCharacterId)).toEqual(page);
        return page;
      };
      expect(await led()).toEqual([null, f.alden, double]);
      const first = await f.merge(double, mara);
      expect(await led()).toEqual([null, f.alden, mara]);
      const second = await f.merge(mara, tomas);
      expect(await led()).toEqual([null, f.alden, tomas]);
      await f.undoMerge(mara, tomas, second);
      expect(await led()).toEqual([null, f.alden, mara]);
      await f.undoMerge(double, mara, first);
      expect(await led()).toEqual([null, f.alden, double]);
    });
  });
});
