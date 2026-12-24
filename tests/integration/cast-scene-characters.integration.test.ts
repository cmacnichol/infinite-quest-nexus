import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { applyCastBoundaryChange, copyCampaignCast } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { recordAcceptedTurnCastMentions } from "../../packages/database/src/campaign-cast-mentions.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { castFleshOutFixture, fleshOutAnswer } from "../helpers/cast-flesh-out-fixture.js";
import { nativeTextPlans, nativeTextProfile } from "../helpers/native-text-plans.js";
import { removeCast } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("New character for this scene", () => {
  let pool: DatabasePool, ownerUserId: string;
  const open: { close(): Promise<unknown>; campaignId: string }[] = [];
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  afterEach(async () => { for (const item of open.splice(0)) { await item.close(); await pool.query("DELETE FROM campaigns WHERE id=$1", [item.campaignId]); } });
  afterAll(async () => { await pool?.end(); });

  const corin = { name: "Corin Vale", role: "Ferry pilot", personality: "Talks to the river more than to people." };
  async function fixture(context: Parameters<typeof castFleshOutFixture>[3] = {}) {
    const f = await castFleshOutFixture(pool, ownerUserId, undefined, context); open.push({ close: () => f.app.close(), campaignId: f.campaignId });
    const answer = (seeds: unknown[]) => f.execute.mockResolvedValue({ content: JSON.stringify({ seeds }), responseId: "r", finishReason: "stop", outputLimited: false } as never);
    const suggest = async (extra: Record<string, unknown> = {}) => f.app.inject({ method: "POST", url: `${f.base}/scene-suggestions`, payload: { ...await f.fences(), ...extra } });
    const create = async (suggestion = corin, extra: Record<string, unknown> = {}) => f.app.inject({ method: "POST", url: `${f.base}/scene-characters`, payload: { ...await f.write(), suggestion, ...extra } });
    const pinned = async (id: string) => (await f.detail(id)).character.pinned as boolean;
    const pins = async (campaignId = f.campaignId) => (await pool.query("SELECT character_id FROM campaign_cast_scene_pins WHERE campaign_id=$1", [campaignId])).rows.map(row => row.character_id);
    let turn = 1;
    /** Accepts one more turn and does what acceptance does for mentions. */
    async function accept(narration: string, povCharacterId: string | null = null) {
      const id = randomUUID(); turn += 1;
      await withTransaction(pool, async client => {
        await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration,pov_character_id) VALUES($1,$2,$3,$4,$5,$6)", [id, ownerUserId, f.campaignId, turn, narration, povCharacterId]);
        await client.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.campaignId, turn]);
        await recordAcceptedTurnCastMentions(client, f.scope, id, error => { throw error; });
      });
    }
    async function rewind(turnNumber: number) {
      await withTransaction(pool, async client => {
        await client.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.campaignId, turnNumber]); await client.query("DELETE FROM turns WHERE campaign_id=$1 AND turn_number>$2", [f.campaignId, turnNumber]);
        await applyCastBoundaryChange(client, f.scope, { turnNumber, changeKey: randomUUID() });
      });
      turn = turnNumber; f.boundary.turnNumber = turnNumber; f.boundary.timelineRevision += 1;
    }
    return { ...f, answer, suggest, create, pinned, pins, accept, rewind };
  }

  it("suggests people who are new to the campaign, and writes nothing", async () => {
    const f = await fixture(), removed = await f.add("Dana Reeve"), ignored = await f.add("Edda Marsh");
    for (const [id, path, body] of [[removed, "/remove", {}], [ignored, "", { ignored: true }]] as const)
      expect((await f.app.inject({ method: path ? "POST" : "PATCH", url: `${f.base}/${id}${path}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, ...body } })).statusCode).toBe(200);
    await pool.query(`UPDATE campaigns SET non_character_rules='["The Tide"]' WHERE id=$1`, [f.campaignId]);
    const named = (name: string) => ({ name, role: "Someone", concept: "Quiet." }), before = await f.events();
    // The Starting Character, a world character, a removed one, an ignored one, part of a known name, a rule, a job title, and a repeat.
    f.answer([named("Iven"), named("Ilya"), named("dana reeve"), named("Edda"), named("The Tide"), named("Captain"), { name: "Corin Vale", role: corin.role, concept: corin.personality }, named("Corin Vale")]);
    const reply = await f.suggest({ direction: "Someone from the river" });
    expect(reply.statusCode, reply.body).toBe(200); expect(reply.json().suggestions).toEqual([corin]);
    expect(await f.events()).toBe(before);
    const input = JSON.parse(f.execute.mock.calls[0]![0].input);
    expect(input).toMatchObject({ count: 4, direction: "Someone from the river", latestScene: f.narration }); expect(input.existingNames).toEqual(expect.arrayContaining(["Iven", "Ilya", "Dana Reeve", "Edda Marsh"]));
    expect(JSON.stringify(f.execute.mock.calls)).not.toMatch(/STAT-CANARY|\b41\b/);
  });

  it("asks the Auxiliary model, and the story model once when that offers nobody new", async () => {
    const f = await fixture(), asked: unknown[] = []; f.answer([{ name: corin.name, role: corin.role, concept: corin.personality }]);
    const auxiliary = (seeds: unknown[]) => { f.auxiliary.current = { execute: async (request: unknown) => { asked.push(request); return { content: JSON.stringify({ seeds }), responseId: "r", finishReason: "stop", outputLimited: false }; } }; };
    auxiliary([{ name: "Dana Reeve", role: "Someone", concept: "Quiet." }]);
    expect((await f.suggest()).json().suggestions).toMatchObject([{ name: "Dana Reeve" }]); expect(f.execute).not.toHaveBeenCalled();
    auxiliary([{ name: "Iven", role: "Someone", concept: "Quiet." }]);
    expect((await f.suggest()).json().suggestions).toEqual([corin]); expect(asked).toHaveLength(2); expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("follows Structured output for a model without a verification, and tells the player what to change", async () => {
    const f = await fixture(), id = await f.add();
    const native = (structuredOutput: "auto" | "required") => {
      const profile = nativeTextProfile(structuredOutput);
      f.providers.execution.text.mockResolvedValue({ ...profile, execute: f.execute }); Object.assign(f.providers, { authoringTextPlans: nativeTextPlans(profile).options }); f.execute.mockClear();
    };
    native("auto"); f.answer([{ name: corin.name, role: corin.role, concept: corin.personality }]); expect((await f.suggest()).json().suggestions).toEqual([corin]);
    f.execute.mockResolvedValue(fleshOutAnswer([{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }])); expect((await f.preview(id)).json().proposals).toMatchObject([{ value: "Ferry keeper" }]);
    native("required");
    for (const reply of [await f.suggest(), await f.preview(id)]) {
      expect(reply.statusCode, reply.body).toBe(503);
      expect(reply.json()).toMatchObject({ code: "cast_model_unverified", message: expect.stringMatching(/not verified for this task.*Structured output/u), details: { code: "cast_model_unverified" } });
    }
    expect(f.execute).not.toHaveBeenCalled();
  });

  it("sends the location of the character the next turn follows", async () => {
    const f = await fixture({ castContextEnabled: true, storyMemoryCapability: "r3" }), mara = await f.add(); f.answer([]);
    await pool.query("UPDATE campaigns SET turn_control_style='flexible_scene' WHERE id=$1", [f.campaignId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3'", [f.campaignId, ownerUserId]);
    const starting = (await f.people()).find(person => person.origin.kind === "protagonist")!.id;
    const place = (characterId: string, value: string) => ({ kind: "override" as const, characterId, field: "state.location" as const, value });
    await f.repository.applyBatch(f.scope, { boundary: f.boundary, idempotencyKey: randomUUID(), commands: [place(starting, "The lighthouse"), place(mara, "The flooded market")] });
    expect((await f.app.inject({ method: "PATCH", url: `${f.base}/${mara}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(mara)).character.revision, pointOfViewEligible: true } })).statusCode).toBe(200);
    const location = async () => { const reply = await f.suggest(); expect(reply.statusCode, reply.body).toBe(200); return JSON.parse(f.execute.mock.calls.at(-1)![0].input).location; };
    expect(await location()).toBe("The lighthouse");
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnId, mara]); expect(await location()).toBe("The flooded market");
    // Without the context, the next turn goes back to the Starting Character.
    await pool.query("DELETE FROM campaign_story_memory_enrollments WHERE campaign_id=$1", [f.campaignId]); expect(await location()).toBe("The lighthouse");
  });

  it("refuses an old revision, an active generation, an installation without a provider, and another owner", async () => {
    const f = await fixture(); f.answer([]); await f.people();
    expect((await f.suggest({ expectedCastRevision: 99 })).statusCode).toBe(409);
    f.providers.resolution.resolveDirect.mockResolvedValueOnce({ status: "unavailable" }); expect((await f.suggest()).json().code).toBe("cast_discovery_unavailable");
    expect(f.execute).not.toHaveBeenCalled();
    const payload = { ...await f.write(), suggestion: corin }; f.signInAs(randomUUID());
    for (const path of ["scene-suggestions", "scene-characters"]) expect((await f.app.inject({ method: "POST", url: `${f.base}/${path}`, payload: path === "scene-characters" ? payload : { expectedCastRevision: 0, expectedBoundary: f.boundary } })).statusCode).toBe(404);
  });

  it("creates one pinned Added Character with the player's values, once, and starts no automatic run", async () => {
    const f = await fixture(); await pool.query("UPDATE campaigns SET auto_flesh_out_new_characters=true WHERE id=$1", [f.campaignId]);
    const payload = { ...await f.write(), suggestion: corin }, url = `${f.base}/scene-characters`;
    const first = await f.app.inject({ method: "POST", url, payload }); expect(first.statusCode, first.body).toBe(201);
    expect(first.json().character).toMatchObject({ name: "Corin Vale", origin: { kind: "manual" }, pinned: true, profile: { "story.role": corin.role, "story.personality": corin.personality } });
    expect((await f.app.inject({ method: "POST", url, payload })).json()).toEqual(first.json());
    expect((await f.people()).filter(person => person.name === "Corin Vale")).toHaveLength(1); expect(await f.pins()).toEqual([first.json().character.id]);
    expect((await pool.query("SELECT id FROM campaign_cast_flesh_out_jobs WHERE campaign_id=$1", [f.campaignId])).rows).toEqual([]);
    expect((await f.create()).statusCode).toBe(422); expect((await f.create({ ...corin, name: "Ilya" })).statusCode).toBe(422);
  });

  it("unpins at the first turn that mentions the character, and is temporary again after a rewind to before it", async () => {
    const f = await fixture(), id = (await f.create()).json().character.id;
    await f.accept("Rain falls on the pier."); expect(await f.pinned(id)).toBe(true);
    await f.accept("Then Corin Vale steps ashore."); expect(await f.pinned(id)).toBe(false);
    await f.rewind(2); expect(await f.pinned(id)).toBe(true);
    await f.accept("Corin Vale waves."); expect(await f.pinned(id)).toBe(false);
    await f.rewind(0); expect(await f.pins()).toEqual([]); expect((await f.people()).map(person => person.name)).not.toContain("Corin Vale");
  });

  it("unpins when the character leads a turn", async () => {
    const f = await fixture(), id = (await f.create()).json().character.id;
    await f.accept("You step ashore.", id); expect(await f.pinned(id)).toBe(false);
  });

  it.each([true, false])("keeps the player's own choice (%s) when the story mentions the character", async value => {
    const f = await fixture(), id = (await f.create()).json().character.id;
    const pin = async (pinned: boolean) => f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, pinned } });
    expect((await pin(false)).statusCode).toBe(200); if (value) expect((await pin(true)).statusCode).toBe(200);
    expect(await f.pins()).toEqual([]); await f.accept("Corin Vale steps ashore."); expect(await f.pinned(id)).toBe(value);
  });

  it("keeps the pin of a character the player pinned in the ordinary way", async () => {
    const f = await fixture(), id = await f.add("Corin Vale");
    await f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, pinned: true } });
    await f.accept("Corin Vale steps ashore."); expect(await f.pinned(id)).toBe(true);
  });

  it("stays temporary in a branch", async () => {
    const f = await fixture(), copy = await fixture(); await f.create(); await removeCast(pool, copy.campaignId);
    await withTransaction(pool, client => copyCampaignCast(client, f.scope, copy.scope, 1, new Map([[f.turnId, copy.turnId]])));
    expect(await f.pins(copy.campaignId)).toEqual([(await copy.people()).find(person => person.name === "Corin Vale")!.id]);
  });
});
