import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { createCastFleshOutJobRepository } from "../../packages/database/src/campaign-cast-flesh-out-repository.js";
import { createCastBackfillRepository } from "../../packages/database/src/campaign-cast-backfill-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { updateCampaign } from "../helpers/memory-aware-services.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { createCastFleshOutWorker } from "../../services/runtime/src/cast-flesh-out.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { auxiliaryProfileId } from "../helpers/auxiliary-text.js";
import { castFleshOutFixture, fleshOutAnswer } from "../helpers/cast-flesh-out-fixture.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
integration("automatic Flesh out", () => {
  let pool: DatabasePool, ownerUserId: string;
  const open: { close(): Promise<unknown>; campaignId: string }[] = [];
  beforeAll(async () => { pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8); await migrateDatabase(pool, resolve("database/migrations")); ownerUserId = await initialOwnerId(pool); }, 60_000);
  afterEach(async () => { for (const item of open.splice(0)) { await item.close(); await pool.query("DELETE FROM campaigns WHERE id=$1", [item.campaignId]); } });
  afterAll(async () => { await pool?.end(); });

  async function fixture(setting = true) {
    const f = await castFleshOutFixture(pool, ownerUserId);
    open.push({ close: () => f.app.close(), campaignId: f.campaignId });
    await pool.query("UPDATE campaigns SET auto_flesh_out_new_characters=$2,auto_photo_new_characters=false WHERE id=$1", [f.campaignId, setting]);
    const worker = createCastFleshOutWorker(createCastFleshOutJobRepository(pool), f.providers as never);
    const jobs = async () => (await pool.query("SELECT id,character_id,status,diagnostic_code,dispatched_at,proposals FROM campaign_cast_flesh_out_jobs WHERE campaign_id=$1 ORDER BY created_at", [f.campaignId])).rows;
    /** One finished discovery job for the turn that reports Mara. `scan` makes it part of a history scan. */
    async function discover(scan = false) {
      const execution: RuntimeTextExecution = { id: randomUUID(), providerRole: "text", providerType: "openrouter", name: "Fixture", model: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000,
        configuration: {}, executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint", textSelection: { kind: "openrouter_preset", slug: "fixture" }, async execute() { throw new Error("No provider call is expected."); } };
      const frozen = await prepareCastDiscoveryExecution({ ownerUserId, execution, identityPolicy: "unique_name", ports: {
        async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "fixture" }, systemPrompt: "Frozen preset." }; },
        async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048 }]; } } });
      await f.people();
      const jobId = (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnId, execution: frozen, enabled: true })))!;
      if (scan) await markScan(jobId);
      const result = await runCastDiscoveryOnce({ workerId: "discovery", repository: createCastDiscoveryJobRepository(pool, () => true, () => true), extractor: { async extract(claim) {
        return { version: 3, characters: [{ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, clothing: null, identityEvidence: [{ paragraphId: claim.source.paragraphs[0]!.id, quote: "Mara has blue eyes." }], observations: [] }] };
      } } });
      expect(result).toBe("complete");
      return jobId;
    }
    async function markScan(jobId: string) {
      const scanId = randomUUID();
      await pool.query(`INSERT INTO campaign_cast_scans(id,owner_user_id,campaign_id,idempotency_key,request_hash,from_turn,through_turn,boundary,status,execution_snapshot)
        SELECT $1,$2,$3,$4,repeat('a',64),1,1,$6,'running',execution_snapshot FROM campaign_cast_discovery_jobs WHERE id=$5`, [scanId, ownerUserId, f.campaignId, randomUUID(), jobId, JSON.stringify(f.boundary)]);
      await pool.query("UPDATE campaign_cast_discovery_jobs SET scan_id=$2 WHERE id=$1", [jobId, scanId]);
    }
    /** An identity that waits for an answer, and the answer **New character**. */
    async function answerNew(jobId: string | null, name = "Ilya") {
      const id = randomUUID(), source = buildCastDiscoverySource({ scope: f.scope, turnId: f.turnId, turnNumber: 1, timelineRevision: 0, narrationRevision: 0, narration: f.narration });
      await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')",
        [id, ownerUserId, f.campaignId, jobId, id, JSON.stringify(source), JSON.stringify({ localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: f.narration }], observations: [] })]);
      const reply = await f.app.inject({ method: "POST", url: `${f.base}/candidates/${id}/resolve`, payload: { ...await f.write(), action: "create" } });
      expect(reply.statusCode, reply.body).toBe(200);
    }
    const automation = async (id: string, flags: { autoFleshOut?: boolean; autoPhoto?: boolean }) =>
      f.app.inject({ method: "PUT", url: `${f.base}/${id}/automation`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, ...flags } });
    const answer = async (jobId: string, accept: unknown[], extra: Record<string, unknown> = {}) => f.app.inject({ method: "POST", url: `${f.base}/flesh-out/${jobId}/resolve`, payload: { ...await f.write(), accept, ...extra } });
    return { ...f, worker, jobs, discover, markScan, answerNew, automation, answer, run: () => worker.runNext("worker") };
  }

  it("creates one job for a discovered character when the setting is on, and shows it on the page", async () => {
    const f = await fixture(); await f.discover();
    const mara = (await f.people()).find(person => person.name === "Mara")!;
    expect(await f.jobs()).toMatchObject([{ character_id: mara.id, status: "queued" }]);
    expect((await f.detail(mara.id)).character).toMatchObject({ origin: { kind: "discovered" }, automation: { autoFleshOut: true, autoPhoto: false } });
  });

  it("creates one job when the player adds a character or answers a review item from a normal turn", async () => {
    const f = await fixture(), added = await f.add("Corin"), jobId = await f.discover(); await f.answerNew(jobId, "Dana");
    const people = await f.people();
    expect((await f.jobs()).map(job => job.character_id).sort()).toEqual([added, ...["Mara", "Dana"].map(name => people.find(person => person.name === name)!.id)].sort());
  });

  it("creates none when the setting is off, for a world character, or for the Starting Character", async () => {
    const off = await fixture(false); await off.add("Corin"); await off.discover(); expect(await off.jobs()).toEqual([]);
    const on = await fixture(); await on.addFromWorld(); await on.people(); expect(await on.jobs()).toEqual([]);
  });

  it("waits for the end of a history scan, and creates none for an answer without its discovery job", async () => {
    const f = await fixture(), jobId = await f.discover(true); expect(await f.jobs()).toEqual([]);
    await f.answerNew(null, "Edda"); await f.answerNew(jobId, "Dana");
    const person = async (name: string) => (await f.people()).find(item => item.name === name)!.id, dana = await person("Dana"), mara = await person("Mara");
    // The player answered this one, so it does not wait for the scan.
    expect((await f.jobs()).map(job => job.character_id)).toEqual([dana]);
    await pool.query("UPDATE campaign_cast_scans SET created_at=now()-interval '1 hour' WHERE campaign_id=$1", [f.campaignId]);
    const scans = createCastBackfillRepository(pool, () => true); while (await scans.scheduleNext()) { /* until the scan has ended */ }
    expect((await f.jobs()).map(job => job.character_id)).toEqual([dana, mara]);
  });

  it("makes one call for two workers, and stores proposals without changing the character", async () => {
    const f = await fixture(), id = await f.add(), before = await f.events();
    f.execute.mockResolvedValue(fleshOutAnswer([{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }]));
    await Promise.all([f.run(), f.run()]);
    expect(f.execute).toHaveBeenCalledTimes(1);
    expect(await f.jobs()).toMatchObject([{ status: "ready", proposals: [{ path: "story.role", tag: "suggested" }] }]);
    expect(await f.events()).toBe(before); expect((await f.detail(id)).character.profile).toEqual({});
    expect(JSON.stringify(f.execute.mock.calls)).not.toMatch(/STAT-CANARY|\b41\b/);
  });

  it("makes no second call after a crash that followed the dispatch", async () => {
    const f = await fixture(); await f.add();
    const repository = createCastFleshOutJobRepository(pool), claim = (await repository.claim("crashed"))!;
    if ("cancelled" in claim) throw new Error("Expected a run.");
    expect(await repository.markDispatched(claim, { providerProfileId: randomUUID(), model: "m" })).toBe(true);
    await pool.query("UPDATE campaign_cast_flesh_out_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [claim.id]);
    expect(await f.run()).toBe(false); expect(f.execute).not.toHaveBeenCalled();
    expect(await f.jobs()).toMatchObject([{ status: "failed", diagnostic_code: "outcome_unknown" }]);
    // The worker that lost the job cannot publish a late answer.
    expect(await repository.complete(claim, [])).toBe(false);
  });

  it("runs a claimed job again when the crash came before the dispatch", async () => {
    const f = await fixture(); await f.add(); await createCastFleshOutJobRepository(pool).claim("crashed");
    await pool.query("UPDATE campaign_cast_flesh_out_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE campaign_id=$1", [f.campaignId]);
    expect(await f.run()).toBe(true); expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it.each([["an invalid answer", "invalid_output"], ["a dropped connection", "provider_failed"]] as const)("makes one call for %s", async (_name, diagnostic) => {
    const f = await fixture(); await f.add();
    if (diagnostic === "invalid_output") f.execute.mockResolvedValue({ ...fleshOutAnswer([]), content: "not json" }); else f.execute.mockRejectedValue(new Error("socket hang up"));
    await f.run(); expect(await f.run()).toBe(false);
    expect(f.execute).toHaveBeenCalledTimes(1); expect(await f.jobs()).toMatchObject([{ status: "failed", diagnostic_code: diagnostic }]);
  });

  it("asks the Auxiliary model once, names it on the run, and never sends a second request", async () => {
    const f = await fixture(), asked: unknown[] = []; await f.add();
    const run = async (answer: () => Promise<unknown>) => { asked.length = 0; f.auxiliary.current = { model: "auxiliary-model", execute: async (request: unknown) => { asked.push(request); return answer(); } }; await f.run(); };
    await run(async () => fleshOutAnswer([{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }]));
    expect(asked).toHaveLength(1); expect(f.execute).not.toHaveBeenCalled();
    const sender = async () => (await pool.query("SELECT execution_snapshot AS sent FROM campaign_cast_flesh_out_jobs WHERE campaign_id=$1 ORDER BY created_at DESC LIMIT 1", [f.campaignId])).rows[0].sent;
    expect(await f.jobs()).toMatchObject([{ status: "ready" }]); expect(await sender()).toEqual({ providerProfileId: auxiliaryProfileId, model: "auxiliary-model" });
    await f.add("Dana Reeve"); await run(async () => { throw new Error("socket hang up"); });
    expect(asked).toHaveLength(1); expect(f.execute).not.toHaveBeenCalled(); expect((await f.jobs())[1]).toMatchObject({ status: "failed", diagnostic_code: "provider_failed" });
    // Nothing was sent to a model that is too small, so the story model still can do it.
    await f.add("Edda Marsh"); await run(async () => fleshOutAnswer([])); expect(asked).toHaveLength(1);
    await f.add("Orrin Pell"); asked.length = 0; f.auxiliary.current = { contextWindowTokens: 1200, execute: async (request: unknown) => { asked.push(request); return fleshOutAnswer([]); } }; await f.run();
    expect(asked).toEqual([]); expect(f.execute).toHaveBeenCalledTimes(1); expect((await sender()).model).toBe("m");
  });

  it("keeps the campaign's choice of the time a run was queued, and a new choice counts for the next one", async () => {
    const f = await fixture(), asked: unknown[] = [], choose = (choice: string) => pool.query("UPDATE campaigns SET auxiliary_model_choice=$2 WHERE id=$1", [f.campaignId, choice]);
    f.auxiliary.current = { model: "auxiliary-model", execute: async (request: unknown) => { asked.push(request); return fleshOutAnswer([]); } };
    const calls = async () => { await f.run(); return [asked.splice(0).length, f.execute.mock.calls.splice(0).length]; };
    await f.add(); await choose("story"); expect(await calls()).toEqual([1, 0]);
    await f.add("Dana Holm"); await choose("default"); expect(await calls()).toEqual([0, 1]);
    // A run from before the choice existed has none, so the present one counts.
    await f.add("Edda Marsh"); await choose("story"); await pool.query("UPDATE campaign_cast_flesh_out_jobs SET auxiliary_model_choice=NULL WHERE campaign_id=$1", [f.campaignId]);
    expect(await calls()).toEqual([0, 1]);
  });

  it("creates the character when no provider is configured, and the job fails", async () => {
    const f = await fixture(); f.providers.resolution.resolveDirect.mockResolvedValue({ status: "unavailable" });
    const id = await f.add(); await f.run();
    expect((await f.detail(id)).character.name).toBe("Mara"); expect(await f.jobs()).toMatchObject([{ status: "failed", diagnostic_code: "provider_unavailable", dispatched_at: null }]);
  });

  it("waits for an unfinished generation, and a failed job does not stop one", async () => {
    const f = await fixture(); await f.add(); const generation = randomUUID(), provider = randomUUID();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type) VALUES($1,$2,'text',$3,'http://localhost:1234','test','lmstudio')", [provider, ownerUserId, provider]);
    await pool.query("INSERT INTO generation_jobs(id,owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status) VALUES($1,$2,$3,$4,$5,1,'Continue','generating')", [generation, ownerUserId, f.campaignId, provider, randomUUID()]);
    expect(await f.run()).toBe(false); expect(f.execute).not.toHaveBeenCalled();
    await pool.query("DELETE FROM generation_jobs WHERE id=$1", [generation]);
    f.execute.mockRejectedValue(new Error("down")); expect(await f.run()).toBe(true);
    expect((await pool.query("SELECT active_turn_number FROM campaigns WHERE id=$1", [f.campaignId])).rows[0].active_turn_number).toBe(1);
  });

  it("cancels the job when the character is rewound away, removed, or no longer wants it", async () => {
    const f = await fixture(); await f.add("Corin");
    await withTransaction(pool, async client => { await client.query("UPDATE campaigns SET active_turn_number=0 WHERE id=$1", [f.campaignId]); await applyCastBoundaryChange(client, f.scope, { turnNumber: 0, changeKey: randomUUID() }); });
    expect(await f.jobs()).toMatchObject([{ status: "cancelled", diagnostic_code: "character_unavailable" }]);

    const g = await fixture(), removed = await g.add("Corin"), off = await g.add("Dana");
    expect((await g.app.inject({ method: "POST", url: `${g.base}/${removed}/remove`, payload: { ...await g.write(), expectedCharacterRevision: (await g.detail(removed)).character.revision } })).statusCode).toBe(200);
    expect((await g.automation(off, { autoFleshOut: false })).statusCode).toBe(200);
    while (await g.run()) { /* each cancelled job counts as one step */ }
    expect((await g.jobs()).map(job => job.diagnostic_code).sort()).toEqual(["character_unavailable", "turned_off"]); expect(g.execute).not.toHaveBeenCalled();
  });

  it("queues one job when an old character is switched on, and none when it is switched off and on again", async () => {
    const f = await fixture(false), id = await f.add();
    expect((await f.automation(id, { autoFleshOut: true })).json().character.automation).toEqual({ autoFleshOut: true, autoPhoto: false });
    expect(await f.jobs()).toHaveLength(1); await f.run(); const [done] = await f.jobs();
    await f.automation(id, { autoFleshOut: false }); await f.automation(id, { autoFleshOut: true });
    expect(await f.jobs()).toEqual([done]); expect(await f.run()).toBe(false); expect(f.execute).toHaveBeenCalledTimes(1);
  });

  it("refuses the switch for the Starting Character and a world character, with an old revision, and for another owner", async () => {
    const f = await fixture(false), world = await f.addFromWorld(), starting = (await f.people()).find(person => person.origin.kind === "protagonist")!.id;
    expect((await f.automation(world, { autoFleshOut: true })).statusCode).toBe(422);
    expect((await f.automation(starting, { autoFleshOut: true })).statusCode).toBe(422);
    expect((await f.automation(starting, { autoPhoto: true })).statusCode).toBe(200);
    const added = await f.add(), payload = { ...await f.write(), expectedCharacterRevision: 99, autoFleshOut: true };
    expect((await f.app.inject({ method: "PUT", url: `${f.base}/${added}/automation`, payload })).statusCode).toBe(409);
    f.signInAs(randomUUID());
    expect((await f.app.inject({ method: "PUT", url: `${f.base}/${added}/automation`, payload })).statusCode).toBe(404);
  });

  it("lists a finished run in Needs attention and on the character, and counts the calls of a failed one too", async () => {
    const f = await fixture(), id = await f.add(), get = async (tail: string) => (await f.app.inject({ url: `${f.base}/${tail}` })).json();
    f.execute.mockResolvedValue(fleshOutAnswer([{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }]));
    expect(await get("workspace-status")).toMatchObject({ newCharacters: { autoFleshOut: true, autoPhoto: false }, automaticCalls: { fleshOut: 0, photo: 0 }, counts: { fleshOut: 0 } });
    await f.run(); const [job] = await f.jobs(), item = { jobId: job!.id, characterId: id, name: "Mara", proposals: [expect.objectContaining({ path: "story.role", value: "Ferry keeper" })] };
    expect(await get("candidates?view=review")).toMatchObject({ candidates: [], counts: { identities: 0, details: 0 }, fleshOut: [item] });
    expect(await get("workspace-status")).toMatchObject({ automaticCalls: { fleshOut: 1 }, counts: { fleshOut: 1 } });
    expect((await f.detail(id)).fleshOut).toMatchObject(item);
    await f.add("Corin"); f.execute.mockRejectedValue(new Error("down")); await f.run();
    expect(await get("workspace-status")).toMatchObject({ automaticCalls: { fleshOut: 2 }, counts: { fleshOut: 1 } });
    expect((await f.answer(job!.id, [])).statusCode).toBe(200);
    expect(await get("candidates?view=review")).not.toHaveProperty("fleshOut"); expect(await f.detail(id)).not.toHaveProperty("fleshOut");
    expect(await get("workspace-status")).toMatchObject({ automaticCalls: { fleshOut: 2 }, counts: { fleshOut: 0 } });
  });

  it("hides a run of an ignored character, and shows it again", async () => {
    const f = await fixture(), id = await f.add(); f.execute.mockResolvedValue(fleshOutAnswer([{ path: "story.role", value: "Ferry keeper", evidenceIds: [] }])); await f.run();
    const ignore = async (ignored: boolean) => f.app.inject({ method: "PATCH", url: `${f.base}/${id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(id)).character.revision, ignored } });
    const listed = async () => ((await f.app.inject({ url: `${f.base}/candidates?view=review` })).json().fleshOut ?? []).length;
    expect((await ignore(true)).statusCode).toBe(200); expect(await listed()).toBe(0);
    expect((await ignore(false)).statusCode).toBe(200); expect(await listed()).toBe(1);
  });

  it("saves the campaign settings, and an update without them keeps them", async () => {
    const f = await fixture(false); await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2)", [f.campaignId, ownerUserId]);
    await updateCampaign(pool, f.campaignId, { autoFleshOutNewCharacters: true }); await updateCampaign(pool, f.campaignId, { characterMatching: "strict" });
    expect((await pool.query("SELECT auto_flesh_out_new_characters AS text,auto_photo_new_characters AS photo FROM campaigns WHERE id=$1", [f.campaignId])).rows[0]).toEqual({ text: true, photo: false });
  });

  describe("answering a finished run", () => {
    async function ready() {
      const f = await fixture(), id = await f.add(), mention = await f.mention(id, "Mara has blue eyes.");
      f.execute.mockResolvedValue(fleshOutAnswer([{ path: "appearance.eyes", value: "blue eyes", evidenceIds: [mention.eventId] }, { path: "story.role", value: "Ferry keeper", evidenceIds: [] }]));
      await f.run(); const [job] = await f.jobs();
      return { ...f, id, jobId: job!.id as string };
    }
    it("saves the ticked values in one change, and answers a repeated request the same way", async () => {
      const f = await ready(), before = await f.events(), key = randomUUID(), accept = [{ path: "appearance.eyes", value: "blue eyes" }, { path: "story.role", value: "Captain" }];
      const payload = { ...await f.write(), idempotencyKey: key, accept }, url = `${f.base}/flesh-out/${f.jobId}/resolve`;
      const first = await f.app.inject({ method: "POST", url, payload }); expect(first.statusCode, first.body).toBe(200);
      expect(first.json().character.profile).toMatchObject({ "appearance.eyes": "blue eyes", "story.role": "Captain" });
      expect((await f.app.inject({ method: "POST", url, payload })).json()).toEqual(first.json());
      expect(await f.events()).toBe(before + 1); expect(await f.jobs()).toMatchObject([{ status: "resolved" }]);
      expect((await f.answer(f.jobId, [])).statusCode).toBe(409);
    });
    it("saves goals and clothing beside the profile of a character that got one after the run", async () => {
      const f = await fixture(), id = await f.add("Ilya"); f.execute.mockResolvedValue(fleshOutAnswer([{ path: "story.personality", value: "Patient.", evidenceIds: [] }, { path: "story.goals", value: "Reach the coast.", evidenceIds: [] }, { path: "state.clothing", value: "A grey coat", evidenceIds: [] }]));
      await f.run(); const [job] = await f.jobs(), person = (await f.detail(id)).character, preview = await f.repository.fromWorldPreview!(f.scope, { characterId: "ilya", targetCastCharacterId: id });
      await f.repository.fromWorld!(f.scope, { ...await f.write(), characterId: "ilya", targetCastCharacterId: id, expectedCharacterRevision: person.revision, expectedWorldVersionId: f.versionId, previewFingerprint: preview.previewFingerprint });
      expect((await f.detail(id)).character.campaignProfile).toBeDefined();
      const saved = await f.answer(job!.id, [{ path: "story.personality", value: "Patient." }, { path: "story.goals", value: "Reach the coast." }, { path: "state.clothing", value: "A grey coat" }]); expect(saved.statusCode, saved.body).toBe(200);
      expect(saved.json().character).toMatchObject({ profile: { "story.goals": "Reach the coast.", "state.clothing": "A grey coat" }, campaignProfile: { story: { role: "Keeper", personality: "Patient.", goals: "" } } });
    });
    it("dismisses with an empty list, changes nothing, and answers a repeated request the same way", async () => {
      const f = await ready(), before = await f.events(), payload = { ...await f.write(), accept: [] }, url = `${f.base}/flesh-out/${f.jobId}/resolve`;
      const first = await f.app.inject({ method: "POST", url, payload }); expect(first.statusCode, first.body).toBe(200);
      expect(await f.events()).toBe(before); expect(await f.jobs()).toMatchObject([{ status: "resolved" }]);
      await f.add("Somebody later");
      expect((await f.app.inject({ method: "POST", url, payload })).json()).toEqual(first.json());
      for (const other of [{ ...payload, idempotencyKey: randomUUID() }, { ...payload, accept: [{ path: "story.role", value: "Captain" }] }]) expect((await f.app.inject({ method: "POST", url, payload: other })).statusCode).toBe(409);
    });
    it("refuses a field the player filled in, one that was never proposed, and a quote that was corrected, and keeps the run", async () => {
      const f = await ready();
      await f.app.inject({ method: "PATCH", url: `${f.base}/${f.id}`, payload: { ...await f.write(), expectedCharacterRevision: (await f.detail(f.id)).character.revision, setOverrides: { "story.role": "Guard" } } });
      expect((await f.answer(f.jobId, [{ path: "story.role", value: "Ferry keeper" }])).statusCode).toBe(422);
      expect((await f.answer(f.jobId, [{ path: "appearance.hair", value: "Red" }])).statusCode).toBe(422);
      await pool.query("UPDATE turns SET narration='Mara waits.' WHERE id=$1", [f.turnId]);
      expect((await f.answer(f.jobId, [{ path: "appearance.eyes", value: "blue eyes" }])).json().code).toBe("cast_draft_evidence_changed");
      expect(await f.jobs()).toMatchObject([{ status: "ready" }]); f.signInAs(randomUUID()); expect((await f.app.inject({ method: "POST", url: `${f.base}/flesh-out/${f.jobId}/resolve`, payload: { expectedCastRevision: 0, expectedBoundary: f.boundary, idempotencyKey: "x", accept: [] } })).statusCode).toBe(404);
    });
  });
});
