import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CastFactPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { createCastBackfillRepository } from "../../packages/database/src/campaign-cast-backfill-repository.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { captureCastGenerationSnapshotWithClient, createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresTurnCorrectionRepository } from "../../packages/database/src/turn-correction-repository.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { runImageJob } from "../../services/runtime/src/illustration-image-job-adapter.js";
import { createIllustrationWorkerStateMachine } from "../../services/runtime/src/illustration-worker-state-adapter.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { apiProviderGraph } from "../helpers/provider-application-fixtures.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const snapshotPolicy = "execution_snapshot->'admission'->>'factPolicy'";

/** Formats of tracking R2 to R4 that this build reads or holds, and does not write. */
integration("readers for the tracking R2 to R4 formats", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60_000);
  afterEach(async () => { await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]); });
  afterAll(async () => { await pool?.end(); });

  async function campaign(turns = 2, campaignId: string = randomUUID()) {
    const worldId = randomUUID(), versionId = randomUUID(), scope = { ownerUserId, campaignId }, turnIds: string[] = [];
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Reader fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)", [versionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Reader fixture" } })]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Reader fixture',$4)", [campaignId, ownerUserId, versionId, turns]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    for (let turn = 1; turn <= turns; turn++) {
      turnIds.push(randomUUID());
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,'Mara has blue eyes.')", [turnIds.at(-1), ownerUserId, campaignId, turn]);
    }
    await createPostgresCampaignCastRepository(pool).initialize(scope);
    return { scope, turnIds, worldId };
  }

  const capability = (schemaVersion: string) => ({ version: 2 as const, providerType: "openrouter" as const, endpointIdentity: "endpoint", model: "fixture", routeConfigHash: capabilityRouteConfigHash({}),
    adapterProtocol: "text-schema-adapter-v2" as const, operation: "cast_discovery" as const, schemaHash: getProviderOutputSchemaV2("cast_discovery", schemaVersion).schemaHash,
    streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true });

  /** A frozen admission, as an accepted turn stores it. */
  async function admission(factPolicy: CastFactPolicy, selection: "preset" | "model" = "preset", verified = ["cast-discovery-v1", "cast-discovery-v2"]) {
    const execution: RuntimeTextExecution = { id: randomUUID(), providerRole: "text", providerType: "openrouter", name: "Fixture",
      model: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000, configuration: {},
      executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
      textSelection: selection === "preset" ? { kind: "openrouter_preset", slug: "fixture" } : { kind: "model", modelId: "fixture" },
      async execute() { throw new Error("No provider call is expected."); } };
    return prepareCastDiscoveryExecution({ ownerUserId, execution, factPolicy,
      responseFormatCapabilities: createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-09-20T00:00:00.000Z"), records: verified.map(capability) }),
      ports: {
        async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "fixture" }, systemPrompt: "Frozen preset." }; },
        async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048,
          responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }]; }
      } });
  }
  const enqueue = async (f: Awaited<ReturnType<typeof campaign>>, turn: number, factPolicy: CastFactPolicy) => {
    const execution = await admission(factPolicy);
    return (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[turn - 1]!, execution, enabled: true })))!;
  };
  /** A later release's work: a fact policy and a plan this build does not know. */
  const makeUnreadable = (table: "campaign_cast_discovery_jobs" | "campaign_cast_scans", id: string) =>
    pool.query(`UPDATE ${table} SET execution_snapshot=jsonb_set(jsonb_set(execution_snapshot,'{plan}','{"newer":"plan"}'),'{admission,factPolicy}','"sentence_v3"') WHERE id=$1`, [id]);
  const job = async (id: string) => (await pool.query("SELECT * FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0];
  /** Claims until nothing is left, so rows of other test files do not matter. */
  async function claimAll(jobs: ReturnType<typeof createCastDiscoveryJobRepository>) {
    const ids: string[] = [];
    for (let claim = await jobs.claim("reader"); claim; claim = await jobs.claim("reader")) ids.push(claim.id);
    return ids;
  }

  it("holds a job of an unknown fact policy in the campaign with the lowest id while another campaign's job runs", async () => {
    const held = await campaign(2, `00000000-0000-4000-8000-${randomUUID().slice(-12)}`), other = await campaign();
    const heldJob = await enqueue(held, 1, "sentence_v2"), behind = await enqueue(held, 2, "strict"), running = await enqueue(other, 1, "strict");
    await makeUnreadable("campaign_cast_discovery_jobs", heldJob);
    const before = await job(heldJob);
    expect(await claimAll(createCastDiscoveryJobRepository(pool, () => true, () => true))).toContain(running);
    // The held job keeps every column. The later automatic job of its campaign waits behind it.
    expect(await job(heldJob)).toEqual(before);
    expect(before).toMatchObject({ status: "queued", attempt: 0 });
    expect(await job(behind)).toMatchObject({ status: "queued", attempt: 0 });
    // Rolled back while the newer build held the lease: the expired lease is not taken over either.
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='running',lease_token=$2,lease_owner='newer',lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [heldJob, randomUUID()]);
    expect(await claimAll(createCastDiscoveryJobRepository(pool, () => true, () => true))).toEqual([]);
    expect(await job(heldJob)).toMatchObject({ status: "running", lease_owner: "newer", attempt: 0 });
  });

  it("a narration correction works in the held campaign", async () => {
    const f = await campaign(), heldJob = await enqueue(f, 2, "sentence_v2");
    await makeUnreadable("campaign_cast_discovery_jobs", heldJob);
    const frozen = (await job(heldJob)).execution_snapshot;
    const correction = await createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool) }).correctNarration(f.scope,
      { turnId: f.turnIds[1]!, expectedActiveTurnNumber: 2, expectedCorrectionRevision: 0, narration: "Mara has green eyes.", source: "user_edit" });
    expect(correction.ok).toBe(true);
    expect(await job(heldJob)).toMatchObject({ status: "cancelled" });
    const replacement = (await pool.query("SELECT * FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 AND status='queued'", [f.scope.campaignId])).rows;
    expect(replacement).toHaveLength(1);
    expect(replacement[0]).toMatchObject({ turn_number: 2, narration_revision: 1, attempt: 0, execution_snapshot: frozen });
  });

  it("the frozen fact policy decides the parser", async () => {
    const f = await campaign(1), heldJob = await enqueue(f, 1, "sentence_v2");
    const later = createCastDiscoveryJobRepository(pool, () => true, () => true);
    const person = { localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "", quote: "Mara has blue eyes." }], observations: [] };
    const run = (version: 1 | 2) => runCastDiscoveryOnce({ workerId: "later", repository: later, extractor: { async extract(claim) {
      expect(claim.id).toBe(heldJob);
      return { version, characters: [{ ...person, identityEvidence: [{ ...person.identityEvidence[0], paragraphId: claim.source.paragraphs[0]!.id }] }] };
    } } });
    // The frozen policy decides the parser, so the old output is invalid here.
    expect(await run(1)).toBe("failed");
    expect(await job(heldJob)).toMatchObject({ diagnostic_code: "invalid_output" });
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [heldJob]);
    expect(await run(2)).toBe("complete");
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.map(item => item.name)).toContain("Mara");
  });

  it("refuses to retry a failed job that needs a newer build", async () => {
    const f = await campaign(1), heldJob = await enqueue(f, 1, "sentence_v2");
    await makeUnreadable("campaign_cast_discovery_jobs", heldJob);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',diagnostic_code='provider_failed',attempt=2 WHERE id=$1", [heldJob]);
    const before = await job(heldJob), cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    await expect(createCastDiscoveryJobRepository(pool, () => true).retryFailed(f.scope, heldJob,
      { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "retry" })).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(await job(heldJob)).toEqual(before);
  });

  it("holds a history scan of an unknown fact policy while another campaign's scan runs", async () => {
    const scans = createCastBackfillRepository(pool, () => true);
    const start = async (f: Awaited<ReturnType<typeof campaign>>, factPolicy: CastFactPolicy) => scans.start(f.scope,
      { fromTurn: 1, throughTurn: 2, expectedBoundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: randomUUID() }, await admission(factPolicy));
    const low = () => campaign(2, `00000000-0000-4000-8000-${randomUUID().slice(-12)}`);
    const held = await low(), blocked = await low(), other = await campaign();
    const heldScan = await start(held, "sentence_v2");
    await makeUnreadable("campaign_cast_scans", heldScan.id);
    // A strict scan whose first turn already belongs to a held automatic job would never move on.
    const blockedJob = await enqueue(blocked, 1, "sentence_v2");
    await makeUnreadable("campaign_cast_discovery_jobs", blockedJob);
    const blockedScan = await start(blocked, "strict"), otherScan = await start(other, "strict");
    while (await scans.scheduleNext());
    expect(await scans.get(other.scope, otherScan.id)).toMatchObject({ status: "running" });
    expect(await scans.get(held.scope, heldScan.id)).toMatchObject({ status: "queued" });
    expect(await scans.get(blocked.scope, blockedScan.id)).toMatchObject({ status: "queued" });
    expect(await job(blockedJob)).toMatchObject({ status: "queued", attempt: 0 });
    expect(await scans.control(held.scope, heldScan.id, "cancel")).toMatchObject({ status: "cancelled" });
  });

  it("freezes the response schema of the fact policy and stores a strict admission as before", async () => {
    const schemaOf = (execution: Awaited<ReturnType<typeof admission>>) => execution.admission!.frozenResponseContracts.contracts["cast_discovery:nonstream"]!.schemaVersion;
    for (const selection of ["preset", "model"] as const) {
      expect(schemaOf(await admission("strict", selection))).toBe("cast-discovery-v1");
      expect(schemaOf(await admission("sentence_v2", selection))).toBe("cast-discovery-v2");
    }
    // Only the other version is verified: no admission, instead of a job that its parser refuses.
    await expect(admission("strict", "model", ["cast-discovery-v2"])).rejects.toThrow();
    const f = await campaign(1), strict = await enqueue(f, 1, "strict");
    expect((await pool.query(`SELECT execution_snapshot->'admission' ? 'factPolicy' AS stored, ${snapshotPolicy} AS policy FROM campaign_cast_discovery_jobs WHERE id=$1`, [strict])).rows[0]).toEqual({ stored: false, policy: null });
    const mixed = await admission("sentence_v2"), { factPolicy: _policy, ...withoutPolicy } = mixed.admission!;
    await expect(withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: { ...mixed, admission: withoutPolicy }, enabled: true })))
      .rejects.toThrow();
  });

  it("captures status with its evidence in a v3 snapshot only", async () => {
    const f = await campaign(2), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const cast = await repo.current(f.scope);
    const mara = (await repo.create(f.scope, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} })).character.id;
    const observe = async (value: string, turn: number, supersedesObservationId: string | null) => (await repo.applyBatch(f.scope, { boundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: randomUUID(),
      commands: [{ kind: "observe", characterId: mara, field: "state.status", value, mode: "fact", speakerCharacterId: null, supersedesObservationId,
        evidence: { kind: "turn", turnId: f.turnIds[turn - 1]!, turnNumber: turn, narrationRevision: 0, sourceHash: sha256("Mara has blue eyes."), paragraphId: "p1", quote: "Mara has blue eyes." } }] })).observationIds[0]!;
    // A later "alive" does not undo a recorded death, so the death stays the evidence.
    const death = await observe("dead", 1, null);
    await observe("alive", 2, death);
    const capture = async (version: "cast-context-v2" | "cast-context-v3") => (await withTransaction(pool, client =>
      captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: false, version }))).snapshot.fiction!.find(item => item.characterId === mara)!.fields;
    expect(await capture("cast-context-v2")).toEqual([]);
    expect(await capture("cast-context-v3")).toEqual([{ field: "state.status", value: "dead", source: "observation", evidenceKind: "turn", evidenceId: `${death}:state.status`, effectiveTurn: 1 }]);
  });

  it("holds a v21 generation job at claim and leaves its input alone", async () => {
    const f = await campaign(1), providerProfileId = randomUUID();
    await pool.query("UPDATE campaigns SET character_tracking='track_and_use' WHERE id=$1", [f.scope.campaignId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3',review_mode='off'", [f.scope.campaignId, ownerUserId]);
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model,context_window_tokens,max_output_tokens,temperature,configuration)
      VALUES($1,$2,$3,'openai_compatible','text','http://127.0.0.1:9911','reader-test',32768,4096,0,'{}')`, [providerProfileId, ownerUserId, `Reader ${providerProfileId}`]);
    const queued = await createApiGenerationApplication(pool, apiProviderGraph(pool, "reader-test-secret").generation, undefined, { installedCapability: "r3", enforceEnabled: false,
      pointOfViewContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false, castContextEnabled: true }).enqueueAppend(f.scope, generationRequestSchema.parse({
      action: "Open the door.", requestedInputMode: "scene", resolvedInputMode: "scene", providerProfileId, idempotencyKey: randomUUID(), context: { budgetTokens: 16_000 } }));
    const input = async () => (await pool.query("SELECT context_options,generation_base_identity,prompt_snapshot,prompt_protocol_version,action FROM generation_jobs WHERE id=$1", [queued.id])).rows[0];
    const stored = await input(), characterId = (await createPostgresCampaignCastRepository(pool).current(f.scope)).characters[0]!.id;
    // Fixture data only: this build never freezes these markers.
    await pool.query("UPDATE generation_jobs SET context_options=$2,generation_base_identity=$3 WHERE id=$1", [queued.id,
      JSON.stringify({ ...stored.context_options, pointOfView: { characterId }, storyMemoryPolicy: { ...stored.context_options.storyMemoryPolicy,
        promptProtocol: "story-v21-character-status", contextProtocol: "current-continuity-v13" } }),
      JSON.stringify({ ...stored.generation_base_identity, version: "generation-base-v5", pointOfViewCharacterId: characterId, pointOfViewProfileFingerprint: "c".repeat(64) })]);
    const frozen = await input(), repository = createPostgresGenerationExecutionRepository(pool);
    const claim = await repository.claimNext({ workerId: "reader", leaseSeconds: 30 });
    expect(claim?.jobId).toBe(queued.id);
    expect(await repository.loadExecutionPayload({ claim: claim!, workerId: "reader", leaseSeconds: 30 })).toBeNull();
    expect((await pool.query("SELECT status,error_code,lease_owner FROM generation_jobs WHERE id=$1", [queued.id])).rows[0])
      .toEqual({ status: "recoverable", error_code: "story_memory_policy_worker_incompatible", lease_owner: null });
    expect(await input()).toEqual(frozen);
  });

  it("leaves a portrait image job queued and runs a cover job beside it", async () => {
    const f = await campaign(1), providerProfileId = randomUUID();
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model,context_window_tokens,max_output_tokens,temperature,configuration)
      VALUES($1,$2,$3,'openai_compatible','image','http://127.0.0.1:9911','reader-image',8192,1024,0,'{}')`, [providerProfileId, ownerUserId, `Reader image ${providerProfileId}`]);
    const insert = async (targetType: string, campaignId: string | null, worldId: string | null) => (await pool.query<{ id: string }>(`INSERT INTO image_jobs(owner_user_id,campaign_id,world_id,target_type,provider_profile_id,
      provider_type,requested_model,prompt,prompt_hash,next_attempt_at,created_at) VALUES($1,$2,$3,$4,$5,'openai_compatible','reader-image','A quiet silver forest.',$6,'2020-01-01','2020-01-01') RETURNING id`,
    [ownerUserId, campaignId, worldId, targetType, providerProfileId, sha256("A quiet silver forest.")])).rows[0]!.id;
    const portraits = [await insert("character_portrait", f.scope.campaignId, null), await insert("world_character_portrait", null, f.worldId)];
    const unreachable = new Proxy({}, { get(_target, property) { throw new Error(`A held image job reached ${String(property)}.`); } });
    const state = createIllustrationWorkerStateMachine(pool, { prompt: async () => false, resolution: async () => false, image: async () => false });
    try {
      // Both claim paths: the image lane and the generic worker state.
      expect(await runImageJob(pool, "reader", 30, unreachable as never, unreachable as never)).toBe(false);
      expect(await state.claimNextImageJob({ workerId: "reader", leaseSeconds: 60 })).toBeNull();
      const cover = await insert("world_cover", null, f.worldId);
      expect(await state.claimNextImageJob({ workerId: "reader", leaseSeconds: 60 })).toMatchObject({ jobId: cover });
      expect((await pool.query("SELECT DISTINCT status,attempts FROM image_jobs WHERE id=ANY($1::uuid[])", [portraits])).rows).toEqual([{ status: "queued", attempts: 0 }]);
      await expect(insert("character_portrait", null, f.worldId)).rejects.toMatchObject({ constraint: "image_jobs_target_scope_check" });

      const [up, down] = (await readFile(resolve("database/migrations/0147_character_portrait_image_targets.sql"), "utf8")).split("-- Down Migration") as [string, string];
      await expect(pool.query(down)).rejects.toThrow("still has a portrait job");
      await pool.query("DELETE FROM image_jobs WHERE id=ANY($1::uuid[])", [portraits]);
      await withTransaction(pool, async client => {
        await client.query(down);
        await client.query("SAVEPOINT refused");
        await expect(client.query("UPDATE image_jobs SET target_type='world_character_portrait' WHERE id=$1", [cover])).rejects.toMatchObject({ code: "23514" });
        await client.query("ROLLBACK TO SAVEPOINT refused");
        await client.query(up);
      });
    } finally {
      await pool.query("DELETE FROM image_jobs WHERE provider_profile_id=$1", [providerProfileId]);
    }
  });
});
