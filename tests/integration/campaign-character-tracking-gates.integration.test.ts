import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { CharacterTrackingInstallation, CharacterTrackingSetting } from "../../packages/contracts/src/campaign-character-settings.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/index.js";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { STORY_MEMORY_PROMPT_PROTOCOL_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import { enqueueCastDiscoveryWithClient } from "../../packages/database/src/campaign-cast-job-repository.js";
import { saveStoryMemoryEnrollment } from "../../packages/database/src/story-memory-policy-repository.js";
import { createPostgresTurnCorrectionRepository } from "../../packages/database/src/turn-correction-repository.js";
import { createApiGenerationApplication as composeApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { createWorkerGenerationApplication as composeWorkerGenerationApplication } from "../../services/runtime/src/generation-worker-composition.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createApiCampaignCastApplication } from "../../services/runtime/src/campaign-cast-composition.js";
import { createApiCastBackfillApplication } from "../../services/runtime/src/campaign-cast-backfill-composition.js";
import { capabilityRouteConfigHash } from "../../services/runtime/src/provider-capability-cache.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { startNextGeneration } from "../../services/worker/src/worker.js";
import { apiProviderGraph, createProvider } from "../helpers/provider-application-fixtures.js";
import { createApiIllustrationApplication } from "../helpers/runtime-application-fixtures.js";
import { apiMemoryApplication, memoryGeneration } from "../helpers/memory-applications.js";
import { importLegacyStoryWithMemoryOff as importLegacyStory, updateCampaign } from "../helpers/memory-aware-services.js";
import { currentIntegrationProviderTransport, installIntegrationProviderTransport } from "./provider-transport-test-helper.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "integration-test-credential-secret";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

type MockReply = { content: string; onRequest?: () => void; waitFor?: Promise<void> };

function story(narration = "Mara waits beside Location Gamma as Marker Three becomes visible."): string {
  return JSON.stringify({
    narration,
    choices: ["Enter Location Gamma.", "Call Mara.", "Study Marker Three.", "Wait."],
    custom_action_suggestion: "Inspect Object Delta.",
    scratchpad: "Private synthetic continuity marker.",
    tracker_updates: [],
    image_prompt: "",
    continuity_summary: "Mara waits at Location Gamma.",
    canonical_facts: [],
    superseded_facts: [],
    canonical_fact_updates: [],
    open_threads: []
  });
}

const allOn: CharacterTrackingInstallation = {
  castEditingEnabled: true, castDiscoveryEnabled: true, castAutoMatchEnabled: true, castContextEnabled: true
};

integration("campaign Character tracking gates", () => {
  let pool: DatabasePool;
  let server: Server;
  let providerTransport: ReturnType<typeof installIntegrationProviderTransport>;
  let providerId = "";
  let schemaVerifications: SchemaVerificationV2[] = [];
  let ownerUserId = "";
  const replies: MockReply[] = [];

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 5);
    await migrateDatabase(pool, resolve(repositoryRoot, "database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    providerTransport = installIntegrationProviderTransport();
    server = createServer((request, response) => {
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        const isTextGeneration = request.method === "POST" && request.url?.endsWith("/chat/completions");
        const reply = isTextGeneration ? replies.shift() ?? { content: story() } : { content: "" };
        reply.onRequest?.();
        await reply.waitFor;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(!isTextGeneration ? { data: [{ id: "deterministic-mock", context_length: 32_768, supported_parameters: ["response_format", "structured_outputs"] }] } : {
          id: randomUUID(), model: "deterministic-mock",
          choices: [{ message: { content: reply.content }, finish_reason: "stop" }],
          usage: { prompt_tokens: 700, completion_tokens: 220, total_tokens: 920 }
        }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock provider did not expose a TCP address.");
    const provider = await createProvider(pool, {
      name: `Tracking gates mock ${randomUUID()}`, providerType: "openai_compatible", providerRole: "text",
      baseUrl: `http://127.0.0.1:${address.port}`, defaultModel: "deterministic-mock", contextWindowTokens: 32768,
      maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: { textResponseFormatPolicy: "auto" }
    }, credentialSecret);
    providerId = provider.id;
    // A verified discovery contract lets the real graphs prepare an admission, so a job freezes its identity policy.
    const execution = await apiProviderGraph(pool, credentialSecret).generation.execution.text({ ownerUserId }, providerId, "text");
    schemaVerifications = [{ version: 2, providerType: "openai_compatible", endpointIdentity: execution.endpointIdentity!, model: "deterministic-mock",
      routeConfigHash: capabilityRouteConfigHash(execution.configuration), adapterProtocol: "text-schema-adapter-v2", operation: "cast_discovery",
      castEvidence: true as const, schemaHash: getProviderOutputSchemaV2("cast_discovery").schemaHash, streaming: false, verifiedAt: new Date(Date.now() - 60_000).toISOString(),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(), providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: true }];
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    await providerTransport?.close();
    await pool.end();
  });

  afterEach(() => { replies.length = 0; });

  /** An imported campaign (stored level null) with its Starting Character row and a cast member named Mara. */
  async function campaign(tracking: CharacterTrackingSetting | null) {
    const fixture = JSON.parse(await readFile(resolve(repositoryRoot, "tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `Tracking gates ${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "tracking.story", story: fixture }));
    const scope = { ownerUserId, campaignId: imported.campaignId };
    await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true });
    const current = await cast.current(scope);
    const mara = await cast.create(scope, { expectedCastRevision: current.revision, expectedBoundary: current.boundary,
      idempotencyKey: randomUUID(), name: "Mara", aliases: [], profile: {} });
    await pool.query("UPDATE campaigns SET character_tracking=$2 WHERE id=$1", [scope.campaignId, tracking]);
    const lastMentionedTurn = async () => (await cast.current(scope)).characters.find((item) => item.id === mara.character.id)!.lastMentionedTurn;
    return { scope, cast, lastMentionedTurn };
  }

  /** The API enqueue graph, threaded the way the runtime role threads the installation flags. */
  function commands(installation: CharacterTrackingInstallation) {
    const providers = createApiProviderApplicationComposition(pool, { credentialSecret, transport: currentIntegrationProviderTransport(), schemaVerifications });
    return composeApiGenerationApplication(pool, providers.generation, undefined, {
      installedCapability: "r3", enforceEnabled: false,
      pointOfViewContextEnabled: installation.castEditingEnabled,
      castDiscoveryEnabled: installation.castDiscoveryEnabled,
      castAutoMatchEnabled: installation.castAutoMatchEnabled,
      ...(installation.castContextEnabled ? { castContextEnabled: true, castEditingEnabled: installation.castEditingEnabled } : {})
    });
  }

  function worker(installation: CharacterTrackingInstallation) {
    const providers = createWorkerProviderApplicationComposition(pool, {
      credentialSecret, transport: currentIntegrationProviderTransport(), schemaVerifications, ...installation });
    return composeWorkerGenerationApplication(pool, createApiIllustrationApplication(pool, credentialSecret),
      apiMemoryApplication(pool, credentialSecret), providers.generation);
  }

  function appendRequest(action = "Open Location Gamma.") {
    return generationRequestSchema.parse({
      action, providerProfileId: providerId, idempotencyKey: randomUUID(),
      context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
    });
  }

  async function job(jobId: string) {
    return (await pool.query<{ status: string; result_turn_id: string | null; context_options: Record<string, any> }>(
      "SELECT status, result_turn_id, context_options FROM generation_jobs WHERE id=$1", [jobId])).rows[0]!;
  }

  async function discoveryJobs(campaignId: string) {
    return Number((await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM campaign_cast_discovery_jobs WHERE campaign_id=$1", [campaignId])).rows[0]!.count);
  }

  /** Commits one plain (no Story Memory) turn through a real worker graph. */
  async function commitTurn(scope: { ownerUserId: string; campaignId: string }, installation: CharacterTrackingInstallation, workerId: string) {
    replies.push({ content: story() });
    const queued = await commands(installation).enqueueAppend(scope, appendRequest());
    const started = await startNextGeneration(worker(installation), workerId, 30);
    if (started) await started.execution;
    return job(queued.id);
  }

  /** Enqueues a Story Memory job and cancels it, returning what enqueue froze. */
  async function frozenAtEnqueue(scope: { ownerUserId: string; campaignId: string }, installation: CharacterTrackingInstallation) {
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r3", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: false });
    const application = commands(installation);
    const queued = await application.enqueueAppend(scope, appendRequest("Wait at Location Gamma."));
    await application.cancel({ ownerUserId: scope.ownerUserId, jobId: queued.id });
    return (await job(queued.id)).context_options;
  }

  it("a legacy campaign keeps today's discovery, mentions, cast context and point-of-view marker", async () => {
    const { scope, lastMentionedTurn } = await campaign(null);
    const committed = await commitTurn(scope, allOn, "tracking-legacy");
    expect(committed.status).toBe("completed");
    expect(await discoveryJobs(scope.campaignId)).toBe(1);
    expect(await lastMentionedTurn()).toBe(3);
    const frozen = await frozenAtEnqueue(scope, allOn);
    const starting = (await pool.query("SELECT id FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'", [scope.campaignId])).rows;
    expect(frozen.pointOfView).toEqual({ characterId: starting[0].id });
    expect(frozen.storyMemoryPolicy?.castContext).toBe(true);
  });

  it("a legacy campaign keeps today's mention rule: auto-match off records no mentions", async () => {
    const { scope, lastMentionedTurn } = await campaign(null);
    const committed = await commitTurn(scope, { ...allOn, castAutoMatchEnabled: false }, "tracking-legacy-no-auto-match");
    expect(committed.status).toBe("completed");
    expect(await discoveryJobs(scope.campaignId)).toBe(1);
    expect(await lastMentionedTurn()).toBeNull();
  });

  it("an off campaign enqueues no discovery, records no mentions, freezes no cast context and no point-of-view marker", async () => {
    const { scope, cast, lastMentionedTurn } = await campaign("off");
    const committed = await commitTurn(scope, allOn, "tracking-off");
    expect(committed.status).toBe("completed");
    expect(await discoveryJobs(scope.campaignId)).toBe(0);
    expect(await lastMentionedTurn()).toBeNull();
    const frozen = await frozenAtEnqueue(scope, allOn);
    expect(Object.hasOwn(frozen, "pointOfView")).toBe(false);
    expect(frozen.storyMemoryPolicy).toBeDefined();
    expect(Object.hasOwn(frozen.storyMemoryPolicy, "castContext")).toBe(false);
    expect(frozen.storyMemoryPolicy.promptProtocol).toBe(STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    const before = await cast.current(scope);
    const mara = before.characters.find((item) => item.name === "Mara")!;
    await cast.edit(scope, mara.id, { expectedCastRevision: before.revision, expectedBoundary: before.boundary,
      expectedCharacterRevision: mara.revision, idempotencyKey: randomUUID(), name: "Mara", aliases: ["The Watcher"] });
    expect((await cast.current(scope)).characters.find((item) => item.id === mara.id)!.aliases).toEqual(["The Watcher"]);
  });

  it("a chosen level records mentions while installation discovery is off (D24)", async () => {
    const installation = { ...allOn, castDiscoveryEnabled: false, castAutoMatchEnabled: false };
    for (const [tracking, mentioned] of [["track", true], ["track_and_use", true], [null, false], ["off", false]] as const) {
      const { scope, lastMentionedTurn } = await campaign(tracking);
      const committed = await commitTurn(scope, installation, `tracking-no-discovery-${tracking}`);
      expect(committed.status).toBe("completed");
      expect(await discoveryJobs(scope.campaignId)).toBe(0);
      expect(await lastMentionedTurn()).toBe(mentioned ? 3 : null);
    }
  });

  it("turn correction records mentions for a chosen level while installation discovery is off", async () => {
    const { scope, lastMentionedTurn } = await campaign("track");
    const active = (await pool.query<{ id: string; turn_number: number }>(
      "SELECT t.id, t.turn_number FROM turns t JOIN campaigns c ON c.id=t.campaign_id AND t.turn_number=c.active_turn_number WHERE c.id=$1",
      [scope.campaignId])).rows[0]!;
    const corrected = await createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool),
      castLexicalMentionsEnabled: true, characterTracking: { ...allOn, castDiscoveryEnabled: false, castAutoMatchEnabled: false } }).correctNarration(scope,
      { turnId: active.id, expectedActiveTurnNumber: active.turn_number, expectedCorrectionRevision: 0,
        narration: "Mara returns to Location Gamma.", source: "user_edit" });
    expect(corrected.ok).toBe(true);
    expect(await lastMentionedTurn()).toBe(active.turn_number);
  });

  it("a track campaign records mentions with auto-match off and freezes no point-of-view marker", async () => {
    const { scope, lastMentionedTurn } = await campaign("track");
    const installation = { ...allOn, castAutoMatchEnabled: false };
    const committed = await commitTurn(scope, installation, "tracking-track");
    expect(committed.status).toBe("completed");
    expect(await discoveryJobs(scope.campaignId)).toBe(1);
    expect(await lastMentionedTurn()).toBe(3);
    const frozen = await frozenAtEnqueue(scope, installation);
    expect(Object.hasOwn(frozen, "pointOfView")).toBe(false);
    expect(Object.hasOwn(frozen.storyMemoryPolicy, "castContext")).toBe(false);
  });

  it("a track_and_use campaign with cast context off at the installation freezes the marker and a non-cast Story Memory policy", async () => {
    const { scope } = await campaign("track_and_use");
    const frozen = await frozenAtEnqueue(scope, { ...allOn, castContextEnabled: false });
    expect(frozen.pointOfView).toEqual({ characterId: null });
    expect(Object.hasOwn(frozen.storyMemoryPolicy, "castContext")).toBe(false);
    expect(frozen.storyMemoryPolicy.promptProtocol).toBe(STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
  });

  it("switching to off while a turn generates skips discovery at commit and the turn is accepted", async () => {
    const { scope, lastMentionedTurn } = await campaign("track_and_use");
    let release!: () => void;
    let markRequested!: () => void;
    const requested = new Promise<void>((resolveRequested) => { markRequested = resolveRequested; });
    replies.push({ content: story(), onRequest: () => markRequested(), waitFor: new Promise<void>((resolveGate) => { release = resolveGate; }) });
    const queued = await commands(allOn).enqueueAppend(scope, appendRequest());
    const started = await startNextGeneration(worker(allOn), "tracking-switch", 30);
    expect(started).toBeTruthy();
    await requested;
    await pool.query("UPDATE campaigns SET character_tracking='off' WHERE id=$1", [scope.campaignId]);
    release();
    if (started) await started.execution;
    const committed = await job(queued.id);
    expect(committed.status).toBe("completed");
    expect(committed.result_turn_id).toEqual(expect.any(String));
    expect(await discoveryJobs(scope.campaignId)).toBe(0);
    expect(await lastMentionedTurn()).toBeNull();
  });

  it("the history scan refuses an off campaign with campaign_tracking_off", async () => {
    const config = { castEditingEnabled: true, castDiscoveryEnabled: true, castBackfillEnabled: true, castAutoMatchEnabled: false, castContextEnabled: false };
    for (const [tracking, code] of [["off", "campaign_tracking_off"], ["track", "cast_discovery_unavailable"], [null, "cast_discovery_unavailable"]] as const) {
      const { scope, cast } = await campaign(tracking);
      const boundary = (await cast.current(scope)).boundary;
      // No provider collaborators: a campaign that passes the tracking gate stops at discovery availability instead.
      const scans = createApiCastBackfillApplication(pool, config);
      await expect(scans.preview(scope, { fromTurn: 1, throughTurn: boundary.turnNumber, expectedBoundary: boundary, idempotencyKey: randomUUID() }))
        .rejects.toMatchObject({ code });
    }
  });

  const V3 = { policy: "confident_v3", prompt: "cast-discovery-prompt-v3" };
  const V1 = { policy: "strict", prompt: "cast-discovery-prompt-v1" };
  const frozenJobPolicies = async (campaignId: string) => (await pool.query<{ policy: string; prompt: string }>(
    `SELECT execution_snapshot->'admission'->>'identityPolicy' AS policy, execution_snapshot->'admission'->>'promptIdentifier' AS prompt
       FROM campaign_cast_discovery_jobs WHERE campaign_id=$1 ORDER BY turn_number`, [campaignId])).rows;
  const castConfig = (castAutoMatchEnabled: boolean) => ({ ...allOn, castAutoMatchEnabled, castBackfillEnabled: true });
  const apiProviders = (castAutoMatchEnabled: boolean) => createApiProviderApplicationComposition(pool, {
    credentialSecret, transport: currentIntegrationProviderTransport(), schemaVerifications, ...allOn, castAutoMatchEnabled }).generation;

  it("an accepted turn freezes the campaign's matching setting and queued work keeps its policy", async () => {
    const { scope } = await campaign("track");
    expect((await commitTurn(scope, allOn, "matching-default")).status).toBe("completed");
    expect(await frozenJobPolicies(scope.campaignId)).toEqual([V3]);
    await updateCampaign(pool, scope.campaignId, { characterMatching: "strict" });
    expect((await commitTurn(scope, allOn, "matching-strict")).status).toBe("completed");
    expect(await frozenJobPolicies(scope.campaignId)).toEqual([V3, V1]);
    await updateCampaign(pool, scope.campaignId, { characterMatching: "confident_v3" });
    expect((await commitTurn(scope, { ...allOn, castAutoMatchEnabled: false }, "matching-ceiling")).status).toBe("completed");
    expect(await frozenJobPolicies(scope.campaignId)).toEqual([V3, V1, V1]);
  });

  const admissionCases = [[true, null, V3], [true, "strict", V1], [false, "confident_v3", V1]] as const;

  it.each(admissionCases)("a retry that needs a new admission honours ceiling %s and setting %s", async (ceiling, setting, expected) => {
    const { scope, cast } = await campaign("track");
    await updateCampaign(pool, scope.campaignId, { textProviderProfileId: providerId, ...(setting ? { characterMatching: setting } : {}) });
    const current = await cast.current(scope);
    const turnId = (await pool.query<{ id: string }>("SELECT id FROM turns WHERE campaign_id=$1 AND turn_number=$2",
      [scope.campaignId, current.boundary.turnNumber])).rows[0]!.id;
    const id = (await withTransaction(pool, (client) => enqueueCastDiscoveryWithClient(client, { scope, turnId, enabled: true, admissionUnavailable: true })))!;
    await createApiCampaignCastApplication(pool, castConfig(ceiling), apiProviders(ceiling)).retryDiscovery(scope, id,
      { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() });
    expect(await frozenJobPolicies(scope.campaignId)).toEqual([expected]);
  });

  it.each(admissionCases)("a history scan honours ceiling %s and setting %s", async (ceiling, setting, expected) => {
    const { scope, cast } = await campaign("track");
    await updateCampaign(pool, scope.campaignId, { textProviderProfileId: providerId, ...(setting ? { characterMatching: setting } : {}) });
    const boundary = (await cast.current(scope)).boundary;
    const scan = await createApiCastBackfillApplication(pool, castConfig(ceiling), apiProviders(ceiling)).start(scope,
      { fromTurn: 1, throughTurn: boundary.turnNumber, expectedBoundary: boundary, idempotencyKey: randomUUID() });
    expect((await pool.query(`SELECT execution_snapshot->'admission'->>'identityPolicy' AS policy,
      execution_snapshot->'admission'->>'promptIdentifier' AS prompt FROM campaign_cast_scans WHERE id=$1`, [scan.id])).rows).toEqual([expected]);
  });

  it("turn correction records mentions only when the level grants them", async () => {
    const installation = { ...allOn, castAutoMatchEnabled: false };
    for (const [tracking, mentioned] of [[null, false], ["off", false], ["track", true], ["track_and_use", true]] as const) {
      const { scope, lastMentionedTurn } = await campaign(tracking);
      const active = (await pool.query<{ id: string; turn_number: number }>(
        "SELECT t.id, t.turn_number FROM turns t JOIN campaigns c ON c.id=t.campaign_id AND t.turn_number=c.active_turn_number WHERE c.id=$1",
        [scope.campaignId])).rows[0]!;
      const corrected = await createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool),
        castLexicalMentionsEnabled: true, characterTracking: installation }).correctNarration(scope,
        { turnId: active.id, expectedActiveTurnNumber: active.turn_number, expectedCorrectionRevision: 0,
          narration: "Mara returns to Location Gamma.", source: "user_edit" });
      expect(corrected.ok).toBe(true);
      expect(await lastMentionedTurn()).toBe(mentioned ? active.turn_number : null);
    }
  });
});
