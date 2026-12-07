import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import { acceptAllSuggestions, answerReviewGroup, createCampaignCastApi, groupReviewIdentities, undoReviewAnswer, type ReviewAnswerContext } from "../../packages/client-web/src/index.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";

describe("answering review groups on the real cast", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [], app = Fastify();
  // The browser client over the real routes, so refusals arrive with the status and domain codes the answers read.
  const api = createCampaignCastApi({ basePath: "/api/v1", session: { authorization: async () => ({}), onUnauthorized: async () => false },
    fetchImpl: async (url, init) => {
      const response = await app.inject({ method: (init?.method ?? "GET") as "GET" | "POST", url: String(url),
        ...(init?.body ? { payload: String(init.body), headers: { "content-type": "application/json" } } : {}) });
      return new Response(response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
    } });
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(createPostgresCampaignCastRepository(pool, { editingEnabled: true })),
      enabled: true, resolveOwner: async () => ({ ownerUserId }) });
  }, 60000);
  afterAll(async () => { await app.close(); await pool?.end(); });
  afterEach(async () => { await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]); });

  /** One turn per narration. `add` puts an unresolved identity from a turn into review. */
  async function fixture(narrations: string[]) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), turnIds = narrations.map(() => randomUUID()), scope = { ownerUserId, campaignId };
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Review answers')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Review answers',$4)", [campaignId, ownerUserId, versionId, narrations.length]);
    for (const [index, narration] of narrations.entries()) await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)",
      [turnIds[index], ownerUserId, campaignId, index + 1, narration]);
    const create = async (name: string) => {
      const list = await api.list(campaignId);
      return (await api.create(campaignId, { expectedCastRevision: list.revision, expectedBoundary: list.boundary, idempotencyKey: randomUUID(), name, aliases: [], profile: {} })).character;
    };
    const add = async (name: string, turnNumber: number) => {
      const id = randomUUID(), narration = narrations[turnNumber - 1]!;
      const source = buildCastDiscoverySource({ scope, turnId: turnIds[turnNumber - 1]!, turnNumber, timelineRevision: 0, narrationRevision: 0, narration });
      const proposal = { localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: narration }], observations: [] };
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,$4,$5,$6,'identity_needs_review')",
        [id, ownerUserId, campaignId, id, JSON.stringify(source), JSON.stringify(proposal)]);
      return id;
    };
    const review = async () => {
      const list = await api.candidates(campaignId, { view: "review" }), people = (await api.list(campaignId)).characters;
      return { ids: list.candidates.map(item => item.id), people, groups: groupReviewIdentities(list.candidates, new Set(people.map(person => person.id))),
        fence: { revision: list.revision, boundary: list.boundary, reviewRevision: list.candidates[0]?.reviewRevision ?? 0 } };
    };
    const context: ReviewAnswerContext = { api, campaign: campaignId, key: () => randomUUID(), canWrite: async () => true };
    return { campaignId, create, add, review, context };
  }

  it("accepts every suggestion from one read", async () => {
    const f = await fixture(["Dana greets Brannoc while the manager watches.", "Dana follows Brannoc home."]), dana = await f.create("Dana");
    for (const [name, turn] of [["Dana", 1], ["Dana", 2], ["Brannoc", 1], ["Brannoc", 2], ["the manager", 1]] as const) await f.add(name, turn);
    const { groups, fence } = await f.review();
    expect(groups.map(group => `${group.suggested?.kind} ${group.items.length}`).sort()).toEqual(["new_character 2", "not_a_character 1", "same_as 2"]);

    expect(await acceptAllSuggestions(f.context, groups, fence, () => {})).toMatchObject({ accepted: 3, total: 3, notes: [], stopped: false, error: null });

    const after = await f.review();
    expect(after.ids).toEqual([]);
    expect(after.people.filter(person => person.name === "Brannoc")).toHaveLength(1);
    expect(after.people.filter(person => person.name === "Dana").map(person => person.id)).toEqual([dana.id]);
    expect(await api.nonCharacterRules.list(f.campaignId)).toEqual({ rules: ["the manager"] });
  });

  it("saves the groups after an item the server refuses", async () => {
    // A passage with "if" never proves a person, whoever answers.
    const f = await fixture(["The bell rings if Corin arrives.", "Brannoc waits."]), refused = await f.add("Corin", 1);
    await f.add("Brannoc", 2);
    const { groups, fence } = await f.review();
    groups.sort((a, b) => Number(b.names[0] === "Corin") - Number(a.names[0] === "Corin"));
    expect(groups.map(group => [group.names[0], group.suggested?.kind])).toEqual([["Corin", "new_character"], ["Brannoc", "new_character"]]);

    expect(await acceptAllSuggestions(f.context, groups, fence, () => {})).toMatchObject({ accepted: 1, total: 2, stopped: false, error: null,
      notes: ["“Corin” could not be saved from this passage and is still in review."] });

    const after = await f.review();
    expect(after.ids).toEqual([refused]);
    expect(after.people.map(person => person.name)).toContain("Brannoc");
    expect(after.people.map(person => person.name)).not.toContain("Corin");
  });

  it("finishes a new character after a lost response without creating it twice", async () => {
    const f = await fixture(["Brannoc waits.", "Brannoc leaves."]), keys = new Map<string, string>();
    await f.add("Brannoc", 1); await f.add("Brannoc", 2);
    const { groups, fence } = await f.review();
    let writes = 0;
    const context: ReviewAnswerContext = { ...f.context,
      key(operation, payload) { const text = JSON.stringify([operation, payload]), key = keys.get(text) ?? randomUUID(); keys.set(text, key); return key; },
      api: { ...api, async resolveCandidate(...input) {
        const saved = await api.resolveCandidate(...input);
        if (++writes === 2) throw new Error("The response was lost.");
        return saved;
      } } };
    await expect(answerReviewGroup(context, groups[0]!, { kind: "new_character" }, fence)).rejects.toThrow("The response was lost.");
    expect(await answerReviewGroup(context, groups[0]!, { kind: "new_character" }, fence)).toMatchObject({ character: { name: "Brannoc" }, refused: 0, stopped: false });

    const after = await f.review();
    expect(after.ids).toEqual([]);
    expect(after.people.filter(person => person.name === "Brannoc")).toHaveLength(1);
  });

  it("undoes Not a character, for an item a second scan repeated too", async () => {
    const f = await fixture(["The clerk waits."]), ids = [await f.add("The clerk", 1), await f.add("The clerk", 1)].sort();
    const { groups, fence } = await f.review();
    const answered = await answerReviewGroup(f.context, groups[0]!, { kind: "not_a_character" }, fence);
    expect(answered).toMatchObject({ note: null, undo: { rules: ["The clerk"] } });
    expect((await f.review()).ids).toEqual([]);

    const restored = await undoReviewAnswer(f.context, answered.undo!, answered.fence), after = await f.review();
    expect(after.ids).toEqual(ids);
    expect(after.fence).toEqual(restored);
    expect(await api.nonCharacterRules.list(f.campaignId)).toEqual({ rules: [] });
  });

  it("dismisses a known name without a rule", async () => {
    const f = await fixture(["Dana waits."]);
    await f.create("Dana"); await f.add("Dana", 1);
    const { groups, fence } = await f.review();
    expect(await answerReviewGroup(f.context, groups[0]!, { kind: "not_a_character" }, fence))
      .toMatchObject({ note: "“Dana” is a known name, so no rule was saved. The item was dismissed.", undo: { rules: [] } });
    expect((await f.review()).ids).toEqual([]);
  });
});
