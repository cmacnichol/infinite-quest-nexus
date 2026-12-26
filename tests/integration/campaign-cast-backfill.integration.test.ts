import { createServer } from "node:http";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createApiCastBackfillApplication } from "../../services/runtime/src/campaign-cast-backfill-composition.js";
import { createWorkerCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { getProviderOutputSchemaV2, openAiOutputSchemaVersions } from "../../packages/contracts/src/provider-output-schema.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createCastBackfillRepository } from "../../packages/database/src/campaign-cast-backfill-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT } from "../../packages/contracts/src/prompt-library.js";
import { applyCastBoundaryChange } from "../../packages/database/src/campaign-cast-lifecycle.js";
import Fastify from "fastify";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createPostgresPreparedTextAttemptRepository } from "../../packages/database/src/prepared-text-attempt-repository.js";

describe("accepted-history scan preview", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [];
  const scanProfileIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60000);
  afterEach(async () => {
    await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]);
    if (scanProfileIds.length) await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=ANY($1::uuid[])", [scanProfileIds.splice(0)]);
  });
  afterAll(async () => { await pool?.end(); });
  async function fixture(timeoutMs = 30000, turns = 3) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), providerProfileId = randomUUID();
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Scan fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Scan fixture',$4)", [campaignId, ownerUserId, versionId, turns]);
    const turnIds: string[] = [];
    for (let n = 1; n <= turns; n++) {
      const id = randomUUID(); turnIds.push(id);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,'Mara has blue eyes.')", [id, ownerUserId, campaignId, n]);
    }
    const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "scan-fixture" }, preset: null,
      candidates: [{ modelId: "scan-fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
      presetSystemPrompt: "", parameters: {}, endpointReference: "fixture-endpoint", credentialReference: providerProfileId,
      profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs: timeoutMs, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
    return { scope: { ownerUserId, campaignId }, turnIds,
      request: { fromTurn: 1, throughTurn: turns, expectedBoundary: { turnNumber: turns, timelineRevision: 0 }, idempotencyKey: "scan" },
      execution: { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) } };
  }
  /**
   * Runs the scheduler and one worker until the scan stops. `outcome` says what the provider does with a turn:
   * a diagnostic fails the claim, anything else publishes an empty result. Returns the turns in the order they were claimed.
   */
  async function drive(scope: { ownerUserId: string; campaignId: string }, scanId: string, outcome: (turn: number) => "ok" | "provider_failed" | "provider_timeout" | "invalid_output" = () => "ok", limit = 200) {
    const scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claimed: number[] = [];
    for (let step = 0; step < limit; step++) {
      await scans.scheduleNext();
      await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1 AND status='retry_wait'", [scope.campaignId]);
      const claim = await jobs.claim("drive");
      if (!claim) { if (!["queued", "running"].includes((await scans.get(scope, scanId)).status)) return claimed; continue; }
      if (claimed.at(-1) !== claim.source.turnNumber) claimed.push(claim.source.turnNumber);
      const result = outcome(claim.source.turnNumber);
      if (result === "ok") { await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim); } else await jobs.fail(claim, result);
    }
    throw new Error("The scan did not stop.");
  }
  const fence = async (scope: { ownerUserId: string; campaignId: string }, idempotencyKey: string) => {
    const cast = await createPostgresCampaignCastRepository(pool).current(scope);
    return { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey };
  };
  for (const providerType of ["openai", "openai_compatible", "openrouter"] as const) {
    it.each(["explicit", "inherited"] as const)("persists a verified " + providerType + " scan with the %s tracking profile", async selection => {
      const f = await fixture(300000, 1);
      const model = providerType === "openrouter" ? "fixture/scan-model" : "scan-model", credentialSecret = "synthetic-scan-adapter";
      const transport = installIntegrationProviderTransport();
      const calls: { path: string; body: string }[] = [];
      const version = selection === "explicit" ? 2 : 1;
      const quote = version === 2 ? "Mara is missing." : "Mara has blue eyes.";
      const observation = version === 2 ? { field: "state.status", value: "missing" } : { field: "appearance.description", value: "blue eyes" };
      if (version === 2) await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], quote]);
      const schema = providerType === "openai" ? openAiOutputSchemaVersions("cast_discovery")[version - 1]!
        : getProviderOutputSchemaV2("cast_discovery", "cast-discovery-v" + version);
      const server = createServer(async (request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.url === "/v1/models") {
          response.end(JSON.stringify({ data: [{ id: model, context_length: 32768, supported_parameters: ["response_format", "structured_outputs"] }] }));
          return;
        }
        let body = "";
        for await (const chunk of request) body += chunk;
        calls.push({ body, path: request.url! });
        const cite = { paragraphId: "p1", quote };
        const content = JSON.stringify({ version, characters: [{ localKey: "Mara", name: "Mara", aliases: [], existingCharacterId: null,
          identityEvidence: [cite], observations: [{ ...cite, ...observation, mode: "fact", speakerCharacterId: null }] }] });
        response.end(JSON.stringify(providerType === "openai"
          ? { id: randomUUID(), model, status: "completed", output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: content }] }] }
          : { id: randomUUID(), model, provider: "fixture", choices: [{ message: { content }, finish_reason: "stop" }] }));
      });
      await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
      try {
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Scan fixture did not bind.");
        const baseUrl = "http://127.0.0.1:" + address.port + "/v1";
        const modern = providerType === "openai_compatible" && selection === "explicit";
        const configuration = { textResponseFormatPolicy: "required" as const, ...(modern ? { chatCompletions: { preset: "modern" as const } } : {}) };
        const profile = await createProvider(pool, {
          name: "Scan " + randomUUID(), providerType, providerRole: "text", baseUrl,
          defaultModel: model, contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0,
          enabled: true, apiKey: "synthetic-scan-key", configuration
        }, credentialSecret);
        scanProfileIds.push(profile.id);
        await pool.query("UPDATE campaigns SET text_provider_profile_id=$2, character_tracking_provider_profile_id=$3 WHERE id=$1",
          [f.scope.campaignId, selection === "inherited" ? profile.id : null, selection === "explicit" ? profile.id : null]);
        const flags = { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true, nativeTextExecutionPlanAdmission: true };
        const options = { ...flags, credentialSecret, transport, clock: () => Date.parse("2026-09-20T00:00:00.000Z"),
          schemaVerifications: [{ version: 2 as const, providerType, endpointIdentity: providerEndpointIdentity(baseUrl), model,
            routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v2" as const, operation: "cast_discovery" as const,
            schemaHash: schema.schemaHash, streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2026-10-01T00:00:00.000Z",
            providerRoutingSlugs: providerType === "openrouter" ? ["fixture"] : [], nativeOpenTrackerObjects: false, visibleAnswer: true as const, castEvidence: true as const }] };
        const api = createApiCastBackfillApplication(pool, flags, createApiProviderApplicationComposition(pool, options).generation);
        const worker = createWorkerCampaignCastApplication(pool, flags, createWorkerProviderApplicationComposition(pool, options).generation.preparedTextExecutor);
        const preview = await api.preview(f.scope, f.request);
        expect(preview).toMatchObject({ providerProfileId: profile.id, selection: { kind: "model", modelId: model } });
        expect(calls).toHaveLength(0);
        // Start must recheck the saved profile after Preview.
        await pool.query(`UPDATE provider_profiles SET configuration=configuration||'{"streaming":true}'::jsonb WHERE id=$1`, [profile.id]);
        await expect(api.start(f.scope, f.request)).rejects.toMatchObject({ code: "cast_discovery_unavailable",
          problem: providerType === "openrouter" ? "manual_check_required" : "invalid_answer" });
        expect((await pool.query("SELECT 1 FROM campaign_cast_scans WHERE campaign_id=$1", [f.scope.campaignId])).rowCount).toBe(0);
        // A model nobody checked with these settings is asked to copy a made-up text. The story is not sent.
        expect(calls.length > 0).toBe(providerType !== "openrouter");
        expect(calls.every(call => call.body.includes("Synthetic narration in paragraph p1") && !call.body.includes(quote))).toBe(true);
        calls.length = 0;
        await pool.query("UPDATE provider_profiles SET configuration=configuration-'streaming' WHERE id=$1", [profile.id]);
        const scan = await api.start(f.scope, f.request);
        await worker.runNext("scan-provider");
        // The next scheduler pass credits the published turn to its parent scan.
        await worker.runNext("scan-provider");
        expect(await api.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 1, failedTurns: 0 });
        const attempt = (await pool.query(`SELECT a.request_body, a.outcome, j.status, j.diagnostic_code
          FROM campaign_cast_discovery_jobs j LEFT JOIN prepared_text_physical_attempts a
          ON a.logical_kind='cast_discovery' AND a.logical_reservation->>'jobId'=j.id::text
          WHERE j.scan_id=$1 AND j.owner_user_id=$2`, [scan.id, ownerUserId])).rows;
        expect(attempt).toMatchObject([{ status: "complete", request_body: calls[0]?.body }]);
        expect(calls).toHaveLength(1);
        expect(calls[0]!.path).toBe(providerType === "openai" ? "/v1/responses" : "/v1/chat/completions");
        expect(calls[0]!.body).toContain(schema.name);
        if (providerType === "openai_compatible") {
          const wire = JSON.parse(calls[0]!.body);
          expect(wire.messages[0].role).toBe(modern ? "developer" : "system");
          expect(wire[modern ? "max_completion_tokens" : "max_tokens"]).toBe(2048);
          expect(wire).not.toHaveProperty(modern ? "max_tokens" : "max_completion_tokens");
          expect("temperature" in wire).toBe(!modern);
        }
        const repository = createPostgresCampaignCastRepository(pool);
        const person = (await repository.current(f.scope)).characters.find(character => character.name === "Mara")!;
        expect(person.profile).toMatchObject({ [observation.field]: observation.value });
        expect((await repository.detail(f.scope, person.id)).observations).toMatchObject([{
          ...observation,
          evidence: { kind: "turn", turnId: f.turnIds[0], turnNumber: 1, paragraphId: "p1", quote }
        }]);
        expect((await pool.query("SELECT narration FROM turns WHERE id=$1", [f.turnIds[0]])).rows[0].narration).toBe(quote);
        expect(preview).toHaveProperty("factPolicy", version === 2 ? "sentence_v2" : "strict");
      } finally {
        await transport.close();
        await new Promise<void>(done => server.close(() => done()));
      }
    });
  }

  it("continues past a failed turn, ends failed, and finishes when the failed turns are retried together", async () => {
    const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    let down = true;
    expect(await drive(f.scope, scan.id, turn => turn === 2 && down ? "provider_failed" : "ok")).toEqual([1, 2, 3, 4, 5, 6, 2]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", completeTurns: 5, failedTurns: 1, firstFailedTurn: 2,
      failedTurnList: [{ turnNumber: 2, diagnosticCode: "provider_failed" }] });
    down = false;
    const request = await fence(f.scope, "retry-all");
    expect(await scans.retryFailed(f.scope, scan.id, request)).toMatchObject({ status: "queued", failedTurns: 0, failedTurnList: [] });
    const generation = async () => (await pool.query("SELECT retry_generation FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND turn_number=2", [f.scope.campaignId])).rows[0].retry_generation;
    // The scan itself sent the turn once more before it gave up.
    expect(await generation()).toBe(2);
    // The same key grants nothing more.
    await scans.retryFailed(f.scope, scan.id, request);
    expect(await generation()).toBe(2);
    expect(await drive(f.scope, scan.id)).toEqual([2]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 6, failedTurns: 0 });
  });
  it("retries the failed turns that can be sent and leaves one that is too large for a scan", async () => {
    const f = await fixture(30000, 5), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    // Turn 4 stands for a turn the scan could never send: it has no job.
    await pool.query("UPDATE campaign_cast_scan_sources SET status='failed',diagnostic_code='source_requires_manual_scan' WHERE scan_id=$1 AND turn_number=4", [scan.id]);
    await drive(f.scope, scan.id, turn => turn === 2 || turn === 3 ? "provider_timeout" : "ok");
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", completeTurns: 2, failedTurns: 3 });
    expect(await scans.retryFailed(f.scope, scan.id, await fence(f.scope, "two-of-three"))).toMatchObject({ status: "queued", failedTurns: 1,
      failedTurnList: [{ turnNumber: 4, diagnosticCode: "source_requires_manual_scan" }] });
    expect(await drive(f.scope, scan.id)).toEqual([2, 3]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", completeTurns: 4, failedTurns: 1 });
    // Nothing left to send: the scan stays failed and nothing is queued.
    expect(await scans.retryFailed(f.scope, scan.id, await fence(f.scope, "nothing-left"))).toMatchObject({ status: "failed", failedTurns: 1 });
  });
  it("keeps a paused scan paused when its failed turns are retried, and refuses a cancelled scan", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await drive(f.scope, scan.id, turn => turn === 1 ? "provider_failed" : "ok");
    await scans.control(f.scope, scan.id, "pause");
    expect(await scans.retryFailed(f.scope, scan.id, await fence(f.scope, "while-paused"))).toMatchObject({ status: "paused", pauseReason: "user", failedTurns: 0 });
    await scans.control(f.scope, scan.id, "cancel");
    await expect(scans.retryFailed(f.scope, scan.id, await fence(f.scope, "after-cancel"))).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(createCastBackfillRepository(pool, () => false).retryFailed(f.scope, scan.id, await fence(f.scope, "gate-off"))).rejects.toMatchObject({ code: "cast_discovery_disabled" });
  });
  it("reports the job's actual recovery owner even when a scan overlaps its turn", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const claim = (await jobs.claim("recovery-owner"))!;
    await jobs.fail(claim, "provider_timeout");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [claim.id]);
    await jobs.fail((await jobs.claim("recovery-owner"))!, "provider_timeout");
    const scan = await scans.start(f.scope, f.request, f.execution);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, discoveryEnabled: true, backfillEnabled: false });
    expect((await repo.workspaceRead!(f.scope)).status.recovery).toMatchObject({ kind: "forward", jobId: claim.id, scanId: null });
    await pool.query("UPDATE campaign_cast_discovery_jobs SET scan_id=$2 WHERE id=$1", [claim.id, scan.id]);
    expect((await repo.workspaceRead!(f.scope)).status.recovery).toMatchObject({ kind: "scan", jobId: claim.id, scanId: scan.id });
    const cast = await repo.current(f.scope);
    await expect(jobs.retryFailed(f.scope, claim.id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "bypass" })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await pool.query("UPDATE campaign_cast_scans SET status='cancelled' WHERE id=$1", [scan.id]);
    expect((await repo.workspaceRead!(f.scope)).status.recovery).toMatchObject({ kind: "scan", scanStatus: "cancelled" });
  });
  it("queues a turn that failed before the scan once more, and moves on when the scan's own attempt fails", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',attempt=2,diagnostic_code='provider_failed',dismissed_at=clock_timestamp() WHERE campaign_id=$1", [f.scope.campaignId]);
    const scan = await scans.start(f.scope, f.request, f.execution);
    const job = async () => (await pool.query("SELECT status,attempt,retry_generation,diagnostic_code,dismissed_at,scan_id FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows;
    await scans.scheduleNext();
    expect(await job()).toEqual([{ status: "queued", attempt: 0, retry_generation: 1, diagnostic_code: null, dismissed_at: null, scan_id: scan.id }]);
    await jobs.fail((await jobs.claim("stale-retry"))!, "provider_timeout");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1", [f.scope.campaignId]);
    await jobs.fail((await jobs.claim("stale-retry"))!, "provider_timeout");
    await scans.scheduleNext();
    // The failed turn is listed with its reason, and the next turn is queued.
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", firstFailedTurn: 1, failedTurnList: [{ turnNumber: 1, diagnosticCode: "provider_timeout" }] });
    expect(await job()).toMatchObject([{ status: "failed", retry_generation: 1 }, { status: "queued", scan_id: scan.id }]);
  });
  it.each(["failed", "paused"] as const)("reconciles a %s scan when a separately retried forward job completes", async status => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const jobId = await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, admissionUnavailable: true, enabled: true }));
    if (!jobId) throw new Error("Expected a forward discovery job.");
    const scan = await scans.start(f.scope, f.request, f.execution);
    // A scan that an earlier build stopped at its first failed turn: the turn is marked failed and later turns are still pending.
    await pool.query("UPDATE campaign_cast_scan_sources SET status='failed' WHERE scan_id=$1 AND turn_number=1", [scan.id]);
    await pool.query("UPDATE campaign_cast_scans SET status='failed' WHERE id=$1", [scan.id]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", firstFailedTurn: 1 });
    if (status === "paused") await scans.control(f.scope, scan.id, "pause");
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    await jobs.retryFailed(f.scope, jobId, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary,
      idempotencyKey: "retry-from-tracking" }, f.execution);
    const claim = (await jobs.claim("forward-recovery"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    expect(await jobs.publish(claim)).toBe("complete");
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: status === "paused" ? "paused" : "queued",
      completeTurns: 1, failedTurns: 0, firstFailedTurn: null });
    if (status === "paused") await scans.control(f.scope, scan.id, "resume");
    await scans.scheduleNext();
    expect((await jobs.claim("next-scan-turn"))?.source.turnNumber).toBe(2);
  });
  describe("an Off campaign produces no new discovery work", () => {
    const off = (campaignId: string) => pool.query("UPDATE campaigns SET character_tracking='off' WHERE id=$1", [campaignId]);
    it("refuses to start a scan when the switch lands after the unlocked check", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      await off(f.scope.campaignId);
      await expect(scans.start(f.scope, f.request, f.execution)).rejects.toMatchObject({ code: "campaign_tracking_off" });
      expect((await pool.query("SELECT id FROM campaign_cast_scans WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([]);
    });
    it("refuses to resume a paused scan", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await scans.control(f.scope, scan.id, "pause");
      await off(f.scope.campaignId);
      await expect(scans.control(f.scope, scan.id, "resume")).rejects.toMatchObject({ code: "campaign_tracking_off" });
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused" });
      await expect(scans.control(f.scope, scan.id, "cancel")).resolves.toMatchObject({ status: "cancelled" });
    });
    it("refuses a scan retry", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await scans.scheduleNext();
      await jobs.fail((await jobs.claim("off-retry"))!, "provider_timeout");
      await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1", [f.scope.campaignId]);
      await jobs.fail((await jobs.claim("off-retry"))!, "provider_timeout");
      await scans.scheduleNext();
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", firstFailedTurn: 1 });
      await off(f.scope.campaignId);
      const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
      await expect(scans.retry(f.scope, scan.id, { turnNumber: 1, expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "off-retry" }))
        .rejects.toMatchObject({ code: "campaign_tracking_off" });
      expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND turn_number=1", [f.scope.campaignId])).rows).toEqual([{ status: "failed" }]);
    });
    it("pauses a running scan instead of enqueuing after the switch, while already-queued work may finish", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await scans.scheduleNext();
      await off(f.scope.campaignId);
      const queued = (await jobs.claim("queued-before-off"))!;
      expect(queued.source.turnNumber).toBe(1);
      await jobs.checkpoint(queued, { version: 1, characters: [] });
      expect(await jobs.publish(queued)).toBe("complete");
      expect(await scans.scheduleNext()).toBe(true);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused", completeTurns: 1 });
      expect((await pool.query("SELECT turn_number FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([{ turn_number: 1 }]);
      expect(await jobs.claim("after-off")).toBeNull();
      await pool.query("UPDATE campaigns SET character_tracking='track' WHERE id=$1", [f.scope.campaignId]);
      await scans.control(f.scope, scan.id, "resume");
      await scans.scheduleNext();
      expect((await jobs.claim("after-track"))?.source.turnNumber).toBe(2);
    });
    it("refuses a per-turn discovery retry", async () => {
      const f = await fixture(), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      const jobId = await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client,
        { scope: f.scope, turnId: f.turnIds[0]!, admissionUnavailable: true, enabled: true }));
      await off(f.scope.campaignId);
      const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
      const request = { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "off-forward-retry" };
      await expect(jobs.retryFailed(f.scope, jobId!, request, f.execution)).rejects.toMatchObject({ code: "campaign_tracking_off" });
      const application = createApiCampaignCastApplication(pool, { castEditingEnabled: true, castDiscoveryEnabled: true });
      await expect(application.retryDiscovery(f.scope, jobId!, request)).rejects.toMatchObject({ code: "campaign_tracking_off" });
      expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [jobId])).rows).toEqual([{ status: "failed" }]);
    });
  });
  it("adopts a new scan policy without resetting an exhausted job's explicit retry budget", async () => {
    const f = await fixture(), modern = await fixture(120000);
    const scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const old = await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    const first = (await jobs.claim("old-scan"))!;
    await jobs.fail(first, "provider_timeout");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [first.id]);
    await jobs.fail((await jobs.claim("old-scan"))!, "provider_timeout");
    await scans.control(f.scope, old.id, "cancel");
    const fresh = await scans.start(f.scope, { ...f.request, idempotencyKey: "fresh-policy" }, modern.execution);
    await scans.scheduleNext();
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [first.id]);
    expect(await jobs.claim("budget-still-exhausted")).toBeNull();
    await scans.scheduleNext();
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    const request = { turnNumber: 1, expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "explicit-retry" };
    await scans.retry(f.scope, fresh.id, request);
    await scans.retry(f.scope, fresh.id, request);
    const recovered = (await jobs.claim("new-policy"))!;
    expect(recovered).toMatchObject({ id: first.id, retryGeneration: 1, attempt: 1, chunkOrdinal: 0, execution: modern.execution });
    const lease = (await pool.query("SELECT extract(epoch FROM (lease_expires_at-clock_timestamp())) AS remaining FROM campaign_cast_discovery_jobs WHERE id=$1", [first.id])).rows[0];
    expect(Number(lease.remaining)).toBeGreaterThan(170);
    expect(Number(lease.remaining)).toBeLessThanOrEqual(180);
  });
  it("retains a paid checkpoint and its frozen plan when a new scan adopts cancelled work", async () => {
    const f = await fixture(), modern = await fixture(120000);
    const scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const old = await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    const first = (await jobs.claim("checkpoint-old-plan"))!;
    await jobs.checkpoint(first, { version: 1, characters: [] });
    await scans.control(f.scope, old.id, "cancel");
    await scans.start(f.scope, { ...f.request, idempotencyKey: "fresh-checkpoint" }, modern.execution);
    await scans.scheduleNext();
    const recovered = (await jobs.claim("publish-paid-checkpoint"))!;
    expect(recovered).toMatchObject({ id: first.id, attempt: 1, execution: f.execution, output: { version: 1, characters: [] } });
    expect(await jobs.publish(recovered)).toBe("complete");
  });
  it.each([false, true])("preserves later facts and manual overrides during older scans with honest contiguous coverage (manual=%s)", async manual => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await pool.query("UPDATE turns SET narration=CASE WHEN turn_number=3 THEN 'Mara is known as Watcher. Mara stands at the tower.' ELSE 'Mara is known as Watcher. Mara stands at the harbor.' END WHERE campaign_id=$1", [f.scope.campaignId]);
    const acceptedBefore = (await pool.query("SELECT id,narration,accepted_at FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows;
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[2]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const proposal = (location: string, characterId: string | null) => ({ version: 1 as const, characters: [{ localKey: "mara", name: "Mara", aliases: ["Watcher"], existingCharacterId: characterId,
      identityEvidence: [{ paragraphId: "p1", quote: `Mara is known as Watcher. Mara stands at the ${location}.` }], observations: [{ field: "state.location" as const,
        value: location, mode: "fact" as const, speakerCharacterId: null, paragraphId: "p1", quote: `Mara stands at the ${location}.` }] }] });
    const forward = (await jobs.claim("newer-fact"))!;
    await jobs.checkpoint(forward, proposal("tower", null));
    expect(await jobs.publish(forward)).toBe("complete");
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const current = await editor.current(f.scope), mara = current.characters.find(character => character.name === "Mara")!;
    expect(mara.profile["state.location"]).toBe("tower");
    if (manual) await editor.edit(f.scope, mara.id, { expectedCastRevision: current.revision, expectedCharacterRevision: mara.revision,
      expectedBoundary: current.boundary, idempotencyKey: "manual-location", setOverrides: { "state.location": "garden" } });
    const scan = await scans.start(f.scope, { ...f.request, fromTurn: 2 }, f.execution);
    await scans.scheduleNext();
    const historical = (await jobs.claim("older-fact"))!;
    expect(historical.source.turnNumber).toBe(2);
    await jobs.checkpoint(historical, proposal("harbor", mara.id));
    expect(await jobs.publish(historical)).toBe("complete");
    await scans.scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 2 });
    expect(await editor.discoveryStatus(f.scope)).toMatchObject({ coverageStartTurn: 2, trackedThroughTurn: 3 });
    const detail = await editor.detail(f.scope, mara.id);
    expect(detail.character.profile["state.location"]).toBe(manual ? "garden" : "tower");
    expect(detail.observations.map(observation => observation.value).sort()).toEqual(["harbor", "tower"]);
    expect((await pool.query("SELECT id,narration,accepted_at FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows).toEqual(acceptedBefore);
    expect((await pool.query("SELECT count(*)::int n FROM generation_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
  });
  it("previews selected work without enrolling cast, enqueueing jobs or returning execution credentials", async () => {
    const f = await fixture();
    const result = await createCastBackfillRepository(pool).preview(f.scope, f.request, f.execution);
    expect(result).toEqual({ fromTurn: 1, throughTurn: 3, boundary: f.request.expectedBoundary, turnCount: 3,
      estimatedChunkRequests: 3, completedChunkReceipts: 0, completedTurns: 0, manualScanTurns: [],
      providerProfileId: f.execution.providerProfileId, selection: { kind: "model", modelId: "scan-fixture" }, requestTimeoutMs: f.execution.plan.requestTimeoutMs });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_state WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
  });
  it("reuses completed matching source receipts and does not reuse changed narration", async () => {
    const f = await fixture();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("scan-preview"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    expect(await jobs.publish(claim)).toBe("complete");
    const repo = createCastBackfillRepository(pool);
    expect(await repo.preview(f.scope, f.request, f.execution)).toMatchObject({ completedTurns: 1, completedChunkReceipts: 1, estimatedChunkRequests: 2 });
    await pool.query("UPDATE turns SET narration='Mara waits.' WHERE id=$1", [f.turnIds[0]]);
    expect(await repo.preview(f.scope, f.request, f.execution)).toMatchObject({ completedTurns: 0, completedChunkReceipts: 0, estimatedChunkRequests: 3 });
  });
  it("counts a turn whose job was divided by its stored parts", async () => {
    const f = await fixture();
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara waits by the old bridge and watches the water. ".repeat(24)]);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), repo = createCastBackfillRepository(pool);
    await jobs.fail((await jobs.claim("divide"))!, "output_limit");
    expect(await repo.preview(f.scope, f.request, f.execution)).toMatchObject({ completedTurns: 0, estimatedChunkRequests: 4 });
    for (const expected of ["next_chunk", "complete"]) {
      const claim = (await jobs.claim("part"))!;
      await jobs.checkpoint(claim, { version: 1, characters: [] });
      expect(await jobs.publish(claim)).toBe(expected);
    }
    expect(await repo.preview(f.scope, f.request, f.execution)).toMatchObject({ completedTurns: 1, completedChunkReceipts: 2, estimatedChunkRequests: 2 });
  });
  it("rejects foreign ownership, stale boundaries and absent accepted history", async () => {
    const f = await fixture(), repo = createCastBackfillRepository(pool);
    await expect(repo.preview({ ...f.scope, ownerUserId: randomUUID() }, f.request, f.execution)).rejects.toMatchObject({ code: "cast_not_found" });
    await expect(repo.preview(f.scope, { ...f.request, expectedBoundary: { turnNumber: 4, timelineRevision: 0 } }, f.execution)).rejects.toThrow("cast_stale_boundary");
    await pool.query("DELETE FROM turns WHERE id=$1", [f.turnIds[1]]);
    await expect(repo.preview(f.scope, f.request, f.execution)).rejects.toThrow("cast_history_gap");
  });
  it("deducts a durable checkpoint without counting it as published evidence", async () => {
    const f = await fixture();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("checkpoint-preview"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    expect(await createCastBackfillRepository(pool).preview(f.scope, f.request, f.execution))
      .toMatchObject({ completedTurns: 0, completedChunkReceipts: 0, estimatedChunkRequests: 2 });
  });
  it("persists a frozen Start and returns it after repository restart without duplicate work", async () => {
    const f = await fixture(), repo = createCastBackfillRepository(pool, () => true);
    const first = await repo.start(f.scope, f.request, f.execution);
    expect(first).toMatchObject({ fromTurn: 1, throughTurn: 3, completeTurns: 0, failedTurns: 0, pendingReviewCount: 0, status: "queued" });
    const changedExecution = { ...f.execution, providerProfileId: randomUUID() };
    expect(await createCastBackfillRepository(pool, () => true).start(f.scope, f.request, changedExecution)).toEqual(first);
    const stored = (await pool.query("SELECT execution_snapshot FROM campaign_cast_scans WHERE id=$1", [first.id])).rows[0];
    expect(stored.execution_snapshot).toEqual(f.execution);
    const items = (await pool.query("SELECT source FROM campaign_cast_scan_sources WHERE scan_id=$1 ORDER BY turn_number", [first.id])).rows;
    expect(items).toHaveLength(3);
    expect(items[0].source).toMatchObject({ turnId: f.turnIds[0], narrationRevision: 0, scope: f.scope });
    await pool.query("UPDATE turns SET narration='Changed after Start.' WHERE id=$1", [f.turnIds[0]]);
    expect((await pool.query("SELECT source FROM campaign_cast_scan_sources WHERE scan_id=$1 AND turn_number=1", [first.id])).rows[0].source).toEqual(items[0].source);
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_scans WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(1);
  });
  it("serializes concurrent Starts and rejects changed payloads under the same key", async () => {
    const f = await fixture(), repo = createCastBackfillRepository(pool, () => true);
    const attempts = await Promise.allSettled([repo.start(f.scope, f.request, f.execution),
      repo.start(f.scope, { ...f.request, idempotencyKey: "different" }, f.execution)]);
    expect(attempts.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(result => result.status === "rejected")).toHaveLength(1);
    const winner = attempts[0]!.status === "fulfilled" ? f.request : { ...f.request, idempotencyKey: "different" };
    await expect(repo.start(f.scope, { ...winner, fromTurn: 2 }, f.execution)).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
  });
  it("rejects disabled, foreign and stale Starts without persisting scans", async () => {
    const f = await fixture();
    await expect(createCastBackfillRepository(pool).start(f.scope, f.request, f.execution)).rejects.toMatchObject({ code: "cast_discovery_disabled" });
    const repo = createCastBackfillRepository(pool, () => true);
    await expect(repo.start({ ...f.scope, ownerUserId: randomUUID() }, f.request, f.execution)).rejects.toMatchObject({ code: "cast_not_found" });
    await expect(repo.start(f.scope, { ...f.request, expectedBoundary: { turnNumber: 3, timelineRevision: 1 } }, f.execution)).rejects.toThrow("cast_stale_boundary");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_scans WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
  });
  it("retains partial completion through pause, resume and cancellation, including when disabled", async () => {
    const f = await fixture();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("scan-existing"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    await jobs.publish(claim);
    const repo = createCastBackfillRepository(pool, () => true), started = await repo.start(f.scope, f.request, f.execution);
    expect(started.completeTurns).toBe(1);
    expect(await repo.control(f.scope, started.id, "pause")).toMatchObject({ status: "paused", completeTurns: 1 });
    expect(await repo.control(f.scope, started.id, "resume")).toMatchObject({ status: "queued", completeTurns: 1 });
    const disabled = createCastBackfillRepository(pool);
    await expect(disabled.control(f.scope, started.id, "resume")).rejects.toMatchObject({ code: "cast_discovery_disabled" });
    expect(await disabled.control(f.scope, started.id, "cancel")).toMatchObject({ status: "cancelled", completeTurns: 1 });
    expect(await disabled.get(f.scope, started.id)).toMatchObject({ status: "cancelled", completeTurns: 1 });
    await expect(repo.control(f.scope, started.id, "resume")).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(repo.get({ ...f.scope, ownerUserId: randomUUID() }, started.id)).rejects.toMatchObject({ code: "cast_not_found" });
    expect((await repo.start(f.scope, { ...f.request, idempotencyKey: "new-after-cancel" }, f.execution)).id).not.toBe(started.id);
  });
  it("reports unresolved identity decisions separately when reusing a completed turn", async () => {
    const f = await fixture();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("scan-decisions"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    await jobs.publish(claim);
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,0,'ambiguous',$4,'{}','ambiguous_identity')`, [f.scope.ownerUserId, f.scope.campaignId, claim.id, JSON.stringify(claim.source)]);
    const repo = createCastBackfillRepository(pool, () => true);
    const scan = await repo.start(f.scope, { ...f.request, throughTurn: 1 }, f.execution);
    expect(scan).toMatchObject({ status: "complete", completeTurns: 1, failedTurns: 0, pendingReviewCount: 1 });
    await pool.query("UPDATE campaign_cast_discovery_candidates SET status='resolved' WHERE job_id=$1", [claim.id]);
    expect(await repo.get(f.scope, scan.id)).toMatchObject({ pendingReviewCount: 0 });
  });
  it("counts only the scan's items that the review list shows", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claims: NonNullable<Awaited<ReturnType<typeof jobs.claim>>>[] = [];
    for (const turnId of f.turnIds.slice(0, 2)) {
      await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId, execution: f.execution, enabled: true }));
      const claim = (await jobs.claim("scan-review"))!;
      await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim); claims.push(claim);
    }
    const fence = async () => { const cast = await editor.current(f.scope); return { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID() }; };
    const create = async (name: string) => (await editor.create(f.scope, { ...await fence(), name, aliases: [], profile: {} })).character;
    const ignored = await create("Hob"), removed = await create("Corin"), mara = await create("Mara");
    const add = async (claim: typeof claims[number], name: string, existingCharacterId: string | null = null, details: string[] = []) => {
      const id = randomUUID(), cite = { paragraphId: "p1", quote: "Mara has blue eyes." }, cast = await editor.current(f.scope);
      const proposal = { localKey: id, name, aliases: [], existingCharacterId, identityEvidence: [cite],
        observations: details.map(value => ({ ...cite, field: "appearance.description", value, mode: "fact", speakerCharacterId: null })) };
      const receipt = details.length ? { result: { character: mara, revision: cast.revision, boundary: cast.boundary, candidateId: id, observationIds: [],
        pendingObservations: details.map((_, index) => ({ index, reason: "claim_not_fact" })) } } : null;
      await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
        VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review',$8)`, [id, ownerUserId, f.scope.campaignId, claim.id, id, JSON.stringify(claim.source), JSON.stringify(proposal), receipt && JSON.stringify(receipt)]);
      return id;
    };
    const dismissed = await add(claims[0]!, "Elena");
    await add(claims[0]!, "Hob", ignored.id); await add(claims[0]!, "Corin", removed.id); await add(claims[0]!, "the manager");
    const scan = await scans.start(f.scope, { ...f.request, throughTurn: 1 }, f.execution);
    expect(scan.pendingReviewCount).toBe(4);
    await editor.reviewDecision(f.scope, dismissed, { ...await fence(), action: "dismiss_identity", expectedReviewRevision: 0, sourceHash: claims[0]!.source.sourceHash });
    await editor.edit(f.scope, ignored.id, { ...await fence(), expectedCharacterRevision: ignored.revision, ignored: true });
    await editor.changeRemoval!(f.scope, removed.id, "remove", { ...await fence(), expectedCharacterRevision: removed.revision });
    await pool.query("UPDATE campaigns SET non_character_rules=$2 WHERE id=$1", [f.scope.campaignId, JSON.stringify(["manager"])]);
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toEqual([]);
    expect((await scans.get(f.scope, scan.id)).pendingReviewCount).toBe(0);
    // A row counts once however many details it has; another turn's item is not the scan's.
    const shown = [await add(claims[0]!, "Vane"), await add(claims[0]!, "Mara", mara.id, ["blue eyes", "red hair"])];
    const elsewhere = await add(claims[1]!, "Aldous");
    const listed = (await editor.candidates(f.scope, { view: "review" })).candidates.map(item => item.id);
    expect(listed).toEqual([...shown, elsewhere].sort());
    expect((await scans.get(f.scope, scan.id)).pendingReviewCount).toBe(listed.filter(id => id !== elsewhere).length);
  });
  it("reads no cast for a scan without pending candidates", async () => {
    const f = await fixture(), scan = await createCastBackfillRepository(pool, () => true).start(f.scope, f.request, f.execution);
    const client = await pool.connect(), statements: string[] = [];
    try {
      const counted = { connect: async () => ({ query: async (...args: any[]) => { statements.push(String(args[0])); return (client.query as any)(...args); }, release() {} }) } as unknown as DatabasePool;
      expect((await createCastBackfillRepository(counted, () => true).get(f.scope, scan.id)).pendingReviewCount).toBe(0);
      expect(statements.filter(text => !/^(?:BEGIN|COMMIT)/u.test(text))).toHaveLength(1);
    } finally { client.release(); }
  });
  it("reports why a scan is paused, what it has spent and which turns failed", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    const scan = await scans.start(f.scope, f.request, f.execution);
    expect(scan).toMatchObject({ follow: true, pauseReason: null, resumeAt: null, requestBudget: null, requestsUsed: 0, tokensUsed: null, reportedCost: null,
      waitingNewTurns: 0, failedTurnList: [] });
    expect((await scans.control(f.scope, scan.id, "pause")).pauseReason).toBe("user");
    expect((await scans.control(f.scope, scan.id, "resume")).pauseReason).toBeNull();
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("scan-usage"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: claim.id, chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, leaseToken: claim.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }, request: { body: "{}", payloadHash: "a".repeat(64) } };
    // A reserved request that was never sent is not counted.
    const first = (await accounting.reserve(input))!;
    expect((await scans.get(f.scope, scan.id)).requestsUsed).toBe(0);
    await accounting.markDispatched(reservation, first.id, input.request.payloadHash);
    expect(await accounting.complete(reservation, first.id, { outcome: "succeeded", providerResponseId: "usage", returnedModel: "fixture", returnedProviderRoute: null, emittedOutput: true,
      usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 }, reportedCost: { currency: "USD", amount: "0.0125" } })).toMatchObject({ status: "completed" });
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ requestsUsed: 1, tokensUsed: 120, reportedCost: 0.0125 });
    // Failed turns are listed lowest first with what went wrong, at most fifty of them.
    await pool.query("UPDATE campaign_cast_scan_sources SET status='failed',diagnostic_code=CASE turn_number WHEN 3 THEN 'provider_failed' ELSE 'invalid_output' END WHERE scan_id=$1 AND turn_number IN (2,3)", [scan.id]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ failedTurns: 2, firstFailedTurn: 2,
      failedTurnList: [{ turnNumber: 2, diagnosticCode: "invalid_output" }, { turnNumber: 3, diagnosticCode: "provider_failed" }] });
    // A campaign switched to Off pauses the scan and says why.
    await pool.query("UPDATE campaign_cast_scan_sources SET status='pending',diagnostic_code=NULL WHERE scan_id=$1", [scan.id]);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='cancelled',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE campaign_id=$1", [f.scope.campaignId]);
    await pool.query("UPDATE campaigns SET character_tracking='off' WHERE id=$1", [f.scope.campaignId]);
    await scans.scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused", pauseReason: "tracking_off" });
    expect((await scans.control(f.scope, scan.id, "cancel"))).toMatchObject({ status: "cancelled", pauseReason: null });
  });
  it("lists no more than fifty failed turns", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await pool.query("UPDATE campaign_cast_scans SET through_turn=60 WHERE id=$1", [scan.id]);
    await pool.query(`INSERT INTO campaign_cast_scan_sources(scan_id,campaign_id,owner_user_id,turn_number,source,status,diagnostic_code)
      SELECT scan_id,campaign_id,owner_user_id,n,source,'failed','provider_failed' FROM campaign_cast_scan_sources, generate_series(4,60) n WHERE scan_id=$1 AND turn_number=1`, [scan.id]);
    const progress = await scans.get(f.scope, scan.id);
    expect(progress.failedTurns).toBe(57); expect(progress.failedTurnList).toHaveLength(50);
    expect(progress.failedTurnList![0]).toEqual({ turnNumber: 4, diagnosticCode: "provider_failed" });
  });
  it("schedules frozen sources in order and resumes from durable discovery receipts", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    for (let n = 1; n <= 3; n++) {
      expect(await scans.scheduleNext()).toBe(true);
      const claim = (await jobs.claim("history-scan"))!;
      expect(claim.source.turnNumber).toBe(n);
      expect(claim.execution).toEqual(f.execution);
      await jobs.checkpoint(claim, { version: 1, characters: [] });
      expect(await jobs.publish(claim)).toBe("complete");
    }
    await createCastBackfillRepository(pool, () => true).scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 3 });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(3);
  });
  it("does not schedule paused scans, and scans a turn again when its narration changed without notice", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await scans.control(f.scope, scan.id, "pause");
    expect(await scans.scheduleNext()).toBe(false);
    await scans.control(f.scope, scan.id, "resume");
    await pool.query("UPDATE turns SET narration='Replaced narration.' WHERE id=$1", [f.turnIds[0]]);
    // The first tick sees the changed turn and re-plans; nothing is sent for the old narration.
    await scans.scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "queued", completeTurns: 0, throughTurn: 3 });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
    await scans.scheduleNext();
    const claim = (await createCastDiscoveryJobRepository(pool, () => true, () => true).claim("changed-narration"))!;
    expect(claim.source.paragraphs.map(paragraph => paragraph.text).join("")).toBe("Replaced narration.");
  });
  it("allows forward work while a scan that does not follow is paused, skips paused scan jobs and fences cancelled publication", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, { ...f.request, follow: false }, f.execution);
    await scans.scheduleNext();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[2]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    await scans.control(f.scope, scan.id, "pause");
    const forward = (await jobs.claim("forward-priority"))!;
    expect(forward.source.turnNumber).toBe(3);
    await jobs.checkpoint(forward, { version: 1, characters: [] });
    await jobs.publish(forward);
    expect(await jobs.claim("paused-scan")).toBeNull();
    await scans.control(f.scope, scan.id, "resume");
    const historical = (await jobs.claim("resumed-scan"))!;
    expect(historical.source.turnNumber).toBe(1);
    await jobs.checkpoint(historical, { version: 1, characters: [] });
    await scans.control(f.scope, scan.id, "cancel");
    expect(await jobs.publish(historical)).toBe("lost_lease");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [historical.id])).rows[0].n).toBe(0);
  });
  it("fences undispatched scan calls on pause while retaining accounting for a running response", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("pause-before-dispatch"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: claim.id,
      chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, leaseToken: claim.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 },
      request: { body: "{}", payloadHash: "a".repeat(64) } };
    const attempt = (await accounting.reserve(input))!;
    await scans.control(f.scope, scan.id, "pause");
    expect(await accounting.markDispatched(reservation, attempt.id, input.request.payloadHash)).toBeNull();
    expect(await accounting.reserve(input)).toBeNull();
    await scans.control(f.scope, scan.id, "resume");
    expect(await accounting.markDispatched(reservation, attempt.id, input.request.payloadHash)).not.toBeNull();
    await scans.control(f.scope, scan.id, "pause");
    expect(await accounting.complete(reservation, attempt.id, { outcome: "succeeded", providerResponseId: "paused-response", returnedModel: "fixture",
      returnedProviderRoute: null, emittedOutput: true, usage: null, reportedCost: null })).toMatchObject({ status: "completed" });
    expect(await jobs.checkpoint(claim, { version: 1, characters: [] })).toBe(true);
  });
  it("does not refund exhausted physical calls when a later reservation is denied", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await scans.start(f.scope, f.request, f.execution); await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("spent-budget"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: claim.id,
      chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, leaseToken: claim.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 },
      request: { body: "{}", payloadHash: "a".repeat(64) } };
    for (let candidateOrdinal = 0; candidateOrdinal < 2; candidateOrdinal++) {
      const attempt = (await accounting.reserve({ ...input, candidateOrdinal }))!;
      expect(await accounting.markDispatched(reservation, attempt.id, input.request.payloadHash)).not.toBeNull();
    }
    expect(await accounting.reserve({ ...input, candidateOrdinal: 2 })).toBeNull();
    expect(await jobs.fail(claim, "dispatch_deferred")).toBe(true);
    expect((await pool.query("SELECT status,attempt,diagnostic_code FROM campaign_cast_discovery_jobs WHERE id=$1", [claim.id])).rows[0])
      .toEqual({ status: "failed", attempt: 1, diagnostic_code: "provider_failed" });
    expect(await jobs.claim("no-further-paid-call")).toBeNull();
  });
  it("recovers the expired scan lease ahead of newer automatic work", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await scans.start(f.scope, { ...f.request, follow: false }, f.execution);
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const historical = (await jobs.claim("expired-history"))!;
    await jobs.checkpoint(historical, { version: 1, characters: [] });
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [historical.id]);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[2]!, execution: f.execution, enabled: true }));
    const resumed = (await jobs.claim("resume-history"))!;
    expect(resumed).toMatchObject({ id: historical.id, attempt: historical.attempt, output: { version: 1, characters: [] } });
    expect(await jobs.publish(historical)).toBe("lost_lease");
    expect(await jobs.publish(resumed)).toBe("complete");
    expect((await jobs.claim("new-forward"))?.source.turnNumber).toBe(3);
  });
  it("keeps the place of a scan's turn whose answer waits for a story generation", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, { ...f.request, throughTurn: 2, follow: false }, f.execution);
    await scans.scheduleNext();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[2]!, execution: f.execution, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), historical = (await jobs.claim("history"))!;
    expect(historical.source.turnNumber).toBe(1);
    await jobs.checkpoint(historical, { version: 1, characters: [] });
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,'scan-waits',3,'Continue','generating')`, [ownerUserId, f.scope.campaignId, f.execution.providerProfileId]);
    expect(await jobs.publish(historical)).toBe("generation_active");
    // Neither the new turn nor the scan's next one starts before the answer is published.
    expect(await scans.scheduleNext()).toBe(false);
    expect(await jobs.claim("during-generation")).toBeNull();
    await pool.query("UPDATE generation_jobs SET status='completed' WHERE campaign_id=$1", [f.scope.campaignId]);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp()+interval '1 minute' WHERE id=$1", [historical.id]);
    expect(await scans.scheduleNext()).toBe(false);
    expect(await jobs.claim("before-the-wait-is-over")).toBeNull();
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [historical.id]);
    const resumed = (await jobs.claim("after-generation"))!;
    expect(resumed).toMatchObject({ id: historical.id, attempt: 1, output: { version: 1, characters: [] } });
    expect(await jobs.publish(resumed)).toBe("complete");
    // The scan goes on first, and the new turn comes after it.
    expect(await drive(f.scope, scan.id)).toEqual([2, 3]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 2 });
  });
  it.each([false, true])("keeps a scan through a correction and scans the corrected turn as its own work (scheduled=%s)", async scheduled => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    if (scheduled) await scans.scheduleNext();
    await withTransaction(pool, async client => {
      await client.query("UPDATE turns SET narration='Corrected narration.' WHERE id=$1", [f.turnIds[0]]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 3, changeKey: "scan-correction" });
    });
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: scheduled ? "running" : "queued", throughTurn: 3, completeTurns: 0 });
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("after-correction"))!;
    expect(claim.source.paragraphs.map(paragraph => paragraph.text).join("")).toBe("Corrected narration.");
    expect((await pool.query("SELECT scan_id FROM campaign_cast_discovery_jobs WHERE id=$1", [claim.id])).rows[0].scan_id).toBe(scan.id);
    await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim);
    expect(await drive(f.scope, scan.id)).toEqual([2, 3]);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 3 });
  });
  it("schedules a scan of three thousand turns with a small, fixed number of statements", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, { ...f.request, follow: false }, f.execution);
    await pool.query("UPDATE campaign_cast_scans SET through_turn=3000 WHERE id=$1", [scan.id]);
    await pool.query(`INSERT INTO campaign_cast_scan_sources(scan_id,campaign_id,owner_user_id,turn_number,source,status)
      SELECT scan_id,campaign_id,owner_user_id,n,source,CASE WHEN n<2990 THEN 'complete' ELSE 'pending' END FROM campaign_cast_scan_sources, generate_series(4,3000) n
      WHERE scan_id=$1 AND turn_number=1`, [scan.id]);
    let statements = 0, rows = 0;
    const counting = new Proxy(pool, { get: (target, key) => key !== "connect" ? Reflect.get(target, key) : async () => {
      const client = await target.connect();
      return new Proxy(client, { get: (inner, name) => {
        if (name === "query") return async (...args: unknown[]) => { statements++; const result = await (inner.query as (...a: unknown[]) => Promise<{ rows?: unknown[] }>)(...args); rows += result.rows?.length ?? 0; return result; };
        const value = Reflect.get(inner, name);
        return typeof value === "function" ? value.bind(inner) : value;
      } });
    } });
    expect(await createCastBackfillRepository(counting, () => true).scheduleNext()).toBe(true);
    // The count does not depend on how many turns the scan has.
    expect(statements).toBeLessThan(25);
    expect(rows).toBeLessThan(40);
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running" });
    expect((await pool.query("SELECT turn_number FROM campaign_cast_discovery_jobs WHERE scan_id=$1", [scan.id])).rows).toEqual([{ turn_number: 1 }]);
  });
  it("shares the worker between campaigns: scans do not hold back another campaign's new turns", async () => {
    const waiting = await fixture(30000, 2), scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    // A campaign with no scan has two new turns waiting before either scan sends anything.
    await withTransaction(pool, async client => {
      for (const turnId of waiting.turnIds) await enqueueCastDiscoveryWithClient(client, { scope: waiting.scope, turnId, execution: waiting.execution, enabled: true });
    });
    const first = await fixture(30000, 8), second = await fixture(30000, 8);
    await scans.start(first.scope, first.request, first.execution);
    await scans.start(second.scope, second.request, second.execution);
    const served: string[] = [];
    for (let n = 0; n < 6; n++) {
      await scans.scheduleNext(); await scans.scheduleNext();
      const claim = (await jobs.claim("shared"))!;
      served.push((await pool.query("SELECT campaign_id FROM campaign_cast_discovery_jobs WHERE id=$1", [claim.id])).rows[0].campaign_id);
      await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim);
    }
    const count = (campaignId: string, among = served) => among.filter(id => id === campaignId).length;
    expect(count(waiting.scope.campaignId, served.slice(0, 3))).toBe(2);
    expect(count(first.scope.campaignId)).toBe(2);
    expect(count(second.scope.campaignId)).toBe(2);
  });
  describe("a scan follows turns written while it runs", () => {
    /** Accepts one more turn and queues its own tracking job, as new-turn tracking does. */
    async function accept(f: Awaited<ReturnType<typeof fixture>>, turnNumber: number) {
      const turnId = randomUUID();
      await withTransaction(pool, async client => {
        await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,$5)", [turnId, ownerUserId, f.scope.campaignId, turnNumber, `Mara walks on, part ${turnNumber}.`]);
        await client.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.scope.campaignId, turnNumber]);
        await enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId, execution: f.execution, enabled: true });
      });
    }
    const worker = () => createCastDiscoveryJobRepository(pool, () => true, () => true);
    it("takes new turns in order after the turns before them, and completes when it has caught up", async () => {
      const f = await fixture(30000, 5), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      expect(scan.follow).toBe(true);
      for (const turnNumber of [1, 2]) {
        await scans.scheduleNext();
        const claim = (await worker().claim("before-new-turns"))!;
        expect(claim.source.turnNumber).toBe(turnNumber);
        await worker().checkpoint(claim, { version: 1, characters: [] }); await worker().publish(claim);
      }
      await accept(f, 6); await accept(f, 7);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", throughTurn: 5, waitingNewTurns: 2 });
      expect(await drive(f.scope, scan.id)).toEqual([3, 4, 5, 6, 7]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", fromTurn: 1, throughTurn: 7, completeTurns: 7, waitingNewTurns: 0 });
      // The new turns kept the plan their own jobs were queued with.
      expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND turn_number>5 AND status='complete'", [f.scope.campaignId])).rows[0].n).toBe(2);
    });
    it("holds new turns while it is paused and releases them when it is cancelled", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await scans.control(f.scope, scan.id, "pause");
      await accept(f, 4); await accept(f, 5);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused", waitingNewTurns: 2 });
      expect(await worker().claim("held")).toBeNull();
      // With history scans switched off, nothing is held.
      const ungated = await createCastDiscoveryJobRepository(pool, () => true, () => false).claim("scans-off");
      expect(ungated?.source.turnNumber).toBe(4);
      await pool.query("UPDATE campaign_cast_discovery_jobs SET status='queued',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=$1", [ungated!.id]);
      await scans.control(f.scope, scan.id, "cancel");
      for (const turnNumber of [4, 5]) {
        const claim = (await worker().claim("released"))!;
        expect(claim.source.turnNumber).toBe(turnNumber);
        await worker().checkpoint(claim, { version: 1, characters: [] }); await worker().publish(claim);
      }
    });
    it("leaves new turns to their own tracking when the scan does not follow or has ended failed", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      const apart = await scans.start(f.scope, { ...f.request, follow: false }, f.execution);
      await scans.control(f.scope, apart.id, "pause");
      await accept(f, 4);
      expect(await scans.get(f.scope, apart.id)).toMatchObject({ follow: false, waitingNewTurns: 0 });
      expect((await worker().claim("not-following"))?.source.turnNumber).toBe(4);
      const g = await fixture(30000, 4), failing = await scans.start(g.scope, g.request, g.execution);
      await drive(g.scope, failing.id, turn => turn === 4 ? "invalid_output" : "ok");
      expect(await scans.get(g.scope, failing.id)).toMatchObject({ status: "failed", follow: true });
      await accept(g, 5);
      expect(await scans.get(g.scope, failing.id)).toMatchObject({ throughTurn: 4, waitingNewTurns: 0 });
      await pool.query("UPDATE campaign_cast_discovery_jobs SET status='cancelled',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE campaign_id=$1", [f.scope.campaignId]);
      expect((await worker().claim("after-failed"))?.source.turnNumber).toBe(5);
    });
    it("refuses to follow from a range that ends before the current turn, and does not follow such a range by default", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      await expect(scans.start(f.scope, { ...f.request, throughTurn: 2, follow: true }, f.execution)).rejects.toMatchObject({ code: "cast_invalid_request" });
      expect(await scans.start(f.scope, { ...f.request, throughTurn: 2 }, f.execution)).toMatchObject({ follow: false, throughTurn: 2 });
    });
  });
  describe("a scan stops at its request budget", () => {
    type Claim = NonNullable<Awaited<ReturnType<ReturnType<typeof createCastDiscoveryJobRepository>["claim"]>>>;
    /** Sends one request for a claimed turn, as the worker does. False when the request may not be sent. */
    async function send(f: Awaited<ReturnType<typeof fixture>>, claim: Claim, candidateOrdinal = 0) {
      const accounting = createPostgresPreparedTextAttemptRepository(pool);
      const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: claim.id, chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, leaseToken: claim.leaseToken };
      const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
        candidateOrdinal, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }, request: { body: "{}", payloadHash: "a".repeat(64) } };
      const attempt = await accounting.reserve(input);
      if (!attempt) return false;
      await accounting.markDispatched(reservation, attempt.id, input.request.payloadHash);
      return true;
    }
    /** Scans turns with one request each until the scan stops. Returns the turns that were sent. */
    async function scan(f: Awaited<ReturnType<typeof fixture>>, scanId: string) {
      const scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), sent: number[] = [];
      for (let step = 0; step < 50; step++) {
        await scans.scheduleNext();
        const claim = await jobs.claim("budget");
        if (!claim) { if (!["queued", "running"].includes((await scans.get(f.scope, scanId)).status)) return sent; continue; }
        if (!await send(f, claim)) throw new Error("A request was refused.");
        sent.push(claim.source.turnNumber);
        await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim);
      }
      throw new Error("The scan did not stop.");
    }
    it("pauses when the budget is spent and goes on with a larger budget or with none", async () => {
      const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true);
      const started = await scans.start(f.scope, { ...f.request, requestBudget: 2 }, f.execution);
      expect(started).toMatchObject({ requestBudget: 2, requestsUsed: 0 });
      expect(await scan(f, started.id)).toEqual([1, 2]);
      expect(await scans.get(f.scope, started.id)).toMatchObject({ status: "paused", pauseReason: "budget", requestBudget: 2, requestsUsed: 2, completeTurns: 2, failedTurns: 0 });
      // Resuming needs a budget above what was sent.
      await expect(scans.control(f.scope, started.id, "resume")).rejects.toMatchObject({ code: "cast_invalid_request" });
      await expect(scans.control(f.scope, started.id, "resume", { requestBudget: 2 })).rejects.toMatchObject({ code: "cast_invalid_request" });
      await expect(scans.control(f.scope, started.id, "pause", { requestBudget: 9 })).rejects.toMatchObject({ code: "cast_invalid_request" });
      expect(await scans.control(f.scope, started.id, "resume", { requestBudget: 3 })).toMatchObject({ status: "queued", pauseReason: null, requestBudget: 3 });
      expect(await scan(f, started.id)).toEqual([3]);
      expect(await scans.get(f.scope, started.id)).toMatchObject({ status: "paused", pauseReason: "budget", requestsUsed: 3 });
      expect(await scans.control(f.scope, started.id, "resume", { requestBudget: null })).toMatchObject({ status: "queued", requestBudget: null });
      expect(await scan(f, started.id)).toEqual([4, 5, 6]);
      expect(await scans.get(f.scope, started.id)).toMatchObject({ status: "complete", completeTurns: 6, requestsUsed: 6 });
    });
    it("refuses a request beyond the budget for a turn that is already running", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      const started = await scans.start(f.scope, { ...f.request, requestBudget: 1 }, f.execution);
      await scans.scheduleNext();
      const claim = (await jobs.claim("over-budget"))!;
      expect(await send(f, claim)).toBe(true);
      expect(await send(f, claim, 1)).toBe(false);
      await pool.query("UPDATE campaign_cast_scans SET request_budget=2 WHERE id=$1", [started.id]);
      expect(await send(f, claim, 1)).toBe(true);
    });
    it("does not limit a scan that has no budget, or other character tracking in the campaign", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      const started = await scans.start(f.scope, f.request, f.execution);
      expect(await scan(f, started.id)).toEqual([1, 2, 3]);
      expect(await scans.get(f.scope, started.id)).toMatchObject({ status: "complete", requestBudget: null, requestsUsed: 3 });
    });
  });
  describe("a scan waits out a provider outage", () => {
    /** The wait the scan was given, in seconds. */
    const wait = async (id: string) => (await pool.query("SELECT round(extract(epoch FROM resume_at-updated_at))::int AS seconds FROM campaign_cast_scans WHERE id=$1", [id])).rows[0].seconds;
    const elapse = (id: string) => pool.query("UPDATE campaign_cast_scans SET resume_at=clock_timestamp() WHERE id=$1 AND resume_at IS NOT NULL", [id]);
    it("pauses after three turns in a row get no answer, and finishes alone once the provider is back", async () => {
      const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      let down = true;
      const provider = () => down ? "provider_failed" as const : "ok" as const;
      expect(await drive(f.scope, scan.id, provider)).toEqual([1, 2, 3]);
      const paused = await scans.get(f.scope, scan.id);
      expect(paused).toMatchObject({ status: "paused", pauseReason: "provider_wait", failedTurns: 3, completeTurns: 0 });
      expect(new Date(paused.resumeAt as string).getTime()).toBeGreaterThan(Date.now() + 30_000);
      expect(await wait(scan.id)).toBe(60);
      // Nothing moves before the wait is over.
      expect(await scans.scheduleNext()).toBe(false);
      down = false; await elapse(scan.id);
      // One turn is tried first; when it is answered the others follow, then the rest of the story.
      expect(await drive(f.scope, scan.id, provider)).toEqual([1, 2, 3, 4, 5, 6]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 6, failedTurns: 0, pauseReason: null, resumeAt: null });
    });
    it("waits longer each time up to an hour, tries one turn per wait, and loses no turn to a six-hour outage", async () => {
      const f = await fixture(30000, 5), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      let down = true;
      const provider = () => down ? "provider_timeout" as const : "ok" as const;
      await drive(f.scope, scan.id, provider);
      const waits = [await wait(scan.id)], probes: number[][] = [];
      for (let n = 0; n < 10; n++) {
        await elapse(scan.id);
        probes.push(await drive(f.scope, scan.id, provider));
        waits.push(await wait(scan.id));
      }
      expect(waits).toEqual([60, 120, 240, 480, 960, 1920, 3600, 3600, 3600, 3600, 3600]);
      expect(waits.reduce((sum, seconds) => sum + seconds, 0)).toBeGreaterThan(6 * 3600);
      // Each wait ends with a single turn, taken in rotation, so no turn runs out of automatic retries.
      expect(probes).toEqual([[1], [2], [3], [1], [2], [3], [1], [2], [3], [1]]);
      expect((await pool.query("SELECT max(automatic_retries)::int AS most FROM campaign_cast_scan_sources WHERE scan_id=$1", [scan.id])).rows[0].most).toBe(4);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused", pauseReason: "provider_wait", failedTurns: 3 });
      down = false; await elapse(scan.id);
      await drive(f.scope, scan.id, provider);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 5, failedTurns: 0 });
    });
    it("leaves a turn failed once it has used its automatic retries, and scans the turns after it", async () => {
      const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await drive(f.scope, scan.id, () => "provider_failed");
      await pool.query("UPDATE campaign_cast_scan_sources SET automatic_retries=5 WHERE scan_id=$1 AND status='failed'", [scan.id]);
      await elapse(scan.id);
      expect(await drive(f.scope, scan.id)).toEqual([4, 5, 6]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", completeTurns: 3, failedTurns: 3,
        failedTurnList: [1, 2, 3].map(turnNumber => ({ turnNumber, diagnosticCode: "provider_failed" })) });
      // The user can still send them again.
      await scans.retryFailed(f.scope, scan.id, await fence(f.scope, "after-automatic-retries"));
      await drive(f.scope, scan.id);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 6 });
    });
    it("does not wait for answers that could not be used, or for failures with answered turns between them", async () => {
      const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true);
      const unusable = await scans.start(f.scope, f.request, f.execution);
      await drive(f.scope, unusable.id, turn => turn <= 3 ? "invalid_output" : "ok");
      expect(await scans.get(f.scope, unusable.id)).toMatchObject({ status: "failed", pauseReason: null, completeTurns: 3, failedTurns: 3 });
      await scans.control(f.scope, unusable.id, "cancel");
      const g = await fixture(30000, 6), spread = await scans.start(g.scope, g.request, g.execution);
      expect(await drive(g.scope, spread.id, turn => turn === 2 || turn === 4 ? "provider_failed" : "ok")).toEqual([1, 2, 3, 4, 5, 6, 2, 4]);
      expect(await scans.get(g.scope, spread.id)).toMatchObject({ status: "failed", pauseReason: null, completeTurns: 4, failedTurns: 2 });
      // An unusable answer between them also shows the provider is up.
      const h = await fixture(30000, 4), mixed = await scans.start(h.scope, h.request, h.execution);
      expect(await drive(h.scope, mixed.id, turn => turn % 2 ? "provider_failed" : "invalid_output")).toEqual([1, 2, 3, 4, 1, 3]);
      expect(await scans.get(h.scope, mixed.id)).toMatchObject({ status: "failed", pauseReason: null, failedTurns: 4 });
      expect((await pool.query("SELECT provider_failures FROM campaign_cast_scans WHERE id=$1", [mixed.id])).rows[0].provider_failures).toBe(2);
    });
    it("lets the user end the wait at once, or take the pause over", async () => {
      const f = await fixture(30000, 4), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await drive(f.scope, scan.id, () => "provider_failed");
      expect(await scans.control(f.scope, scan.id, "pause")).toMatchObject({ status: "paused", pauseReason: "user", resumeAt: null });
      // The user's pause does not end by itself.
      expect(await scans.scheduleNext()).toBe(false);
      await pool.query("UPDATE campaign_cast_scans SET pause_reason='provider_wait',resume_at=clock_timestamp()+interval '1 hour' WHERE id=$1", [scan.id]);
      expect(await scans.control(f.scope, scan.id, "resume")).toMatchObject({ status: "queued", pauseReason: null, resumeAt: null, failedTurns: 0 });
      expect((await pool.query("SELECT provider_failures FROM campaign_cast_scans WHERE id=$1", [scan.id])).rows[0].provider_failures).toBe(0);
      expect(await drive(f.scope, scan.id)).toEqual([1, 2, 3, 4]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 4 });
    });
  });
  describe("a scan re-plans when the story changes", () => {
    /** Completes the scan's next `count` turns and lets the scheduler record the last of them. */
    async function complete(count: number) {
      const scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      for (let n = 0; n < count; n++) {
        await scans.scheduleNext();
        const claim = (await jobs.claim("complete"))!;
        await jobs.checkpoint(claim, { version: 1, characters: [] }); await jobs.publish(claim);
      }
      await scans.scheduleNext();
    }
    const rewind = (f: Awaited<ReturnType<typeof fixture>>, to: number) => withTransaction(pool, async client => {
      await client.query("DELETE FROM turns WHERE campaign_id=$1 AND turn_number>$2", [f.scope.campaignId, to]);
      await client.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [f.scope.campaignId, to]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: to, changeKey: randomUUID() });
    });
    it("keeps finished turns and drops the turns beyond a rewind", async () => {
      const f = await fixture(30000, 8), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await complete(3);
      await rewind(f, 5);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", fromTurn: 1, throughTurn: 5, completeTurns: 3, failedTurns: 0 });
      expect(await drive(f.scope, scan.id)).toEqual([4, 5]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 5 });
    });
    it("revokes a request in flight for a turn that a rewind removed, and completes over what is left", async () => {
      const f = await fixture(30000, 6), scans = createCastBackfillRepository(pool, () => true), jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await complete(3);
      const leased = (await jobs.claim("in-flight"))!;
      expect(leased.source.turnNumber).toBe(4);
      await rewind(f, 2);
      expect(await jobs.checkpoint(leased, { version: 1, characters: [] })).toBe(false);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ throughTurn: 2, completeTurns: 2 });
      await scans.scheduleNext();
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", fromTurn: 1, throughTurn: 2, completeTurns: 2 });
      expect(await jobs.claim("nothing-left")).toBeNull();
    });
    it("scans only the corrected turn again", async () => {
      const f = await fixture(30000, 4), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await complete(3);
      await withTransaction(pool, async client => {
        await client.query("UPDATE turns SET narration='Mara has green eyes.' WHERE id=$1", [f.turnIds[1]]);
        await applyCastBoundaryChange(client, f.scope, { turnNumber: 4, changeKey: "correct-turn-2" });
      });
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", throughTurn: 4, completeTurns: 2 });
      expect(await drive(f.scope, scan.id)).toEqual([2, 4]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 4 });
    });
    it("keeps a paused scan paused when its latest turn is replaced", async () => {
      const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await complete(1);
      await scans.control(f.scope, scan.id, "pause");
      const replacement = randomUUID();
      await withTransaction(pool, async client => {
        await client.query("DELETE FROM turns WHERE id=$1", [f.turnIds[2]]);
        await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,3,'Mara leaves.')", [replacement, ownerUserId, f.scope.campaignId]);
        await applyCastBoundaryChange(client, f.scope, { turnNumber: 3, changeKey: "replace-turn-3" });
      });
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "paused", pauseReason: "user", throughTurn: 3, completeTurns: 1 });
      expect((await pool.query("SELECT source->>'turnId' AS turn,status FROM campaign_cast_scan_sources WHERE scan_id=$1 AND turn_number=3", [scan.id])).rows[0]).toEqual({ turn: replacement, status: "pending" });
      await scans.control(f.scope, scan.id, "resume");
      expect(await drive(f.scope, scan.id)).toEqual([2, 3]);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 3 });
    });
    it("cancels a scan whose whole range a rewind removed", async () => {
      const f = await fixture(30000, 5), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, { ...f.request, fromTurn: 3 }, f.execution);
      await rewind(f, 2);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "cancelled" });
    });
    it("runs a failed scan to completion when a rewind removes its failed turns", async () => {
      const f = await fixture(30000, 4), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, f.request, f.execution);
      await drive(f.scope, scan.id, turn => turn === 4 ? "provider_failed" : "ok");
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "failed", failedTurns: 1 });
      await rewind(f, 3);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "queued", throughTurn: 3, failedTurns: 0 });
      await drive(f.scope, scan.id);
      expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 3 });
    });
  });
  it("retains newly published progress when cancellation precedes the next scheduler tick", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true), claim = (await jobs.claim("cancel-after-publish"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    await jobs.publish(claim);
    expect(await scans.control(f.scope, scan.id, "cancel")).toMatchObject({ status: "cancelled", completeTurns: 1 });
  });
  it.each([false, true])("completes a scan behind a failed and a queued automatic turn (overlap=%s)", async overlap => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    for (const index of overlap ? [0, 1, 2] : [0, 1]) {
      await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, {
        scope: f.scope, turnId: f.turnIds[index]!, execution: f.execution, enabled: true
      }));
    }
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',diagnostic_code='provider_timeout' WHERE turn_id=$1", [f.turnIds[0]]);
    // The requested range touches the existing tracking range.
    await pool.query("UPDATE campaign_cast_state SET coverage_start_turn=3 WHERE campaign_id=$1", [f.scope.campaignId]);
    const scan = await scans.start(f.scope, { ...f.request, fromTurn: 3 }, f.execution);
    await scans.scheduleNext();
    const claim = (await jobs.claim("scan-with-backlog"))!;
    expect(claim?.source.turnNumber).toBe(3);
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, discoveryEnabled: true });
    expect((await cast.discoveryStatus!(f.scope)).automaticJobs).toEqual({
      queued: 1, failed: 1, retryWait: 0, complete: 0, runningTurn: overlap ? 3 : null
    });
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    expect(await jobs.publish(claim)).toBe("complete");
    await scans.scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "complete", completeTurns: 1 });
  });
  it("prioritizes requested scan work across campaigns", async () => {
    const fixtures = [await fixture(), await fixture()].sort((a, b) => a.scope.campaignId.localeCompare(b.scope.campaignId));
    const older = fixtures[0]!, newer = fixtures[1]!, scans = createCastBackfillRepository(pool, () => true);
    await scans.start(older.scope, older.request, older.execution);
    await scans.scheduleNext();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: newer.scope, turnId: newer.turnIds[0]!, execution: newer.execution, enabled: true }));
    expect((await createCastDiscoveryJobRepository(pool, () => true, () => true).claim("global-priority"))?.scope).toEqual(older.scope);
  });
  it("disables scan claims and publication while preserving checkpoints and forward discovery", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    let enabled = true;
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => enabled);
    const claim = (await jobs.claim("before-disable"))!;
    await jobs.checkpoint(claim, { version: 1, characters: [] });
    enabled = false;
    expect(await jobs.publish(claim)).toBe("disabled");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [claim.id]);
    expect(await jobs.claim("disabled-scan")).toBeNull();
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[2]!, execution: f.execution, enabled: true }));
    const forward = (await jobs.claim("forward-while-scan-disabled"))!;
    expect(forward.source.turnNumber).toBe(3);
    await jobs.checkpoint(forward, { version: 1, characters: [] });
    await jobs.publish(forward);
    enabled = true;
    expect(await jobs.claim("resume-checkpoint")).toMatchObject({ id: claim.id, output: { version: 1, characters: [] }, attempt: 1 });
  });
  it("does not let a campaign with active generation starve another campaign's scan", async () => {
    const fixtures = [await fixture(), await fixture()].sort((a, b) => a.scope.campaignId.localeCompare(b.scope.campaignId));
    const busy = fixtures[0]!, ready = fixtures[1]!, scans = createCastBackfillRepository(pool, () => true);
    await scans.start(busy.scope, busy.request, busy.execution);
    await scans.start(ready.scope, ready.request, ready.execution);
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [busy.execution.providerProfileId, ownerUserId, randomUUID()]);
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,'scan-fairness',3,'Continue','queued')`, [ownerUserId, busy.scope.campaignId, busy.execution.providerProfileId]);
    expect(await scans.scheduleNext()).toBe(true);
    expect((await createCastDiscoveryJobRepository(pool, () => true, () => true).claim("other-campaign"))?.scope).toEqual(ready.scope);
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [busy.scope.campaignId])).rows[0].n).toBe(0);
  });
  it("previews and starts a scan with the provider profile the request names", async () => {
    const f = await fixture();
    const profile = async (role = "text", enabled = true) => (await pool.query<{ id: string }>(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model,enabled)
      VALUES ($1,$2,'openai_compatible',$3,'http://fixture.invalid','fixture-model',$4) RETURNING id`, [ownerUserId, `Scan ${randomUUID()}`, role, enabled])).rows[0]!.id;
    const named = await profile(), other = await profile(), image = await profile("image"), disabled = await profile("text", false);
    const resolved: unknown[] = [];
    let storyResolutions = 0;
    const providers = { resolution: { async resolveDirect() { storyResolutions++; return { status: "resolved", providerProfileId: f.execution.providerProfileId }; } },
      execution: { async text() { return { id: f.execution.providerProfileId }; } },
      async resolveCastTrackingExecution(input: { providerProfileId?: string }) { resolved.push(input.providerProfileId ?? null); return input.providerProfileId ? { id: input.providerProfileId } : null; },
      async prepareCastDiscoveryExecution({ execution }: { execution: { id: string } }) { return { ...f.execution, providerProfileId: execution.id }; } };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true }, providers as never),
      enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const base = `/api/v1/campaigns/${f.scope.campaignId}/cast/scans`;
      // Missing, another role and disabled all give one answer, before any provider work.
      for (const providerProfileId of [randomUUID(), image, disabled]) {
        const refused = await app.inject({ method: "POST", url: `${base}/preview`, payload: { ...f.request, providerProfileId } });
        expect(refused.statusCode).toBe(422); expect(refused.json()).toMatchObject({ code: "cast_invalid_request" });
      }
      expect(resolved).toEqual([]);
      const preview = await app.inject({ method: "POST", url: `${base}/preview`, payload: { ...f.request, providerProfileId: named } });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ providerProfileId: named, requestTimeoutMs: f.execution.plan.requestTimeoutMs });
      expect(resolved).toEqual([named]); expect(storyResolutions).toBe(0);
      // Without a named profile the campaign's tracking provider is asked for, then the story provider.
      expect((await app.inject({ method: "POST", url: `${base}/preview`, payload: f.request })).json()).toMatchObject({ providerProfileId: f.execution.providerProfileId });
      expect(resolved).toEqual([named, null]); expect(storyResolutions).toBe(1);
      // A disabled Story assignment may resolve to the owner's default. Never send a scan there.
      await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [f.scope.campaignId, disabled]);
      const refused = await app.inject({ method: "POST", url: `${base}/preview`, payload: f.request });
      expect(refused.json()).toMatchObject({ code: "cast_discovery_unavailable" });
      const started = await app.inject({ method: "POST", url: base, payload: { ...f.request, providerProfileId: named } });
      expect(started.statusCode).toBe(201);
      expect((await pool.query("SELECT execution_snapshot->>'providerProfileId' AS id FROM campaign_cast_scans WHERE id=$1", [started.json().id])).rows[0].id).toBe(named);
      expect((await app.inject({ method: "POST", url: base, payload: { ...f.request, providerProfileId: named } })).json()).toEqual(started.json());
      const conflict = await app.inject({ method: "POST", url: base, payload: { ...f.request, providerProfileId: other } });
      expect(conflict.json()).toMatchObject({ code: "cast_idempotency_conflict" });
    } finally {
      await app.close();
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=ANY($1::uuid[])", [[named, other, image, disabled]]);
    }
  });
  it("exposes owner-bound preview, idempotent Start and controls with provider preparation outside the transaction", async () => {
    const f = await fixture(), single = createDatabasePool(process.env.TEST_DATABASE_URL!, 1);
    let preparations = 0;
    const providers = { resolution: { async resolveDirect() { return { status: "resolved", providerProfileId: f.execution.providerProfileId }; } },
      execution: { async text() { return { id: f.execution.providerProfileId }; } },
      async prepareCastDiscoveryExecution() { preparations++; await single.query("SELECT 1"); return f.execution; } };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(single,
      { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true }, providers as never),
      enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const base = `/api/v1/campaigns/${f.scope.campaignId}/cast/scans`;
      expect((await app.inject({ method: "POST", url: `${base}/preview`, payload: { ...f.request, ownerUserId: randomUUID() } })).statusCode).toBe(422);
      expect((await app.inject({ method: "POST", url: `/api/v1/campaigns/${randomUUID()}/cast/scans/preview`, payload: f.request })).statusCode).toBe(404);
      expect(preparations).toBe(0);
      const preview = await app.inject({ method: "POST", url: `${base}/preview`, payload: f.request });
      expect(preview.statusCode).toBe(200);
      expect(preview.json()).toMatchObject({ turnCount: 3, estimatedChunkRequests: 3 });
      const started = await app.inject({ method: "POST", url: base, payload: f.request });
      expect(started.statusCode).toBe(201);
      const scan = started.json();
      expect((await app.inject({ method: "POST", url: base, payload: f.request })).json()).toEqual(scan);
      expect(preparations).toBe(2);
      expect((await app.inject({ method: "GET", url: base })).json()).toMatchObject({ scan, capabilities: { castBackfill: true } });
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/pause`, payload: {} })).json()).toMatchObject({ status: "paused" });
      // Only resume takes a request budget.
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/pause`, payload: { requestBudget: 5 } })).statusCode).toBe(422);
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/resume`, payload: { requestBudget: 0 } })).statusCode).toBe(422);
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/resume`, payload: { requestBudget: 5 } })).json()).toMatchObject({ status: "queued", requestBudget: 5 });
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/pause`, payload: {} })).json()).toMatchObject({ status: "paused" });
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/resume`, payload: {} })).json()).toMatchObject({ status: "queued", requestBudget: 5 });
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/cancel`, payload: {} })).json()).toMatchObject({ status: "cancelled" });
      expect((await app.inject({ method: "GET", url: `${base}/${scan.id}` })).json()).toMatchObject({ status: "cancelled" });
    } finally { await app.close(); await single.end(); }
  });
  it.each(["provider failure", "boundary race"])("leaves no scan after API preparation encounters %s", async mode => {
    const f = await fixture();
    const providers = { resolution: { async resolveDirect() { return { status: "resolved", providerProfileId: f.execution.providerProfileId }; } },
      execution: { async text() { return { id: f.execution.providerProfileId }; } },
      async prepareCastDiscoveryExecution() {
        if (mode === "provider failure") throw new Error("PRIVATE_PROVIDER_CREDENTIAL_DETAIL");
        await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.scope.campaignId]);
        return f.execution;
      } };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true }, providers as never),
      enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const response = await app.inject({ method: "POST", url: `/api/v1/campaigns/${f.scope.campaignId}/cast/scans`, payload: f.request });
      expect(response.statusCode).toBe(mode === "provider failure" ? 503 : 409);
      expect(response.json().code).toBe(mode === "provider failure" ? "cast_discovery_unavailable" : "cast_revision_conflict");
      expect(response.body).not.toContain("PRIVATE_PROVIDER");
      expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_scans WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
    } finally { await app.close(); }
  });
  it("keeps progress and cancellation available through the API with editing and backfill disabled", async () => {
    const f = await fixture(), scan = await createCastBackfillRepository(pool, () => true).start(f.scope, f.request, f.execution);
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: false, castDiscoveryEnabled: false, castBackfillEnabled: false }),
      enabled: false, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const base = `/api/v1/campaigns/${f.scope.campaignId}/cast/scans`;
      expect((await app.inject({ method: "GET", url: base })).json()).toMatchObject({ scan, capabilities: { castBackfill: false } });
      expect((await app.inject({ method: "POST", url: base, payload: f.request })).statusCode).toBe(503);
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/resume`, payload: {} })).statusCode).toBe(503);
      expect((await app.inject({ method: "POST", url: `${base}/${scan.id}/cancel`, payload: {} })).json()).toMatchObject({ status: "cancelled" });
    } finally { await app.close(); }
  });
  it("retries a failed scan turn atomically through the API without losing completed chunks or spending twice", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara waits. ".repeat(2000)]);
    const scan = await scans.start(f.scope, f.request, f.execution);
    await scans.scheduleNext();
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const first = (await jobs.claim("first-chunk"))!;
    await jobs.checkpoint(first, { version: 1, characters: [] });
    expect(await jobs.publish(first)).toBe("next_chunk");
    const second = (await jobs.claim("failed-chunk"))!;
    await jobs.fail(second, "provider_timeout");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [first.id]);
    await jobs.fail((await jobs.claim("exhausted-chunk"))!, "provider_timeout");
    await scans.scheduleNext();
    expect(await scans.get(f.scope, scan.id)).toMatchObject({ status: "running", failedTurns: 1, firstFailedTurn: 1 });
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    const single = createDatabasePool(process.env.TEST_DATABASE_URL!, 1), app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(single,
      { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true }),
      enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    const payload = { turnNumber: 1, expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "scan-retry" };
    try {
      const url = `/api/v1/campaigns/${f.scope.campaignId}/cast/scans/${scan.id}/retry`;
      expect((await app.inject({ method: "POST", url, payload: { ...payload, expectedCastRevision: 999 } })).statusCode).toBe(409);
      const result = await app.inject({ method: "POST", url, payload });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ status: "queued", failedTurns: 0 });
      expect((await app.inject({ method: "POST", url, payload })).json()).toEqual(result.json());
      // Retrying every failed turn is its own route. It takes no turn number, and here it has nothing left to queue.
      const all = { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "scan-retry-all" };
      expect((await app.inject({ method: "POST", url: url + "-failed", payload })).statusCode).toBe(422);
      const together = await app.inject({ method: "POST", url: url + "-failed", payload: all });
      expect(together.statusCode).toBe(200);
      expect(together.json()).toMatchObject({ status: "queued", failedTurns: 0 });
      const resumed = (await jobs.claim("retried-chunk"))!;
      expect(resumed).toMatchObject({ id: first.id, chunkOrdinal: 1, retryGeneration: 1, attempt: 1 });
      expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [first.id])).rows[0].n).toBe(1);
      expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_retries WHERE job_id=$1", [first.id])).rows[0].n).toBe(1);
      await scans.control(f.scope, scan.id, "cancel");
      expect((await app.inject({ method: "POST", url, payload })).statusCode).toBe(409);
    } finally { await app.close(); await single.end(); }
  });
  it("uses frozen scan admission to recover a reused forward admission failure and keeps paused scans paused", async () => {
    const f = await fixture(), scans = createCastBackfillRepository(pool, () => true);
    const jobId = await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, admissionUnavailable: true, enabled: true }));
    const scan = await scans.start(f.scope, f.request, f.execution);
    // A scan stopped before new scans re-queued old failures: the turn is already marked failed on the scan.
    await pool.query("UPDATE campaign_cast_scan_sources SET status='failed' WHERE scan_id=$1 AND turn_number=1", [scan.id]);
    await scans.scheduleNext();
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    await scans.control(f.scope, scan.id, "pause");
    expect(await scans.retry(f.scope, scan.id, { turnNumber: 1, expectedCastRevision: cast.revision,
      expectedBoundary: cast.boundary, idempotencyKey: "recover-admission" })).toMatchObject({ status: "paused", failedTurns: 0 });
    expect((await pool.query("SELECT execution_snapshot,retry_generation FROM campaign_cast_discovery_jobs WHERE id=$1", [jobId])).rows[0])
      .toEqual({ execution_snapshot: f.execution, retry_generation: 1 });
    const jobs = createCastDiscoveryJobRepository(pool, () => true, () => true);
    expect(await jobs.claim("paused-recovered-scan")).toBeNull();
    await scans.control(f.scope, scan.id, "resume");
    expect(await createCastDiscoveryJobRepository(pool, () => true, () => false).claim("disabled-recovered-scan")).toBeNull();
    const recovered = (await jobs.claim("resumed-recovered-scan"))!;
    expect(recovered.id).toBe(jobId);
    await jobs.checkpoint(recovered, { version: 1, characters: [] });
    await scans.control(f.scope, scan.id, "cancel");
    expect(await jobs.publish(recovered)).toBe("lost_lease");
  });
});
