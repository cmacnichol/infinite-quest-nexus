import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { generationRequestSchema, generationRetryLatestRequestSchema, illustrationConfigSchema } from "../../packages/contracts/src/generation.js";
import { setIllustrationConfig } from "../../services/runtime/src/illustration-image-job-adapter.js";
import { runIllustrationPromptJob } from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { enqueueIllustration } from "../helpers/illustration-job-fixtures.js";
import { createPromptRepository } from "../../packages/database/src/prompt-repository.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { getProviderOutputSchemaV2, ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION } from "../../packages/contracts/src/provider-output-schema.js";
import { segmentIllustrationText, sha256 } from "../../packages/domain/src/index.js";
import { createPostgresProviderRepositories } from "../../packages/database/src/provider-repository.js";
import { storyContextPreviewSchema } from "../../packages/contracts/src/memory.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { readAcceptedStoryContext } from "../../services/runtime/src/story-context-report.js";
import { createApiGenerationApplication } from "../helpers/runtime-application-fixtures.js";
import { createWorkerGenerationApplication } from "../helpers/runtime-application-fixtures.js";
import { createWorkerGenerationApplication as composeWorkerGenerationApplication } from "../../services/runtime/src/generation-worker-composition.js";
import { createApiIllustrationApplication } from "../helpers/runtime-application-fixtures.js";
import { createApiIllustrationApplication as composeApiIllustration, createIllustrationWorkerPorts } from "../../services/runtime/src/illustration-composition.js";
import { createPostgresGenerationExecutionRepository, reconcileNextAcceptedStreamingIllustration } from "../../packages/database/src/generation-execution-repository.js";
import { createGenerationWorkerApplication } from "../../packages/application/src/index.js";
import { createGenerationExecutionCollaborators } from "../../services/runtime/src/generation-worker-composition.js";
import { createGenerationExecutor } from "../../services/runtime/src/generation-executor-adapter.js";
import { runWorker } from "../../services/worker/src/worker.js";
import { startNextGeneration } from "../../services/worker/src/worker.js";
import type { RuntimeConfig } from "../../packages/database/src/config.js";
import {
  branchCampaignWithMemoryOff as branchCampaign,
  buildContextPreview,
  importLegacyStoryWithMemoryOff as importLegacyStory,
  rebuildCampaignMemories,
  rewindCampaign,
  setCampaignEmbeddingConfig,
  syncPlayerCampaignConfig,
  getCampaignRuntimeState,
  updateCampaignRuntimeState
} from "../helpers/memory-aware-services.js";
import { getCampaignCostSummary } from "../helpers/provider-application-fixtures.js";
import { workerProviderGraph } from "../helpers/provider-application-fixtures.js";
import { logger } from "../../packages/logger/src/index.js";
import {
  apiMemoryApplication,
  inertWorkerIllustration,
  inertWorkerMemory
} from "../helpers/memory-applications.js";
import { currentIntegrationProviderTransport, installIntegrationProviderTransport, serveModelList } from "./provider-transport-test-helper.js";
import { createGenerationWorkflow } from "../../packages/client-core/src/index.js";
import { runGenerationJob } from "../helpers/generation-worker-harness.js";
import {
  createBrowserGenerationSource,
  createNexusApiClient,
  createNoopSessionPort
} from "../../packages/client-web/src/index.js";
import { createApiGenerationApplication as composeApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { apiProviderGraph } from "../helpers/provider-application-fixtures.js";
import { withTransaction } from "../../packages/database/src/pool.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import { generationJobNeedsNewerBinary, readFrozenGenerationPointOfView, readGenerationBaseIdentity } from "../../packages/application/src/memory/generation-context.js";
import type { MemoryApplication } from "../../packages/application/src/index.js";
import type { MemoryGenerationAuthorityContext } from "../../packages/application/src/memory/types.js";
import { POINT_OF_VIEW_SITUATION_VERSION } from "../../packages/contracts/src/campaign-cast-context.js";
import { saveStoryMemoryEnrollment } from "../../packages/database/src/story-memory-policy-repository.js";
import { storeStartingProfile, storedStartingProfile } from "../helpers/starting-profile.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "integration-test-credential-secret";
const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

async function generationAuthoritySnapshot(pool: DatabasePool, campaignId: string) {
  const [campaign, state, turns, memories, canonicalFacts, checkpoints] = await Promise.all([
    pool.query<{ value: Record<string, unknown> }>(
      "SELECT to_jsonb(campaign_row) AS value FROM campaigns campaign_row WHERE id = $1",
      [campaignId]
    ),
    pool.query<{ value: Record<string, unknown> }>(
      "SELECT to_jsonb(state_row) AS value FROM campaign_state state_row WHERE campaign_id = $1",
      [campaignId]
    ),
    pool.query<{ value: Record<string, unknown> }>(
      `SELECT to_jsonb(turn_row) AS value FROM turns turn_row
        WHERE campaign_id = $1 ORDER BY turn_number, id`,
      [campaignId]
    ),
    pool.query<{ value: Record<string, unknown> }>(
      `SELECT to_jsonb(memory_row) AS value FROM chronicle_memories memory_row
        WHERE campaign_id = $1 ORDER BY ordinal, memory_kind, id`,
      [campaignId]
    ),
    pool.query<{ value: Record<string, unknown> }>(
      `SELECT to_jsonb(fact_row) AS value FROM campaign_canonical_facts fact_row
        WHERE campaign_id = $1 ORDER BY source_turn_number, source_fact_index, id`,
      [campaignId]
    ),
    pool.query<{ value: Record<string, unknown> }>(
      `SELECT to_jsonb(checkpoint_row) AS value FROM summary_checkpoints checkpoint_row
        WHERE campaign_id = $1 ORDER BY through_turn, id`,
      [campaignId]
    )
  ]);
  return {
    campaign: campaign.rows.map((row) => row.value),
    state: state.rows.map((row) => row.value),
    turns: turns.rows.map((row) => row.value),
    memories: memories.rows.map((row) => row.value),
    canonicalFacts: canonicalFacts.rows.map((row) => row.value),
    checkpoints: checkpoints.rows.map((row) => row.value)
  };
}

async function generationCommands(pool: DatabasePool) {
  const ownerUserId = await initialOwnerId(pool);
  const application = createApiGenerationApplication(pool);
  return {
    enqueueGeneration: (campaignId: string, request: Parameters<typeof application.enqueueAppend>[1]) =>
      application.enqueueAppend({ ownerUserId, campaignId }, request),
    enqueueLatestReplacement: (campaignId: string, request: Parameters<typeof application.enqueueReplacement>[1]) =>
      application.enqueueReplacement({ ownerUserId, campaignId }, request),
    getGenerationJob: (jobId: string) => application.getJob({ ownerUserId, jobId }),
    getGenerationResult: (jobId: string) => application.getResult({ ownerUserId, jobId }),
    getGenerationReview: (jobId: string) => application.getReview({ ownerUserId, jobId }),
    decideGenerationReview: (jobId: string, reviewId: string, revision: number, decision: "keep" | "retry") =>
      application.decideReview({ ownerUserId, jobId }, { reviewId, revision, decision }),
    retryGeneration: (jobId: string) => application.retry({ ownerUserId, jobId }),
    cancelGeneration: (jobId: string) => application.cancel({ ownerUserId, jobId })
  };
}

async function enqueueGeneration(pool: DatabasePool, campaignId: string, request: Parameters<Awaited<ReturnType<typeof generationCommands>>["enqueueGeneration"]>[1]) {
  return (await generationCommands(pool)).enqueueGeneration(campaignId, request);
}

async function runGenerationJobAfterCommittedOrchestrationCheckpoint(
  pool: DatabasePool,
  workerId: string,
  leaseSeconds: number,
  credentialSecret: string,
  matchesCheckpoint: (orchestration: Record<string, unknown>) => boolean,
  afterCheckpoint: () => Promise<void>
): Promise<{ checkpointed: boolean }> {
  const repository = createPostgresGenerationExecutionRepository(pool);
  let checkpointed = false;
  const checkpointRepository = {
    ...repository,
    saveOrchestration: async (...args: Parameters<typeof repository.saveOrchestration>) => {
      const saved = await repository.saveOrchestration(...args);
      if (saved && !checkpointed && matchesCheckpoint(args[1] as Record<string, unknown>)) {
        checkpointed = true;
        await afterCheckpoint();
      }
      return saved;
    }
  };
  const providers = workerProviderGraph(pool, credentialSecret);
  const application = composeWorkerGenerationApplication(
    pool,
    createApiIllustrationApplication(pool, credentialSecret),
    apiMemoryApplication(pool, credentialSecret),
    providers.generation,
    {
      createRepository: () => checkpointRepository,
      createCollaborators: createGenerationExecutionCollaborators,
      createExecutor: createGenerationExecutor,
      createApplication: createGenerationWorkerApplication
    }
  );
  const started = await startNextGeneration(application, workerId, leaseSeconds);
  if (started) await started.execution;
  return { checkpointed };
}

async function enqueueLatestReplacement(pool: DatabasePool, campaignId: string, request: Parameters<Awaited<ReturnType<typeof generationCommands>>["enqueueLatestReplacement"]>[1]) {
  return (await generationCommands(pool)).enqueueLatestReplacement(campaignId, request);
}

async function getGenerationJob(pool: DatabasePool, jobId: string) {
  return (await generationCommands(pool)).getGenerationJob(jobId);
}

async function getGenerationResult(pool: DatabasePool, jobId: string) {
  return (await generationCommands(pool)).getGenerationResult(jobId);
}

async function retryGeneration(pool: DatabasePool, jobId: string) {
  return (await generationCommands(pool)).retryGeneration(jobId);
}

async function decideGenerationReview(pool: DatabasePool, jobId: string, decision: "keep" | "retry") {
  const commands = await generationCommands(pool);
  const review = await commands.getGenerationReview(jobId);
  await commands.decideGenerationReview(jobId, review.reviewId, review.revision, decision);
  return review;
}

async function getGenerationReview(pool: DatabasePool, jobId: string) {
  return (await generationCommands(pool)).getGenerationReview(jobId);
}

async function cancelGeneration(pool: DatabasePool, jobId: string) {
  return (await generationCommands(pool)).cancelGeneration(jobId);
}

type MockReply = {
  content: string;
  contentForRequest?: (request: Record<string, any>) => string;
  finishReason?: string;
  streamChunks?: string[];
  streamChunkDelayMs?: number;
  onRequest?: () => void;
  waitFor?: Promise<void>;
};

function eventCoverageReply(request: Record<string, any>): string {
  const userMessage = request.messages?.find((message: { role?: string }) => message.role === "user");
  const input = typeof userMessage?.content === "string" ? JSON.parse(userMessage.content) : {};
  const requiredEvents = Array.isArray(input.required_events) ? input.required_events : [];
  return JSON.stringify({
    event_results: requiredEvents.map((event: { event_id?: unknown }) => ({
      event_id: event.event_id,
      covered: true,
      missing_required_beats: [],
      contradictions: []
    }))
  });
}

function validStory(narration = "Location Gamma opens and Marker Three becomes visible."): string {
  return JSON.stringify({
    narration,
    choices: ["Enter Location Gamma.", "Call Test Character.", "Study Marker Three.", "Wait."],
    custom_action_suggestion: "Inspect Object Delta.",
    scratchpad: "Private synthetic continuity marker.",
    tracker_updates: [{ name: "Location Gamma", value: "open" }],
    image_prompt: "Synthetic Location Gamma with Marker Three visible.",
    continuity_summary: "Test Character has reached Location Gamma after discovering Marker Three.",
    canonical_facts: ["Location Gamma is open."],
    superseded_facts: [],
    canonical_fact_updates: [],
    open_threads: ["Determine what Marker Three unlocks."]
  });
}

integration("durable Story Engine integration", () => {
  let pool: DatabasePool;
  let server: Server;
  let providerTransport: ReturnType<typeof installIntegrationProviderTransport>;
  let baseUrl = "";
  let providerId = "";
  const replies: MockReply[] = [];
  const servedReplies: MockReply[] = [];
  const requests: Array<Record<string, any>> = [];

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 5);
    await migrateDatabase(pool, resolve(repositoryRoot, "database/migrations"));
    providerTransport = installIntegrationProviderTransport();
    server = createServer((request, response) => {
      if (serveModelList(request, response, "deterministic-mock")) return;
      if (request.method === "GET" && request.url === "/detailed/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: [{ id: "deterministic-mock", context_length: 32768, supported_parameters: ["response_format", "structured_outputs"] }] }));
        return;
      }
      if (request.method === "GET" && request.url?.endsWith("/presets/served-picture-prompts")) {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ data: { slug: "served-picture-prompts", name: "Served picture prompts", status: "active",
          designated_version: { id: "served-picture-prompts-v1", version: 1, system_prompt: "Describe quiet pictures.", config: { model: "deterministic-mock" } } } }));
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        const providerRequest = JSON.parse(body || "{}");
        requests.push(providerRequest);
        const isTextGeneration = request.method === "POST" && request.url?.endsWith("/chat/completions");
        // Let discovery succeed, then drop the replacement request at the transport boundary.
        if (isTextGeneration && providerRequest.model === "unavailable-model") {
          request.socket.destroy();
          return;
        }
        const reply = isTextGeneration
          ? replies.shift() || { content: validStory() }
          : { content: JSON.stringify({ data: [] }) };
        if (isTextGeneration) servedReplies.push(reply);
        reply.onRequest?.();
        await reply.waitFor;
        if (providerRequest.stream === true && reply.streamChunks) {
          response.writeHead(200, { "content-type": "text/event-stream" });
          for (const [index, chunk] of reply.streamChunks.entries()) {
            if (index > 0 && reply.streamChunkDelayMs) {
              await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, reply.streamChunkDelayMs));
            }
            response.write(`data: ${JSON.stringify({
              id: crypto.randomUUID(),
              model: "deterministic-mock",
              choices: [{ delta: { content: chunk }, finish_reason: null }]
            })}\n\n`);
          }
          response.write(`data: ${JSON.stringify({
            id: crypto.randomUUID(),
            model: "deterministic-mock",
            choices: [{ delta: {}, finish_reason: reply.finishReason || "stop" }],
            usage: { prompt_tokens: 700, completion_tokens: 220, total_tokens: 920 }
          })}\n\n`);
          response.end("data: [DONE]\n\n");
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          id: crypto.randomUUID(),
          model: "deterministic-mock",
          choices: [{ message: { content: reply.contentForRequest?.(providerRequest) ?? reply.content }, finish_reason: reply.finishReason || "stop" }],
          usage: { prompt_tokens: 700, completion_tokens: 220, total_tokens: 920, cost: 0.00125 }
        }));
      });
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Mock provider did not expose a TCP address.");
    baseUrl = `http://127.0.0.1:${address.port}`;
    const provider = await createProvider(pool, {
      name: `Deterministic mock ${crypto.randomUUID()}`,
      providerType: "openai_compatible",
      providerRole: "text",
      baseUrl,
      defaultModel: "deterministic-mock",
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
      temperature: 0,
      enabled: true,
      configuration: { textResponseFormatPolicy: "auto" }
    }, credentialSecret);
    providerId = provider.id;
  });

  afterAll(async () => {
    if (server) await new Promise<void>((resolveClose, reject) => server.close((error) => error ? reject(error) : resolveClose()));
    await providerTransport?.close();
    await pool.end();
  });

  // A failed assertion must not let an unused synthetic provider response
  // change the next independent scenario.
  afterEach(() => {
    replies.length = 0;
  });

  async function campaign(
    storyLength?: "brief" | "standard" | "long" | "extended",
    title?: string,
    targetPool = pool
  ) {
    const fixture = JSON.parse(await readFile(resolve(repositoryRoot, "tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = title ?? `Generated campaign ${crypto.randomUUID()}`;
    if (storyLength) fixture.settings.storyLength = storyLength;
    return importLegacyStory(targetPool, storyImportRequestSchema.parse({ sourceName: "generation.story", story: fixture }));
  }

  async function queue(
    campaignId: string,
    action = "Open Location Gamma.",
    storyLengthProfileOverride?: "brief" | "standard" | "long" | "extended"
  ) {
    return enqueueGeneration(pool, campaignId, generationRequestSchema.parse({
      action,
      providerProfileId: providerId,
      idempotencyKey: crypto.randomUUID(),
      ...(storyLengthProfileOverride ? { storyLengthProfileOverride } : {}),
      context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
    }));
  }

  function replacementRequest(action: string, expectedCurrentTurnNumber = 2, selectedProviderId = providerId, idempotencyKey = crypto.randomUUID()) {
    return generationRetryLatestRequestSchema.parse({
      action,
      expectedCurrentTurnNumber,
      providerProfileId: selectedProviderId,
      idempotencyKey,
      context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
    });
  }

  it("sends the authoritative Chronicle snapshot and atomically commits fiction-only output", async () => {
    const imported = await campaign(undefined, "Generated campaign d100-title");
    await pool.query(
      `UPDATE world_versions
          SET content = jsonb_set(content, '{entities}', $2::jsonb, true)
        WHERE id = (SELECT world_version_id FROM campaigns WHERE id = $1)`,
      [imported.campaignId, JSON.stringify([
        { id: "test-character", name: "Test Character", kind: "character" },
        { id: "location-gamma", name: "Location Gamma", kind: "location" },
        { id: "marker-three", name: "Marker Three", kind: "artifact" }
      ])]
    );
    replies.push({ content: validStory() });
    const job = await queue(imported.campaignId);
    expect(await runGenerationJob(pool, "story-worker-a", 30, credentialSecret)).toBe(true);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", expectedTurnNumber: 3 });
    const lastRequest = requests.at(-1);
    const serialized = JSON.stringify(lastRequest);
    expect(serialized).toContain("Location Beta");
    expect(serialized).toContain("Object Gamma");
    expect(serialized).toContain("Use synthetic fixture markers only");
    expect(serialized).not.toContain("The d100 roll was 42");
    expect(serialized).not.toContain("Private synthetic state");
    const committed = await pool.query<{ narration: string; content: string }>(
      `SELECT t.narration, m.content FROM turns t JOIN chronicle_memories m ON m.turn_id = t.id
        WHERE t.campaign_id = $1 AND t.turn_number = 3`, [imported.campaignId]
    );
    expect(committed.rows[0]?.narration).toContain("Marker Three");
    expect(committed.rows[0]?.content).not.toMatch(/roll|dice|check/i);
    const entityMemories = await pool.query<{ memory_kind: string; entity_ids: string[] }>(
      `SELECT memory_kind, entity_ids
         FROM chronicle_memories
        WHERE campaign_id = $1 AND ordinal = 3
          AND memory_kind = ANY($2::text[])
        ORDER BY memory_kind`,
      [imported.campaignId, ["campaign_summary", "canonical_fact", "open_thread", "turn_fiction"]]
    );
    expect(entityMemories.rows).toEqual([
      {
        memory_kind: "campaign_summary",
        entity_ids: expect.arrayContaining([
          "world:test-character",
          "world:location-gamma",
          "world:marker-three"
        ])
      },
      { memory_kind: "canonical_fact", entity_ids: ["world:location-gamma"] },
      { memory_kind: "open_thread", entity_ids: ["world:marker-three"] },
      {
        memory_kind: "turn_fiction",
        entity_ids: expect.arrayContaining(["world:location-gamma", "world:marker-three"])
      }
    ]);
    const canonicalFacts = await pool.query<{ entity_ids: string[] }>(
      "SELECT entity_ids FROM campaign_canonical_facts WHERE campaign_id = $1 AND source_turn_number = 3",
      [imported.campaignId]
    );
    expect(canonicalFacts.rows).toEqual([{ entity_ids: ["world:location-gamma"] }]);
    const generationResult = await getGenerationResult(pool, job.id);
    expect(generationResult).toMatchObject({
      status: "completed",
      campaignId: imported.campaignId,
      turnNumber: 3,
      narration: expect.stringContaining("Marker Three"),
      reportedCost: { currency: "USD" }
    });
    expect(Number(generationResult.reportedCost?.amount || 0)).toBeGreaterThan(0);
    const costSummary = await getCampaignCostSummary(pool, imported.campaignId);
    expect(costSummary).toMatchObject({ campaignId: imported.campaignId, hasReportedCosts: true });
    expect(Number(costSummary.totals[0]?.byCategory.story || 0)).toBeGreaterThan(0);
    expect(Number(costSummary.totals[0]?.otherCampaignOperations || 0)).toBe(0);
    const nextContext = await buildContextPreview(pool, imported.campaignId, {
      budgetTokens: 8000,
      compression: "auto",
      query: "Marker Three unlocks",
      recentTurns: 8
    });
    const nextSerialized = JSON.stringify(nextContext.scopes);
    expect(nextSerialized).toContain("Private synthetic continuity marker");
    expect(nextSerialized).toContain("Location Gamma");
    expect(nextSerialized).toContain("Determine what Marker Three unlocks");
  });

  it("preserves every fixed fiction scope before optional history under a 512-token request", async () => {
    const imported = await campaign(undefined, `Minimum context budget ${crypto.randomUUID()}`);
    const oversizedCanon = "Authoritative world detail ".repeat(400);
    await pool.query(
      `UPDATE world_versions
          SET content = jsonb_set(content, '{world}',
            COALESCE(content->'world','{}'::jsonb) || $2::jsonb, true)
        WHERE id = (SELECT world_version_id FROM campaigns WHERE id = $1)`,
      [imported.campaignId, JSON.stringify({
        title: oversizedCanon,
        genre: oversizedCanon,
        tone: oversizedCanon,
        backgroundStory: oversizedCanon,
        premise: oversizedCanon,
        firstAction: oversizedCanon,
        rules: oversizedCanon
      })]
    );
    await pool.query(
      `UPDATE campaign_state
          SET scratchpad_private=$2,scratchpad_safe_for_prompt=true
        WHERE campaign_id=$1`,
      [imported.campaignId, oversizedCanon]
    );
    await pool.query(
      `UPDATE chronicle_memories
          SET content=$2
        WHERE campaign_id=$1 AND memory_kind='turn_fiction' AND ordinal=2`,
      [imported.campaignId, `Turn 2\nPlayer action: Hold position.\nNarration: ${oversizedCanon}`]
    );
    const before = await generationAuthoritySnapshot(pool, imported.campaignId);

    const preview = await buildContextPreview(pool, imported.campaignId, {
      budgetTokens: 512,
      compression: "auto",
      query: "Object Gamma at Location Beta",
      recentTurns: 8
    });
    const scopes = preview.scopes as {
      authoritativeRules: string;
      worldCanon: Record<string, unknown>;
      campaignCanon: Record<string, unknown>;
      chronicle: unknown[];
      currentScene: { content: string } | null;
    };
    const budget = preview.budget as {
      configuredTokens: number;
      fixedScopeTokens: number;
      estimatedSelectedTokens: number;
    };

    expect(Object.keys(scopes).sort()).toEqual([
      "authoritativeRules",
      "campaignCanon",
      "chronicle",
      "currentScene",
      "worldCanon"
    ]);
    expect(scopes.authoritativeRules.length).toBeGreaterThan(0);
    expect(Object.keys(scopes.worldCanon).length).toBeGreaterThan(0);
    expect(scopes.campaignCanon).toMatchObject({ campaignTitle: expect.any(String), acceptedTurns: 2 });
    expect(scopes.currentScene?.content.length).toBeGreaterThan(0);
    expect(budget).toMatchObject({ configuredTokens: 512 });
    expect(budget.fixedScopeTokens).toBeLessThanOrEqual(512);
    expect(budget.estimatedSelectedTokens).toBeLessThanOrEqual(512);
    expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(before);
  });

  it("shows Game trackers in the context preview for Game campaigns and hides them for Storyteller without touching stored data", async () => {
    const imported = await campaign(undefined, `Preview trackers ${crypto.randomUUID()}`);
    const stored = [{ id: "trust", name: "Trust", value: "wary", rules: "Changes through dialogue." }];
    await pool.query("UPDATE campaign_state SET trackers=$2::jsonb WHERE campaign_id=$1", [imported.campaignId, JSON.stringify(stored)]);
    const request = { budgetTokens: 4096, compression: "auto" as const, query: "Trust", recentTurns: 8 };
    const game = await buildContextPreview(pool, imported.campaignId, request);
    expect((game.scopes as { campaignCanon: { trackers?: unknown[] } }).campaignCanon.trackers).toHaveLength(1);

    await pool.query("UPDATE campaigns SET turn_control_style='flexible_scene' WHERE id=$1", [imported.campaignId]);
    const storyteller = await buildContextPreview(pool, imported.campaignId, request);
    expect((storyteller.scopes as { campaignCanon: { trackers?: unknown[] } }).campaignCanon.trackers ?? []).toEqual([]);
    const after = await pool.query<{ trackers: unknown }>("SELECT trackers FROM campaign_state WHERE campaign_id=$1", [imported.campaignId]);
    expect(after.rows[0]!.trackers).toEqual(stored);
  });

  it("assigns tracker IDs when committing an unchanged generated tracker snapshot", async () => {
    const imported = await campaign();
    await pool.query(
      "UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1",
      [imported.campaignId, JSON.stringify([
        { name: "Generated clue", value: "hidden", rules: "Update when revealed." },
        { name: "Generated clue", value: "found", rules: "Keep independently editable." }
      ])]
    );
    const story = JSON.parse(validStory());
    story.tracker_updates = [];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    expect(await runGenerationJob(pool, "story-worker-tracker-ids", 30, credentialSecret)).toBe(true);

    const persisted = await pool.query<{
      trackers: unknown;
      state_snapshot_private: { trackers?: unknown };
    }>(
      `SELECT cs.trackers, t.state_snapshot_private
         FROM campaign_state cs
         JOIN turns t ON t.campaign_id = cs.campaign_id
        WHERE cs.campaign_id = $1 AND t.turn_number = 3`,
      [imported.campaignId]
    );
    expect(persisted.rows[0]?.state_snapshot_private.trackers).toEqual([
      expect.objectContaining({ id: "Generated clue", name: "Generated clue", value: "hidden" }),
      expect.objectContaining({ id: "Generated clue-2", name: "Generated clue", value: "found" })
    ]);
    expect(persisted.rows[0]?.trackers).toEqual([
      expect.objectContaining({ id: "Generated clue", name: "Generated clue", value: "hidden" }),
      expect.objectContaining({ id: "Generated clue-2", name: "Generated clue", value: "found" })
    ]);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
  });

  it("applies a name-only append update to the explicit-ID tracker in current state and accepted snapshot", async () => {
    const imported = await campaign();
    await pool.query(
      "UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1",
      [imported.campaignId, JSON.stringify([
        { id: "location", name: "Location Gamma", value: "closed", rules: "Keep this rule." }
      ])]
    );
    const story = JSON.parse(validStory());
    story.tracker_updates = [{ name: "Location Gamma", value: "open" }];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    expect(await runGenerationJob(pool, "story-worker-tracker-name", 30, credentialSecret)).toBe(true);

    const persisted = await pool.query<{
      trackers: Array<{ id: string; name: string; value: string; rules: string }>;
      snapshotTrackers: Array<{ id: string; name: string; value: string; rules: string }>;
      trackerUpdateEvidence: { version: number; updates: unknown[] } | null;
    }>(
      `SELECT cs.trackers, t.state_snapshot_private->'trackers' AS "snapshotTrackers",
              t.state_snapshot_private->'acceptedTrackerUpdateEvidence' AS "trackerUpdateEvidence"
         FROM campaign_state cs
         JOIN turns t ON t.campaign_id = cs.campaign_id
        WHERE cs.campaign_id = $1 AND t.turn_number = 3`,
      [imported.campaignId]
    );
    const expected = [{ id: "location", name: "Location Gamma", value: "open", rules: "Keep this rule." }];
    expect(persisted.rows[0]?.trackers).toEqual(expected);
    expect(persisted.rows[0]?.snapshotTrackers).toEqual(expected);
    expect(persisted.rows[0]?.trackerUpdateEvidence).toEqual({ version: 1, updates: [{ name: "Location Gamma", value: "open" }] });
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
  });

  it("uses an explicit tracker ID when display names are duplicated", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1", [imported.campaignId, JSON.stringify([
      { id: "north", name: "Gate", value: "closed north", rules: "north rules" },
      { id: "south", name: "Gate", value: "closed south", rules: "south rules" }
    ])]);
    const story = JSON.parse(validStory());
    story.tracker_updates = [{ id: "south", name: "Gate", value: "open south" }];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    await runGenerationJob(pool, "story-worker-tracker-explicit", 30, credentialSecret);

    const state = await pool.query<{ trackers: Array<{ id: string; value: string }> }>(
      "SELECT trackers FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]
    );
    expect(state.rows[0]?.trackers).toEqual([
      expect.objectContaining({ id: "north", value: "closed north" }),
      expect.objectContaining({ id: "south", value: "open south" })
    ]);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
  });

  it("resolves a legacy duplicate pair by its unique legacy ID on append", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1", [imported.campaignId, JSON.stringify([
      { id: "location", name: "Location", value: "old canonical", rules: "lowercase identity" },
      { id: "Location", name: "Location", value: "old legacy", rules: "legacy display identity" }
    ])]);
    const story = JSON.parse(validStory());
    story.tracker_updates = [{ name: "Location", value: "updated legacy" }];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    await runGenerationJob(pool, "story-worker-tracker-legacy", 30, credentialSecret);

    const state = await pool.query<{ trackers: Array<{ id: string; value: string }> }>(
      "SELECT trackers FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]
    );
    expect(state.rows[0]?.trackers).toHaveLength(2);
    expect(state.rows[0]?.trackers).toEqual([
      expect.objectContaining({ id: "location", value: "old canonical" }),
      expect.objectContaining({ id: "Location", value: "updated legacy" })
    ]);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
  });

  it("keeps an ambiguous tracker update recoverable without committing or exposing tracker data", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1", [imported.campaignId, JSON.stringify([
      { id: "north", name: "Gate", value: "north private value", rules: "north rules" },
      { id: "south", name: "Gate", value: "south private value", rules: "south rules" }
    ])]);
    const before = await generationAuthoritySnapshot(pool, imported.campaignId);
    const imagesBefore = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM image_jobs WHERE campaign_id=$1", [imported.campaignId]);
    const story = JSON.parse(validStory());
    story.tracker_updates = [{ name: "Gate", value: "PRIVATE-AMBIGUOUS-VALUE" }];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    expect(await runGenerationJob(pool, "story-worker-tracker-ambiguous", 30, credentialSecret)).toBe(true);

    const after = await generationAuthoritySnapshot(pool, imported.campaignId);
    const imagesAfter = await pool.query<{ count: string }>("SELECT count(*)::text AS count FROM image_jobs WHERE campaign_id=$1", [imported.campaignId]);
    expect(after).toEqual(before);
    expect(imagesAfter.rows[0]?.count).toBe(imagesBefore.rows[0]?.count);
    const stored = await pool.query<{ status: string; error_code: string; error_message: string; recovery_metadata: unknown }>(
      "SELECT status,error_code,error_message,recovery_metadata FROM generation_jobs WHERE id=$1", [job.id]
    );
    expect(stored.rows[0]).toMatchObject({
      status: "recoverable",
      error_code: "tracker_update_identity_invalid",
      error_message: "Tracker updates could not be matched safely. Discard this attempt and resolve the tracker identity before generating again.",
      recovery_metadata: {
        reason: "tracker_update_identity_invalid",
        diagnostic: { code: "tracker_update_identity_invalid", operation: "story_generation", action: "repair_authority" }
      }
    });
    expect(JSON.stringify(stored.rows[0])).not.toContain("PRIVATE-AMBIGUOUS-VALUE");
  });

  it("rejects an unknown explicit tracker ID that conflicts with an existing display name", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id = $1", [imported.campaignId,
      JSON.stringify([{ id: "location", name: "Location Gamma", value: "closed", rules: "Keep this rule." }])]);
    const before = await generationAuthoritySnapshot(pool, imported.campaignId);
    const story = JSON.parse(validStory());
    story.tracker_updates = [{ id: "invented-location", name: "Location Gamma", value: "open" }];
    replies.push({ content: JSON.stringify(story) });
    const job = await queue(imported.campaignId);

    await runGenerationJob(pool, "story-worker-tracker-conflict", 30, credentialSecret);

    expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(before);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "recoverable", errorCode: "tracker_update_identity_invalid" });
  });

  it("applies replacement tracker updates to the saved pre-turn tracker base", async () => {
    const imported = await campaign();
    const baseTrackers = [{ id: "location", name: "Location Gamma", value: "pre-turn", rules: "Saved base rules." }];
    await pool.query("UPDATE turns SET state_snapshot_private = jsonb_set(state_snapshot_private, '{trackers}', $2::jsonb, true) WHERE campaign_id=$1 AND turn_number=1",
      [imported.campaignId, JSON.stringify(baseTrackers)]);
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id=$1", [imported.campaignId,
      JSON.stringify([{ id: "location", name: "Location Gamma", value: "latest-turn", rules: "Latest turn rules." }])]);
    const job = await enqueueLatestReplacement(pool, imported.campaignId, replacementRequest("Replace the latest turn."));
    const story = JSON.parse(validStory("A replacement scene is accepted."));
    story.tracker_updates = [{ name: "Location Gamma", value: "replacement" }];
    replies.push({ content: JSON.stringify(story) });

    await runGenerationJob(pool, "story-worker-tracker-replacement", 30, credentialSecret);

    const persisted = await pool.query<{ trackers: Array<Record<string, unknown>>; snapshotTrackers: Array<Record<string, unknown>> }>(
      `SELECT cs.trackers, t.state_snapshot_private->'trackers' AS "snapshotTrackers"
         FROM campaign_state cs JOIN turns t ON t.campaign_id=cs.campaign_id
        WHERE cs.campaign_id=$1 AND t.turn_number=2`, [imported.campaignId]
    );
    const expected = [{ id: "location", name: "Location Gamma", value: "replacement", rules: "Saved base rules." }];
    expect(persisted.rows[0]?.trackers).toEqual(expected);
    expect(persisted.rows[0]?.snapshotTrackers).toEqual(expected);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", operationKind: "replace_latest" });
  });

  it("preserves the previously accepted turn when replacement tracker identity is ambiguous", async () => {
    const imported = await campaign();
    const ambiguous = [
      { id: "north", name: "Gate", value: "north", rules: "north rules" },
      { id: "south", name: "Gate", value: "south", rules: "south rules" }
    ];
    await pool.query("UPDATE turns SET state_snapshot_private = jsonb_set(state_snapshot_private, '{trackers}', $2::jsonb, true) WHERE campaign_id=$1 AND turn_number=1",
      [imported.campaignId, JSON.stringify(ambiguous)]);
    await pool.query("UPDATE campaign_state SET trackers = $2 WHERE campaign_id=$1", [imported.campaignId, JSON.stringify(ambiguous)]);
    const before = await generationAuthoritySnapshot(pool, imported.campaignId);
    const job = await enqueueLatestReplacement(pool, imported.campaignId, replacementRequest("Replace with an ambiguous tracker."));
    const story = JSON.parse(validStory("This candidate must not replace the accepted turn."));
    story.tracker_updates = [{ name: "Gate", value: "uncertain" }];
    replies.push({ content: JSON.stringify(story) });

    await runGenerationJob(pool, "story-worker-tracker-replacement-ambiguous", 30, credentialSecret);

    expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(before);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "recoverable", errorCode: "tracker_update_identity_invalid" });
  });

  it("allows exactly one concurrent generation to claim and commit a campaign turn", async () => {
    const imported = await campaign();
    const submissions = await Promise.allSettled([
      queue(imported.campaignId, "Take the eastern path."),
      queue(imported.campaignId, "Take the western path.")
    ]);
    const queued = submissions.filter((submission) => submission.status === "fulfilled");
    const conflicts = submissions.filter((submission) => submission.status === "rejected");

    expect(queued).toHaveLength(1);
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0]).toMatchObject({
      reason: {
        kind: "active_job",
        details: { reason: "active_generation" }
      }
    });

    let signalProviderRequest!: () => void;
    const providerRequestStarted = new Promise<void>((resolveStarted) => {
      signalProviderRequest = resolveStarted;
    });
    let releaseProviderResponse!: () => void;
    const providerResponseGate = new Promise<void>((resolveResponse) => {
      releaseProviderResponse = resolveResponse;
    });
    replies.push({
      content: validStory("Only one path becomes the accepted campaign turn."),
      onRequest: signalProviderRequest,
      waitFor: providerResponseGate
    });

    const workerRuns = [
      runGenerationJob(pool, "story-worker-race-a", 30, credentialSecret),
      runGenerationJob(pool, "story-worker-race-b", 30, credentialSecret)
    ];
    await providerRequestStarted;

    let conflictTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const nonClaimingWorker = await Promise.race([
        ...workerRuns,
        new Promise<boolean>((_resolve, reject) => {
          conflictTimeout = setTimeout(
            () => reject(new Error("The second worker did not observe the claimed job.")),
            2_000
          );
        })
      ]);
      expect(nonClaimingWorker).toBe(false);
    } finally {
      if (conflictTimeout) clearTimeout(conflictTimeout);
      releaseProviderResponse();
    }

    const runResults = await Promise.all(workerRuns);
    expect(runResults.filter(Boolean)).toHaveLength(1);
    expect(runResults.filter((result) => !result)).toHaveLength(1);

    const winningSubmission = queued[0];
    if (winningSubmission?.status !== "fulfilled") throw new Error("Expected one generation submission to be queued.");
    expect(await getGenerationJob(pool, winningSubmission.value.id)).toMatchObject({ status: "completed" });
    const committedTurns = await pool.query<{ turn_number: number; narration: string }>(
      `SELECT turn_number, narration
         FROM turns
        WHERE campaign_id = $1 AND turn_number = 3`,
      [imported.campaignId]
    );
    expect(committedTurns.rows).toEqual([{
      turn_number: 3,
      narration: expect.any(String)
    }]);
  });

  it("fills configured slots across worker replicas without duplicate campaign turns", async () => {
    const importedCampaigns = await Promise.all([
      campaign(undefined, `Concurrent scheduler A ${crypto.randomUUID()}`),
      campaign(undefined, `Concurrent scheduler B ${crypto.randomUUID()}`),
      campaign(undefined, `Concurrent scheduler C ${crypto.randomUUID()}`),
      campaign(undefined, `Concurrent scheduler D ${crypto.randomUUID()}`)
    ]);
    let providerRequestsStarted = 0;
    let signalAllProviderRequests!: () => void;
    const allProviderRequests = new Promise<void>((resolveStarted) => {
      signalAllProviderRequests = resolveStarted;
    });
    let releaseProviderResponses!: () => void;
    const providerResponseGate = new Promise<void>((resolveResponses) => {
      releaseProviderResponses = resolveResponses;
    });
    const jobs = await Promise.all(importedCampaigns.map((imported, index) => {
      replies.push({
        content: validStory(`Concurrent scheduler campaign ${index + 1} commits exactly once.`),
        onRequest: () => {
          providerRequestsStarted += 1;
          if (providerRequestsStarted === importedCampaigns.length) signalAllProviderRequests();
        },
        waitFor: providerResponseGate
      });
      return queue(imported.campaignId, `Run concurrent scheduler campaign ${index + 1}.`);
    }));
    const controller = new AbortController();
    const schedulerConfig = {
      workerGenerationConcurrency: 2,
      workerLeaseSeconds: 30,
      workerPollIntervalMs: 10,
      credentialEncryptionKey: credentialSecret,
      assetStorageRoot: "/tmp/infinite-quest-worker-integration"
    } as RuntimeConfig;
    const optionalLanes = {
      illustration: async () => false,
      chronicle: async () => false,
      asset: async () => false
    };
    const workers = [
      runWorker(pool, schedulerConfig, controller.signal, {
        generation: createWorkerGenerationApplication(
          pool,
          credentialSecret,
          createApiIllustrationApplication(pool),
          apiMemoryApplication(pool, credentialSecret),
        ),
        illustration: inertWorkerIllustration,
        memory: inertWorkerMemory,
        optionalLanes
      }),
      runWorker(pool, schedulerConfig, controller.signal, {
        generation: createWorkerGenerationApplication(
          pool,
          credentialSecret,
          createApiIllustrationApplication(pool),
          apiMemoryApplication(pool, credentialSecret),
        ),
        illustration: inertWorkerIllustration,
        memory: inertWorkerMemory,
        optionalLanes
      })
    ];

    try {
      await expect(Promise.race([
        allProviderRequests,
        new Promise((_resolve, reject) => {
          setTimeout(() => reject(new Error("Four generation slots did not reach the provider.")), 5_000);
        })
      ])).resolves.toBeUndefined();
      releaseProviderResponses();
      await expect.poll(async () => Promise.all(
        jobs.map(async (job) => (await getGenerationJob(pool, job.id)).status)
      ), { timeout: 15_000 }).toEqual(["completed", "completed", "completed", "completed"]);
    } finally {
      releaseProviderResponses();
      controller.abort();
      await Promise.all(workers);
    }

    expect(providerRequestsStarted).toBe(4);
    const committed = await pool.query<{ campaign_id: string; count: number; distinct_turns: number }>(
      `SELECT campaign_id, count(*)::int AS count, count(DISTINCT turn_number)::int AS distinct_turns
         FROM turns
        WHERE campaign_id = ANY($1::uuid[]) AND turn_number = 3
        GROUP BY campaign_id
        ORDER BY campaign_id`,
      [importedCampaigns.map((imported) => imported.campaignId)]
    );
    expect(committed.rows).toHaveLength(4);
    expect(committed.rows.every((row) => row.count === 1 && row.distinct_turns === 1)).toBe(true);
  });

  it("reclaims a process-lost lease and fences the stale worker from a duplicate commit", async () => {
    const imported = await campaign();
    const job = await queue(imported.campaignId, "Recover this turn after simulated process loss.");
    const lostWorker = createWorkerGenerationApplication(
      pool,
      credentialSecret,
      createApiIllustrationApplication(pool),
      apiMemoryApplication(pool, credentialSecret),
    );
    const lostClaim = await lostWorker.claimNext({ workerId: "process-lost-worker", leaseSeconds: 30 });
    expect(lostClaim).toMatchObject({ jobId: job.id, attempts: 1 });
    await pool.query(
      "UPDATE generation_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1",
      [job.id]
    );
    replies.push({ content: validStory("The reclaimed worker commits this recovered turn exactly once.") });

    expect(await runGenerationJob(pool, "lease-reclaim-worker", 30, credentialSecret)).toBe(true);
    await expect(lostWorker.executeClaimed({
      workerId: "process-lost-worker",
      leaseSeconds: 30,
      claim: lostClaim!
    })).resolves.toBe(false);

    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", attempts: 2 });
    const committed = await pool.query<{ count: number; distinct_turns: number }>(
      `SELECT count(*)::int AS count, count(DISTINCT turn_number)::int AS distinct_turns
         FROM turns WHERE campaign_id = $1 AND turn_number = 3`,
      [imported.campaignId]
    );
    expect(committed.rows).toEqual([{ count: 1, distinct_turns: 1 }]);
  });

  it("reclaims the persisted validated draft without generating a second narration", async () => {
    const imported = await campaign();
    const narration = "The checkpointed draft reaches Location Gamma exactly once.";
    const requestOffset = requests.length;
    const job = await queue(imported.campaignId, "Resume the checkpointed draft.");
    const checkpointStory = JSON.parse(validStory(narration));
    checkpointStory.canonical_fact_updates = [];
    replies.push({ content: JSON.stringify(checkpointStory) });
    const firstRun = await runGenerationJobAfterCommittedOrchestrationCheckpoint(
      pool, "checkpoint-worker-a", 30, credentialSecret,
      (orchestration) => "validatedMainDraft" in orchestration,
      async () => {
        await pool.query("UPDATE generation_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [job.id]);
      }
    );
    expect(firstRun.checkpointed).toBe(true);
    {
      const checkpoint = await pool.query<{
        orchestration_private: { validatedMainDraft?: { draftHash?: string; requestPayloadHash?: string } };
      }>("SELECT orchestration_private FROM generation_jobs WHERE id = $1", [job.id]);
      expect(checkpoint.rows[0]?.orchestration_private.validatedMainDraft).toMatchObject({
        draftHash: expect.any(String), requestPayloadHash: expect.any(String)
      });
      const interrupted = await pool.query<{ attempts: number; status: string; lease_expired: boolean }>(
        "SELECT attempts, status, lease_expires_at <= now() AS lease_expired FROM generation_jobs WHERE id = $1",
        [job.id]
      );
      expect(interrupted.rows).toEqual([{ attempts: 1, status: "generating", lease_expired: true }]);

      expect(await runGenerationJob(pool, "checkpoint-worker-b", 30, credentialSecret)).toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", attempts: 2 });
      expect(requests.slice(requestOffset).filter((request) => Array.isArray(request.messages))).toHaveLength(1);
      const audit = await pool.query<{ attempt_number: number; recovery_kind: string }>(
        "SELECT attempt_number, recovery_kind FROM generation_attempts WHERE generation_job_id = $1 ORDER BY attempt_number",
        [job.id]
      );
      expect(audit.rows).toEqual([{ attempt_number: 1, recovery_kind: "initial" }]);
      const accepted = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number=$3",
        [imported.campaignId, await initialOwnerId(pool), 3]
      );
      expect(accepted.rows[0]?.n).toBe(1);
      const turn = await pool.query<{ narration: string }>(
        "SELECT narration FROM turns WHERE campaign_id=$1 AND turn_number=$2",
        [imported.campaignId, 3]
      );
      expect(turn.rows[0]?.narration).toBe(narration);
      const artifacts = await pool.query<{ count: number; distinct_turns: number }>(
        `SELECT count(*)::int AS count, count(DISTINCT memory.turn_id)::int AS distinct_turns
           FROM chronicle_memories memory
           JOIN turns turn_row ON turn_row.id = memory.turn_id
          WHERE memory.campaign_id = $1 AND turn_row.turn_number = 3`,
        [imported.campaignId]
      );
      expect(artifacts.rows).toEqual([{ count: 2, distinct_turns: 1 }]);
    }
  });

  it("commits checkpoint-authorized fact updates despite later audit visibility", async () => {
    const imported = await campaign();
    const before = await getCampaignRuntimeState(pool, imported.campaignId);
    const state = await updateCampaignRuntimeState(pool, imported.campaignId, {
      expectedTurnNumber: before.activeTurnNumber,
      expectedRevision: before.revision,
      continuitySummary: "The original beacon is still lit.",
      openThreads: [],
      canonicalFacts: [{ id: null, content: "The original beacon is lit." }],
      scratchpad: "The beacon is visible from the harbor.",
      trackers: before.trackers,
      rpgStats: before.rpgStats,
      eventTriggers: before.eventTriggers,
      pendingEventTriggers: before.pendingEventTriggers
    });
    const sourceFactId = state.canonicalFacts[0]!.id;
    const job = await queue(imported.campaignId, "Change the beacon.");
    const story = JSON.parse(validStory("The beacon goes dark over the harbor."));
    story.canonical_facts = ["The original beacon is dark."];
    story.canonical_fact_updates = [{
      content: "The original beacon is dark.", supersedes_fact_ids: [sourceFactId]
    }];
    replies.push({ content: JSON.stringify(story) });
    const firstRun = await runGenerationJobAfterCommittedOrchestrationCheckpoint(
      pool, "fact-checkpoint-worker-a", 30, credentialSecret,
      (orchestration) => "validatedMainDraft" in orchestration,
      async () => {
        await pool.query("UPDATE generation_attempts SET request_metadata = '{\"sentFactIds\":[]}'::jsonb WHERE generation_job_id = $1", [job.id]);
        await pool.query("UPDATE generation_jobs SET lease_expires_at = now() - interval '1 second' WHERE id = $1", [job.id]);
      }
    );
    expect(firstRun.checkpointed).toBe(true);
    {
      const persisted = await pool.query<{
        orchestration_private: { validatedMainDraft: { sentFactIds: string[] } };
        request_metadata: { sentFactIds: string[] };
      }>(
        `SELECT job.orchestration_private, attempt.request_metadata
           FROM generation_jobs job JOIN generation_attempts attempt ON attempt.generation_job_id = job.id
          WHERE job.id = $1 AND attempt.attempt_number = 1`,
        [job.id]
      );
      expect(persisted.rows[0]).toMatchObject({
        orchestration_private: { validatedMainDraft: { sentFactIds: [sourceFactId] } },
        request_metadata: { sentFactIds: [] }
      });
      expect(await runGenerationJob(pool, "fact-checkpoint-worker-b", 30, credentialSecret)).toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", attempts: 2 });
      const facts = await pool.query<{ content: string; valid_from_turn: number; valid_until_turn: number | null }>(
        `SELECT content, valid_from_turn, valid_until_turn FROM campaign_canonical_facts
          WHERE campaign_id = $1 AND content = ANY($2::text[]) ORDER BY content`,
        [imported.campaignId, ["The original beacon is dark.", "The original beacon is lit."]]
      );
      expect(facts.rows).toEqual([
        { content: "The original beacon is dark.", valid_from_turn: 3, valid_until_turn: null },
        { content: "The original beacon is lit.", valid_from_turn: 2, valid_until_turn: 3 }
      ]);
      expect((await getCampaignRuntimeState(pool, imported.campaignId)).canonicalFacts).toEqual([
        { id: expect.any(String), content: "The original beacon is dark." }
      ]);
    }
  });

  it("requires an explicit retry for an invalid candidate", async () => {
    const imported = await campaign();
    const requestOffset = requests.length;
    const job = await queue(imported.campaignId, "Repair this draft once.");
    replies.push({ content: "not valid story JSON" }, { content: validStory("The single repair response is never repeated.") });
    await runGenerationJob(pool, "repair-worker-a", 30, credentialSecret);
    const pending = await decideGenerationReview(pool, job.id, "retry");
    expect(pending).toMatchObject({ stage: "structure", canKeep: false, canRetry: true });
    expect(await runGenerationJob(pool, "repair-worker-b", 30, credentialSecret)).toBe(true);
    expect(requests.slice(requestOffset).filter((request) => Array.isArray(request.messages))).toHaveLength(2);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({
      status: "completed",
      attempts: 2
    });
    const accepted = await pool.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM turns WHERE campaign_id=$1 AND turn_number=$2",
      [imported.campaignId, 3]
    );
    expect(accepted.rows).toEqual([{ n: 1 }]);
  });

  it("makes a failed event extension recoverable, then retries only that extension", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: false,
      suppressEventTriggers: false,
      rpgStats: [],
      eventTriggers: [{
        id: "checkpoint-after-extension", label: "Checkpoint extension", timing: "after",
        condition: "The narration reaches Location Gamma.", effect: "A lantern appears in the hall.",
        addTextAfter: true, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null
      }],
      pendingEventTriggers: []
    });
    const baseNarration = "The party reaches Location Gamma and opens the hall.";
    const requestOffset = requests.length;
    const job = await queue(imported.campaignId, "Reach Location Gamma.");
    const checkpointStory = JSON.parse(validStory(baseNarration));
    checkpointStory.canonical_fact_updates = [];
    const finalExtensionStory = JSON.parse(validStory(`${baseNarration}\n\nA lantern appears in the hall, guiding the party onward.`));
    finalExtensionStory.canonical_fact_updates = [];
    replies.push(
      { content: JSON.stringify(checkpointStory) },
      { content: JSON.stringify({
        activated_trigger_ids: ["checkpoint-after-extension"],
        reasons: { "checkpoint-after-extension": "The party reaches the hall." }
      }) },
      { content: "not valid extension JSON" },
      { content: JSON.stringify(finalExtensionStory) },
      { content: "", contentForRequest: eventCoverageReply },
      { content: "", contentForRequest: eventCoverageReply }
    );
    const firstRun = await runGenerationJobAfterCommittedOrchestrationCheckpoint(
      pool, "extension-worker-a", 30, credentialSecret,
      (orchestration) => "extensionError" in orchestration,
      async () => undefined
    );
    expect(firstRun.checkpointed).toBe(true);
    {
      const interrupted = await pool.query<{
        attempts: number; status: string;
        orchestration_private: { validatedMainDraft?: unknown; afterEvents?: unknown[]; extensionError?: string };
      }>(
        "SELECT attempts, status, orchestration_private FROM generation_jobs WHERE id = $1",
        [job.id]
      );
      expect(interrupted.rows[0]).toMatchObject({
        attempts: 1,
        status: "recoverable",
        orchestration_private: {
          validatedMainDraft: expect.any(Object),
          afterEvents: [expect.objectContaining({ sourceTriggerId: "checkpoint-after-extension" })],
          extensionError: expect.any(String)
        }
      });
      const uncommitted = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM turns WHERE campaign_id=$1 AND turn_number=$2",
        [imported.campaignId, 3]
      );
      expect(uncommitted.rows).toEqual([{ n: 0 }]);
      await retryGeneration(pool, job.id);
      expect(await runGenerationJob(pool, "extension-worker-b", 30, credentialSecret)).toBe(true);

      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", attempts: 2 });
      expect(requests.slice(requestOffset).filter((request) => Array.isArray(request.messages))).toHaveLength(6);
      const audit = await pool.query<{ attempt_number: number; recovery_kind: string }>(
        "SELECT attempt_number, recovery_kind FROM generation_attempts WHERE generation_job_id = $1 ORDER BY attempt_number",
        [job.id]
      );
      expect(audit.rows).toEqual([{ attempt_number: 1, recovery_kind: "initial" }]);
      const turn = await pool.query<{ narration: string }>(
        "SELECT narration FROM turns WHERE campaign_id=$1 AND turn_number=$2",
        [imported.campaignId, 3]
      );
      expect(turn.rows[0]?.narration).toContain(baseNarration);
      expect(turn.rows[0]?.narration).toContain("A lantern appears in the hall");
      const accepted = await pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM turns WHERE campaign_id=$1 AND owner_user_id=$2 AND turn_number=$3",
        [imported.campaignId, await initialOwnerId(pool), 3]
      );
      expect(accepted.rows[0]?.n).toBe(1);
      const afterState = await pool.query<{ event_triggers: Array<{ id: string; triggeredCount: number }> }>(
        "SELECT event_triggers FROM campaign_state WHERE campaign_id = $1",
        [imported.campaignId]
      );
      expect(afterState.rows[0]?.event_triggers).toContainEqual(
        expect.objectContaining({ id: "checkpoint-after-extension", triggeredCount: 1 })
      );
      const artifacts = await pool.query<{ count: number; distinct_turns: number }>(
        `SELECT count(*)::int AS count, count(DISTINCT memory.turn_id)::int AS distinct_turns
           FROM chronicle_memories memory
           JOIN turns turn_row ON turn_row.id = memory.turn_id
          WHERE memory.campaign_id = $1 AND turn_row.turn_number = 3`,
        [imported.campaignId]
      );
      expect(artifacts.rows).toEqual([{ count: 2, distinct_turns: 1 }]);
    }
  });

  it.each(["legacy", "auto"] as const)("queues a plain JSON picture prompt for every passage of a turn with native text plans and %s", async (textResponseFormatPolicy) => {
    const imported = await campaign();
    const writer = (providerRole: "text" | "auxiliary") => createProvider(pool, { name: `Picture prompt writer ${crypto.randomUUID()}`, providerType: "openai_compatible", providerRole, baseUrl, defaultModel: "deterministic-mock",
      contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration: { textResponseFormatPolicy } }, credentialSecret);
    const story = await writer("text"), auxiliary = await writer("auxiliary");
    try {
      await pool.query("UPDATE campaigns SET text_provider_profile_id=$2,auxiliary_model_choice='profile',auxiliary_provider_profile_id=$3 WHERE id=$1", [imported.campaignId, story.id, auxiliary.id]);
      await setIllustrationConfig(pool, imported.campaignId, illustrationConfigSchema.parse({
        sourcePolicy: "library_only", segmentPromptMode: "ai_refined", segmentWordCount: 100, matchingScope: "campaign", confidenceProfile: "strict"
      }));
      const providers = createWorkerProviderApplicationComposition(pool, { credentialSecret, transport: currentIntegrationProviderTransport(), nativeTextExecutionPlanAdmission: true });
      const application = composeWorkerGenerationApplication(pool, composeApiIllustration(pool, providers.illustration), apiMemoryApplication(pool, credentialSecret), providers.generation);
      const content = validStory(Array.from({ length: 60 }, () => "A lantern opens the quiet observatory.").join(" "));
      for (const streaming of [true, false]) {
        await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming, textResponseFormatPolicy: "auto" })]);
        const job = await queue(imported.campaignId, "Continue into the accepted scene.");
        replies.push(streaming ? { content, streamChunks: [content] } : { content });
        await (await startNextGeneration(application, "native-plan-worker", 30))!.execution;
        const passages = (await pool.query(`SELECT jobs.status, jobs.provider_profile_id, jobs.text_execution_snapshot, jobs.auxiliary_provider_profile_id, jobs.auxiliary_text_execution_snapshot
          FROM turn_illustration_segments segments JOIN turns ON turns.id=segments.turn_id JOIN generation_jobs ON generation_jobs.result_turn_id=turns.id
          LEFT JOIN illustration_prompt_jobs jobs ON jobs.segment_id=segments.id WHERE generation_jobs.id=$1`, [job.id])).rows;
        expect(passages.length).toBeGreaterThan(1);
        expect(passages).toEqual(passages.map(() => ({ status: "queued", provider_profile_id: story.id, text_execution_snapshot: null, auxiliary_provider_profile_id: auxiliary.id, auxiliary_text_execution_snapshot: null })));
      }
    } finally {
      await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE campaign_id=$1", [imported.campaignId]);
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id = ANY($1::uuid[])", [[story.id, auxiliary.id]]);
    }
  });

  type PictureModel = "preset" | "verified" | "unverified" | "legacy";
  /** A model that writes picture prompts. The first two get a prepared route, `unverified` may send nothing, and `legacy` sends plain JSON. */
  const pictureModel = (kind: PictureModel, providerRole: "text" | "auxiliary" = "text", slug = "served-picture-prompts") => createProvider(pool, { name: `Picture prompt writer ${crypto.randomUUID()}`, providerRole, baseUrl,
    contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, isDefault: providerRole === "auxiliary",
    // A preset needs the context size of its models, which only this model list has. The verification of the worker below also holds for this address only.
    ...(kind === "preset" || kind === "verified" ? { baseUrl: `${baseUrl}/detailed` } : {}),
    ...(kind === "preset" ? { providerType: "openrouter" as const, defaultModel: `@preset/${slug}`, textSelection: { kind: "openrouter_preset" as const, slug } }
      : { providerType: "openai_compatible" as const, defaultModel: "deterministic-mock" }),
    configuration: { textResponseFormatPolicy: kind === "legacy" ? "legacy" : "required" } }, credentialSecret);

  /** The story worker and the picture worker as the runtime composes them, with native text plans on. */
  function nativeWorker() {
    const providers = createWorkerProviderApplicationComposition(pool, { credentialSecret, transport: currentIntegrationProviderTransport(), nativeTextExecutionPlanAdmission: true,
      // The API that queues the stories here has no records, and its jobs name that.
      schemaVerificationDigest: sha256(""), schemaVerifications: [{ version: 2, providerType: "openai_compatible", endpointIdentity: providerEndpointIdentity(`${baseUrl}/detailed`), model: "deterministic-mock",
        routeConfigHash: capabilityRouteConfigHash({ textResponseFormatPolicy: "required" }), adapterProtocol: "text-schema-adapter-v2", operation: "illustration_prompt_refinement",
        schemaHash: getProviderOutputSchemaV2("illustration_prompt_refinement", ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION).schemaHash, streaming: false, verifiedAt: new Date(Date.now() - 60_000).toISOString(),
        expiresAt: new Date(Date.now() + 86_400_000).toISOString(), providerRoutingSlugs: [], visibleAnswer: true, nativeOpenTrackerObjects: true }] });
    const ports = createIllustrationWorkerPorts(pool, providers.illustration);
    return {
      providers,
      async writeStory(narration: string) {
        const application = composeWorkerGenerationApplication(pool, composeApiIllustration(pool, providers.illustration), apiMemoryApplication(pool, credentialSecret), providers.generation);
        const story = validStory(narration);
        replies.push({ content: story, streamChunks: [story] });
        await (await startNextGeneration(application, "native-plan-worker", 30))!.execution;
      },
      writePicturePrompt: () => runIllustrationPromptJob(pool, "native-prompt-worker", 30, ports.promptRefinement, ports.costs, providers.illustration)
    };
  }

  it.each([
    { story: "preset", streamed: true }, { story: "verified", streamed: true }, { story: "legacy", streamed: true }, { story: "unverified", streamed: true },
    { story: "preset", streamed: false }, { story: "unverified", streamed: false },
    { story: "legacy", auxiliary: "preset", streamed: true }, { story: "legacy", auxiliary: "unverified", streamed: true }
  ] as readonly { story: PictureModel; auxiliary?: PictureModel; streamed: boolean }[])("writes the picture prompts of a turn by the setting of their model: $story, Auxiliary $auxiliary, streamed $streamed", async ({ story, auxiliary, streamed }) => {
    const imported = await campaign(), ownerUserId = await initialOwnerId(pool);
    await setIllustrationConfig(pool, imported.campaignId, illustrationConfigSchema.parse({
      sourcePolicy: "library_only", segmentPromptMode: "ai_refined", segmentWordCount: 100, matchingScope: "campaign", confidenceProfile: "strict"
    }));
    await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: streamed, textResponseFormatPolicy: "auto" })]);
    const job = await queue(imported.campaignId, "Continue into the accepted scene.");
    try {
      const writer = await pictureModel(story), helper = auxiliary ? await pictureModel(auxiliary, "auxiliary") : null;
      await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [imported.campaignId, writer.id]);
      const worker = nativeWorker();
      await worker.writeStory(Array.from({ length: 60 }, () => "A lantern opens the quiet observatory.").join(" "));

      const prepared = (profileId: string) => expect.objectContaining({ version: 3, state: "prepared", ownerUserId, routeBasis: expect.objectContaining({ credentialReference: profileId }) });
      const storyRoute = story === "legacy" ? null : story === "unverified" ? { version: 3, state: "unavailable", errorCode: "illustration_text_route_unavailable" } : prepared(writer.id);
      const auxiliaryText = auxiliary === "preset" ? { source: "default_auxiliary", providerProfileId: helper!.id, model: expect.any(String), textExecutionSnapshot: prepared(helper!.id) } : null;
      const accepted = (await pool.query("SELECT status, result_turn_id, streaming_segments_state FROM generation_jobs WHERE id=$1", [job.id])).rows[0];
      expect(accepted).toEqual({ status: "completed", result_turn_id: expect.any(String), streaming_segments_state: !streamed ? {} : { provisionalSetId: expect.any(String), illustrationAuxiliaryText: auxiliaryText,
        ...(storyRoute ? { illustrationTextExecutionSnapshot: storyRoute } : { illustrationPlainText: { version: 3, state: "plain_json", providerProfileId: writer.id, model: "deterministic-mock" } }) } });

      // The last passage is never streamed. It gets its prompt when the turn is accepted, by the same rule as the others.
      const passages = async () => (await pool.query("SELECT segments.prompt_source FROM turn_illustration_segments segments JOIN turn_illustration_sets sets ON sets.id=segments.illustration_set_id WHERE segments.turn_id=$1 AND sets.is_active ORDER BY segments.ordinal", [accepted.result_turn_id])).rows;
      const count = (await passages()).length;
      expect(count).toBeGreaterThan(2);
      const queued = (await pool.query(`SELECT jobs.status, jobs.provider_profile_id, jobs.text_execution_snapshot, jobs.auxiliary_provider_profile_id, jobs.auxiliary_text_execution_snapshot FROM illustration_prompt_jobs jobs WHERE jobs.turn_id=$1`, [accepted.result_turn_id])).rows;
      const written = story !== "unverified";
      expect(queued).toEqual(written ? Array.from({ length: count }, () => ({ status: "queued", provider_profile_id: writer.id, text_execution_snapshot: storyRoute,
        auxiliary_provider_profile_id: auxiliaryText?.providerProfileId ?? null, auxiliary_text_execution_snapshot: auxiliaryText?.textExecutionSnapshot ?? null })) : []);

      const offset = requests.length;
      if (written) {
        for (let index = 0; index < count; index += 1) {
          replies.push({ content: JSON.stringify({ image_prompt: "A quiet observatory at night", characters: [] }) });
          await expect(worker.writePicturePrompt()).resolves.toBe(true);
        }
      }
      await expect(worker.writePicturePrompt()).resolves.toBe(false);
      const sent = requests.slice(offset).filter((request) => Array.isArray(request.messages));
      const format = story === "legacy" && !auxiliaryText ? "json_object" : "json_schema";
      expect(sent.map((request) => request.response_format?.type)).toEqual(written ? Array.from({ length: count }, () => format) : []);
      expect(await passages()).toEqual(Array.from({ length: count }, () => ({ prompt_source: written ? "ai_refined" : "ai_fallback" })));
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
      await pool.query("UPDATE provider_profiles SET enabled=false,is_default=false WHERE name LIKE 'Picture prompt writer %'");
      await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
    }
  });

  it.each(["native text plans are switched on", "the text profile becomes a preset", "its first passage has a route of its own"] as const)("goes on without a route for the pictures of a half-written turn when %s", async (change) => {
    const imported = await campaign(), ownerUserId = await initialOwnerId(pool);
    // An older version prepared the route of each passage by itself, and stored none for the turn.
    const ownRoute = change === "its first passage has a route of its own";
    const writer = await pictureModel(ownRoute ? "verified" : "unverified"), route = ownRoute ? expect.objectContaining({ version: 3, state: "prepared" }) : null;
    await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [imported.campaignId, writer.id]);
    await setIllustrationConfig(pool, imported.campaignId, illustrationConfigSchema.parse({
      sourcePolicy: "library_only", segmentPromptMode: "ai_refined", segmentWordCount: 100, matchingScope: "campaign", confidenceProfile: "strict"
    }));
    await pool.query("UPDATE illustration_prompt_jobs SET status='cancelled' WHERE status IN ('queued','refining','recoverable')");
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
    const narration = Array.from({ length: 60 }, () => "A lantern opens the quiet observatory.").join(" ");
    const job = await queue(imported.campaignId, "Continue into the accepted scene.");
    const prompts = async () => (await pool.query(`SELECT jobs.status, jobs.turn_id, jobs.provider_profile_id, jobs.text_execution_snapshot FROM illustration_prompt_jobs jobs
      JOIN turn_illustration_segments segments ON segments.id=jobs.segment_id WHERE jobs.generation_job_id=$1 ORDER BY segments.ordinal`, [job.id])).rows;
    try {
      // The first worker runs without native plans, or is the older version. It queues the first picture prompt and stops while the story streams.
      const worker = nativeWorker(), before = composeApiIllustration(pool, (ownRoute ? worker.providers : workerProviderGraph(pool, credentialSecret)).illustration).generation;
      const scope = { ownerUserId, campaignId: imported.campaignId, generationJobId: job.id }, [passage] = segmentIllustrationText(narration, 100);
      await pool.query("UPDATE generation_jobs SET status='generating', attempts=1, lease_owner='stopped-worker', lease_expires_at=now() + interval '1 minute' WHERE id=$1", [job.id]);
      const setId = (await before.createProvisionalSet(pool, scope, {}))!;
      const config = await before.loadStreamingIllustrationConfig(pool, scope);
      await before.createProvisionalSegment(pool, { ...scope, setId }, { segment: passage!, config, auxiliaryText: null });
      expect(await prompts()).toEqual([{ status: "queued", turn_id: null, provider_profile_id: writer.id, text_execution_snapshot: route }]);
      await pool.query("UPDATE generation_jobs SET streaming_segments_state=$2, lease_expires_at=now() - interval '1 minute' WHERE id=$1", [job.id, JSON.stringify({ provisionalSetId: setId, illustrationAuxiliaryText: null })]);

      // The second worker writes the turn from the beginning. For a preset it would store that there is no route, which the first prompt does not say.
      let later = writer;
      if (change === "the text profile becomes a preset") {
        later = await pictureModel("preset", "text", "picture-prompts");
        await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [imported.campaignId, later.id]);
      }
      await worker.writeStory(narration);

      const accepted = (await pool.query("SELECT status, result_turn_id, streaming_segments_state FROM generation_jobs WHERE id=$1", [job.id])).rows[0];
      expect(accepted).toEqual({ status: "completed", result_turn_id: expect.any(String), streaming_segments_state: { provisionalSetId: setId, illustrationAuxiliaryText: null } });
      const queued = await prompts();
      expect(queued.length).toBeGreaterThan(1);
      // A story that is written a second time is not streamed. Its other passages are queued with the turn, in one transaction that cannot prepare a route.
      expect(queued).toEqual(queued.map((_prompt, index) => ({ status: "queued", turn_id: accepted.result_turn_id, provider_profile_id: (index ? later : writer).id, text_execution_snapshot: index ? null : route })));
      const refinement = { refinePrompt: async (request: { providerProfileId: string; model: string }) => ({ providerRole: "text", providerProfileId: request.providerProfileId, model: request.model, prompt: "A quiet observatory at night", metadata: {} }) };
      for (const _prompt of queued) {
        await expect(runIllustrationPromptJob(pool, "native-prompt-worker", 30, refinement as never, { recordIllustrationCost: async () => null } as never, worker.providers.illustration)).resolves.toBe(true);
      }
      expect((await prompts()).map(({ status }) => status)).toEqual(queued.map(() => "completed"));
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE name LIKE 'Picture prompt writer %'");
    }
  });

  it("reconciles a provisional illustration promotion that rolls back after accepting its turn", async () => {
    const imported = await campaign();
    await setIllustrationConfig(pool, imported.campaignId, illustrationConfigSchema.parse({
      sourcePolicy: "library_only",
      segmentPromptMode: "direct",
      matchingScope: "campaign",
      confidenceProfile: "strict",
      providerProfileId: null,
      model: ""
    }));
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `reject_provisional_illustration_promotion_${suffix}`;
    const triggerName = `reject_provisional_illustration_promotion_trigger_${suffix}`;
    await pool.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.campaign_id::text = '${imported.campaignId}' THEN
          RAISE EXCEPTION 'synthetic provisional illustration promotion failure' USING ERRCODE = '23514';
        END IF;
        RETURN NEW;
      END
    $$`);
    await pool.query(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON turn_illustration_sets
      FOR EACH ROW WHEN (OLD.status = 'provisional' AND NEW.status <> OLD.status)
      EXECUTE FUNCTION ${functionName}()`);
    try {
      const narration = Array.from({ length: 110 }, () => "A lantern opens the quiet observatory.").join(" ");
      const streamedStory = validStory(narration);
      await pool.query(
        "UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1",
        [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]
      );
      replies.push({ content: streamedStory, streamChunks: [streamedStory] });
      const job = await queue(imported.campaignId, "Continue into the accepted scene.");

      await runGenerationJob(pool, "story-worker-illustration-enqueue-failure", 30, credentialSecret);

      const committed = await pool.query<{ id: string; narration: string; memory_kinds: string[] }>(
        `SELECT turns.id, turns.narration,
                array_agg(chronicle_memories.memory_kind ORDER BY chronicle_memories.memory_kind) AS memory_kinds
           FROM turns
           LEFT JOIN chronicle_memories ON chronicle_memories.turn_id = turns.id
          WHERE turns.campaign_id = $1 AND turns.turn_number = 3
          GROUP BY turns.id`,
        [imported.campaignId]
      );
      expect(committed.rows).toEqual([{
        id: expect.any(String),
        narration: expect.stringContaining("A lantern opens the quiet observatory."),
        memory_kinds: ["canonical_fact", "turn_fiction"]
      }]);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({
        status: "completed",
        resultTurnId: committed.rows[0]?.id
      });
      const pending = await pool.query<{
        streaming_segments_state: { provisionalSetId: string; provisionalIllustrationReconciliation: string };
      }>("SELECT streaming_segments_state FROM generation_jobs WHERE id = $1", [job.id]);
      expect(pending.rows).toEqual([{
        streaming_segments_state: {
          provisionalSetId: expect.any(String),
          // The turn began without an Auxiliary model, and its later pictures stay without one.
          illustrationAuxiliaryText: null,
          provisionalIllustrationReconciliation: "pending"
        }
      }]);
      expect(await pool.query(
        `SELECT campaigns.active_turn_number, campaign_state.scratchpad_private
           FROM campaigns
           JOIN campaign_state ON campaign_state.campaign_id = campaigns.id
          WHERE campaigns.id = $1`,
        [imported.campaignId]
      )).toMatchObject({
        rows: [{
          active_turn_number: 3,
          scratchpad_private: "Private synthetic continuity marker."
        }]
      });
      const provisional = await pool.query<{ id: string; turn_id: string | null; status: string }>(
        "SELECT id, turn_id, status FROM turn_illustration_sets WHERE generation_job_id = $1",
        [job.id]
      );
      expect(provisional.rows).toEqual([{
        id: pending.rows[0]!.streaming_segments_state.provisionalSetId,
        turn_id: null,
        status: "provisional"
      }]);

      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON turn_illustration_sets`);
      expect(await reconcileNextAcceptedStreamingIllustration(
        pool,
        createApiIllustrationApplication(pool).generation
      )).toBe(true);
      expect(await pool.query(
        "SELECT turn_id, status FROM turn_illustration_sets WHERE id = $1",
        [provisional.rows[0]!.id]
      )).toMatchObject({ rows: [{ turn_id: committed.rows[0]!.id, status: "queued" }] });
      expect(await pool.query(
        "SELECT streaming_segments_state FROM generation_jobs WHERE id = $1",
        [job.id]
      )).toMatchObject({ rows: [{ streaming_segments_state: { provisionalSetId: provisional.rows[0]!.id } }] });
      expect(await reconcileNextAcceptedStreamingIllustration(
        pool,
        createApiIllustrationApplication(pool).generation
      )).toBe(false);
      expect(await pool.query(
        "SELECT count(*)::int AS count FROM turns WHERE campaign_id = $1",
        [imported.campaignId]
      )).toMatchObject({ rows: [{ count: 3 }] });
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON turn_illustration_sets`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
    }
  });

  it("stages an idempotent latest-turn replacement and swaps it only after validated commit", async () => {
    const imported = await campaign();
    const expectedReplacementAudit = {
      auditVersion: "chronicle-retrieval-audit-v1",
      configuredImplementation: "legacy_hybrid",
      effectiveImplementation: "legacy_hybrid",
      effectiveMode: "lexical_only",
      fallbackCode: "semantic_not_configured",
      provider: { resolutionSource: "none", resolvedRole: null, providerType: null, model: null },
      queryVectorPath: "none",
      providerCallOutcome: "not_attempted",
      queryEmbeddingRequests: 0,
      queryCacheHits: 0,
      queryCacheMisses: 0
    };
    const before = await pool.query<{
      id: string;
      narration: string;
      xmin: string;
      model_metadata: Record<string, unknown>;
    }>(
      `SELECT id, narration, xmin::text AS xmin, model_metadata
         FROM turns
        WHERE campaign_id = $1 AND turn_number = 2`,
      [imported.campaignId]
    );
    const originalAudit = before.rows[0]?.model_metadata.chronicleRetrieval ?? null;
    const retainedTurn = await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );
    const request = replacementRequest("Take the eastern path instead.");
    const job = await enqueueLatestReplacement(pool, imported.campaignId, request);
    const replay = await enqueueLatestReplacement(pool, imported.campaignId, request);

    expect(replay).toMatchObject({ id: job.id, duplicate: true, operationKind: "replace_latest" });
    await expect(enqueueLatestReplacement(pool, imported.campaignId, {
      ...request,
      action: "Attempt to reuse the key with different content."
    })).rejects.toMatchObject({
      kind: "conflict",
      details: { reason: "idempotency_mismatch" }
    });
    const stagedOriginal = await pool.query<{
      id: string;
      narration: string;
      xmin: string;
      model_metadata: Record<string, unknown>;
    }>(
      `SELECT id, narration, xmin::text AS xmin, model_metadata
         FROM turns
        WHERE campaign_id = $1 AND turn_number = 2`,
      [imported.campaignId]
    );
    expect(stagedOriginal).toEqual(before);
    expect(stagedOriginal.rows[0]?.model_metadata.chronicleRetrieval ?? null).toStrictEqual(originalAudit);

    replies.push({ content: validStory("The eastern path opens into a newly validated replacement scene.") });
    const requestCount = requests.length;
    expect(await runGenerationJob(pool, "story-worker-replacement", 30, credentialSecret)).toBe(true);

    const after = await pool.query<{
      id: string;
      action: string;
      narration: string;
      model_metadata: Record<string, unknown>;
    }>(
      "SELECT id, action, narration, model_metadata FROM turns WHERE campaign_id = $1 AND turn_number = 2",
      [imported.campaignId]
    );
    expect(after.rows[0]).toMatchObject({
      action: "Take the eastern path instead."
    });
    expect(after.rows[0]?.narration).not.toBe(before.rows[0]?.narration);
    expect(after.rows[0]?.id).not.toBe(before.rows[0]?.id);
    expect(after.rows[0]?.model_metadata.chronicleRetrieval).toStrictEqual(expectedReplacementAudit);
    const acceptedTurns = await pool.query<{
      id: string;
      turn_number: number;
      model_metadata: Record<string, unknown>;
    }>(
      "SELECT id, turn_number, model_metadata FROM turns WHERE campaign_id = $1 ORDER BY turn_number",
      [imported.campaignId]
    );
    expect(acceptedTurns.rows).toEqual([
      expect.objectContaining({ id: retainedTurn.rows[0]?.id, turn_number: 1 }),
      expect.objectContaining({
        id: after.rows[0]?.id,
        turn_number: 2,
        model_metadata: expect.objectContaining({ chronicleRetrieval: expectedReplacementAudit })
      })
    ]);
    expect(acceptedTurns.rows.map((turn) => turn.id)).not.toContain(before.rows[0]?.id);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", operationKind: "replace_latest" });

    const replacementMemory = await pool.query<{ turn_id: string; content: string }>(
      `SELECT turn_id, content
         FROM chronicle_memories
        WHERE campaign_id = $1 AND ordinal = 2 AND memory_kind = 'turn_fiction'`,
      [imported.campaignId]
    );
    expect(replacementMemory.rows).toEqual([{
      turn_id: after.rows[0]?.id,
      content: expect.stringContaining("newly validated replacement scene")
    }]);
    expect(replacementMemory.rows[0]?.content).not.toContain(before.rows[0]?.narration ?? "");

    const replacementRequests = requests.slice(requestCount).map((entry) => JSON.stringify(entry)).join("\n");
    expect(replacementRequests).toContain("Marker One");
    expect(replacementRequests).not.toContain("Marker Two becomes visible");
    expect(replacementRequests).not.toContain("Object Gamma remains at Location Beta");
    expect(replacementRequests).not.toContain("Private synthetic state");
  });

  it("preserves the accepted latest turn when replacement generation has a provider transport failure", async () => {
    const imported = await campaign();
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    const unavailableProvider = await createProvider(pool, {
      name: `Unavailable replacement provider ${crypto.randomUUID()}`,
      providerType: "openai_compatible",
      providerRole: "text",
      baseUrl,
      defaultModel: "unavailable-model",
      contextWindowTokens: 32768,
      maxOutputTokens: 4096,
      temperature: 0,
      enabled: true,
      configuration: { textResponseFormatPolicy: "auto" }
    }, credentialSecret);
    const before = await pool.query<{ id: string; narration: string; active_turn_number: number }>(
      `SELECT t.id, t.narration, c.active_turn_number
         FROM turns t JOIN campaigns c ON c.id = t.campaign_id
        WHERE t.campaign_id = $1 AND t.turn_number = 2`,
      [imported.campaignId]
    );
    const authorityBefore = await generationAuthoritySnapshot(pool, imported.campaignId);
    const job = await enqueueLatestReplacement(
      pool,
      imported.campaignId,
      replacementRequest("Try a replacement that cannot reach its provider.", 2, unavailableProvider.id)
    );

    try {
      expect(await runGenerationJob(pool, "story-worker-replacement-transport", 30, credentialSecret)).toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "failed", errorCode: "generation_failed" });
      const events = [...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .map(([event]) => event)
        .filter((event): event is Record<string, unknown> => {
          if (typeof event !== "object" || event === null) return false;
          const record = event as Record<string, unknown>;
          return record.generationJobId === job.id
            && (record.event === "turn_generation_provider_failed" || record.event === "turn_generation_failed");
        });
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({
          event: "turn_generation_provider_failed",
          errorCode: "provider_transport_error",
          providerCategory: "network",
          transportTimedOut: false
        }),
        expect.objectContaining({ event: "turn_generation_failed", errorCode: "provider_transport_error" })
      ]));
      for (const event of events) {
        expect(event).toMatchObject({
          campaignId: imported.campaignId,
          providerProfileId: unavailableProvider.id,
          expectedTurnNumber: 2,
          operationKind: "replace_latest",
          jobAttempt: 1
        });
      }
      const serializedEvents = JSON.stringify(events);
      expect(serializedEvents).not.toContain("openai_compatible");
      expect(serializedEvents).not.toContain("unavailable-model");
      expect(serializedEvents).not.toContain("transport_failure");
      expect(events).not.toContainEqual(expect.objectContaining({ providerType: expect.anything() }));
      expect(events).not.toContainEqual(expect.objectContaining({ requestedModel: expect.anything() }));
      expect(await pool.query(
        `SELECT t.id, t.narration, c.active_turn_number
           FROM turns t JOIN campaigns c ON c.id = t.campaign_id
          WHERE t.campaign_id = $1 AND t.turn_number = 2`,
        [imported.campaignId]
      )).toMatchObject({ rows: [before.rows[0]] });
      expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(authorityBefore);
    } finally {
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("replaces turn one from the initial campaign snapshot", async () => {
    const imported = await campaign();
    await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 1 });
    const before = await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );
    const job = await enqueueLatestReplacement(
      pool,
      imported.campaignId,
      replacementRequest("Begin the adventure along a different path.", 1)
    );
    replies.push({ content: validStory("A different opening scene begins at Location Alpha.") });
    expect(await runGenerationJob(pool, "story-worker-replacement-turn-one", 30, credentialSecret)).toBe(true);
    const turns = await pool.query<{ id: string; turn_number: number; action: string }>(
      "SELECT id, turn_number, action FROM turns WHERE campaign_id = $1 ORDER BY turn_number",
      [imported.campaignId]
    );
    expect(turns.rows).toHaveLength(1);
    expect(turns.rows[0]).toMatchObject({ turn_number: 1, action: "Begin the adventure along a different path." });
    expect(turns.rows[0]?.id).not.toBe(before.rows[0]?.id);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
  });

  it("rolls back the replacement commit completely when its turn swap fails", async () => {
    const imported = await campaign();
    const authorityBefore = await generationAuthoritySnapshot(pool, imported.campaignId);
    const before = await pool.query<{ id: string; narration: string }>(
      "SELECT id, narration FROM turns WHERE campaign_id = $1 AND turn_number = 2",
      [imported.campaignId]
    );
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `reject_replacement_delete_${suffix}`;
    const triggerName = `reject_replacement_delete_trigger_${suffix}`;
    await pool.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.campaign_id::text = '${imported.campaignId}' THEN RAISE EXCEPTION 'synthetic replacement delete failure'; END IF;
        RETURN OLD;
      END
    $$`);
    await pool.query(`CREATE TRIGGER ${triggerName} BEFORE DELETE ON turns FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
    const info = vi.spyOn(logger, "info");
    const errors = vi.spyOn(logger, "error");
    try {
      const job = await enqueueLatestReplacement(pool, imported.campaignId, replacementRequest("Trigger a rollback-safe replacement."));
      const requestCount = servedReplies.length;
      replies.push({ content: validStory("This response must not survive the synthetic commit failure.") });
      expect(await runGenerationJob(pool, "story-worker-replacement-rollback", 30, credentialSecret)).toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "failed" });
      expect(servedReplies.length - requestCount).toBe(1);
      expect(info).toHaveBeenCalledWith(expect.objectContaining({
        event: "turn_generation_provider_result_received", generationJobId: job.id, jobAttempt: 1
      }));
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        event: "turn_generation_failure_observed", generationJobId: job.id, jobAttempt: 1, phase: "turn_commit"
      }));
      expect(JSON.stringify(errors.mock.calls)).not.toContain("synthetic replacement delete failure");
      expect(await pool.query(
        "SELECT id, narration FROM turns WHERE campaign_id = $1 AND turn_number = 2",
        [imported.campaignId]
      )).toMatchObject({ rows: [before.rows[0]] });
      expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(authorityBefore);
    } finally {
      info.mockRestore();
      errors.mockRestore();
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON turns`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
  });

  it("records a primary checkpoint write failure after one provider response and leaves campaign authority intact", async () => {
    const imported = await campaign();
    const authorityBefore = await generationAuthoritySnapshot(pool, imported.campaignId);
    const job = await queue(imported.campaignId, "Walk toward the observatory.");
    const requestCount = servedReplies.length;
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const functionName = `reject_primary_checkpoint_${suffix}`;
    const triggerName = `reject_checkpoint_trigger_${suffix}`;
    await pool.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id::text = '${job.id}' AND NEW.orchestration_private ? 'primaryResult' THEN
          RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'PRIVATE_CHECKPOINT_WRITE_CANARY';
        END IF;
        RETURN NEW;
      END
    $$`);
    const info = vi.spyOn(logger, "info");
    const errors = vi.spyOn(logger, "error");
    try {
      await pool.query(`CREATE TRIGGER ${triggerName} BEFORE UPDATE ON generation_jobs FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
      replies.push({ content: validStory("The observatory comes into view.") });
      expect(await runGenerationJob(pool, "checkpoint-write-failure", 30, credentialSecret)).toBe(true);
      expect(servedReplies.length - requestCount).toBe(1);
      expect(await pool.query(
        `SELECT status, result_turn_id, orchestration_private->'lastFailureDiagnostic'->>'phase' AS phase
           FROM generation_jobs WHERE id = $1 AND owner_user_id = $2`, [job.id, await initialOwnerId(pool)]
      )).toMatchObject({ rows: [{ status: "failed", result_turn_id: null, phase: "primary_result_checkpoint" }] });
      expect(info).toHaveBeenCalledWith(expect.objectContaining({
        event: "turn_generation_provider_result_received", generationJobId: job.id, jobAttempt: 1
      }));
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        event: "turn_generation_failure_observed", generationJobId: job.id, jobAttempt: 1,
        phase: "primary_result_checkpoint", errorCode: "40001"
      }));
      expect(JSON.stringify(errors.mock.calls)).not.toContain("PRIVATE_CHECKPOINT_WRITE_CANARY");
      expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(authorityBefore);
    } finally {
      info.mockRestore();
      errors.mockRestore();
      await pool.query(`DROP TRIGGER IF EXISTS ${triggerName} ON generation_jobs`);
      await pool.query(`DROP FUNCTION IF EXISTS ${functionName}()`);
    }
  });

  it("continues remote story generation when a separate local embedding provider is unavailable", async () => {
    const imported = await campaign();
    const embeddingProvider = await createProvider(pool, {
      name: `Unavailable local embeddings ${crypto.randomUUID()}`,
      providerType: "lmstudio",
      providerRole: "embedding",
      baseUrl: "http://127.0.0.1:1",
      defaultModel: "text-embedding-nomic-embed-text-v1.5",
      contextWindowTokens: 8192,
      maxOutputTokens: 1024,
      temperature: 0,
      enabled: true,
      configuration: {}
    }, credentialSecret);
    await setCampaignEmbeddingConfig(pool, imported.campaignId, {
      enabled: true,
      providerProfileId: embeddingProvider.id,
      model: "text-embedding-nomic-embed-text-v1.5",
      batchSize: 8
    });
    replies.push({ content: validStory("Remote story generation remains available through lexical Chronicle retrieval.") });
    const job = await queue(imported.campaignId, "Continue despite unavailable local embeddings.");

    await runGenerationJob(pool, "story-worker-provider-separation", 30, credentialSecret);

    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    expect(await getGenerationResult(pool, job.id)).toMatchObject({
      status: "completed",
      narration: expect.stringContaining("lexical Chronicle retrieval")
    });
    await pool.query(
      "DELETE FROM chronicle_jobs WHERE campaign_id = $1",
      [imported.campaignId]
    );
  });

  it("records every durable generation phase in order", async () => {
    const suffix = crypto.randomUUID().replaceAll("-", "");
    const auditTable = `generation_status_audit_${suffix}`;
    const auditFunction = `record_generation_status_${suffix}`;
    const insertTrigger = `generation_status_insert_${suffix}`;
    const updateTrigger = `generation_status_update_${suffix}`;
    await pool.query(`CREATE TABLE ${auditTable} (
      sequence bigserial PRIMARY KEY,
      generation_job_id uuid NOT NULL,
      status text NOT NULL
    )`);
    await pool.query(`CREATE FUNCTION ${auditFunction}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        INSERT INTO ${auditTable} (generation_job_id, status) VALUES (NEW.id, NEW.status);
        RETURN NEW;
      END
    $$`);
    await pool.query(`CREATE TRIGGER ${insertTrigger} AFTER INSERT ON generation_jobs
      FOR EACH ROW EXECUTE FUNCTION ${auditFunction}()`);
    await pool.query(`CREATE TRIGGER ${updateTrigger} AFTER UPDATE OF status ON generation_jobs
      FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status) EXECUTE FUNCTION ${auditFunction}()`);
    try {
      const imported = await campaign();
      replies.push({ content: validStory() });
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, `story-worker-progress-${suffix}`, 30, credentialSecret);
      const statuses = await pool.query<{ status: string }>(
        `SELECT status FROM ${auditTable} WHERE generation_job_id = $1 ORDER BY sequence`,
        [job.id]
      );
      expect(statuses.rows.map((row) => row.status)).toEqual([
        "queued",
        "assessing",
        "generating",
        "validating",
        "committing",
        "completed"
      ]);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${insertTrigger} ON generation_jobs`);
      await pool.query(`DROP TRIGGER IF EXISTS ${updateTrigger} ON generation_jobs`);
      await pool.query(`DROP FUNCTION IF EXISTS ${auditFunction}()`);
      await pool.query(`DROP TABLE IF EXISTS ${auditTable}`);
    }
  });

  it("rewinds the existing campaign without copying its world or campaign", async () => {
    const imported = await campaign();
    replies.push({ content: validStory() });
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-rewind", 30, credentialSecret);
    const before = await pool.query<{ worlds: string; campaigns: string }>(
      `SELECT (SELECT count(*) FROM worlds)::text AS worlds,
              (SELECT count(*) FROM campaigns)::text AS campaigns`
    );
    const costBefore = await pool.query<{ count: string; amount: string }>(
      `SELECT count(*)::text AS count, coalesce(sum(amount), 0)::text AS amount
         FROM provider_cost_events WHERE campaign_id = $1`,
      [imported.campaignId]
    );

    const rewound = await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 2 });

    expect(rewound).toMatchObject({
      campaignId: imported.campaignId,
      activeTurnNumber: 2,
      discardedTurnCount: 1,
      stateSnapshot: { scratchpad: "Private synthetic continuity marker." }
    });
    const after = await pool.query<{ worlds: string; campaigns: string }>(
      `SELECT (SELECT count(*) FROM worlds)::text AS worlds,
              (SELECT count(*) FROM campaigns)::text AS campaigns`
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    const campaignState = await pool.query<{ active_turn_number: number; scratchpad_private: string }>(
      `SELECT c.active_turn_number, cs.scratchpad_private
         FROM campaigns c JOIN campaign_state cs ON cs.campaign_id = c.id
        WHERE c.id = $1`,
      [imported.campaignId]
    );
    expect(campaignState.rows[0]).toEqual({
      active_turn_number: 2,
      scratchpad_private: "Private synthetic continuity marker."
    });
    const ledger = await pool.query<{ turn_number: number }>(
      "SELECT turn_number FROM turns WHERE campaign_id = $1 ORDER BY turn_number",
      [imported.campaignId]
    );
    expect(ledger.rows.map((row) => row.turn_number)).toEqual([1, 2]);
    const discardedArtifacts = await pool.query<{ jobs: string; memories: string }>(
      `SELECT
         (SELECT count(*) FROM generation_jobs WHERE id = $2)::text AS jobs,
         (SELECT count(*) FROM chronicle_memories WHERE campaign_id = $1 AND content LIKE '%Marker Three%')::text AS memories`,
      [imported.campaignId, job.id]
    );
    expect(discardedArtifacts.rows[0]).toEqual({ jobs: "0", memories: "0" });
    const costAfter = await pool.query<{ count: string; amount: string; attributed: string }>(
      `SELECT count(*)::text AS count, coalesce(sum(amount), 0)::text AS amount,
              count(*) FILTER (WHERE turn_id IS NOT NULL)::text AS attributed
         FROM provider_cost_events WHERE campaign_id = $1`,
      [imported.campaignId]
    );
    expect(costAfter.rows[0]).toMatchObject({
      count: costBefore.rows[0]?.count,
      amount: costBefore.rows[0]?.amount,
      attributed: "0"
    });
  });

  it("deletes provisional streaming image jobs when rewinding their generation", async () => {
    const imported = await campaign();
    const campaignRow = await pool.query<{ owner_user_id: string }>(
      "SELECT owner_user_id FROM campaigns WHERE id = $1",
      [imported.campaignId]
    );
    const ownerUserId = campaignRow.rows[0]?.owner_user_id;
    if (!ownerUserId) throw new Error("Synthetic campaign owner was not found.");
    const generationJob = await pool.query<{ id: string }>(
      `INSERT INTO generation_jobs (
         owner_user_id, campaign_id, provider_profile_id, idempotency_key, expected_turn_number,
         action, status, requested_model, completed_at
       ) VALUES ($1,$2,$3,$4,3,'Synthetic streaming fixture','completed','deterministic-mock',now())
       RETURNING id`,
      [ownerUserId, imported.campaignId, providerId, crypto.randomUUID()]
    );
    const generationJobId = generationJob.rows[0]?.id;
    if (!generationJobId) throw new Error("Synthetic generation job was not created.");
    const imageJob = await pool.query<{ id: string }>(
      `INSERT INTO image_jobs (
         owner_user_id, campaign_id, turn_id, provider_profile_id, requested_model, prompt,
         prompt_hash, status, provider_type, target_type, generation_job_id, completed_at
       ) VALUES ($1,$2,NULL,$3,'deterministic-mock','Synthetic provisional illustration',
                 'synthetic-provisional-illustration','completed','openai_compatible',
                 'streaming_illustration',$4,now()) RETURNING id`,
      [ownerUserId, imported.campaignId, providerId, generationJobId]
    );
    const imageJobId = imageJob.rows[0]?.id;
    if (!imageJobId) throw new Error("Synthetic streaming image job was not created.");

    await expect(rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 1 })).resolves.toMatchObject({
      activeTurnNumber: 1,
      discardedTurnCount: 1
    });
    await expect(pool.query("SELECT id FROM image_jobs WHERE id = $1", [imageJobId]))
      .resolves.toMatchObject({ rows: [] });
  });

  it("branches an existing campaign up to a specific turn into a separate independent campaign", async () => {
    const imported = await campaign();
    const branchProfile = {
      name: "Branch Hero",
      profile: {
        identity: { aliases: ["The Split Path"], pronouns: "she/her" },
        story: { role: "Pathfinder" },
        appearance: { eyes: "amber" },
        unclassifiedNotes: ""
      }
    };
    await storeStartingProfile(pool, imported.campaignId, branchProfile, 5);
    replies.push({ content: validStory() });
    await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-branch", 30, credentialSecret);

    const branched = await branchCampaign(pool, imported.campaignId, { targetTurnNumber: 2, title: "My Branch Story" });
    expect(branched).toMatchObject({
      title: "My Branch Story",
      activeTurnNumber: 2
    });
    expect(branched.id).not.toBe(imported.campaignId);
    expect(await storedStartingProfile(pool, branched.id)).toMatchObject({ character_profile: branchProfile, character_profile_revision: 1 });
    expect(await pool.query(
      `SELECT revision, edit_source, next_profile
         FROM campaign_character_profile_edits WHERE campaign_id = $1`,
      [branched.id]
    )).toMatchObject({
      rows: [{ revision: 1, edit_source: "branch", next_profile: branchProfile }]
    });

    const parentCampaign = await pool.query<{ active_turn_number: number }>(
      "SELECT active_turn_number FROM campaigns WHERE id = $1",
      [imported.campaignId]
    );
    expect(parentCampaign.rows[0]?.active_turn_number).toBe(3);

    const branchTurns = await pool.query<{ turn_number: number }>(
      "SELECT turn_number FROM turns WHERE campaign_id = $1 ORDER BY turn_number ASC",
      [branched.id]
    );
    expect(branchTurns.rows.map((row) => row.turn_number)).toEqual([1, 2]);
    const branchMemories = await pool.query<{
      campaign_id: string;
      world_version_id: string;
      turn_campaign_id: string;
      ordinal: number;
    }>(
      `SELECT memory.campaign_id, memory.world_version_id,
              turn_row.campaign_id AS turn_campaign_id, memory.ordinal
         FROM chronicle_memories memory
         JOIN turns turn_row ON turn_row.id = memory.turn_id
        WHERE memory.campaign_id = $1 AND memory.memory_kind = 'turn_fiction'
        ORDER BY memory.ordinal`,
      [branched.id]
    );
    expect(branchMemories.rows).toEqual([
      {
        campaign_id: branched.id,
        world_version_id: imported.worldVersionId,
        turn_campaign_id: branched.id,
        ordinal: 1
      },
      {
        campaign_id: branched.id,
        world_version_id: imported.worldVersionId,
        turn_campaign_id: branched.id,
        ordinal: 2
      }
    ]);
  });

  it("canonicalizes branch materialized tracker state without rewriting accepted turns", async () => {
    const imported = await campaign();
    const acceptedTrackers = [
      { name: "Accepted path", value: "open", rules: "Update when the path closes." }
    ];
    const editedTrackers = [
      { label: "Edited oath", currentValue: "unbroken", updateRules: "Update when tested." }
    ];
    const defaultTriggers = [
      { name: "Branch promise", value: "pending", rules: "Update when fulfilled." }
    ];
    const initialTrackers = [
      { title: "Initial lantern", value: "lit", rules: "Update when extinguished." }
    ];
    await pool.query(
      `UPDATE turns
          SET state_snapshot_private = jsonb_set(
            coalesce(state_snapshot_private, '{}'::jsonb),
            '{trackers}',
            $2::jsonb,
            true
          )
        WHERE campaign_id = $1 AND turn_number = 1`,
      [imported.campaignId, JSON.stringify(acceptedTrackers)]
    );
    await pool.query(
      `UPDATE campaign_state
          SET default_triggers = $2::jsonb,
              initial_state_snapshot = jsonb_set(
                coalesce(initial_state_snapshot, '{}'::jsonb),
                '{trackers}',
                $3::jsonb,
                true
              )
        WHERE campaign_id = $1`,
      [imported.campaignId, JSON.stringify(defaultTriggers), JSON.stringify(initialTrackers)]
    );
    await pool.query(
      `INSERT INTO campaign_state_edits (
         owner_user_id, campaign_id, effective_turn_number, revision,
         state_snapshot_private, changed_fields
       )
       SELECT owner_user_id, id, 1, 1, $2::jsonb, '["trackers"]'::jsonb
         FROM campaigns WHERE id = $1`,
      [imported.campaignId, JSON.stringify({
        scratchpad: "The branch oath is current.",
        trackers: editedTrackers,
        eventTriggers: [],
        pendingEventTriggers: [],
        rpgStats: []
      })]
    );
    const acceptedBefore = await pool.query<{ state_snapshot_private: Record<string, unknown> }>(
      "SELECT state_snapshot_private FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );

    const branched = await branchCampaign(pool, imported.campaignId, { targetTurnNumber: 1 });

    const branchState = await pool.query<{
      trackers: unknown;
      default_triggers: unknown;
      initial_state_snapshot: { trackers?: unknown };
    }>(
      `SELECT trackers, default_triggers, initial_state_snapshot
         FROM campaign_state WHERE campaign_id = $1`,
      [branched.id]
    );
    const branchEdit = await pool.query<{ state_snapshot_private: { trackers?: unknown } }>(
      "SELECT state_snapshot_private FROM campaign_state_edits WHERE campaign_id = $1",
      [branched.id]
    );
    const acceptedAfter = await pool.query<{ state_snapshot_private: Record<string, unknown> }>(
      "SELECT state_snapshot_private FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );
    const copiedTurn = await pool.query<{ state_snapshot_private: Record<string, unknown> }>(
      "SELECT state_snapshot_private FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [branched.id]
    );

    expect(branchState.rows[0]).toMatchObject({
      trackers: [
        expect.objectContaining({ id: "Edited oath", name: "Edited oath" })
      ],
      default_triggers: [
        expect.objectContaining({ id: "Branch promise", name: "Branch promise" })
      ],
      initial_state_snapshot: {
        trackers: [
          expect.objectContaining({ id: "Initial lantern", name: "Initial lantern" })
        ]
      }
    });
    expect(branchEdit.rows[0]?.state_snapshot_private.trackers).toEqual([
      expect.objectContaining({ id: "Edited oath", name: "Edited oath" })
    ]);
    expect(acceptedAfter.rows[0]?.state_snapshot_private).toEqual(acceptedBefore.rows[0]?.state_snapshot_private);
    expect(copiedTurn.rows[0]?.state_snapshot_private).toEqual(acceptedBefore.rows[0]?.state_snapshot_private);
    expect(copiedTurn.rows[0]?.state_snapshot_private.trackers).toEqual(acceptedTrackers);
  });

  it("copies artwork references to mapped branch turns and preserves the blob after deleting the parent", async () => {
    const imported = await campaign();
    const source = await pool.query<{ owner_user_id: string; turn_id: string }>(
      `SELECT c.owner_user_id, t.id AS turn_id
         FROM campaigns c
         JOIN turns t ON t.campaign_id = c.id AND t.owner_user_id = c.owner_user_id
        WHERE c.id = $1 AND t.turn_number = 2`,
      [imported.campaignId]
    );
    const sourceRow = source.rows[0];
    if (!sourceRow) throw new Error("Synthetic source turn was not found.");
    const asset = await pool.query<{ id: string }>(
      `INSERT INTO assets (
         owner_user_id, campaign_id, turn_id, content_hash, storage_driver,
         storage_path, mime_type, byte_length
       ) VALUES ($1,$2,$3,$4,'filesystem',$5,'image/png',4) RETURNING id`,
      [sourceRow.owner_user_id, imported.campaignId, sourceRow.turn_id,
        `branch-artwork-${crypto.randomUUID()}`, `branch-artwork/${crypto.randomUUID()}.png`]
    );
    const assetId = asset.rows[0]?.id;
    if (!assetId) throw new Error("Synthetic asset was not created.");
    await pool.query(
      `INSERT INTO asset_references (owner_user_id, asset_id, campaign_id, turn_id, asset_role)
       VALUES ($1,$2,$3,$4,'turn_illustration')`,
      [sourceRow.owner_user_id, assetId, imported.campaignId, sourceRow.turn_id]
    );

    const branched = await branchCampaign(pool, imported.campaignId, { targetTurnNumber: 2 });
    const branchReference = await pool.query<{ turn_number: number }>(
      `SELECT t.turn_number
         FROM asset_references ar
         JOIN turns t ON t.id = ar.turn_id AND t.campaign_id = ar.campaign_id
        WHERE ar.asset_id = $1 AND ar.campaign_id = $2`,
      [assetId, branched.id]
    );
    expect(branchReference.rows).toEqual([{ turn_number: 2 }]);

    await pool.query("DELETE FROM campaigns WHERE id = $1", [imported.campaignId]);

    const surviving = await pool.query<{
      campaign_id: string | null;
      turn_id: string | null;
      reference_campaign_id: string;
      turn_number: number;
    }>(
      `SELECT a.campaign_id, a.turn_id, ar.campaign_id AS reference_campaign_id, t.turn_number
         FROM assets a
         JOIN asset_references ar ON ar.asset_id = a.id
         JOIN turns t ON t.id = ar.turn_id AND t.campaign_id = ar.campaign_id
        WHERE a.id = $1`,
      [assetId]
    );
    expect(surviving.rows).toEqual([{
      campaign_id: null,
      turn_id: null,
      reference_campaign_id: branched.id,
      turn_number: 2
    }]);
  });

  it("rejects rewinds with HTTP 409 when expectedCurrentTurnNumber does not match active_turn_number", async () => {
    const imported = await campaign();
    await expect(
      rewindCampaign(pool, imported.campaignId, {
        targetTurnNumber: 0,
        expectedCurrentTurnNumber: 99
      })
    ).rejects.toMatchObject({ statusCode: 409 });
    const check = await pool.query<{ active_turn_number: number }>(
      "SELECT active_turn_number FROM campaigns WHERE id = $1",
      [imported.campaignId]
    );
    expect(check.rows[0]?.active_turn_number).toBe(2);
  });

  it("rewinds to turn zero, restoring initial_state_snapshot and allowing the next turn to commit at turn 1", async () => {
    const imported = await campaign();
    const costBefore = await pool.query<{ count: string; amount: string }>(
      `SELECT count(*)::text AS count, coalesce(sum(amount), 0)::text AS amount
         FROM provider_cost_events WHERE campaign_id = $1`,
      [imported.campaignId]
    );

    const rewound = await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 0 });
    expect(rewound).toMatchObject({
      campaignId: imported.campaignId,
      activeTurnNumber: 0,
      discardedTurnCount: 2,
      stateSnapshot: expect.objectContaining({
        scratchpad: "",
        trackers: expect.any(Array),
        eventTriggers: expect.any(Array)
      })
    });

    const check = await pool.query<{ active_turn_number: number }>(
      "SELECT active_turn_number FROM campaigns WHERE id = $1",
      [imported.campaignId]
    );
    expect(check.rows[0]?.active_turn_number).toBe(0);

    const costAfter = await pool.query<{ count: string; amount: string; attributed: string }>(
      `SELECT count(*)::text AS count, coalesce(sum(amount), 0)::text AS amount,
              count(*) FILTER (WHERE turn_id IS NOT NULL)::text AS attributed
         FROM provider_cost_events WHERE campaign_id = $1`,
      [imported.campaignId]
    );
    expect(costAfter.rows[0]).toMatchObject({
      count: costBefore.rows[0]?.count,
      amount: costBefore.rows[0]?.amount,
      attributed: "0"
    });

    replies.push({ content: validStory("The turn one action after turn-zero rewind.") });
    const job = await queue(imported.campaignId, "Begin new turn 1 action.");
    await runGenerationJob(pool, "story-worker-rewind-zero", 30, credentialSecret);
    const result = await getGenerationResult(pool, job.id);
    expect(result).toMatchObject({ status: "completed", turnNumber: 1 });
  });

  it("rewinds through a retained state edit without duplicating canonical Chronicle memory", async () => {
    const imported = await campaign();
    await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 0 });

    replies.push({ content: validStory() });
    const retained = await queue(imported.campaignId, "Create the retained turn.");
    await runGenerationJob(pool, "story-worker-rewind-retained", 30, credentialSecret);
    expect(await getGenerationJob(pool, retained.id)).toMatchObject({ status: "completed", expectedTurnNumber: 1 });

    const before = await getCampaignRuntimeState(pool, imported.campaignId);
    expect(before.canonicalFacts).toEqual([
      expect.objectContaining({ content: "Location Gamma is open." })
    ]);
    await updateCampaignRuntimeState(pool, imported.campaignId, {
      expectedTurnNumber: 1,
      expectedRevision: before.revision,
      continuitySummary: "The retained correction confirms the moon-glass lens.",
      openThreads: ["Find the lighthouse keeper."],
      canonicalFacts: [...before.canonicalFacts, { id: null, content: "The lighthouse lens is moon glass." }],
      scratchpad: before.scratchpad,
      trackers: before.trackers,
      rpgStats: before.rpgStats,
      eventTriggers: before.eventTriggers,
      pendingEventTriggers: before.pendingEventTriggers
    });
    const retainedTurn = await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );
    expect(retainedTurn.rows).toHaveLength(1);
    // Legacy campaigns can retain a manual correction with its surviving turn ID; rewind must rebuild derived indexes from it.
    // Current saves preserve a separate accepted-turn fact group. Remove that
    // derived parent only in this legacy fixture before assigning its old key.
    await pool.query("DELETE FROM chronicle_memories WHERE campaign_id=$1 AND turn_id=$2 AND memory_kind='canonical_fact'", [imported.campaignId, retainedTurn.rows[0]!.id]);
    const legacyCorrection = await pool.query(
      `UPDATE chronicle_memories
          SET turn_id = $2
        WHERE campaign_id = $1
          AND memory_kind = 'canonical_fact'
          AND metadata->>'manualCorrection' = 'true'`,
      [imported.campaignId, retainedTurn.rows[0]!.id]
    );
    expect(legacyCorrection.rowCount).toBe(1);
    replies.push({ content: validStory("A replacement path opens from the lighthouse.") });
    const replacement = await queue(imported.campaignId, "Take the replacement path.");
    await runGenerationJob(pool, "story-worker-rewind-state-edit", 30, credentialSecret);
    expect(await getGenerationJob(pool, replacement.id)).toMatchObject({ status: "completed", expectedTurnNumber: 2 });
    const discardedTurn = await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id = $1 AND turn_number = 2",
      [imported.campaignId]
    );
    expect(discardedTurn.rows).toHaveLength(1);

    await expect(rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 1 })).resolves.toMatchObject({
      activeTurnNumber: 1,
      discardedTurnCount: 1
    });
    const runtime = await getCampaignRuntimeState(pool, imported.campaignId);
    expect(runtime.canonicalFacts).toEqual(expect.arrayContaining([
      expect.objectContaining({ content: "The lighthouse lens is moon glass." })
    ]));
    const memories = await pool.query<{ memory_kind: string; turn_id: string | null; content: string; metadata: Record<string, unknown> }>(
      `SELECT memory_kind, turn_id, content, metadata
         FROM chronicle_memories
        WHERE campaign_id = $1 AND memory_kind = 'canonical_fact'`,
      [imported.campaignId]
    );
    expect(memories.rows).toHaveLength(2);
    expect(memories.rows).toContainEqual(expect.objectContaining({
      turn_id: null,
      content: expect.stringContaining("The lighthouse lens is moon glass."),
      metadata: expect.objectContaining({ manualCorrection: true })
    }));
    expect(memories.rows).toContainEqual(expect.objectContaining({ turn_id: retainedTurn.rows[0]!.id, content: expect.stringContaining("Location Gamma is open.") }));
    expect(memories.rows).not.toContainEqual(expect.objectContaining({ turn_id: discardedTurn.rows[0]!.id }));
  });

  it("canonicalizes legacy tracker snapshots when rewinding without rewriting the accepted source turn", async () => {
    const imported = await campaign();
    const legacyTrackers = [
      { name: "Rewind oath", value: "unbroken", rules: "Update when tested." }
    ];
    await pool.query(
      `UPDATE turns
          SET state_snapshot_private = jsonb_set(
            coalesce(state_snapshot_private, '{}'::jsonb),
            '{trackers}',
            $2::jsonb,
            true
          )
        WHERE campaign_id = $1 AND turn_number = 1`,
      [imported.campaignId, JSON.stringify(legacyTrackers)]
    );
    const acceptedBefore = await pool.query<{ state_snapshot_private: Record<string, unknown> }>(
      "SELECT state_snapshot_private FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );

    const rewound = await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 1 });

    const state = await pool.query<{ trackers: unknown }>(
      "SELECT trackers FROM campaign_state WHERE campaign_id = $1",
      [imported.campaignId]
    );
    const acceptedAfter = await pool.query<{ state_snapshot_private: Record<string, unknown> }>(
      "SELECT state_snapshot_private FROM turns WHERE campaign_id = $1 AND turn_number = 1",
      [imported.campaignId]
    );
    expect(rewound.stateSnapshot.trackers).toEqual([
      expect.objectContaining({ id: "Rewind oath", name: "Rewind oath" })
    ]);
    expect(state.rows[0]?.trackers).toEqual([
      expect.objectContaining({ id: "Rewind oath", name: "Rewind oath" })
    ]);
    expect(acceptedAfter.rows[0]?.state_snapshot_private).toEqual(acceptedBefore.rows[0]?.state_snapshot_private);
    expect(acceptedAfter.rows[0]?.state_snapshot_private.trackers).toEqual(legacyTrackers);
  });

  it("canonicalizes trackers when player configuration refreshes turn-zero initial state", async () => {
    const imported = await campaign();
    await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 0 });
    await pool.query(
      "UPDATE campaign_state SET trackers = $2::jsonb WHERE campaign_id = $1",
      [imported.campaignId, JSON.stringify([
        { label: "Turn-zero promise", currentValue: "pending", updateRules: "Update when fulfilled." }
      ])]
    );
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 0,
      useRpgStats: true,
      suppressEventTriggers: false,
      rpgStats: [{ id: "stat1", name: "Strength", value: 18, note: "" }],
      eventTriggers: [],
      pendingEventTriggers: []
    });
    const stateRow = await pool.query<{
      initial_state_snapshot: {
        trackers: unknown;
        rpgStats: Array<{ id: string; name: string; value: number; note: string }>;
      };
    }>(
      "SELECT initial_state_snapshot FROM campaign_state WHERE campaign_id = $1",
      [imported.campaignId]
    );
    expect(stateRow.rows[0]?.initial_state_snapshot?.trackers).toEqual([
      expect.objectContaining({ id: "Turn-zero promise", name: "Turn-zero promise" })
    ]);
    expect(stateRow.rows[0]?.initial_state_snapshot?.rpgStats).toEqual([{ id: "stat1", name: "Strength", value: 18, note: "" }]);
  });

  it("uses corrected current state for generation and preserves its meaning through replay and rewind", async () => {
    const imported = await campaign();
    const before = await getCampaignRuntimeState(pool, imported.campaignId);
    const historicalBefore = await getCampaignRuntimeState(pool, imported.campaignId, 1);
    const acceptedBefore = await pool.query(
      "SELECT to_jsonb(t) AS value FROM turns t WHERE campaign_id=$1 ORDER BY turn_number",
      [imported.campaignId]
    );
    const edited = await updateCampaignRuntimeState(pool, imported.campaignId, {
      expectedTurnNumber: before.activeTurnNumber,
      expectedRevision: before.revision,
      continuitySummary: "The silver doorway remains hidden in Location Beta.",
      openThreads: [],
      canonicalFacts: [{ id: null, content: "The silver doorway is hidden." }],
      scratchpad: "Location Beta contains a hidden silver doorway.",
      trackers: [{ id: "doorway", name: "Silver doorway", value: "hidden", rules: "Update when its visibility changes." }],
      rpgStats: before.rpgStats,
      eventTriggers: before.eventTriggers,
      pendingEventTriggers: before.pendingEventTriggers
    });

    expect(edited).toMatchObject({
      scratchpad: "Location Beta contains a hidden silver doorway.",
      revision: before.revision + 1,
      trackers: [{ id: "doorway", name: "Silver doorway", value: "hidden" }]
    });
    await expect(updateCampaignRuntimeState(pool, imported.campaignId, {
      expectedTurnNumber: before.activeTurnNumber,
      expectedRevision: before.revision,
      continuitySummary: before.continuitySummary,
      openThreads: before.openThreads,
      canonicalFacts: before.canonicalFacts,
      scratchpad: "A stale edit.",
      trackers: [],
      rpgStats: before.rpgStats,
      eventTriggers: before.eventTriggers,
      pendingEventTriggers: before.pendingEventTriggers
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(await getCampaignRuntimeState(pool, imported.campaignId, 1)).toMatchObject({
      scratchpad: historicalBefore.scratchpad
    });

    const requestOffset = requests.length;
    const nextStory = JSON.parse(validStory("The silver doorway becomes visible in Location Beta."));
    nextStory.canonical_facts = ["The silver doorway is visible."];
    nextStory.canonical_fact_updates = [{
      content: "The silver doorway is visible.", supersedes_fact_ids: [edited.canonicalFacts[0]!.id]
    }];
    replies.push({ content: JSON.stringify(nextStory) });
    const job = await queue(imported.campaignId, "Search Location Beta.");
    await runGenerationJob(pool, "story-worker-edited-state", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    const storyRequest = requests.slice(requestOffset).find((request) => JSON.stringify(request).includes("fiction writer for Infinite Quest"));
    const storyUserMessage = storyRequest?.messages?.find((message: any) => message.role === "user");
    const payload = JSON.parse(storyUserMessage?.content || "{}");
    expect(payload.authoritative_context.currentContinuity).toEqual({
      continuitySummary: edited.continuitySummary,
      openThreads: [],
      canonicalFacts: edited.canonicalFacts,
      scratchpad: edited.scratchpad,
      trackers: edited.trackers
    });
    const advanced = await getCampaignRuntimeState(pool, imported.campaignId);
    expect(advanced).toMatchObject({
      activeTurnNumber: before.activeTurnNumber + 1,
      continuitySummary: nextStory.continuity_summary,
      openThreads: nextStory.open_threads,
      scratchpad: nextStory.scratchpad,
      canonicalFacts: [{ id: expect.any(String), content: "The silver doorway is visible." }]
    });
    await rebuildCampaignMemories(pool, imported.campaignId);
    expect(await getCampaignRuntimeState(pool, imported.campaignId)).toEqual(advanced);
    const acceptedAfter = await pool.query(
      "SELECT to_jsonb(t) AS value FROM turns t WHERE campaign_id=$1 AND turn_number<=$2 ORDER BY turn_number",
      [imported.campaignId, before.activeTurnNumber]
    );
    // The generation commit fills the imported legacy turns' null Point-of-View id with the Starting Character;
    // every other column of the accepted rows is unchanged.
    const withoutPov = (rows: { value: Record<string, unknown> }[]) => rows.map(({ value: { pov_character_id: _pov, ...rest } }) => rest);
    expect(withoutPov(acceptedAfter.rows)).toEqual(withoutPov(acceptedBefore.rows));
    const startingCharacter = (await pool.query("SELECT id FROM campaign_cast_characters WHERE campaign_id=$1 AND origin->>'kind'='protagonist'", [imported.campaignId])).rows[0]!.id;
    expect(acceptedAfter.rows.map(({ value }) => value.pov_character_id)).toEqual(acceptedAfter.rows.map(() => startingCharacter));

    await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: before.activeTurnNumber });
    expect(await getCampaignRuntimeState(pool, imported.campaignId)).toMatchObject({
      scratchpad: "Location Beta contains a hidden silver doorway."
    });
  });


  it("accepts a post-rewind story when the provider omits only derived Chronicle fields", async () => {
    const imported = await campaign();
    replies.push({ content: validStory("The first path reaches Marker Three.") });
    const firstJob = await queue(imported.campaignId, "Take the first path.");
    await runGenerationJob(pool, "story-worker-branch-source", 30, credentialSecret);
    expect(await getGenerationJob(pool, firstJob.id)).toMatchObject({ status: "completed" });
    await rewindCampaign(pool, imported.campaignId, { targetTurnNumber: 2 });

    const branchStory = JSON.parse(validStory("The reply opens a different path through Location Gamma."));
    delete branchStory.continuity_summary;
    delete branchStory.canonical_facts;
    delete branchStory.superseded_facts;
    delete branchStory.open_threads;
    // Missing derived fields trigger one bounded schema-repair request. Give
    // that request the complete replacement story so this branch test keeps a
    // deterministic provider-response sequence.
    replies.push(
      { content: JSON.stringify(branchStory) },
      { content: validStory("The reply opens a different path through Location Gamma.") }
    );
    const branchJob = await queue(imported.campaignId, "Reply.");
    await runGenerationJob(pool, "story-worker-branch-reply", 30, credentialSecret);
    await decideGenerationReview(pool, branchJob.id, "retry");
    await runGenerationJob(pool, "story-worker-branch-repair", 30, credentialSecret);

    expect(await getGenerationJob(pool, branchJob.id)).toMatchObject({ status: "completed", expectedTurnNumber: 3 });
    expect(await getGenerationResult(pool, branchJob.id)).toMatchObject({
      status: "completed",
      narration: expect.stringContaining("different path")
    });
  });

  it("creates an optional campaign branch on the same immutable world version", async () => {
    const fixture = JSON.parse(await readFile(resolve(repositoryRoot, "tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `Branch source ${crypto.randomUUID()}`;
    const source = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "branch-source.story", story: fixture }));
    const before = await pool.query<{ worlds: string; campaigns: string }>(
      `SELECT (SELECT count(*) FROM worlds)::text AS worlds,
              (SELECT count(*) FROM campaigns)::text AS campaigns`
    );
    fixture.turns = fixture.turns.slice(0, 1);
    const branch = await importLegacyStory(pool, storyImportRequestSchema.parse({
      sourceName: "branch-copy.story",
      story: fixture,
      targetWorldVersionId: source.worldVersionId
    }));
    const after = await pool.query<{ worlds: string; campaigns: string }>(
      `SELECT (SELECT count(*) FROM worlds)::text AS worlds,
              (SELECT count(*) FROM campaigns)::text AS campaigns`
    );

    expect(branch.worldId).toBe(source.worldId);
    expect(branch.worldVersionId).toBe(source.worldVersionId);
    expect(branch.campaignId).not.toBe(source.campaignId);
    expect(after.rows[0]?.worlds).toBe(before.rows[0]?.worlds);
    expect(Number(after.rows[0]?.campaigns)).toBe(Number(before.rows[0]?.campaigns) + 1);
  });

  it("snapshots the campaign context budget and per-turn story length into the durable job and prompt", async () => {
    const imported = await campaign("brief");
    replies.push({ content: validStory() });
    const requestOffset = requests.length;
    await pool.query("UPDATE campaigns SET story_context_budget_tokens = 128_000 WHERE id = $1", [imported.campaignId]);
    const job = await queue(imported.campaignId, undefined, "extended");
    await pool.query(
      "UPDATE campaigns SET story_length_profile = 'standard', story_context_budget_tokens = 64_000 WHERE id = $1",
      [imported.campaignId]
    );

    await runGenerationJob(pool, "story-worker-length", 30, credentialSecret);
    const snapshot = await pool.query<{ context_options: Record<string, unknown> }>(
      "SELECT context_options FROM generation_jobs WHERE id = $1",
      [job.id]
    );
    expect(snapshot.rows[0]?.context_options).toMatchObject({
      storyLengthProfile: "extended",
      budgetTokens: 128_000,
      narrationMinWords: 1200,
      narrationMaxWords: 2000
    });
    const storyRequest = requests.slice(requestOffset).find((request) => JSON.stringify(request).includes("fiction writer for Infinite Quest"));
    const storyUserMessage = storyRequest?.messages?.find((message: any) => message.role === "user");
    const storyPayload = JSON.parse(storyUserMessage?.content || "{}");
    expect(storyPayload.narration_length).toEqual({
      profile: "extended",
      preferred_min_words: 1200,
      preferred_max_words: 2000,
      policy: "soft_pacing_goal",
      early_stop_allowed: true
    });
  });

  describe("Point-of-View context", () => {
    function pointOfViewCommands(castEditingEnabled: boolean) {
      return composeApiGenerationApplication(pool, apiProviderGraph(pool, credentialSecret).generation, undefined,
        { installedCapability: null, enforceEnabled: false, pointOfViewContextEnabled: castEditingEnabled });
    }

    async function startingCharacterCampaign() {
      const imported = await campaign();
      const scope = { ownerUserId: await initialOwnerId(pool), campaignId: imported.campaignId };
      const characterId = await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
      return { ...imported, scope, characterId };
    }

    function appendRequest(action = "Open Location Gamma.") {
      return generationRequestSchema.parse({
        action, providerProfileId: providerId, idempotencyKey: crypto.randomUUID(),
        context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
      });
    }

    async function storedContextOptions(jobId: string) {
      const stored = await pool.query<{ context_options: Record<string, unknown> }>(
        "SELECT context_options FROM generation_jobs WHERE id = $1", [jobId]);
      return stored.rows[0]!.context_options;
    }

    /** Runs the next job on a worker whose memory port records every resolved authority. */
    async function runCapturingAuthority(workerId: string) {
      const captured: MemoryGenerationAuthorityContext[] = [];
      const memory = apiMemoryApplication(pool, credentialSecret);
      const recordingMemory: MemoryApplication = {
        ...memory,
        generation: {
          ...memory.generation,
          loadGenerationContext: async (database, scope) => {
            const resolved = await memory.generation.loadGenerationContext(database, scope);
            captured.push(resolved);
            return resolved;
          },
          captureGenerationAuthority: async (database, scope) => {
            const resolved = await memory.generation.captureGenerationAuthority(database, scope);
            captured.push(resolved);
            return resolved;
          }
        }
      };
      const providers = workerProviderGraph(pool, credentialSecret);
      const application = composeWorkerGenerationApplication(pool,
        createApiIllustrationApplication(pool, credentialSecret), recordingMemory, providers.generation);
      const started = await startNextGeneration(application, workerId, 30);
      if (started) await started.execution;
      return captured;
    }

    function storyPayloadAfter(requestOffset: number) {
      const storyRequest = requests.slice(requestOffset).find((request) => JSON.stringify(request).includes("fiction writer for Infinite Quest"));
      const storyUserMessage = storyRequest?.messages?.find((message: any) => message.role === "user");
      return JSON.parse(storyUserMessage?.content || "{}");
    }

    it("enqueue freezes context_options.pointOfView { characterId: null } when the campaign uses Point-of-View context", async () => {
      const { scope } = await startingCharacterCampaign();
      const commands = pointOfViewCommands(true);
      const job = await commands.enqueueAppend(scope, appendRequest());
      await commands.cancel({ ownerUserId: scope.ownerUserId, jobId: job.id });
      expect((await storedContextOptions(job.id)).pointOfView).toEqual({ characterId: null });
    });

    it("enqueue omits pointOfView when cast editing is off", async () => {
      const { scope } = await startingCharacterCampaign();
      const commands = pointOfViewCommands(false);
      const job = await commands.enqueueAppend(scope, appendRequest());
      await commands.cancel({ ownerUserId: scope.ownerUserId, jobId: job.id });
      expect(Object.hasOwn(await storedContextOptions(job.id), "pointOfView")).toBe(false);
    });

    it("a job without the marker gets no pointOfViewSituation and an unchanged authoritative_context", async () => {
      const { campaignId } = await startingCharacterCampaign();
      replies.push({ content: validStory() });
      const requestOffset = requests.length;
      const job = await queue(campaignId);
      expect(Object.hasOwn(await storedContextOptions(job.id), "pointOfView")).toBe(false);

      const captured = await runCapturingAuthority("story-worker-pov-unmarked");
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
      expect(captured.length).toBeGreaterThan(0);
      for (const context of captured) expect(Object.hasOwn(context.authority, "pointOfViewSituation")).toBe(false);
      const payload = storyPayloadAfter(requestOffset);
      expect(payload.authoritative_context).toBeTypeOf("object");
      expect(Object.hasOwn(payload.authoritative_context, "pointOfViewSituation")).toBe(false);
    });

    it("a job with the marker and Story Memory off sends pointOfViewSituation with asOfTurn equal to the base turn", async () => {
      const { scope, characterId } = await startingCharacterCampaign();
      const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
      const current = await cast.current(scope);
      await cast.edit(scope, characterId, {
        expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find((item) => item.id === characterId)!.revision,
        idempotencyKey: crypto.randomUUID(), setOverrides: { "state.location": "the lighthouse stair" }
      });
      replies.push({ content: validStory() });
      const job = await pointOfViewCommands(true).enqueueAppend(scope, appendRequest());
      const captured = await runCapturingAuthority("story-worker-pov-marked");
      const contextOptions = await storedContextOptions(job.id);
      expect(contextOptions.pointOfView).toEqual({ characterId: null });
      expect(Object.hasOwn(contextOptions, "storyMemoryPolicy")).toBe(false);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed", expectedTurnNumber: 3 });
      expect(captured.length).toBeGreaterThan(0);
      for (const context of captured) {
        expect(context.baseIdentity.baseTurnNumber).toBe(2);
        expect(context.authority.pointOfViewSituation).toEqual({
          version: POINT_OF_VIEW_SITUATION_VERSION, characterId, name: expect.any(String), asOfTurn: 2,
          fields: [{ field: "state.location", value: "the lighthouse stair", source: "user_edit", turnNumber: 2 }]
        });
      }
    });

    it("a Story Memory cast-context (V5) job sends the block and gives the reviewer a manifest entry for it", async () => {
      const { scope, characterId } = await startingCharacterCampaign();
      const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
      const current = await cast.current(scope);
      await cast.edit(scope, characterId, {
        expectedCastRevision: current.revision, expectedBoundary: current.boundary,
        expectedCharacterRevision: current.characters.find((item) => item.id === characterId)!.revision,
        idempotencyKey: crypto.randomUUID(), setOverrides: { "state.location": "the lighthouse stair" }
      });
      const operator = { installedCapability: "r3" as const, enforceEnabled: false };
      await saveStoryMemoryEnrollment(pool, scope, { capability: "r3", reviewMode: "off" }, operator);
      replies.push({ content: validStory() });
      const requestOffset = requests.length;
      const job = await composeApiGenerationApplication(pool, apiProviderGraph(pool, credentialSecret).generation, undefined,
        { ...operator, castContextEnabled: true, castEditingEnabled: true, pointOfViewContextEnabled: true }).enqueueAppend(scope, appendRequest());
      await runCapturingAuthority("story-worker-pov-v4");
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
      const stored = await pool.query<{ context_options: Record<string, any>; generation_base_identity: { version: string };
        orchestration_private: { sourceEvidenceManifest?: { entries: { sourcePath: string; source: Record<string, unknown>; semanticRole: string; selectionGroup: string; id: string }[]; requiredReviewEvidenceIds: string[] } } }>(
        "SELECT context_options, generation_base_identity, orchestration_private FROM generation_jobs WHERE id = $1", [job.id]);
      const row = stored.rows[0]!;
      expect(row.context_options.pointOfView).toEqual({ characterId });
      expect(row.context_options.storyMemoryPolicy?.castContext).toBe(true);
      expect(row.generation_base_identity.version).toBe("generation-base-v5");
      const sent = storyPayloadAfter(requestOffset).authoritative_context;
      expect(sent.pointOfViewSituation).toMatchObject({ characterId, asOfTurn: 2,
        fields: [{ field: "state.location", value: "the lighthouse stair", source: "user_edit", turnNumber: 2 }] });
      const manifest = row.orchestration_private.sourceEvidenceManifest!;
      const entry = manifest.entries.find((item) => item.sourcePath === "/pointOfViewSituation");
      expect(entry).toMatchObject({ source: { kind: "cast", id: characterId, turnNumber: 2 }, semanticRole: "current_continuity", selectionGroup: "protected" });
      expect(manifest.requiredReviewEvidenceIds).toContain(entry!.id);
    });

    it("a replacement (regenerate) job freezes the marker too", async () => {
      const { scope } = await startingCharacterCampaign();
      const commands = pointOfViewCommands(true);
      const job = await commands.enqueueReplacement(scope, replacementRequest("Open Location Gamma again."));
      await commands.cancel({ ownerUserId: scope.ownerUserId, jobId: job.id });
      expect((await storedContextOptions(job.id)).pointOfView).toEqual({ characterId: null });
    });

    it("a marked job runs on this binary", async () => {
      const { scope } = await startingCharacterCampaign();
      replies.push({ content: validStory() });
      const job = await pointOfViewCommands(true).enqueueAppend(scope, appendRequest());
      await runCapturingAuthority("story-worker-pov-binary");
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
      const stored = await pool.query<{ context_options: Record<string, unknown>; generation_base_identity: unknown }>(
        "SELECT context_options, generation_base_identity FROM generation_jobs WHERE id = $1", [job.id]);
      const pointOfView = readFrozenGenerationPointOfView(stored.rows[0]!.context_options);
      expect(pointOfView).toEqual({ characterId: null });
      expect(generationJobNeedsNewerBinary({ storyMemoryPolicy: null,
        baseIdentity: readGenerationBaseIdentity(stored.rows[0]!.generation_base_identity), pointOfView })).toBe(false);
    });
  });

  it("resolves an RPG action privately and passes only its fictional consequence into narration", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: true,
      suppressEventTriggers: false,
      rpgStats: [{ id: "test_stat", name: "Test Stat", value: 99, note: "synthetic fixture value" }],
      eventTriggers: [],
      pendingEventTriggers: []
    });
    replies.push(
      { content: JSON.stringify({
        stat_id: "test_stat",
        difficulty_modifier: 0,
        rationale: "Synthetic assessment rationale.",
        favorable_outcome: "Marker Five becomes active.",
        setback_outcome: "Marker Five remains inactive."
      }) },
      { content: validStory("Location Gamma opens and Marker Three appears.") }
    );
    const requestOffset = requests.length;
    const job = await queue(imported.campaignId, "Open Location Gamma.");
    await runGenerationJob(pool, "story-worker-guidance", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    const turnResult = await getGenerationResult(pool, job.id);
    expect(turnResult.mechanics).toMatchObject({ roll: { statId: "test_stat", target: 99 } });
    const storyRequest = requests.slice(requestOffset).find((request) => JSON.stringify(request).includes("fiction writer for Infinite Quest"));
    const storyUserMessage = storyRequest?.messages?.find((message: any) => message.role === "user");
    const storyPayload = JSON.parse(storyUserMessage?.content || "{}");
    const outcomeGuidance = JSON.stringify(storyPayload.fiction_only_outcome_guidance || []);
    expect(outcomeGuidance).toMatch(/Marker Five (becomes active|remains inactive)/);
    expect(outcomeGuidance).not.toMatch(/d20|\broll(?:s|ed|ing)?\b|\bdice?\b|test_stat|difficulty_modifier|target/i);
    expect(storyPayload).not.toHaveProperty("mechanics");
    expect(storyPayload).not.toHaveProperty("rpgStats");
  });

  it("evaluates before and after triggers privately and commits deferred trigger state", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: false,
      suppressEventTriggers: false,
      rpgStats: [],
      eventTriggers: [
        { id: "before-location", label: "Before marker", timing: "before", condition: "The player opens Location Gamma", effect: "Marker Four becomes active.", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null },
        { id: "after-object", label: "After marker", timing: "after", condition: "The new narration reveals Marker Three", effect: "Object Delta changes state.", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null }
      ],
      pendingEventTriggers: []
    });
    replies.push(
      { content: JSON.stringify({ activated_trigger_ids: ["before-location"], reasons: { "before-location": "Location Gamma is being opened." } }) },
      { content: validStory("Marker Four activates as Location Gamma opens.") },
      { content: JSON.stringify({ activated_trigger_ids: ["after-object"], reasons: { "after-object": "Marker Three is now visible." } }) },
      { content: "", contentForRequest: eventCoverageReply }
    );
    const requestOffset = requests.length;
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-triggers", 30, credentialSecret);
    const result = await getGenerationResult(pool, job.id);
    const beforeEvents = result.mechanics?.beforeEvents;
    const afterEvents = result.mechanics?.afterEvents;
    const pendingEventTriggers = result.stateSnapshot.pendingEventTriggers;
    const eventTriggers = result.stateSnapshot.eventTriggers;
    expect(Array.isArray(beforeEvents)).toBe(true);
    expect(Array.isArray(afterEvents)).toBe(true);
    expect(Array.isArray(pendingEventTriggers)).toBe(true);
    expect(Array.isArray(eventTriggers)).toBe(true);
    if (!Array.isArray(beforeEvents) || !Array.isArray(afterEvents)
        || !Array.isArray(pendingEventTriggers) || !Array.isArray(eventTriggers)) {
      throw new Error("Expected completed generation result to include trigger arrays.");
    }
    expect(beforeEvents).toHaveLength(1);
    expect(afterEvents).toHaveLength(1);
    expect(pendingEventTriggers).toHaveLength(1);
    expect(eventTriggers).toContainEqual(expect.objectContaining({ id: "before-location", triggeredCount: 1 }));
    // A deferred after-event is pending fiction, not a fulfilled occurrence.
    expect(eventTriggers).toContainEqual(expect.objectContaining({ id: "after-object", triggeredCount: 0 }));
    const storyRequest = requests.slice(requestOffset).find((request) => JSON.stringify(request).includes("fiction writer for Infinite Quest"));
    expect(JSON.stringify(storyRequest)).toContain("Marker Four becomes active");
    expect(JSON.stringify(storyRequest)).not.toContain("activation_reason");
  });

  it("accepts a complete validated response even when the provider reports an output limit", async () => {
    const imported = await campaign("long");
    replies.push(
      { content: validStory("Location Gamma opens in a complete response."), finishReason: "length" }
    );
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-b", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    const attempts = await pool.query<{ recovery_kind: string }>("SELECT recovery_kind FROM generation_attempts WHERE generation_job_id = $1 ORDER BY attempt_number", [job.id]);
    expect(attempts.rows.map((row) => row.recovery_kind)).toEqual(["initial"]);
  });

  it("rewrites mechanics-contaminated output before committing it", async () => {
    const imported = await campaign();
    replies.push(
      { content: validStory("She rolls a 17 and the lock opens.") },
      { content: validStory("Her practiced touch finds the catch, and the lock opens.") }
    );
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-c", 30, credentialSecret);
    await decideGenerationReview(pool, job.id, "retry");
    await runGenerationJob(pool, "story-worker-c-repair", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    const turn = await pool.query<{ narration: string }>("SELECT narration FROM turns WHERE campaign_id = $1 AND turn_number = 3", [imported.campaignId]);
    expect(turn.rows[0]?.narration).not.toMatch(/roll|dice|check/i);
    expect(requests.slice(-2).filter((request) => Array.isArray(request.messages))).toHaveLength(2);
  });

  it("streams only the initial story request when validation starts an internal recovery", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_memory_configs SET embedding_enabled = false WHERE campaign_id = $1", [imported.campaignId]);
    const streamedDraft = validStory("Private streamed marker: she rolls a 17 and opens Location Gamma.");
    const acceptedStory = validStory("Her practiced touch opens Location Gamma.");
    const requestOffset = requests.length;
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
    try {
      replies.push(
        {
          content: streamedDraft,
          streamChunks: [streamedDraft.slice(0, 220), streamedDraft.slice(220, 440), streamedDraft.slice(440)],
          streamChunkDelayMs: 400
        },
        { content: acceptedStory }
      );
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, "story-worker-streamed-recovery", 30, credentialSecret);
      await decideGenerationReview(pool, job.id, "retry");
      await runGenerationJob(pool, "story-worker-streamed-recovery-retry", 30, credentialSecret);

      const turnRequests = requests.slice(requestOffset).filter((request) => Array.isArray(request.messages));
      expect(turnRequests).toHaveLength(2);
      expect(turnRequests[0]?.stream).toBe(true);
      expect(turnRequests[1]?.stream).not.toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
      const turn = await pool.query<{ narration: string }>("SELECT narration FROM turns WHERE campaign_id = $1 AND turn_number = 3", [imported.campaignId]);
      expect(turn.rows[0]?.narration).toBe("Her practiced touch opens Location Gamma.");
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
    }
  });

  it("logs correlated generation lifecycle and recovery metadata without private story content", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_memory_configs SET embedding_enabled = false WHERE campaign_id = $1", [imported.campaignId]);
    const streamedDraft = validStory("Private streamed marker: she rolls a 17 and opens Location Gamma.");
    const acceptedStory = validStory("Her practiced touch opens Location Gamma.");
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    try {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
      replies.push(
        { content: streamedDraft, streamChunks: [streamedDraft] },
        { content: acceptedStory }
      );
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, "story-worker-lifecycle-logs", 30, credentialSecret);
      await decideGenerationReview(pool, job.id, "retry");
      await runGenerationJob(pool, "story-worker-lifecycle-logs-retry", 30, credentialSecret);

      const events = [
        ...infoSpy.mock.calls.map(([event], index) => ({ event, order: infoSpy.mock.invocationCallOrder[index] ?? 0 })),
        ...warnSpy.mock.calls.map(([event], index) => ({ event, order: warnSpy.mock.invocationCallOrder[index] ?? 0 })),
        ...errorSpy.mock.calls.map(([event], index) => ({ event, order: errorSpy.mock.invocationCallOrder[index] ?? 0 }))
      ]
        .sort((left, right) => left.order - right.order)
        .map(({ event }) => event)
        .filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && "event" in event);
      const phaseEvents = events.filter((event) => String(event.event).startsWith("turn_generation_phase_"));
      const legacyEvents = events.filter((event) => !String(event.event).startsWith("turn_generation_phase_"));

      expect(legacyEvents.map((event) => event.event)).toEqual([
        "turn_generation_claimed",
        "turn_generation_started",
        "turn_generation_provider_started",
        "turn_generation_stream_progress",
        "turn_generation_provider_result_received",
        "turn_generation_provider_completed",
        "turn_generation_validation_completed",
        "turn_generation_claimed",
        "turn_generation_started",
        "turn_generation_provider_started",
        "turn_generation_provider_result_received",
        "turn_generation_provider_completed",
        "turn_generation_validation_completed",
        "turn_generation_completed"
      ]);

      expect(phaseEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_phase_started", phase: "provider_loading", jobAttempt: 1 }),
        expect.objectContaining({ event: "turn_generation_phase_completed", phase: "story_validation", jobAttempt: 1 }),
        expect.objectContaining({ event: "turn_generation_phase_started", phase: "story_generation", jobAttempt: 2 }),
        expect.objectContaining({ event: "turn_generation_phase_completed", phase: "turn_commit", jobAttempt: 2 })
      ]));
      expect(phaseEvents.some((event) => event.phase === "story_recovery")).toBe(false);
      for (const event of phaseEvents) {
        expect(event).toMatchObject({
          generationJobId: job.id,
          campaignId: imported.campaignId,
          providerProfileId: providerId,
          expectedTurnNumber: 3,
          operationKind: "append",
          phase: expect.any(String),
          totalDurationMs: expect.any(Number)
        });
      }
      for (const event of phaseEvents.filter((event) => event.event !== "turn_generation_phase_started")) {
        expect(event.durationMs).toEqual(expect.any(Number));
      }
      expect(legacyEvents.filter((event) => event.event === "turn_generation_stream_progress")).toHaveLength(1);
      for (const event of legacyEvents) {
        expect(event).toMatchObject({
          generationJobId: job.id,
          campaignId: imported.campaignId,
          providerProfileId: providerId,
          expectedTurnNumber: 3,
          operationKind: "append",
          jobAttempt: expect.any(Number)
        });
      }
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_provider_started", storyOperation: "story_generation", streaming: true }),
        expect.objectContaining({ event: "turn_generation_provider_started", storyOperation: "story_generation", streaming: false, jobAttempt: 2 }),
        expect.objectContaining({ event: "turn_generation_completed", resultTurnId: expect.any(String) })
      ]));

      const serializedLogs = JSON.stringify(events);
      expect(serializedLogs).not.toContain("Private streamed marker");
      expect(serializedLogs).not.toContain("Private synthetic continuity marker");
      expect(serializedLogs).not.toContain(credentialSecret);
      expect(serializedLogs).not.toContain(streamedDraft);
      expect(serializedLogs).not.toContain(acceptedStory);
      expect(serializedLogs).not.toContain("Open Location Gamma.");
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("sanitizes provider and terminal error codes and skips an unmatched failed transition log", async () => {
    const imported = await campaign();
    const unsafeCode = "https://credential.example/private-token";
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    const originalConnect = pool.connect.bind(pool);
    let unmatchedTransitions = 0;
    const connectSpy = vi.spyOn(pool, "connect").mockImplementation((async (...connectArgs: any[]) => {
      // pg Pool.query uses callback connect; preserve it while intercepting transaction clients only.
      if (connectArgs.length) return (originalConnect as (...args: any[]) => any)(...connectArgs);
      const client = await originalConnect();
      const originalQuery = client.query.bind(client) as (...args: any[]) => Promise<any>;
      const wrapped = Object.create(client);
      wrapped.query = async (...args: any[]) => {
        if (String(args[0]).includes("UPDATE generation_jobs SET status = 'failed'")) {
          unmatchedTransitions++;
          return { rows: [], rowCount: 0 };
        }
        return originalQuery(...args);
      };
      wrapped.release = () => client.release();
      return wrapped;
    }) as any);
    try {
      replies.push({ content: validStory("The provider cost write fails after a valid response.") });
      const job = await queue(imported.campaignId);
      const providerGraph = workerProviderGraph(pool, credentialSecret);
      const failingProviders = {
        ...providerGraph.generation,
        costs: {
          async recordGenerationCost() {
            throw Object.assign(new Error("Synthetic provider cost failure."), { code: unsafeCode });
          }
        }
      };
      const generation = composeWorkerGenerationApplication(
        pool,
        createApiIllustrationApplication(pool),
        apiMemoryApplication(pool, credentialSecret),
        failingProviders,
      );
      const started = await startNextGeneration(generation, "story-worker-safe-error-codes", 30);
      expect(started?.jobId).toBe(job.id);
      await started?.execution;

      const events = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .map(([event]) => event)
        .filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && "event" in event);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_accounting_failed", errorCode: "unclassified_error" })
      ]));
      expect(events).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_failed" })
      ]));
      expect(JSON.stringify(events)).not.toContain(unsafeCode);
      expect(unmatchedTransitions).toBe(1);
      expect((await pool.query("SELECT count(*) FROM activity_event_outbox WHERE source_id=$1 AND snapshot->>'kind'='generation.failed'", [job.id])).rows[0].count).toBe("0");
    } finally {
      connectSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("samples stream progress and persistence warnings without logging unsafe persistence codes", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: false,
      suppressEventTriggers: true,
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    });
    const unsafeCode = "https://credential.example/stream-token";
    const streamedStory = validStory("A measured stream reaches Location Gamma safely.");
    const streamChunks = [streamedStory.slice(0, 220), streamedStory.slice(220, 440), streamedStory.slice(440)];
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    const originalQuery = pool.query.bind(pool) as (...args: any[]) => Promise<any>;
    const querySpy = vi.spyOn(pool, "query");
    querySpy.mockImplementation((async (...args: any[]) => {
      if (String(args[0]).includes("UPDATE generation_jobs SET partial_output")) {
        throw Object.assign(new Error("Synthetic stream persistence failure."), { code: unsafeCode });
      }
      return originalQuery(...args);
    }) as any);
    try {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
      replies.push({ content: streamedStory, streamChunks, streamChunkDelayMs: 400 });
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, "story-worker-stream-sampling", 30, credentialSecret);

      expect(requests.at(-1)?.stream).toBe(true);
      expect(servedReplies.at(-1)?.streamChunks).toEqual(streamChunks);
      const events = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .map(([event]) => event)
        .filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && "event" in event);
      expect(events.filter((event) => event.event === "turn_generation_stream_progress")).toHaveLength(0);
      expect(events.filter((event) => event.event === "turn_generation_stream_persist_failed")).toEqual([
        expect.objectContaining({ generationJobId: job.id, errorCode: "unclassified_error" })
      ]);
      expect(JSON.stringify(events)).not.toContain(unsafeCode);
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
      querySpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("does not log scene recovery after a lost-lease transition", async () => {
    const imported = await campaign();
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    const originalQuery = pool.query.bind(pool) as (...args: any[]) => Promise<any>;
    const querySpy = vi.spyOn(pool, "query");
    let jobId = "";
    querySpy.mockImplementation((async (...args: any[]) => {
      const statement = String(args[0]);
      const parameters = Array.isArray(args[1]) ? args[1] : [];
      if (statement.includes("SET status = 'recoverable'") && parameters[5] === "scene_coverage") {
        await originalQuery("UPDATE generation_jobs SET lease_owner = 'lost-lease' WHERE id = $1", [jobId]);
        return { rows: [], rowCount: 0 };
      }
      return originalQuery(...args);
    }) as any);
    try {
      replies.push(
        { content: validStory("The scene begins at Location Gamma.") },
        { content: JSON.stringify({ covered: false, missing_required_beats: ["Private required beat"], contradictions: [] }) },
        { content: validStory("The rewrite remains incomplete.") },
        { content: JSON.stringify({ covered: false, missing_required_beats: ["Private rewrite beat"], contradictions: [] }) }
      );
      const job = await enqueueGeneration(pool, imported.campaignId, generationRequestSchema.parse({
        action: "Write a scene where the party reaches Location Gamma.",
        requestedInputMode: "scene",
        resolvedInputMode: "scene",
        inputModeSource: "explicit",
        providerProfileId: providerId,
        idempotencyKey: crypto.randomUUID(),
        context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
      }));
      jobId = job.id;
      await runGenerationJob(pool, "story-worker-lost-scene-lease", 30, credentialSecret);

      const events = [...infoSpy.mock.calls, ...warnSpy.mock.calls, ...errorSpy.mock.calls]
        .map(([event]) => event)
        .filter((event): event is Record<string, unknown> => typeof event === "object" && event !== null && "event" in event);
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_scene_coverage_completed", generationJobId: job.id })
      ]));
      expect(events).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_recoverable" })
      ]));
      expect(events).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_failed" })
      ]));
    } finally {
      querySpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("logs recoverable retry lifecycle in chronological attempt order", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: false,
      suppressEventTriggers: true,
      rpgStats: [],
      eventTriggers: [],
      pendingEventTriggers: []
    });
    const infoSpy = vi.spyOn(logger, "info");
    const warnSpy = vi.spyOn(logger, "warn");
    const errorSpy = vi.spyOn(logger, "error");
    try {
      replies.push(
        { content: '{"narration":"First partial', finishReason: "length" }
      );
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, "story-worker-requeued-a", 30, credentialSecret);
      await decideGenerationReview(pool, job.id, "retry");
      replies.push({ content: validStory("The retry reaches Location Gamma safely.") });
      await runGenerationJob(pool, "story-worker-requeued-b", 30, credentialSecret);

      const events = [
        ...infoSpy.mock.calls.map(([event], index) => ({ event, order: infoSpy.mock.invocationCallOrder[index] ?? 0 })),
        ...warnSpy.mock.calls.map(([event], index) => ({ event, order: warnSpy.mock.invocationCallOrder[index] ?? 0 })),
        ...errorSpy.mock.calls.map(([event], index) => ({ event, order: errorSpy.mock.invocationCallOrder[index] ?? 0 }))
      ]
        .sort((left, right) => left.order - right.order)
        .map(({ event }) => event)
        .filter((event): event is Record<string, unknown> => {
          if (typeof event !== "object" || event === null) return false;
          const record = event as Record<string, unknown>;
          return record.generationJobId === job.id
            && typeof record.event === "string"
            && record.event.startsWith("turn_generation_");
        });
      const eventNames = events.map((event) => event.event);
      expect(eventNames).not.toContain("turn_generation_recoverable");
      expect(events).toEqual(expect.arrayContaining([
        expect.objectContaining({ event: "turn_generation_claimed", jobAttempt: 2, workerId: "story-worker-requeued-b" }),
        expect.objectContaining({ event: "turn_generation_completed", jobAttempt: 2 })
      ]));
      for (const event of events) {
        expect(event).toMatchObject({
          campaignId: imported.campaignId,
          providerProfileId: providerId,
          expectedTurnNumber: 3,
          operationKind: "append"
        });
      }
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("accepts ordinary loading-dock language without invoking recovery", async () => {
    const imported = await campaign();
    const requestCount = requests.length;
    replies.push({ content: validStory("A roll-up door closes while a cart approaches on rolling wheels.") });
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-benign-roll", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
    expect(requests.length - requestCount).toBe(1);
  });

  it("leaves the accepted ledger unchanged when output-limited JSON is truncated", async () => {
    const imported = await campaign();
    const authorityBefore = await generationAuthoritySnapshot(pool, imported.campaignId);
    replies.push(
      { content: '{"narration":"First partial', finishReason: "length" }
    );
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-d", 30, credentialSecret);
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "recoverable", errorCode: "generation_review_required" });
    expect(await getGenerationReview(pool, job.id)).toMatchObject({ stage: "structure", canKeep: false, canRetry: true });
    const campaignRow = await pool.query<{ active_turn_number: number }>("SELECT active_turn_number FROM campaigns WHERE id = $1", [imported.campaignId]);
    expect(campaignRow.rows[0]?.active_turn_number).toBe(2);
    expect(await generationAuthoritySnapshot(pool, imported.campaignId)).toEqual(authorityBefore);
  });

  it("retains the first streamed preview when its one authorized repair fails", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_memory_configs SET embedding_enabled = false WHERE campaign_id = $1", [imported.campaignId]);
    const streamedDraft = validStory("First visible streamed draft: she rolls a 17 and opens Location Gamma.");
    const hiddenRepairDraft = '{"narration":"Hidden repair draft';
    const requestOffset = requests.length;
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
    try {
      replies.push(
        { content: streamedDraft, streamChunks: [streamedDraft] },
        { content: hiddenRepairDraft }
      );
      const job = await queue(imported.campaignId);
      await runGenerationJob(pool, "story-worker-preview-a", 30, credentialSecret);

      const recoverable = await getGenerationJob(pool, job.id);
      expect(recoverable).toMatchObject({ status: "recoverable" });
      expect(recoverable.partialOutput).toContain("First visible streamed draft");
      expect(recoverable.partialOutput).not.toContain("Hidden repair draft");

      await decideGenerationReview(pool, job.id, "retry");
      await runGenerationJob(pool, "story-worker-preview-b", 30, credentialSecret);

      const turnRequests = requests.slice(requestOffset).filter((request) => Array.isArray(request.messages));
      expect(turnRequests).toHaveLength(2);
      expect(turnRequests[1]?.stream).not.toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "recoverable", partialOutput: expect.stringContaining("First visible streamed draft") });
      expect(await getGenerationReview(pool, job.id)).toMatchObject({ canKeep: false, canRetry: false });
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
    }
  });

  it("streams only the initial scene request and preserves its preview through a scene recovery retry", async () => {
    const imported = await campaign();
    await pool.query("UPDATE campaign_memory_configs SET embedding_enabled = false WHERE campaign_id = $1", [imported.campaignId]);
    const streamedDraft = validStory("First visible scene preview reaches Location Gamma.");
    const hiddenSceneRewrite = '{"narration":"Hidden scene rewrite';
    const acceptedStory = validStory("The accepted scene resolves at Location Gamma.");
    const requestOffset = requests.length;
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
    try {
      replies.push(
        { content: streamedDraft, streamChunks: [streamedDraft] },
        { content: JSON.stringify({ covered: false, missing_required_beats: ["Location Gamma must be reached."], contradictions: [] }) },
        { content: hiddenSceneRewrite }
      );
      const job = await enqueueGeneration(pool, imported.campaignId, generationRequestSchema.parse({
        action: "Write a scene where the party reaches Location Gamma.",
        requestedInputMode: "scene",
        resolvedInputMode: "scene",
        inputModeSource: "explicit",
        providerProfileId: providerId,
        idempotencyKey: crypto.randomUUID(),
        context: { budgetTokens: 16000, compression: "full", recentTurns: 8 }
      }));
      await runGenerationJob(pool, "story-worker-scene-preview-a", 30, credentialSecret);

      const initialRequests = requests.slice(requestOffset).filter((request) => Array.isArray(request.messages));
      expect(initialRequests).toHaveLength(2);
      expect(initialRequests[0]?.stream).toBe(true);
      expect(initialRequests.slice(1).every((request) => request.stream !== true)).toBe(true);
      const recoverable = await getGenerationJob(pool, job.id);
      expect(recoverable).toMatchObject({ status: "recoverable", errorCode: "generation_review_required" });
      expect(recoverable.partialOutput).toContain("First visible scene preview");
      expect(recoverable.partialOutput).not.toContain("Hidden scene rewrite");

      await decideGenerationReview(pool, job.id, "retry");
      const retried = await getGenerationJob(pool, job.id);
      expect(retried).toMatchObject({ status: "queued" });
      expect(retried.partialOutput).toContain("First visible scene preview");
      expect(retried.partialOutput).not.toContain("Hidden scene rewrite");

      // Explicit Retry starts from a new candidate; the obsolete hidden rewrite must not become its input.
      replies.length = 0;
      replies.push(
        { content: acceptedStory },
        { content: JSON.stringify({ covered: true, missing_required_beats: [], contradictions: [] }) }
      );
      await runGenerationJob(pool, "story-worker-scene-preview-b", 30, credentialSecret);

      const allRequests = requests.slice(requestOffset).filter((request) => Array.isArray(request.messages));
      expect(allRequests).toHaveLength(4);
      expect(allRequests.filter((request) => request.stream === true)).toHaveLength(1);
      expect(allRequests.slice(1).every((request) => request.stream !== true)).toBe(true);
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "completed" });
      const turn = await pool.query<{ narration: string }>("SELECT narration FROM turns WHERE campaign_id = $1 AND turn_number = 3", [imported.campaignId]);
      expect(turn.rows[0]?.narration).toBe("The accepted scene resolves at Location Gamma.");
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
    }
  });

  it("cancels a queued generation and its provisional streaming image work without changing accepted state", async () => {
    const imported = await campaign();
    const beforeTurns = await pool.query("SELECT id FROM turns WHERE campaign_id = $1 ORDER BY turn_number", [imported.campaignId]);
    const beforeState = await pool.query("SELECT revision FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]);
    const job = await queue(imported.campaignId, "Do not accept this action.");
    await pool.query(
      `INSERT INTO image_jobs (
         owner_user_id, campaign_id, provider_profile_id, requested_model, prompt, prompt_hash,
         status, provider_type, target_type, generation_job_id
       ) SELECT owner_user_id, campaign_id, $2, 'deterministic-mock', 'Provisional scene',
                'cancel-streaming-' || id::text, 'queued', 'openai_compatible',
                'streaming_illustration', id
           FROM generation_jobs WHERE id = $1`,
      [job.id, providerId]
    );
    const provisionalSet = await pool.query<{ id: string }>(
      `INSERT INTO turn_illustration_sets (
         owner_user_id, campaign_id, generation_job_id, source_text_hash, segment_word_count,
         images_per_segment, prompt_mode, status
       ) SELECT owner_user_id, campaign_id, id, 'cancel-provisional-' || id::text, 500, 1, 'direct', 'provisional'
           FROM generation_jobs WHERE id = $1 RETURNING id`,
      [job.id]
    );
    const acceptedTurn = await pool.query<{ id: string }>(
      "SELECT id FROM turns WHERE campaign_id = $1 ORDER BY turn_number DESC LIMIT 1",
      [imported.campaignId]
    );
    const acceptedIllustration = await pool.query<{ id: string }>(
      `INSERT INTO image_jobs (
         owner_user_id, campaign_id, turn_id, provider_profile_id, requested_model, prompt, prompt_hash,
         status, provider_type, target_type
       ) SELECT owner_user_id, campaign_id, $2, $3, 'deterministic-mock', 'Accepted scene',
                'cancel-accepted-' || id::text, 'queued', 'openai_compatible', 'turn_illustration'
           FROM turns WHERE id = $2 AND campaign_id = $1 RETURNING id`,
      [imported.campaignId, acceptedTurn.rows[0]!.id, providerId]
    );

    await expect(cancelGeneration(pool, job.id)).resolves.toMatchObject({ id: job.id, status: "cancelled" });
    await expect(cancelGeneration(pool, job.id)).resolves.toMatchObject({ id: job.id, status: "cancelled" });
    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "cancelled", partialOutput: null });
    await expect(pool.query("SELECT id FROM turns WHERE campaign_id = $1 ORDER BY turn_number", [imported.campaignId]))
      .resolves.toMatchObject({ rows: beforeTurns.rows });
    await expect(pool.query("SELECT revision FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]))
      .resolves.toMatchObject({ rows: beforeState.rows });
    await expect(pool.query(
      "SELECT status FROM image_jobs WHERE generation_job_id = $1", [job.id]
    )).resolves.toMatchObject({ rows: [{ status: "cancelled" }] });
    expect(await pool.query("SELECT status FROM turn_illustration_sets WHERE id = $1", [provisionalSet.rows[0]!.id]))
      .toMatchObject({ rows: [{ status: "orphaned" }] });
    expect(await pool.query("SELECT status FROM image_jobs WHERE id = $1", [acceptedIllustration.rows[0]!.id]))
      .toMatchObject({ rows: [{ status: "queued" }] });
    expect(await runGenerationJob(pool, "cancelled-worker", 30, credentialSecret)).toBe(false);
  });

  it("prevents an in-flight worker from committing after cancellation", async () => {
    const imported = await campaign();
    const beforeTurns = await pool.query("SELECT id FROM turns WHERE campaign_id = $1 ORDER BY turn_number", [imported.campaignId]);
    const beforeState = await pool.query("SELECT revision FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]);
    const beforeMemories = await pool.query("SELECT id FROM chronicle_memories WHERE campaign_id = $1 AND ordinal = 3", [imported.campaignId]);
    const streamedStory = validStory("The worker must discard this completed provider output after cancellation.");
    const streamChunks = [streamedStory.slice(0, 160), streamedStory.slice(160)];
    await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ streaming: true, textResponseFormatPolicy: "auto" })]);
    const job = await queue(imported.campaignId, "Do not accept this in-flight action.");
    try {
      replies.push({ content: streamedStory, streamChunks, streamChunkDelayMs: 800 });
      const inFlightWorker = runGenerationJob(pool, "in-flight-cancel-worker", 30, credentialSecret);
      await vi.waitFor(async () => {
        const current = await pool.query<{ partial_output: string | null }>("SELECT partial_output FROM generation_jobs WHERE id = $1", [job.id]);
        expect(current.rows[0]?.partial_output).toContain(streamChunks[0]);
      });

      await expect(cancelGeneration(pool, job.id)).resolves.toMatchObject({ id: job.id, status: "cancelled" });
      expect(await inFlightWorker).toBe(true);
    } finally {
      await pool.query("UPDATE provider_profiles SET configuration = $2::jsonb WHERE id = $1", [providerId, JSON.stringify({ textResponseFormatPolicy: "auto" })]);
    }

    expect(await getGenerationJob(pool, job.id)).toMatchObject({ status: "cancelled", partialOutput: null });
    await expect(pool.query("SELECT id FROM turns WHERE campaign_id = $1 ORDER BY turn_number", [imported.campaignId]))
      .resolves.toMatchObject({ rows: beforeTurns.rows });
    await expect(pool.query("SELECT revision FROM campaign_state WHERE campaign_id = $1", [imported.campaignId]))
      .resolves.toMatchObject({ rows: beforeState.rows });
    await expect(pool.query("SELECT id FROM chronicle_memories WHERE campaign_id = $1 AND ordinal = 3", [imported.campaignId]))
      .resolves.toMatchObject({ rows: beforeMemories.rows });
  });

  it("rejects cancellation of non-cancelled terminal and foreign generation jobs without changing them", async () => {
    const imported = await campaign();
    const terminalStatuses = ["completed", "failed", "discarded"] as const;
    for (const status of terminalStatuses) {
      const job = await queue(imported.campaignId, `Do not cancel ${status}.`);
      await pool.query("UPDATE generation_jobs SET status = $2 WHERE id = $1", [job.id, status]);
      await expect(cancelGeneration(pool, job.id)).rejects.toMatchObject({
        kind: "invalid_state",
        details: { reason: "cancel_source_state", generationStatus: status }
      });
      expect(await getGenerationJob(pool, job.id)).toMatchObject({ status });
    }

    const initialOwner = await pool.query<{ id: string }>("SELECT id FROM users WHERE system_key = 'initial-owner'");
    const foreignOwner = await pool.query<{ id: string }>(
      "INSERT INTO users (display_name, status) VALUES ('Cancellation foreign owner', 'active') RETURNING id"
    );
    let foreignJobId = "";
    let foreignCampaignId = "";
    let foreignProviderId = "";
    let foreignWorldId = "";
    let foreignWorldVersionId = "";
    try {
      const foreignWorld = await pool.query<{ id: string }>(
        "INSERT INTO worlds (owner_user_id, title) VALUES ($1, $2) RETURNING id",
        [foreignOwner.rows[0]!.id, `Foreign cancellation world ${crypto.randomUUID()}`]
      );
      foreignWorldId = foreignWorld.rows[0]!.id;
      const foreignWorldVersion = await pool.query<{ id: string }>(
        "INSERT INTO world_versions (world_id, owner_user_id, version_number, content) VALUES ($1, $2, 1, '{}'::jsonb) RETURNING id",
        [foreignWorldId, foreignOwner.rows[0]!.id]
      );
      foreignWorldVersionId = foreignWorldVersion.rows[0]!.id;
      const foreignCampaign = await pool.query<{ id: string }>(
        "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1, $2, $3) RETURNING id",
        [foreignOwner.rows[0]!.id, foreignWorldVersionId, `Foreign cancellation campaign ${crypto.randomUUID()}`]
      );
      foreignCampaignId = foreignCampaign.rows[0]!.id;
      await pool.query("INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1, $2)", [foreignCampaignId, foreignOwner.rows[0]!.id]);
      const foreignProvider = await pool.query<{ id: string }>(
        `INSERT INTO provider_profiles (
           owner_user_id, name, provider_type, provider_role, base_url, default_model,
           context_window_tokens, max_output_tokens, temperature, request_timeout_ms, configuration, enabled
         ) VALUES ($1, $2, 'openai_compatible', 'text', $3, 'deterministic-mock', 32768, 4096, 0, 300000, '{}'::jsonb, true)
         RETURNING id`,
        [foreignOwner.rows[0]!.id, `Foreign cancellation provider ${crypto.randomUUID()}`, baseUrl]
      );
      foreignProviderId = foreignProvider.rows[0]!.id;
      const queuedForeignJob = await pool.query<{ id: string }>(
        `INSERT INTO generation_jobs (
           owner_user_id, campaign_id, provider_profile_id, idempotency_key, expected_turn_number, action,
           requested_model, context_options, prompt_protocol_version, prompt_snapshot
         ) VALUES ($1, $2, $3, $4, 1, 'Foreign generation.', 'deterministic-mock', '{}'::jsonb, 'story-v1', '{}'::jsonb)
         RETURNING id`,
        [foreignOwner.rows[0]!.id, foreignCampaignId, foreignProviderId, crypto.randomUUID()]
      );
      foreignJobId = queuedForeignJob.rows[0]!.id;
      await expect(cancelGeneration(pool, foreignJobId)).rejects.toMatchObject({
        kind: "not_found",
        details: { jobId: foreignJobId }
      });
      const foreignStatus = await pool.query<{
        status: string;
        owner_user_id: string;
        campaign_id: string;
        provider_profile_id: string;
      }>("SELECT status, owner_user_id, campaign_id, provider_profile_id FROM generation_jobs WHERE id = $1", [foreignJobId]);
      expect(foreignStatus.rows).toEqual([{
        status: "queued",
        owner_user_id: foreignOwner.rows[0]!.id,
        campaign_id: foreignCampaignId,
        provider_profile_id: foreignProviderId
      }]);
      await expect(pool.query<{ id: string }>("SELECT id FROM users WHERE system_key = 'initial-owner'"))
        .resolves.toMatchObject({ rows: [{ id: initialOwner.rows[0]!.id }] });
    } finally {
      if (foreignJobId) await pool.query("DELETE FROM generation_jobs WHERE id = $1", [foreignJobId]);
      if (foreignProviderId) await pool.query("DELETE FROM provider_profiles WHERE id = $1", [foreignProviderId]);
      if (foreignCampaignId) await pool.query("DELETE FROM campaigns WHERE id = $1", [foreignCampaignId]);
      if (foreignWorldVersionId) await pool.query("DELETE FROM world_versions WHERE id = $1", [foreignWorldVersionId]);
      if (foreignWorldId) await pool.query("DELETE FROM worlds WHERE id = $1", [foreignWorldId]);
      await pool.query("DELETE FROM users WHERE id = $1", [foreignOwner.rows[0]!.id]);
    }
  });

  it("reuses the persisted private roll when a recoverable story job is retried", async () => {
    const imported = await campaign();
    await syncPlayerCampaignConfig(pool, imported.campaignId, {
      expectedTurnNumber: 2,
      useRpgStats: true,
      suppressEventTriggers: false,
      rpgStats: [{ id: "test_stat", name: "Test Stat", value: 70, note: "synthetic fixture value" }],
      eventTriggers: [],
      pendingEventTriggers: []
    });
    replies.push(
      { content: JSON.stringify({
        stat_id: "test_stat",
        difficulty_modifier: 0,
        rationale: "Synthetic assessment rationale.",
        favorable_outcome: "Marker Five becomes active.",
        setback_outcome: "Marker Five remains inactive."
      }) },
      { content: '{"narration":"First partial', finishReason: "length" }
    );
    const job = await queue(imported.campaignId);
    await runGenerationJob(pool, "story-worker-reroll-a", 30, credentialSecret);
    const recoverable = await getGenerationJob(pool, job.id);
    expect(recoverable).toMatchObject({ status: "recoverable" });
    const privateState = await pool.query<{ orchestration_private: { roll: unknown } }>(
      "SELECT orchestration_private FROM generation_jobs WHERE id = $1",
      [job.id]
    );
    const persistedRoll = privateState.rows[0]?.orchestration_private.roll;
    const requestCount = requests.length;

    await decideGenerationReview(pool, job.id, "retry");
    replies.push({ content: validStory("The same resolved attempt now returns a complete scene.") });
    await runGenerationJob(pool, "story-worker-reroll-b", 30, credentialSecret);
    const result = await getGenerationResult(pool, job.id);
    expect(result.mechanics).toMatchObject({ roll: persistedRoll });
    expect(requests.length - requestCount).toBe(1);
  });
});

integration("the Auxiliary model in a turn", () => {
  type Reply = object | string | number;
  type Sent = { model: string; check: string; body: Record<string, any>; input: Record<string, any> };
  let pool: DatabasePool, ownerUserId = "", storyId = "", replies: Record<string, Reply> = {};
  const created: string[] = [], sent: Sent[] = [];
  /** Runs while the provider works on a request. */
  let during: ((check: string) => Promise<unknown>) | null = null;
  /** Which check a request is for, read from what it asks. */
  const readInput = (text: string): Record<string, any> => JSON.parse(text);
  const checkOf = (input: Record<string, any>) => input.new_narration ? "follow-ups" : input.protocol === "story-continuity-review-v1" ? "review" : input.available_stats ? "assessment" : input.triggers ? `triggers ${input.phase}` : input.required_events ? "events" : input.final_narration ? "choices" : "story";
  const transport = { validateSdkEndpoint: async () => undefined, close: async () => undefined, async fetch(_profile: unknown, _operation: unknown, url: string, init?: { body?: unknown }) {
    const slug = /\/presets\/([a-z-]+)$/u.exec(url)?.[1];
    if (slug) return Response.json({ data: { slug, name: slug, status: "active", designated_version: { id: `${slug}-v1`, version: 1, system_prompt: "Fixture preset.", config: { model: `vendor/${slug}` } } } });
    if (!url.endsWith("/chat/completions")) return Response.json({ data: ["story-work", "vendor/story-work", "vendor/auxiliary-work", "auxiliary-work"].map(id => ({ id, name: id, context_length: 32_768, top_provider: { context_length: 32_768, max_completion_tokens: 4096 } })) });
    const body = JSON.parse(String(init?.body)), input = readInput(body.messages.at(-1).content), check = checkOf(input), model = String(body.model).includes("auxiliary") ? "auxiliary" : "story";
    sent.push({ model, check, body, input }); await during?.(check);
    const reply = replies[`${model} ${check}`] ?? replies[check];
    if (body.stream) {
      // The connection breaks after the last character of the story, and before the end of the stream.
      const chunk = new TextEncoder().encode(`data: ${JSON.stringify({ id: crypto.randomUUID(), model: body.model, choices: [{ delta: { content: reply }, finish_reason: null }] })}\n\n`);
      let read = 0; return new Response(new ReadableStream({ pull(controller) { if (read++) controller.error(new Error("The connection broke.")); else controller.enqueue(chunk); } }), { headers: { "content-type": "text/event-stream" } });
    }
    if (reply === undefined || typeof reply === "number") return Response.json({ error: { message: "Private text" } }, { status: reply ?? 400 });
    return Response.json({ id: crypto.randomUUID(), model: body.model, choices: [{ message: { content: typeof reply === "string" ? reply : JSON.stringify(reply) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 100, completion_tokens: 10, cost: model === "auxiliary" ? 0.001 : 0.02 } });
  } };
  const four = ["Enter.", "Call out.", "Study the lock.", "Wait."], brokenStory = { ...JSON.parse(validStory("Location Gamma opens.")), choices: ["Wait.", " wait. ", "Listen.", "Look."] };
  const notes: Record<string, unknown> = { ...JSON.parse(validStory("Location Gamma opens.")) }, picture = "A lantern shines on an open door in the rain.", followUps = { choices: four, custom_action_suggestion: "Look up.", image_prompt: picture };
  for (const key of Object.keys(followUps)) delete notes[key];
  const options = { credentialSecret, transport: transport as never }, operator = { installedCapability: "r3" as const, enforceEnabled: true, castContextEnabled: true, castEditingEnabled: true, pointOfViewContextEnabled: true };
  const calls = () => sent.map(({ model, check }) => `${model} ${check}`);

  async function profile(providerRole: "text" | "auxiliary", preset?: string, configuration: object = {}) {
    const id = (await createPostgresProviderRepositories(pool as never).profiles.createProfile({ ownerUserId, name: `${providerRole} ${crypto.randomUUID()}`, providerRole, providerType: preset ? "openrouter" : "openai_compatible", baseUrl: "https://models.fixture.invalid/v1",
      ...(preset ? { defaultModel: `@preset/${preset}`, textSelection: { kind: "openrouter_preset" as const, slug: preset } } : { defaultModel: providerRole === "auxiliary" ? "auxiliary-work" : "story-work" }),
      contextWindowTokens: 32_768, maxOutputTokens: 4096, temperature: 0.4, requestTimeoutMs: 60_000, configuration: { textResponseFormatPolicy: preset ? "required" : "auto", ...configuration } as never, enabled: true, isDefault: false })).id;
    created.push(id); return id;
  }
  /**
   * A queued Storyteller turn, or a Game turn with a pending event, a stat and two triggers, so that all of its checks run.
   * `beforeSplit`: as the release before the split turn queued it. `memory`: Story Memory with this continuity review.
   */
  async function queued({ native = false, game = false, choice = "default", beforeSplit = false, memory = null as "off" | "enforce" | null, story = storyId, verified = {}, prepare = async (_campaignId: string): Promise<object> => ({}) } = {}) {
    const fixture = JSON.parse(await readFile(resolve(repositoryRoot, "tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `Auxiliary checks ${crypto.randomUUID()}`; if (!game) fixture.settings.turnControlStyle = "flexible_scene";
    const { campaignId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "checks.story", story: fixture }));
    if (memory) await saveStoryMemoryEnrollment(pool, { ownerUserId, campaignId }, { capability: "r3", reviewMode: memory }, operator);
    await pool.query("UPDATE campaigns SET text_provider_profile_id=$2,auxiliary_model_choice=CASE WHEN $3 IN ('default','story') THEN $3 ELSE 'profile' END,auxiliary_provider_profile_id=CASE WHEN $3 IN ('default','story') THEN NULL ELSE $3::uuid END WHERE id=$1", [campaignId, story, choice]);
    const trigger = (id: string, timing: string) => ({ id, label: id, timing, condition: "The lantern goes out", effect: "The hall is dark.", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null });
    await syncPlayerCampaignConfig(pool, campaignId, { expectedTurnNumber: 2, useRpgStats: true, suppressEventTriggers: false, rpgStats: [{ id: "test_stat", name: "Test Stat", value: 60, note: "" }],
      eventTriggers: game ? [trigger("before-lantern", "before"), trigger("after-lantern", "after")] as never : [],
      pendingEventTriggers: !game ? [] : [{ id: "bell-event", sourceTriggerId: "bell-trigger", name: "Bell", timing: "before", condition: "", effect: "", instructions: "A bell rings.", reason: "", sourceTurn: 2 }] as never });
    const graph = createApiProviderApplicationComposition(pool, { ...options, ...verified, nativeTextExecutionPlanAdmission: native });
    const application = composeApiGenerationApplication(pool, graph.generation, undefined, operator, native);
    const job = await application.enqueueAppend({ ownerUserId, campaignId }, generationRequestSchema.parse({ action: "Open Location Gamma.", providerProfileId: story, idempotencyKey: crypto.randomUUID(), ...await prepare(campaignId),
      ...(!game ? { requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit" } : {}), context: { budgetTokens: 16000, compression: "full", recentTurns: 8 } }));
    if (beforeSplit) await pool.query("UPDATE generation_jobs SET context_options=context_options-'turnFollowUps' WHERE id=$1", [job.id]);
    const saved = async () => (await pool.query<{ status: string; turn: string | null; code: string | null; options: Record<string, any>; data: Record<string, any> }>("SELECT status,result_turn_id AS turn,error_code AS code,context_options AS options,orchestration_private AS data FROM generation_jobs WHERE id=$1", [job.id])).rows[0]!;
    return { application, campaignId, job, saved };
  }
  /** `afterSave` runs after each saved state of the turn, and can stop the worker by throwing. */
  async function work(afterSave: (value: Record<string, any>, jobId: string) => Promise<void> = async () => undefined, verified: object = {}) {
    const providers = createWorkerProviderApplicationComposition(pool, { ...options, ...verified }), repository = createPostgresGenerationExecutionRepository(pool);
    const application = composeWorkerGenerationApplication(pool, createApiIllustrationApplication(pool, credentialSecret), apiMemoryApplication(pool, credentialSecret), providers.generation, {
      createRepository: () => ({ ...repository, async saveOrchestration(...args: Parameters<typeof repository.saveOrchestration>) { const saved = await repository.saveOrchestration(...args); await afterSave(args[1] as never, args[0].jobId); return saved; } }),
      createCollaborators: createGenerationExecutionCollaborators, createExecutor: createGenerationExecutor, createApplication: createGenerationWorkerApplication
    });
    await (await startNextGeneration(application, `auxiliary-checks-${crypto.randomUUID()}`, 30))?.execution;
  }
  /** Ends the lease and stops the worker, as when its process dies. */
  async function stop(jobId: string): Promise<never> {
    await pool.query("UPDATE generation_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [jobId]);
    throw Object.assign(new Error("The worker stopped."), { code: "generation_cancelled" });
  }
  const costs = async (campaignId: string) => (await pool.query("SELECT provider_profile_id AS profile,operation,turn_id AS turn,sum(amount)::float AS amount FROM provider_cost_events WHERE campaign_id=$1 GROUP BY 1,2,3 ORDER BY 2", [campaignId])).rows;

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 5);
    await migrateDatabase(pool, resolve(repositoryRoot, "database/migrations"));
    ownerUserId = await initialOwnerId(pool); storyId = await profile("text");
  });
  beforeEach(() => {
    sent.length = 0; during = null;
    replies = { story: brokenStory, choices: { choices: four, custom_action_suggestion: "Look up." }, "follow-ups": followUps };
  });
  // The Auxiliary model and the queue belong to the whole instance, so nothing of them must stay for another test.
  afterEach(async () => { await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE status IN ('queued','recoverable')"); await pool.query("UPDATE provider_profiles SET enabled=false,is_default=false WHERE provider_role='auxiliary' AND id=ANY($1::uuid[])", [created]); });
  afterAll(async () => { await pool.end(); });

  type Queued = Awaited<ReturnType<typeof queued>>;
  /** Decides the open review as the player does. */
  async function decide({ application, job }: Pick<Queued, "application" | "job">, stage: string, decision: "keep" | "retry" | "repair_format") {
    const scope = { ownerUserId, jobId: job.id }, review = await application.getReview(scope);
    expect(review).toMatchObject({ stage, state: "pending" });
    await application.decideReview(scope, { reviewId: review.reviewId, revision: review.revision, decision, ...(decision === "repair_format" ? { repairPlanHash: (review as any).formatRepair.planHash } : {}) } as never);
  }
  /** Works on a turn whose choices are not valid, and selects Retry as the player does. */
  async function retried(turn: Pick<Queued, "application" | "job">) {
    await work(); expect(calls()).toEqual(["story story"]);
    await decide(turn, "choices", "retry");
  }
  const turns = async ({ campaignId }: Pick<Queued, "campaignId">) => (await pool.query("SELECT id,narration,choices,custom_action_suggestion AS suggestion,image_prompt AS picture FROM turns WHERE campaign_id=$1 AND turn_number=3", [campaignId])).rows;
  const finished = { narration: "Location Gamma opens.", choices: four, suggestion: "Look up.", picture };

  it.each([["a model without a route", false], ["a preset with a verified answer format", true]])("repairs the choices on %s, commits in one step, and charges the turn for both models", async (_name, native) => {
    const auxiliaryId = await profile("auxiliary", native ? "auxiliary-work" : undefined), turn = await queued({ native, beforeSplit: true }), { application, campaignId, job, saved } = turn;
    const frozen = (await saved()).data.auxiliaryTextExecution;
    expect(frozen).toMatchObject({ version: 1, source: "default_auxiliary", providerProfileId: auxiliaryId, model: native ? "@preset/auxiliary-work" : "auxiliary-work", route: native ? expect.any(Object) : null });
    expect(JSON.stringify(frozen)).not.toMatch(/fixture\.invalid|https?:|Bearer|apiKey/u);
    expect(JSON.stringify(await application.getJob({ ownerUserId, jobId: job.id }))).not.toContain("auxiliary");
    await retried(turn); await work();
    const row = await saved();
    expect(row).toMatchObject({ status: "completed", code: null }); expect(calls()).toEqual(["story story", "auxiliary choices"]);
    expect(row.data.auxiliaryTextExecution).toEqual(frozen); expect(row.data).not.toHaveProperty("choiceRepair");
    expect((await pool.query("SELECT id,narration,choices FROM turns WHERE campaign_id=$1 AND turn_number=3", [campaignId])).rows).toEqual([{ id: row.turn, narration: "Location Gamma opens.", choices: four }]);
    // Only a verified format is sent to a preset; the turn's own ledger holds nothing of the Auxiliary route.
    expect(sent[1]!.body.response_format?.type === "json_schema").toBe(native); expect(JSON.stringify(row.data.responseContractInvocations ?? [])).not.toContain("auxiliary-work");
    expect(await costs(campaignId)).toEqual([{ profile: auxiliaryId, operation: "story_choice_repair", turn: row.turn, amount: 0.001 }, { profile: storyId, operation: "story_generation", turn: row.turn, amount: 0.02 }]);
    expect((await pool.query("SELECT DISTINCT generation_job_id AS job FROM provider_cost_events WHERE campaign_id=$1", [campaignId])).rows).toEqual([{ job: job.id }]);
    const last = await readAcceptedStoryContext(pool, ownerUserId, campaignId);
    expect(storyContextPreviewSchema.parse({ estimate: null, unavailable: null, last }).last?.choiceRepair).toEqual({ model: frozen.model, auxiliary: { model: frozen.model, result: "accepted" } });
  });

  it("does nothing in a Game turn, whose event check after the story gets the short context", async () => {
    await profile("auxiliary");
    Object.assign(replies, { story: validStory("A bell rings and Location Gamma opens."), events: { event_results: [{ event_id: "bell-event", covered: true, missing_required_beats: [], contradictions: [] }] },
      "triggers before": { activated_trigger_ids: [], reasons: {} }, "triggers after": { activated_trigger_ids: [], reasons: {} },
      assessment: { stat_id: "test_stat", difficulty_modifier: 0, rationale: "Synthetic.", favorable_outcome: "The door opens.", setback_outcome: "The door opens slowly." } });
    const { campaignId, saved } = await queued({ game: true });
    await work();
    const row = await saved();
    expect(row).toMatchObject({ status: "completed" }); expect(JSON.stringify(row.data)).not.toContain("auxiliary");
    expect(calls()).toEqual(["story assessment", "story triggers before", "story story", "story triggers after", "story events"]);
    const [before, after] = [sent[1]!, sent[3]!];
    expect(after.input.authoritative_fiction_context).toEqual(before.input.authoritative_fiction_context); expect(after.input.generated_narration).toBe("A bell rings and Location Gamma opens.");
    expect((await readAcceptedStoryContext(pool, ownerUserId, campaignId))?.choiceRepair).toBeNull();
  });

  it("stays without an Auxiliary model when the turn was queued without one, also after a restart", async () => {
    const turn = await queued();
    expect((await turn.saved()).data).not.toHaveProperty("auxiliaryTextExecution");
    const id = await profile("auxiliary"); await pool.query("UPDATE provider_profiles SET is_default=true WHERE id=$1", [id]);
    await retried(turn);
    // The worker stops when the story model is about to repair the choices.
    await work(async (value, jobId) => { if (value.choiceRepair?.status === "pending") await stop(jobId); });
    expect(await turn.saved()).toMatchObject({ turn: null }); expect(calls()).toEqual(["story story"]);
    await work();
    const row = await turn.saved();
    expect(row).toMatchObject({ status: "completed" }); expect(calls()).toEqual(["story story", "story choices"]);
    expect(row.data).not.toHaveProperty("auxiliaryTextExecution"); expect(row.data).not.toHaveProperty("auxiliaryChoiceRepair");
    expect((await readAcceptedStoryContext(pool, ownerUserId, turn.campaignId))?.choiceRepair).toEqual({ model: "story-work", auxiliary: null });
  });

  it("follows the choice of the campaign: its story model, or a profile of its own", async () => {
    const [, own] = [await profile("auxiliary"), await profile("auxiliary")];
    const story = await queued({ choice: "story" });
    expect((await story.saved()).data).not.toHaveProperty("auxiliaryTextExecution");
    await retried(story); await work();
    expect(await story.saved()).toMatchObject({ status: "completed" }); expect(calls()).toEqual(["story story", "story choices"]);
    const named = await queued({ choice: own }); sent.length = 0;
    expect((await named.saved()).data.auxiliaryTextExecution).toMatchObject({ source: "campaign_auxiliary", providerProfileId: own });
    // The turn has its model. A new choice is for the next one.
    await pool.query("UPDATE campaigns SET auxiliary_model_choice='story',auxiliary_provider_profile_id=NULL WHERE id=$1", [named.campaignId]);
    replies.story = notes; await work();
    expect(await named.saved()).toMatchObject({ status: "completed" }); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]);
    expect(await costs(named.campaignId)).toMatchObject([{ profile: own, operation: "story_choice_repair" }, { profile: storyId }]);
  });

  it("continues with the saved model after a worker stops between the two models", async () => {
    const auxiliaryId = await profile("auxiliary"), turn = await queued({ beforeSplit: true });
    replies["auxiliary choices"] = "no";
    await retried(turn);
    await work(async (value, jobId) => { if (value.auxiliaryChoiceRepair) await stop(jobId); });
    expect(await turn.saved()).toMatchObject({ turn: null }); expect(calls()).toEqual(["story story", "auxiliary choices"]);
    // A new default does not change a turn that has started.
    const later = await profile("auxiliary"); await pool.query("UPDATE provider_profiles SET is_default=true,default_model='auxiliary-later' WHERE id=$1", [later]);
    await work();
    expect(await turn.saved()).toMatchObject({ status: "completed" }); expect(calls().slice(2)).toEqual(["auxiliary choices", "story choices"]); expect(sent[2]!.body.model).toBe("auxiliary-work");
    expect((await costs(turn.campaignId)).map(({ profile: id, operation }) => [id, operation])).toContainEqual([auxiliaryId, "story_choice_repair"]);
    expect((await pool.query("SELECT count(*)::int AS turns FROM turns WHERE campaign_id=$1 AND turn_number=3", [turn.campaignId])).rows).toEqual([{ turns: 1 }]);
    expect((await readAcceptedStoryContext(pool, ownerUserId, turn.campaignId))?.choiceRepair).toEqual({ model: "story-work", auxiliary: { model: "auxiliary-work", result: "invalid_output" } });
  });

  it.each([
    ["got a new key", async (id: string) => { await createApiProviderApplicationComposition(pool, options).runtime.storeCredential(ownerUserId, id, "rotated-test-key"); }],
    ["was disabled", async (id: string) => { await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [id]); }]
  ])("finishes with the story model when the saved profile %s", async (_name, change) => {
    const id = await profile("auxiliary"), turn = await queued({ beforeSplit: true });
    await retried(turn); await change(id); await work();
    expect(await turn.saved()).toMatchObject({ status: "completed", data: { auxiliaryChoiceRepair: { result: "unavailable" } } }); expect(calls()).toEqual(["story story", "story choices"]);
  });

  describe("a split turn", () => {
    beforeEach(() => { replies.story = notes; });

    it("stores the split only for a Storyteller turn whose two models write without a verified format", async () => {
      const without = await queued(), stored = await without.saved();
      expect(stored.options).not.toHaveProperty("turnFollowUps"); expect(stored.data).not.toHaveProperty("auxiliaryTextExecution");
      const auxiliaryId = await profile("auxiliary"), split = await (await queued()).saved(), game = await (await queued({ game: true })).saved(), ownModel = await (await queued({ choice: "story" })).saved();
      expect(split.options).toEqual({ ...stored.options, turnFollowUps: "turn-follow-ups-v1" }); expect(split.data).toEqual({ ...stored.data, auxiliaryTextExecution: expect.objectContaining({ providerProfileId: auxiliaryId, route: null }) });
      expect(ownModel).toMatchObject({ options: stored.options, data: stored.data }); expect(game.options).not.toHaveProperty("turnFollowUps"); expect(game.data).not.toHaveProperty("auxiliaryTextExecution");
      const required = await (await queued({ native: true, story: await profile("text", "story-work") })).saved();
      expect(required.data).toMatchObject({ queuedResponsePolicy: { policy: "required" }, auxiliaryTextExecution: { route: null } }); expect(required.options).not.toHaveProperty("turnFollowUps");
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [auxiliaryId]); await profile("auxiliary", "auxiliary-work");
      const nativeAuxiliary = await (await queued({ native: true })).saved();
      expect(nativeAuxiliary.data.auxiliaryTextExecution.route).not.toBeNull(); expect(nativeAuxiliary.options).not.toHaveProperty("turnFollowUps");
    });

    it("writes the story and its choices with two models, and commits them in one step", async () => {
      const auxiliaryId = await profile("auxiliary"), turn = await queued({ memory: "off", prepare: async (campaignId) => {
        const scope = { ownerUserId, campaignId }; await pool.query("UPDATE campaigns SET character_tracking='track_and_use' WHERE id=$1", [campaignId]); await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
        await withTransaction(pool, client => createPromptRepository(client).savePromptOverride({ ownerUserId, scope: "campaign", campaignId, key: "story_system", content: "Write like an old sailor. Return one JSON object." }));
        const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
        const fences = async () => { const current = await cast.current(scope); return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: crypto.randomUUID() }; };
        const { character } = await cast.create(scope, { ...await fences(), name: "Mirela", aliases: [], profile: { "appearance.description": "A tall woman with short grey hair." } });
        await cast.edit(scope, character.id, { ...await fences(), expectedCharacterRevision: character.revision, pointOfViewEligible: true } as never);
        return { pointOfViewCharacterId: character.id };
      } });
      await work();
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed", code: null, data: { turnFollowUps: { auxiliary: { model: "auxiliary-work", result: "accepted" }, status: "written" } } }); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]);
      expect(await turns(turn)).toEqual([{ id: row.turn, ...finished }]);
      expect(Object.keys(sent[0]!.input).at(-1)).toBe("output_contract"); expect(sent[0]!.input.authoritative_context.selectedCharacterAuthority.name).toBe("Mirela");
      // The choices follow the same rules, prompt and point of view as the story.
      expect(sent[1]!.input).toEqual({ story_prompt: "Write like an old sailor. Return one JSON object.", world_rules: sent[0]!.input.authoritative_context.authoritativeRules, point_of_view_character: "Mirela", continuity_summary: notes.continuity_summary, open_threads: notes.open_threads,
        people: [{ name: "Mirela", look: expect.stringContaining("short grey hair") }], previous_scene: sent[0]!.input.authoritative_context.currentScene.narration, new_narration: "Location Gamma opens." });
      expect(sent[1]!.input.world_rules.length).toBeGreaterThan(0);
      expect(await costs(turn.campaignId)).toEqual([{ profile: auxiliaryId, operation: "story_choice_repair", turn: row.turn, amount: 0.001 }, { profile: storyId, operation: "story_generation", turn: row.turn, amount: 0.02 }]);
      expect((await pool.query("SELECT raw_output AS raw FROM generation_attempts WHERE generation_job_id=$1", [turn.job.id])).rows.map(({ raw }) => JSON.parse(raw))).toEqual([notes]);
      expect((await readAcceptedStoryContext(pool, ownerUserId, turn.campaignId))?.choiceRepair).toBeNull();
      // One picture for the whole turn uses the prompt of the second request.
      const imageId = (await createPostgresProviderRepositories(pool as never).profiles.createProfile({ ownerUserId, name: `image ${crypto.randomUUID()}`, providerRole: "image", providerType: "openai_compatible", baseUrl: "https://images.fixture.invalid/v1", defaultModel: "image-work", contextWindowTokens: 4096, maxOutputTokens: 1024, temperature: 0, requestTimeoutMs: 60_000, configuration: {} as never, enabled: true, isDefault: false })).id;
      const image = await enqueueIllustration(pool, row.turn!, { providerProfileId: imageId, model: "image-work", replace: false } as never);
      expect((await pool.query("SELECT prompt FROM image_jobs WHERE id=$1", [image.id])).rows[0]!.prompt).toContain(picture);
      await pool.query("UPDATE provider_profiles SET enabled=false WHERE id=$1", [imageId]);
    });

    it("keeps its decision when a verified format appears before a restart, and leaves the next turn in one request", async () => {
      await profile("auxiliary");
      const configuration = { textResponseFormatPolicy: "auto" as const }, now = Date.now();
      const verified = { schemaVerificationDigest: "d".repeat(64), schemaVerifications: (["story", "choices", "continuity_review"] as const).map((operation) => ({ version: 1 as const, providerType: "openai_compatible" as const, endpointIdentity: sha256("https://models.fixture.invalid/v1"), model: "story-work",
        routeConfigHash: capabilityRouteConfigHash(configuration), adapterProtocol: "text-schema-adapter-v1" as const, operation, schemaHash: getProviderOutputSchema(operation).schemaHash, streaming: false, verifiedAt: new Date(now - 86_400_000).toISOString(), expiresAt: new Date(now + 86_400_000).toISOString(), providerRoutingSlugs: [], visibleAnswer: true as const, nativeOpenTrackerObjects: true })) };
      const turn = await queued();
      expect((await turn.saved()).data.queuedResponsePolicy).toMatchObject({ policy: "auto" });
      // The first worker settles the format and stops before its first request.
      await work(async (value, jobId) => { if (value.logicalAttempt && !value.primaryReservation) await stop(jobId); });
      const settled = (await turn.saved()).data.frozenResponseContracts; expect(settled).toBeDefined(); expect(calls()).toEqual([]);
      await work(undefined, verified);
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(row.data.frozenResponseContracts).toEqual(settled); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(sent[0]!.input).toHaveProperty("output_contract");
      const next = await queued({ verified }); sent.length = 0; replies.story = { ...notes, ...followUps };
      await work(undefined, verified);
      expect(await next.saved()).toMatchObject({ status: "completed", options: { turnFollowUps: "turn-follow-ups-v1" } }); expect(calls()).toEqual(["story story"]); expect(sent[0]!.body.response_format.type).toBe("json_schema"); expect(sent[0]!.input).not.toHaveProperty("output_contract");
    });

    it("goes on after a restart before, during and after the second request, and pays for the story once", async () => {
      await profile("auxiliary"); const turn = await queued(); replies["auxiliary follow-ups"] = "no"; replies["story follow-ups"] = { ...followUps, choices: ["Wait."] };
      await work(async (value, jobId) => { if (value.primaryResult) await stop(jobId); });
      expect(calls()).toEqual(["story story"]);
      await work(async (value, jobId) => { if (value.turnFollowUps?.status === "asking_story_model") await stop(jobId); });
      expect(calls()).toEqual(["story story", "auxiliary follow-ups"]);
      // Whether the story model was asked is not known, so it is not asked again. The player decides.
      await work();
      expect(calls()).toHaveLength(2); expect(await turns(turn)).toEqual([]);
      await decide(turn, "choices", "retry"); await work();
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(calls().slice(2)).toEqual(["story choices"]); expect(await turns(turn)).toEqual([{ id: row.turn, ...finished, picture: "" }]);

      const second = await queued(); sent.length = 0; delete replies["auxiliary follow-ups"];
      await work(async (value, jobId) => { if (value.turnFollowUps?.status === "written") await stop(jobId); });
      expect(await turns(second)).toEqual([]); await work();
      expect(await second.saved()).toMatchObject({ status: "completed" }); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(await turns(second)).toMatchObject([finished]);
      // The attempt of the restarted worker still shows only what the story model wrote.
      expect((await pool.query("SELECT raw_output AS raw FROM generation_attempts WHERE generation_job_id=$1", [second.job.id])).rows.map(({ raw }) => JSON.parse(raw))).toEqual([notes]);
    });

    it("keeps the story and its picture prompt when both models fail, and lets the story model repair the choices after Retry", async () => {
      await profile("auxiliary"); const turn = await queued(); Object.assign(replies, { "auxiliary follow-ups": { ...followUps, choices: ["Wait."] }, "story follow-ups": 500 });
      await work(); expect(calls()).toEqual(["story story", "auxiliary follow-ups", "story follow-ups"]); expect(await turns(turn)).toEqual([]);
      await decide(turn, "choices", "retry"); await work();
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(calls().slice(3)).toEqual(["story choices"]); expect(await turns(turn)).toEqual([{ id: row.turn, ...finished }]);
      expect((await readAcceptedStoryContext(pool, ownerUserId, turn.campaignId))?.choiceRepair).toEqual({ model: "story-work", auxiliary: null });
    });

    it("pays nobody after the turn was cancelled", async () => {
      await profile("auxiliary"); const turn = await queued(); replies["auxiliary follow-ups"] = "no";
      during = async (check) => { if (check === "follow-ups") await turn.application.cancel({ ownerUserId, jobId: turn.job.id }); };
      await work(); await work();
      expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(await turn.saved()).toMatchObject({ status: "cancelled" }); expect(await turns(turn)).toEqual([]);
    });

    it("offers the repair of badly written facts for the complete turn", async () => {
      await profile("auxiliary"); const turn = await queued(); replies.story = { ...notes, canonical_facts: [{ id: null, content: "Location Gamma is open." }] };
      await work(); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(await turns(turn)).toEqual([]);
      await decide(turn, "structure", "repair_format"); await work();
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(calls()).toHaveLength(2); expect(await turns(turn)).toEqual([{ id: row.turn, ...finished }]);
    });

    it.each(["pass", "conflict"])("gives the complete turn to the continuity review, which says %s", async (verdict) => {
      await profile("auxiliary"); const turn = await queued({ memory: "enforce" });
      during = async (check) => {
        if (check !== "review") return;
        const { evidence, draft } = sent.at(-1)!.input, source = evidence.find(({ content }: { content: string }) => content.length > 25), quote = draft.narration.slice(0, 14);
        replies.review = { version: "story-continuity-review-v1", verdict, findings: verdict === "pass" ? [] : [{ kind: "contradiction", category: "location", severity: "contradiction", basis: { kind: "source", evidenceId: source.id, quote: source.content.slice(0, 20) }, output: { path: "/narration", start: 0, end: quote.length, quote }, explanation: "The place is different." }] };
      };
      await work(); expect(calls()).toEqual(["story story", "auxiliary follow-ups", "story review"]); expect(sent[2]!.input.draft).toMatchObject({ choices: four, image_prompt: picture });
      if (verdict === "conflict") { expect(await turns(turn)).toEqual([]); await decide(turn, "continuity", "keep"); await work(); }
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(calls()).toHaveLength(3); expect(await turns(turn)).toEqual([{ id: row.turn, ...finished }]);
    });

    it("completes a story whose connection broke at its end, and waits for Keep", async () => {
      await profile("auxiliary"); const turn = await queued({ memory: "off", story: await profile("text", undefined, { streaming: true, textResponseFormatPolicy: "legacy" }) }); replies.story = JSON.stringify(notes);
      await work(); expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(await turns(turn)).toEqual([]);
      await decide(turn, "continuity", "keep"); await work();
      const row = await turn.saved();
      expect(row).toMatchObject({ status: "completed" }); expect(calls()).toHaveLength(2); expect(await turns(turn)).toEqual([{ id: row.turn, ...finished }]);
    });

    it("splits a turn that replaces the latest one", async () => {
      await profile("auxiliary"); const turn = await queued(); await work();
      const again = await turn.application.enqueueReplacement({ ownerUserId, campaignId: turn.campaignId }, generationRetryLatestRequestSchema.parse({ action: "Open Location Gamma again.", expectedCurrentTurnNumber: 3, providerProfileId: storyId, idempotencyKey: crypto.randomUUID(), requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit", context: { budgetTokens: 16000, compression: "full", recentTurns: 8 } }));
      sent.length = 0; replies["follow-ups"] = { ...followUps, image_prompt: "Another picture." }; await work();
      expect((await pool.query("SELECT status,context_options->>'turnFollowUps' AS split FROM generation_jobs WHERE id=$1", [again.id])).rows).toEqual([{ status: "completed", split: "turn-follow-ups-v1" }]);
      expect(calls()).toEqual(["story story", "auxiliary follow-ups"]); expect(await turns(turn)).toMatchObject([{ ...finished, picture: "Another picture." }]);
    });
  });

  it("queues the turn when the Auxiliary model cannot be prepared", async () => {
    const id = await profile("auxiliary", "auxiliary-work"), warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined as never);
    try {
      // A preset needs a native route, which this instance does not use.
      const { campaignId, saved } = await queued();
      expect((await saved()).data).not.toHaveProperty("auxiliaryTextExecution");
      expect(warn).toHaveBeenCalledWith({ event: "auxiliary_model_unavailable", task: "choice_repair", source: "default_auxiliary", providerProfileId: id, campaignId, reason: "native_text_execution_unavailable" });
    } finally { warn.mockRestore(); }
  });
});

describe("generation HTTP route-to-workflow boundary", () => {
  it("rejects a malformed generation snapshot before the workflow can observe it", async () => {
    const routeCampaignId = "10000000-0000-4000-8000-000000000001";
    const routeJobId = "20000000-0000-4000-8000-000000000001";
    const routeRequests: string[] = [];
    const routeServer = createServer((request, response) => {
      routeRequests.push(`${request.method} ${request.url}`);
      response.setHeader("content-type", "application/json");
      if (request.method === "POST" && request.url === `/api/v1/campaigns/${routeCampaignId}/generations`) {
        response.end(JSON.stringify({
          id: routeJobId,
          status: "queued",
          duplicate: false,
          operationKind: "append",
          replacementTurnId: null,
          expectedTurnNumber: 1,
          createdAt: "2026-08-02T12:00:00.000Z"
        }));
        return;
      }
      if (request.method === "GET" && request.url === `/api/v1/generation-jobs/${routeJobId}`) {
        response.setHeader("x-correlation-id", "malformed-snapshot-route");
        response.end(JSON.stringify({
          id: routeJobId,
          campaignId: routeCampaignId,
          expectedTurnNumber: 1,
          action: "Open the dome.",
          status: "generating",
          attempts: 0,
          createdAt: "2026-08-02T12:00:00.000Z",
          updatedAt: "2026-08-02T12:00:00.000Z"
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ error: "Not found" }));
    });

    await new Promise<void>((resolveListen) => routeServer.listen(0, "127.0.0.1", resolveListen));
    try {
      const address = routeServer.address();
      if (!address || typeof address === "string") throw new Error("Test route did not expose a TCP address.");
      const origin = `http://127.0.0.1:${address.port}`;
      const session = createNoopSessionPort();
      const api = createNexusApiClient({
        basePath: "/api/v1",
        session,
        fetchImpl: (input, init) => fetch(`${origin}${String(input)}`, init)
      });
      const source = createBrowserGenerationSource({
        api: api.generation,
        basePath: "/api/v1",
        session,
        clock: { now: () => Date.parse("2026-08-02T12:00:00.000Z") },
        delay: { wait: async () => { throw new Error("Malformed snapshots must not be retried."); } },
        visibility: { isHidden: () => false, waitUntilVisible: async () => undefined },
        eventSourceFactory: null,
        random: () => 0.5
      });
      const pending = new Map<string, unknown>();
      const workflow = createGenerationWorkflow({
        api: api.generation,
        source,
        clock: { now: () => Date.parse("2026-08-02T12:00:00.000Z") },
        pendingSubmissions: {
          load: (campaignId) => (pending.get(campaignId) ?? null) as never,
          save: (campaignId, value) => { pending.set(campaignId, value); },
          clear: (campaignId) => { pending.delete(campaignId); }
        }
      });
      const run = await workflow.submit(routeCampaignId, {
        operationKind: "append",
        expectedTurnNumber: 1,
        request: generationRequestSchema.parse({
          action: "Open the dome.",
          idempotencyKey: "malformed-route-key"
        })
      });

      const firstEvent = await run.watch(new AbortController().signal)[Symbol.asyncIterator]().next();
      expect(firstEvent).toMatchObject({
        done: false,
        value: { type: "degraded", reason: "invalid_snapshot", consecutiveFailures: 1 }
      });
      expect(routeRequests).toEqual([
        `POST /api/v1/campaigns/${routeCampaignId}/generations`,
        `GET /api/v1/generation-jobs/${routeJobId}`
      ]);
    } finally {
      await new Promise<void>((resolveClose, reject) => routeServer.close((error) => error ? reject(error) : resolveClose()));
    }
  });
});
