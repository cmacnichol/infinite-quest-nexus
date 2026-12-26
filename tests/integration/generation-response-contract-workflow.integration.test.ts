import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { loadRuntimeConfig } from "../../packages/database/src/config.js";
import { buildServer } from "../../services/api/src/server.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { runEndpointSmoke } from "../../scripts/lib/endpoint-smoke.js";
import { readFrozenResponseContractsV2 } from "../../packages/contracts/src/generation-response-contract.js";
import { generationRequestSchema } from "../../packages/contracts/src/generation.js";
import { textExecutionRouteBasisHash } from "../../packages/contracts/src/text-execution-plan.js";
import { sha256, stableStringify } from "../../packages/domain/src/text.js";
import { toSafeProviderConfiguration } from "../../packages/application/src/providers/index.js";
import { lmStudioOutputSchemaVersions, openAiOutputSchemaVersions, openAiSchemaIssues, stableJsonHash } from "../../packages/contracts/src/provider-output-schema.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../packages/contracts/src/provider-capability-identity.js";
import type { SchemaVerification, SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createPromptRepository } from "../../packages/database/src/prompt-repository.js";
import { matchesSavedProviderRevision } from "../../packages/database/src/provider-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { createCastContextPreview } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { saveStoryMemoryEnrollment } from "../../packages/database/src/story-memory-policy-repository.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { createGenerationExecutionCollaborators, createWorkerGenerationApplication } from "../../services/runtime/src/generation-worker-composition.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { loadSchemaVerificationFile } from "../../services/runtime/src/provider-schema-verification.js";
import { createProviderTransport } from "../../packages/story-engine/src/providers.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { createProviderNetworkPolicy } from "../../packages/security/src/provider-network-policy.js";
import { startNextGeneration } from "../../services/worker/src/worker.js";
import { createGenerationExecutor } from "../../services/runtime/src/generation-executor-adapter.js";
import { createApiIllustrationApplication } from "../../services/runtime/src/illustration-composition.js";
import { createProvider, apiProviderGraph } from "../helpers/provider-application-fixtures.js";
import { workerProviderGraph } from "../helpers/provider-application-fixtures.js";
import { importLegacyStory } from "../helpers/memory-aware-services.js";
import { apiMemoryApplication } from "../helpers/memory-applications.js";
import { runGenerationJob } from "../helpers/generation-worker-harness.js";
import { currentIntegrationProviderTransport, installIntegrationProviderTransport } from "./provider-transport-test-helper.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "response-contract-workflow-fixture-secret";

function storyResponse() {
  return JSON.stringify({
    narration: "Mira opens the observatory archive.",
    choices: ["Read the ledger.", "Listen outside.", "Wait.", "Leave."],
    custom_action_suggestion: "Study the archive.",
    scratchpad: "private fixture",
    tracker_updates: [],
    image_prompt: "An observatory archive.",
    continuity_summary: "Mira opened the archive.",
    canonical_facts: [],
    superseded_facts: [],
    canonical_fact_updates: [],
    open_threads: []
  });
}

integration("response-contract composed generation workflow", () => {
  let pool: DatabasePool;
  let server: Server;
  let ownerUserId = "";
  let invalidPrimary = false;
  let advertisedParameters: string[] | undefined;
  let listingStatus = 200;
  let listings = 0;
  const completions: string[] = [];
  const ownedJobIds: string[] = [];

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    const transport = installIntegrationProviderTransport();
    server = createServer((request, response) => {
      if (request.url === "/api/v1/models") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ models: [{ key: "workflow-model", loaded_instances: [{ id: "workflow-model" }] }] }));
        return;
      }
      if (request.url?.startsWith("/v1/models?") || request.url === "/v1/models" || request.url === "/models") {
        listings++;
        response.writeHead(listingStatus, { "content-type": "application/json" });
        if (listingStatus !== 200) {
          response.end(JSON.stringify({ error: { message: "private fixture" } }));
          return;
        }
        response.end(JSON.stringify({ data: [{ id: "gateway/workflow-strict" }, { id: "workflow-model" }, { id: "gpt-5.4" }, { id: "workflow-strict", supported_parameters: advertisedParameters }] }));
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.url?.endsWith("/chat/completions")) completions.push(body);
        if (request.url === "/api/v1/chat") {
          const result = { response_id: "native-lmstudio-story", model_instance_id: "workflow-model",
            finish_reason: "stop", output: [{ type: "reasoning", content: "Private fixture reasoning." },
              { type: "message", content: storyResponse() }] };
          if (JSON.parse(body).stream) {
            response.writeHead(200, { "content-type": "text/event-stream" });
            response.end([
              { type: "reasoning.delta", content: "Private fixture reasoning." },
              { type: "message.delta", content: storyResponse() },
              { type: "chat.end", result }
            ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
          } else {
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(result));
          }
          return;
        }
        const payload = JSON.parse(body);
        if (request.url?.endsWith("/embeddings")) {
          response.writeHead(404);
          response.end();
          return;
        }
        if (request.url?.endsWith("/responses")) {
          completions.push(body);
          const { narration, ...fields } = JSON.parse(storyResponse());
          const text = payload.text?.format?.type === "json_schema"
            ? JSON.stringify({ narration_paragraphs: [narration], ...fields }) : storyResponse();
          const result = { id: `resp_${randomUUID()}`, status: "completed", model: payload.model,
            usage: { input_tokens: 100, output_tokens: 2 },
            output: [{ type: "message", id: "msg_story", content: [{ type: "output_text", text }] }] };
          response.writeHead(200, { "content-type": payload.stream ? "text/event-stream" : "application/json" });
          response.end(payload.stream ? [
            { type: "response.output_text.delta", item_id: "msg_story", output_index: 0, content_index: 0, delta: text },
            { type: "response.completed", response: result }
          ].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("") : JSON.stringify(result));
          return;
        }
        if (request.url?.endsWith("/chat/completions") && ["workflow-strict", "gateway/workflow-strict"].includes(payload.model)) {
          if (payload.model === "gateway/workflow-strict") {
            response.setHeader("x-manifest-provider", "gateway");
            response.setHeader("x-manifest-model", payload.model);
            response.setHeader("x-manifest-tier", "direct");
          }
          const format = payload.response_format?.json_schema;
          if (format && (format.strict !== true || openAiSchemaIssues(format.schema).length)) {
            response.writeHead(400, { "content-type": "application/json" });
            response.end(JSON.stringify({ error: { code: "invalid_json_schema", param: "response_format" } }));
            return;
          }
          const prompt = payload.messages.at(-1).content;
          const { narration, ...fields } = JSON.parse(storyResponse());
          const content = !format ? '{"reached":true}' : prompt.startsWith("Synthetic compatibility case.")
            ? prompt.slice(prompt.indexOf(": ") + 2)
            : JSON.stringify({ narration_paragraphs: [narration], ...fields, tracker_updates: [[
              { key: "name", value: "Observatory" }, { key: "value", value: "open" },
              { key: "metadata", value: { pairs: [{ key: "history", value: [true, null, 2, { pairs: [] }] }] } }
            ]] });
          const message = { id: randomUUID(), model: payload.model, choices: [{
            ...(payload.stream ? { delta: { content } } : { message: { content } }), finish_reason: "stop"
          }] };
          response.writeHead(200, { "content-type": payload.stream ? "text/event-stream" : "application/json" });
          response.end(payload.stream ? `data: ${JSON.stringify(message)}\n\ndata: [DONE]\n\n` : JSON.stringify(message));
          return;
        }
        if (payload.stream === true) {
          const { narration, ...fields } = JSON.parse(storyResponse());
          const content = payload.response_format?.type === "json_object"
            ? storyResponse() : JSON.stringify({ narration_paragraphs: [narration], ...fields });
          response.writeHead(200, { "content-type": "text/event-stream" });
          response.end(`data: ${JSON.stringify({ id: randomUUID(), model: "workflow-model", choices: [{ delta: { content }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
          return;
        }
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          id: randomUUID(), model: "workflow-model",
          choices: [{ message: { content: invalidPrimary ? JSON.stringify({ narration: "Incomplete fixture response." }) : storyResponse() }, finish_reason: "stop" }],
          usage: { prompt_tokens: 80, completion_tokens: 30, total_tokens: 110 }
        }));
      });
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    (server as Server & { transport?: { close(): Promise<void> } }).transport = transport;
  });

  afterAll(async () => {
    await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
    await (server as Server & { transport?: { close(): Promise<void> } }).transport?.close();
    await pool.end();
  });

  afterEach(async () => {
    invalidPrimary = false;
    advertisedParameters = undefined;
    listingStatus = 200;
    listings = 0;
    if (ownedJobIds.length) {
      await pool.query("UPDATE generation_jobs SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE id=ANY($1::uuid[]) AND status IN ('queued','assessing','generating','validating')", [ownedJobIds]);
      ownedJobIds.length = 0;
    }
  });

  async function provider(policy: "auto" | "required" | "legacy", withChatPreset = false) {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("workflow provider did not bind");
    return createProvider(pool, {
      name: `response-contract-workflow-${policy}-${randomUUID()}`,
      providerType: "openai_compatible",
      providerRole: "text",
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
      defaultModel: "workflow-model",
      contextWindowTokens: 32_768,
      maxOutputTokens: 4_096,
      temperature: 0,
      enabled: true,
      configuration: { textResponseFormatPolicy: policy, ...(withChatPreset ? { streaming: true, chatCompletions: { preset: "modern" } } : {}) }
    }, credentialSecret);
  }

  async function campaign() {
    const fixture = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `response-contract-workflow-${randomUUID()}`;
    const imported = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "response-contract-workflow.story", story: fixture }));
    await pool.query("UPDATE campaign_story_memory_enrollments SET review_mode='off' WHERE campaign_id=$1", [imported.campaignId]);
    return imported;
  }

  function verifiedProviderGraph(baseUrl: string) {
    const schemaVerifications = (["story", "choices"] as const).map((operation): SchemaVerification => ({
      version: 1, providerType: "openai_compatible", endpointIdentity: providerEndpointIdentity(baseUrl), model: "workflow-model",
      routeConfigHash: capabilityRouteConfigHash({ textResponseFormatPolicy: "required" }), adapterProtocol: "text-schema-adapter-v1",
      operation, schemaHash: getProviderOutputSchema(operation).schemaHash, streaming: false,
      verifiedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
      providerRoutingSlugs: [], visibleAnswer: true, nativeOpenTrackerObjects: true
    }));
    return createApiProviderApplicationComposition(pool, { credentialSecret, transport: currentIntegrationProviderTransport(), schemaVerifications });
  }

  /** `verified` gives the API the records that the worker of these tests never has. */
  async function enqueue(policy: "auto" | "required" | "legacy", { nativeAdmission = false, modern = false, verified = false } = {}) {
    const [profile, imported] = await Promise.all([provider(policy, modern), campaign()]);
    const application = createApiGenerationApplication(
      pool,
      (verified ? verifiedProviderGraph(profile.baseUrl) : apiProviderGraph(pool, credentialSecret)).generation,
      undefined,
      { installedCapability: "r3", enforceEnabled: true },
      nativeAdmission
    );
    const job = await application.enqueueAppend({ ownerUserId, campaignId: imported.campaignId }, generationRequestSchema.parse({
      action: "Open the observatory archive.", providerProfileId: profile.id, idempotencyKey: randomUUID(),
      context: { budgetTokens: 16_000, compression: "full", recentTurns: 8 }
    }));
    ownedJobIds.push(job.id);
    return { application, campaignId: imported.campaignId, job };
  }

  async function authoritySnapshot(campaignId: string) {
    const result = await pool.query(`SELECT
      COALESCE((SELECT jsonb_agg(to_jsonb(t) ORDER BY t.turn_number,t.id) FROM turns t WHERE t.campaign_id=$1 AND t.accepted_at IS NOT NULL), '[]'::jsonb) AS turns,
      (SELECT to_jsonb(cs) FROM campaign_state cs WHERE cs.campaign_id=$1) AS campaign_state,
      COALESCE((SELECT jsonb_agg(to_jsonb(f) ORDER BY f.source_turn_number,f.source_fact_index,f.id) FROM campaign_canonical_facts f WHERE f.campaign_id=$1), '[]'::jsonb) AS facts,
      COALESCE((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM chronicle_jobs j WHERE j.campaign_id=$1), '[]'::jsonb) AS chronicle_jobs,
      COALESCE((SELECT jsonb_agg(to_jsonb(j) ORDER BY j.id) FROM chronicle_chunk_jobs j WHERE j.campaign_id=$1), '[]'::jsonb) AS chronicle_chunk_jobs`, [campaignId]);
    return result.rows[0];
  }

  async function queueStoryMemory(providerType: "openai" | "openai_compatible", configuration: Record<string, unknown>, nativeAdmission: boolean) {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("workflow provider did not bind");
    const profile = await createProvider(pool, {
      name: `Memory identity ${randomUUID()}`, providerType, providerRole: "text",
      baseUrl: `http://127.0.0.1:${address.port}/v1`, defaultModel: providerType === "openai" ? "gpt-5.4" : "workflow-model",
      contextWindowTokens: 32_768, maxOutputTokens: 4096, temperature: 0, enabled: true, configuration
    }, credentialSecret);
    const { campaignId } = await campaign();
    const scope = { ownerUserId, campaignId };
    const memory = { installedCapability: "r3", enforceEnabled: true } as const;
    await saveStoryMemoryEnrollment(pool, scope, { capability: "r1", reviewMode: "off" }, memory);
    const api = apiProviderGraph(pool, credentialSecret);
    const generation = createApiGenerationApplication(pool, api.generation, undefined, memory, nativeAdmission);
    const job = await generation.enqueueAppend(scope, generationRequestSchema.parse({
      action: "Open the observatory archive.", providerProfileId: profile.id, idempotencyKey: randomUUID(),
      context: { budgetTokens: 16_000, compression: "full", recentTurns: 8 }
    }));
    ownedJobIds.push(job.id);
    const save = (settings: Record<string, unknown>) => api.application.updateProfile({
      ownerUserId, providerProfileId: profile.id, changes: { configuration: toSafeProviderConfiguration(settings) }
    });
    return { job, campaignId, profile, save };
  }

  const prices = { "gpt-5.4": { input: "0.003", output: "0.002" } };
  it.each([false, true].flatMap(route => [
    { route, pricing: "absent", settings: {}, amount: null },
    { route, pricing: "empty", settings: { modelPrices: {} }, amount: null },
    { route, pricing: "populated", settings: { modelPrices: prices }, amount: 0.304 },
    { route, pricing: "edited", settings: { modelPrices: prices }, amount: 0.104 }
  ]))("accepts one Story Memory turn with $pricing prices and route=$route", async ({ route, pricing, settings, amount }) => {
    const configuration = { textResponseFormatPolicy: "legacy", ...settings };
    const { job, campaignId, save } = await queueStoryMemory("openai", configuration, route);
    const before = await authoritySnapshot(campaignId);
    if (pricing === "edited") await save({ ...configuration, modelPrices: { "gpt-5.4": { input: "0.001", output: "0.002" } } });
    await runGenerationJob(pool, `memory-prices-${randomUUID()}`, 30, credentialSecret);
    const result = await pool.query(`SELECT status,error_code,result_turn_id,
      orchestration_private ? 'textExecutionRouteBasis' AS route FROM generation_jobs WHERE id=$1`, [job.id]);
    expect(result.rows[0]).toMatchObject({ status: "completed", error_code: null, result_turn_id: expect.any(String), route });
    expect((await authoritySnapshot(campaignId)).turns).toHaveLength(before.turns.length + 1);
    if (pricing === "edited") await save(configuration);
    const costs = await pool.query("SELECT amount::float8 AS amount FROM provider_cost_events WHERE generation_job_id=$1", [job.id]);
    expect(costs.rows).toEqual(amount === null ? [] : [{ amount }]);
  });

  it.each(["modern", "legacy"].flatMap(preset => [
    { preset, expand: true, policy: "auto" }, { preset, expand: false, policy: "legacy" }
  ]))("accepts an equivalent $preset Chat resave with expand=$expand and $policy policy", async ({ preset, expand, policy }) => {
    const modern = preset === "modern";
    const shorthand = { preset, streamUsageOption: true };
    const expanded = { ...shorthand, jsonObject: true, sampling: !modern,
      instructionRole: modern ? "developer" : "system", tokenLimitField: modern ? "max_completion_tokens" : "max_tokens" };
    const { job, save } = await queueStoryMemory("openai_compatible", {
      textResponseFormatPolicy: policy, chatCompletions: expand ? shorthand : expanded
    }, true);
    await save({ textResponseFormatPolicy: policy, chatCompletions: expand ? expanded : shorthand });
    const callsBefore = completions.length;
    await runGenerationJob(pool, `memory-chat-${randomUUID()}`, 30, credentialSecret);
    const result = await pool.query("SELECT status,error_code,result_turn_id FROM generation_jobs WHERE id=$1", [job.id]);
    expect(result.rows[0]).toMatchObject({ status: "completed", error_code: null, result_turn_id: expect.any(String) });
    expect(completions).toHaveLength(callsBefore + 1);
    const body = JSON.parse(completions[callsBefore]!);
    expect(body.messages[0].role).toBe(expanded.instructionRole);
    expect(body[expanded.tokenLimitField]).toBe(4096);
  });

  it.each(["price and streaming", "Chat override", "credential", "credential without a route"])("blocks a real %s change before Story dispatch", async edit => {
    const chat = { preset: "modern", streamUsageOption: true };
    const priced = edit === "price and streaming" || edit === "credential without a route";
    const configuration = { textResponseFormatPolicy: "legacy", ...(priced ? { modelPrices: prices } : { chatCompletions: chat }) };
    const { job, campaignId, profile, save } = await queueStoryMemory(priced ? "openai" : "openai_compatible", configuration, !priced);
    const before = await authoritySnapshot(campaignId);
    const callsBefore = completions.length;
    if (edit === "price and streaming") await save({ ...configuration, streaming: true, modelPrices: {} });
    else if (edit === "Chat override") await save({ ...configuration, chatCompletions: { ...chat, instructionRole: "system" } });
    else await apiProviderGraph(pool, credentialSecret).runtime.storeCredential(ownerUserId, profile.id, "rotated-test-key");
    await runGenerationJob(pool, `memory-edits-${randomUUID()}`, 30, credentialSecret);
    const result = await pool.query("SELECT status,error_code,result_turn_id FROM generation_jobs WHERE id=$1", [job.id]);
    expect(result.rows[0]).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible", result_turn_id: null });
    expect(completions).toHaveLength(callsBefore);
    expect(await authoritySnapshot(campaignId)).toEqual(before);
  });

  it.each([true, false])("accepts equivalent implicit and explicit Legacy defaults during Auto discovery, initially implicit=%s", async implicit => {
    const settings = (omit: boolean) => ({ textResponseFormatPolicy: "auto", ...(omit ? {} : { chatCompletions: { preset: "legacy" } }) });
    const { job, save } = await queueStoryMemory("openai_compatible", settings(implicit), true);
    await save(settings(!implicit));
    const before = completions.length;
    await runGenerationJob(pool, randomUUID(), 30, credentialSecret);
    const result = await pool.query("SELECT status,error_code,result_turn_id FROM generation_jobs WHERE id=$1", [job.id]);
    expect(result.rows[0]).toMatchObject({ status: "completed", error_code: null, result_turn_id: expect.any(String) });
    expect(completions).toHaveLength(before + 1);
    expect(JSON.parse(completions[before]!)).toMatchObject({ max_tokens: 4096 });
  });

  it.each([undefined, { preset: "modern", streamUsageOption: true }])(
    "claims a pre-normalization direct route with unchanged Chat settings %j", async chatCompletions => {
      const configuration = { textResponseFormatPolicy: "legacy", ...(chatCompletions ? { chatCompletions } : {}) };
      const { job, profile } = await queueStoryMemory("openai_compatible", configuration, true);
      // Recreate the historical raw-settings hash in a separate fixture. Queued evidence is immutable.
      const original = await pool.query(`UPDATE generation_jobs SET status='cancelled' WHERE id=$1
        RETURNING orchestration_private->'textExecutionRouteBasis' AS basis`, [job.id]);
      const basis = { ...original.rows[0].basis, profileRevision: sha256(stableStringify({
        id: profile.id, providerType: profile.providerType, providerRole: profile.providerRole, baseUrl: profile.baseUrl,
        defaultModel: profile.defaultModel, textSelection: profile.textSelection, contextWindowTokens: profile.contextWindowTokens,
        maxOutputTokens: profile.maxOutputTokens, temperature: profile.temperature, requestTimeoutMs: profile.requestTimeoutMs,
        configuration: profile.configuration, enabled: true, encryptedCredential: null
      })) };
      basis.routeBasisHash = textExecutionRouteBasisHash(basis);
      const matchesPreview = () => withTransaction(pool, client =>
        matchesSavedProviderRevision(client, ownerUserId, profile.id, basis.profileRevision));
      expect(await matchesPreview()).toBe(true);
      const historical = await pool.query(`INSERT INTO generation_jobs
        SELECT (jsonb_populate_record(j, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', gen_random_uuid(),
          'status', 'queued', 'orchestration_private', jsonb_set(orchestration_private, '{textExecutionRouteBasis}', $2::jsonb)))).*
        FROM generation_jobs j WHERE id=$1 RETURNING id`, [job.id, JSON.stringify(basis)]);
      const historicalId = historical.rows[0].id;
      ownedJobIds.push(historicalId);
      await runGenerationJob(pool, `historical-chat-${randomUUID()}`, 30, credentialSecret);
      const result = await pool.query("SELECT status,error_code,result_turn_id FROM generation_jobs WHERE id=$1", [historicalId]);
      expect(result.rows[0]).toMatchObject({ status: "completed", error_code: null, result_turn_id: expect.any(String) });
      await apiProviderGraph(pool, credentialSecret).runtime.storeCredential(ownerUserId, profile.id, "rotated-test-key");
      expect(await matchesPreview()).toBe(false);
    }
  );

  async function assertSchemaTurn(baseUrl: string, model: string, evidence: ReturnType<typeof loadSchemaVerificationFile>,
    policy: "legacy" | "required" = "required", scenario: {
      afterQueue?: "unauthorized" | "changeProfile" | "negativeAdvertisement" | "changedUpstream";
      providerType?: "manifest" | "lmstudio" | "openai_compatible" | "openai";
      importedStreaming?: boolean;
      storyteller?: "current" | "historical";
    } = {}) {
    const { afterQueue, providerType = "lmstudio", storyteller, importedStreaming } = scenario;
    const streaming = importedStreaming ?? true;
    const modern = providerType === "openai_compatible" && importedStreaming === true;
    const liveTransport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: [new URL(baseUrl).hostname] }) });
    try {
      const options = { credentialSecret, transport: liveTransport, schemaVerifications: evidence.records,
        schemaVerificationDigest: evidence.digest, nativeTextExecutionPlanAdmission: true };
      const api = createApiProviderApplicationComposition(pool, options);
      const worker = createWorkerProviderApplicationComposition(pool, options);
      const { profile } = await api.application.createProfile({
        ownerUserId, name: `Disposable ${providerType} smoke ${randomUUID()}`, providerType, providerRole: "text",
        baseUrl, defaultModel: model, contextWindowTokens: 32768,
        maxOutputTokens: policy === "legacy" && model !== "workflow-model" ? 10_000 : 2048, temperature: 0,
        requestTimeoutMs: 240_000, configuration: toSafeProviderConfiguration(importedStreaming === undefined
          ? { textResponseFormatPolicy: policy, streaming } : { streamingSupport: true, textResponseFormatPolicy: policy, ...(providerType === "openai" && streaming ? { reasoningEffort: "high" } : {}), ...(modern ? { chatCompletions: { preset: "modern" } } : {}) }),
        enabled: true, isDefault: false
      });
      if (importedStreaming === false) {
        await api.application.updateProfile({ ownerUserId, providerProfileId: profile.id,
          changes: { configuration: toSafeProviderConfiguration({ streaming: false }) } });
        const saved = (await api.application.listProfiles({ ownerUserId })).find(item => item.id === profile.id);
        expect(saved?.configuration).toMatchObject({ streaming: false });
        expect(saved?.configuration).not.toHaveProperty("streamingSupport");
      }
      const imported = await campaign();
      const { narration, ...storyFields } = JSON.parse(storyResponse());
      const expectedStoryWire = policy === "legacy" ? { narration, ...storyFields }
        : { narration_paragraphs: [narration], ...storyFields };
      await withTransaction(pool, client => createPromptRepository(client).savePromptOverride({
        ownerUserId, scope: "campaign", campaignId: imported.campaignId, key: "story_system",
        content: `This is an isolated transport smoke test. Return only this complete short fictional JSON object without expanding the scene: ${JSON.stringify(expectedStoryWire)}`
      }));
      const application = createApiGenerationApplication(pool, api.generation, undefined, { installedCapability: "r3", enforceEnabled: true }, true);
      const context = { ownerUserId, campaignId: imported.campaignId };
      if (importedStreaming !== undefined) {
        await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [imported.campaignId, profile.id]);
        await saveStoryMemoryEnrollment(pool, context, { capability: "r1", reviewMode: "off" }, { installedCapability: "r3", enforceEnabled: true });
      }
      if (storyteller) {
        await pool.query("UPDATE campaigns SET turn_control_style='flexible_scene' WHERE id=$1 AND owner_user_id=$2", [imported.campaignId, ownerUserId]);
      }
      const job = await application.enqueueAppend(context, generationRequestSchema.parse({
        ...(storyteller ? { requestedInputMode: "scene", resolvedInputMode: "scene", inputModeSource: "explicit" } : {}),
        action: "Open the observatory archive and describe a quiet discovery.", providerProfileId: profile.id, idempotencyKey: randomUUID(),
        storyLengthProfileOverride: "brief",
        context: { budgetTokens: 16_000, compression: "full", recentTurns: 8 }
      }));
      ownedJobIds.push(job.id);
      let jobId = job.id;
      const expectedKeys = ["story:nonstream", ...(streaming ? ["story:stream"] : []), "choices:nonstream"];
      if (storyteller === "historical") {
        // Queue evidence is immutable. Insert a separate pre-upgrade fixture with the old, broader closure.
        expectedKeys.push("rpg_assessment:nonstream", "event_trigger_before:nonstream", "event_trigger_after:nonstream",
          "scene_coverage:nonstream", "event_coverage:nonstream");
        await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE id=$1", [job.id]);
        const historical = await pool.query(`INSERT INTO generation_jobs
          SELECT (jsonb_populate_record(j, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', gen_random_uuid(),
            'status', 'queued', 'orchestration_private', jsonb_set(orchestration_private,
            '{queuedResponsePolicy,invocationKeys}', $2::jsonb)))).*
          FROM generation_jobs j WHERE id=$1 RETURNING id`, [job.id, JSON.stringify(expectedKeys)]);
        jobId = historical.rows[0].id;
        ownedJobIds.push(jobId);
      }
      const callsBefore = completions.length;
      const turns = async () => (await pool.query("SELECT id FROM turns WHERE campaign_id=$1 ORDER BY id", [imported.campaignId])).rows;
      const beforeTurns = afterQueue === "changedUpstream" ? await turns() : [];
      if (afterQueue === "unauthorized") listingStatus = 401;
      if (afterQueue === "negativeAdvertisement") {
        advertisedParameters = Array.from({ length: 65 }, (_, index) => `name${index}`);
      }
      if (afterQueue === "changeProfile") {
        await pool.query("UPDATE provider_profiles SET temperature=0.5 WHERE id=$1 AND owner_user_id=$2", [profile.id, ownerUserId]);
      }
      const workerApplication = createWorkerGenerationApplication(pool, createApiIllustrationApplication(pool, worker.illustration),
        apiMemoryApplication(pool, credentialSecret), worker.generation);
      const execution = await startNextGeneration(workerApplication, "lmstudio-schema-smoke", 270);
      expect(execution).toBeTruthy();
      await execution?.execution;
      const result = await pool.query(`SELECT status,result_turn_id,error_code,provider_response_id,
        recovery_metadata->>'reason' AS recovery_reason,recovery_metadata->'diagnostic'->>'code' AS diagnostic_code
        FROM generation_jobs WHERE id=$1`, [jobId]);
      if (providerType === "manifest") {
        const polled = await application.getJob({ ownerUserId, jobId });
        expect(polled.responseFormat).toMatchObject({ manifestRouting: { model, provider: "gateway", tier: "direct" },
          usageReported: expect.any(Boolean) });
      }
      if (afterQueue === "changedUpstream") {
        expect(result.rows[0]).toMatchObject({ result_turn_id: null, status: expect.toBeOneOf(["failed", "recoverable"]) });
        expect(completions).toHaveLength(callsBefore + 1);
        expect(await turns()).toEqual(beforeTurns);
        return;
      }
      if (afterQueue === "unauthorized" || afterQueue === "negativeAdvertisement") {
        expect(result.rows[0]).toMatchObject({ status: "recoverable", result_turn_id: null, provider_response_id: null,
          error_code: "response_contract_unavailable" });
        expect(completions).toHaveLength(callsBefore);
        return;
      }
      if (afterQueue === "changeProfile") {
        expect(result.rows[0]).toMatchObject({ status: "recoverable", result_turn_id: null, provider_response_id: null,
          error_code: "generation_checkpoint_incompatible" });
        return;
      }
      expect(result.rows[0]).toMatchObject({ status: "completed", result_turn_id: expect.any(String), error_code: null });
      if (storyteller) {
        const saved = await pool.query(`SELECT orchestration_private AS evidence,
          valid_frozen_response_contracts_v2(orchestration_private->'frozenResponseContracts') AS valid
          FROM generation_jobs WHERE id=$1`, [jobId]);
        expect(saved.rows[0].valid).toBe(true);
        const evidence = saved.rows[0].evidence;
        if (providerType === "openai") {
          const basis = evidence.textExecutionRouteBasis;
          expect(basis.openAiResponses).toEqual({ dialectRevision: 6, ...(streaming ? { reasoningEffort: "high" } : {}) });
          const invalid = { ...basis, openAiResponses: { dialectRevision: 6, reasoningEffort: "other" } };
          const validation = await pool.query("SELECT valid_text_execution_route_shape($1, false) AS valid, valid_text_execution_route_shape($2::jsonb || jsonb_build_object('routeBasisHash',canonical_jsonb_sha256($2::jsonb-'routeBasisHash')), false) AS invalid", [basis, invalid]);
          expect(validation.rows[0]).toEqual({ valid: true, invalid: false });
          const sent = JSON.parse(completions.at(-1)!);
          expect(sent.reasoning).toEqual(streaming ? { effort: "high" } : undefined);
          expect(sent.max_output_tokens).toBe(2048);
          expect(sent.input[0].role).toBe("developer");
        }
        if (modern) {
          const basis = evidence.textExecutionRouteBasis;
          expect(basis.chatCompletions).toMatchObject({ preset: "modern", sampling: false, instructionRole: "developer" });
          const invalid = { ...basis, chatCompletions: { ...basis.chatCompletions, sampling: "false" } };
          const validation = await pool.query("SELECT valid_text_execution_route_shape($1, false) AS valid, valid_text_execution_route_shape($2::jsonb || jsonb_build_object('routeBasisHash',canonical_jsonb_sha256($2::jsonb-'routeBasisHash')), false) AS invalid", [basis, invalid]);
          expect(validation.rows[0]).toEqual({ valid: true, invalid: false });
        }
        const frozen = readFrozenResponseContractsV2(evidence.frozenResponseContracts);
        expect(frozen.queuedPolicy).toEqual(evidence.queuedResponsePolicy);
        expect(frozen.queuedPolicy.invocationKeys).toEqual(expectedKeys);
        expect(Object.keys(frozen.contracts).sort()).toEqual([...expectedKeys].sort());
      }
      if (importedStreaming !== undefined) {
        const sent = completions.at(-1)!;
        expect(JSON.parse(sent).stream === true).toBe(streaming);
        const writes = await pool.query("SELECT request_body FROM prepared_text_physical_attempts WHERE logical_reservation->>'generationJobId'=$1", [jobId]);
        expect(writes.rows).toEqual([{ request_body: sent }]);
        const preview = createCastContextPreview(pool, { castContextEnabled: true, storyMemoryCapability: "r3", storyMemoryEnforceEnabled: true });
        const beforePreview = completions.length;
        const estimate = await preview(ownerUserId, imported.campaignId, { query: "Wait.", inputMode: "scene" });
        expect(estimate.disabledReason).toBeNull();
        expect(estimate.note).toContain("and the saved route");
        // A one-off execution override can change both limits without changing the saved profile revision.
        await pool.query(`UPDATE generation_jobs SET context_options=jsonb_set(context_options,'{routeSettingsSource}','"request"') WHERE id=$1`, [jobId]);
        const overridden = await preview(ownerUserId, imported.campaignId, { query: "Wait.", inputMode: "scene" });
        expect(overridden.note).toContain("without a matching saved route");
        await pool.query(`UPDATE generation_jobs SET context_options=jsonb_set(context_options,'{routeSettingsSource}','"profile"') WHERE id=$1`, [jobId]);
        await api.application.updateProfile({ ownerUserId, providerProfileId: profile.id, changes: { temperature: 0.5 } });
        const edited = await preview(ownerUserId, imported.campaignId, { query: "Wait.", inputMode: "scene" });
        expect(edited.note).toContain("without a matching saved route");
        expect(completions).toHaveLength(beforePreview);
      }
      if (providerType === "openai_compatible" || providerType === "manifest") {
        const saved = await pool.query(`SELECT request_body FROM prepared_text_physical_attempts
          WHERE logical_reservation->>'generationJobId'=$1`, [jobId]);
        expect(saved.rows).toHaveLength(1);
        const body = saved.rows[0].request_body;
        expect(completions.at(-1)).toBe(body);
        expect(JSON.parse(body).messages[0].content).toContain("Tracker encoding (openai-wire-v2)");
        const accepted = await pool.query(`SELECT state_snapshot_private->'acceptedTrackerUpdateEvidence'->'updates' AS updates
          FROM turns WHERE campaign_id=$1 AND id=$2`, [imported.campaignId, result.rows[0].result_turn_id]);
        expect(accepted.rows[0].updates).toEqual(storyteller ? null : [{ name: "Observatory", value: "open", metadata: { history: [true, null, 2, {}] } }]);
        if (modern) {
          expect(JSON.parse(body).messages[0].role).toBe("developer");
          expect(JSON.parse(body)).toHaveProperty("max_completion_tokens");
          expect(JSON.parse(body)).not.toHaveProperty("temperature");
        }
        const sent = JSON.parse(body).response_format.json_schema;
        expect(sent.strict).toBe(true);
        expect(stableJsonHash(sent.schema)).toBe(evidence.records.find(record => record.operation === "story" && record.streaming === streaming)?.schemaHash);
      }
      const attempts = await pool.query(`SELECT request_body::jsonb->>'stream' AS stream,
        request_body::jsonb->'response_format'->>'type' AS format
        FROM prepared_text_physical_attempts WHERE logical_reservation->>'generationJobId'=$1`, [jobId]);
      if (policy === "legacy") {
        expect(result.rows[0].provider_response_id).toEqual(
          model === "workflow-model" ? "native-lmstudio-story" : expect.stringMatching(/S/)
        );
        expect(attempts.rows).toEqual([]);
      } else {
        if (providerType === "openai") expect(JSON.parse(completions.at(-1)!).text.format.type).toBe("json_schema");
        else expect(attempts.rows).toContainEqual({ stream: streaming ? "true" : expect.toBeOneOf(["false", null]), format: "json_schema" });
      }
    } finally {
      await liveTransport.close();
    }
  }

  for (const providerType of ["openai_compatible", "openai", "manifest"] as const) {
    it.each([false, true])(`previews, freezes and dispatches a ${providerType} imported profile with streaming %s`, async streaming => {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("The fixture did not bind.");
      const baseUrl = `http://127.0.0.1:${address.port}/v1`;
      const model = providerType === "openai" ? "gpt-5.4" : providerType === "manifest" ? "gateway/workflow-strict" : "workflow-strict";
      const records: SchemaVerificationV2[] = (["story", "choices"] as const).flatMap(operation => {
        const schema = openAiOutputSchemaVersions(operation)[0]!;
        return (operation === "story" && streaming ? [false, true] : [false]).map(mode => ({
          version: 2, providerType, endpointIdentity: providerEndpointIdentity(baseUrl), model,
          ...(providerType === "manifest" ? { manifestUpstreamHash: stableJsonHash({ provider: "gateway", model }) } : {}),
          routeConfigHash: capabilityRouteConfigHash({ streaming, textResponseFormatPolicy: "required",
            ...(providerType === "openai" && streaming ? { reasoningEffort: "high" } : {}),
            ...(providerType === "openai_compatible" && streaming ? { chatCompletions: { preset: "modern" } } : {}) }),
          adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming: mode,
          verifiedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
          providerRoutingSlugs: [], visibleAnswer: true, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
        }));
      });
      const configuredUrl = providerType === "manifest" && !streaming ? baseUrl.slice(0, -3) : baseUrl;
      await assertSchemaTurn(configuredUrl, model, { records, digest: stableJsonHash(records) }, "required",
        { providerType, storyteller: "current", importedStreaming: streaming });
      if (providerType === "manifest" && streaming) {
        const changed = records.map(entry => ({ ...entry, manifestUpstreamHash: stableJsonHash({ provider: "old", model }) }));
        await assertSchemaTurn(baseUrl, model, { records: changed, digest: stableJsonHash(changed) }, "required",
          { providerType, storyteller: "current", importedStreaming: true, afterQueue: "changedUpstream" });
        const before = completions.length;
        const missing = records.filter(entry => entry.streaming);
        await expect(assertSchemaTurn(baseUrl, model, { records: missing, digest: stableJsonHash(missing) }, "required",
          { providerType, storyteller: "current", importedStreaming: true })).rejects.toMatchObject({ kind: "conflict", details: { reason: "required_response_schema_unverified" } });
        expect(completions).toHaveLength(before);
      }
    });
  }

  it("probes a strict Chat server, commits with restricted listings and blocks invalid evidence or credentials", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The fixture did not bind.");
    const baseUrl = `http://127.0.0.1:${address.port}/v1`;
    const model = "workflow-strict";
    const transport = createProviderTransport({ policy: createProviderNetworkPolicy({ allowlist: ["127.0.0.1"] }) });
    try {
      const operations = ["story", "choices", "continuity_review", "rpg_assessment", "event_trigger_before",
        "event_trigger_after", "scene_coverage", "event_coverage"] as const;
      const { records, steps } = await runEndpointSmoke({
        providerType: "openai_compatible", baseUrl, model, operations, profileStreaming: true, transport
      });
      expect(steps.filter(step => step.status !== "passed")).toEqual([]);
      expect(records).toHaveLength(operations.length + 1);
      for (const record of records) expect(record.schemaHash).toBe(openAiOutputSchemaVersions(record.operation)[0]?.schemaHash);
      expect(steps.find(step => step.streaming && step.name.includes("openai-wire"))?.detail).toContain("HTTP 400");
      await assertSchemaTurn(`http://127.0.0.1:${address.port}/`, model, { records, digest: stableJsonHash(records) }, "required", { providerType: "openai_compatible" });
      for (const status of [403, 404]) {
        listingStatus = status;
        const before = listings;
        await assertSchemaTurn(baseUrl, model, { records, digest: stableJsonHash(records) }, "required", { providerType: "openai_compatible" });
        expect(listings - before).toBe(2); // One per API and worker process.
      }
      await expect(assertSchemaTurn(baseUrl, model, { records: [], digest: stableJsonHash([]) }, "required",
        { providerType: "openai_compatible" })).rejects.toMatchObject({ kind: "conflict", details: { reason: "required_response_schema_unverified" } });
      await assertSchemaTurn(baseUrl, model, { records, digest: stableJsonHash(records) }, "required",
        { providerType: "openai_compatible", afterQueue: "unauthorized" });
      listingStatus = 200;
      await assertSchemaTurn(baseUrl, model, { records, digest: stableJsonHash(records) }, "required",
        { providerType: "openai_compatible", afterQueue: "negativeAdvertisement" });
    } finally { await transport.close(); }
  }, 60_000);

  it("commits a Legacy JSON LM Studio turn with native admission enabled", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The fixture did not bind.");
    await assertSchemaTurn(`http://127.0.0.1:${address.port}`, "workflow-model", { records: [], digest: "a".repeat(64) }, "legacy");
  });

  it("rejects a Legacy JSON LM Studio turn after its provider settings change", async () => {
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The fixture did not bind.");
    await assertSchemaTurn(`http://127.0.0.1:${address.port}`, "workflow-model", { records: [], digest: "a".repeat(64) }, "legacy", { afterQueue: "changeProfile" });
  });

  it.each(["Game", "current", "historical"] as const)("commits a verified streamed LM Studio turn with %s schema coverage", async (mode) => {
    const storyteller = mode === "Game" ? undefined : mode;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("The fixture did not bind.");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const model = "workflow-model";
    const routeConfigHash = capabilityRouteConfigHash({ streaming: true, textResponseFormatPolicy: "required" });
    const records: SchemaVerificationV2[] = (["story", "choices", "continuity_review", "rpg_assessment", "event_trigger_before",
      "event_trigger_after", "scene_coverage", "event_coverage"] as const).flatMap(operation => {
      if (storyteller === "current" && operation !== "story" && operation !== "choices") return [];
      const schema = lmStudioOutputSchemaVersions(operation)[0]!;
      return (operation === "story" ? [true, false] : [false]).map(streaming => ({
        version: 2, providerType: "lmstudio", endpointIdentity: providerEndpointIdentity(baseUrl), model, routeConfigHash,
        adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming,
        verifiedAt: new Date(Date.now() - 1000).toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
        providerRoutingSlugs: [], visibleAnswer: true, nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects
      }));
    });
    await assertSchemaTurn(baseUrl, model, { records, digest: stableJsonHash(records) }, "required", storyteller ? { storyteller } : {});
  });

  it.skipIf(!process.env.IQ_LMSTUDIO_SMOKE_URL)("accepts a verified streamed turn through local LM Studio", async () => {
    const model = process.env.IQ_LMSTUDIO_SMOKE_MODEL;
    const evidenceFile = process.env.IQ_LMSTUDIO_SMOKE_EVIDENCE;
    if (!model || !evidenceFile) throw new Error("The live smoke requires a model and verification file.");
    await assertSchemaTurn(process.env.IQ_LMSTUDIO_SMOKE_URL!, model, loadSchemaVerificationFile(evidenceFile));
  }, 270_000);

  it.skipIf(!process.env.IQ_LMSTUDIO_SMOKE_URL)("accepts a Legacy JSON turn through local LM Studio", async () => {
    const model = process.env.IQ_LMSTUDIO_SMOKE_MODEL;
    if (!model) throw new Error("The live smoke requires a model.");
    await assertSchemaTurn(process.env.IQ_LMSTUDIO_SMOKE_URL!, model, { records: [], digest: "a".repeat(64) }, "legacy");
  }, 270_000);

  it.each([
    { nativeAdmission: false, modern: false },
    { nativeAdmission: true, modern: false },
    { nativeAdmission: false, modern: true },
    { nativeAdmission: true, modern: true }
  ])("commits one auto contract invocation with native admission $nativeAdmission and streaming Modern Chat $modern", async ({ nativeAdmission, modern }) => {
    const fixture = await enqueue("auto", { nativeAdmission, modern });
    const callsBefore = completions.length;

    await expect(runGenerationJob(pool, `response-contract-auto-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);

    const row = await pool.query<{ status: string; error_code: string | null; orchestrationPrivate: Record<string, any>; attempts: number; resultTurnId: string | null }>(
      "SELECT status,error_code,attempts,result_turn_id AS \"resultTurnId\",orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
    );
    expect(row.rows[0]).toMatchObject({ status: "completed", error_code: null, resultTurnId: expect.any(String) });
    if (nativeAdmission) expect(row.rows[0]!.orchestrationPrivate.textExecutionRouteBasis).toMatchObject({
      selection: { kind: "model", modelId: "workflow-model" },
      ...(modern ? { chatCompletions: { preset: "modern", instructionRole: "developer" } } : {})
    });
    expect(completions).toHaveLength(callsBefore + 1);
    const invocationKey = modern ? "story:stream" : "story:nonstream";
    expect(row.rows[0]!.orchestrationPrivate.queuedResponsePolicy).toMatchObject({
      policy: "auto", invocationKeys: modern ? ["story:nonstream", "story:stream"] : ["story:nonstream"]
    });
    expect(row.rows[0]!.orchestrationPrivate.frozenResponseContracts).toMatchObject({
      contracts: { [invocationKey]: { mode: "json_object", operation: "story", streaming: modern } }
    });
    expect(row.rows[0]!.orchestrationPrivate.responseContractInvocations).toEqual([
      expect.objectContaining({ invocationKey, operation: "story_generation", status: "completed", requestPayloadHash: expect.any(String) })
    ]);
    expect(await runGenerationJob(pool, `response-contract-auto-idempotent-${randomUUID()}`, 30, credentialSecret)).toBe(false);
    expect(completions).toHaveLength(callsBefore + 1);
  }, 60_000);

  it("requires an explicit fresh submission after a saved Auto provider identity mismatch", async () => {
    const { job, application, campaignId } = await enqueue("auto", { nativeAdmission: true });
    // The queued policy is immutable. Insert a separate historical job with a stale fingerprint.
    await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE id=$1", [job.id]);
    const historical = await pool.query(`INSERT INTO generation_jobs
      SELECT (jsonb_populate_record(j, jsonb_build_object('id', gen_random_uuid(), 'idempotency_key', gen_random_uuid(),
        'status', 'queued', 'orchestration_private', jsonb_set(orchestration_private,
        '{queuedResponsePolicy,providerConfigurationHash}', to_jsonb(repeat('a',64)))))).*
      FROM generation_jobs j WHERE id=$1 RETURNING id,provider_profile_id`, [job.id]);
    const { id, provider_profile_id: providerProfileId } = historical.rows[0];
    ownedJobIds.push(id);
    const before = await authoritySnapshot(campaignId);
    const calls = completions.length;
    const readFailure = async () => (await pool.query(`SELECT status, attempts, error_code, recovery_metadata,
        orchestration_private, (SELECT count(*)::int FROM generation_attempts WHERE generation_job_id=$1) AS dispatches
      FROM generation_jobs WHERE id=$1`, [id])).rows[0];
    expect(await runGenerationJob(pool, randomUUID(), 30, credentialSecret)).toBe(true);
    const failed = await readFailure();
    expect(failed).toMatchObject({ status: "recoverable", attempts: 1, dispatches: 0,
      error_code: "response_contract_identity_mismatch", recovery_metadata: { retryable: false },
      orchestration_private: { queuedResponsePolicy: { version: 1, providerConfigurationHash: "a".repeat(64) } } });

    // A retry request from an older client can target a job saved by a worker that offered Retry.
    await pool.query("UPDATE generation_jobs SET recovery_metadata=jsonb_set(recovery_metadata,'{retryable}','true') WHERE id=$1", [id]);
    const beforeRetry = await readFailure();
    const listingsBeforeRetry = listings;
    vi.stubEnv("DATABASE_URL", databaseUrl!);
    vi.stubEnv("APP_ROLE", "api");
    let config;
    try { config = loadRuntimeConfig(); } finally { vi.unstubAllEnvs(); }
    const api = await buildServer(inertStorageServerOptions({ pool, config: { ...config, credentialEncryptionKey: credentialSecret }, generation: application }));
    try {
      const url = `/api/v1/generation-jobs/${id}`;
      const retry = await api.inject({ method: "POST", url: `${url}/retry` });
      expect(retry.statusCode).toBe(409);
      expect(retry.json()).toMatchObject({ message: expect.stringMatching(/discard.*submit/i), details: { code: "response_contract_identity_mismatch" } });
      const reload = await api.inject({ method: "GET", url });
      expect(reload.json()).toMatchObject({ status: "recoverable", responseFormat: { preflight: "identity_mismatch" } });
      expect(await runGenerationJob(pool, randomUUID(), 30, credentialSecret)).toBe(false);
      expect(await readFailure()).toEqual(beforeRetry);
      expect(listings).toBe(listingsBeforeRetry);
      expect(completions).toHaveLength(calls);
      expect(await authoritySnapshot(campaignId)).toEqual(before);
      expect((await api.inject({ method: "POST", url: `${url}/discard` })).statusCode).toBe(200);
    } finally { await api.close(); }
    const fresh = await application.enqueueAppend({ ownerUserId, campaignId }, generationRequestSchema.parse({
      action: "Open the observatory archive.", providerProfileId, idempotencyKey: randomUUID(),
      context: { budgetTokens: 16_000, compression: "full", recentTurns: 8 }
    }));
    ownedJobIds.push(fresh.id);
    expect(await runGenerationJob(pool, randomUUID(), 30, credentialSecret)).toBe(true);
    expect(await application.getJob({ ownerUserId, jobId: fresh.id })).toMatchObject({ status: "completed" });
    expect(completions).toHaveLength(calls + 1);
  }, 60_000);

  it("refuses a required selection without records before it is queued", async () => {
    const jobs = async () => (await pool.query("SELECT count(*)::int AS count FROM generation_jobs")).rows[0].count;
    const [before, callsBefore] = [await jobs(), completions.length];
    await expect(enqueue("required")).rejects.toMatchObject({ kind: "conflict", details: { reason: "required_response_schema_unverified", operation: "story" } });
    expect(await jobs()).toBe(before);
    expect(completions).toHaveLength(callsBefore);
  });

  it("stops a required selection whose records changed before it started, and leaves accepted and derived authority unchanged", async () => {
    const fixture = await enqueue("required", { verified: true });
    const before = await authoritySnapshot(fixture.campaignId);
    const callsBefore = completions.length;

    await expect(runGenerationJob(pool, `response-contract-required-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);

    const row = await pool.query<{ status: string; errorCode: string | null; orchestrationPrivate: Record<string, unknown>; attemptCount: number }>(
      `SELECT j.status,j.error_code AS "errorCode",j.orchestration_private AS "orchestrationPrivate",
              (SELECT count(*)::int FROM generation_attempts a WHERE a.generation_job_id=j.id) AS "attemptCount"
       FROM generation_jobs j WHERE j.id=$1`, [fixture.job.id]
    );
    expect(row.rows[0]).toMatchObject({ status: "recoverable", errorCode: "response_contract_identity_mismatch" });
    expect(row.rows[0]!.orchestrationPrivate.queuedResponsePolicy).toMatchObject({ policy: "required" });
    expect(row.rows[0]!.orchestrationPrivate.frozenResponseContracts).toBeUndefined();
    expect(row.rows[0]!.orchestrationPrivate.responseContractInvocations).toBeUndefined();
    expect(row.rows[0]!.attemptCount).toBe(0);
    expect(completions).toHaveLength(callsBefore);
    expect(await authoritySnapshot(fixture.campaignId)).toEqual(before);
  }, 60_000);

  it("reclaims a saved auto selection with a new lease and dispatches its one durable primary invocation only once", async () => {
    const fixture = await enqueue("auto");
    const repository = createPostgresGenerationExecutionRepository(pool);
    const workerId = `response-contract-selection-crash-a-${randomUUID()}`;
    const claim = await repository.claimNext({ workerId, leaseSeconds: 30 });
    expect(claim?.jobId).toBe(fixture.job.id);
    const providers = workerProviderGraph(pool, credentialSecret);
    const collaborators = createGenerationExecutionCollaborators(
      pool,
      createApiIllustrationApplication(pool, providers.illustration),
      apiMemoryApplication(pool, credentialSecret),
      providers.generation
    );
    let interrupted = false;
    const crashingRepository = {
      ...repository,
      async saveFrozenResponseContracts(
        scope: Parameters<NonNullable<typeof repository.saveFrozenResponseContracts>>[0],
        hash: Parameters<NonNullable<typeof repository.saveFrozenResponseContracts>>[1],
        frozen: Parameters<NonNullable<typeof repository.saveFrozenResponseContracts>>[2]
      ) {
        const saved = await repository.saveFrozenResponseContracts!(scope, hash, frozen);
        if (!interrupted && saved) {
          interrupted = true;
          await pool.query("UPDATE generation_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [fixture.job.id]);
          throw Object.assign(new Error("Injected termination after frozen response-contract selection"), { code: "generation_cancelled" });
        }
        return saved;
      }
    };
    const callsBefore = completions.length;
    await expect(createGenerationExecutor({ pool, repository: crashingRepository, collaborators })
      .execute({ claim: claim!, workerId, leaseSeconds: 30 })).resolves.toBe(true);
    expect(completions).toHaveLength(callsBefore);
    const crashed = await pool.query<{ attempts: number; orchestrationPrivate: Record<string, any> }>(
      "SELECT attempts,orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
    );
    const frozen = crashed.rows[0]!.orchestrationPrivate.frozenResponseContracts;
    expect(frozen).toMatchObject({ contracts: { "story:nonstream": { mode: "json_object" } } });

    await expect(runGenerationJob(pool, `response-contract-selection-crash-b-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);
    const reclaimed = await pool.query<{ attempts: number; status: string; resultTurnId: string | null; orchestrationPrivate: Record<string, any> }>(
      "SELECT attempts,status,result_turn_id AS \"resultTurnId\",orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
    );
    expect(reclaimed.rows[0]).toMatchObject({ status: "completed", resultTurnId: expect.any(String) });
    expect(reclaimed.rows[0]!.attempts).toBeGreaterThan(crashed.rows[0]!.attempts);
    expect(reclaimed.rows[0]!.orchestrationPrivate.frozenResponseContracts).toEqual(frozen);
    expect(reclaimed.rows[0]!.orchestrationPrivate.responseContractInvocations).toEqual([
      expect.objectContaining({ invocationKey: "story:nonstream", operation: "story_generation", status: "completed" })
    ]);
    expect(completions).toHaveLength(callsBefore + 1);
    await expect(runGenerationJob(pool, `response-contract-selection-crash-c-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(false);
    expect(completions).toHaveLength(callsBefore + 1);
  }, 60_000);

  it("gives an authorized review retry a new durable primary identity and one nonstream dispatch", async () => {
    const fixture = await enqueue("auto");
    invalidPrimary = true;
    const callsBefore = completions.length;
    try {
      await expect(runGenerationJob(pool, `response-contract-review-first-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);
      const review = await fixture.application.getReview({ ownerUserId, jobId: fixture.job.id });
      const before = await pool.query<{ orchestrationPrivate: Record<string, any> }>(
        "SELECT orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
      );
      expect(before.rows[0]!.orchestrationPrivate.responseContractInvocations).toEqual([
        expect.objectContaining({ invocationKey: "story:nonstream", operation: "story_generation", status: "completed" })
      ]);
      await fixture.application.decideReview({ ownerUserId, jobId: fixture.job.id }, {
        reviewId: review.reviewId, revision: review.revision, decision: "retry"
      });
      invalidPrimary = false;
      await expect(runGenerationJob(pool, `response-contract-review-retry-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);
      const after = await pool.query<{ status: string; orchestrationPrivate: Record<string, any> }>(
        "SELECT status,orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
      );
      expect(after.rows[0]?.status).toBe("completed");
      expect(after.rows[0]!.orchestrationPrivate.logicalAttempt.id).not.toBe(before.rows[0]!.orchestrationPrivate.logicalAttempt.id);
      expect(after.rows[0]!.orchestrationPrivate.responseContractInvocations).toEqual([
        expect.objectContaining({ invocationKey: "story:nonstream", operation: "story_generation", status: "completed" }),
        expect.objectContaining({ invocationKey: "story:nonstream", operation: "story_generation", status: "completed" })
      ]);
      expect(completions).toHaveLength(callsBefore + 2);
    } finally {
      invalidPrimary = false;
    }
  }, 60_000);

  it("runs a legacy job through the composed provider without inventing a response-contract envelope", async () => {
    const fixture = await enqueue("legacy");
    const callsBefore = completions.length;

    await expect(runGenerationJob(pool, `response-contract-legacy-${randomUUID()}`, 30, credentialSecret)).resolves.toBe(true);

    const row = await pool.query<{ status: string; orchestrationPrivate: Record<string, unknown>; resultTurnId: string | null }>(
      "SELECT status,result_turn_id AS \"resultTurnId\",orchestration_private AS \"orchestrationPrivate\" FROM generation_jobs WHERE id=$1", [fixture.job.id]
    );
    expect(row.rows[0]).toMatchObject({ status: "completed", resultTurnId: expect.any(String) });
    expect(row.rows[0]!.orchestrationPrivate.queuedResponsePolicy).toBeUndefined();
    expect(row.rows[0]!.orchestrationPrivate.frozenResponseContracts).toBeUndefined();
    expect(row.rows[0]!.orchestrationPrivate.responseContractInvocations).toBeUndefined();
    expect(completions).toHaveLength(callsBefore + 1);
  }, 60_000);
});
