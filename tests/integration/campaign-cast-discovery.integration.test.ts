import { historicalMigrations } from "../fixtures/historical-migrations.js";
import { randomUUID } from "node:crypto";
import { buildCastDiscoverySource, validateCastDiscovery } from "../../packages/domain/src/campaign-cast-discovery.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { selectCastContext } from "../../packages/domain/src/campaign-cast-context.js";
import { castDiscoveryOutputSchema, type CastDiscoveryCandidate, type CastIdentityPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import type { CastCommand } from "../../packages/contracts/src/campaign-cast.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { executePresetRoutes } from "../../packages/story-engine/src/preset-route-execution.js";
import Fastify from "fastify";
import { registerCampaignCastRoutes } from "../../services/api/src/campaign-cast-routes.js";
import { createCampaignCastApplication } from "../../packages/application/src/campaign-cast/use-cases.js";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createCastDiscoveryJobRepository, enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { applyCastBatchWithClient, createPostgresCampaignCastRepository, captureCastGenerationSnapshotWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { deriveTextExecutionPlan, textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { CAST_DISCOVERY_SYSTEM_PROMPT, PROMPT_TEMPLATE_CATALOG, type PromptTemplateKey } from "../../packages/contracts/src/prompt-library.js";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { createPostgresPreparedTextAttemptRepository } from "../../packages/database/src/prepared-text-attempt-repository.js";
import { runCastDiscoveryOnce } from "../../packages/application/src/campaign-cast/discovery.js";
import { prepareCastDiscoveryExecution } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { createCastTrackingProviderResolver } from "../../services/runtime/src/cast-tracking-provider.js";
import { createPreparedTextExecutor } from "../../services/runtime/src/prepared-text-executor.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import { createProviderResponseFormatCapabilities } from "../../services/runtime/src/provider-response-format-capabilities.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { createApiCampaignCastApplication, createWorkerCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { applyCastBoundaryChange, copyCampaignCast } from "../../packages/database/src/campaign-cast-lifecycle.js";
import { exportCampaignCast, importCampaignCast } from "../../packages/database/src/campaign-cast-portability.js";
import { applyValidatedCastDiscovery, captureCastDiscoveryIdentities } from "../../packages/database/src/campaign-cast-discovery-publication.js";
import { readCampaignMatchingSettings } from "../../packages/database/src/campaign-cast-matching-repository.js";
import { readFirstAppearanceDecision } from "../../packages/database/src/campaign-cast-first-appearance.js";
import { readCastDiscoveryStatus } from "../../packages/database/src/campaign-cast-status-repository.js";
import { createCastBackfillRepository } from "../../packages/database/src/campaign-cast-backfill-repository.js";
import { createPostgresGenerationCommandRepository } from "../../packages/database/src/generation-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { createGenerationExecutor } from "../../services/runtime/src/generation-executor-adapter.js";
import { providerPromptProtocolVersion, loadPromptSnapshotForTest } from "../helpers/provider-application-fixtures.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { storeStartingProfile, storedStartingProfile } from "../helpers/starting-profile.js";

describe("durable cast discovery", () => {
  let pool: DatabasePool, ownerUserId: string;
  const campaignIds: string[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  }, 60000);
  afterAll(async () => { await pool?.end(); });
  afterEach(async () => { await pool.query("DELETE FROM campaigns WHERE id=ANY($1::uuid[])", [campaignIds.splice(0)]); });
  async function fixture(count = 1, initialize = true, requestTimeoutMs = 30000) {
    const worldId = randomUUID(), versionId = randomUUID(), campaignId = randomUUID(), providerProfileId = randomUUID();
    campaignIds.push(campaignId);
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Discovery fixture')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,'{}')", [versionId, worldId, ownerUserId]);
    await pool.query("INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number) VALUES($1,$2,$3,'Discovery fixture',$4)", [campaignId, ownerUserId, versionId, count]);
    const turnIds: string[] = [];
    for (let n = 1; n <= count; n++) {
      const id = randomUUID(); turnIds.push(id);
      await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,$4,'Mara has blue eyes.')", [id, ownerUserId, campaignId, n]);
    }
    const scope = { ownerUserId, campaignId };
    if (initialize) await createPostgresCampaignCastRepository(pool).initialize(scope);
    const basis = { version: 2 as const, selection: { kind: "model" as const, modelId: "fixture" }, preset: null,
      candidates: [{ modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
      presetSystemPrompt: "", parameters: {}, endpointReference: "fixture-endpoint", credentialReference: providerProfileId,
      profileRevision: "fixture", authorityRevision: "fixture", requestTimeoutMs, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
    const execution = { providerProfileId, plan: deriveTextExecutionPlan({ ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) }, CAST_DISCOVERY_SYSTEM_PROMPT) };
    const enqueue = (n = 0, enabled = true) => withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope, turnId: turnIds[n]!, execution, enabled }));
    return { scope, turnIds, enqueue, execution, versionId };
  }
  const emptyOutput = { version: 1 as const, characters: [] };
  it("leases a job for its frozen deadline plus a minute", async () => {
    const f = await fixture(1, true, 1_200_000);
    await f.enqueue();
    const claim = (await createCastDiscoveryJobRepository(pool, () => true).claim("slow-provider"))!;
    expect(claim.execution.plan.requestTimeoutMs).toBe(1_200_000);
    const lease = (await pool.query<{ seconds: string }>("SELECT extract(epoch FROM lease_expires_at-clock_timestamp()) AS seconds FROM campaign_cast_discovery_jobs WHERE id=$1", [claim.id])).rows[0]!;
    expect(Number(lease.seconds)).toBeGreaterThan(1250); expect(Number(lease.seconds)).toBeLessThanOrEqual(1260);
  });
  it("reserves a matching protagonist when its source world is unknown but not when it is known to differ", async () => {
    const f = await fixture(1, false), foreignWorld = randomUUID();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "hero", name: "Hero", characterText: "A guide", campaignUse: "both" }
    ] })]);
    await pool.query("UPDATE campaigns SET selected_character_id='hero',character_snapshot=$2 WHERE id=$1", [f.scope.campaignId, JSON.stringify({ id: "hero", name: "Hero", characterText: "A guide" })]);
    await pool.query("UPDATE world_versions SET content=jsonb_set(content, '{entities}', $2::jsonb) WHERE id=$1", [f.versionId,
      JSON.stringify([{ id: "hero-entity", kind: "npc", name: "Former", linkedCharacterId: "hero" }])]);
    const unknown = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    expect(unknown.worldCharacters.some(person => person.entityId === "hero")).toBe(false);
    expect(unknown.representedWorldCharacters).toContainEqual(expect.objectContaining({ entityId: "hero-entity", equivalentEntityIds: ["hero"], characterId: expect.any(String) }));
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Other')", [foreignWorld, ownerUserId]);
    await pool.query("UPDATE campaigns SET selected_character_world_id=$2 WHERE id=$1", [f.scope.campaignId, foreignWorld]);
    const different = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    expect(different.worldCharacters.some(person => person.entityId === "hero-entity")).toBe(true);
    expect(different.representedWorldCharacters?.some(person => person.entityId === "hero")).toBe(false);
  });
  it("reads the persisted first-appearance marker and current scoped roster under lock", async () => {
    const f = await fixture();
    const world = (await pool.query<{ world_id: string }>("SELECT world_id FROM world_versions WHERE id=$1", [f.versionId])).rows[0]!.world_id;
    await pool.query("UPDATE world_versions SET content=$2::jsonb WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Test" }, playableCharacters: [
      { id: "hero", name: "Hero", characterText: "Guide" }, { id: "mara", name: "Mara", characterText: "", campaignUse: "supporting" }
    ] })]);
    await pool.query("UPDATE campaigns SET selected_character_id='hero',selected_character_world_id=$2 WHERE id=$1", [f.scope.campaignId, world]);
    const input = { frozenPermission: true, livePermission: true, sourceWorldId: world, rosterCharacterId: "mara", identityStillSupported: true, unique: true, detached: false };
    const decide = (overrides = {}) => withTransaction(pool, (client) => readFirstAppearanceDecision(client, f.scope, { ...input, ...overrides }));
    expect(await decide()).toBe("plain");
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    expect(await decide()).toBe("seed");
    expect(await decide({ frozenPermission: false })).toBe("plain");
    expect(await decide({ livePermission: false })).toBe("plain");
    expect(await decide({ rosterCharacterId: "hero" })).toBe("protagonist");
    expect(await decide({ rosterCharacterId: "missing" })).toBe("review");
    expect(await decide({ identityStillSupported: false })).toBe("review");
  });
  it.each(["matching", "profile revision mismatch", "authority revision mismatch"] as const)(
    "admits a generation-created native preset discovery route across a pre-commit retry with %s revisions",
    async (revisionCase) => {
      const f = await fixture(), providerProfileId = f.execution.providerProfileId;
      await pool.query("INSERT INTO campaign_state (campaign_id,owner_user_id) VALUES ($1,$2)", [f.scope.campaignId, ownerUserId]);
      await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,provider_role,name,base_url,default_model,provider_type)
        VALUES($1,$2,'text',$3,'https://fixture.invalid','@preset/night-shift','openrouter')`, [providerProfileId, ownerUserId, `Preset admission ${randomUUID()}`]);
      const basis = { version: 2 as const, selection: { kind: "openrouter_preset" as const, slug: "night-shift" },
        preset: { slug: "night-shift", versionId: "preset-v1", configHash: "a".repeat(64) },
        candidates: [{ modelId: "@preset/night-shift", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }],
        presetSystemPrompt: "Keep the saved preset instructions.", parameters: {}, endpointReference: "fixture-endpoint",
        credentialReference: providerProfileId, profileRevision: "profile-r7", authorityRevision: "authority-r3",
        requestTimeoutMs: 30000, protocolVersion: "cast-discovery-v1", routeBasisHash: "0".repeat(64) };
      const routeBasis = { ...basis, routeBasisHash: textExecutionRouteBasisHash(basis) };
      const discoveryExecution = { providerProfileId, plan: deriveTextExecutionPlan(routeBasis, CAST_DISCOVERY_SYSTEM_PROMPT) };
      const commands = createPostgresGenerationCommandRepository(pool, {
        resolvePromptSnapshot: (_client, owner, campaignId) => loadPromptSnapshotForTest(pool, owner, campaignId),
        promptProtocolVersion: providerPromptProtocolVersion,
        prepareTextExecutionRouteBasis: async () => routeBasis,
        verifyTextExecutionRouteBasis: async () => true,
        readTurnReportedCosts: async () => new Map()
      });
      const queued = await commands.enqueueAppend(f.scope, generationRequestSchema.parse({
        action: "Open the observatory door.", providerProfileId, model: "@preset/night-shift",
        idempotencyKey: randomUUID(), context: { budgetTokens: 8000, compression: "full", recentTurns: 2 }
      }));
      const providerResult = { content: JSON.stringify({ narration: "The observatory opens onto a moonlit hall.",
        choices: ["Enter.", "Wait.", "Study the door.", "Call out."], custom_action_suggestion: "Study the hall.", scratchpad: "",
        tracker_updates: [], image_prompt: "", continuity_summary: "The observatory door opened.", canonical_facts: [],
        superseded_facts: [], canonical_fact_updates: [], open_threads: [] }), responseId: "preset-story-result",
        finishReason: "stop", outputLimited: false, modelInstanceId: "fixture", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {} };
      let liveLoads = 0, admissionPreparations = 0, storyDispatches = 0, interruptBeforeCommit = true;
      const liveExecution = { id: providerProfileId, name: "Live preset execution", providerRole: "text" as const,
        providerType: "openrouter" as const, model: "@preset/night-shift", contextWindowTokens: 8000, maxOutputTokens: 2000,
        temperature: 0, requestTimeoutMs: 30000, configuration: {},
        executionRevision: revisionCase === "profile revision mismatch" ? "profile-r8" : "profile-r7",
        authorityRevision: revisionCase === "authority revision mismatch" ? "authority-r4" : "authority-r3",
        textSelection: { kind: "openrouter_preset" as const, slug: "night-shift" }, execute: async () => providerResult } satisfies RuntimeTextExecution;
      const collaborators = {
        characterTracking: { castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true, castContextEnabled: true },
        memory: memoryGeneration(pool, "cast-admission-test-secret"),
        illustration: { loadStreamingIllustrationConfig: async () => null, createProvisionalSet: async () => null,
          createProvisionalSegment: async () => false, promoteProvisionalSet: async () => undefined,
          orphanProvisionalSet: async () => undefined, enqueueAcceptedTurnIllustrationSegments: async () => null } as never,
        loadTextExecution: async (owner: string, profile: string, model?: string) => {
          liveLoads++;
          expect([owner, profile, model]).toEqual([ownerUserId, providerProfileId, "@preset/night-shift"]);
          return liveExecution;
        },
        prepareCastDiscoveryExecution: async ({ ownerUserId: owner, execution }: { ownerUserId: string; execution: RuntimeTextExecution }) => {
          admissionPreparations++;
          expect(owner).toBe(ownerUserId);
          expect(execution).toBe(liveExecution);
          expect(execution.textSelection).toEqual({ kind: "openrouter_preset", slug: "night-shift" });
          return discoveryExecution;
        },
        verifyTextExecutionRouteAuthority: async (owner: string, saved: typeof routeBasis) =>
          owner === ownerUserId && saved.routeBasisHash === routeBasis.routeBasisHash,
        preparedTextExecutor: { async execute(input: { operation: string; plan: { selection: unknown } }) {
          expect(input.plan.selection).toEqual({ kind: "openrouter_preset", slug: "night-shift" });
          if (input.operation === "story_generation") storyDispatches++;
          return providerResult;
        } },
        promptFromSnapshot: (snapshot: unknown, key: PromptTemplateKey) =>
          (snapshot as Record<string, { content?: string }> | undefined)?.[key]?.content ?? PROMPT_TEMPLATE_CATALOG[key].defaultContent,
        recordProfileCost: async () => null,
        attributeGenerationCostsToTurn: async () => undefined
      };
      const baseRepository = createPostgresGenerationExecutionRepository(pool);
      const repository = { ...baseRepository, async markCommitting(scope: Parameters<typeof baseRepository.markCommitting>[0]) {
        if (interruptBeforeCommit) {
          interruptBeforeCommit = false;
          throw Object.assign(new Error("synthetic pre-commit interruption"), { code: "generation_failed" });
        }
        return baseRepository.markCommitting(scope);
      } };
      const executor = createGenerationExecutor({ pool, repository, collaborators: collaborators as never });
      const firstClaim = await repository.claimNext({ workerId: "cast-admission-route", leaseSeconds: 30 });
      expect(firstClaim?.jobId).toBe(queued.id);
      await expect(executor.execute({ claim: firstClaim!, workerId: "cast-admission-route", leaseSeconds: 30 })).resolves.toBe(true);
      expect((await pool.query("SELECT status,orchestration_private->'castDiscoveryAdmission' AS admission FROM generation_jobs WHERE id=$1", [queued.id])).rows[0])
        .toMatchObject({ status: "failed", admission: { status: revisionCase === "matching" ? "ready" : "unavailable" } });

      await commands.retry({ ownerUserId, jobId: queued.id });
      const retryClaim = await repository.claimNext({ workerId: "cast-admission-route", leaseSeconds: 30 });
      expect(retryClaim?.jobId).toBe(queued.id);
      await expect(executor.execute({ claim: retryClaim!, workerId: "cast-admission-route", leaseSeconds: 30 })).resolves.toBe(true);

      expect((await pool.query("SELECT status,result_turn_id FROM generation_jobs WHERE id=$1", [queued.id])).rows[0])
        .toMatchObject({ status: "completed", result_turn_id: expect.any(String) });
      expect((await pool.query("SELECT turn_number FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows)
        .toEqual([{ turn_number: 2 }]);
      expect(liveLoads).toBe(1);
      expect(admissionPreparations).toBe(revisionCase === "matching" ? 1 : 0);
      expect(storyDispatches).toBeGreaterThan(0);
    }
  );
  it.each(["provider failure", "source race"])("leaves failed discovery intact on retry admission %s", async (mode) => {
    const f = await fixture();
    const id = (await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, enabled: true, admissionUnavailable: true })))!;
    const application = createApiCampaignCastApplication(pool, { castEditingEnabled: true, castDiscoveryEnabled: true }, {
      resolution: { async resolveDirect() { return { status: "resolved", providerProfileId: f.execution.providerProfileId }; } },
      execution: { async text() { return { id: f.execution.providerProfileId }; } },
      async prepareCastDiscoveryExecution() {
        if (mode === "provider failure") throw new Error("PRIVATE_PROVIDER_DIAGNOSTIC");
        await pool.query("UPDATE turns SET narration='Changed source.' WHERE id=$1", [f.turnIds[0]]);
        return f.execution;
      }
    } as never);
    await expect(application.retryDiscovery(f.scope, id, { expectedCastRevision: 0,
      expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "recovery" }))
      .rejects.toMatchObject({ code: mode === "provider failure" ? "cast_discovery_unavailable" : "cast_revision_conflict" });
    expect((await pool.query("SELECT status,retry_generation FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0])
      .toEqual({ status: "failed", retry_generation: 0 });
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_discovery_retries WHERE job_id=$1", [id])).rows[0].n).toBe(0);
  });
  it("retries character tracking with the campaign's tracking provider and never replaces one that cannot be used", async () => {
    const f = await fixture(), story = f.execution.providerProfileId;
    const tracking = (await pool.query<{ id: string }>(`INSERT INTO provider_profiles(owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES ($1,$2,'openai_compatible','text','http://fixture.invalid','fixture-model') RETURNING id`, [ownerUserId, `Tracking ${randomUUID()}`])).rows[0]!.id;
    const failed = () => withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, enabled: true, admissionUnavailable: true }));
    const prepared: string[] = [];
    // Like the real resolution: a disabled selected profile is answered with the owner's default one.
    const resolveDirect = async (input: { selectedProviderProfileId?: string }) => {
      const usable = input.selectedProviderProfileId && (await pool.query("SELECT 1 FROM provider_profiles WHERE id=$1 AND enabled", [input.selectedProviderProfileId])).rowCount;
      return { status: "resolved", providerProfileId: usable ? input.selectedProviderProfileId! : story };
    };
    const text = async (_scope: unknown, id: string) => ({ id });
    const application = createApiCampaignCastApplication(pool, { castEditingEnabled: true, castDiscoveryEnabled: true }, {
      resolution: { resolveDirect }, execution: { text },
      resolveCastTrackingExecution: createCastTrackingProviderResolver({
        readCampaignTrackingProfileId: async (owner, campaign) => (await pool.query<{ id: string | null }>(
          "SELECT character_tracking_provider_profile_id AS id FROM campaigns WHERE id=$1 AND owner_user_id=$2", [campaign, owner])).rows[0]?.id ?? null,
        resolveDirect, loadTextExecution: async (_owner, id) => ({ id }) as never }),
      async prepareCastDiscoveryExecution({ execution }: { execution: { id: string } }) { prepared.push(execution.id); return f.execution; }
    } as never);
    const retry = (id: string, key: string) => application.retryDiscovery(f.scope, id, { expectedCastRevision: 0,
      expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: key });
    const id = (await failed())!;
    await pool.query("UPDATE campaigns SET character_tracking_provider_profile_id=$2 WHERE id=$1", [f.scope.campaignId, tracking]);
    await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [tracking]);
    await expect(retry(id, "tracking-disabled")).rejects.toMatchObject({ code: "cast_discovery_unavailable" });
    expect(prepared).toEqual([]);
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0].status).toBe("failed");
    await pool.query("UPDATE provider_profiles SET enabled=true WHERE id=$1", [tracking]);
    await retry(id, "tracking-enabled");
    expect(prepared).toEqual([tracking]);
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0].status).toBe("queued");
    await pool.query("UPDATE campaigns SET character_tracking_provider_profile_id=NULL WHERE id=$1", [f.scope.campaignId]);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',diagnostic_code='admission_unavailable',execution_snapshot='{\"unavailable\":true}' WHERE id=$1", [id]);
    await retry(id, "story-provider");
    expect(prepared).toEqual([tracking, story]);
    await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [tracking]);
  });
  it("reprepares failed admission outside the retry transaction through the owner-bound API", async () => {
    const f = await fixture();
    const jobId = (await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, enabled: true, admissionUnavailable: true })))!;
    const single = createDatabasePool(process.env.TEST_DATABASE_URL!, 1);
    let preparations = 0;
    const providers = { resolution: { async resolveDirect(input: unknown) {
      expect(input).toMatchObject({ ownerUserId, providerRole: "text" }); return { status: "resolved", providerProfileId: f.execution.providerProfileId };
    } }, execution: { async text() { return { id: f.execution.providerProfileId }; } },
      async prepareCastDiscoveryExecution() { preparations++; await single.query("SELECT 1"); return f.execution; } };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(single,
      { castEditingEnabled: true, castDiscoveryEnabled: true }, providers as never), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const url = `/api/v1/campaigns/${f.scope.campaignId}/cast/discovery/${jobId}/retry`;
      const payload = { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "retry-http" };
      expect((await app.inject({ method: "POST", url, payload: { ...payload, ownerUserId: randomUUID() } })).statusCode).toBe(422);
      const response = await app.inject({ method: "POST", url, payload }); expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ jobId, retryGeneration: 1 });
      expect((await app.inject({ method: "POST", url, payload })).json()).toEqual(response.json());
      expect(preparations).toBe(1);
      expect((await createCastDiscoveryJobRepository(pool, () => true).claim("http-retry"))?.execution).toEqual(f.execution);
    } finally { await app.close(); await single.end(); }
  });
  it("clears failed turns from the tracking report while keeping them retryable", async () => {
    const f = await fixture(2), jobs = createCastDiscoveryJobRepository(pool, () => true);
    const first = (await f.enqueue(0))!, second = (await f.enqueue(1))!;
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',diagnostic_code='provider_failed' WHERE id=$1", [first]);
    const before = await readCastDiscoveryStatus(pool, f.scope, true);
    expect(before.firstGap).toMatchObject({ turnNumber: 1, status: "failed" });
    const revision = async () => (await pool.query("SELECT workspace_revision FROM campaign_cast_state WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].workspace_revision;
    const priorRevision = await revision();
    expect(await jobs.dismissFailed(f.scope)).toEqual({ dismissed: 1 });
    expect(await jobs.dismissFailed(f.scope)).toEqual({ dismissed: 0 });
    expect(await revision()).not.toEqual(priorRevision);
    const after = await readCastDiscoveryStatus(pool, f.scope, true);
    expect(after.automaticJobs).toMatchObject({ failed: 0, queued: 1 });
    expect(after.firstGap).toMatchObject({ turnNumber: 2, jobId: second });
    const cast = await createPostgresCampaignCastRepository(pool).initialize(f.scope);
    await jobs.retryFailed(f.scope, first, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "retry-dismissed" }, f.execution);
    expect((await readCastDiscoveryStatus(pool, f.scope, true)).firstGap).toMatchObject({ turnNumber: 1, status: "queued" });
  });
  it("preserves completed chunks and parsed output through an explicit retry", async () => {
    const f = await fixture();
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara waits. ".repeat(2000)]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), first = (await jobs.claim("first"))!;
    await jobs.checkpoint(first, emptyOutput); expect(await jobs.publish(first)).toBe("next_chunk");
    const second = (await jobs.claim("second"))!; await jobs.checkpoint(second, emptyOutput);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',lease_token=NULL,lease_owner=NULL,lease_expires_at=NULL WHERE id=$1", [first.id]);
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    await jobs.retryFailed(f.scope, first.id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "retry-publication" });
    const retry = (await jobs.claim("recover"))!;
    expect(retry).toMatchObject({ chunkOrdinal: 1, output: emptyOutput, retryGeneration: 1, attempt: 0, identities: second.identities });
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [first.id])).rows[0].n).toBe(1);
    expect(["next_chunk", "complete"]).toContain(await jobs.publish(retry));
    expect((await pool.query("SELECT count(*)::integer n FROM prepared_text_physical_attempts WHERE logical_reservation->>'jobId'=$1", [first.id])).rows[0].n).toBe(0);
  });
  it("fences disabled, foreign, stale and active-generation retries and requires prepared admission", async () => {
    const f = await fixture(), jobs = createCastDiscoveryJobRepository(pool, () => true);
    const id = (await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[0]!, enabled: true, admissionUnavailable: true })))!;
    const request = { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "retry" };
    await expect(createCastDiscoveryJobRepository(pool, () => false).retryFailed(f.scope, id, request, f.execution)).rejects.toMatchObject({ code: "cast_discovery_disabled" });
    await expect(jobs.retryFailed({ ...f.scope, ownerUserId: randomUUID() }, id, request, f.execution)).rejects.toMatchObject({ code: "cast_not_found" });
    await expect(jobs.retryFailed(f.scope, id, { ...request, expectedCastRevision: 99 }, f.execution)).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(jobs.retryFailed(f.scope, id, request)).rejects.toMatchObject({ code: "cast_discovery_admission_required" });
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    const generation = (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,$4,2,'Continue','queued') RETURNING id`, [ownerUserId, f.scope.campaignId, f.execution.providerProfileId, randomUUID()])).rows[0];
    await expect(jobs.retryFailed(f.scope, id, request, f.execution)).rejects.toMatchObject({ code: "cast_generation_active" });
    await pool.query("UPDATE generation_jobs SET status='failed' WHERE id=$1", [generation.id]);
    expect(await jobs.retryFailed(f.scope, id, request, f.execution)).toEqual({ jobId: id, retryGeneration: 1 });
    const recovered = (await jobs.claim("reprepared"))!; expect(recovered.execution).toEqual(f.execution);
    await pool.query("UPDATE turns SET narration='Changed narration.' WHERE id=$1", [f.turnIds[0]]);
    await expect(jobs.retryFailed(f.scope, id, request, f.execution)).rejects.toMatchObject({ code: "cast_revision_conflict" });
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_discovery_retries WHERE job_id=$1", [id])).rows[0].n).toBe(1);
  });
  it("retries failed discovery idempotently with a fresh paid-call allowance and retains prior accounting", async () => {
    const f = await fixture(); await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), first = (await jobs.claim("first"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: first.id, chunkOrdinal: 0, claimAttempt: first.attempt, leaseToken: first.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 }, request: { body: "{}", payloadHash: "a".repeat(64) } };
    for (const candidateOrdinal of [0, 1]) {
      const attempt = (await accounting.reserve({ ...input, candidateOrdinal }))!;
      expect(await accounting.markDispatched(reservation, attempt.id, input.request.payloadHash)).not.toBeNull();
    }
    await jobs.fail(first, "provider_failed");
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE id=$1", [first.id]);
    const second = (await jobs.claim("second"))!; await jobs.fail(second, "provider_failed");
    const request = { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "explicit-retry" };
    const results = await Promise.all([jobs.retryFailed(f.scope, first.id, request), jobs.retryFailed(f.scope, first.id, request)]);
    expect(results[0]).toEqual({ jobId: first.id, retryGeneration: 1 }); expect(results[1]).toEqual(results[0]);
    const retried = (await jobs.claim("user-retry"))!;
    expect(retried).toMatchObject({ id: first.id, attempt: 1, chunkOrdinal: 0, retryGeneration: 1 });
    expect(await jobs.retryFailed(f.scope, first.id, request)).toEqual(results[0]);
    const nextReservation = { ...reservation, retryGeneration: 1, claimAttempt: retried.attempt, leaseToken: retried.leaseToken };
    const paid = (await accounting.reserve({ ...input, logicalReservation: nextReservation }))!;
    expect(paid).not.toBeNull();
    expect(await accounting.markDispatched(nextReservation, paid.id, input.request.payloadHash)).not.toBeNull();
    const secondPaid = (await accounting.reserve({ ...input, logicalReservation: nextReservation, candidateOrdinal: 1 }))!;
    expect(await accounting.markDispatched(nextReservation, secondPaid.id, input.request.payloadHash)).not.toBeNull();
    expect(await accounting.reserve({ ...input, logicalReservation: nextReservation, candidateOrdinal: 2 })).toBeNull();
    expect(await accounting.reserve(input)).toBeNull();
    expect((await pool.query("SELECT count(*)::integer n FROM prepared_text_physical_attempts WHERE logical_reservation->>'jobId'=$1 AND dispatched_at IS NOT NULL", [first.id])).rows[0].n).toBe(4);
    await expect(jobs.retryFailed(f.scope, first.id, { ...request, expectedCastRevision: 99 })).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
    const migration = await readFile(resolve(historicalMigrations, "0108_campaign_cast_discovery_retry.sql"), "utf8");
    await expect(withTransaction(pool, (client) => client.query(migration.split("-- Down Migration")[1]!))).rejects.toThrow(/Retain cast retry generations/);
  });
  it("captures pinned playable identities with fiction hints and preserves their world provenance", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({
      playableCharacters: [{ id: "mara-playable", name: "Mara", characterText: "Mara has blue eyes.",
        profile: { identity: { aliases: ["Watcher"] }, appearance: { eyes: "blue eyes" }, story: { role: "gatekeeper" }, secretExtension: "PRIVATE_MARKER" },
        rpgStats: [{ name: "Strength", value: 20 }], source: { private: "PRIVATE_MARKER" } }],
      entities: [{ id: "iven", kind: "npc", name: "Iven", description: "Iven is a ferryman." }]
    })]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("world"))!;
    expect(job.identities.worldCharacters).toContainEqual(expect.objectContaining({ entityId: "mara-playable", name: "Mara", aliases: ["Watcher"], identityHints: expect.arrayContaining(["blue eyes"]) }));
    expect(job.identities.worldCharacters).toContainEqual(expect.objectContaining({ entityId: "iven", identityHints: ["Iven is a ferryman."] }));
    expect(JSON.stringify(job.identities)).not.toContain("PRIVATE_MARKER");
    expect(JSON.stringify(job.identities)).not.toContain("Strength");
    const workspaceRevision = async () => (await pool.query("SELECT workspace_revision FROM campaign_cast_state WHERE campaign_id=$1", [f.scope.campaignId])).rows[0]?.workspace_revision ?? null;
    const beforeCheckpoint = await workspaceRevision();
    await jobs.checkpoint(job, proposal());
    // Lease and checkpoint housekeeping must not make open workspaces reload.
    expect(await workspaceRevision()).toBe(beforeCheckpoint);
    expect(await jobs.publish(job)).toBe("complete");
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.find((person) => person.name === "Mara")?.origin)
      .toEqual({ kind: "world", worldVersionId: f.versionId, entityId: "mara-playable" });
  });
  describe("a reply cut off at the output limit", () => {
    const sentence = "Mara waits by the old bridge and watches the water. ";
    const jobRow = async (id: string) => (await pool.query("SELECT status,diagnostic_code,chunk_ordinal,attempt,jsonb_array_length(chunks) AS chunks FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0];
    async function started(narration: string) {
      const f = await fixture();
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
      await f.enqueue();
      const jobs = createCastDiscoveryJobRepository(pool, () => true);
      return { f, jobs, first: (await jobs.claim("limit"))! };
    }
    const twoParagraphs = `${sentence.repeat(12)}\n\n${sentence.repeat(12)}`;
    it("divides the part, then gives the first half one attempt and the second half two", async () => {
      const { jobs, first } = await started(twoParagraphs);
      expect(await jobs.fail(first, "output_limit")).toBe(true);
      expect(await jobRow(first.id)).toEqual({ status: "queued", diagnostic_code: null, chunk_ordinal: 0, attempt: 1, chunks: 2 });
      const half = (await jobs.claim("half"))!;
      expect(half).toMatchObject({ id: first.id, chunkOrdinal: 0, chunkCount: 2, attempt: 2 });
      expect(half.source.paragraphs.map((paragraph) => paragraph.id)).toEqual(["p1"]);
      await jobs.checkpoint(half, emptyOutput);
      expect(await jobs.publish(half)).toBe("next_chunk");
      const rest = (await jobs.claim("rest"))!;
      expect(rest).toMatchObject({ chunkOrdinal: 1, attempt: 1 });
      expect(rest.source.paragraphs.map((paragraph) => paragraph.id)).toEqual(["p2"]);
    });
    it("fails the turn when the first half is cut off again, and Retry keeps the parts and receipts", async () => {
      const { f, jobs, first } = await started(`${sentence.repeat(40)}\n\n${sentence.repeat(40)}`);
      await jobs.fail(first, "output_limit");
      await jobs.fail((await jobs.claim("half"))!, "output_limit");
      expect(await jobRow(first.id)).toMatchObject({ status: "failed", diagnostic_code: "output_limit", chunks: 2 });
      const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
      await jobs.retryFailed(f.scope, first.id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "retry-split" });
      const retried = (await jobs.claim("retried"))!;
      expect(retried).toMatchObject({ chunkOrdinal: 0, chunkCount: 2, attempt: 1, retryGeneration: 1 });
      await jobs.fail(retried, "output_limit");
      const quarter = (await jobs.claim("quarter"))!;
      expect(quarter).toMatchObject({ chunkOrdinal: 0, chunkCount: 3 });
      expect(quarter.source.paragraphs.map((paragraph) => paragraph.id)).toEqual(["p1.s1"]);
      await jobs.checkpoint(quarter, emptyOutput);
      await jobs.publish(quarter);
      await jobs.fail((await jobs.claim("second-quarter"))!, "provider_failed");
      await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed' WHERE id=$1", [first.id]);
      const later = await createPostgresCampaignCastRepository(pool).current(f.scope);
      await jobs.retryFailed(f.scope, first.id, { expectedCastRevision: later.revision, expectedBoundary: later.boundary, idempotencyKey: "retry-again" });
      expect(await jobRow(first.id)).toMatchObject({ chunk_ordinal: 1, chunks: 3 });
      expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [first.id])).rows[0].n).toBe(1);
    });
    it("fails at once when the part is too small to divide", async () => {
      const { jobs, first } = await started("Mara waits.");
      await jobs.fail(first, "output_limit");
      expect(await jobRow(first.id)).toMatchObject({ status: "failed", diagnostic_code: "output_limit", chunks: 1 });
    });
    it("fails at once when the turn already holds 32 parts", async () => {
      const { jobs, first } = await started(Array.from({ length: 32 }, () => sentence.repeat(225)).join("\n\n"));
      expect(first.chunkCount).toBe(32);
      await jobs.fail(first, "output_limit");
      expect(await jobRow(first.id)).toMatchObject({ status: "failed", diagnostic_code: "output_limit", chunks: 32 });
    });
    it("still waits and repeats the request after another failure", async () => {
      const { jobs, first } = await started(twoParagraphs);
      await jobs.fail(first, "provider_failed");
      expect(await jobRow(first.id)).toMatchObject({ status: "retry_wait", diagnostic_code: "provider_failed", chunks: 1 });
    });
  });
  it("stops actual fallback dispatch after two calls while allowing the next source chunk", async () => {
    const f = await fixture();
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara waits by the bridge. ".repeat(900)]);
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), first = (await jobs.claim("routes"))!;
    const attempts = createPostgresPreparedTextAttemptRepository(pool);
    let calls = 0;
    const execute = (job: typeof first) => executePresetRoutes({
      candidates: [0, 1, 2].map((ordinal) => ({ modelId: `fixture-${ordinal}`, providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 })),
      planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      logicalReservation: { kind: "cast_discovery", ownerUserId, jobId: job.id, chunkOrdinal: job.chunkOrdinal, claimAttempt: job.attempt, leaseToken: job.leaseToken },
      attempts, prepareCandidate: () => ({ body: "{}", payloadHash: "a".repeat(64) }),
      invoke: async () => { calls++; throw { routeFailureReason: "provider_unavailable", providerFailure: {
        version: 1, source: "http_error", observedAt: "2026-10-03T12:00:00.000Z", httpStatus: 503,
        upstreamStatus: null, reason: "provider_unavailable", limitSource: "unknown", upstreamCode: null,
        providerName: null, retryAfterMs: null, retryAt: null, rateLimit: null,
        successfulResponseStarted: false, emittedOutput: false, metadataStatus: "absent"
      } }; },
      totalDeadlineMs: 30000, sleep: async () => undefined
    });
    await expect(execute(first)).rejects.toMatchObject({ code: "prepared_route_lease_lost" });
    expect(calls).toBe(2);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const retry = (await jobs.claim("retry"))!;
    await expect(execute(retry)).rejects.toMatchObject({ code: "prepared_route_lease_lost" });
    expect(calls).toBe(2);
    // Publishing an already obtained checkpoint is unpaid and must remain recoverable.
    await jobs.checkpoint(retry, emptyOutput);
    expect(await jobs.publish(retry)).toBe("next_chunk");
    const next = (await jobs.claim("next"))!;
    expect(next.chunkOrdinal).toBe(1);
    await expect(execute(next)).rejects.toMatchObject({ code: "prepared_route_lease_lost" });
    expect(calls).toBe(4);
    expect((await pool.query("SELECT chunk, count(*)::integer n FROM (SELECT logical_reservation->>'chunkOrdinal' chunk FROM prepared_text_physical_attempts WHERE logical_reservation->>'jobId'=$1 AND dispatched_at IS NOT NULL AND status='completed') attempts GROUP BY chunk ORDER BY chunk", [first.id])).rows)
      .toEqual([{ chunk: "0", n: 2 }, { chunk: "1", n: 2 }]);
  });
  it("shares a two-dispatch chunk budget across fallback candidates and reclaimed logical attempts", async () => {
    const f = await fixture(); await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), first = (await jobs.claim("first"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: first.id, chunkOrdinal: 0, claimAttempt: first.attempt, leaseToken: first.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 },
      request: { body: "{}", payloadHash: "a".repeat(64) } };
    const reserved = await Promise.all([0, 1, 2].map((candidateOrdinal) => accounting.reserve({ ...input, candidateOrdinal })));
    expect(reserved.every(Boolean)).toBe(true);
    const dispatched = await Promise.all(reserved.map((attempt) => accounting.markDispatched(reservation, attempt!.id, input.request.payloadHash)));
    expect(dispatched.filter(Boolean)).toHaveLength(2);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const retry = (await jobs.claim("retry"))!;
    expect(retry.attempt).toBe(2);
    const nextReservation = { ...reservation, claimAttempt: retry.attempt, leaseToken: retry.leaseToken };
    expect(await accounting.reserve({ ...input, logicalReservation: nextReservation })).toBeNull();
    expect((await pool.query("SELECT count(*)::integer n FROM prepared_text_physical_attempts WHERE logical_reservation->>'jobId'=$1 AND dispatched_at IS NOT NULL", [first.id])).rows[0].n).toBe(2);
  });
  it("records an automatically confirmed identity even when no profile fact changes", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await pool.query("UPDATE campaigns SET active_turn_number=0 WHERE id=$1", [f.scope.campaignId]);
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 },
      idempotencyKey: "existing", name: "Mara", aliases: [], profile: { "appearance.description": "blue eyes" } });
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("mention"))!;
    const candidate = proposal().characters[0]!;
    await jobs.checkpoint(job, { version: 1, characters: [{ ...candidate, existingCharacterId: person.character.id, observations: [] }] });
    expect(await jobs.publish(job)).toBe("complete");
    expect((await editor.current(f.scope)).characters.find((p) => p.id === person.character.id))
      .toMatchObject({ firstObservedTurn: 0, lastObservedTurn: 1, profile: { "appearance.description": "blue eyes" } });
  });
  it("lists and resolves pending identities through the owner-bound HTTP API", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "existing", name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("http"))!;
    await jobs.checkpoint(job, proposal()); await jobs.publish(job);
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createCampaignCastApplication(editor), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const base = `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates`;
      const response = await app.inject({ method: "GET", url: base }); expect(response.statusCode).toBe(200);
      const pending = response.json(), url = `${base}/${pending.candidates[0].id}/resolve`;
      const payload = { expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: "http-resolve", action: "create" };
      expect((await app.inject({ method: "POST", url, payload: { ...payload, ownerUserId: randomUUID() } })).statusCode).toBe(422);
      const resolved = await app.inject({ method: "POST", url, payload }); expect(resolved.statusCode).toBe(200);
      expect(resolved.json().character.name).toBe("Mara");
      expect((await app.inject({ method: "POST", url, payload })).json()).toEqual(resolved.json());
      expect((await app.inject({ method: "GET", url: base })).json().candidates).toEqual([]);
    } finally { await app.close(); }
  });
  it.each(["attach", "create"] as const)("resolves a held identity by explicit %s with a replayable receipt and portable evidence", async (action) => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const existing = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "existing", name: "Mara", aliases: [], profile: { "appearance.description": "green eyes" } });
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("held"))!;
    await jobs.checkpoint(job, proposal()); await jobs.publish(job);
    const pending = await editor.candidates(f.scope, {});
    expect(pending.candidates).toHaveLength(1);
    const candidateId = pending.candidates[0]!.id;
    const request = { expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: "resolve-one",
      ...(action === "attach" ? { action, characterId: existing.character.id } : { action }) };
    const resolved = await editor.resolveCandidate(f.scope, candidateId, request);
    expect(resolved.character.id === existing.character.id).toBe(action === "attach");
    expect(resolved.character.profile["appearance.description"]).toBe(action === "attach" ? "green eyes" : "blue eyes");
    expect(await editor.resolveCandidate(f.scope, candidateId, request)).toEqual(resolved);
    expect((await editor.candidates(f.scope, {})).candidates).toEqual([]);
    await expect(editor.resolveCandidate(f.scope, candidateId, { ...request, expectedCastRevision: 999 })).rejects.toMatchObject({ code: "cast_idempotency_conflict" });
    const archive = await withTransaction(pool, (client) => exportCampaignCast(client, f.scope));
    expect(archive?.events.some((event) => event.commands.some((item) => item.command.kind === "mention"))).toBe(true);
    expect((await editor.detail(f.scope, resolved.character.id)).identityEvents.some((event) => event.evidence.kind === "turn")).toBe(true);
    expect((await pool.query("SELECT count(*)::integer n FROM campaign_cast_observations WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(1);
  });
  it("preserves source-backed identity mentions through export and scoped import without inventing profile facts", async () => {
    const f = await fixture(2), destination = await fixture(2, false);
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await pool.query("UPDATE campaigns SET active_turn_number=0 WHERE id=$1", [f.scope.campaignId]);
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 0, timelineRevision: 0 },
      idempotencyKey: "manual", name: "Mara Reed", aliases: [], profile: {} });
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.scope.campaignId]);
    await f.enqueue(1);
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("mention"))!;
    const evidence = { kind: "turn" as const, turnId: job.source.turnId, turnNumber: 2, narrationRevision: 0,
      sourceHash: job.source.sourceHash, paragraphId: "p1", quote: "Mara has blue eyes." };
    await editor.applyBatch(f.scope, { boundary: { turnNumber: 2, timelineRevision: 0 }, idempotencyKey: "reviewed-mention",
      commands: [{ kind: "mention", characterId: person.character.id, evidence }] });
    const archive = await withTransaction(pool, (client) => exportCampaignCast(client, f.scope));
    expect(archive?.events.some((event) => event.commands.some((item) => item.command.kind === "mention"))).toBe(true);
    await withTransaction(pool, (client) => importCampaignCast(client, destination.scope, archive,
      { turns: new Map(f.turnIds.map((id, index) => [id, destination.turnIds[index]!])), worlds: new Map() }));
    const imported = (await editor.current(destination.scope)).characters.find((p) => p.name === "Mara Reed")!;
    expect(imported).toMatchObject({ profile: {}, firstObservedTurn: 0, lastObservedTurn: 2 });
    expect(imported.id).not.toBe(person.character.id);
    const source = (await pool.query("SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 ORDER BY sequence DESC LIMIT 1", [destination.scope.campaignId])).rows[0].payload[0].command.evidence;
    expect(source.turnId).toBe(destination.turnIds[1]);
    await pool.query("UPDATE turns SET narration='Iven waits.' WHERE id=$1", [destination.turnIds[1]]);
    expect((await editor.current(destination.scope)).characters.find((p) => p.id === imported.id)?.lastObservedTurn).toBe(0);
    await pool.query("DELETE FROM turns WHERE id=$1", [f.turnIds[1]]);
    const replacementId = randomUUID();
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,'Iven waits.')", [replacementId, ownerUserId, f.scope.campaignId]);
    const replacedArchive = await withTransaction(pool, (client) => exportCampaignCast(client, f.scope));
    const afterReplacement = await fixture(2, false);
    await withTransaction(pool, (client) => importCampaignCast(client, afterReplacement.scope, replacedArchive,
      { turns: new Map([[f.turnIds[0]!, afterReplacement.turnIds[0]!], [replacementId, afterReplacement.turnIds[1]!]]), worlds: new Map() }));
    expect((await editor.current(afterReplacement.scope)).characters.find((p) => p.name === "Mara Reed"))
      .toMatchObject({ firstObservedTurn: 0, lastObservedTurn: 0, profile: {} });
  });
  it("reads mixed rollback candidates and holds newer fields through identity and detail review", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    // An existing same-name character holds the published identity for review instead of applying it.
    await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "rollback-existing", name: "Mara", aliases: [], profile: {} });
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("rollback-reader"))!;
    await jobs.checkpoint(job, castDiscoveryOutputSchema.parse(proposal())); await jobs.publish(job);
    const original = (await editor.candidates(f.scope, {})).candidates[0]!;
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      SELECT owner_user_id,campaign_id,job_id,chunk_ordinal,'rollback-newer',source,
        jsonb_set(proposal, '{observations,0,field}', to_jsonb('state.status'::text)),reason
      FROM campaign_cast_discovery_candidates WHERE id=$1`, [original.id]);
    const page = await editor.candidates(f.scope, { view: "review" });
    expect(page.candidates).toHaveLength(2);
    const newer = page.candidates.find(item => item.proposal.observations[0]?.field === "state.status")!;
    expect(newer.reviewDetails?.[0]?.observation.field).toBe("state.status");
    const saved = await editor.resolveCandidate(f.scope, newer.id, { action: "create", expectedCastRevision: page.revision,
      expectedBoundary: page.boundary, idempotencyKey: "rollback-create" });
    expect(saved.pendingObservations).toEqual([{ index: 0, reason: "unsupported_field" }]);
    expect(saved.observationIds).toEqual([]);
    const detail = (await editor.candidates(f.scope, { view: "review" })).candidates.find(item => item.id === newer.id)!.details![0]!;
    expect(detail).toMatchObject({ field: "state.status", allowedActions: ["dismiss"], canAcceptObservation: false, acceptDisabledReason: "source_not_eligible" });
    const request = { expectedCastRevision: saved.revision, expectedBoundary: saved.boundary, expectedCharacterRevision: saved.character.revision,
      sourceHash: detail.sourceHash, observationIndex: 0, idempotencyKey: "rollback-detail" };
    await expect(editor.resolveDetail!(f.scope, newer.id, { ...request, action: "confirm" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    await expect(editor.resolveDetail!(f.scope, newer.id, { ...request, action: "accept" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect((await editor.resolveDetail!(f.scope, newer.id, { ...request, action: "dismiss" })).disposition).toBe("dismiss");
  });
  it("allows dismissal of a newer fixed appearance field on a seeded character", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { appearance: { eyes: "blue eyes" } } }
    ] })]);
    const preview = await editor.fromWorldPreview!(f.scope, { characterId: "mara" });
    const seeded = await editor.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-rollback", previewFingerprint: preview.previewFingerprint });
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("seed-rollback"))!;
    await jobs.checkpoint(job, castDiscoveryOutputSchema.parse(proposal())); await jobs.publish(job);
    const original = (await editor.candidates(f.scope, {})).candidates[0]!;
    await pool.query(`UPDATE campaign_cast_discovery_candidates SET proposal=jsonb_set(proposal, '{observations,0,field}', to_jsonb('appearance.eyes'::text)) WHERE id=$1`, [original.id]);
    const page = await editor.candidates(f.scope, {});
    const saved = await editor.resolveCandidate(f.scope, original.id, { action: "attach", characterId: seeded.character.id,
      expectedCastRevision: page.revision, expectedBoundary: page.boundary, idempotencyKey: "attach-rollback" });
    const detail = (await editor.candidates(f.scope, { view: "review" })).candidates.find(item => item.id === original.id)!.details![0]!;
    expect(detail).toMatchObject({ allowedActions: ["dismiss"], acceptDisabledReason: "source_not_eligible" });
    expect((await editor.workspaceRead!(f.scope)).status.counts.details).toBe(1);
    const dismissed = await editor.resolveDetail!(f.scope, original.id, { action: "dismiss", expectedCastRevision: saved.revision,
      expectedBoundary: saved.boundary, expectedCharacterRevision: saved.character.revision, sourceHash: detail.sourceHash,
      observationIndex: 0, idempotencyKey: "dismiss-seeded-rollback" });
    expect(dismissed.disposition).toBe("dismiss");
  });
  it.each([
    { action: "create" as const, allDisputed: false }, { action: "attach" as const, allDisputed: false },
    { action: "create" as const, allDisputed: true }
  ])("saves $action identity while retaining disputed details (all disputed=$allDisputed)", async ({ action, allDisputed }) => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const narration = `Mara has blue eyes.${allDisputed ? ' "Welcome," she says.' : ''}\n\nMara says, "Mara is the gatekeeper."`;
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const target = action === "attach" ? await editor.create(f.scope, { expectedCastRevision: 0,
      expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "target", name: "Mara", aliases: [], profile: {} }) : null;
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("disputed-details"))!;
    const output = castDiscoveryOutputSchema.parse(proposal());
    output.characters[0]!.observations.push({ field: "story.role", value: "the gatekeeper", mode: "fact", speakerCharacterId: null,
      paragraphId: "p2", quote: 'Mara says, "Mara is the gatekeeper."' });
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const pending = await editor.candidates(f.scope, {}), candidate = pending.candidates[0]!;
    const request = { action, ...(target ? { characterId: target.character.id } : {}), expectedCastRevision: pending.revision,
      expectedBoundary: pending.boundary, idempotencyKey: "save-identity" };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: true, castDiscoveryEnabled: true }), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const url = `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates/${candidate.id}/resolve`;
      const response = await app.inject({ method: "POST", url, payload: request });
      expect(response.statusCode).toBe(200);
      const saved = response.json();
      expect(saved.character.profile).toEqual(allDisputed ? {} : { "appearance.description": "blue eyes" });
      expect(saved.pendingObservations).toEqual(allDisputed
        ? [{ index: 0, reason: "claim_not_fact" }, { index: 1, reason: "claim_not_fact" }]
        : [{ index: 1, reason: "claim_not_fact" }]);
      expect(saved.observationIds).toHaveLength(allDisputed ? 0 : 1);
      expect((await app.inject({ method: "POST", url, payload: request })).json()).toEqual(saved);
      expect((await app.inject({ method: "POST", url, payload: { ...request, idempotencyKey: "duplicate" } })).statusCode).toBe(409);
      const remaining = await editor.candidates(f.scope, {});
      expect((await editor.candidates(f.scope, { view: "matches" })).candidates).toEqual([]);
      expect(remaining.candidates[0]).toMatchObject({ id: candidate.id, resolvedCharacterId: saved.character.id,
        proposal: { observations: allDisputed ? output.characters[0]!.observations : [output.characters[0]!.observations[1]] } });
      expect((await editor.current(f.scope)).characters.filter(person => person.name === "Mara")).toHaveLength(1);
      const row = (await pool.query("SELECT status,proposal FROM campaign_cast_discovery_candidates WHERE id=$1", [candidate.id])).rows[0];
      expect(row).toEqual({ status: "pending", proposal: output.characters[0] });
      const listed = await app.inject({ method: "GET", url: `/api/v1/campaigns/${f.scope.campaignId}/cast` });
      expect(listed.statusCode).toBe(200);
      expect(listed.json().attention).toContainEqual({ characterId: saved.character.id, review: true, conflict: false,
        reviewCount: allDisputed ? 2 : 1, conflictCount: 0 });
      const detailInbox = await editor.candidates(f.scope, { view: "details" });
      const detail = detailInbox.candidates[0]!.details!.find(item => item.observationIndex === 1)!;
      expect(detail).toMatchObject({ field: "story.role", value: "the gatekeeper", observationIndex: 1, allowedActions: ["dismiss", "confirm"] });
      expect(detail).not.toHaveProperty("canAcceptObservation");
      expect((await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details![0]!.canAcceptObservation).toBe(false);
      const detailUrl = `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates/${candidate.id}/details/resolve`;
      const decision = { action: action === "attach" ? "dismiss" : "confirm", ...(action === "create" ? { confirmedValue: "" } : {}),
        expectedCastRevision: saved.revision, expectedBoundary: saved.boundary, expectedCharacterRevision: saved.character.revision,
        sourceHash: detail.sourceHash, observationIndex: 1, idempotencyKey: "review-detail" };
      expect((await app.inject({ method: "POST", url: detailUrl, payload: { ...decision, action: "confirm", confirmedValue: "roll 1d20" } })).statusCode).toBe(422);
      const decided = await app.inject({ method: "POST", url: detailUrl, payload: decision });
      expect(decided.statusCode).toBe(200);
      expect(decided.json().character.profile["story.role"]).toBe(action === "create" ? "" : undefined);
      expect((await app.inject({ method: "POST", url: detailUrl, payload: decision })).json()).toEqual(decided.json());
      if (action === "attach") {
        await pool.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
          SELECT owner_user_id,campaign_id,job_id,chunk_ordinal,'duplicate-rescan',source,proposal,reason,resolution_receipt
          FROM campaign_cast_discovery_candidates WHERE id=$1`, [candidate.id]);
        const diagnostics = (await editor.workspaceRead!(f.scope, true)).status.reviewDecisions;
        expect(diagnostics).toMatchObject({ confirmed: 0, dismissed: 1 });
        expect((await editor.candidates(f.scope, { view: "details" })).candidates).toEqual([]);
        await pool.query(`UPDATE campaign_cast_discovery_candidates SET proposal=jsonb_set(proposal,'{observations,1,value}',to_jsonb('another role'::text))
          WHERE campaign_id=$1 AND local_key='duplicate-rescan'`, [f.scope.campaignId]);
        expect((await editor.candidates(f.scope, { view: "details" })).candidates[0]?.details?.[0]?.value).toBe("another role");
        await pool.query("DELETE FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND local_key='duplicate-rescan'", [f.scope.campaignId]);
      }
      const afterDetails = await editor.candidates(f.scope, { view: "details" });
      expect(afterDetails.candidates.flatMap(item => item.details ?? []).map(item => item.observationIndex)).toEqual(allDisputed ? [0] : []);

    } finally { await app.close(); }
  });
  for (const action of ["attach", "create"] as const) it.each(["self-alias", "second-person"])(`${action} resolves reviewed %s evidence without changing the existing target`, async mode => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const name = mode === "self-alias" ? "714" : "Mara Reed";
    const narration = mode === "self-alias" ? "714 has blue eyes." : "You have blue eyes.";
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const target = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "existing-target", name, aliases: ["The Guide"], profile: { "story.role": "guide" } });
    const output = castDiscoveryOutputSchema.parse(proposal());
    Object.assign(output.characters[0]!, { name, aliases: mode === "self-alias" ? [name] : [],
      identityEvidence: [{ paragraphId: "p1", quote: narration }] });
    output.characters[0]!.observations[0]!.quote = narration;
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("attach-regression"))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const pending = await editor.candidates(f.scope, {}), id = pending.candidates[0]!.id;
    const request = { action, ...(action === "attach" ? { characterId: target.character.id } : {}), expectedCastRevision: pending.revision,
      expectedBoundary: pending.boundary, idempotencyKey: "confirmed-attachment" };
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: true, castDiscoveryEnabled: true }), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const url = `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates/${id}/resolve`;
      const response = await app.inject({ method: "POST", url, payload: request });
      expect(response.statusCode).toBe(200);
      const saved = response.json();
      if (action === "attach") expect(saved.character).toMatchObject({ id: target.character.id, name, aliases: ["The Guide"], profile: { "story.role": "guide" } });
      else {
        expect(saved.character.id).not.toBe(target.character.id);
        expect(saved.character).toMatchObject({ name, aliases: [], origin: { kind: "discovered" } });
        expect((await editor.detail(f.scope, target.character.id)).character).toMatchObject(target.character);
      }
      expect(saved.observationIds).toHaveLength(mode === "self-alias" ? 1 : 0);
      expect(saved.pendingObservations).toHaveLength(mode === "self-alias" ? 0 : 1);
      expect((await app.inject({ method: "POST", url, payload: request })).json()).toEqual(saved);
      expect((await editor.candidates(f.scope, { view: "matches" })).candidates).toEqual([]);
      expect((await editor.current(f.scope)).characters.filter(person => person.name === name)).toHaveLength(action === "attach" ? 1 : 2);
      if (mode === "second-person") {
        const details = await editor.candidates(f.scope, { view: "review" });
        const detail = details.candidates[0]!.details![0]!;
        expect(detail.canAcceptObservation).toBe(true);
        const review = { action: "accept", expectedCastRevision: saved.revision, expectedBoundary: saved.boundary,
          expectedCharacterRevision: saved.character.revision, observationIndex: detail.observationIndex,
          sourceHash: detail.sourceHash, idempotencyKey: "accept-pronoun" };
        const detailUrl = `/api/v1/campaigns/${f.scope.campaignId}/cast/candidates/${id}/details/resolve`;
        const accepted = await app.inject({ method: "POST", url: detailUrl, payload: review });
        expect(accepted.statusCode).toBe(200);
        expect(accepted.json().character.profile["appearance.description"]).toBe("blue eyes");
        expect((await app.inject({ method: "POST", url: detailUrl, payload: review })).json()).toEqual(accepted.json());
        const castDetail = await editor.detail(f.scope, saved.character.id);
        expect(castDetail.overrides.find(item => item.field === "appearance.description")).toBeUndefined();
        expect(castDetail.observations).toContainEqual(expect.objectContaining({ value: "blue eyes", mode: "fact",
          evidence: expect.objectContaining({ kind: "turn", turnNumber: 1, quote: narration, sourceHash: detail.sourceHash }) }));
      }
    } finally { await app.close(); }
  });
  async function protagonistReview(field: string, value: string, narration: string, key: string) {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    const output = castDiscoveryOutputSchema.parse(proposal());
    Object.assign(output.characters[0]!, { name: "Mara", aliases: [], identityEvidence: [{ paragraphId: "p1", quote: narration }],
      observations: [{ field, value, mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: narration }] });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim(key))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const inbox = await editor.candidates(f.scope, {}), id = inbox.candidates[0]!.id;
    const saved = await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: protagonist.id,
      expectedCastRevision: inbox.revision, expectedBoundary: inbox.boundary, idempotencyKey: `${key}-identity` });
    const detail = (await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details![0]!;
    const request = { expectedCastRevision: saved.revision, expectedBoundary: saved.boundary,
      expectedCharacterRevision: saved.character.revision, observationIndex: detail.observationIndex, sourceHash: detail.sourceHash,
      idempotencyKey: `${key}-detail` };
    return { f, editor, protagonist, id, detail, request };
  }
  it("accepts a Starting Character review item as an observation, for a stable field", async () => {
    const t = await protagonistReview("appearance.description", "blue eyes", "You have blue eyes.", "protagonist-accept");
    expect(t.detail.allowedActions).toContain("accept");
    const result = await t.editor.resolveDetail!(t.f.scope, t.id, { ...t.request, action: "accept" });
    expect(result.disposition).toBe("accept");
    const detail = await t.editor.detail(t.f.scope, t.protagonist.id);
    expect(detail.observations.filter(item => item.field === "appearance.description" && item.value === "blue eyes")).toHaveLength(1);
    expect(detail.overrides).toEqual([]);
  });
  it("confirms a Starting Character situation review item as a State Edit", async () => {
    const t = await protagonistReview("state.location", "the harbor", "You stand at the harbor.", "protagonist-confirm");
    expect(t.detail.allowedActions).toContain("confirm");
    const result = await t.editor.resolveDetail!(t.f.scope, t.id, { ...t.request, action: "confirm" });
    expect(result.disposition).toBe("confirm");
    const after = await t.editor.detail(t.f.scope, t.protagonist.id);
    expect(after.character.profile["state.location"]).toBe("the harbor");
    expect(after.character.fieldSources?.["state.location"]).toBe("override");
  });
  it("answers a stable-field confirm on the Starting Character over HTTP with 422 cast_starting_character_fixed", async () => {
    const t = await protagonistReview("appearance.description", "blue eyes", "You have blue eyes.", "protagonist-confirm-http");
    const before = await t.editor.detail(t.f.scope, t.protagonist.id);
    const app = Fastify();
    await app.register(registerCampaignCastRoutes, { application: createApiCampaignCastApplication(pool,
      { castEditingEnabled: true, castDiscoveryEnabled: true }), enabled: true, resolveOwner: async () => ({ ownerUserId }) });
    try {
      const response = await app.inject({ method: "POST", url: `/api/v1/campaigns/${t.f.scope.campaignId}/cast/candidates/${t.id}/details/resolve`,
        payload: { ...t.request, action: "confirm" } });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ code: "cast_starting_character_fixed" });
    } finally { await app.close(); }
    const after = await t.editor.detail(t.f.scope, t.protagonist.id);
    expect(after.overrides).toEqual(before.overrides);
    expect(after.observations).toEqual(before.observations);
  });
  it("allows dismissing protagonist detail without granting cast authority over the protagonist", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const narration = "You have blue eyes.";
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    const output = castDiscoveryOutputSchema.parse(proposal());
    Object.assign(output.characters[0]!, { name: "Mara", aliases: [], identityEvidence: [{ paragraphId: "p1", quote: narration }],
      observations: [{ field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null,
        paragraphId: "p1", quote: narration }] });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("protagonist-review"))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const inbox = await editor.candidates(f.scope, {}), id = inbox.candidates[0]!.id;
    const saved = await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: protagonist.id,
      expectedCastRevision: inbox.revision, expectedBoundary: inbox.boundary, idempotencyKey: "protagonist-identity" });
    const detail = (await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details![0]!;
    expect(detail.canAcceptObservation).toBe(true);
    expect(detail.allowedActions).not.toContain("confirm");
    const request = { expectedCastRevision: saved.revision, expectedBoundary: saved.boundary,
      expectedCharacterRevision: saved.character.revision, observationIndex: detail.observationIndex, sourceHash: detail.sourceHash,
      idempotencyKey: "protagonist-detail" };
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "confirm" })).rejects.toMatchObject({ code: "cast_starting_character_fixed" });
    const before = await editor.detail(f.scope, protagonist.id);
    const result = await editor.resolveDetail!(f.scope, id, { ...request, action: "dismiss" });
    const after = await editor.detail(f.scope, protagonist.id);
    expect(result.disposition).toBe("dismiss");
    expect(after.character).toEqual(before.character);
    expect(after.observations).toEqual(before.observations);
    expect(after.overrides).toEqual(before.overrides);
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toEqual([]);
  });
  async function publishLastingChange(f: Awaited<ReturnType<typeof fixture>>, characterId: string, name: string, narration: string, observations: Array<{ field: string; value: string; quote: string }>,
    options: { turn?: number; identityPolicy?: "strict" | "unique_name" } = {}) {
    const turn = options.turn ?? 0;
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[turn], narration]);
    const output = castDiscoveryOutputSchema.parse({ version: 1, characters: [{ localKey: "lasting", name, aliases: [], existingCharacterId: characterId,
      identityEvidence: [{ paragraphId: "p1", quote: observations[0]!.quote }],
      observations: observations.map(item => ({ ...item, mode: "fact", speakerCharacterId: null, paragraphId: "p1" })) }] });
    await f.enqueue(turn); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("lasting-change"))!;
    job.output = output;
    job.execution.admission = { castPresetsEnabled: true, identityPolicy: options.identityPolicy ?? "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, true));
    return job;
  }
  it("a discovery result for the Starting Character stores state.location as an Observation and story.background as a pending profile_edit_proposal detail", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { background: "Raised on a farm" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    const who = protagonist.name, narration = `${who} stands at the garden. ${who} was born a noble.`;
    await publishLastingChange(f, protagonist.id, who, narration, [
      { field: "state.location", value: "the garden", quote: `${who} stands at the garden.` },
      { field: "story.background", value: "born a noble", quote: `${who} was born a noble.` }]);
    const detail = await editor.detail(f.scope, protagonist.id);
    expect(detail.observations.map(item => [item.field, item.value])).toEqual([["state.location", "the garden"]]);
    const row = (await pool.query("SELECT reason,status,proposal,resolution_receipt FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows;
    expect(row).toHaveLength(1);
    expect(row[0]).toMatchObject({ reason: "profile_edit_proposal", status: "pending" });
    expect(row[0].proposal.existingCharacterId).toBe(protagonist.id);
    expect(row[0].proposal.observations.map((item: { field: string }) => item.field)).toEqual(["story.background"]);
    expect(row[0].resolution_receipt.result.character.id).toBe(protagonist.id);
    expect(row[0].resolution_receipt.result.observationIds).toEqual([]);
    expect(row[0].resolution_receipt.result.pendingObservations).toEqual([{ index: 0, reason: "profile_edit_proposal" }]);
    const review = await editor.candidates(f.scope, { view: "review" });
    expect(review.candidates).toHaveLength(1);
    expect(review.candidates[0]).toMatchObject({ reason: "profile_edit_proposal", resolvedCharacterId: protagonist.id,
      details: [{ field: "story.background", value: "born a noble", reason: "profile_edit_proposal" }] });
    const workspace = await editor.workspaceRead!(f.scope);
    expect(workspace.reviewIds).toContain(protagonist.id);
    expect(workspace.attentionCounts?.[protagonist.id]?.review).toBe(1);
    expect((await storedStartingProfile(pool, f.scope.campaignId)).character_profile).toEqual(authored);
  });
  it("publishes a second-person location Observation for the Starting Character, dated at the source turn", async () => {
    // The source turn predates R1b, so its Point-of-View id is null and "you" falls back to the Starting Character.
    const f = await fixture(2), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    const narration = '"Wait here," Mara says. You stand at the garden.', quote = "You stand at the garden.";
    await publishLastingChange(f, protagonist.id, protagonist.name, narration, [{ field: "state.location", value: "the garden", quote }],
      { turn: 1, identityPolicy: "strict" });
    const detail = await editor.detail(f.scope, protagonist.id);
    expect(detail.observations).toEqual([expect.objectContaining({ field: "state.location", value: "the garden", mode: "fact",
      evidence: expect.objectContaining({ kind: "turn", turnId: f.turnIds[1], turnNumber: 2, quote }) })]);
    expect((await pool.query("SELECT 1 FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rowCount).toBe(0);
  });
  it("resolves second-person narration only to the source turn's recorded Point-of-View Character", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnIds[0], randomUUID()]);
    const quote = "You stand at the garden.";
    await publishLastingChange(f, protagonist.id, protagonist.name, quote, [{ field: "state.location", value: "the garden", quote }], { identityPolicy: "strict" });
    expect((await editor.detail(f.scope, protagonist.id)).observations).toEqual([]);
    expect((await pool.query("SELECT reason FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows)
      .toEqual([{ reason: "identity_not_supported" }]);
  });
  it("publishes a second-person Observation for a Supporting Character who led the source turn", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true }), current = await editor.current(f.scope);
    const tomas = (await editor.create(f.scope, { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: "tomas-leads", name: "Tomas", aliases: [], profile: {} })).character;
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnIds[0], tomas.id]);
    const quote = "You stand at the garden.";
    await publishLastingChange(f, tomas.id, "Tomas", quote, [{ field: "state.location", value: "the garden", quote }], { identityPolicy: "strict" });
    expect((await editor.detail(f.scope, tomas.id)).observations).toEqual([expect.objectContaining({ field: "state.location", value: "the garden" })]);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    expect((await editor.detail(f.scope, protagonist.id)).observations).toEqual([]);
  });
  it("routes a second-person lasting detail to a Profile Edit Proposal", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { background: "Raised on a farm" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnIds[0], protagonist.id]);
    await publishLastingChange(f, protagonist.id, protagonist.name, "You stand at the garden. You were born a noble.", [
      { field: "state.location", value: "the garden", quote: "You stand at the garden." },
      { field: "story.background", value: "born a noble", quote: "You were born a noble." }], { identityPolicy: "strict" });
    expect((await editor.detail(f.scope, protagonist.id)).observations.map(item => [item.field, item.value])).toEqual([["state.location", "the garden"]]);
    const rows = (await pool.query("SELECT reason,status,proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ reason: "profile_edit_proposal", status: "pending", proposal: { existingCharacterId: protagonist.id,
      observations: [{ field: "story.background", value: "born a noble", quote: "You were born a noble." }] } });
    expect((await storedStartingProfile(pool, f.scope.campaignId)).character_profile).toEqual(authored);
  });
  it("a Starting Cast lasting change becomes a proposal instead of a hidden Observation", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    const preview = await editor.fromWorldPreview!(f.scope, { characterId: "mara" });
    const seeded = await editor.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-lasting", previewFingerprint: preview.previewFingerprint });
    await publishLastingChange(f, seeded.character.id, "Mara", "Mara is the captain. Mara was once a thief.", [
      { field: "story.role", value: "the captain", quote: "Mara is the captain." },
      { field: "story.background", value: "once a thief", quote: "Mara was once a thief." }]);
    const detail = await editor.detail(f.scope, seeded.character.id);
    expect(detail.observations.map(item => item.field)).toEqual(["story.background"]);
    const row = (await pool.query("SELECT reason,proposal,resolution_receipt FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows[0];
    expect(row.reason).toBe("profile_edit_proposal");
    expect(row.proposal.observations.map((item: { field: string }) => item.field)).toEqual(["story.role"]);
    expect(row.resolution_receipt.result.pendingObservations).toEqual([{ index: 0, reason: "profile_edit_proposal" }]);
    for (const view of ["review", "details"] as const) {
      const page = await editor.candidates(f.scope, { view });
      expect(page.candidates).toHaveLength(1);
      expect(page.candidates[0]!.details).toMatchObject([{ field: "story.role", value: "the captain", reason: "profile_edit_proposal" }]);
    }
    const workspace = await editor.workspaceRead!(f.scope);
    expect(workspace.reviewIds).toContain(seeded.character.id);
    expect(workspace.attentionCounts?.[seeded.character.id]?.review).toBe(1);
  });
  it("proposes a lasting change instead of observing it when a Starting Cast Character is seeded from the story", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara is the captain. Mara was once a thief."]);
    await f.enqueue();
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("seed-lasting"))!;
    job.output = castDiscoveryOutputSchema.parse({ version: 1, characters: [{ localKey: "mara", name: "Mara", aliases: [], existingCharacterId: null,
      identityEvidence: [{ paragraphId: "p1", quote: "Mara is the captain." }], observations: [
        { field: "story.role", value: "captain", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: "Mara is the captain." },
        { field: "story.background", value: "once a thief", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: "Mara was once a thief." }] }] });
    job.execution.admission = { castPresetsEnabled: true, identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, true));
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const person = (await editor.current(f.scope)).characters.find(character => character.originProfile?.entityId === "mara")!;
    expect((await editor.detail(f.scope, person.id)).observations.map(item => item.field)).toEqual(["story.background"]);
    const page = await editor.candidates(f.scope, { view: "review" });
    expect(page.candidates).toHaveLength(1);
    expect(page.candidates[0]).toMatchObject({ reason: "profile_edit_proposal", resolvedCharacterId: person.id,
      details: [{ field: "story.role", value: "captain", reason: "profile_edit_proposal" }] });
  });
  async function dismissOnlyProposal(f: Awaited<ReturnType<typeof fixture>>, editor: ReturnType<typeof createPostgresCampaignCastRepository>, characterId: string, field: string) {
    const page = await editor.candidates(f.scope, { view: "review" });
    expect(page.candidates).toHaveLength(1);
    const candidate = page.candidates[0]!, detail = candidate.details![0]!;
    expect(detail).toMatchObject({ field, allowedActions: expect.arrayContaining(["dismiss"]) });
    const current = await editor.detail(f.scope, characterId), before = JSON.stringify(current.character);
    const request = { expectedCastRevision: current.revision, expectedBoundary: current.boundary ?? page.boundary, expectedCharacterRevision: current.character.revision,
      sourceHash: detail.sourceHash, observationIndex: detail.observationIndex, idempotencyKey: `dismiss-${field}` };
    const done = await editor.resolveDetail!(f.scope, candidate.id, { ...request, action: "dismiss" });
    expect(done.disposition).toBe("dismiss");
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toEqual([]);
    expect((await editor.workspaceRead!(f.scope)).reviewIds).not.toContain(characterId);
    expect(JSON.stringify((await editor.detail(f.scope, characterId)).character)).toBe(before);
  }
  it("dismisses a Starting Character Profile Edit Proposal and leaves the profile unchanged", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { role: "farmhand" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is a knight.`, [{ field: "story.role", value: "knight", quote: `${who} is a knight.` }]);
    await dismissOnlyProposal(f, editor, protagonist.id, "story.role");
    expect((await storedStartingProfile(pool, f.scope.campaignId)).character_profile).toEqual(authored);
  });
  it("dismisses a Starting Cast Profile Edit Proposal and leaves the profile unchanged", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    const preview = await editor.fromWorldPreview!(f.scope, { characterId: "mara" });
    const seeded = await editor.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-dismiss", previewFingerprint: preview.previewFingerprint });
    await publishLastingChange(f, seeded.character.id, "Mara", "Mara is the captain.", [{ field: "story.role", value: "the captain", quote: "Mara is the captain." }]);
    await dismissOnlyProposal(f, editor, seeded.character.id, "story.role");
    expect((await editor.detail(f.scope, seeded.character.id)).character.campaignProfile?.story.role).toBe("Guide");
  });
  async function proposalRequest(f: Awaited<ReturnType<typeof fixture>>, editor: ReturnType<typeof createPostgresCampaignCastRepository>, characterId: string, key: string) {
    const page = await editor.candidates(f.scope, { view: "review" });
    expect(page.candidates).toHaveLength(1);
    const candidate = page.candidates[0]!, detail = candidate.details![0]!, current = await editor.detail(f.scope, characterId);
    expect(detail.allowedActions).toEqual(["dismiss", "confirm"]);
    return { id: candidate.id, request: { expectedCastRevision: current.revision, expectedBoundary: current.boundary ?? page.boundary,
      expectedCharacterRevision: current.character.revision, sourceHash: detail.sourceHash, observationIndex: detail.observationIndex, idempotencyKey: key },
      // Applying a Starting Character proposal also fences on the profile revision the proposal was listed at.
      profileFence: detail.profileRevision !== undefined ? { expectedProfileRevision: detail.profileRevision } : {} };
  }
  async function startingCharacterProposal(role = "knight") {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { role: "farmhand" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is a ${role}.`, [{ field: "story.role", value: role, quote: `${who} is a ${role}.` }]);
    return { f, editor, protagonist };
  }
  const profileRow = async (f: Awaited<ReturnType<typeof fixture>>) =>
    (await storedStartingProfile(pool, f.scope.campaignId));
  it("confirming a Starting Character profile_edit_proposal saves the value in the profile", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const before = await profileRow(f), { id, request, profileFence } = await proposalRequest(f, editor, protagonist.id, "apply-start");
    expect(profileFence).toEqual({ expectedProfileRevision: before.character_profile_revision });
    const result = await editor.resolveDetail!(f.scope, id, { ...request, ...profileFence, action: "confirm" });
    expect(result.disposition).toBe("confirm");
    const after = await profileRow(f);
    expect(after.character_profile_revision).toBe(before.character_profile_revision + 1);
    expect(after.character_profile.profile.story.role).toBe("knight");
    expect(after.character_profile.name).toBe("Mara");
    expect((await pool.query("SELECT edit_source FROM campaign_character_profile_edits WHERE campaign_id=$1 AND revision=$2", [f.scope.campaignId, after.character_profile_revision])).rows)
      .toEqual([{ edit_source: "manual" }]);
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0].status).toBe("resolved");
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toEqual([]);
    expect((await editor.detail(f.scope, protagonist.id)).observations).toEqual([]);
  });
  it("confirming with confirmedValue saves the edited value", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const { id, request, profileFence } = await proposalRequest(f, editor, protagonist.id, "apply-edited");
    await editor.resolveDetail!(f.scope, id, { ...request, ...profileFence, action: "confirm", confirmedValue: "master knight" });
    expect((await profileRow(f)).character_profile.profile.story.role).toBe("master knight");
  });
  it("applying a Starting Character proposal after the profile was edited elsewhere fails with cast_revision_conflict and keeps the newer edit", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const { id, request, profileFence } = await proposalRequest(f, editor, protagonist.id, "apply-stale");
    // Another tab edits the same authored field through the profile editor after the proposal was listed.
    const listed = await profileRow(f), edited = listed.character_profile;
    await storeStartingProfile(pool, f.scope.campaignId, { ...edited, profile: { ...edited.profile, story: { ...edited.profile.story, role: "squire" } } }, listed.character_profile_revision + 1);
    const before = await profileRow(f);
    await expect(editor.resolveDetail!(f.scope, id, { ...request, ...profileFence, action: "confirm" })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "confirm", idempotencyKey: "apply-unfenced" })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    const after = await profileRow(f);
    expect(after.character_profile.profile.story.role).toBe("squire");
    expect(after.character_profile_revision).toBe(before.character_profile_revision);
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0].status).toBe("pending");
    // Listing again reads the newer revision, so the proposal can still be applied on purpose.
    const fresh = await proposalRequest(f, editor, protagonist.id, "apply-fresh");
    expect(fresh.profileFence).toEqual({ expectedProfileRevision: after.character_profile_revision });
    await editor.resolveDetail!(f.scope, id, { ...fresh.request, ...fresh.profileFence, action: "confirm" });
    expect((await profileRow(f)).character_profile.profile.story.role).toBe("knight");
  });
  it("confirming a Starting Character appearance proposal writes the mapped authored path", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await storeStartingProfile(pool, f.scope.campaignId, { name: "Mara", profile: characterProfileSchema.parse({}) });
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is tall.`, [{ field: "appearance.description", value: "tall", quote: `${who} is tall.` }]);
    const { id, request, profileFence } = await proposalRequest(f, editor, protagonist.id, "apply-appearance");
    await editor.resolveDetail!(f.scope, id, { ...request, ...profileFence, action: "confirm" });
    expect((await profileRow(f)).character_profile.profile.appearance.otherVisualDetails).toBe("tall");
  });
  it("confirming a Starting Cast proposal records edit_authored_profile on the mapped authored path", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    const preview = await editor.fromWorldPreview!(f.scope, { characterId: "mara" });
    const seeded = await editor.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-apply", previewFingerprint: preview.previewFingerprint });
    await publishLastingChange(f, seeded.character.id, "Mara", "Mara is the captain.", [{ field: "story.role", value: "the captain", quote: "Mara is the captain." }]);
    const { id, request } = await proposalRequest(f, editor, seeded.character.id, "apply-cast");
    const result = await editor.resolveDetail!(f.scope, id, { ...request, action: "confirm" });
    expect(result.disposition).toBe("confirm");
    expect((await editor.detail(f.scope, seeded.character.id)).character.campaignProfile?.story.role).toBe("the captain");
    const events = (await pool.query("SELECT payload::text AS payload FROM campaign_cast_events WHERE campaign_id=$1 AND payload::text LIKE '%edit_authored_profile%'", [f.scope.campaignId])).rows;
    expect(events).toHaveLength(1);
    expect(events[0].payload).toContain('"story.role": "the captain"');
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0].status).toBe("resolved");
  });
  it("a proposal detail carries the authored value its Apply replaces", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await storeStartingProfile(pool, f.scope.campaignId, null);
    await pool.query("UPDATE campaigns SET character_snapshot=$2::jsonb WHERE id=$1", [f.scope.campaignId,
      JSON.stringify({ name: "Mara", profile: characterProfileSchema.parse({ appearance: { hair: "black braid", otherVisualDetails: "a scar" } }) })]);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is tall.`, [{ field: "appearance.description", value: "tall", quote: `${who} is tall.` }]);
    expect((await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details).toMatchObject([{ field: "appearance.description", currentValue: "a scar" }]);
    const g = await fixture(), castEditor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [g.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    const preview = await castEditor.fromWorldPreview!(g.scope, { characterId: "mara" });
    const seeded = await castEditor.fromWorld!(g.scope, { characterId: "mara", expectedWorldVersionId: g.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-current", previewFingerprint: preview.previewFingerprint });
    await publishLastingChange(g, seeded.character.id, "Mara", "Mara is the captain.", [{ field: "story.role", value: "the captain", quote: "Mara is the captain." }]);
    for (const view of ["review", "details"] as const) {
      expect((await castEditor.candidates(g.scope, { view })).candidates[0]!.details).toMatchObject([{ field: "story.role", currentValue: "Guide" }]);
    }
  });
  it("refuses a blank Profile Edit Proposal value for both character kinds before any write", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const before = await profileRow(f), { id, request } = await proposalRequest(f, editor, protagonist.id, "blank-start");
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "confirm", confirmedValue: "   " })).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect(await profileRow(f)).toEqual(before);
    const g = await fixture(), castEditor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [g.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    const preview = await castEditor.fromWorldPreview!(g.scope, { characterId: "mara" });
    const seeded = await castEditor.fromWorld!(g.scope, { characterId: "mara", expectedWorldVersionId: g.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-blank", previewFingerprint: preview.previewFingerprint });
    await publishLastingChange(g, seeded.character.id, "Mara", "Mara is the captain.", [{ field: "story.role", value: "the captain", quote: "Mara is the captain." }]);
    const cast = await proposalRequest(g, castEditor, seeded.character.id, "blank-cast");
    await expect(castEditor.resolveDetail!(g.scope, cast.id, { ...cast.request, action: "confirm", confirmedValue: "" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect((await castEditor.detail(g.scope, seeded.character.id)).character.campaignProfile?.story.role).toBe("Guide");
  });
  it("refuses accept on a profile_edit_proposal and leaves the profile unchanged", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const before = await profileRow(f), { id, request } = await proposalRequest(f, editor, protagonist.id, "accept-proposal");
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "accept" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect(await profileRow(f)).toEqual(before);
  });
  it("a proposal whose source turn was rewound no longer lists, and confirming it fails with cast_revision_conflict", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const before = await profileRow(f), { id, request } = await proposalRequest(f, editor, protagonist.id, "rewound");
    await pool.query("UPDATE campaigns SET active_turn_number=0 WHERE id=$1", [f.scope.campaignId]);
    expect((await editor.candidates(f.scope, { view: "review" })).candidates).toEqual([]);
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "confirm" })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    expect(await profileRow(f)).toEqual(before);
  });
  it("refuses to confirm a proposal while a generation runs", async () => {
    const { f, editor, protagonist } = await startingCharacterProposal();
    const before = await profileRow(f), { id, request } = await proposalRequest(f, editor, protagonist.id, "busy");
    const profile = randomUUID();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')", [profile, ownerUserId, `Busy ${profile}`]);
    await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,$4,2,'Continue','queued')`, [ownerUserId, f.scope.campaignId, profile, randomUUID()]);
    await expect(editor.resolveDetail!(f.scope, id, { ...request, action: "confirm" })).rejects.toMatchObject({ code: "cast_generation_active" });
    expect(await profileRow(f)).toEqual(before);
  });
  it("the Starting Character's authored profile is unchanged after publication", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { background: "Raised on a farm", role: "farmhand" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
    const before = (await storedStartingProfile(pool, f.scope.campaignId));
    const who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is a knight. ${who} was raised on a farm.`, [
      { field: "story.role", value: "knight", quote: `${who} is a knight.` },
      { field: "story.background", value: "raised on a farm", quote: `${who} was raised on a farm.` }]);
    const after = (await storedStartingProfile(pool, f.scope.campaignId));
    expect(after).toEqual(before);
    const row = (await pool.query("SELECT proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows[0];
    expect(row.proposal.observations.map((item: { field: string }) => item.field)).toEqual(["story.role"]);
  });
  it("a proposal published one turn late stays a proposal after rewinding to its source turn", async () => {
    const f = await fixture(2), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await storeStartingProfile(pool, f.scope.campaignId, { name: "Mara", profile: characterProfileSchema.parse({ story: { role: "farmhand" } }) });
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is a knight.`, [{ field: "story.role", value: "knight", quote: `${who} is a knight.` }]);
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
    await withTransaction(pool, client => applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "lagging-proposal" }));
    const row = (await pool.query("SELECT reason,status,resolution_receipt FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows[0];
    expect(row).toMatchObject({ reason: "profile_edit_proposal", status: "pending" });
    expect(row.resolution_receipt?.result.pendingObservations).toEqual([{ index: 0, reason: "profile_edit_proposal" }]);
    const page = await editor.candidates(f.scope, { view: "review" });
    expect(page.candidates).toHaveLength(1);
    expect(page.candidates[0]).toMatchObject({ resolvedCharacterId: protagonist.id,
      details: [{ field: "story.role", reason: "profile_edit_proposal", allowedActions: ["dismiss", "confirm"] }] });
  });
  it("attaching an identity candidate to the Starting Character records its situation and proposes its lasting change", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const authored = { name: "Mara", profile: characterProfileSchema.parse({ story: { background: "Raised on a farm" } }) };
    await storeStartingProfile(pool, f.scope.campaignId, authored);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], `${who} stands at the garden. ${who} was born a noble.`]);
    await f.enqueue(); const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("attach-lasting"))!;
    const id = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,0,'who',$5,$6,'identity_needs_review')`, [id, ownerUserId, f.scope.campaignId, job.id, JSON.stringify(job.source), JSON.stringify({
      localKey: "who", name: who, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: `${who} stands at the garden.` }], observations: [
        { field: "state.location", value: "the garden", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: `${who} stands at the garden.` },
        { field: "story.background", value: "born a noble", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: `${who} was born a noble.` }] })]);
    const inbox = await editor.candidates(f.scope, {});
    await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: protagonist.id, expectedCastRevision: inbox.revision, expectedBoundary: inbox.boundary, idempotencyKey: "attach-lasting" });
    expect((await editor.detail(f.scope, protagonist.id)).observations.map(item => [item.field, item.value])).toEqual([["state.location", "the garden"]]);
    expect((await pool.query("SELECT status,resolution_receipt FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0])
      .toMatchObject({ status: "resolved", resolution_receipt: { result: { pendingObservations: [] } } });
    const proposals = (await pool.query("SELECT id,status,reason,proposal,resolution_receipt FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND id<>$2", [f.scope.campaignId, id])).rows;
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ status: "pending", reason: "profile_edit_proposal", proposal: { existingCharacterId: protagonist.id, observations: [{ field: "story.background", value: "born a noble" }] } });
    expect(proposals[0].resolution_receipt.result).toMatchObject({ character: { id: protagonist.id }, observationIds: [], pendingObservations: [{ index: 0, reason: "profile_edit_proposal" }] });
    const review = await editor.candidates(f.scope, { view: "review" });
    expect(review.candidates.map(item => item.id)).toEqual([proposals[0].id]);
    expect(review.candidates[0]).toMatchObject({ reason: "profile_edit_proposal", resolvedCharacterId: protagonist.id,
      details: [{ observationIndex: 0, field: "story.background", reason: "profile_edit_proposal", allowedActions: ["dismiss", "confirm"] }] });
    expect((await storedStartingProfile(pool, f.scope.campaignId)).character_profile).toEqual(authored);
  });
  it("seeding a Starting Cast Character from identity review proposes its lasting change instead of observing it", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara has blue eyes. Mara is the captain."]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("seed-review-lasting"))!;
    await jobs.checkpoint(job, proposal()); expect(await jobs.publish(job)).toBe("complete");
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const pending = await editor.candidates(f.scope, { view: "review" }), candidate = pending.candidates[0]!;
    await pool.query("UPDATE campaign_cast_discovery_candidates SET proposal=jsonb_set(proposal,'{observations}',proposal->'observations' || $2::jsonb) WHERE id=$1", [candidate.id,
      JSON.stringify([{ field: "story.role", value: "captain", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: "Mara is the captain." }])]);
    const resolved = await editor.resolveCandidate(f.scope, candidate.id, { action: "create", expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: "seed-review-lasting" });
    expect(resolved.character.originProfile?.entityId).toBe("mara");
    expect(resolved.pendingObservations).toEqual([]);
    const detail = await editor.detail(f.scope, resolved.character.id);
    expect(detail.observations.map(item => item.field)).toEqual(["appearance.description"]);
    expect(detail.character.campaignProfile?.story.role).toBe("Guide");
    const review = await editor.candidates(f.scope, { view: "review" });
    expect(review.candidates).toHaveLength(1);
    expect(review.candidates[0]).toMatchObject({ reason: "profile_edit_proposal", resolvedCharacterId: resolved.character.id,
      details: [{ observationIndex: 0, field: "story.role", value: "captain", reason: "profile_edit_proposal", allowedActions: ["dismiss", "confirm"] }] });
  });
  it("seeds a held world match whose evidence cites a segment of a divided paragraph", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", campaignUse: "supporting", profile: { story: { role: "Guide" } } }] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    const filler = "The water keeps moving under the old stone bridge. ".repeat(20);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], `${filler}${filler}Mara has blue eyes. ${filler}`]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true);
    await jobs.fail((await jobs.claim("segment-whole"))!, "output_limit");
    const first = (await jobs.claim("segment-first"))!;
    await jobs.checkpoint(first, emptyOutput); expect(await jobs.publish(first)).toBe("next_chunk");
    const second = (await jobs.claim("segment-second"))!;
    expect(second.source.paragraphs.map((paragraph) => paragraph.id)).toEqual(["p1.s2"]);
    await jobs.checkpoint(second, JSON.parse(JSON.stringify(proposal()).replaceAll('"paragraphId":"p1"', '"paragraphId":"p1.s2"')));
    expect(await jobs.publish(second)).toBe("complete");
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const pending = await editor.candidates(f.scope, { view: "review" });
    const resolved = await editor.resolveCandidate(f.scope, pending.candidates[0]!.id, { action: "create", expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: "seed-segment" });
    expect(resolved.character.originProfile?.entityId).toBe("mara");
    expect((await editor.detail(f.scope, resolved.character.id)).observations.map((item) => item.field)).toEqual(["appearance.description"]);
  });
  it("does not propose a Starting Character value equal to the profile it inherits from the snapshot", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await storeStartingProfile(pool, f.scope.campaignId, null);
    await pool.query("UPDATE campaigns SET character_snapshot=$2::jsonb WHERE id=$1", [f.scope.campaignId,
      JSON.stringify({ name: "Mara", profile: characterProfileSchema.parse({ story: { role: "Knight" } }) })]);
    const protagonist = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!, who = protagonist.name;
    await publishLastingChange(f, protagonist.id, who, `${who} is a knight.`, [{ field: "story.role", value: "knight", quote: `${who} is a knight.` }]);
    expect((await pool.query("SELECT id FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([]);
  });
  it("keeps reviewed older observations historical and respects later observations and overrides in next-turn context", async () => {
    const f = await fixture(2), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const early = "You are in the garden.", later = "Mara is in the hall.";
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], early]);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[1], later]);
    const target = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 2, timelineRevision: 0 },
      idempotencyKey: "history-target", name: "Mara", aliases: [], profile: {} });
    const output = castDiscoveryOutputSchema.parse(proposal());
    Object.assign(output.characters[0]!, { name: "Mara", aliases: [], identityEvidence: [{ paragraphId: "p1", quote: early }],
      observations: [{ field: "state.location", value: "garden", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: early }] });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("history-review"))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const inbox = await editor.candidates(f.scope, {}), id = inbox.candidates[0]!.id;
    const saved = await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: target.character.id,
      expectedCastRevision: inbox.revision, expectedBoundary: inbox.boundary, idempotencyKey: "history-identity" });
    const lateSource = buildCastDiscoverySource({ scope: f.scope, turnId: f.turnIds[1]!, turnNumber: 2,
      narrationRevision: 0, timelineRevision: 0, narration: later });
    await withTransaction(pool, client => applyCastBatchWithClient(client, f.scope, { boundary: saved.boundary, idempotencyKey: "later-location",
      commands: [{ kind: "observe", characterId: target.character.id, field: "state.location", value: "hall", mode: "fact",
        speakerCharacterId: null, supersedesObservationId: null, evidence: { kind: "turn", turnId: f.turnIds[1]!, turnNumber: 2,
          narrationRevision: 0, sourceHash: lateSource.sourceHash, paragraphId: "p1", quote: later } }] }));
    const details = await editor.candidates(f.scope, { view: "review" }), detail = details.candidates[0]!.details![0]!;
    const current = await editor.current(f.scope), character = current.characters.find(item => item.id === target.character.id)!;
    const review = { action: "accept" as const, expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      expectedCharacterRevision: character.revision, observationIndex: detail.observationIndex, sourceHash: detail.sourceHash, idempotencyKey: "accept-old" };
    await expect(editor.resolveDetail!(f.scope, id, { ...review, sourceHash: "0".repeat(64) })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    const proposedClaim = structuredClone(output.characters[0]!); proposedClaim.observations[0]!.mode = "claim";
    await pool.query("UPDATE campaign_cast_discovery_candidates SET proposal=$2 WHERE id=$1", [id, JSON.stringify(proposedClaim)]);
    expect((await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details![0]!.canAcceptObservation).toBe(false);
    await expect(editor.resolveDetail!(f.scope, id, review)).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect((await editor.current(f.scope)).revision).toBe(current.revision);
    await pool.query("UPDATE campaign_cast_discovery_candidates SET proposal=$2 WHERE id=$1", [id, JSON.stringify(output.characters[0])]);
    const accepted = await editor.resolveDetail!(f.scope, id, review);
    expect(accepted.character.profile["state.location"]).toBe("hall");
    const captured = await withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: true }));
    const select = (snapshot: typeof captured.snapshot) => selectCastContext({ snapshot: { ...snapshot, discoveryStatus: "current",
      coverageStartTurn: 1, trackedThroughTurn: 2 }, direction: "Mara waits.", currentScene: "", openThreads: [], budgetTokens: 3000 });
    expect(select(captured.snapshot).records[0]!.fields).toContainEqual(expect.objectContaining({ field: "state.location", value: "hall",
      authority: "observation", evidence: expect.objectContaining({ turnId: f.turnIds[1], turnNumber: 2 }) }));
    const locked = await editor.edit(f.scope, target.character.id, { expectedCastRevision: accepted.revision,
      expectedCharacterRevision: accepted.character.revision, expectedBoundary: accepted.boundary, idempotencyKey: "lock-location",
      setOverrides: { "state.location": "tower" } });
    const lockedSnapshot = await withTransaction(pool, client => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: true }));
    expect(locked.character.profile["state.location"]).toBe("tower");
    expect(select(lockedSnapshot.snapshot).records[0]!.fields).toContainEqual(expect.objectContaining({ field: "state.location",
      value: "tower", authority: "user" }));
  });
  it("suggests only unambiguous exact identities across the full cast", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = { turnNumber: 1, timelineRevision: 0 };
    const visible = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: initial,
      idempotencyKey: "visible", name: "Mara", aliases: ["The Watcher"], profile: {} });
    const hidden = await editor.create(f.scope, { expectedCastRevision: visible.revision, expectedBoundary: initial,
      idempotencyKey: "hidden", name: "Mara", aliases: [], profile: {} });
    await editor.edit(f.scope, hidden.character.id, { expectedCastRevision: hidden.revision, expectedCharacterRevision: hidden.character.revision,
      expectedBoundary: initial, idempotencyKey: "ignore-hidden", ignored: true });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("exact-suggestions"))!;
    const protagonistId = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!.id;
    const names = ["Mara", "THE WATCHER", "the watcher", "The Watcher"];
    const ids = ["10000000-0000-4000-8000-000000000011", "20000000-0000-4000-8000-000000000012", "30000000-0000-4000-8000-000000000013", "40000000-0000-4000-8000-000000000014"];
    for (const [index, id] of ids.entries()) {
      const entry = proposal().characters[0]!;
      entry.name = names[index]!;
      entry.existingCharacterId = index === 2 ? hidden.character.id : index === 3 ? protagonistId : null;
      await pool.query(`INSERT INTO campaign_cast_discovery_candidates
        (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
        VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')`,
      [id, ownerUserId, f.scope.campaignId, job.id, String(index), JSON.stringify(job.source), JSON.stringify(entry)]);
    }
    const review = await editor.candidates(f.scope, { view: "review" });
    expect(review.candidates.find(item => item.id === ids[0])).not.toHaveProperty("suggestedCharacterId");
    expect(review.candidates.find(item => item.id === ids[1])?.suggestedCharacterId).toBe(visible.character.id);
    expect(review.candidates.find(item => item.id === ids[2])).toBeUndefined();
    expect(review.candidates.find(item => item.id === ids[3])).not.toHaveProperty("suggestedCharacterId");
    expect((await editor.candidates(f.scope, { view: "all" })).candidates.find(item => item.id === ids[1]))
      .not.toHaveProperty("suggestedCharacterId");
  });
  it("filters ignored identities before match pagination without hiding same-name unresolved people", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const created = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "ignored-person", name: "Mara", aliases: [], profile: {} });
    await editor.edit(f.scope, created.character.id, { expectedCastRevision: created.revision, expectedCharacterRevision: created.character.revision,
      expectedBoundary: created.boundary, idempotencyKey: "ignore-person", ignored: true });
    await f.enqueue(); const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("match-list"))!;
    const ids = ["10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000002", "30000000-0000-4000-8000-000000000003"];
    for (const [index, id] of ids.entries()) await pool.query(`INSERT INTO campaign_cast_discovery_candidates
      (id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,$4,0,$5,$6,$7,'identity_needs_review')`,
      [id, ownerUserId, f.scope.campaignId, job.id, String(index), JSON.stringify(job.source),
        JSON.stringify(proposal(index === 0 ? created.character.id : null).characters[0])]);
    const first = await editor.candidates(f.scope, { view: "matches", limit: 1 });
    expect(first.candidates.map(person => person.id)).toEqual([ids[1]]);
    const reviewFirst = await editor.candidates(f.scope, { view: "review", limit: 1 });
    expect(reviewFirst.candidates.map(person => person.id)).toEqual([ids[1]]);
    expect(reviewFirst.nextCursor).toBe(ids[1]);
    expect((await editor.candidates(f.scope, { view: "review", limit: 1, cursor: reviewFirst.nextCursor! })).candidates[0]!.id).toBe(ids[2]);
    expect(first.nextCursor).toBe(ids[1]);
    const second = await editor.candidates(f.scope, { view: "matches", limit: 1, cursor: first.nextCursor! });
    expect(second.candidates.map(person => person.id)).toEqual([ids[2]]);
    expect(second.nextCursor).toBeNull();
    expect((await editor.candidates(f.scope, {})).candidates).toHaveLength(2);
    const inbox = await editor.workspaceRead!(f.scope, true);
    expect(inbox.status.counts.identities).toBe(2);
    expect(inbox.reviewIds).not.toContain(created.character.id);
    const current = await editor.current(f.scope), person = current.characters.find(person => person.id === created.character.id)!;
    await editor.edit(f.scope, person.id, { expectedCastRevision: current.revision, expectedCharacterRevision: person.revision,
      expectedBoundary: current.boundary, idempotencyKey: "unignore-person", ignored: false });
    expect((await editor.candidates(f.scope, { view: "matches", limit: 1 })).candidates[0]?.id).toBe(ids[0]);
  });
  it("publishes a captured source identity through a subsequent merge", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const target = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: {} });
    const source = await editor.create(f.scope, { expectedCastRevision: target.revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("merge-publication"))!;
    job.output = proposal(source.character.id);
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    const currentTarget = await editor.detail(f.scope, target.character.id), currentSource = await editor.detail(f.scope, source.character.id);
    await editor.merge!(f.scope, target.character.id, { expectedCastRevision: currentTarget.revision, expectedBoundary: boundary, expectedCharacterRevision: currentTarget.character.revision, expectedSourceCharacterRevision: currentSource.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: {}, idempotencyKey: randomUUID() });
    const fresh = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    expect(fresh.historicalNames).toContainEqual({ characterId: target.character.id, name: "Mara" });
    const duplicate = validateCastDiscovery({ source: job.source, output: proposal(), knownCharacters: fresh.characters, historicalNames: fresh.historicalNames, identityPolicy: "unique_name" });
    expect(duplicate.accepted).toHaveLength(0);
    expect(duplicate.unresolved).toHaveLength(1);
    const publication = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect((await pool.query("SELECT reason,proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([]);
    expect(publication.validationSummary.accepted).toBe(1);
    const detail = await editor.detail(f.scope, target.character.id);
    expect(detail.observations.some(item => item.value === "blue eyes")).toBe(true);
    const rows = await pool.query("SELECT character_id FROM campaign_cast_observations WHERE campaign_id=$1", [f.scope.campaignId]);
    expect(rows.rows[0]?.character_id).toBe(source.character.id);
    const freshJob = { ...job, id: randomUUID(), identities: fresh, output: proposal() };
    const repeated = await withTransaction(pool, client => applyValidatedCastDiscovery(client, freshJob));
    expect(repeated.validationSummary.accepted).toBe(1);
    expect((await editor.current(f.scope)).characters.filter(person => person.origin.kind !== "protagonist")).toHaveLength(2);
    const afterRepeat = await editor.detail(f.scope, target.character.id);
    const originalAttachment = afterRepeat.autoMatches.find(item => item.characterId === source.character.id)!;
    expect(originalAttachment).toBeDefined();
    await editor.detachAttachment(f.scope, target.character.id, originalAttachment.eventId, { expectedCastRevision: afterRepeat.revision, expectedCharacterRevision: afterRepeat.character.revision, expectedBoundary: afterRepeat.boundary, idempotencyKey: randomUUID() });
    const detach = await pool.query(`SELECT payload FROM campaign_cast_events WHERE campaign_id=$1 AND payload @> $2::jsonb`, [f.scope.campaignId, JSON.stringify([{ command: { kind: "detach", eventId: originalAttachment.eventId } }])]);
    expect(detach.rows[0]?.payload[0].command.characterId).toBe(source.character.id);
  });
  it("retargets a pending candidate after its identity is merged", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const target = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: {} });
    const source = await editor.create(f.scope, { expectedCastRevision: target.revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("merged-review"))!;
    const id = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,0,'mara',$5,$6,'identity_needs_review')`, [id, ownerUserId, f.scope.campaignId, job.id, JSON.stringify(job.source), JSON.stringify(proposal(source.character.id).characters[0])]);
    const currentTarget = await editor.detail(f.scope, target.character.id), currentSource = await editor.detail(f.scope, source.character.id);
    const merged = await editor.merge!(f.scope, target.character.id, { expectedCastRevision: currentTarget.revision, expectedBoundary: boundary, expectedCharacterRevision: currentTarget.character.revision, expectedSourceCharacterRevision: currentSource.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: {}, idempotencyKey: randomUUID() });
    const pending = await editor.candidates(f.scope, {});
    expect(pending.candidates.find(item => item.id === id)?.proposal.existingCharacterId).toBe(target.character.id);
    expect((await editor.detail(f.scope, target.character.id)).unresolvedCandidateIds).toContain(id);
    expect((await editor.discoveryStatus(f.scope)).unresolvedCount).toBe(1);
    const receiptId = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason,resolution_receipt)
      SELECT $2,owner_user_id,campaign_id,job_id,chunk_ordinal,'receipt',source,proposal,reason,$3::jsonb FROM campaign_cast_discovery_candidates WHERE id=$1`,
    [id, receiptId, JSON.stringify({ result: { character: source.character, pendingObservations: [{ index: 0, reason: "needs_review" }] } })]);
    expect((await editor.detail(f.scope, target.character.id)).unresolvedCandidateIds).toEqual(expect.arrayContaining([id, receiptId]));
    expect((await editor.discoveryStatus(f.scope)).unresolvedCount).toBe(2);
    const result = await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: source.character.id, expectedCastRevision: merged.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    expect(result.character.id).toBe(target.character.id);
  });
  it("silently attaches supported discovery to a removed character", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("removed-publication"))!;
    job.output = proposal(person.character.id);
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    await editor.changeRemoval!(f.scope, person.character.id, "remove", { expectedCastRevision: person.revision, expectedCharacterRevision: person.character.revision, expectedBoundary: person.boundary, idempotencyKey: randomUUID() });
    const result = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect(result.validationSummary.accepted).toBe(1);
    expect((await editor.detail(f.scope, person.character.id)).observations.some(item => item.value === "blue eyes")).toBe(true);
    expect((await editor.candidates(f.scope, {})).candidates).toEqual([]);
  });
  it("hides pending review while removed and restores it without losing evidence", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("removal-review"))!;
    const id = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,0,'mara',$5,$6,'identity_needs_review')`, [id, ownerUserId, f.scope.campaignId, job.id, JSON.stringify(job.source), JSON.stringify(proposal(person.character.id).characters[0])]);
    expect((await editor.candidates(f.scope, {})).candidates.map(item => item.id)).toContain(id);
    const removed = await editor.changeRemoval!(f.scope, person.character.id, "remove", { expectedCastRevision: person.revision, expectedCharacterRevision: person.character.revision, expectedBoundary: person.boundary, idempotencyKey: randomUUID() });
    expect((await editor.candidates(f.scope, {})).candidates.map(item => item.id)).not.toContain(id);
    expect((await editor.detail(f.scope, person.character.id)).unresolvedCandidateIds).not.toContain(id);
    expect((await editor.discoveryStatus(f.scope)).unresolvedCount).toBe(0);
    await expect(editor.resolveCandidate(f.scope, id, { action: "attach", characterId: person.character.id, expectedCastRevision: person.revision, expectedBoundary: person.boundary, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "cast_character_removed" });
    await editor.changeRemoval!(f.scope, person.character.id, "restore", { expectedCastRevision: removed.revision, expectedCharacterRevision: removed.character.revision, expectedBoundary: removed.boundary, idempotencyKey: randomUUID() });
    expect((await editor.candidates(f.scope, {})).candidates.map(item => item.id)).toContain(id);
    expect((await editor.discoveryStatus(f.scope)).unresolvedCount).toBe(1);
    expect((await editor.detail(f.scope, person.character.id)).unresolvedCandidateIds).toContain(id);
  });
  it("rejects disabled, foreign, stale, active-generation and unsupported candidate resolutions without partial writes", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "existing", name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("held"))!;
    await jobs.checkpoint(job, proposal()); await jobs.publish(job);
    const pending = await editor.candidates(f.scope, {}), id = pending.candidates[0]!.id;
    const request = { action: "create" as const, expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: "guarded" };
    await expect(createPostgresCampaignCastRepository(pool).resolveCandidate(f.scope, id, request)).rejects.toMatchObject({ code: "cast_editing_disabled" });
    await expect(editor.resolveCandidate({ ...f.scope, ownerUserId: randomUUID() }, id, request)).rejects.toMatchObject({ code: "cast_not_found" });
    await expect(editor.resolveCandidate(f.scope, id, { ...request, expectedCastRevision: 999 })).rejects.toMatchObject({ code: "cast_revision_conflict" });
    await expect(editor.resolveCandidate(f.scope, id, { ...request, action: "attach", characterId: randomUUID() })).rejects.toMatchObject({ code: "cast_invalid_request" });
    const profile = randomUUID();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,'Fixture','openrouter','https://fixture.invalid')", [profile, ownerUserId]);
    const generation = (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
      VALUES($1,$2,$3,$4,2,'Continue','queued') RETURNING id`, [ownerUserId, f.scope.campaignId, profile, randomUUID()])).rows[0];
    await expect(editor.resolveCandidate(f.scope, id, request)).rejects.toMatchObject({ code: "cast_generation_active" });
    await pool.query("UPDATE generation_jobs SET status='failed' WHERE id=$1", [generation.id]);
    const malformed = proposal().characters[0]!;
    malformed.identityEvidence[0]!.quote = "invented identity evidence";
    await pool.query("UPDATE campaign_cast_discovery_candidates SET proposal=$2 WHERE id=$1", [id, JSON.stringify(malformed)]);
    await expect(editor.resolveCandidate(f.scope, id, request)).rejects.toMatchObject({ code: "cast_invalid_request" });
    expect((await editor.current(f.scope)).revision).toBe(pending.revision);
    expect((await pool.query("SELECT status,resolution_receipt FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0])
      .toEqual({ status: "pending", resolution_receipt: null });
    await withTransaction(pool, async (client) => {
      await client.query("UPDATE turns SET narration='Iven waits.' WHERE id=$1", [f.turnIds[0]]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "candidate-correction" });
    });
    await expect(editor.resolveCandidate(f.scope, id, request)).rejects.toMatchObject({ code: "cast_revision_conflict" });
    expect((await editor.candidates(f.scope, {})).candidates).toEqual([]);
  });
  it("backfills forward enrollment when upgrading an existing discovery database", async () => {
    const f = await fixture(3), untracked = await fixture();
    await f.enqueue(1); const discarded = await f.enqueue(2);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='cancelled' WHERE id=$1", [discarded]);
    const migration = await readFile(resolve(historicalMigrations, "0107_campaign_cast_coverage.sql"), "utf8");
    await withTransaction(pool, async (client) => {
      await client.query(migration.split("-- Down Migration")[1]!);
      await client.query(migration.split("-- Down Migration")[0]!);
    });
    expect(await createPostgresCampaignCastRepository(pool, { discoveryEnabled: true }).discoveryStatus(f.scope))
      .toMatchObject({ coverageStartTurn: 2, trackedThroughTurn: 1 });
    expect(await createPostgresCampaignCastRepository(pool).discoveryStatus(untracked.scope)).toMatchObject({ coverageStartTurn: null });
  });
  it("withdraws completed coverage after correction and clears enrollment when rewound before its start", async () => {
    const f = await fixture(2); await f.enqueue(1);
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("coverage"))!;
    await repo.checkpoint(job, emptyOutput); await repo.publish(job, applied);
    const cast = createPostgresCampaignCastRepository(pool, { discoveryEnabled: true });
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "complete", coverageStartTurn: 2, trackedThroughTurn: 2 });
    await withTransaction(pool, async (client) => {
      await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
        SELECT owner_user_id,campaign_id,turn_id,1,'Iven has green eyes.',source_hash,'user_edit',owner_user_id FROM campaign_cast_discovery_jobs WHERE id=$1`, [job.id]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 2, changeKey: "coverage-correction" });
    });
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "catching_up", coverageStartTurn: 2, trackedThroughTurn: 1 });
    await withTransaction(pool, async (client) => {
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "coverage-rewind" });
      await client.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
    });
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "not_enrolled", coverageStartTurn: null, trackedThroughTurn: null });
  });
  it("reports forward-only contiguous coverage, failed gaps, and unresolved review separately", async () => {
    const f = await fixture(4);
    const cast = createPostgresCampaignCastRepository(pool, { discoveryEnabled: true });
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "not_enrolled", coverageStartTurn: null, trackedThroughTurn: null });
    const start = await f.enqueue(1);
    const repo = createCastDiscoveryJobRepository(pool, () => true), first = (await repo.claim("coverage"))!;
    await repo.checkpoint(first, emptyOutput); await repo.publish(first, applied);
    await f.enqueue(3);
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "catching_up", coverageStartTurn: 2, trackedThroughTurn: 2,
      activeTurnNumber: 4, firstGap: { turnNumber: 3, jobId: null, status: "missing" }, unresolvedCount: 0 });
    const failed = await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[2]!, enabled: true, admissionUnavailable: true }));
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "failed", trackedThroughTurn: 2,
      firstGap: { jobId: failed, status: "failed", diagnosticCode: "admission_unavailable" } });
    const captured = await withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client, f.scope, { discoveryEnabled: true }));
    expect(captured.snapshot).toMatchObject({ coverageStartTurn: 2, trackedThroughTurn: 2, discoveryStatus: "failed", boundary: { turnNumber: 4 } });
    const retained = await withTransaction(pool, (client) => captureCastGenerationSnapshotWithClient(client, f.scope,
      { discoveryEnabled: true, boundary: { turnNumber: 2, timelineRevision: 0 } }));
    expect(retained.snapshot).toMatchObject({ coverageStartTurn: 2, trackedThroughTurn: 2, discoveryStatus: "current" });
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      SELECT owner_user_id,campaign_id,id,0,'mara',source,'{}','ambiguous' FROM campaign_cast_discovery_jobs WHERE id=$1`, [start]);
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ trackedThroughTurn: 2, unresolvedCount: 1 });
    expect(await createPostgresCampaignCastRepository(pool).discoveryStatus(f.scope)).toMatchObject({ enabled: false, state: "disabled", trackedThroughTurn: 2 });
    await expect(cast.discoveryStatus({ ...f.scope, ownerUserId: randomUUID() })).rejects.toMatchObject({ code: "cast_not_found" });
  });
  it("rebases retained discovery checkpoints and fences leases across an idempotent rewind boundary", async () => {
    const f = await fixture(2);
    const retainedId = await f.enqueue(), discardedId = await f.enqueue(1);
    const repo = createCastDiscoveryJobRepository(pool, () => true), old = (await repo.claim("old"))!;
    await repo.checkpoint(old, proposal());
    const boundary = { turnNumber: 1, changeKey: "fixture-rewind" };
    await withTransaction(pool, (client) => applyCastBoundaryChange(client, f.scope, boundary));
    await withTransaction(pool, (client) => applyCastBoundaryChange(client, f.scope, boundary));
    expect(await repo.publish(old, applied)).toBe("lost_lease");
    expect(await repo.checkpoint(old, emptyOutput)).toBe(false);
    const next = (await repo.claim("new"))!;
    expect(next).toMatchObject({ id: retainedId, attempt: old.attempt, output: proposal(), source: { timelineRevision: 1 } });
    expect(await repo.publish(next)).toBe("complete");
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.find((p) => p.name === "Mara")?.profile)
      .toEqual({ "appearance.description": "blue eyes" });
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [discardedId])).rows[0].status).toBe("cancelled");
    expect(await repo.claim("idle")).toBeNull();
  });
  it("does not reset exhausted discovery attempts or failed admission at a retained history boundary", async () => {
    const f = await fixture(2);
    const first = await f.enqueue();
    await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[1]!, enabled: true, admissionUnavailable: true }));
    await pool.query("UPDATE campaign_cast_discovery_jobs SET attempt=2,status='failed',diagnostic_code='provider_failed' WHERE id=$1", [first]);
    await withTransaction(pool, (client) => applyCastBoundaryChange(client, f.scope, { turnNumber: 2, changeKey: "retained-boundary" }));
    expect((await pool.query("SELECT status,attempt,diagnostic_code,timeline_revision FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows)
      .toEqual([{ status: "failed", attempt: 2, diagnostic_code: "provider_failed", timeline_revision: 1 },
        { status: "failed", attempt: 0, diagnostic_code: "admission_unavailable", timeline_revision: 1 }]);
    expect(await createCastDiscoveryJobRepository(pool, () => true).claim("idle")).toBeNull();
  });
  it("requeues changed narration, cancels its pending candidates, and preserves another campaign", async () => {
    const f = await fixture(), other = await fixture();
    const priorId = await f.enqueue(), otherId = await other.enqueue();
    await pool.query("UPDATE campaign_cast_discovery_jobs SET status='complete' WHERE id=$1", [priorId]);
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      SELECT owner_user_id,campaign_id,id,0,'mara',source,'{}','ambiguous' FROM campaign_cast_discovery_jobs WHERE id=$1`, [priorId]);
    await withTransaction(pool, async (client) => {
      await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
        SELECT owner_user_id,campaign_id,turn_id,1,'Iven has green eyes.',source_hash,'user_edit',owner_user_id FROM campaign_cast_discovery_jobs WHERE id=$1`, [priorId]);
      await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "fixture-correction" });
    });
    const rows = (await pool.query("SELECT id,status,narration_revision,timeline_revision,source FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY created_at", [f.scope.campaignId])).rows;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ id: priorId, status: "cancelled" });
    expect(rows[1]).toMatchObject({ status: "queued", narration_revision: 1, timeline_revision: 1 });
    expect(rows[1].source.paragraphs.map((p: { text: string }) => p.text).join("")).toBe("Iven has green eyes.");
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_candidates WHERE job_id=$1", [priorId])).rows[0].status).toBe("cancelled");
    expect((await pool.query("SELECT status,timeline_revision FROM campaign_cast_discovery_jobs WHERE id=$1", [otherId])).rows[0]).toEqual({ status: "queued", timeline_revision: 0 });
  });
  it.each([
    { routeKind: "preset", outcome: "success", scan: false }, { routeKind: "model", outcome: "success", scan: false },
    { routeKind: "model", outcome: "timeout", scan: false }, { routeKind: "model", outcome: "malformed", scan: false },
    { routeKind: "model", outcome: "success", scan: true }, { routeKind: "model", outcome: "timeout", scan: true },
    { routeKind: "model", outcome: "paused", scan: true }
  ] as const)("executes frozen $routeKind discovery with $outcome through physical accounting (scan=$scan)", async ({ routeKind, outcome, scan }) => {
    const f = await fixture();
    const acceptedBefore = (await pool.query("SELECT id,narration,accepted_at FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows;
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    let calls = 0;
    const execution: RuntimeTextExecution = { id: f.execution.providerProfileId, name: "Fixture", providerRole: "text", providerType: "openrouter",
      model: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000,
      configuration: {}, executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
      textSelection: routeKind === "preset" ? { kind: "openrouter_preset", slug: "fixture" } : { kind: "model", modelId: "fixture" }, async execute(request, policy) {
        calls++;
        expect(request.preparedRequest?.body).toContain("Mara has blue eyes.");
        expect(request.preparedRequest?.body).toContain("infinite_quest_cast_discovery_v1");
        expect(policy?.requestTimeoutMs).toBe(300000);
        if (outcome === "timeout") throw Object.assign(new Error("Deterministic provider deadline"), { routeFailureReason: "deadline" });
        return { content: outcome === "malformed" ? "{incomplete" : JSON.stringify(proposal()), responseId: "cast-runtime-fixture", finishReason: "stop", outputLimited: false,
          modelInstanceId: "fixture", usage: { inputTokens: 17, outputTokens: 19, totalTokens: 36 },
          reportedCost: { amount: "0.002", currency: "USD" }, rawMetadata: {} };
      } };
    const responseFormatCapabilities = createProviderResponseFormatCapabilities({ now: () => Date.parse("2026-09-20T00:00:00.000Z"), records: [{
      version: 2, providerType: "openrouter", endpointIdentity: "endpoint", model: "fixture", routeConfigHash: capabilityRouteConfigHash({}),
      adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery", castEvidence: true as const, schemaHash: getProviderOutputSchemaV2("cast_discovery").schemaHash,
      streaming: false, verifiedAt: "2026-09-19T00:00:00.000Z", expiresAt: "2027-09-19T00:00:00.000Z", providerRoutingSlugs: [], nativeOpenTrackerObjects: true
    }] });
    const frozen = await prepareCastDiscoveryExecution({ ownerUserId, execution, factPolicy: "strict", responseFormatCapabilities, ports: {
      async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64),
        config: { model: "fixture" }, systemPrompt: "Frozen preset." }; },
      async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048,
        responseFormatAdvertisement: { supportedParameters: ["response_format", "structured_outputs"], discoveredAt: "2026-09-20T00:00:00.000Z" } }]; }
    } });
    await expect(withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!,
      execution: { ...frozen, providerProfileId: randomUUID() }, enabled: true }))).rejects.toThrow("Invalid cast discovery provider binding");
    await expect(withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!,
      execution: { ...frozen, plan: deriveTextExecutionPlan(frozen.admission!.routeBasis, "Changed prompt and recomputed hash.") }, enabled: true }))).rejects.toThrow();
    if (scan) await createCastBackfillRepository(pool, () => true).start(f.scope,
      { fromTurn: 1, throughTurn: 1, expectedBoundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "runtime-scan" }, frozen);
    else await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: frozen, enabled: true }));
    const attempts = createPostgresPreparedTextAttemptRepository(pool);
    let pauseDispatch = outcome === "paused";
    const executor = createPreparedTextExecutor({ attempts: { ...attempts, async reserve(input) {
      if (pauseDispatch) {
        const scans = createCastBackfillRepository(pool, () => true), active = (await scans.latest(f.scope))!;
        await scans.control(f.scope, active.id, "pause");
      }
      return attempts.reserve(input);
    } },
      async loadAuthority(owner, profile) { expect(owner).toBe(ownerUserId); expect(profile).toBe(execution.id); return execution; } });
    expect(await createWorkerCampaignCastApplication(pool, { castDiscoveryEnabled: false }, executor).runNext("disabled")).toBe(false);
    expect(calls).toBe(0);
    const worker = createWorkerCampaignCastApplication(pool, { castDiscoveryEnabled: true, castBackfillEnabled: scan }, executor);
    if (outcome === "paused") {
      const scans = createCastBackfillRepository(pool, () => true), active = (await scans.latest(f.scope))!;
      for (let n = 0; n < 3; n++) {
        expect(await worker.runNext("pause-before-dispatch")).toBe(false);
        expect(calls).toBe(0);
        expect((await pool.query("SELECT status,attempt,diagnostic_code FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows)
          .toEqual([{ status: "queued", attempt: 0, diagnostic_code: null }]);
        await scans.control(f.scope, active.id, "resume");
      }
      pauseDispatch = false;
      expect(await worker.runNext("after-resume")).toBe(true);
      expect(calls).toBe(1);
      return;
    }
    const extractionStarted = performance.now();
    expect(await worker.runNext("runtime")).toBe(outcome === "success");
    if (process.env.CAST_TEST_TIMINGS === "true") process.stdout.write(JSON.stringify({ measurement: "discovery_worker_tick", routeKind, outcome,
      elapsedMs: performance.now() - extractionStarted, discoveryProviderCalls: calls, narrationProviderCalls: 0,
      fixture: "deterministic_local_postgres" }) + "\n");
    expect(calls).toBe(1);
    if (outcome !== "success") {
      const diagnostic = outcome === "timeout" ? "provider_timeout" : "invalid_output";
      expect((await pool.query("SELECT status,diagnostic_code,checkpoint FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows)
        .toEqual([{ status: "retry_wait", diagnostic_code: diagnostic, checkpoint: null }]);
      await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1", [f.scope.campaignId]);
      expect(await worker.runNext("retry")).toBe(false);
      expect(await worker.runNext("exhausted")).toBe(false);
      if (scan) {
        // At its end a scan sends a turn that got no answer once more, with the same two tries.
        await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp() WHERE campaign_id=$1", [f.scope.campaignId]);
        expect(await worker.runNext("scan-retry")).toBe(false);
        expect(await worker.runNext("scan-exhausted")).toBe(false);
      }
      expect(calls).toBe(scan ? 4 : 2);
      expect((await pool.query("SELECT status,diagnostic_code FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows)
        .toEqual([{ status: "failed", diagnostic_code: diagnostic }]);
      expect((await pool.query("SELECT id,narration,accepted_at FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows).toEqual(acceptedBefore);
      expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.some((p) => p.name === "Mara")).toBe(false);
      return;
    }
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.find((p) => p.name === "Mara")?.profile)
      .toEqual({ "appearance.description": "blue eyes" });
    expect((await pool.query("SELECT operation FROM provider_cost_events WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([{ operation: "cast_discovery" }]);
  });
  it("accounts discovery calls under a live chunk lease and attributes cost once to its accepted turn", async () => {
    const f = await fixture();
    await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'openrouter','https://fixture.invalid')",
      [f.execution.providerProfileId, ownerUserId, randomUUID()]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), claim = (await jobs.claim("accounting"))!;
    const accounting = createPostgresPreparedTextAttemptRepository(pool);
    const reservation = { kind: "cast_discovery" as const, ownerUserId, jobId: claim.id,
      chunkOrdinal: claim.chunkOrdinal, claimAttempt: claim.attempt, leaseToken: claim.leaseToken };
    const input = { logicalReservation: reservation, planProvenance: { planHash: f.execution.plan.planHash, preset: null },
      candidateOrdinal: 0, candidate: { modelId: "fixture", providerPolicy: {}, contextWindowTokens: 8000, maxOutputTokens: 2000 },
      request: { body: "{}", payloadHash: "a".repeat(64) } };
    const attempt = await accounting.reserve(input);
    expect(attempt).not.toBeNull();
    expect((await accounting.reserve(input))?.id).toBe(attempt!.id);
    for (const invalid of [{ leaseToken: randomUUID() }, { ownerUserId: randomUUID() }, { chunkOrdinal: 1 }, { claimAttempt: 2 }]) {
      expect(await accounting.markDispatched({ ...reservation, ...invalid }, attempt!.id, input.request.payloadHash)).toBeNull();
    }
    expect(await accounting.markDispatched(reservation, attempt!.id, input.request.payloadHash)).toMatchObject({ status: "dispatched" });
    const completion = { outcome: "succeeded" as const, providerResponseId: "cast-fixture", returnedModel: "fixture",
      returnedProviderRoute: null, emittedOutput: true, usage: { inputTokens: 11, outputTokens: 7, totalTokens: 18 },
      reportedCost: { amount: "0.001", currency: "USD" } };
    expect(await accounting.complete(reservation, attempt!.id, completion)).toMatchObject({ status: "completed" });
    expect(await accounting.complete(reservation, attempt!.id, completion)).toBeNull();
    expect((await pool.query("SELECT campaign_id,turn_id,category,operation FROM provider_cost_events WHERE local_call_id=$1", [attempt!.id])).rows)
      .toEqual([{ campaign_id: f.scope.campaignId, turn_id: f.turnIds[0], category: "story", operation: "cast_discovery" }]);
    expect(await accounting.summarize({ kind: "job", ownerUserId, logicalKind: "cast_discovery", scopeId: claim.id }))
      .toMatchObject({ attemptCount: 1, completedCount: 1, observedUsage: completion.usage, reportedCosts: [completion.reportedCost] });
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [claim.id]);
    expect(await accounting.reserve({ ...input, candidateOrdinal: 1 })).toBeNull();
    const replacement = (await jobs.claim("replacement"))!;
    const retryReservation = { ...reservation, claimAttempt: replacement.attempt, leaseToken: replacement.leaseToken };
    expect(await accounting.reserve(input)).toBeNull();
    const retry = await accounting.reserve({ ...input, logicalReservation: retryReservation });
    expect(retry).not.toBeNull(); expect(retry!.id).not.toBe(attempt!.id);
    await pool.query("UPDATE campaign_cast_state SET timeline_revision=timeline_revision+1 WHERE campaign_id=$1", [f.scope.campaignId]);
    expect(await accounting.markDispatched(retryReservation, retry!.id, input.request.payloadHash)).toBeNull();
    await pool.query("UPDATE campaign_cast_state SET timeline_revision=timeline_revision-1 WHERE campaign_id=$1", [f.scope.campaignId]);
    await jobs.checkpoint(replacement, emptyOutput);
    expect(await accounting.markDispatched(retryReservation, retry!.id, input.request.payloadHash)).toBeNull();
  });
  const applied = async () => ({ characterIds: [], observationIds: [] });
  const proposal = (existingCharacterId: string | null = null) => ({ version: 1 as const, characters: [{ localKey: "mara", name: "Mara", aliases: [] as string[], existingCharacterId,
    identityEvidence: [{ paragraphId: "p1", quote: "Mara has blue eyes." }], observations: [{ field: "appearance.description" as const,
      value: "blue eyes", mode: "fact" as const, speakerCharacterId: null, paragraphId: "p1", quote: "Mara has blue eyes." }] }] });

  it.each(["attach", "create"] as const)("applies retraction only to the original identity during %s", async action => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const evidence = { kind: "turn" as const, turnId: f.turnIds[0]!, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara has blue eyes."), paragraphId: "p1", quote: "Mara has blue eyes." };
    const fact = await editor.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: person.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    const detail = await editor.detail(f.scope, person.character.id);
    const removed = await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("retracted-publication"))!;
    await jobs.checkpoint(job, proposal(person.character.id)); await jobs.publish(job);
    const pending = await editor.candidates(f.scope, {});
    const resolution = await editor.resolveCandidate(f.scope, pending.candidates[0]!.id, { ...(action === "attach" ? { action, characterId: person.character.id } : { action }), expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, idempotencyKey: randomUUID() });
    expect(resolution.observationIds).toHaveLength(action === "attach" ? 0 : 1);
    if (action === "create") expect((await editor.detail(f.scope, resolution.character.id)).character.profile["appearance.description"]).toBe("blue eyes");
    expect((await editor.detail(f.scope, person.character.id)).observations).toHaveLength(1);
    expect((await editor.detail(f.scope, person.character.id)).character.profile["appearance.description"]).toBeUndefined();
    await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "restore", retractionEventId: removed.decisionEventId, expectedCastRevision: (await editor.detail(f.scope, person.character.id)).revision, expectedCharacterRevision: (await editor.detail(f.scope, person.character.id)).character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    expect((await editor.detail(f.scope, person.character.id)).character.profile["appearance.description"]).toBe("blue eyes");
  });

  it("suppresses automatic republication only until the fact is restored", async () => {
    const f = await fixture(2), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const boundary = { turnNumber: 2, timelineRevision: 0 };
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const evidence = { kind: "turn" as const, turnId: f.turnIds[0]!, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara has blue eyes."), paragraphId: "p1", quote: "Mara has blue eyes." };
    const fact = await editor.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: person.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    const detail = await editor.detail(f.scope, person.character.id);
    const removed = await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: detail.revision, expectedCharacterRevision: detail.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("retracted-auto"))!;
    job.output = proposal(person.character.id);
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const publication = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect(publication.validationSummary.accepted).toBe(1);
    expect(publication.observationIds).toEqual([]);
    const secondJob = { ...job, id: randomUUID(), source: buildCastDiscoverySource({ scope: f.scope, timelineRevision: 0, turnId: f.turnIds[1]!, turnNumber: 2, narrationRevision: 0, narration: "Mara has blue eyes." }) };
    secondJob.output = proposal(person.character.id);
    secondJob.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof secondJob.execution.admission>;
    secondJob.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const differentTurn = await withTransaction(pool, client => applyValidatedCastDiscovery(client, secondJob));
    expect(differentTurn.observationIds).toHaveLength(1);
    const current = await editor.detail(f.scope, person.character.id);
    await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "restore", retractionEventId: removed.decisionEventId, expectedCastRevision: current.revision, expectedCharacterRevision: current.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    const again = await withTransaction(pool, client => applyValidatedCastDiscovery(client, { ...job, id: randomUUID() }));
    expect(again.observationIds).toHaveLength(1);
    expect((await editor.detail(f.scope, person.character.id)).observations).toHaveLength(3);
  });

  it("suppresses the original retracted fact after its character is merged", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const target = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: {} });
    const source = await editor.create(f.scope, { expectedCastRevision: target.revision, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const evidence = { kind: "turn" as const, turnId: f.turnIds[0]!, turnNumber: 1, narrationRevision: 0, sourceHash: sha256("Mara has blue eyes."), paragraphId: "p1", quote: "Mara has blue eyes." };
    const fact = await editor.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: source.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    const original = await editor.detail(f.scope, source.character.id);
    await editor.applyObservationDecision(f.scope, source.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: original.revision, expectedCharacterRevision: original.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    const sourceCurrent = await editor.detail(f.scope, source.character.id), targetCurrent = await editor.detail(f.scope, target.character.id);
    await editor.merge!(f.scope, target.character.id, { expectedCastRevision: targetCurrent.revision, expectedBoundary: boundary, expectedCharacterRevision: targetCurrent.character.revision, expectedSourceCharacterRevision: sourceCurrent.character.revision, sourceCharacterId: source.character.id, reviewedAliases: ["Mara"], choices: {}, idempotencyKey: randomUUID() });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("merged-retraction"))!;
    const id = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,0,'mara',$5,$6,'identity_needs_review')`, [id, ownerUserId, f.scope.campaignId, job.id, JSON.stringify(job.source), JSON.stringify(proposal(source.character.id).characters[0])]);
    const inbox = await editor.candidates(f.scope, {});
    const result = await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: source.character.id, expectedCastRevision: inbox.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    expect(result.character.id).toBe(target.character.id);
    expect(result.observationIds).toEqual([]);
    expect((await editor.detail(f.scope, target.character.id)).observations).toHaveLength(1);
  });

  it("blocks accepting a retracted pending fact while permitting an explicit override", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const narration = "You are in the garden.", boundary = { turnNumber: 1, timelineRevision: 0 };
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const evidence = { kind: "turn" as const, turnId: f.turnIds[0]!, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: narration };
    const fact = await editor.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: person.character.id, field: "state.location", value: "garden", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    const original = await editor.detail(f.scope, person.character.id);
    await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: original.revision, expectedCharacterRevision: original.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    const output = castDiscoveryOutputSchema.parse(proposal());
    Object.assign(output.characters[0]!, { identityEvidence: [{ paragraphId: "p1", quote: narration }], observations: [{ field: "state.location", value: "garden", mode: "fact", speakerCharacterId: null, paragraphId: "p1", quote: narration }] });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("retracted-review"))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const inbox = await editor.candidates(f.scope, {}), id = inbox.candidates[0]!.id;
    await editor.resolveCandidate(f.scope, id, { action: "attach", characterId: person.character.id, expectedCastRevision: inbox.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    const pending = (await editor.candidates(f.scope, { view: "review" })).candidates[0]!.details![0]!;
    expect(pending).toMatchObject({ canAcceptObservation: false, acceptDisabledReason: "retracted_source", allowedActions: ["dismiss", "confirm"] });
    const current = await editor.detail(f.scope, person.character.id);
    const review = { expectedCastRevision: current.revision, expectedCharacterRevision: current.character.revision, expectedBoundary: boundary, observationIndex: pending.observationIndex, sourceHash: pending.sourceHash, idempotencyKey: randomUUID() };
    await expect(editor.resolveDetail!(f.scope, id, { ...review, action: "accept" })).rejects.toMatchObject({ code: "cast_invalid_request" });
    const confirmed = await editor.resolveDetail!(f.scope, id, { ...review, action: "confirm", idempotencyKey: randomUUID() });
    expect(confirmed.character.profile["state.location"]).toBe("garden");
    expect((await editor.detail(f.scope, person.character.id)).observations).toHaveLength(1);
  });

  it.each([false, true])("does not reseed represented world identity with an active retraction (merged=%s)", async merged => {
    const f = await fixture(), boundary = { turnNumber: 1, timelineRevision: 0 };
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [{ id: "mara", name: "Mara", characterText: "A guide", campaignUse: "supporting" }] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const target = merged ? await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mary", aliases: [], profile: {} }) : null;
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("retracted-seed"))!;
    await jobs.checkpoint(job, proposal());
    expect(await jobs.publish(job, (client, current) => applyValidatedCastDiscovery(client, { ...current, execution: { ...current.execution, admission: { castPresetsEnabled: !merged, identityPolicy: "unique_name" } as NonNullable<typeof current.execution.admission> } }, true))).toBe("complete");
    const seeded = (await editor.current(f.scope)).characters.find(person => person.origin.kind === "world" && person.origin.entityId === "mara")!;
    const original = await editor.detail(f.scope, seeded.id), fact = original.observations[0]!;
    const removed = await editor.applyObservationDecision(f.scope, seeded.id, fact.id, { action: "retract", expectedCastRevision: original.revision, expectedCharacterRevision: original.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    let effectiveId = seeded.id;
    if (target) {
      const sourceCurrent = await editor.detail(f.scope, seeded.id), targetCurrent = await editor.detail(f.scope, target.character.id);
      await editor.merge!(f.scope, target.character.id, { expectedCastRevision: targetCurrent.revision, expectedBoundary: boundary, expectedCharacterRevision: targetCurrent.character.revision, expectedSourceCharacterRevision: sourceCurrent.character.revision, sourceCharacterId: seeded.id, reviewedAliases: ["Mara"], choices: {}, idempotencyKey: randomUUID() });
      effectiveId = target.character.id;
    }
    const identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const rescan = { ...job, output: { ...proposal(), characters: [{ ...proposal().characters[0]!, localKey: "rescan" }] }, identities, execution: { ...job.execution, admission: { castPresetsEnabled: true, identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission> } };
    const automatic = await withTransaction(pool, client => applyValidatedCastDiscovery(client, rescan, true));
    expect(automatic.validationSummary).toMatchObject({ accepted: merged ? 1 : 0, unresolved: merged ? 0 : 1, rejected: [] });
    expect(automatic.characterIds).toEqual([]);
    expect(automatic.observationIds).toEqual([]);
    expect((await editor.detail(f.scope, effectiveId)).observations.map(item => item.id)).toContain(fact.id);
    const id = randomUUID();
    await pool.query(`INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,job_id,chunk_ordinal,local_key,source,proposal,reason)
      VALUES($1,$2,$3,$4,0,'mara-review',$5,$6,'identity_needs_review')`, [id, ownerUserId, f.scope.campaignId, job.id, JSON.stringify(job.source), JSON.stringify(proposal().characters[0])]);
    const pending = await editor.candidates(f.scope, {});
    await expect(editor.resolveCandidate(f.scope, id, { action: "create", expectedCastRevision: pending.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() })).rejects.toMatchObject({ code: "cast_invalid_request" });
    const after = await editor.current(f.scope);
    expect(after.characters.filter(person => person.origin.kind === "world" && person.origin.entityId === "mara")).toHaveLength(1);
    expect((await editor.detail(f.scope, effectiveId)).character.profile["appearance.description"]).toBeUndefined();
    expect(removed.observationId).toBe(fact.id);
  });

  it("keeps original review indexes when a suppressed fact precedes an eligible fact", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const narration = 'Mara has blue eyes.\n\nMara wears a red cloak.\n\nMara says, "Mara is the gatekeeper."';
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const person = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const evidence = { kind: "turn" as const, turnId: f.turnIds[0]!, turnNumber: 1, narrationRevision: 0, sourceHash: sha256(narration), paragraphId: "p1", quote: "Mara has blue eyes." };
    const fact = await editor.applyBatch(f.scope, { boundary, idempotencyKey: randomUUID(), commands: [{ kind: "observe", characterId: person.character.id, field: "appearance.description", value: "blue eyes", mode: "fact", speakerCharacterId: null, supersedesObservationId: null, evidence }] });
    const original = await editor.detail(f.scope, person.character.id);
    await editor.applyObservationDecision(f.scope, person.character.id, fact.observationIds[0]!, { action: "retract", expectedCastRevision: original.revision, expectedCharacterRevision: original.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    const output = castDiscoveryOutputSchema.parse(proposal());
    output.characters[0]!.observations.push({ field: "state.clothing", value: "red cloak", mode: "fact", speakerCharacterId: null, paragraphId: "p2", quote: "Mara wears a red cloak." },
      { field: "story.role", value: "the gatekeeper", mode: "fact", speakerCharacterId: null, paragraphId: "p3", quote: 'Mara says, "Mara is the gatekeeper."' });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("mixed-index"))!;
    await jobs.checkpoint(job, output); await jobs.publish(job);
    const inbox = await editor.candidates(f.scope, {}), id = inbox.candidates[0]!.id;
    const request = { action: "attach" as const, characterId: person.character.id, expectedCastRevision: inbox.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() };
    const result = await editor.resolveCandidate(f.scope, id, request);
    expect(result.observationIds).toHaveLength(1);
    expect(result.pendingObservations).toEqual([{ index: 2, reason: "claim_not_fact" }]);
    expect(await editor.resolveCandidate(f.scope, id, request)).toEqual(result);
    const stored = (await pool.query("SELECT resolution_receipt FROM campaign_cast_discovery_candidates WHERE id=$1", [id])).rows[0].resolution_receipt.result;
    expect(stored.observationIds).toEqual(result.observationIds);
    expect(stored.pendingObservations).toEqual([{ index: 2, reason: "claim_not_fact" }]);
    const retained = await editor.detail(f.scope, person.character.id);
    expect(retained.observations.find(item => item.id === result.observationIds[0])).toMatchObject({ field: "state.clothing", value: "red cloak" });
    expect(retained.character.profile["appearance.description"]).toBeUndefined();
    const review = (await editor.candidates(f.scope, { view: "review" })).candidates.find(item => item.id === id)!.details!;
    expect(review.map(item => item.observationIndex)).toEqual([2]);
    const decided = await editor.resolveDetail!(f.scope, id, { action: "confirm", observationIndex: 2, sourceHash: review[0]!.sourceHash, expectedCastRevision: result.revision, expectedCharacterRevision: result.character.revision, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    expect(decided.character.profile["story.role"]).toBe("the gatekeeper");
    expect((await editor.detail(f.scope, person.character.id)).observations.map(item => item.id)).toEqual(expect.arrayContaining([fact.observationIds[0], result.observationIds[0]]));
  });

  it("does not automatically publish dismissed same-source evidence", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await editor.current(f.scope);
    const person = await editor.create(f.scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await f.enqueue(); const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("dismissed-publication"))!;
    const output = proposal(person.character.id), candidateId = randomUUID();
    await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [candidateId, f.scope.ownerUserId, f.scope.campaignId, JSON.stringify(job.source), JSON.stringify(output.characters[0])]);
    await editor.reviewDecision(f.scope, candidateId, { action: "dismiss_detail", observationIndex: 0, expectedCastRevision: person.revision, expectedBoundary: person.boundary, expectedReviewRevision: 0, sourceHash: job.source.sourceHash, idempotencyKey: randomUUID() });
    job.output = output;
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const publication = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect(publication.validationSummary).toMatchObject({ accepted: 1 });
    expect(publication.observationIds).toHaveLength(0);
    expect((await editor.detail(f.scope, person.character.id)).observations).toHaveLength(0);
    const afterPublication = await editor.current(f.scope);
    await editor.reviewDecision(f.scope, candidateId, { action: "dismiss_identity", expectedCastRevision: afterPublication.revision,
      expectedBoundary: afterPublication.boundary, expectedReviewRevision: 1, sourceHash: job.source.sourceHash, idempotencyKey: randomUUID() });
    const repeated = await withTransaction(pool, client => applyValidatedCastDiscovery(client, { ...job, id: randomUUID() }));
    expect(repeated.validationSummary.accepted).toBe(0);
    expect(repeated.characterIds).toEqual([]);
    expect(repeated.observationIds).toEqual([]);
  });

  it("suppresses a dismissed detail during automatic world seeding", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", characterText: "A guide", campaignUse: "supporting" }
    ] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    await f.enqueue();
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("automatic-seed-dismissal"))!;
    const output = proposal(), candidateId = randomUUID();
    await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [candidateId, f.scope.ownerUserId, f.scope.campaignId, JSON.stringify(job.source), JSON.stringify(output.characters[0])]);
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const initial = await editor.current(f.scope);
    await editor.reviewDecision(f.scope, candidateId, { action: "dismiss_detail", observationIndex: 0, expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, expectedReviewRevision: 0, sourceHash: job.source.sourceHash, idempotencyKey: randomUUID() });
    job.output = output;
    job.execution.admission = { castPresetsEnabled: true, identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const result = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, true));
    const person = (await editor.current(f.scope)).characters.find(character => character.name === "Mara")!;
    expect(person.originProfile?.entityId).toBe("mara");
    expect(result.observationIds).toEqual([]);
    expect((await editor.detail(f.scope, person.id)).observations).toEqual([]);
  });

  it("publishes the same quote for a different person despite a dismissal", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const initial = await editor.current(f.scope);
    const mara = await editor.create(f.scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary, idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    const other = await editor.create(f.scope, { expectedCastRevision: mara.revision, expectedBoundary: mara.boundary, idempotencyKey: randomUUID(), name: "Iven", aliases: [], profile: {} });
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara has blue eyes. Iven has blue eyes."]);
    await f.enqueue();
    const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("different-person"))!;
    const output = proposal(mara.character.id), candidateId = randomUUID();
    output.characters[0]!.identityEvidence[0]!.quote = "Mara has blue eyes. Iven has blue eyes.";
    output.characters[0]!.observations[0]!.quote = "Mara has blue eyes. Iven has blue eyes.";
    await pool.query("INSERT INTO campaign_cast_discovery_candidates(id,owner_user_id,campaign_id,chunk_ordinal,local_key,source,proposal,reason) VALUES($1,$2,$3,0,'mara',$4,$5,'identity_needs_review')", [candidateId, f.scope.ownerUserId, f.scope.campaignId, JSON.stringify(job.source), JSON.stringify(output.characters[0])]);
    await editor.reviewDecision(f.scope, candidateId, { action: "dismiss_detail", observationIndex: 0, expectedCastRevision: other.revision, expectedBoundary: other.boundary, expectedReviewRevision: 0, sourceHash: job.source.sourceHash, idempotencyKey: randomUUID() });
    job.output = { ...output, characters: [{ ...output.characters[0]!, localKey: "iven", name: "Iven", existingCharacterId: other.character.id }] };
    job.execution.admission = { identityPolicy: "unique_name" } as NonNullable<typeof job.execution.admission>;
    job.identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
    const result = await withTransaction(pool, client => applyValidatedCastDiscovery(client, job));
    expect(result.validationSummary).toMatchObject({ accepted: 1, unresolved: 0, rejected: [] });
    expect(result.observationIds).toHaveLength(1);
    expect((await editor.detail(f.scope, other.character.id)).observations).toHaveLength(1);
    expect((await editor.detail(f.scope, mara.character.id)).observations).toHaveLength(0);
  });

  it.each([[true, true, true], [false, true, false], [true, false, false]] as const)(
    "seeds a first appearance only with frozen %s and live %s permission", async (frozen, live, seeded) => {
      const f = await fixture();
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [
        { id: "mara", name: "Mara", characterText: "A watchful guide", campaignUse: "supporting", profile: { appearance: { eyes: "blue eyes" } } }
      ] })]);
      await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
      await f.enqueue();
      const job = (await createCastDiscoveryJobRepository(pool, () => true).claim("first-appearance"))!;
      job.output = proposal();
      job.execution.admission = { castPresetsEnabled: frozen } as NonNullable<typeof job.execution.admission>;
      await withTransaction(pool, client => applyValidatedCastDiscovery(client, job, live));
      const person = (await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.find(character => character.name === "Mara")!;
      expect(Boolean(person.originProfile)).toBe(seeded);
      if (seeded) {
        const event = (await pool.query("SELECT id,attachment FROM campaign_cast_events WHERE campaign_id=$1 AND attachment IS NOT NULL", [f.scope.campaignId])).rows[0];
        expect(event.attachment.characterId).toBe(person.id);
        const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
        const second = await withTransaction(pool, client => applyCastBatchWithClient(client, f.scope, { boundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: "later-attachment",
          commands: [{ kind: "mention", characterId: person.id, evidence: { kind: "turn", turnId: f.turnIds[0]!, turnNumber: 1,
            narrationRevision: job.source.narrationRevision, sourceHash: job.source.sourceHash, paragraphId: "p1", quote: "Mara has blue eyes." } }] },
        { attachment: { characterId: person.id, basis: "unique_name", sourceRanges: [{ turnId: f.turnIds[0]!, narrationRevision: job.source.narrationRevision,
          sourceHash: job.source.sourceHash, paragraphId: "p1", start: 0, end: "Mara has blue eyes.".length }] } }));
        const beforeDetach = await editor.current(f.scope), beforePerson = beforeDetach.characters.find(character => character.id === person.id)!;
        const laterDetached = await editor.detachAttachment!(f.scope, person.id, second.eventId, { expectedCastRevision: beforeDetach.revision,
          expectedBoundary: beforeDetach.boundary, expectedCharacterRevision: beforePerson.revision, idempotencyKey: "detach-later" });
        expect(laterDetached.character.originProfile?.seedEventId).toBe(event.id);
        const before = await editor.current(f.scope), currentPerson = before.characters.find(character => character.id === person.id)!;
        const edited = await editor.editAuthoredProfile!(f.scope, person.id, { expectedCastRevision: before.revision, expectedBoundary: before.boundary,
          expectedCharacterRevision: currentPerson.revision, idempotencyKey: "authored-before-detach", set: { "story.background": "My edit" }, reset: [] });
        const detached = await editor.detachAttachment!(f.scope, person.id, event.id, { expectedCastRevision: edited.revision, expectedBoundary: edited.boundary,
          expectedCharacterRevision: edited.character.revision, idempotencyKey: "detach-seed" });
        expect(detached.character.originProfile).toBeUndefined();
        expect((await editor.detail(f.scope, person.id)).authoredHistory).toContainEqual(expect.objectContaining({ seedEventId: event.id, set: { "story.background": "My edit" } }));
        await pool.query("UPDATE turns SET narration='A corrected account.' WHERE id=$1", [f.turnIds[0]]);
        const archived = await withTransaction(pool, client => exportCampaignCast(client, f.scope));
        expect(archived!.events.find(item => item.id === event.id)?.attachment).toBeDefined();
        expect(archived!.events.some(item => item.commands.some(({ command }) => command.kind === "detach" && command.eventId === event.id))).toBe(true);
        const destination = await fixture(1, false);
        await pool.query("UPDATE world_versions SET content=(SELECT content FROM world_versions WHERE id=$1) WHERE id=$2", [f.versionId, destination.versionId]);
        await pool.query("UPDATE turns SET narration='A corrected account.' WHERE id=$1", [destination.turnIds[0]]);
        await withTransaction(pool, client => importCampaignCast(client, destination.scope, archived,
          { turns: new Map([[f.turnIds[0]!, destination.turnIds[0]!]]), worlds: new Map([[f.versionId, destination.versionId]]) }));
        expect((await createPostgresCampaignCastRepository(pool).current(destination.scope)).characters.find(character => character.name === "Mara")?.originProfile).toBeUndefined();
        const renamed = await editor.edit(f.scope, person.id, { expectedCastRevision: detached.revision, expectedBoundary: detached.boundary,
          expectedCharacterRevision: detached.character.revision, idempotencyKey: "rename-detached", name: "A different name" });
        const nextVersion = randomUUID(), nextTurn = randomUUID();
        await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) SELECT $2,world_id,owner_user_id,2,$3 FROM world_versions WHERE id=$1", [f.versionId, nextVersion,
          JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [{ id: "mara", name: "Mara", characterText: "A different world profile", campaignUse: "supporting", profile: { story: { background: "New world background" } } }] })]);
        await pool.query("UPDATE campaigns SET world_version_id=$2,active_turn_number=2 WHERE id=$1", [f.scope.campaignId, nextVersion]);
        await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,'The story continues.')", [nextTurn, ownerUserId, f.scope.campaignId]);
        const preview = await editor.fromWorldPreview!(f.scope, { characterId: "mara", targetCastCharacterId: person.id });
        expect(preview.eligibleTargets).toContainEqual(expect.objectContaining({ id: person.id }));
        const restored = await editor.fromWorld!(f.scope, { characterId: "mara", targetCastCharacterId: person.id, expectedCharacterRevision: renamed.character.revision,
          expectedCastRevision: renamed.revision, expectedBoundary: preview.boundary, expectedWorldVersionId: nextVersion,
          previewFingerprint: preview.previewFingerprint, idempotencyKey: "reapply-seed" });
        expect(restored.character.id).toBe(person.id);
        expect(restored.character.originProfile?.seedEventId).not.toBe(event.id);
        expect(restored.character.campaignProfile?.story.background).toBe("New world background");
        await withTransaction(pool, async client => {
          await client.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [f.scope.campaignId]);
          await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "rewind-reapplied-seed" });
        });
        expect((await editor.current(f.scope)).characters.find(character => character.id === person.id)?.originProfile).toBeUndefined();
      }
    });

  it("seeds an approved held match only when its captured world identity still matches the pin", async () => {
    const f = await fixture();
    const content = { world: { title: "Fixture" }, playableCharacters: [{ id: "mara", name: "Mara", characterText: "A guide", campaignUse: "supporting" }] };
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify(content)]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("held-preset"))!;
    await jobs.checkpoint(job, proposal());
    expect(await jobs.publish(job)).toBe("complete");
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    const pending = await editor.candidates(f.scope, { view: "review" });
    const candidate = pending.candidates[0]!;
    const dismissal = await editor.reviewDecision(f.scope, candidate.id, { action: "dismiss_detail", observationIndex: 0,
      expectedCastRevision: pending.revision, expectedBoundary: pending.boundary, expectedReviewRevision: candidate.reviewRevision!,
      sourceHash: candidate.source.sourceHash!, idempotencyKey: "dismiss-world-detail" });
    const resolved = await editor.resolveCandidate(f.scope, candidate.id, { action: "create", expectedCastRevision: pending.revision,
      expectedBoundary: pending.boundary, expectedReviewRevision: dismissal.reviewRevision, idempotencyKey: "approve-world" });
    expect(resolved.character.originProfile?.entityId).toBe("mara");
    expect(resolved.observationIds).toEqual([]);
    expect(resolved.pendingObservations?.map(item => item.index)).toContain(0);
    await editor.reviewDecision(f.scope, candidate.id, { action: "restore", decisionId: dismissal.decisionId, expectedCastRevision: resolved.revision,
      expectedBoundary: resolved.boundary, expectedReviewRevision: dismissal.reviewRevision, sourceHash: candidate.source.sourceHash!, idempotencyKey: "restore-world-detail" });
    expect((await editor.candidates(f.scope, { view: "review" })).candidates.find(item => item.id === candidate.id)?.details?.[0]?.observationIndex).toBe(0);
    const seedEvent = (await pool.query("SELECT attachment FROM campaign_cast_events WHERE id=$1", [resolved.character.originProfile!.seedEventId])).rows[0];
    expect(seedEvent.attachment).toMatchObject({ characterId: resolved.character.id, basis: "unique_world_name" });
  });
  it("requires new identity review when a held world match changes before approval", async () => {
    const f = await fixture();
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" },
      playableCharacters: [{ id: "mara", name: "Mara", characterText: "A guide", campaignUse: "supporting" }] })]);
    await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("held-stale"))!;
    await jobs.checkpoint(job, proposal()); await jobs.publish(job);
    const next = randomUUID();
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) SELECT $2,world_id,owner_user_id,2,$3 FROM world_versions WHERE id=$1", [f.versionId, next,
      JSON.stringify({ world: { title: "Fixture" }, playableCharacters: [{ id: "mara", name: "Mara Reed", characterText: "A guide", campaignUse: "supporting", profile: { identity: { aliases: ["Mara"] } } }] })]);
    await pool.query("UPDATE campaigns SET world_version_id=$2 WHERE id=$1", [f.scope.campaignId, next]);
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true }), pending = await editor.candidates(f.scope, {});
    await expect(editor.resolveCandidate(f.scope, pending.candidates[0]!.id, { action: "create", expectedCastRevision: pending.revision,
      expectedBoundary: pending.boundary, idempotencyKey: "approve-stale" })).rejects.toMatchObject({ code: "cast_invalid_request" });
  });

  it("refreshes Chronicle metadata once for a multi-character publication chunk", async () => {
    const f = await fixture();
    await pool.query("UPDATE turns SET narration='Mara has blue eyes. Sera has green eyes.' WHERE id=$1", [f.turnIds[0]]);
    await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("metadata"))!;
    const output = proposal();
    output.characters.push({ ...output.characters[0]!, localKey: "sera", name: "Sera",
      identityEvidence: [{ paragraphId: "p1", quote: "Sera has green eyes." }], observations: [] });
    await repo.checkpoint(job, output);
    let scans = 0;
    expect(await repo.publish(job, (client, current) => applyValidatedCastDiscovery(new Proxy(client, {
      get(target, property) {
        if (property === "query") return (sql: string, values: unknown[]) => {
          if (sql.includes("SELECT id,content,entity_ids FROM chronicle_memories")) scans++;
          return target.query(sql, values);
        };
        const value = Reflect.get(target, property); return typeof value === "function" ? value.bind(target) : value;
      }
    }), current))).toBe("complete");
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.filter((person) => person.origin.kind === "discovered")).toHaveLength(2);
    expect(scans).toBe(1);
  });

  /** A frozen admission as the runtime prepares it, under any identity policy. */
  function frozenExecution(f: Awaited<ReturnType<typeof fixture>>, identityPolicy: CastIdentityPolicy) {
    const execution: RuntimeTextExecution = { id: f.execution.providerProfileId, name: "Fixture", providerRole: "text", providerType: "openrouter",
      model: "@preset/fixture", contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000,
      configuration: {}, executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
      textSelection: { kind: "openrouter_preset", slug: "fixture" }, async execute() { throw new Error("Checkpoint must not dispatch"); } };
    return prepareCastDiscoveryExecution({ ownerUserId, execution, factPolicy: "strict", identityPolicy, ports: {
      async resolvePreset() { return { slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "fixture" }, systemPrompt: "Frozen." }; },
      async discoverModels() { return [{ id: "fixture", contextWindowTokens: 32768, maxOutputTokens: 2048 }]; }
    } });
  }
  it.each(["strict", "unique_name"] as const)("recovers %s admission and publishes only captured matching authority", async (identityPolicy) => {
    const f = await fixture(), cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    if (identityPolicy === "unique_name") await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], "Mara has blue eyes." + " The path continues.".repeat(900)]);
    const initial = await cast.current(f.scope);
    const created = await cast.create(f.scope, { expectedCastRevision: initial.revision, expectedBoundary: initial.boundary,
      idempotencyKey: "unique-mara", name: "Mara", aliases: [], profile: {} });
    const frozen = await frozenExecution(f, identityPolicy);
    await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: frozen, enabled: true }));
    const jobs = createCastDiscoveryJobRepository(pool, () => true), first = (await jobs.claim("before-restart"))!;
    const output = proposal(created.character.id);
    output.characters[0]!.identityEvidence[0]!.paragraphId = first.source.paragraphs[0]!.id;
    output.characters[0]!.observations[0]!.paragraphId = first.source.paragraphs[0]!.id;
    await jobs.checkpoint(first, output);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const recovered = (await createCastDiscoveryJobRepository(pool, () => true).claim("after-restart"))!;
    expect(recovered.execution.admission?.identityPolicy).toBe(identityPolicy);
    expect(recovered.execution.plan.protocolVersion).toBe("cast-discovery-v1");
    expect(recovered.execution.admission?.promptIdentifier).toBe(identityPolicy === "unique_name" ? "cast-discovery-prompt-v2" : "cast-discovery-prompt-v1");
    // Restart with automatic matching off: publication must honor the admitted
    // policy and checkpoint, while discovery remains independently available.
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [recovered.id]);
    const restarted = createWorkerCampaignCastApplication(pool, { castDiscoveryEnabled: true, castAutoMatchEnabled: false, castBackfillEnabled: false }, {
      async execute() { throw new Error("Frozen checkpoint must not redispatch"); }
    });
    expect(await restarted.runNext("auto-match-disabled-after-restart")).toBe(true);
    const detail = await cast.detail(f.scope, created.character.id);
    expect(detail.autoMatches).toHaveLength(identityPolicy === "unique_name" ? 1 : 0);
    expect(detail.observations).toHaveLength(identityPolicy === "unique_name" ? 1 : 0);
    expect((await cast.candidates(f.scope, { view: "matches" })).candidates).toHaveLength(identityPolicy === "strict" ? 1 : 0);
    await jobs.publish(recovered);
    expect((await cast.detail(f.scope, created.character.id)).autoMatches).toHaveLength(identityPolicy === "unique_name" ? 1 : 0);
  });
  it("publishes validated sparse identities and evidence from the durable checkpoint", async () => {
    const f = await fixture(); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    await repo.checkpoint(job, proposal());
    expect(await repo.publish(job)).toBe("complete");
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    const mara = cast.characters.find((p) => p.name === "Mara")!;
    expect(mara).toMatchObject({ origin: { kind: "discovered" }, profile: { "appearance.description": "blue eyes" } });
    expect((await createPostgresCampaignCastRepository(pool).detail(f.scope, mara.id)).observations[0]?.evidence)
      .toMatchObject({ turnId: f.turnIds[0], narrationRevision: 0, quote: "Mara has blue eyes." });
  });
  it("recovers application publication from its durable response without repeating extraction or changing accepted narration", async () => {
    const f = await fixture(); await f.enqueue();
    const repository = createCastDiscoveryJobRepository(pool, () => true);
    let calls = 0;
    const extractor = { async extract() { calls++; return proposal(); } };
    expect(await runCastDiscoveryOnce({ workerId: "first", extractor,
      repository: { ...repository, async publish() { throw new Error("simulated publication interruption"); } } })).toBe("publication_failed");
    const saved = (await pool.query("SELECT id,checkpoint FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0];
    expect(saved.checkpoint).toEqual(proposal());
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [saved.id]);
    expect(await runCastDiscoveryOnce({ workerId: "recovered", extractor, repository })).toBe("complete");
    expect(calls).toBe(1);
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.some((p) => p.name === "Mara")).toBe(true);
    expect((await pool.query("SELECT narration FROM turns WHERE campaign_id=$1", [f.scope.campaignId])).rows).toEqual([{ narration: "Mara has blue eyes." }]);
  });
  it("captures identities before extraction and preserves a later manual override", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const created = await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "manual-mara", name: "Mara", aliases: [], profile: { "appearance.description": "blue eyes" } });
    await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    expect(job.identities.characters.find((p) => p.id === created.character.id)?.profile).toEqual({ "appearance.description": "blue eyes" });
    expect(job.identities.identityHints?.find((item) => item.characterId === created.character.id)?.hints).toContain("blue eyes");
    // The full seeded value may not be in the compact cast projection; both
    // publication validations must use the frozen ID-scoped hint itself.
    const frozen = structuredClone(job.identities);
    frozen.characters.find((p) => p.id === created.character.id)!.profile = {};
    await pool.query("UPDATE campaign_cast_discovery_jobs SET identity_snapshot=$2::jsonb WHERE id=$1", [job.id, JSON.stringify(frozen)]);
    await repo.checkpoint(job, proposal(created.character.id));
    await editor.edit(f.scope, created.character.id, { expectedCastRevision: created.revision, expectedCharacterRevision: created.character.revision,
      expectedBoundary: created.boundary, idempotencyKey: "manual-green", setOverrides: { "appearance.description": "green eyes" } });
    expect(await repo.publish(job)).toBe("complete");
    const detail = await editor.detail(f.scope, created.character.id);
    expect(detail.character.profile["appearance.description"]).toBe("green eyes");
    expect(detail.observations.map((o) => o.value)).toEqual(["blue eyes"]);
  });
  it("freezes only compact safe seeded identity and publishes using its captured hint", async () => {
    const f = await fixture(2), repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, castPresetsEnabled: true });
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Discovery fixture" }, playableCharacters: [
      { id: "mara", name: "Mara", characterText: "PRIVATE_LEGACY", campaignUse: "supporting", profile: { story: { role: "Guide", background: "PRIVATE_BACKGROUND" }, appearance: { eyes: "blue eyes", extension: "PRIVATE_EXTENSION" } } }
    ] })]);
    const preview = await repo.fromWorldPreview!(f.scope, { characterId: "mara" });
    const added = await repo.fromWorld!(f.scope, { characterId: "mara", expectedWorldVersionId: f.versionId, expectedCastRevision: preview.castRevision,
      expectedBoundary: preview.boundary, idempotencyKey: "seed-mara", previewFingerprint: preview.previewFingerprint });
    const migratedVersion = randomUUID();
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) SELECT $2,world_id,owner_user_id,2,content FROM world_versions WHERE id=$1", [f.versionId, migratedVersion]);
    await pool.query("UPDATE campaigns SET world_version_id=$2 WHERE id=$1", [f.scope.campaignId, migratedVersion]);
    await f.enqueue();
    const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("seed-privacy"))!;
    expect(job.identities.seedActivations).toContainEqual(expect.objectContaining({ characterId: added.character.id, seedEventId: added.character.originProfile!.seedEventId }));
    expect(job.identities.worldCharacters.some(person => person.entityId === "mara")).toBe(false);
    expect(JSON.stringify(job.identities)).not.toMatch(/PRIVATE_(?:LEGACY|BACKGROUND|EXTENSION)/);
    expect(job.identities.characters.find(person => person.id === added.character.id)).not.toHaveProperty("originProfile");
    await jobs.checkpoint(job, proposal(added.character.id));
    expect(await jobs.publish(job)).toBe("complete");
    expect((await repo.candidates(f.scope, { view: "matches" })).candidates).toHaveLength(0);
    await f.enqueue(1);
    const later = (await jobs.claim("seed-changed"))!;
    const stale = structuredClone(later.identities);
    stale.seedActivations!.find(item => item.characterId === added.character.id)!.seedEventId = randomUUID();
    await pool.query("UPDATE campaign_cast_discovery_jobs SET identity_snapshot=$2::jsonb WHERE id=$1", [later.id, JSON.stringify(stale)]);
    await jobs.checkpoint(later, proposal(added.character.id));
    expect(await jobs.publish(later)).toBe("complete");
    expect((await repo.candidates(f.scope, { view: "matches" })).candidates).toEqual([expect.objectContaining({ reason: "identity_changed" })]);
  });
  it("retains ambiguous identities for review and rejects forged evidence without creating characters", async () => {
    const f = await fixture(), editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "existing-mara", name: "Mara", aliases: [], profile: {} });
    await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    const output = proposal();
    output.characters.push({ ...output.characters[0]!, localKey: "forged", name: "Dara", identityEvidence: [{ paragraphId: "p1", quote: "Dara is here." }] });
    await repo.checkpoint(job, output);
    expect(await repo.publish(job)).toBe("complete");
    const pending = (await pool.query("SELECT reason,proposal FROM campaign_cast_discovery_candidates WHERE job_id=$1", [job.id])).rows;
    expect(pending).toHaveLength(1); expect(pending[0].reason).toBe("identity_needs_review");
    expect(pending[0].proposal.name).toBe("Mara");
    expect((await editor.current(f.scope)).characters).toHaveLength(2);
    const receipt = (await pool.query("SELECT validation_summary FROM campaign_cast_discovery_receipts WHERE job_id=$1", [job.id])).rows[0];
    expect(receipt.validation_summary).toMatchObject({ accepted: 0, unresolved: 1, rejected: [{ localKey: "forged", code: "quote_not_in_source" }] });
    expect(Object.values(receipt.validation_summary.facts)).toEqual(output.characters[0]!.observations.map(() =>
      ({ proposed: 2, recorded: 0, held: { identity_needs_review: 1 }, dropped: { quote_not_in_source: 1 } })));
  });
  it("links a character from a pinned legacy world entity map", async () => {
    const f = await fixture(2), narration = "Mara is also known as the Watcher. Mara has blue eyes.";
    await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ entities: { mara: { name: "Mara", kind: "character", aliases: ["the Watcher"] } } })]);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=ANY($1::uuid[])", [f.turnIds, narration]);
    await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    const output = proposal();
    output.characters[0]!.aliases = ["the Watcher"];
    output.characters[0]!.identityEvidence = [{ paragraphId: "p1", quote: narration }];
    await repo.checkpoint(job, output);
    expect(await repo.publish(job)).toBe("complete");
    const cast = await createPostgresCampaignCastRepository(pool).current(f.scope);
    const mara = cast.characters.find((p) => p.name === "Mara")!;
    expect(mara.origin).toEqual({ kind: "world", worldVersionId: f.versionId, entityId: "mara" });
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await editor.edit(f.scope, mara.id, { expectedCastRevision: cast.revision, expectedCharacterRevision: mara.revision,
      expectedBoundary: cast.boundary, idempotencyKey: "rename-world-person", name: "The Elder", aliases: [], pinned: true, ignored: true });
    await f.enqueue(1);
    const next = (await repo.claim("b"))!;
    await repo.checkpoint(next, output);
    expect(await repo.publish(next)).toBe("complete");
    const retained = await editor.current(f.scope);
    expect(retained.characters).toHaveLength(2);
    expect(retained.characters.find((p) => p.id === mara.id)).toMatchObject({ name: "The Elder", aliases: [], pinned: true, ignored: true });
  });
  it("holds a new same-name manual identity created after extraction began", async () => {
    const f = await fixture(); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    await repo.checkpoint(job, proposal());
    const editor = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    await editor.create(f.scope, { expectedCastRevision: 0, expectedBoundary: { turnNumber: 1, timelineRevision: 0 },
      idempotencyKey: "late-mara", name: "Mara", aliases: [], profile: {} });
    expect(await repo.publish(job)).toBe("complete");
    expect((await editor.current(f.scope)).characters).toHaveLength(2);
    expect((await pool.query("SELECT reason FROM campaign_cast_discovery_candidates WHERE job_id=$1", [job.id])).rows).toEqual([{ reason: "identity_needs_review" }]);
  });
  it("rechecks alias collisions after each identity created in the same output", async () => {
    const f = await fixture(), quote = "Mara is known as the Watcher. The Watcher is known as Mara.";
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], quote]); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    await repo.checkpoint(job, { version: 1, characters: [
      { localKey: "mara", name: "Mara", aliases: ["the Watcher"], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote }], observations: [] },
      { localKey: "watcher", name: "the Watcher", aliases: ["Mara"], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote }], observations: [] }
    ] });
    expect(await repo.publish(job)).toBe("complete");
    expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters).toHaveLength(2);
    expect((await pool.query("SELECT local_key FROM campaign_cast_discovery_candidates WHERE job_id=$1", [job.id])).rows).toEqual([{ local_key: "watcher" }]);
  });

  it("enqueues once in the caller transaction, freezes execution, and does nothing while disabled", async () => {
    const f = await fixture();
    expect(await f.enqueue(0, false)).toBeNull();
    const first = await f.enqueue();
    expect(await f.enqueue()).toBe(first);
    const row = (await pool.query("SELECT execution_snapshot FROM campaign_cast_discovery_jobs WHERE id=$1", [first])).rows[0];
    expect(row.execution_snapshot).toEqual(f.execution);
    await expect(withTransaction(pool, async (client) => {
      await enqueueCastDiscoveryWithClient(client, { scope: { ...f.scope, ownerUserId: randomUUID() }, turnId: f.turnIds[0]!, execution: f.execution, enabled: true });
    })).rejects.toThrow(/not found/i);
  });

  it("recovers a checkpoint with a new lease and publishes it exactly once", async () => {
    const f = await fixture(); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true);
    const first = (await repo.claim("worker-a"))!;
    expect(first.scope).toEqual(f.scope);
    expect(await repo.checkpoint(first, emptyOutput)).toBe(true);
    await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const restarted = createCastDiscoveryJobRepository(pool, () => true);
    const second = (await restarted.claim("worker-b"))!;
    expect(second.output).toEqual(emptyOutput);
    expect(second.leaseToken).not.toBe(first.leaseToken);
    expect(await repo.checkpoint(first, emptyOutput)).toBe(false);
    expect(await repo.fail(first, "provider_timeout")).toBe(false);
    expect(await repo.publish(first, applied)).toBe("lost_lease");
    expect(await restarted.publish(second, applied)).toBe("complete");
    expect(await restarted.publish(second, applied)).toBe("lost_lease");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [second.id])).rows[0].n).toBe(1);
    expect(await restarted.claim("worker-c")).toBeNull();
  });
  it("rolls back enqueue with the accepted-turn transaction", async () => {
    const f = await fixture();
    await expect(withTransaction(pool, async (client) => {
      await enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[0]!, execution: f.execution, enabled: true });
      throw new Error("acceptance rolled back");
    })).rejects.toThrow("acceptance rolled back");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rows[0].n).toBe(0);
  });
  it("rejects a persisted chunk that no longer binds the job's accepted source", async () => {
    const f = await fixture(2), id = await f.enqueue();
    const row = (await pool.query("SELECT chunks FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0];
    row.chunks[0].turnId = f.turnIds[1]; row.chunks[0].turnNumber = 2;
    await pool.query("UPDATE campaign_cast_discovery_jobs SET chunks=$2 WHERE id=$1", [id, JSON.stringify(row.chunks)]);
    await expect(createCastDiscoveryJobRepository(pool, () => true).claim("a")).rejects.toThrow(/source binding/i);
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0].status).toBe("queued");
  });
  it("exhausts abandoned extraction leases without issuing a third attempt", async () => {
    const f = await fixture(2); await f.enqueue(0); await f.enqueue(1);
    const repo = createCastDiscoveryJobRepository(pool, () => true);
    for (const attempt of [1, 2]) {
      const job = (await repo.claim("worker"))!;
      expect(job.attempt).toBe(attempt);
      await pool.query("UPDATE campaign_cast_discovery_jobs SET lease_expires_at=clock_timestamp()-interval '1 second' WHERE id=$1", [job.id]);
    }
    expect(await repo.claim("worker")).toBeNull();
    const jobs = (await pool.query("SELECT status,attempt FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows;
    expect(jobs).toEqual([{ status: "failed", attempt: 2 }, { status: "queued", attempt: 0 }]);
  });

  describe("confident_v3 work", () => {
    type Fixture = Awaited<ReturnType<typeof fixture>>;
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const named = (localKey: string, name: string, existingCharacterId: string | null, quote: string): CastDiscoveryCandidate =>
      ({ localKey, name, aliases: [], existingCharacterId, identityEvidence: [{ paragraphId: "p1", quote }], observations: [] });
    async function enqueueFrozen(f: Fixture, identityPolicy: CastIdentityPolicy = "confident_v3", turnNumber = 1) {
      const execution = await frozenExecution(f, identityPolicy);
      const id = (await withTransaction(pool, client => enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId: f.turnIds[turnNumber - 1]!, execution, enabled: true })))!;
      return { id, execution };
    }
    /** Claims the job, which captures the identities, and stores the response. The test can then change the cast before it publishes. */
    async function extracted(f: Fixture, narration: string, characters: CastDiscoveryCandidate[], identityPolicy?: CastIdentityPolicy, turnNumber = 1) {
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[turnNumber - 1], narration]);
      const { id } = await enqueueFrozen(f, identityPolicy, turnNumber);
      const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("confident"))!;
      expect(job.id).toBe(id);
      await jobs.checkpoint(job, { version: 1, characters });
      return { job, publish: async () => {
        expect(await jobs.publish(job)).toBe("complete");
        return (await pool.query("SELECT validation_summary FROM campaign_cast_discovery_receipts WHERE job_id=$1", [id])).rows[0].validation_summary;
      } };
    }
    const editorOf = () => createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true });
    async function create(f: Fixture, name: string) {
      const editor = editorOf(), current = await editor.current(f.scope);
      return (await editor.create(f.scope, { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID(), name, aliases: [], profile: {} })).character;
    }
    async function merge(f: Fixture, targetId: string, sourceId: string, reviewedAliases: string[]) {
      const editor = editorOf(), into = await editor.detail(f.scope, targetId), from = await editor.detail(f.scope, sourceId);
      await editor.merge!(f.scope, targetId, { expectedCastRevision: into.revision, expectedBoundary: into.boundary, expectedCharacterRevision: into.character.revision,
        expectedSourceCharacterRevision: from.character.revision, sourceCharacterId: sourceId, reviewedAliases, choices: {}, idempotencyKey: randomUUID() });
    }
    const pending = async (f: Fixture) => (await pool.query(
      "SELECT local_key,reason FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND status='pending' ORDER BY local_key", [f.scope.campaignId])).rows;
    const attachments = async (f: Fixture) => (await pool.query(
      "SELECT attachment FROM campaign_cast_events WHERE campaign_id=$1 AND attachment IS NOT NULL", [f.scope.campaignId])).rows.map(row => row.attachment);
    /** Journal fixture data: a Learned alias without the confirmed match that taught it. */
    async function journal(f: Fixture, command: CastCommand) {
      const eventId = randomUUID();
      const revision = Number((await pool.query("UPDATE campaign_cast_state SET revision=revision+1 WHERE campaign_id=$1 RETURNING revision", [f.scope.campaignId])).rows[0].revision);
      await pool.query(`INSERT INTO campaign_cast_events(id,owner_user_id,campaign_id,effective_turn_number,timeline_revision,idempotency_key,request_hash,payload,receipt)
        VALUES($1,$2,$3,1,0,$4,$5,$6,$7)`, [eventId, ownerUserId, f.scope.campaignId, `fixture:${eventId}`, "c".repeat(64),
        JSON.stringify([{ command }]), JSON.stringify({ eventId, revision, characterIds: [], observationIds: [] })]);
      await editorOf().rebuild(f.scope);
    }

    it("claims and completes a queued job", async () => {
      const f = await fixture(), { id, execution } = await enqueueFrozen(f);
      const jobs = createCastDiscoveryJobRepository(pool, () => true), job = (await jobs.claim("confident"))!;
      expect(job).toMatchObject({ id, attempt: 1 });
      expect(job.execution).toEqual(execution);
      expect(job.execution.admission).toMatchObject({ identityPolicy: "confident_v3", promptIdentifier: "cast-discovery-prompt-v3" });
      await jobs.checkpoint(job, emptyOutput);
      expect(await jobs.publish(job)).toBe("complete");
      expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0].status).toBe("complete");
    });
    it.each([["the ID of the world person", () => "wc-lamps-1-wick"], ["an invented ID", () => randomUUID()]])("adds a person of the world when the model gives %s as a known character", async (_name, idOf) => {
      const f = await fixture(), narration = "Wick is waiting at the rail.";
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ entities: [
        { id: "wc-lamps-1-wick", kind: "npc", name: "Lamplighter Wick Farrow", aliases: ["Wick"] }] })]);
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
      const { id } = await enqueueFrozen(f);
      expect(await runCastDiscoveryOnce({ workerId: "world", repository: createCastDiscoveryJobRepository(pool, () => true), extractor: { async extract(claim) {
        expect(claim.identities.worldCharacters).toMatchObject([{ entityId: "wc-lamps-1-wick" }]);
        return { version: 1, characters: [named("wick", "Wick", idOf(), narration)] };
      } } })).toBe("complete");
      expect((await pool.query("SELECT validation_summary FROM campaign_cast_discovery_receipts WHERE job_id=$1", [id])).rows[0].validation_summary).toMatchObject({ accepted: 1, unresolved: 0, rejected: [] });
      expect((await editorOf().current(f.scope)).characters.filter(person => person.origin.kind === "world"))
        .toMatchObject([{ origin: { kind: "world", worldVersionId: f.versionId, entityId: "wc-lamps-1-wick" } }]);
    });
    it.each([true, false])("links a person whom the story calls by a nickname with an article to the world's entry (copied: %s)", async (copied) => {
      const f = await fixture(3), narration = "The lampman is waiting at the rail.";
      await pool.query("UPDATE campaigns SET first_appearance_eligible=$2 WHERE id=$1", [f.scope.campaignId, copied]);
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Lamps" }, playableCharacters: [
        { id: "wc-lamps-1-wick", name: "Wick Farrow", campaignUse: "supporting", profile: { identity: { aliases: ["Lampman"] }, appearance: { clothing: "a patched green coat" } } }] })]);
      await pool.query("UPDATE turns SET narration=$2 WHERE id=ANY($1::uuid[])", [f.turnIds, narration]);
      const people = async () => (await editorOf().current(f.scope)).characters.filter(person => person.origin.kind !== "protagonist");
      const read = async (turn: number, existing: string | null, name = "The lampman", quote = narration) => {
        const { id } = await enqueueFrozen(f, "confident_v3", turn);
        await pool.query("UPDATE campaign_cast_discovery_jobs SET execution_snapshot=jsonb_set(execution_snapshot,'{admission,castPresetsEnabled}','true') WHERE id=$1", [id]);
        expect(await runCastDiscoveryOnce({ workerId: "world", repository: createCastDiscoveryJobRepository(pool, () => true, () => true, () => true),
          extractor: { async extract() { return { version: 1, characters: [named("lampman", name, existing, quote)] }; } } })).toBe("complete");
      };
      await read(1, "wc-lamps-1-wick");
      const [wick] = await people();
      expect(await people()).toMatchObject([{ origin: { kind: "world", entityId: "wc-lamps-1-wick" }, lastObservedTurn: 1, ...copied
        ? { name: "Wick Farrow", aliases: ["Lampman", "The lampman"], campaignProfile: { appearance: { clothing: "a patched green coat" } } } : { name: "The lampman", aliases: [] } }]);
      await read(2, wick!.id);
      expect(await people()).toMatchObject([{ id: wick!.id, lastObservedTurn: 2 }]);
      // The full name never makes a second person. Without the copied names the player decides.
      await pool.query("UPDATE turns SET narration='Wick Farrow nods.' WHERE id=$1", [f.turnIds[2]]);
      await read(3, copied ? wick!.id : null, "Wick Farrow", "Wick Farrow nods.");
      expect(await people()).toMatchObject([{ id: wick!.id, lastObservedTurn: copied ? 3 : 2 }]);
      expect(await pending(f)).toMatchObject(copied ? [] : [{ reason: "identity_needs_review" }]);
    });
    it("asks the player when an unknown ID stands beside the name of a campaign character", async () => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane"), narration = "Aldous Vane nods.";
      await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
      await enqueueFrozen(f);
      expect(await runCastDiscoveryOnce({ workerId: "world", repository: createCastDiscoveryJobRepository(pool, () => true),
        extractor: { async extract() { return { version: 1, characters: [named("vane", "Aldous Vane", randomUUID(), narration)] }; } } })).toBe("complete");
      expect(await pending(f)).toEqual([{ local_key: "vane", reason: "identity_needs_review" }]);
      expect((await editorOf().detail(f.scope, aldous.id)).character.revision).toBe(aldous.revision);
    });
    it("requeues a failed job on retry and claims it", async () => {
      const f = await fixture(), { id, execution } = await enqueueFrozen(f);
      await pool.query("UPDATE campaign_cast_discovery_jobs SET status='failed',attempt=2,diagnostic_code='provider_failed' WHERE id=$1", [id]);
      const jobs = createCastDiscoveryJobRepository(pool, () => true), cast = await editorOf().current(f.scope);
      await jobs.retryFailed(f.scope, id, { expectedCastRevision: cast.revision, expectedBoundary: cast.boundary, idempotencyKey: "retry-confident" });
      const job = await jobs.claim("confident");
      expect(job).toMatchObject({ id, attempt: 1, retryGeneration: 1 });
      expect(job!.execution).toEqual(execution);
    });
    it.each(["supporting", "starting"] as const)("attaches a last name to a %s character and undoes it", async (kind) => {
      const f = await fixture(1, false), editor = editorOf();
      if (kind === "starting") await storeStartingProfile(pool, f.scope.campaignId, { name: "Aldous Vane", profile: {} });
      const starting = (await editor.initialize(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;
      const aldous = kind === "starting" ? starting : await create(f, "Aldous Vane");
      expect(aldous.name).toBe("Aldous Vane");
      const summary = await (await extracted(f, "The door opens. Vane nods.", [named("vane", "Vane", aldous.id, "Vane nods.")])).publish();
      expect(summary).toMatchObject({ accepted: 1, unresolved: 0, rejected: [] });
      expect(await attachments(f)).toEqual([expect.objectContaining({ characterId: aldous.id, basis: "unique_name",
        sourceRanges: [expect.objectContaining({ turnId: f.turnIds[0], narrationRevision: 0, paragraphId: "p1", start: 16, end: 26 })] })]);
      const detail = await editor.detail(f.scope, aldous.id);
      expect(detail.autoMatches).toHaveLength(1);
      expect(detail.character.aliases).toEqual([]);
      expect(detail.character).not.toHaveProperty("learnedAliases");
      await editor.detachAttachment(f.scope, aldous.id, detail.autoMatches[0]!.eventId, { expectedCastRevision: detail.revision,
        expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey: randomUUID() });
      expect((await editor.detail(f.scope, aldous.id)).autoMatches).toEqual([]);
    });
    it("holds a last name when a namesake appears after capture", async () => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane");
      const job = await extracted(f, "Vane nods.", [named("vane", "Vane", aldous.id, "Vane nods.")]);
      await create(f, "Elena Vane");
      expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 1 });
      expect(await pending(f)).toEqual([{ local_key: "vane", reason: "identity_needs_review" }]);
      expect(await attachments(f)).toEqual([]);
    });
    it("holds a last name when its person was merged and a namesake appears after capture", async () => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane"), target = await create(f, "Harbourmaster");
      const job = await extracted(f, "Vane nods.", [named("vane", "Vane", aldous.id, "Vane nods.")]);
      await merge(f, target.id, aldous.id, ["Aldous Vane"]);
      await create(f, "Elena Vane");
      expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 1 });
      expect(await attachments(f)).toEqual([]);
    });
    it("follows a full name through a merge after capture", async () => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane"), target = await create(f, "Harbourmaster");
      const job = await extracted(f, "Aldous Vane nods.", [named("vane", "Aldous Vane", aldous.id, "Aldous Vane nods.")]);
      await merge(f, target.id, aldous.id, ["Aldous Vane"]);
      expect(await job.publish()).toMatchObject({ accepted: 1, unresolved: 0 });
      expect((await editorOf().detail(f.scope, target.id)).autoMatches).toHaveLength(1);
    });
    it.each([[false, 0], [true, 1]] as const)("counts a world name as a namesake unless the matched person represents it (represented=%s)", async (represented, accepted) => {
      const f = await fixture();
      await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ entities: [{ id: "vane", kind: "npc", name: "Aldous Vane", aliases: [] }] })]);
      const characterId = represented ? (await withTransaction(pool, client => applyCastBatchWithClient(client, f.scope, { boundary, idempotencyKey: randomUUID(), commands: [
        { kind: "create", name: "Aldous Vane", aliases: [], origin: { kind: "world", worldVersionId: f.versionId, entityId: "vane" },
          evidence: { kind: "world", worldVersionId: f.versionId, sourcePath: "/entities/0" } }] }))).characterIds[0]!
        : (await create(f, "Corin Vane")).id;
      const summary = await (await extracted(f, "Vane nods.", [named("vane", "Vane", characterId, "Vane nods.")])).publish();
      expect(summary).toMatchObject({ accepted, unresolved: 1 - accepted });
    });
    it.each([[false, 1], [true, 0]] as const)("follows a taught word through a merge after capture only while nobody else has it (namesake=%s)", async (namesake, accepted) => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane"), target = await create(f, "Harbourmaster");
      await journal(f, { kind: "learn_alias", characterId: aldous.id, alias: "Vane", turnNumber: 1 });
      const job = await extracted(f, "Vane nods.", [named("vane", "Vane", aldous.id, "Vane nods.")]);
      await merge(f, target.id, aldous.id, []);
      if (namesake) await create(f, "Elena Vane");
      expect(await job.publish()).toMatchObject({ accepted, unresolved: 1 - accepted });
      expect(await attachments(f)).toHaveLength(accepted);
    });
    it.each([["Vane", 0], ["Fox", 1]] as const)("checks the taught word %s of the point-of-view character beside \"you\"", async (word, accepted) => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane"); await create(f, "Elena Vane");
      await journal(f, { kind: "learn_alias", characterId: aldous.id, alias: word, turnNumber: 1 });
      await pool.query("UPDATE turns SET pov_character_id=$2 WHERE id=$1", [f.turnIds[0], aldous.id]);
      const before = await editorOf().detail(f.scope, aldous.id), narration = `You turn as ${word} enters. ${word} wears a red cloak.`;
      const job = await extracted(f, narration, [{ ...named("word", word, aldous.id, narration), observations: [{ field: "state.clothing", value: "red cloak", mode: "fact",
        speakerCharacterId: null, paragraphId: "p1", quote: `${word} wears a red cloak.` }] }]);
      expect(await job.publish()).toMatchObject({ accepted, unresolved: 1 - accepted, rejected: [] });
      const after = await editorOf().detail(f.scope, aldous.id);
      if (accepted) {
        expect(after.character.profile).toMatchObject({ "state.clothing": "red cloak" });
        expect(after.autoMatches).toMatchObject([{ basis: "unique_name" }]);
      } else {
        expect(after.character).toEqual(before.character);
        expect(await attachments(f)).toEqual([]);
        expect(await pending(f)).toEqual([{ local_key: "word", reason: "identity_needs_review" }]);
      }
    });
    it.each(["capture", "publication"])("writes nothing to a character removed before %s that the passage names exactly", async (when) => {
      const f = await fixture(), editor = editorOf(), aldous = await create(f, "Aldous Vane");
      const remove = async () => {
        const detail = await editor.detail(f.scope, aldous.id);
        await editor.changeRemoval!(f.scope, aldous.id, "remove", { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, expectedCharacterRevision: detail.character.revision, idempotencyKey: randomUUID() });
      };
      if (when === "capture") await remove();
      const job = await extracted(f, "Aldous Vane nods.", [named("aldous", "Aldous Vane", aldous.id, "Aldous Vane nods.")]);
      if (when === "publication") await remove();
      expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 1, rejected: [] });
      expect(await attachments(f)).toEqual([]);
      // Publication keeps no review item for a removed character.
      expect(await pending(f)).toEqual([]);
    });
    it.each([false, true])("matches a Learned alias unless it was forgotten after capture (forgotten=%s)", async (forgotten) => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane");
      await journal(f, { kind: "learn_alias", characterId: aldous.id, alias: "the Grey Fox", turnNumber: 1 });
      const job = await extracted(f, "Near the door the Grey Fox nods.", [named("fox", "the Grey Fox", aldous.id, "the Grey Fox nods.")]);
      if (forgotten) await journal(f, { kind: "forget_alias", characterId: aldous.id, alias: "the Grey Fox" });
      await job.publish();
      expect(await pending(f)).toEqual(forgotten ? [{ local_key: "fox", reason: "identity_needs_review" }] : []);
      expect(await attachments(f)).toHaveLength(forgotten ? 0 : 1);
    });
    it("never accepts in the one-by-one recheck what the whole response held", async () => {
      const f = await fixture(), aldous = await create(f, "Aldous Vane");
      // Each candidate would pass alone; together they compete for one person.
      const job = await extracted(f, "Near the door Aldous waits. Nearby Vane nods.", [
        named("first", "Aldous", aldous.id, "Near the door Aldous waits."), named("last", "Vane", aldous.id, "Nearby Vane nods.")]);
      expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 2 });
      expect(await pending(f)).toEqual([{ local_key: "first", reason: "identity_needs_review" }, { local_key: "last", reason: "identity_needs_review" }]);
      expect(await attachments(f)).toEqual([]);
    });
    it.each(["strict", "unique_name", "confident_v3"] as const)("applies a Non-character rule set after admission to %s work", async (identityPolicy) => {
      const f = await fixture();
      const job = await extracted(f, "The Night Watch passes. Sera waits.", [named("watch", "The Night Watch", null, "The Night Watch passes."),
        named("sera", "Sera", null, "Sera waits.")], identityPolicy);
      await pool.query("UPDATE campaigns SET non_character_rules=$2::jsonb WHERE id=$1", [f.scope.campaignId, JSON.stringify(["night watch"])]);
      expect(await job.publish()).toMatchObject({ accepted: 1, unresolved: 0, rejected: [{ localKey: "watch", code: "non_character_rule" }] });
      expect(await pending(f)).toEqual([]);
      expect((await editorOf().current(f.scope)).characters.filter(person => person.origin.kind === "discovered").map(person => person.name)).toEqual(["Sera"]);
    });
    it.each([false, true])("keeps unique_name results with an empty rule list (Learned alias=%s)", async (learned) => {
      const f = await fixture(), mara = await create(f, "Mara Venn");
      if (learned) await journal(f, { kind: "learn_alias", characterId: mara.id, alias: "the Widow", turnNumber: 1 });
      const job = await extracted(f, "Mara Venn waits. Near her the Widow nods. The manager leaves. Venn turns.", [named("exact", "Mara Venn", mara.id, "Mara Venn waits."),
        named("learned", "the Widow", mara.id, "Near her the Widow nods."), named("role", "The manager", null, "The manager leaves."), named("part", "Venn", mara.id, "Venn turns.")], "unique_name");
      expect(await job.publish()).toMatchObject({ accepted: 2, unresolved: 2, rejected: [] });
      expect(await pending(f)).toEqual([{ local_key: "learned", reason: "identity_needs_review" }, { local_key: "part", reason: "identity_needs_review" }]);
      expect(await attachments(f)).toEqual([expect.objectContaining({ characterId: mara.id, basis: "unique_name" })]);
      expect((await editorOf().current(f.scope)).characters.filter(person => person.origin.kind === "discovered").map(person => person.name)).toEqual(["The manager"]);
    });
    describe("several cited passages", () => {
      const cited = (characterId: string | null, quotes: [paragraphId: string, quote: string][]): CastDiscoveryCandidate =>
        ({ ...named("aldous", "Aldous Vane", characterId, ""), identityEvidence: quotes.map(([paragraphId, quote]) => ({ paragraphId, quote })) });
      const mentionQuotes = async (f: Fixture) => (await pool.query(`SELECT p->'command'->'evidence'->>'quote' quote FROM campaign_cast_events e, jsonb_array_elements(e.payload) WITH ORDINALITY x(p,n)
        WHERE e.campaign_id=$1 AND p->'command'->>'kind'='mention' ORDER BY e.created_at,n`, [f.scope.campaignId])).rows.map(row => row.quote);
      const places = [
        ["different paragraphs", "Aldous Vane nods.\n\nAldous Vane leaves.", [["p1", "Aldous Vane nods."], ["p2", "Aldous Vane leaves."]]],
        ["the same paragraph", "Aldous Vane nods. Aldous Vane leaves.", [["p1", "Aldous Vane nods."], ["p1", "Aldous Vane leaves."]]]
      ] as [string, string, [string, string][]][];
      const cases = (["unique_name", "confident_v3"] as const).flatMap(policy => places.map(place => [policy, ...place] as const));

      it.each(cases)("attaches and undoes a %s match that cites %s", async (policy, _label, narration, quotes) => {
        const f = await fixture(1, false), editor = editorOf(), aldous = await create(f, "Aldous Vane");
        expect(await (await extracted(f, narration, [cited(aldous.id, quotes)], policy)).publish()).toMatchObject({ accepted: 1, unresolved: 0, rejected: [] });
        expect(await mentionQuotes(f)).toEqual(quotes.map(([, quote]) => quote));
        const detail = await editor.detail(f.scope, aldous.id);
        expect(detail.autoMatches).toHaveLength(1);
        expect(detail.autoMatches[0]!.sourceRanges.map(range => range.paragraphId)).toEqual(quotes.map(([paragraphId]) => paragraphId));
        expect(detail.character).toMatchObject({ aliases: [] });
        await editor.detachAttachment(f.scope, aldous.id, detail.autoMatches[0]!.eventId, { expectedCastRevision: detail.revision,
          expectedCharacterRevision: detail.character.revision, expectedBoundary: detail.boundary, idempotencyKey: randomUUID() });
        const after = await editor.detail(f.scope, aldous.id);
        expect(after.autoMatches).toEqual([]);
        expect(after.identityEvents.filter(event => event.eventId === detail.autoMatches[0]!.eventId)).toEqual([]);
        const [back] = (await pool.query("SELECT proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND reason='detached_attachment'", [f.scope.campaignId])).rows;
        // The review item that undo creates cites the first passage.
        expect(back.proposal.identityEvidence).toEqual([{ paragraphId: quotes[0]![0], quote: quotes[0]![1] }]);
      });
      it.each(cases)("seeds a world character from a %s match that cites %s", async (policy, _label, narration, quotes) => {
        const f = await fixture();
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ world: { title: "Fixture" },
          playableCharacters: [{ id: "aldous", name: "Aldous Vane", characterText: "A guide", campaignUse: "supporting" }] })]);
        await pool.query("UPDATE campaigns SET first_appearance_eligible=true WHERE id=$1", [f.scope.campaignId]);
        const { job } = await extracted(f, narration, [cited(null, quotes)], policy);
        expect(await createCastDiscoveryJobRepository(pool, () => true).publish(job, (client, current) => applyValidatedCastDiscovery(client,
          { ...current, execution: { ...current.execution, admission: { ...current.execution.admission!, castPresetsEnabled: true } } }, true))).toBe("complete");
        const seeded = (await editorOf().current(f.scope)).characters.find(person => person.origin.kind === "world")!;
        expect(seeded.campaignProfile).toBeDefined();
        const [match] = (await editorOf().detail(f.scope, seeded.id)).autoMatches;
        expect(match).toMatchObject({ basis: "unique_world_name" });
        expect(match!.sourceRanges).toHaveLength(2);
        expect(await mentionQuotes(f)).toEqual(quotes.map(([, quote]) => quote));
      });
      it.each(["unique_name", "confident_v3"] as const)("holds a %s match when one of its quotes repeats", async (policy) => {
        const f = await fixture(), aldous = await create(f, "Aldous Vane");
        const job = await extracted(f, "Aldous Vane leaves. Aldous Vane nods. Aldous Vane nods.", [cited(aldous.id, [["p1", "Aldous Vane leaves."], ["p1", "Aldous Vane nods."]])], policy);
        expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 1 });
        expect(await pending(f)).toEqual([{ local_key: "aldous", reason: "identity_changed" }]);
        expect(await attachments(f)).toEqual([]);
        expect(await mentionQuotes(f)).toEqual([]);
      });
      it("still holds the same match under the strict policy", async () => {
        const f = await fixture(), aldous = await create(f, "Aldous Vane"), [, narration, quotes] = places[0]!;
        expect(await (await extracted(f, narration, [cited(aldous.id, quotes)], "strict")).publish()).toMatchObject({ accepted: 0, unresolved: 1 });
        expect(await attachments(f)).toEqual([]);
      });
      it("writes one mention for a new character, which has no match to undo", async () => {
        const f = await fixture(), [, narration, quotes] = places[0]!;
        expect(await (await extracted(f, narration, [cited(null, quotes)])).publish()).toMatchObject({ accepted: 1 });
        expect(await attachments(f)).toEqual([]);
        expect(await mentionQuotes(f)).toEqual(["Aldous Vane nods."]);
      });
      it("writes nothing when the same chunk is applied again", async () => {
        const f = await fixture(), aldous = await create(f, "Aldous Vane"), [, narration, quotes] = places[0]!;
        const characters = [cited(aldous.id, quotes)], { job, publish } = await extracted(f, narration, characters);
        const identities = await withTransaction(pool, client => captureCastDiscoveryIdentities(client, f.scope));
        await publish();
        const revision = (await editorOf().current(f.scope)).revision;
        await withTransaction(pool, client => applyValidatedCastDiscovery(client, { ...job, output: { version: 1, characters }, identities }, false));
        expect((await editorOf().current(f.scope)).revision).toBe(revision);
        expect(await attachments(f)).toHaveLength(1);
        expect(await mentionQuotes(f)).toHaveLength(2);
      });
    });
    describe("confirmed matches", () => {
      /** Holds one candidate for review at a turn and returns its id. The strict policy also holds an exact name. */
      async function review(f: Fixture, turnNumber: number, name: string, characterId: string, narration: string, quotes = [narration]) {
        const candidate = { ...named(randomUUID(), name, characterId, quotes[0]!), identityEvidence: quotes.map(quote => ({ paragraphId: "p1", quote })) };
        expect(await (await extracted(f, narration, [candidate], "strict", turnNumber)).publish()).toMatchObject({ accepted: 0, unresolved: 1 });
        return (await pool.query("SELECT id FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND local_key=$2", [f.scope.campaignId, candidate.localKey])).rows[0].id as string;
      }
      async function confirm(f: Fixture, candidateId: string, characterId: string) {
        const current = await editorOf().current(f.scope);
        const request = { action: "attach" as const, characterId, expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() };
        return { request, result: await editorOf().resolveCandidate(f.scope, candidateId, request) };
      }
      async function fence(scope: Fixture["scope"], characterId: string) {
        const detail = await editorOf().detail(scope, characterId);
        return { expectedCastRevision: detail.revision, expectedBoundary: detail.boundary, expectedCharacterRevision: detail.character.revision, idempotencyKey: randomUUID() };
      }
      const undo = async (scope: Fixture["scope"], characterId: string, eventId: string) =>
        editorOf().detachAttachment(scope, characterId, eventId, await fence(scope, characterId));
      const forget = async (f: Fixture, characterId: string, alias: string) => editorOf().forgetAlias(f.scope, characterId, { ...await fence(f.scope, characterId), alias });
      const learned = async (scope: Fixture["scope"], characterId: string) => (await editorOf().detail(scope, characterId)).character.learnedAliases;
      const matches = async (scope: Fixture["scope"], characterId: string) => (await editorOf().detail(scope, characterId)).autoMatches;
      const returned = async (scope: Fixture["scope"]) => (await pool.query(
        "SELECT proposal FROM campaign_cast_discovery_candidates WHERE campaign_id=$1 AND reason='detached_attachment' ORDER BY created_at,id", [scope.campaignId])).rows.map(row => row.proposal);
      const starting = async (f: Fixture) => (await editorOf().current(f.scope)).characters.find(person => person.origin.kind === "protagonist")!;

      it("teaches the phrase once, matches it next turn and undoes each match on its own", async () => {
        const f = await fixture(5), aldous = await create(f, "Aldous Vane");
        const item = await review(f, 3, "your father", aldous.id, "Your father nods.");
        const { request, result } = await confirm(f, item, aldous.id);
        expect(result.character.learnedAliases).toEqual([{ alias: "your father", learnedFromTurn: 3 }]);
        // The same request returns the same result and writes nothing.
        const revision = (await editorOf().current(f.scope)).revision;
        expect(await editorOf().resolveCandidate(f.scope, item, request)).toEqual(result);
        expect((await editorOf().current(f.scope)).revision).toBe(revision);
        const [confirmed] = await matches(f.scope, aldous.id);
        expect(confirmed).toMatchObject({ confirmed: true, basis: "unique_name", turnNumber: 3, quote: "Your father nods." });
        expect(await (await extracted(f, "Your father leaves.", [named("next", "Your father", aldous.id, "Your father leaves.")], "confident_v3", 4)).publish())
          .toMatchObject({ accepted: 1, unresolved: 0 });
        const automatic = (await matches(f.scope, aldous.id)).find(match => match.turnNumber === 4)!;
        expect(automatic).not.toHaveProperty("confirmed");
        // An automatic match teaches nothing.
        expect(await learned(f.scope, aldous.id)).toEqual([{ alias: "your father", learnedFromTurn: 3 }]);
        const undone = await undo(f.scope, aldous.id, confirmed!.eventId);
        expect(undone.character).not.toHaveProperty("learnedAliases");
        expect(await returned(f.scope)).toMatchObject([{ name: "your father", aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "Your father nods." }] }]);
        expect((await matches(f.scope, aldous.id)).map(match => match.eventId)).toEqual([automatic.eventId]);
        await undo(f.scope, aldous.id, automatic.eventId);
        expect(await matches(f.scope, aldous.id)).toEqual([]);
      });
      it.each([
        ["an exact name", "Aldous Vane", "Aldous Vane nods."],
        ["a pronoun", "he", "He nods."],
        ["another Cast member's name", "Mara", "Mara nods."],
        ["a world-only name", "Corin", "Corin nods."]
      ])("confirms %s without teaching it, and undoes it", async (_label, name, narration) => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"); await create(f, "Mara");
        await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ entities: [{ id: "corin", kind: "npc", name: "Corin", aliases: [] }] })]);
        const { result } = await confirm(f, await review(f, 3, name, aldous.id, narration), aldous.id);
        expect(result.character).not.toHaveProperty("learnedAliases");
        const [match] = await matches(f.scope, aldous.id);
        expect(match).toMatchObject({ confirmed: true, turnNumber: 3 });
        await undo(f.scope, aldous.id, match!.eventId);
        expect(await matches(f.scope, aldous.id)).toEqual([]);
        expect(await returned(f.scope)).toMatchObject([{ name: "Aldous Vane", aliases: [] }]);
      });
      it.each(["another Cast member", "a world-only character", "a character merged into another"])("confirms a surname shared with %s without teaching it", async (who) => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane");
        if (who === "a world-only character") await pool.query("UPDATE world_versions SET content=$2 WHERE id=$1", [f.versionId, JSON.stringify({ entities: [{ id: "corin", kind: "npc", name: "Corin Vane", aliases: [] }] })]);
        else {
          const elena = await create(f, "Elena Vane");
          if (who === "a character merged into another") await merge(f, (await create(f, "Harbourmaster")).id, elena.id, ["Elena Vane"]);
        }
        const { result } = await confirm(f, await review(f, 2, "Vane", aldous.id, "Vane nods."), aldous.id);
        expect(result.character).not.toHaveProperty("learnedAliases");
        expect(await matches(f.scope, aldous.id)).toMatchObject([{ confirmed: true, turnNumber: 2 }]);
        // The next "Elena Vane" is not Aldous, whatever the model says.
        expect(await (await extracted(f, "Elena Vane nodded.", [named("next", "Vane", aldous.id, "Elena Vane nodded.")], "confident_v3", 3)).publish()).toMatchObject({ accepted: 0, unresolved: 1 });
      });
      it("stops using a taught surname when a namesake joins the cast", async () => {
        const f = await fixture(4), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 2, "Vane", aldous.id, "Vane nods."), aldous.id);
        expect(await learned(f.scope, aldous.id)).toEqual([{ alias: "Vane", learnedFromTurn: 2 }]);
        expect(await (await extracted(f, "Vane leaves.", [named("before", "Vane", aldous.id, "Vane leaves.")], "confident_v3", 3)).publish()).toMatchObject({ accepted: 1 });
        await create(f, "Elena Vane");
        expect(await (await extracted(f, "Vane returns.", [named("after", "Vane", aldous.id, "Vane returns.")], "confident_v3", 4)).publish()).toMatchObject({ accepted: 0, unresolved: 1 });
        expect(await pending(f)).toEqual([{ local_key: "after", reason: "identity_needs_review" }]);
      });
      it("teaches a nickname nobody else has and matches it next turn", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"); await create(f, "Mara");
        await confirm(f, await review(f, 2, "Fox", aldous.id, "Then Fox nods."), aldous.id);
        expect(await learned(f.scope, aldous.id)).toEqual([{ alias: "Fox", learnedFromTurn: 2 }]);
        expect(await (await extracted(f, "Then Fox leaves.", [named("next", "Fox", aldous.id, "Then Fox leaves.")], "confident_v3", 3)).publish()).toMatchObject({ accepted: 1, unresolved: 0 });
      });
      it.each([["an exact name", "Aldous Vane", "Aldous Vane nods."], ["a Learned alias it still holds", "your father", "Your father nods."]])(
        "does not suggest the character an automatic match by %s was undone from", async (_label, name, narration) => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"), target = await create(f, "Harbourmaster");
        await journal(f, { kind: "learn_alias", characterId: aldous.id, alias: "your father", turnNumber: 1 });
        await (await extracted(f, narration, [named("match", name, aldous.id, narration)], "confident_v3", 2)).publish();
        await undo(f.scope, aldous.id, (await matches(f.scope, aldous.id))[0]!.eventId);
        expect(await learned(f.scope, aldous.id)).toEqual([{ alias: "your father", learnedFromTurn: 1 }]);
        const item = async () => (await editorOf().candidates(f.scope, { view: "review" })).candidates.find(candidate => candidate.reason === "detached_attachment")!;
        expect(await item()).toMatchObject({ proposal: { name }, suggestion: { answer: null, targets: [] } });
        expect(await item()).not.toHaveProperty("suggestedCharacterId");
        if (name !== "Aldous Vane") return;
        // The rejected character is followed through a merge, and a namesake is offered but not chosen.
        await merge(f, target.id, aldous.id, ["Aldous Vane"]);
        expect(await item()).toMatchObject({ suggestion: { answer: null, targets: [] } });
        expect(await item()).not.toHaveProperty("suggestedCharacterId");
        const namesake = await create(f, "Aldous Vane");
        expect((await item()).suggestion).toEqual({ answer: null, targets: [{ characterId: namesake.id, reason: "exact_name" }] });
      });
      it("resolves a quote that repeats in its paragraph without a match or an alias", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane");
        const { result } = await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods. Your father nods.", ["Your father nods."]), aldous.id);
        expect(result.character).not.toHaveProperty("learnedAliases");
        expect(await attachments(f)).toEqual([]);
      });
      it("keeps every cited passage in the match", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods. Later your father leaves.", ["Your father nods.", "Later your father leaves."]), aldous.id);
        const [match] = await matches(f.scope, aldous.id);
        expect(match!.sourceRanges).toMatchObject([{ start: 0, end: 17 }, { start: 18, end: 43 }]);
        await undo(f.scope, aldous.id, match!.eventId);
        expect(await matches(f.scope, aldous.id)).toEqual([]);
      });
      it("confirms a passage from a paragraph that was split for extraction", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"), item = await review(f, 3, "your father", aldous.id, "Your father nods.");
        await pool.query(`UPDATE campaign_cast_discovery_candidates SET source=jsonb_set(source,'{paragraphs,0,id}','"p1.s0"'),
          proposal=jsonb_set(proposal,'{identityEvidence,0,paragraphId}','"p1.s0"') WHERE id=$1`, [item]);
        await confirm(f, item, aldous.id);
        expect(await matches(f.scope, aldous.id)).toMatchObject([{ confirmed: true, quote: "Your father nods.", sourceRanges: [{ paragraphId: "p1" }] }]);
      });
      it("keeps an alias that was taught again by a later match", async () => {
        const f = await fixture(5), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods."), aldous.id);
        const [first] = await matches(f.scope, aldous.id);
        await forget(f, aldous.id, "YOUR father");
        expect(await learned(f.scope, aldous.id)).toBeUndefined();
        // Forgetting changes future turns only.
        expect(await matches(f.scope, aldous.id)).toHaveLength(1);
        await confirm(f, await review(f, 5, "your father", aldous.id, "Your father returns."), aldous.id);
        await undo(f.scope, aldous.id, first!.eventId);
        expect(await learned(f.scope, aldous.id)).toEqual([{ alias: "your father", learnedFromTurn: 5 }]);
        expect((await matches(f.scope, aldous.id)).map(match => match.turnNumber)).toEqual([5]);
      });
      it("sends a job captured before the alias was forgotten to review", async () => {
        const f = await fixture(4), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods."), aldous.id);
        const job = await extracted(f, "Your father leaves.", [named("late", "Your father", aldous.id, "Your father leaves.")], "confident_v3", 4);
        await forget(f, aldous.id, "your father");
        expect(await job.publish()).toMatchObject({ accepted: 0, unresolved: 1 });
        expect(await pending(f)).toEqual([{ local_key: "late", reason: "identity_needs_review" }]);
        expect(await attachments(f)).toHaveLength(1);
      });
      it("undoes a match after its character was renamed and merged", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"), target = await create(f, "Harbourmaster");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods."), aldous.id);
        await editorOf().edit(f.scope, aldous.id, { ...await fence(f.scope, aldous.id), name: "Old Aldous" });
        await merge(f, target.id, aldous.id, []);
        await expect(forget(f, aldous.id, "your father")).rejects.toMatchObject({ code: "cast_character_merged" });
        const [match] = await matches(f.scope, target.id);
        expect(match).toMatchObject({ confirmed: true });
        await undo(f.scope, target.id, match!.eventId);
        expect(await learned(f.scope, aldous.id)).toBeUndefined();
        expect(await returned(f.scope)).toMatchObject([{ name: "your father" }]);
      });
      it("undoes a match after its character was removed", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods."), aldous.id);
        await editorOf().changeRemoval!(f.scope, aldous.id, "remove", await fence(f.scope, aldous.id));
        await expect(forget(f, aldous.id, "your father")).rejects.toMatchObject({ code: "cast_character_removed" });
        await undo(f.scope, aldous.id, (await matches(f.scope, aldous.id))[0]!.eventId);
        expect(await learned(f.scope, aldous.id)).toBeUndefined();
        expect(await returned(f.scope)).toMatchObject([{ name: "your father" }]);
      });
      it("does not turn the confirmation marker into an alias when the Starting Character is renamed", async () => {
        const f = await fixture(3);
        const rename = (name: string) => storeStartingProfile(pool, f.scope.campaignId, { name, profile: {} });
        await rename("Iven");
        const iven = await starting(f);
        expect(iven.name).toBe("Iven");
        await confirm(f, await review(f, 3, "he", iven.id, "He nods."), iven.id);
        await rename("Ivo");
        expect(await learned(f.scope, iven.id)).toBeUndefined();
        const [match] = await matches(f.scope, iven.id);
        expect(match).toMatchObject({ confirmed: true });
        await undo(f.scope, iven.id, match!.eventId);
        expect(await returned(f.scope)).toMatchObject([{ name: "Ivo" }]);
      });
      it("teaches, forgets and undoes on the Starting Character", async () => {
        const f = await fixture(5), iven = await starting(f);
        await confirm(f, await review(f, 3, "the courier", iven.id, "Nearby the courier nods."), iven.id);
        expect(await learned(f.scope, iven.id)).toEqual([{ alias: "the courier", learnedFromTurn: 3 }]);
        await forget(f, iven.id, "the courier");
        expect(await learned(f.scope, iven.id)).toBeUndefined();
        await confirm(f, await review(f, 5, "the courier", iven.id, "Nearby the courier waits."), iven.id);
        await undo(f.scope, iven.id, (await matches(f.scope, iven.id)).find(match => match.turnNumber === 5)!.eventId);
        expect(await learned(f.scope, iven.id)).toBeUndefined();
        expect((await matches(f.scope, iven.id)).map(match => match.turnNumber)).toEqual([3]);
      });
      it("drops the alias when the story rewinds to before the confirm", async () => {
        const f = await fixture(5), iven = await starting(f);
        await confirm(f, await review(f, 3, "the courier", iven.id, "Nearby the courier nods."), iven.id);
        await withTransaction(pool, async client => {
          await client.query("UPDATE campaigns SET active_turn_number=4 WHERE id=$1", [f.scope.campaignId]);
          await applyCastBoundaryChange(client, f.scope, { turnNumber: 4, changeKey: "rewind-confirm" });
        });
        expect(await learned(f.scope, iven.id)).toBeUndefined();
        // The passage belongs to a kept turn, so it stays matched and can still be undone.
        const [match] = await matches(f.scope, iven.id);
        await undo(f.scope, iven.id, match!.eventId);
        expect(await matches(f.scope, iven.id)).toEqual([]);
      });
      it.each([["branch", "supporting"], ["archive", "supporting"], ["branch", "starting"], ["archive", "starting"]] as const)(
        "carries the alias, its confirmation and its undo through a %s (%s character)", async (mode, kind) => {
        const f = await fixture(3), person = kind === "starting" ? await starting(f) : await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", person.id, "Your father nods."), person.id);
        const copy = await fixture(3, false), turns = new Map(f.turnIds.map((id, index) => [id, copy.turnIds[index]!]));
        await pool.query("UPDATE turns SET narration='Your father nods.' WHERE id=$1", [copy.turnIds[2]]);
        const { characterIds } = await withTransaction(pool, async client => mode === "branch" ? copyCampaignCast(client, f.scope, copy.scope, 3, turns)
          : importCampaignCast(client, copy.scope, JSON.parse(JSON.stringify(await exportCampaignCast(client, f.scope))), { turns, worlds: new Map() }));
        const copied = characterIds.get(person.id)!;
        expect(await learned(copy.scope, copied)).toEqual([{ alias: "your father", learnedFromTurn: 3 }]);
        const [match] = await matches(copy.scope, copied);
        expect(match).toMatchObject({ confirmed: true });
        await undo(copy.scope, copied, match!.eventId);
        expect(await learned(copy.scope, copied)).toBeUndefined();
        expect(await returned(copy.scope)).toMatchObject([{ name: "your father" }]);
        // The undone match still exports.
        expect((await withTransaction(pool, client => exportCampaignCast(client, copy.scope)))!.formatVersion).toBe(7);
      });
      describe("after the introduction is corrected away", () => {
        /** Discovers Aldous in turn 1 and confirms a match in turn 3. */
        async function introduced(form: string, narration: string) {
          const f = await fixture(3);
          expect(await (await extracted(f, "Aldous Vane waits.", [named("aldous", "Aldous Vane", null, "Aldous Vane waits.")])).publish()).toMatchObject({ accepted: 1 });
          const aldous = (await editorOf().current(f.scope)).characters.find(person => person.origin.kind === "discovered")!;
          await confirm(f, await review(f, 3, form, aldous.id, narration), aldous.id);
          return { f, aldous, match: (await matches(f.scope, aldous.id))[0]! };
        }
        const correct = (f: Fixture, turnNumber: number, narration: string) => withTransaction(pool, async client => {
          await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
            SELECT owner_user_id,campaign_id,id,1,$2,$3,'user_edit',owner_user_id FROM turns WHERE id=$1`,
          [f.turnIds[turnNumber - 1], narration, sha256((await client.query("SELECT narration FROM turns WHERE id=$1", [f.turnIds[turnNumber - 1]])).rows[0].narration)]);
          await applyCastBoundaryChange(client, f.scope, { turnNumber: 3, changeKey: `correct-${turnNumber}` });
        });
        const present = async (f: Fixture, id: string) => (await editorOf().current(f.scope)).characters.find(person => person.id === id);
        const forms = [["a taught form", "your father", "Your father nods."], ["a confirmation marker", "he", "He nods."]] as const;

        it.each(forms)("drops the character when its match by %s was undone", async (_label, form, narration) => {
          const { f, aldous, match } = await introduced(form, narration);
          await undo(f.scope, aldous.id, match.eventId);
          await correct(f, 1, "Nobody waits.");
          expect(await present(f, aldous.id)).toBeUndefined();
        });
        it.each(forms)("drops the character when the turn matched by %s is corrected too", async (_label, form, narration) => {
          const { f, aldous } = await introduced(form, narration);
          await correct(f, 3, "Nobody nods.");
          await correct(f, 1, "Nobody waits.");
          expect(await present(f, aldous.id)).toBeUndefined();
        });
        it.each(forms)("keeps the character while its match by %s is live", async (_label, form, narration) => {
          const { f, aldous } = await introduced(form, narration);
          await correct(f, 1, "Nobody waits.");
          expect(await present(f, aldous.id)).toMatchObject({ name: "Aldous Vane", lastObservedTurn: 3 });
          expect(await matches(f.scope, aldous.id)).toMatchObject([{ confirmed: true, turnNumber: 3 }]);
        });
        it("exports an undone match whose turn was corrected, and the alias stays forgotten", async () => {
          const { f, aldous, match } = await introduced("your father", "Your father nods.");
          await undo(f.scope, aldous.id, match.eventId);
          await correct(f, 3, "Nobody nods.");
          const copy = await fixture(3, false), turns = new Map(f.turnIds.map((id, index) => [id, copy.turnIds[index]!]));
          await pool.query("UPDATE turns SET narration='Aldous Vane waits.' WHERE id=$1", [copy.turnIds[0]]);
          const { characterIds } = await withTransaction(pool, async client =>
            importCampaignCast(client, copy.scope, JSON.parse(JSON.stringify(await exportCampaignCast(client, f.scope))), { turns, worlds: new Map() }));
          const copied = await present(copy, characterIds.get(aldous.id)!);
          expect(copied).toMatchObject({ name: "Aldous Vane" });
          expect(copied).not.toHaveProperty("learnedAliases");
        });
      });
      it("returns the same result when an undo that forgets an alias is sent again", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane");
        await confirm(f, await review(f, 3, "your father", aldous.id, "Your father nods."), aldous.id);
        const [match] = await matches(f.scope, aldous.id), request = await fence(f.scope, aldous.id);
        const first = await editorOf().detachAttachment(f.scope, aldous.id, match!.eventId, request);
        expect(first.character).not.toHaveProperty("learnedAliases");
        const revision = (await editorOf().current(f.scope)).revision;
        expect(await editorOf().detachAttachment(f.scope, aldous.id, match!.eventId, request)).toEqual(first);
        expect((await editorOf().current(f.scope)).revision).toBe(revision);
        expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_events e, jsonb_array_elements(e.payload) p WHERE e.campaign_id=$1 AND p->'command'->>'kind'='forget_alias'", [f.scope.campaignId])).rows[0].n).toBe(1);
        expect(await returned(f.scope)).toHaveLength(1);
      });
      it("confirms a match when the Starting Character's stored name holds dice notation", async () => {
        const f = await fixture(3), iven = await starting(f), item = await review(f, 3, "he", iven.id, "He nods.");
        const stored = { name: "Iven 2d6", profile: { identity: { aliases: ["Roller 3d8", "The Fox"] } } };
        await storeStartingProfile(pool, f.scope.campaignId, stored);
        expect((await editorOf().current(f.scope)).characters.find(person => person.id === iven.id)).toMatchObject({ name: "Iven", aliases: ["The Fox"] });
        await confirm(f, item, iven.id);
        expect(await matches(f.scope, iven.id)).toEqual([expect.objectContaining({ confirmed: true })]);
        expect(await pending(f)).toHaveLength(0);
        // Only the cast projection is cleaned; the player's own profile keeps its text.
        expect((await storedStartingProfile(pool, f.scope.campaignId)).character_profile).toEqual(stored);
      });
      it("accepts learn_alias only with a match for the same character", async () => {
        const f = await fixture(3), aldous = await create(f, "Aldous Vane"), mara = await create(f, "Mara");
        const current = await editorOf().current(f.scope), learn: CastCommand = { kind: "learn_alias", characterId: aldous.id, alias: "the Fox", turnNumber: 3 };
        const attachment = (characterId: string) => ({ attachment: { characterId, basis: "unique_name" as const, sourceRanges: [] } });
        const apply = (command: CastCommand, options = {}) => withTransaction(pool, client => applyCastBatchWithClient(client, f.scope,
          { boundary: current.boundary, idempotencyKey: randomUUID(), commands: [command] }, options));
        await expect(apply(learn)).rejects.toThrow(/not available/);
        await expect(apply(learn, attachment(mara.id))).rejects.toThrow(/not available/);
        await expect(apply({ kind: "forget_alias", characterId: aldous.id, alias: "the Fox" }, attachment(aldous.id))).rejects.toThrow(/not available/);
      });
    });
    it("requeues a corrected source under its frozen execution and claims it", async () => {
      const f = await fixture(), { id: priorId, execution } = await enqueueFrozen(f);
      await withTransaction(pool, async (client) => {
        await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
          SELECT owner_user_id,campaign_id,turn_id,1,'Iven has green eyes.',source_hash,'user_edit',owner_user_id FROM campaign_cast_discovery_jobs WHERE id=$1`, [priorId]);
        await applyCastBoundaryChange(client, f.scope, { turnNumber: 1, changeKey: "confident-correction" });
      });
      const rows = (await pool.query("SELECT id,status,narration_revision,execution_snapshot FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY created_at", [f.scope.campaignId])).rows;
      expect(rows).toMatchObject([{ id: priorId, status: "cancelled", narration_revision: 0 }, { status: "queued", narration_revision: 1 }]);
      expect(rows[1].execution_snapshot).toEqual(rows[0].execution_snapshot);
      const job = await createCastDiscoveryJobRepository(pool, () => true).claim("confident");
      expect(job!.id).toBe(rows[1].id);
      expect(job!.execution).toEqual(execution);
    });
    it("schedules and claims a history scan", async () => {
      const f = await fixture(), execution = await frozenExecution(f, "confident_v3"), scans = createCastBackfillRepository(pool, () => true);
      const scan = await scans.start(f.scope, { fromTurn: 1, throughTurn: 1, expectedBoundary: boundary, idempotencyKey: "confident-scan" }, execution);
      expect(await scans.scheduleNext()).toBe(true);
      expect((await scans.get(f.scope, scan.id)).status).toBe("running");
      const job = await createCastDiscoveryJobRepository(pool, () => true, () => true).claim("confident-scan");
      expect(job!.scope).toEqual(f.scope);
      expect(job!.execution).toEqual(execution);
    });
    it("reads the campaign's matching settings for its owner only", async () => {
      const f = await fixture();
      expect(await readCampaignMatchingSettings(pool, f.scope)).toEqual({ characterMatching: null, nonCharacterRules: [] });
      await pool.query("UPDATE campaigns SET character_matching='strict',non_character_rules=$2::jsonb WHERE id=$1", [f.scope.campaignId, JSON.stringify(["the crowd"])]);
      expect(await readCampaignMatchingSettings(pool, f.scope)).toEqual({ characterMatching: "strict", nonCharacterRules: ["the crowd"] });
      await expect(readCampaignMatchingSettings(pool, { ...f.scope, ownerUserId: randomUUID() })).rejects.toMatchObject({ code: "cast_not_found" });
    });
  });

  it("serializes a campaign in source order, waits for a retry, then skips past a failed gap", async () => {
    const f = await fixture(2); await f.enqueue(1); await f.enqueue(0);
    const repo = createCastDiscoveryJobRepository(pool, () => true);
    const claims = await Promise.all([repo.claim("a"), repo.claim("b")]);
    const first = claims.find(Boolean)!;
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(first.source.turnNumber).toBe(1);
    expect(await repo.fail(first, "provider_timeout")).toBe(true);
    // A turn waiting for its automatic retry still holds later turns back.
    expect(await repo.claim("a")).toBeNull();
    await pool.query("UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp()-interval '1 second' WHERE id=$1", [first.id]);
    const retry = (await repo.claim("a"))!;
    expect(retry.attempt).toBe(2);
    await repo.fail(retry, "provider_timeout");
    expect((await pool.query("SELECT status,diagnostic_code FROM campaign_cast_discovery_jobs WHERE id=$1", [first.id])).rows[0])
      .toEqual({ status: "failed", diagnostic_code: "provider_timeout" });
    // Once it has failed for good it stays a gap, and later turns keep being tracked.
    const next = (await repo.claim("a"))!;
    expect(next.source.turnNumber).toBe(2);
  });

  it("reports a skipped failed gap while later turns complete", async () => {
    const f = await fixture(3); await f.enqueue(0);
    const failed = await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client,
      { scope: f.scope, turnId: f.turnIds[1]!, enabled: true, admissionUnavailable: true }));
    await f.enqueue(2);
    const repo = createCastDiscoveryJobRepository(pool, () => true);
    for (const turnNumber of [1, 3]) {
      const claim = (await repo.claim("worker"))!;
      expect(claim.source.turnNumber).toBe(turnNumber);
      await repo.checkpoint(claim, emptyOutput); await repo.publish(claim, applied);
    }
    expect(await repo.claim("worker")).toBeNull();
    const cast = createPostgresCampaignCastRepository(pool, { discoveryEnabled: true });
    expect(await cast.discoveryStatus(f.scope)).toMatchObject({ state: "failed", trackedThroughTurn: 1,
      automaticJobs: { failed: 1, complete: 2, queued: 0 }, firstGap: { turnNumber: 2, jobId: failed, status: "failed" } });
  });

  it("fences changed sources and disables claims and publication without losing checkpoints", async () => {
    const f = await fixture(); await f.enqueue();
    let enabled = true;
    const repo = createCastDiscoveryJobRepository(pool, () => enabled);
    const job = (await repo.claim("a"))!; await repo.checkpoint(job, emptyOutput);
    enabled = false;
    expect(await repo.claim("b")).toBeNull();
    expect(await repo.publish(job, applied)).toBe("disabled");
    enabled = true;
    await pool.query("UPDATE campaign_cast_state SET timeline_revision=timeline_revision+1 WHERE campaign_id=$1", [f.scope.campaignId]);
    expect(await repo.publish(job, applied)).toBe("stale_source");
    expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [job.id])).rows[0].status).toBe("cancelled");
  });
  describe("an answer that arrives while a story generation is active", () => {
    const jobs = () => createCastDiscoveryJobRepository(pool, () => true);
    const startGeneration = async (f: Awaited<ReturnType<typeof fixture>>, status = "generating"): Promise<string> => {
      await pool.query("INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,base_url) VALUES($1,$2,$3,'lmstudio','http://localhost:1234')",
        [f.execution.providerProfileId, ownerUserId, randomUUID()]);
      return (await pool.query(`INSERT INTO generation_jobs(owner_user_id,campaign_id,provider_profile_id,idempotency_key,expected_turn_number,action,status)
        VALUES($1,$2,$3,$4,$5,'Continue',$6) RETURNING id`, [ownerUserId, f.scope.campaignId, f.execution.providerProfileId, randomUUID(), f.turnIds.length, status])).rows[0].id;
    };
    const setGeneration = (id: string, status: string) => pool.query("UPDATE generation_jobs SET status=$2 WHERE id=$1", [id, status]);
    /** Sets the short wait after a publication was put off, so that no check depends on how fast the test runs. */
    const setWait = (scope: { campaignId: string }, seconds: number) => pool.query(`UPDATE campaign_cast_discovery_jobs SET available_at=clock_timestamp()+$2::integer*interval '1 second'
      WHERE campaign_id=$1 AND status='queued' AND checkpoint IS NOT NULL`, [scope.campaignId, seconds]);
    const workspaceRevision = async (scope: { campaignId: string }) => (await pool.query("SELECT workspace_revision FROM campaign_cast_state WHERE campaign_id=$1", [scope.campaignId])).rows[0].workspace_revision;

    it("defers publication through every active generation stage and retains the parsed output", async () => {
      const f = await fixture(); await f.enqueue();
      const generation = await startGeneration(f, "queued"), repo = jobs();
      let job = (await repo.claim("a"))!;
      await repo.checkpoint(job, proposal());
      const { identity_snapshot: identities } = (await pool.query("SELECT identity_snapshot FROM campaign_cast_discovery_jobs WHERE id=$1", [job.id])).rows[0];
      for (const status of ["queued", "replacement_queued", "assessing", "generating", "validating", "committing", "recoverable"]) {
        await setGeneration(generation, status);
        expect(await repo.publish(job, applied), status).toBe("generation_active");
        // The lease ends at once. The answer and its one attempt are kept.
        expect((await pool.query(`SELECT status,attempt,checkpoint,identity_snapshot,lease_token,lease_owner,lease_expires_at,diagnostic_code,
          available_at>clock_timestamp() AND available_at<=clock_timestamp()+interval '10 seconds' AS soon FROM campaign_cast_discovery_jobs WHERE id=$1`, [job.id])).rows[0], status)
          .toEqual({ status: "queued", attempt: 1, checkpoint: proposal(), identity_snapshot: identities, lease_token: null, lease_owner: null, lease_expires_at: null, diagnostic_code: null, soon: true });
        await setWait(f.scope, 0);
        const revision = await workspaceRevision(f.scope);
        // Nobody takes it again before the generation has ended, however long that is.
        expect(await repo.claim("while-active"), status).toBeNull();
        expect(await workspaceRevision(f.scope), status).toBe(revision);
        await setGeneration(generation, "failed");
        const again = (await repo.claim("a"))!;
        expect(again, status).toMatchObject({ id: job.id, attempt: 1, output: proposal() });
        expect(await repo.publish(job, applied), status).toBe("lost_lease");
        job = again;
      }
      expect(await repo.publish(job, applied)).toBe("complete");
      expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [job.id])).rows[0].n).toBe(1);
    });

    it("publishes it soon after the generation without a second request, and reads the next turn after it", async () => {
      const f = await fixture(), other = await fixture(); await f.enqueue();
      let generation = "";
      const read: { campaignId: string; turnNumber: number; knowsMara: boolean }[] = [];
      const tick = () => runCastDiscoveryOnce({ workerId: "worker", repository: jobs(), extractor: { async extract(claim) {
        read.push({ campaignId: claim.scope.campaignId, turnNumber: claim.source.turnNumber, knowsMara: claim.identities.characters.some((person) => person.name === "Mara") });
        // The player starts the next turn while the model still reads the last one.
        if (!generation) generation = await startGeneration(f);
        return claim.source.turnNumber === 1 && claim.scope.campaignId === f.scope.campaignId ? proposal() : emptyOutput;
      } } });
      expect(await tick()).toBe("generation_active");
      expect(await tick()).toBe("idle");
      // Another campaign is read meanwhile.
      await other.enqueue();
      expect(await tick()).toBe("complete");
      const turnId = randomUUID();
      await withTransaction(pool, async (client) => {
        await client.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,narration) VALUES($1,$2,$3,2,'Mara waits by the bridge.')", [turnId, ownerUserId, f.scope.campaignId]);
        await client.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [f.scope.campaignId]);
        await enqueueCastDiscoveryWithClient(client, { scope: f.scope, turnId, execution: f.execution, enabled: true });
        await client.query("UPDATE generation_jobs SET status='completed' WHERE id=$1", [generation]);
      });
      // The new turn does not overtake the answer in the few seconds before it is tried again.
      await setWait(f.scope, 60);
      expect(await tick()).toBe("idle");
      await setWait(f.scope, 0);
      expect(await tick()).toBe("complete");
      expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.map((person) => person.name)).toContain("Mara");
      expect(await tick()).toBe("complete");
      expect(await tick()).toBe("idle");
      // One request for each turn, and the one for the next turn already knows who the put-off answer found.
      expect(read).toEqual([{ campaignId: f.scope.campaignId, turnNumber: 1, knowsMara: false }, { campaignId: other.scope.campaignId, turnNumber: 1, knowsMara: false },
        { campaignId: f.scope.campaignId, turnNumber: 2, knowsMara: true }]);
    });

    it.each(["replaced", "rewound", "changed without notice"] as const)("discards it when its turn was %s", async (change) => {
      const f = await fixture(2), id = await f.enqueue(1), repo = jobs();
      const job = (await repo.claim("a"))!;
      await repo.checkpoint(job, proposal());
      const generation = await startGeneration(f, "replacement_queued");
      expect(await repo.publish(job)).toBe("generation_active");
      await withTransaction(pool, async (client) => {
        if (change !== "rewound") await client.query("UPDATE turns SET narration='Iven has green eyes.' WHERE id=$1", [f.turnIds[1]]);
        if (change !== "changed without notice") await applyCastBoundaryChange(client, f.scope, { turnNumber: change === "rewound" ? 1 : 2, changeKey: "fixture-change" });
        await client.query("UPDATE generation_jobs SET status='completed' WHERE id=$1", [generation]);
      });
      await setWait(f.scope, 0);
      const next = await repo.claim("b");
      if (change === "rewound") expect(next).toBeNull();
      if (change === "replaced") {
        expect(next).toMatchObject({ output: null, attempt: 1, source: { turnNumber: 2 } });
        expect(next!.id).not.toBe(id);
        expect(next!.source.paragraphs.map((paragraph) => paragraph.text).join("")).toBe("Iven has green eyes.");
      }
      if (change === "changed without notice") expect(await repo.publish(next!)).toBe("stale_source");
      expect((await pool.query("SELECT status FROM campaign_cast_discovery_jobs WHERE id=$1", [id])).rows[0].status).toBe("cancelled");
      expect((await createPostgresCampaignCastRepository(pool).current(f.scope)).characters.filter((person) => person.name === "Mara")).toEqual([]);
    });
  });
  it("rolls back publication and its receipt together, then resumes the retained checkpoint", async () => {
    const f = await fixture(); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    await repo.checkpoint(job, emptyOutput);
    await expect(repo.publish(job, async (client) => {
      await client.query("UPDATE campaigns SET title='uncommitted publication' WHERE id=$1", [f.scope.campaignId]);
      throw new Error("synthetic apply failure");
    })).rejects.toThrow("synthetic apply failure");
    expect((await pool.query("SELECT title FROM campaigns WHERE id=$1", [f.scope.campaignId])).rows[0].title).toBe("Discovery fixture");
    expect((await pool.query("SELECT count(*)::int n FROM campaign_cast_discovery_receipts WHERE job_id=$1", [job.id])).rows[0].n).toBe(0);
    expect(await repo.publish(job, applied)).toBe("complete");
  });
  it("retains all source chunks and finishes only after the last atomic publication", async () => {
    const f = await fixture();
    const narration = "Mara waits by the bridge. ".repeat(900);
    await pool.query("UPDATE turns SET narration=$2 WHERE id=$1", [f.turnIds[0], narration]);
    await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true);
    let text = "", count = 0;
    for (let job = await repo.claim("a"); job; job = await repo.claim("a")) {
      text += job.source.paragraphs.map((p) => p.text).join(""); count++;
      await repo.checkpoint(job, emptyOutput);
      expect(await repo.publish(job, applied)).toBe(count === job.chunkCount ? "complete" : "next_chunk");
    }
    expect(count).toBeGreaterThan(1); expect(text).toBe(narration);
  });
  it("commits cast authority with the job receipt and rolls both back on failure", async () => {
    const f = await fixture(); await f.enqueue();
    const repo = createCastDiscoveryJobRepository(pool, () => true), job = (await repo.claim("a"))!;
    await repo.checkpoint(job, emptyOutput);
    const batch = { boundary: { turnNumber: 1, timelineRevision: 0 }, idempotencyKey: `discovery:${job.id}:0`,
      commands: [{ kind: "create" as const, name: "Mara", aliases: [], origin: { kind: "discovered" as const }, evidence: {
        kind: "turn" as const, turnId: job.source.turnId, turnNumber: 1, narrationRevision: 0, sourceHash: job.source.sourceHash,
        paragraphId: "p1", quote: "Mara has blue eyes." } }] };
    await expect(repo.publish(job, async (client) => {
      await applyCastBatchWithClient(client, f.scope, batch);
      throw new Error("abort after authority");
    })).rejects.toThrow("abort after authority");
    expect((await createPostgresCampaignCastRepository(pool).initialize(f.scope)).characters).toHaveLength(1);
    expect(await repo.publish(job, (client) => applyCastBatchWithClient(client, f.scope, batch))).toBe("complete");
    const cast = await createPostgresCampaignCastRepository(pool).initialize(f.scope);
    const person = cast.characters.find((p) => p.name === "Mara")!;
    const receipt = (await pool.query("SELECT character_ids FROM campaign_cast_discovery_receipts WHERE job_id=$1", [job.id])).rows[0];
    expect(receipt.character_ids).toEqual([person.id]);
    expect(cast.characters).toHaveLength(2);
  });
});
