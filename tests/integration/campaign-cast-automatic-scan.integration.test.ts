import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import Fastify from "fastify";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createApiCampaignCastApplication, createWorkerCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { castCheckResponse } from "../../services/runtime/src/cast-model-check.js";
import { resolveInheritedTrackingExecution } from "../../services/runtime/src/cast-tracking-provider.js";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createCastAutoScanRepository } from "../../packages/database/src/campaign-cast-auto-scan-repository.js";
import { createTextModelCheckRepository } from "../../packages/database/src/text-model-check-repository.js";
import { enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";

const SECRET = "synthetic-automatic-scan", MODEL = "tracking-model", CHECK_TEXT = "Mira is missing.";
const flags = { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true, nativeTextExecutionPlanAdmission: true };

describe("earlier turns are read without the player", () => {
  let pool: DatabasePool, ownerUserId: string, server: Server, baseUrl: string;
  const campaignIds: string[] = [], profileIds: string[] = [];
  /** What the stand-in server got and how it behaves. It answers a turn with one person, named in the turn's text. */
  let requests: { check: boolean; body: string }[] = [], behaviour: "ok" | "wrong_answer" | "other_model" | "down" | "refuses_key" = "ok";
  const checks = () => requests.filter(request => request.check).length;

  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 6);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    server = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.method === "GET") { response.end(JSON.stringify({ data: [{ id: MODEL }] })); return; }
      let body = ""; for await (const chunk of request) body += chunk;
      const check = body.includes(CHECK_TEXT);
      requests.push({ check, body });
      if (behaviour === "down") { response.statusCode = 503; response.end("{}"); return; }
      if (behaviour === "refuses_key") { response.statusCode = 401; response.end(JSON.stringify({ error: { message: "bad key" } })); return; }
      const v2 = body.includes("cast_discovery_v2");
      const name = /Person\d+/u.exec(body)?.[0] ?? "Nobody", quote = `${name} is missing.`;
      const answer = check ? castCheckResponse(v2 ? 2 : 1) : { version: v2 ? 2 : 1, characters: [{ localKey: name, name, aliases: [], existingCharacterId: null,
        identityEvidence: [{ paragraphId: "p1", quote }], observations: [] }] };
      const content = behaviour === "wrong_answer" ? JSON.stringify({ version: 2, characters: [] }) : JSON.stringify(answer);
      response.end(JSON.stringify({ id: randomUUID(), model: behaviour === "other_model" ? "another-model" : MODEL, choices: [{ message: { content }, finish_reason: "stop" }] }));
    });
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
  }, 60_000);
  beforeEach(() => { requests = []; behaviour = "ok"; });
  afterEach(async () => {
    await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]);
    await pool.query("DELETE FROM text_model_checks WHERE provider_profile_id=ANY($1::uuid[])", [profileIds]);
    await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=ANY($1::uuid[])", [profileIds.splice(0)]);
  });
  afterAll(async () => { await new Promise<void>(done => server.close(() => done())); await pool?.end(); });

  /** A campaign whose turns were accepted without tracking, on a server that nobody checked by hand. */
  async function campaign(turns = 3) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID();
    campaignIds.push(campaignId);
    const profile = await createProvider(pool, { name: `Automatic ${campaignId}`, providerType: "openai_compatible", providerRole: "text", baseUrl, defaultModel: MODEL,
      contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0, enabled: true, apiKey: "synthetic-key", configuration: { textResponseFormatPolicy: "required" } }, SECRET);
    profileIds.push(profile.id);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Automatic scan')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,text_provider_profile_id) VALUES($1,$2,$3,'Automatic scan',0,$4)",
      [campaignId, ownerUserId, versionId, profile.id]);
    const scope = { ownerUserId, campaignId };
    for (let turn = 1; turn <= turns; turn++) await addTurn(scope);
    return { scope, profileId: profile.id };
  }
  async function addTurn(scope: { ownerUserId: string; campaignId: string }): Promise<string> {
    const id = randomUUID();
    const turn = (await pool.query("UPDATE campaigns SET active_turn_number=active_turn_number+1,updated_at=now() WHERE id=$1 RETURNING active_turn_number", [scope.campaignId])).rows[0].active_turn_number;
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [id, ownerUserId, scope.campaignId, turn, `Person${turn} is missing.`]);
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
    await repository.finish(changed, third, { status: "passed", records: [] });
    expect(await repository.read(changed)).toMatchObject({ status: "passed", failures: 0 });
  });
});
