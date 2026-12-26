import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createApiCampaignCastApplication, createWorkerCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { castCheckResponse } from "../../services/runtime/src/cast-model-check.js";
import { prepareCastTracking, resolveInheritedTrackingExecution } from "../../services/runtime/src/cast-tracking-provider.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createCastAutoScanRepository } from "../../packages/database/src/campaign-cast-auto-scan-repository.js";
import { createTextModelCheckRepository } from "../../packages/database/src/text-model-check-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { logger } from "../../packages/logger/src/index.js";

const SECRET = "synthetic-automatic-scan", MODEL = "tracking-model", AUXILIARY = "small-model", NAMED = "named-model", CHECK_TEXT = "Synthetic narration in paragraph p1";
const flags = { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true, nativeTextExecutionPlanAdmission: true };

describe("earlier turns are read without the player", () => {
  let pool: DatabasePool, ownerUserId: string, server: Server, baseUrl: string;
  const campaignIds: string[] = [], profileIds: string[] = [];
  /** What the stand-in server got and how it behaves. It answers a turn with one person, named in the turn's text. */
  type Fault = "wrong_answer" | "down" | "cut_off" | "runaway";
  /** Models that cannot read a turn, and models that fail the check. */
  let faults: Record<string, Fault> = {}, failsCheck: string[] = [];
  let requests: { check: boolean; body: string; model: string }[] = [], behaviour: "ok" | "wrong_answer" | "other_model" | "down" | "refuses_key" = "ok";
  const checks = () => requests.filter(request => request.check).length;

  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 6);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.method === "GET") { response.end(JSON.stringify({ data: [MODEL, AUXILIARY, NAMED].map(id => ({ id })) })); return; }
      let body = ""; for await (const chunk of request) body += chunk;
      const check = body.includes(CHECK_TEXT), { model } = JSON.parse(body) as { model: string }, fault = check ? undefined : faults[model];
      requests.push({ check, body, model });
      if (behaviour === "down" || fault === "down") { response.statusCode = 503; response.end("{}"); return; }
      if (behaviour === "refuses_key") { response.statusCode = 401; response.end(JSON.stringify({ error: { message: "bad key" } })); return; }
      const version = Number(/cast_discovery_v(\d)/u.exec(body)?.[1] ?? 1) as 1 | 2 | 3;
      const name = /Person\d+/u.exec(body)?.[0] ?? "Nobody", quote = `${name} is missing.`;
      const answer = check ? castCheckResponse(version) : { version, characters: name === "Nobody" ? [] : [{ localKey: name, name, aliases: [], existingCharacterId: null,
        identityEvidence: [{ paragraphId: "p1", quote }], ...(version === 3 ? { clothing: null } : {}), observations: [] }] };
      // An answer without anybody is a good one, because many turns name nobody. One without the list is not.
      // A runaway model breaks its own JSON and then writes tokens that show nothing until the limit of the request.
      const written = fault === "runaway" ? (JSON.parse(body) as { max_tokens: number }).max_tokens : 5;
      const content = fault === "runaway" ? `{"version":${version},"characters":[{"name":"${name}","aliases: [],"` : fault === "wrong_answer" ? JSON.stringify({ version }) : behaviour === "wrong_answer" || check && failsCheck.includes(model) ? JSON.stringify({ version, characters: [] }) : JSON.stringify(answer);
      response.end(JSON.stringify({ id: randomUUID(), usage: { prompt_tokens: 10, completion_tokens: written, total_tokens: 10 + written, cost: 0.01 }, model: behaviour === "other_model" ? "another-model" : model, choices: [{ message: { content }, finish_reason: fault === "cut_off" || fault === "runaway" ? "length" : "stop" }] }));
    });
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  }, 60_000);
  beforeEach(() => { requests = []; behaviour = "ok"; faults = {}; failsCheck = []; });
  afterEach(async () => {
    await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]);
    await pool.query("DELETE FROM text_model_checks WHERE provider_profile_id=ANY($1::uuid[])", [profileIds]);
    await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=ANY($1::uuid[])", [profileIds.splice(0)]);
  });
  afterAll(async () => { await new Promise<void>(done => server.close(() => done())); await pool?.end(); });

  async function provider(providerRole: "text" | "auxiliary", defaultModel: string, configuration = {}, contextWindowTokens = 32768) {
    const profile = await createProvider(pool, { name: `${providerRole} ${randomUUID()}`, providerType: "openai_compatible", providerRole, baseUrl, defaultModel,
      contextWindowTokens, maxOutputTokens: 2048, temperature: 0, enabled: true, apiKey: "synthetic-key", configuration: { textResponseFormatPolicy: "required", ...configuration } }, SECRET);
    profileIds.push(profile.id);
    return profile;
  }
  /** A campaign whose turns were accepted without tracking, on a server that nobody checked by hand. */
  async function campaign(turns = 3) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID();
    campaignIds.push(campaignId);
    const profile = await provider("text", MODEL);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Automatic scan')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,text_provider_profile_id) VALUES($1,$2,$3,'Automatic scan',0,$4)",
      [campaignId, ownerUserId, versionId, profile.id]);
    const scope = { ownerUserId, campaignId };
    for (let turn = 1; turn <= turns; turn++) await addTurn(scope);
    return { scope, profileId: profile.id };
  }
  async function addTurn(scope: { ownerUserId: string; campaignId: string }, more = ""): Promise<string> {
    const id = randomUUID();
    const turn = (await pool.query("UPDATE campaigns SET active_turn_number=active_turn_number+1,updated_at=now() WHERE id=$1 RETURNING active_turn_number", [scope.campaignId])).rows[0].active_turn_number;
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [id, ownerUserId, scope.campaignId, turn, `Person${turn} is missing.${more}`]);
    return id;
  }
  function services(overrides: Partial<typeof flags> = {}) {
    const config = { ...flags, ...overrides }, transport = installIntegrationProviderTransport();
    // The operator's verification file is empty, as in a new installation.
    const options = { ...config, credentialSecret: SECRET, transport, schemaVerifications: [] };
    const apiProviders = createApiProviderApplicationComposition(pool, options).generation, workerProviders = createWorkerProviderApplicationComposition(pool, options).generation;
    const worker = createWorkerCampaignCastApplication(pool, config, workerProviders.preparedTextExecutor, workerProviders);
    return { api: createApiCampaignCastApplication(pool, config, apiProviders), apiProviders, workerProviders, worker,
      /** What an idle worker does until nothing is left. The first look for work is the only one, because the next is seconds later. */
      async work() { for (let step = 0; step < 60; step++) if (!await worker.runNext("automatic")) return; throw new Error("The worker did not become idle."); } };
  }
  /** The people the story names, without the row of the player's own character. */
  const names = async (scope: { ownerUserId: string; campaignId: string }) =>
    (await createPostgresCampaignCastRepository(pool).current(scope)).characters.map(character => character.name).filter(name => name.startsWith("Person")).sort();

  it("refuses a model nobody checked, checks it with a made-up text, and then reads the whole story", async () => {
    const { scope, profileId } = await campaign(3), { api, worker, workerProviders, work } = services();
    // This was the end of the road before: tracking a turn needs evidence that nothing in the app could make.
    const execution = await resolveInheritedTrackingExecution(workerProviders, ownerUserId, profileId);
    await expect(workerProviders.prepareCastDiscoveryExecution!({ ...scope, execution })).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(requests).toHaveLength(0);
    expect(await api.scans!.automatic(scope)).toEqual({ state: "waiting", untrackedTurns: 3, problem: null });

    expect(await worker.runNext("automatic")).toBeTruthy();
    expect(checks()).toBe(1);
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).not.toContain("Person");
    expect(await api.scans!.automatic(scope)).toMatchObject({ state: "scanning", problem: null });

    await work();
    expect(await names(scope)).toEqual(["Person1", "Person2", "Person3"]);
    expect(await api.scans!.automatic(scope)).toEqual({ state: "up_to_date", untrackedTurns: 0, problem: null });
    expect(await api.scans!.latest(scope)).toMatchObject({ status: "complete", fromTurn: 1, throughTurn: 3, completeTurns: 3, failedTurns: 0, follow: true });
    expect(checks()).toBe(1);
  });

  it("tries a turn that is too long to send once, and does not start the same scan again and again", async () => {
    const { scope } = await campaign(3), { api, work } = services();
    // More than the 32 parts a turn may have. No job is made for it, only the scan knows why it was not read.
    const setNarration = (narration: string) => pool.query("UPDATE turns SET narration=$2 WHERE campaign_id=$1 AND turn_number=2", [scope.campaignId, narration]);
    await setNarration(`Person2 is missing. ${"The road went on and on. ".repeat(24_000)}`);
    await work();
    expect(await names(scope)).toEqual(["Person1", "Person3"]);
    const scans = async () => (await pool.query("SELECT status FROM campaign_cast_scans WHERE campaign_id=$1 ORDER BY created_at", [scope.campaignId])).rows.map(row => row.status);
    expect(await scans()).toEqual(["failed"]);
    expect(await api.scans!.automatic(scope)).toEqual({ state: "up_to_date", untrackedTurns: 0, problem: null });
    const sent = requests.length;
    for (let look = 0; look < 3; look++) await services().work();
    // Asking for it does not help either: the text is the same.
    await api.scans!.requestAutomatic(scope);
    await services().work();
    expect(await scans()).toEqual(["failed"]);
    expect(requests).toHaveLength(sent);

    // Another unread turn starts a scan, and the long one does not start a second one after it.
    const turnId = await addTurn(scope);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId, admissionUnavailable: true, enabled: true }));
    for (let look = 0; look < 3; look++) await services().work();
    expect(await scans()).toEqual(["cancelled", "failed"]);
    expect(await names(scope)).toEqual(["Person1", "Person3", "Person4"]);
  });

  it("reads the turns that were accepted while tracking could not run, and connects them to the ones already read", async () => {
    const { scope } = await campaign(1), { api, work } = services();
    await work();
    // Tracking was refused for these two, as it was before the model was checked.
    for (let turn = 2; turn <= 3; turn++) {
      const turnId = await addTurn(scope);
      await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId, admissionUnavailable: true, enabled: true }));
    }
    expect(await api.scans!.automatic(scope)).toMatchObject({ state: "waiting", untrackedTurns: 2 });
    await services().work();
    expect(await names(scope)).toEqual(["Person1", "Person2", "Person3"]);
    expect(await api.scans!.automatic(scope)).toMatchObject({ state: "up_to_date" });
    // One check served both scans.
    expect(checks()).toBe(1);
  });

  it.each([["wrong_answer", "invalid_answer"], ["other_model", "model_mismatch"], ["down", "provider_unreachable"], ["refuses_key", "provider_refused"]] as const)(
    "says why it cannot start when the server's behaviour is %s, waits, and starts at once when the player asks again", async (failing, problem) => {
      const { scope } = await campaign(2), { api, worker } = services();
      behaviour = failing;
      await worker.runNext("automatic");
      expect(await api.scans!.automatic(scope)).toEqual({ state: "blocked", untrackedTurns: 2, problem });
      expect(requests.every(request => request.check)).toBe(true);
      const sent = requests.length;
      // Neither the campaign nor the model is due, so nothing is sent again.
      await services().work();
      await pool.query("UPDATE campaign_cast_auto_scans SET next_attempt_at=clock_timestamp() WHERE campaign_id=$1", [scope.campaignId]);
      await services().work();
      expect(requests).toHaveLength(sent);
      expect(await api.scans!.automatic(scope)).toMatchObject({ state: "blocked", problem });
      behaviour = "ok";
      expect(await api.scans!.requestAutomatic(scope)).toMatchObject({ state: "waiting", problem: null });
      await services().work();
      expect(await names(scope)).toEqual(["Person1", "Person2"]);
    });

  it("starts nothing after a Cancel until the player asks for it", async () => {
    const { scope } = await campaign(3), { api, worker } = services();
    await worker.runNext("automatic");
    const scan = (await api.scans!.latest(scope))!;
    await api.scans!.control(scope, scan.id, "cancel");
    await services().work();
    expect(await api.scans!.automatic(scope)).toMatchObject({ state: "stopped", untrackedTurns: 3 });
    expect(await names(scope)).toEqual([]);
    await api.scans!.requestAutomatic(scope);
    await services().work();
    expect(await names(scope)).toEqual(["Person1", "Person2", "Person3"]);
  });

  it("leaves a campaign alone that is off, archived or was not played lately, and reads an old one when the player asks", async () => {
    const off = await campaign(1), old = await campaign(2), archived = await campaign(1), { api, work } = services();
    await pool.query("UPDATE campaigns SET character_tracking='off' WHERE id=$1", [off.scope.campaignId]);
    await pool.query("UPDATE campaigns SET updated_at=now()-interval '8 days' WHERE id=$1", [old.scope.campaignId]);
    await pool.query("UPDATE campaigns SET status='archived' WHERE id=$1", [archived.scope.campaignId]);
    await work();
    expect(requests).toHaveLength(0);
    expect(await api.scans!.automatic(off.scope)).toEqual({ state: "off", untrackedTurns: 1, problem: null });
    expect(await api.scans!.automatic(old.scope)).toEqual({ state: "idle", untrackedTurns: 2, problem: null });
    expect(await api.scans!.automatic(archived.scope)).toMatchObject({ state: "idle" });
    await expect(api.scans!.requestAutomatic(off.scope)).rejects.toMatchObject({ code: "campaign_tracking_off" });
    await api.scans!.requestAutomatic(old.scope);
    await services().work();
    expect(await names(old.scope)).toEqual(["Person1", "Person2"]);
  });

  it("lets story generation go first, and two workers never start the same campaign", async () => {
    const { scope } = await campaign(2), { workerProviders } = services();
    const repository = createCastAutoScanRepository(pool, () => true, () => true);
    const claims = (await Promise.all([repository.claim(60), repository.claim(60), repository.claim(60)])).filter(claim => claim !== null);
    expect(claims).toHaveLength(1);
    // A claim that a restart ended is free again when its lease runs out, and the old one can no longer start anything.
    await pool.query("UPDATE campaign_cast_auto_scans SET lease_expires_at=clock_timestamp() WHERE campaign_id=$1", [scope.campaignId]);
    const next = (await repository.claim(60))!;
    expect(next.scope).toEqual(scope);
    const provider = await workerProviders.resolveCastTrackingExecution!({ ...scope, providerProfileId: profileIds[0]! });
    const execution = await workerProviders.prepareCastDiscoveryExecution!({ ...scope, execution: provider!, modelCheck: "check" });
    expect(await repository.start(claims[0]!, execution)).toBe(false);
    expect(await repository.start(next, execution)).toBe(true);
    expect((await pool.query("SELECT 1 FROM campaign_cast_scans WHERE campaign_id=$1", [scope.campaignId])).rowCount).toBe(1);
  });

  it.each([["claims", "lease_token=gen_random_uuid(),lease_expires_at=clock_timestamp()+interval '1 minute'"], ["claims and settles", "next_attempt_at=clock_timestamp()+interval '1 minute'"]])("leaves a campaign to the worker that %s it between the reading and the lock", async (_name, change) => {
    const { scope } = await campaign(1), row = async () => (await pool.query("SELECT lease_token,lease_expires_at,next_attempt_at FROM campaign_cast_auto_scans WHERE campaign_id=$1", [scope.campaignId])).rows[0];
    await pool.query("INSERT INTO campaign_cast_auto_scans(campaign_id,owner_user_id) VALUES($1,$2)", [scope.campaignId, ownerUserId]);
    // The other worker is done right after this one has read that the campaign is free.
    let other: unknown;
    const late = { connect: async () => {
      const client = await pool.connect();
      return { release: () => client.release(), query: async (text: string, values?: unknown[]) => {
        const result = await client.query(text, values);
        if (text.includes("SKIP LOCKED")) { expect(result.rowCount).toBe(1); await pool.query(`UPDATE campaign_cast_auto_scans SET ${change} WHERE campaign_id=$1`, [scope.campaignId]); other = await row(); }
        return result;
      } };
    } } as unknown as DatabasePool;
    expect(await createCastAutoScanRepository(late, () => true, () => true).claim(60)).toBeNull();
    expect(other).toBeDefined(); expect(await row()).toEqual(other);
  });

  it("only checks the model for new turns where reading earlier turns is switched off", async () => {
    const { scope } = await campaign(2), { api, work } = services({ castBackfillEnabled: false });
    await work();
    expect(requests).toHaveLength(0);
    const turnId = await addTurn(scope);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId, admissionUnavailable: true, enabled: true }));
    await services({ castBackfillEnabled: false }).work();
    expect(checks()).toBe(1);
    expect(requests).toHaveLength(1);
    expect((await pool.query("SELECT 1 FROM campaign_cast_scans WHERE campaign_id=$1", [scope.campaignId])).rowCount).toBe(0);
    expect(await api.scans!.automatic(scope)).toMatchObject({ state: "off" });
    await expect(api.scans!.requestAutomatic(scope)).rejects.toMatchObject({ code: "cast_discovery_disabled" });
  });

  it("answers over HTTP how the reading stands, and explains a refusal in words", async () => {
    const { scope } = await campaign(2), { api } = services();
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: api, enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const url = `/api/v1/campaigns/${scope.campaignId}/cast/scans`;
      expect((await app.inject({ url })).json()).toMatchObject({ scan: null, automatic: { state: "waiting", untrackedTurns: 2, problem: null }, capabilities: { castBackfill: true } });
      behaviour = "wrong_answer";
      const refused = await app.inject({ method: "POST", url: `${url}/preview`, payload: { fromTurn: 1, throughTurn: 2, expectedBoundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: "by-hand" } });
      expect(refused.statusCode).toBe(503);
      expect(refused.json()).toMatchObject({ code: "cast_discovery_unavailable", message: expect.stringMatching(/model/iu) });
      const asked = await app.inject({ method: "POST", url: `${url}/automatic`, payload: {} });
      expect(asked.statusCode).toBe(202);
      expect(asked.json()).toEqual({ automatic: { state: "waiting", untrackedTurns: 2, problem: null } });
      expect((await app.inject({ method: "POST", url: `${url}/automatic`, payload: { from: 1 } })).statusCode).toBe(422);
      expect((await app.inject({ url: `/api/v1/campaigns/${randomUUID()}/cast/scans` })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  describe("with an Auxiliary model", () => {
    type Scope = { ownerUserId: string; campaignId: string };
    /** Runs all work, without the pause before a second try. */
    async function drain(scope: Scope, { worker } = services()) {
      for (let step = 0; step < 60; step++) {
        await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1", [scope.campaignId]);
        await worker.runNext("auxiliary");
        const waiting = await pool.query(`SELECT 1 FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND status IN ('queued','retry_wait','running')
          UNION ALL SELECT 1 FROM campaign_cast_scans WHERE campaign_id=$1 AND status IN ('queued','running')`, [scope.campaignId]);
        if (step > 1 && !waiting.rowCount) return;
      }
      throw new Error("The worker did not become idle.");
    }
    /** Which models were asked about each person, in order. */
    const asked = () => Object.fromEntries([...new Set(requests.filter(request => !request.check).map(request => /Person\d+(?= is missing)/u.exec(request.body)![0]))]
      .map(name => [name, requests.filter(request => !request.check && request.body.includes(`${name} is missing`)).map(request => request.model)]));
    const jobs = async (scope: Scope) => (await pool.query(`SELECT status,execution_snapshot->>'providerProfileId' AS profile,story_fallback->'execution'->>'providerProfileId' AS fallback,story_fallback->>'source' AS source
      FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number`, [scope.campaignId])).rows;
    /** The stored requests: the turn and the model that was asked. */
    const sent = async (scope: Scope) => (await pool.query(`SELECT job.turn_number AS turn,attempt.requested_model AS model FROM prepared_text_physical_attempts attempt
      JOIN campaign_cast_discovery_jobs job ON job.id::text=attempt.logical_reservation->>'jobId' WHERE job.campaign_id=$1 ORDER BY attempt.dispatched_at`, [scope.campaignId])).rows.map(row => [row.turn, row.model]);
    const costs = async (scope: Scope) => Object.fromEntries((await pool.query("SELECT provider_profile_id AS id,count(*)::int AS count FROM provider_cost_events WHERE campaign_id=$1 GROUP BY 1", [scope.campaignId])).rows.map(row => [row.id, row.count]));
    const scan = async (scope: Scope) => (await pool.query("SELECT status,execution_snapshot->>'providerProfileId' AS profile,story_fallback IS NOT NULL AS fallback FROM campaign_cast_scans WHERE campaign_id=$1", [scope.campaignId])).rows;
    const choose = (scope: Scope, choice: string, profile: string | null = null) =>
      pool.query("UPDATE campaigns SET character_tracking_provider_choice=$2,character_tracking_provider_profile_id=$3 WHERE id=$1", [scope.campaignId, choice, profile]);
    const story = (graph: ReturnType<typeof services>, profileId: string) => async () => resolveInheritedTrackingExecution(graph.workerProviders, ownerUserId, profileId);
    /** Accepts a turn as the generation worker does: with the models that are chosen now. */
    async function acceptTurn(scope: Scope, profileId: string, more = "") {
      const graph = services(), execution = await prepareCastTracking(graph.workerProviders, { ...scope, modelCheck: "check", story: story(graph, profileId) });
      const turnId = await addTurn(scope, more);
      return (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope, turnId, execution, enabled: true })))!;
    }

    it("sends exactly the request of before when there is none, and the same one to the Auxiliary model", async () => {
      const bodies = async (scope: Scope) => { requests = []; await drain(scope); return requests.filter(request => !request.check).map(request => request.body.replaceAll(/[0-9a-f]{8}-[0-9a-f-]{27}/gu, "id")); };
      const before = await campaign(1), graph = services(), execution = await story(graph, before.profileId)();
      await bodies(before.scope);
      // What the application prepared before there was a default order: the story provider, and nothing else.
      const stable = (value: unknown) => JSON.parse(JSON.stringify(value).replaceAll(/"(selectedAt|selectionHash)":"[^"]+"/gu, '"$1":""')) as unknown;
      const prepared = await graph.workerProviders.prepareCastDiscoveryExecution!({ ...before.scope, execution });
      expect(stable(await prepareCastTracking(graph.workerProviders, { ...before.scope, story: async () => execution }))).toEqual(stable(prepared));
      expect(stable((await pool.query("SELECT execution_snapshot,story_fallback FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [before.scope.campaignId])).rows))
        .toEqual(stable([{ execution_snapshot: prepared, story_fallback: null }]));
      const without = await campaign(1), sent = await bodies(without.scope);
      expect(sent).toHaveLength(1);
      await provider("auxiliary", AUXILIARY);
      const choseStory = await campaign(1); await choose(choseStory.scope, "story");
      expect(await bodies(choseStory.scope)).toEqual(sent);
      const onDefault = await campaign(1);
      expect(await bodies(onDefault.scope)).toEqual(sent.map(body => body.replace(`"model":"${MODEL}"`, `"model":"${AUXILIARY}"`)));
    });

    it("reads the story with it and keeps the story model behind it", async () => {
      const auxiliary = await provider("auxiliary", AUXILIARY, { trackingConcurrency: 1 }), { scope, profileId } = await campaign(3);
      const pools = vi.fn();
      const watched = services(), lease = async () => pools((await pool.query("SELECT pool_key FROM text_provider_capacity_leases")).rows.map(row => row.pool_key));
      server.prependListener("request", lease);
      try { await drain(scope, watched); } finally { server.off("request", lease); }
      expect(asked()).toEqual({ Person1: [AUXILIARY], Person2: [AUXILIARY], Person3: [AUXILIARY] });
      expect(await names(scope)).toEqual(["Person1", "Person2", "Person3"]);
      expect(await jobs(scope)).toEqual(Array(3).fill({ status: "complete", profile: auxiliary.id, fallback: profileId, source: "default_auxiliary" }));
      expect(await scan(scope)).toEqual([{ status: "complete", profile: auxiliary.id, fallback: true }]);
      // The limit of the profile that does the work.
      expect(pools.mock.calls.flat(2)).toContain(`tracking:${auxiliary.id}`); expect(pools.mock.calls.flat(2)).not.toContain(`tracking:${profileId}`);
      expect(await sent(scope)).toEqual([[1, AUXILIARY], [2, AUXILIARY], [3, AUXILIARY]]);
    });

    it.each([["wrong_answer", "invalid_output"], ["down", "provider_failed"], ["cut_off", "invalid_output"]] as const)(
      "asks the story model once for a turn when the Auxiliary model's fault is %s, and moves a scan there after three in a row", async (fault, reason) => {
        const auxiliary = await provider("auxiliary", AUXILIARY), { scope, profileId } = await campaign(5), warn = vi.spyOn(logger, "warn");
        faults = { [AUXILIARY]: fault };
        try {
          await drain(scope);
          const events = warn.mock.calls.map(([fields]) => fields as unknown as Record<string, unknown>), fallbacks = events.filter(fields => fields.event === "auxiliary_model_fallback");
          expect(fallbacks).toHaveLength(3);
          expect(fallbacks[0]).toEqual({ event: "auxiliary_model_fallback", task: "cast_discovery", jobId: expect.any(String), campaignId: scope.campaignId, source: "default_auxiliary", reason,
            providerProfileId: auxiliary.id, storyProviderProfileId: profileId });
          expect(events.filter(fields => fields.event === "auxiliary_model_scan_fallback")).toHaveLength(1);
          expect(JSON.stringify(fallbacks)).not.toContain("Person");
        } finally { warn.mockRestore(); }
        expect(asked()).toEqual({ Person1: [AUXILIARY, MODEL], Person2: [AUXILIARY, MODEL], Person3: [AUXILIARY, MODEL], Person4: [MODEL], Person5: [MODEL] });
        // Each person is recorded once, although two models were asked about three of them.
        expect(await names(scope)).toEqual(["Person1", "Person2", "Person3", "Person4", "Person5"]);
        expect((await jobs(scope)).map(job => [job.status, job.profile, job.fallback])).toEqual(Array(5).fill(["complete", profileId, null]));
        expect(await scan(scope)).toEqual([{ status: "complete", profile: profileId, fallback: false }]);
        expect(await sent(scope)).toEqual([1, 2, 3].flatMap(turn => [[turn, AUXILIARY], [turn, MODEL]]).concat([[4, MODEL], [5, MODEL]]));
        // Each model's cost stands beside its own profile, also after the job moved on.
        expect(await costs(scope)).toEqual({ [profileId]: 5, ...(fault === "down" ? {} : { [auxiliary.id]: 3 }) });
        const mentions = await pool.query("SELECT count(*)::int AS count FROM campaign_cast_observations WHERE campaign_id=$1", [scope.campaignId]);
        expect(mentions.rows[0].count).toBeLessThanOrEqual(5);
      });

    it("names a model that kept writing without a usable answer three times, to the campaigns that use it and until they use another one", async () => {
      const auxiliary = await provider("auxiliary", AUXILIARY), { scope } = await campaign(2), graph = services();
      const runaway = async (of = scope) => (await graph.api.discoveryStatus(of)).runawayModel;
      faults = { [AUXILIARY]: "runaway" };
      await drain(scope, graph);
      // The story model reads each of these turns, so nothing is lost and two odd answers are not worth a word.
      expect(asked()).toEqual({ Person1: [AUXILIARY, MODEL], Person2: [AUXILIARY, MODEL] });
      expect(await names(scope)).toEqual(["Person1", "Person2"]);
      expect(await runaway()).toBeUndefined();
      const other = await campaign(1);
      await drain(other.scope);
      expect(await runaway()).toEqual({ model: AUXILIARY, answers: 3 });
      expect(await runaway(other.scope)).toEqual({ model: AUXILIARY, answers: 3 });
      // It still tracks: Nexus warns, and the player decides.
      expect(await graph.api.trackingDefault!(scope)).toEqual({ auxiliary: { providerProfileId: auxiliary.id, name: auxiliary.name, model: AUXILIARY }, problem: null });
      await choose(other.scope, "story");
      expect(await runaway(other.scope)).toBeUndefined(); expect(await runaway()).toBeDefined();
      await pool.query("UPDATE campaigns SET auxiliary_model_choice='story' WHERE id=$1", [scope.campaignId]);
      expect(await runaway()).toBeUndefined();
      await pool.query("UPDATE campaigns SET auxiliary_model_choice='profile',auxiliary_provider_profile_id=$2 WHERE id=$1", [scope.campaignId, auxiliary.id]);
      expect(await runaway()).toBeDefined();
      await pool.query("UPDATE campaigns SET auxiliary_model_choice='default',auxiliary_provider_profile_id=NULL WHERE id=$1", [scope.campaignId]);
      // Two profiles and neither is the default one: Nexus uses none of them.
      const second = await provider("auxiliary", NAMED);
      expect(await runaway()).toBeUndefined();
      await pool.query("UPDATE provider_profiles SET is_default=true WHERE id=$1", [auxiliary.id]);
      expect(await runaway()).toBeDefined();
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [second.id]);
      // Another model in the same profile, and a week without such an answer.
      const model = (name: string) => pool.query("UPDATE provider_profiles SET default_model=$2,text_selection=jsonb_build_object('kind','model','modelId',$2::text) WHERE id=$1", [auxiliary.id, name]);
      await model(NAMED); expect(await runaway()).toBeUndefined();
      await model(AUXILIARY); expect(await runaway()).toBeDefined();
      await pool.query("UPDATE text_model_checks SET updated_at=now()-interval '8 days' WHERE provider_profile_id=$1", [auxiliary.id]);
      expect(await runaway()).toBeUndefined();
      await createTextModelCheckRepository(pool).countRunaway({ ownerUserId, providerProfileId: auxiliary.id, operation: "cast_discovery" }, AUXILIARY);
      expect((await pool.query("SELECT failures FROM text_model_checks WHERE provider_profile_id=$1", [auxiliary.id])).rows).toEqual([{ failures: 1 }]);
    });

    it("asks a story model again after a runaway answer, and says what to do when both tries fail", async () => {
      const { scope, profileId } = await campaign(1), graph = services();
      faults = { [MODEL]: "runaway" };
      await drain(scope, graph);
      expect(asked()).toEqual({ Person1: [MODEL, MODEL] });
      // The turn is not divided: its text is not too long.
      expect((await pool.query("SELECT status,diagnostic_code,jsonb_array_length(chunks) AS chunks FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [scope.campaignId])).rows)
        .toEqual([{ status: "failed", diagnostic_code: "runaway_output", chunks: 1 }]);
      expect(await graph.api.discoveryStatus(scope)).toMatchObject({ firstGap: { turnNumber: 1, status: "failed", diagnosticCode: "runaway_output" } });
      expect((await pool.query("SELECT status,failures FROM text_model_checks WHERE provider_profile_id=$1", [profileId])).rows).toEqual([{ status: "passed", failures: 2 }]);
    });

    it("leaves a scan on the Auxiliary model after a single odd answer", async () => {
      const auxiliary = await provider("auxiliary", AUXILIARY), { scope } = await campaign(4), graph = services();
      faults = { [AUXILIARY]: "wrong_answer" };
      const reads = server.listenerCount("request"), heal = () => { if (requests.some(request => !request.check && request.model === MODEL)) faults = {}; };
      server.on("request", heal);
      try { await drain(scope, graph); } finally { server.off("request", heal); }
      expect(server.listenerCount("request")).toBe(reads);
      expect(asked()).toMatchObject({ Person1: [AUXILIARY, MODEL], Person4: [AUXILIARY] });
      expect(await scan(scope)).toEqual([{ status: "complete", profile: auxiliary.id, fallback: true }]);
    });

    it("does not ask the Auxiliary model again after a worker stopped, and gives the story model one try", async () => {
      await provider("auxiliary", AUXILIARY);
      const { scope, profileId } = await campaign(0), id = await acceptTurn(scope, profileId);
      requests = []; faults = { [AUXILIARY]: "wrong_answer", [MODEL]: "wrong_answer" };
      // This worker stops while the Auxiliary model works. Whether the request was sent is not known.
      expect(await createCastDiscoveryJobRepository(pool, () => true).claim("stopped")).toMatchObject({ id, attempt: 1 });
      await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [id]);
      await drain(scope);
      expect(asked()).toEqual({ Person1: [MODEL] });
      expect(await jobs(scope)).toEqual([{ status: "failed", profile: profileId, fallback: null, source: null }]);
      // Retry keeps the model that the job has now.
      faults = {};
      const { api } = services(), boundary = (await pool.query("SELECT revision,timeline_revision FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0];
      await api.retryDiscovery(scope, id, { expectedCastRevision: boundary.revision, expectedBoundary: { turnNumber: 1, timelineRevision: boundary.timeline_revision }, idempotencyKey: "again" });
      await drain(scope);
      expect(asked()).toEqual({ Person1: [MODEL, MODEL] }); expect(await names(scope)).toEqual(["Person1"]);
    });

    it("keeps the models that a turn was queued with", async () => {
      // The first turn is queued before there is an Auxiliary model.
      const early = await campaign(0); await acceptTurn(early.scope, early.profileId);
      const auxiliary = await provider("auxiliary", AUXILIARY), { scope, profileId } = await campaign(0);
      await acceptTurn(scope, profileId); await choose(scope, "story"); await acceptTurn(scope, profileId);
      requests = [];
      await drain(early.scope); await drain(scope);
      expect(await sent(early.scope)).toEqual([[1, MODEL]]); expect(await sent(scope)).toEqual([[1, AUXILIARY], [2, MODEL]]);
      expect((await jobs(early.scope)).map(job => [job.profile, job.fallback])).toEqual([[early.profileId, null]]);
      expect((await jobs(scope)).map(job => [job.profile, job.fallback])).toEqual([[auxiliary.id, profileId], [profileId, null]]);
    });

    it("sends a turn that is too large for the Auxiliary model to the story model only", async () => {
      await provider("auxiliary", AUXILIARY, {}, 6656);
      const { scope, profileId } = await campaign(0), warn = vi.spyOn(logger, "warn");
      await acceptTurn(scope, profileId, `\n\n${"The road went on and on. ".repeat(450)}`); await acceptTurn(scope, profileId);
      requests = [];
      try { await drain(scope); expect(warn.mock.calls.map(([fields]) => fields)).toContainEqual(expect.objectContaining({ event: "auxiliary_model_fallback", reason: "too_large" })); } finally { warn.mockRestore(); }
      expect(await sent(scope)).toEqual([[1, MODEL], [2, AUXILIARY]]); expect(await names(scope)).toEqual(["Person1", "Person2"]);
    });

    it.each(["turned off", "deleted"])("reads a queued turn with its story model when the Auxiliary profile was %s", async (change) => {
      const auxiliary = await provider("auxiliary", AUXILIARY), { scope, profileId } = await campaign(0);
      await acceptTurn(scope, profileId);
      requests = [];
      if (change === "deleted") { await pool.query("DELETE FROM text_model_checks WHERE provider_profile_id=$1", [auxiliary.id]); await pool.query("DELETE FROM provider_profiles WHERE id=$1", [auxiliary.id]); }
      else await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [auxiliary.id]);
      await drain(scope);
      expect(asked()).toEqual({ Person1: [MODEL] }); expect(await names(scope)).toEqual(["Person1"]);
      expect(await jobs(scope)).toEqual([{ status: "complete", profile: profileId, fallback: null, source: null }]);
    });

    it("stays with the story model for work that began without an Auxiliary model, also for a later part, after a restart and in the rest of a scan", async () => {
      const scanned = await campaign(3), accepted = await campaign(0);
      // More text than one request takes, so the turn is read in parts.
      const id = await acceptTurn(accepted.scope, accepted.profileId, `\n\n${"The road went on and on. ".repeat(800)}`);
      requests = [];
      // One worker reads the first part and starts the scan of the other campaign. Its try at the second part ends without a result.
      const before = services(), turns = () => requests.filter(request => !request.check).length;
      while (!turns()) await before.worker.runNext("before");
      expect((await pool.query("SELECT chunk_ordinal,story_fallback FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows).toEqual([{ chunk_ordinal: 1, story_fallback: null }]);
      await before.worker.runNext("automatic"); while (!(await scan(scanned.scope)).length) await before.worker.runNext("automatic");
      await pool.query("UPDATE campaign_cast_discovery_jobs SET status='retry_wait',attempt=1,checkpoint=NULL WHERE id=$1 AND status<>'complete'", [id]);
      await provider("auxiliary", AUXILIARY);
      await drain(accepted.scope); await drain(scanned.scope);
      expect(new Set(requests.map(request => request.model))).toEqual(new Set([MODEL]));
      for (const { scope, profileId } of [scanned, accepted]) expect((await jobs(scope)).every(job => job.status === "complete" && job.profile === profileId && job.fallback === null)).toBe(true);
      expect(await scan(scanned.scope)).toEqual([{ status: "complete", profile: scanned.profileId, fallback: false }]);
      // The next turn of the same campaign has the new model.
      await acceptTurn(accepted.scope, accepted.profileId); await drain(accepted.scope);
      expect((await sent(accepted.scope)).at(-1)).toEqual([2, AUXILIARY]);
    });

    it("keeps to a named tracking provider, also when it fails", async () => {
      await provider("auxiliary", AUXILIARY);
      const named = await provider("text", NAMED), { scope } = await campaign(2);
      await choose(scope, "story", named.id); faults = { [NAMED]: "down" };
      await drain(scope);
      expect(Object.keys(asked())).toEqual(["Person1", "Person2"]); expect(new Set(requests.map(request => request.model))).toEqual(new Set([NAMED]));
      expect((await jobs(scope)).map(job => [job.status, job.profile, job.fallback])).toEqual(Array(2).fill(["failed", named.id, null]));
      // Turned off, it stops tracking: no other model gets the text.
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [named.id]);
      await expect(prepareCastTracking(services().workerProviders, { ...scope, modelCheck: "check", story: () => { throw new Error("The story model was asked."); } })).rejects.toThrow("Enabled text provider profile not found.");
    });

    it("tracks with the story model while the Auxiliary model fails the check, says so, and checks it again when asked", async () => {
      const auxiliary = await provider("auxiliary", AUXILIARY), { scope, profileId } = await campaign(2), graph = services();
      const described = { providerProfileId: auxiliary.id, name: auxiliary.name, model: AUXILIARY };
      failsCheck = [AUXILIARY];
      const app = Fastify();
      await app.register(registerCampaignCastRoutes, { application: graph.api, enabled: true, resolveOwner: async () => ({ ownerUserId }) });
      try {
        const url = `/api/v1/campaigns/${scope.campaignId}/cast/tracking-default`, read = async () => (await app.inject({ url })).json();
        expect(await read()).toEqual({ auxiliary: described, problem: "check_running" });
        expect(requests).toHaveLength(0);
        await drain(scope, graph);
        expect(asked()).toEqual({ Person1: [MODEL], Person2: [MODEL] });
        expect((await jobs(scope)).map(job => [job.profile, job.fallback])).toEqual(Array(2).fill([profileId, null]));
        expect(await read()).toEqual({ auxiliary: described, problem: "invalid_answer" });
        failsCheck = []; requests = [];
        const checked = await app.inject({ method: "POST", url: `${url}/check`, payload: {} });
        expect(checked.json()).toEqual({ auxiliary: described, problem: null });
        expect(requests.map(request => [request.check, request.model])).toEqual([[true, AUXILIARY]]);
        expect(requests[0]!.body).not.toContain("Person");
        expect(await read()).toEqual({ auxiliary: described, problem: null });
        // The campaign's own choice of the story model for supporting work holds here too.
        await pool.query("UPDATE campaigns SET auxiliary_model_choice='story' WHERE id=$1", [scope.campaignId]);
        expect(await read()).toEqual({ auxiliary: null, problem: null });
        expect((await app.inject({ method: "POST", url: `${url}/check`, payload: { model: MODEL } })).statusCode).toBe(422);
        expect((await app.inject({ url: `/api/v1/campaigns/${randomUUID()}/cast/tracking-default` })).statusCode).toBe(404);
      } finally { await app.close(); }
    });
  });

  it("keeps one result per model, and drops the result of a check that lost its lease", async () => {
    const { profileId } = await campaign(1), repository = createTextModelCheckRepository(pool);
    const subject = { ownerUserId, providerProfileId: profileId, operation: "cast_discovery" as const, checkKey: "a".repeat(64) }, changed = { ...subject, checkKey: "b".repeat(64) };
    expect(await repository.read(subject)).toBeNull();
    const first = (await repository.claim(subject, 60))!;
    expect(await repository.claim(subject, 60)).toBeNull();
    // Other settings are another question, so they do not wait for the running check.
    const second = (await repository.claim(changed, 60))!;
    expect(second).toBeTruthy();
    await repository.finish(subject, first, { status: "failed", failureCode: "invalid_answer", retryAfterSeconds: 60 });
    expect(await repository.read(subject)).toBeNull();
    await repository.finish(changed, second, { status: "failed", failureCode: "invalid_answer", retryAfterSeconds: 60 });
    expect(await repository.read(changed)).toMatchObject({ status: "failed", failureCode: "invalid_answer", failures: 1 });
    const third = (await repository.claim(changed, 60))!;
    await repository.finish(changed, third, { status: "passed", records: [{ model: MODEL }] as never });
    expect(await repository.read(changed)).toMatchObject({ status: "passed", failures: 0 });
    // Runaway answers are counted on the model that passed, and they do not make the next failed check wait longer.
    await repository.countRunaway(changed, MODEL); await repository.countRunaway(changed, AUXILIARY); await repository.countRunaway(changed, MODEL);
    expect(await repository.read(changed)).toMatchObject({ status: "passed", failures: 2 });
    const fourth = (await repository.claim(changed, 60))!;
    await repository.countRunaway(changed, MODEL);
    await repository.finish(changed, fourth, { status: "failed", failureCode: "invalid_answer", retryAfterSeconds: 60 });
    expect(await repository.read(changed)).toMatchObject({ status: "failed", failures: 1 });
  });
});
