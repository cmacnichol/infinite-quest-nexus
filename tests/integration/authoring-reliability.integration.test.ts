import { createServer, type Server } from "node:http";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RuntimeConfig } from "../../packages/database/src/config.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, type DatabasePool } from "../../packages/database/src/pool.js";
import { createPostgresPreparedTextAttemptRepository } from "../../packages/database/src/prepared-text-attempt-repository.js";
import { buildServer } from "../../services/api/src/server.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { createApiProviderApplicationComposition, createWorkerProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { createRuntimeAuthoringApplication, createRuntimeAuthoringWorkerApplication } from "../../services/runtime/src/authoring-composition.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { createProviderApplicationAdapter } from "../../services/api/src/provider-application-adapter.js";
import { createApiWorldCampaignApplication } from "../../services/runtime/src/world-campaign-composition.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";
import { createProvider } from "../helpers/provider-application-fixtures.js";
import { worldContentSchema, playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { sectionRefineRequest } from "../../packages/client-core/src/characters/section-refine.js";
import { apiErrorEnvelopeSchema } from "../../packages/contracts/src/http.js";
import { authoringSubmitSchema, type AuthoringJobView } from "../../packages/contracts/src/authoring.js";
import { sourceParagraphMap } from "../../packages/contracts/src/source-normalization.js";
import { serializeLegacyProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { renderSourceExtractionProviderRequest } from "../../services/runtime/src/source-authoring-adapter.js";
import { logger } from "../../packages/logger/src/index.js";
import { parseAuthoringFailure, stoppedJobText } from "../../apps/web-next/src/authoring-errors.js";
import fixture from "../fixtures/authoring/reliability.json" with { type: "json" };

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const content = worldContentSchema.parse({ world: { title: "Synthetic Glass Road" }, playableCharacters: [playableCharacterSchema.parse(fixture.character)] });
const prompt = "Create a synthetic traveler for the glass road.";
integration("authoring reliability API, runtime provider and PostgreSQL", () => {
  let pool: DatabasePool;
  let app: Awaited<ReturnType<typeof buildServer>>;
  let server: Server;
  let transport: ReturnType<typeof installIntegrationProviderTransport>;
  let providerId: string;
  let config: RuntimeConfig;
  let worldId: string;
  let campaignId: string;
  type Reply = string | ((request: { messages: { role: string; content: string }[] }) => string);
  /** A number is the HTTP status of a failed answer. */
  type NativeReply = Reply | number | (() => Promise<string | number>);
  let replies: NativeReply[] = [];
  let requests: unknown[] = [];
  let apiLogs: unknown[] = [];
  let nativeAccountingFixture = false;
  /** The HTTP status of the model list. */
  let modelListStatus = 200;
  let nativeRequests: unknown[] = [];
  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 5);
    await migrateDatabase(pool, resolve("database/migrations"));
    transport = installIntegrationProviderTransport();
    server = createServer((request, response) => {
      if (request.method === "GET" && request.url?.includes("/models")) {
        response.writeHead(modelListStatus, { "Content-Type": "application/json" });
        response.end(JSON.stringify(modelListStatus !== 200 ? { error: { message: `Synthetic failure ${fixture.sentinel}` } } : { data: [{ id: nativeAccountingFixture ? "native-model" : "synthetic-authoring", context_length: 16_384, supported_parameters: ["response_format", "structured_outputs"] }] }));
        return;
      }
      if (nativeAccountingFixture && request.method === "GET" && request.url?.includes("/presets/charged-terminal")) {
        response.writeHead(200, { "Content-Type": "application/json" });
        response.end(JSON.stringify({ data: { slug: "charged-terminal", name: "Charged terminal", status: "active",
          designated_version: { id: "charged-terminal-v1", version: 1, system_prompt: "Synthetic native prompt.", config: { model: "native-model" } } } }));
        return;
      }
      let body = "";
      request.setEncoding("utf8");
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        if (nativeAccountingFixture) {
          const parsed = JSON.parse(body);
          nativeRequests.push(parsed);
          const outline = parsed.response_format?.json_schema?.name === "infinite_quest_world_outline_v1", next = replies.shift();
          const planned = typeof next === "function" ? await next(parsed) : next;
          if (typeof planned === "number") {
            response.writeHead(planned, { "Content-Type": "application/json" });
            response.end(JSON.stringify({ error: { message: `Synthetic failure ${fixture.sentinel}` } }));
            return;
          }
          response.writeHead(200, { "Content-Type": "application/json" });
          if (planned !== undefined) {
            response.end(JSON.stringify({ id: crypto.randomUUID(), model: "native-model", choices: [{ message: { content: planned }, finish_reason: "stop" }] }));
            return;
          }
          response.end(JSON.stringify({ id: crypto.randomUUID(), model: outline ? "native-model" : "unapproved-model",
            choices: [{ message: { content: JSON.stringify(outline ? fixture.world : fixture.character) }, finish_reason: "stop" }],
            usage: outline ? { prompt_tokens: 5, cost: "0.1", currency: "USD" }
              : { completion_tokens: 7, cost: "0.2", currency: "EUR" } }));
          return;
        }
        const received = JSON.parse(body), next = replies.shift(), reply = typeof next === "function" ? await next(received) : next;
        requests.push(received);
        response.writeHead(reply === undefined ? 500 : 200, { "Content-Type": "application/json" });
        response.end(JSON.stringify(reply === undefined ? { error: { message: "Unexpected synthetic provider request" } } : { id: crypto.randomUUID(), choices: [{ message: { role: "assistant", content: reply }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Synthetic provider did not listen");
    config = {
      role: "all",
      host: "127.0.0.1",
      port: 8080,
      databaseUrl: databaseUrl!,
      databaseMaxConnections: 3,
      migrationDirectory: resolve("database/migrations"),
      migrationWaitSeconds: 10,
      allowMaintenanceMigrations: false,
      workerPollIntervalMs: 1000,
      workerLeaseSeconds: 60,
      workerGenerationConcurrency: 1,
      legacyWebRoot: resolve("apps/web/public"),
      nextWebRoot: resolve("apps/web-next"),
      assetStorageDriver: "filesystem",
      assetStorageRoot: resolve("local-data/assets"),
      archiveStorageRoot: resolve("local-data/archives"),
      archivePreviewTtlSeconds: 1_800,
      systemArchiveArtifactTtlSeconds: 86_400,
      campaignArchiveLimits: {
        maxCompressedBytes: 2_147_483_648,
        maxUncompressedBytes: 21_474_836_480,
        maxEntries: 100_000,
        maxExpansionRatio: 100,
        maxManifestBytes: 5_242_880,
        maxJsonEntryBytes: 1_073_741_824,
        maxOriginalImageBytes: 26_214_400
      },
      systemArchiveLimits: {
        maxCompressedBytes: 53_687_091_200,
        maxUncompressedBytes: 214_748_364_800,
        maxEntries: 1_000_000,
        maxExpansionRatio: 100,
        maxManifestBytes: 5_242_880,
        maxJsonEntryBytes: 1_073_741_824,
        maxOriginalImageBytes: 26_214_400
      },
      credentialEncryptionKey: "provider-route-test-key-32-bytes",
      security: {
        corsAllowedOrigins: [],
        providerNetworkAllowlist: ["localhost", "127.0.0.0/8", "::1/128"],
        cspImageAllowedOrigins: [],
        apiDefaultBodyLimitBytes: 1_048_576,
        apiImportBodyLimitBytes: 16_777_216,
        apiAssetBodyLimitBytes: 33_554_432,
        apiRateLimitWindowSeconds: 60,
        apiRateLimitProviderRequests: 10,
        apiRateLimitGenerationRequests: 12,
        apiRateLimitImportRequests: 4,
        apiConcurrencyProviderRequests: 2,
        apiConcurrencyImportRequests: 1,
        trustProxyHops: 0
      }
    };
    const graph = createApiProviderApplicationComposition(pool, { credentialSecret: config.credentialEncryptionKey, transport });
    app = await buildServer(inertStorageServerOptions({ config, pool, providers: createProviderApplicationAdapter(graph), worldCampaign: createApiWorldCampaignApplication(pool, graph) }));
    app.addHook("onRequest", async (request) => {
      vi.spyOn(request.log, "error").mockImplementation((...args: unknown[]) => { apiLogs.push(args); });
    });
    const provider = await createProvider(pool, { name: "Synthetic reliability provider", providerType: "openai_compatible", providerRole: "text", baseUrl: `http://127.0.0.1:${address.port}/v1`, defaultModel: "synthetic-authoring", contextWindowTokens: 32768, maxOutputTokens: 4096, temperature: 0, enabled: true, isDefault: true, configuration: {} }, config.credentialEncryptionKey);
    providerId = provider.id;
    const created = await app.inject({ method: "POST", url: "/api/v1/worlds", payload: { title: "Synthetic existing world", content } });
    expect(created.statusCode).toBe(201);
    worldId = created.json().id;
    const published = await app.inject({ method: "POST", url: `/api/v1/worlds/${worldId}/publish`, payload: { expectedRevision: 1 } });
    expect(published.statusCode).toBe(201);
    const campaign = await app.inject({ method: "POST", url: "/api/v1/campaigns", payload: { title: "Synthetic profile revision guard", worldVersionId: published.json().worldVersionId, selectedCharacterId: fixture.character.id } });
    expect(campaign.statusCode).toBe(201);
    campaignId = campaign.json().id;
  });
  beforeEach(async () => {
    replies = []; requests = []; apiLogs = []; nativeRequests = []; nativeAccountingFixture = false; modelListStatus = 200;
    await pool.query("UPDATE provider_profiles SET enabled = true, is_default = true WHERE id = $1", [providerId]);
  });
  afterAll(async () => { await app?.close(); await transport?.close(); if (server) await new Promise<void>((done) => server.close(() => done())); await pool?.end(); });
  async function snapshot() {
    const worlds = await pool.query("SELECT id, title, updated_at FROM worlds ORDER BY id");
    const drafts = await pool.query("SELECT world_id, revision, content FROM world_drafts ORDER BY world_id");
    const profiles = await pool.query("SELECT campaign_id, character_profile_revision, character_profile FROM campaign_starting_profiles ORDER BY campaign_id");
    const versions = await pool.query("SELECT * FROM world_versions ORDER BY id");
    return { worlds: worlds.rows, drafts: drafts.rows, profiles: profiles.rows, versions: versions.rows };
  }
  it("repairs malformed standalone output through HTTP and returns 200 without saving, then saves explicitly", async () => {
    replies = [fixture.malformed, JSON.stringify(fixture.character)];
    const before = await snapshot();
    const response = await app.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/generate-preview", payload: { content, prompt } });
    expect(response.statusCode).toBe(200);
    expect(response.json().character.name).toBe(fixture.character.name);
    expect(requests).toHaveLength(2);
    expect(await snapshot()).toEqual(before);
    const saved = await app.inject({ method: "PUT", url: `/api/v1/worlds/${worldId}/draft`, payload: { expectedRevision: 1, content: { ...content, playableCharacters: [response.json().character] } } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().revision).toBe(2);
    expect((await snapshot()).drafts[0].revision).toBe(2);
  });
  describe("plain JSON authoring with native plans enabled", () => {
    const profile = (policy: string, extra: Record<string, unknown> = {}) => pool.query("UPDATE provider_profiles SET configuration = $2 WHERE id = $1", [providerId, {
      textResponseFormatPolicy: policy, chatCompletions: { preset: "modern", streamUsageOption: true }, ...extra
    }]);
    /** Saved request overrides, and what they look like in a request. The Modern preset sends a temperature only with `sampling`. */
    const overrides = { chatCompletions: { preset: "modern", streamUsageOption: true, sampling: true }, textExecutionOverrides: { parameters: { temperature: 0.15, max_tokens: 1500 } } }, overridden = { temperature: 0.15, max_completion_tokens: 1500 };
    const options = () => ({ credentialSecret: config.credentialEncryptionKey, transport, nativeTextExecutionPlanAdmission: true });
    afterAll(async () => { await pool.query("UPDATE provider_profiles SET configuration = '{}' WHERE id = $1", [providerId]); });

    it.each(["auto", "legacy"])("generates a supporting character preview using %s without saving", async policy => {
      await profile(policy);
      const graph = createApiProviderApplicationComposition(pool, options());
      const preview = await buildServer(inertStorageServerOptions({ pool, config, providers: createProviderApplicationAdapter(graph),
        worldCampaign: createApiWorldCampaignApplication(pool, graph) }));
      try {
        const before = await snapshot();
        replies = [fixture.malformed, JSON.stringify(fixture.character)];
        const response = await preview.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/generate-preview",
          payload: { content, prompt, campaignUse: "supporting", progressKey: crypto.randomUUID() } });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json().character).toMatchObject({ name: fixture.character.name, campaignUse: "supporting" });
        expect(requests).toHaveLength(2);
        for (const request of requests) expect(request).toMatchObject({ response_format: { type: "json_object" } });
        expect(await snapshot()).toEqual(before);
      } finally { await preview.close(); }
    });

    it("blocks an unverified required schema before dispatch", async () => {
      await profile("required");
      const application = createApiWorldCampaignApplication(pool, createApiProviderApplicationComposition(pool, options()));
      await expect(application.generatePlayableCharacterPreview({ ownerUserId: await initialOwnerId(pool) }, {
        content, prompt, campaignUse: "supporting"
      })).rejects.toMatchObject({ code: "response_contract_unverified" });
      expect(requests).toHaveLength(0);
    });

    const organized = { candidate: { story: { role: "road guide" } }, evidence: [{ path: "story.role", source: "legacyGuidance", quote: "road guide" }], unassignedText: [], conflicts: [], warnings: [] };
    const worldReplies = () => [JSON.stringify(fixture.world), ...fixture.world.character_seeds.map((seed) => JSON.stringify({ ...fixture.character, id: seed.id, name: seed.name }))];
    const work = {
      world: () => ({ url: "/api/v1/worlds/generate-preview", payload: { prompt }, answers: worldReplies() }),
      cast: () => ({ url: "/api/v1/worlds/playable-characters/suggest-cast-preview", payload: { content, count: 3 }, answers: [JSON.stringify({ seeds: [{ name: "Tamsin Reed", role: "Keeper", concept: "Keeps the lamps." }] })] }),
      organizer: () => ({ url: `/api/v1/worlds/${worldId}/draft/playable-characters/organize`, payload: { expectedRevision: 0, character: { id: fixture.character.id, name: fixture.character.name, characterText: "A road guide." } }, answers: [JSON.stringify(organized)] })
    };
    async function send(task: keyof typeof work) {
      const graph = createApiProviderApplicationComposition(pool, options()), { url, payload, answers } = work[task]();
      const server = await buildServer(inertStorageServerOptions({ pool, config, providers: createProviderApplicationAdapter(graph), worldCampaign: createApiWorldCampaignApplication(pool, graph) }));
      try {
        replies = answers;
        const expectedRevision = (await snapshot()).drafts[0].revision;
        return { calls: answers.length, response: await server.inject({ method: "POST", url, payload: "expectedRevision" in payload ? { ...payload, expectedRevision } : payload }) };
      } finally { await server.close(); }
    }

    it.each(["world", "cast", "organizer"] as const)("sends the %s request as plain JSON for an unverified model, and refuses it when a schema is required", async task => {
      for (const policy of ["auto", "legacy"]) {
        await profile(policy); requests = [];
        const { response, calls } = await send(task);
        expect(response.statusCode, response.body).toBe(200); expect(requests).toHaveLength(calls);
        for (const request of requests) expect(request).toMatchObject({ response_format: { type: "json_object" } });
      }
      await profile("required"); requests = [];
      const { response } = await send(task);
      expect(response.statusCode, response.body).toBe(422); expect(requests).toHaveLength(0);
      expect(response.json()).toMatchObject({ code: "response_contract_unverified", message: expect.stringContaining("Structured output") });
    });

    it.each(["world", "cast", "organizer"] as const)("keeps the saved request overrides in the plain JSON of the %s request", async task => {
      await profile("legacy", overrides); requests = [];
      const { response, calls } = await send(task);
      expect(response.statusCode, response.body).toBe(200); expect(requests).toHaveLength(calls);
      for (const request of requests) expect(request).toMatchObject({ response_format: { type: "json_object" }, ...overridden });
    });

    it.each([["auto", {}, {}], ["legacy", {}, {}], ["legacy", overrides, overridden]])("finishes a queued world proposal using %s, and keeps its choice with the overrides %j", async (policy, extra, sent) => {
      await profile(policy, extra);
      const scope = { ownerUserId: await initialOwnerId(pool) };
      const api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
      const job = await api.submit(scope, { kind: "world_concept", idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" }, prompt });
      const graph = createWorkerProviderApplicationComposition(pool, options());
      const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: graph.worldGeneration, nativePresetPlansEnabled: true, sha256 });
      // A queued world gives its characters ids of its own, so each answer takes the seed from its request.
      replies = [JSON.stringify(fixture.world), ...fixture.world.character_seeds.map((): Reply => ({ messages }) => {
        const { seed } = JSON.parse(messages.at(-1)!.content); return JSON.stringify({ ...fixture.character, id: seed.id, name: seed.name });
      })];
      for (let turn = 0; turn < 6 && (await api.get(scope, job.id))?.status !== "awaiting_review"; turn++) await worker.runNext({ workerId: "world-test", leaseSeconds: 60 });
      expect(await api.get(scope, job.id)).toMatchObject({ status: "awaiting_review" });
      expect(requests).toHaveLength(1 + fixture.world.character_seeds.length);
      for (const request of requests) expect(request).toMatchObject({ response_format: { type: "json_object" }, ...sent });
      const saved = (await pool.query("SELECT execution_snapshot AS value FROM authoring_jobs WHERE id = $1", [job.id])).rows[0].value;
      expect(saved.protocols.characterResponse).toBe("compatible-json-v1"); expect(saved).not.toHaveProperty("version");
      // An open job counts against the limit of its owner, and would refuse the jobs of later tests.
      await pool.query("DELETE FROM authoring_jobs WHERE id = $1", [job.id]);
    });

    it.each([
      ["world_concept", "world", () => ({ prompt })],
      ["character", "character", () => ({ prompt, content })],
      ["story_source", "source", () => ({ name: "chapter.txt", text: "Iris wears a blue coat.", mode: "faithful", boundaryParagraphId: "paragraph:0", instructions: "" })]
    ] as const)("stops a queued %s job that needs a verified model, names the setting, and goes on after the change", async (kind, stage, request) => {
      await profile("required");
      const scope = { ownerUserId: await initialOwnerId(pool) };
      const api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
      const { id } = await api.submit(scope, authoringSubmitSchema.parse({ kind, idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" }, ...request() }));
      const read = async () => (await api.get(scope, id))!;
      const graph = createWorkerProviderApplicationComposition(pool, options());
      const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: graph.worldGeneration, nativePresetPlansEnabled: true, sha256 });
      const run = () => worker.runNext({ workerId: "unverified-test", leaseSeconds: 60 });

      expect(await run()).toBe(false);
      const stopped = await read();
      expect(stopped).toMatchObject({ status: "recoverable", stages: [{ status: "recoverable", attemptCount: 1, failure: { stage, retryable: true, issues: [{ code: "model_unverified" }] } }] });
      expect(stoppedJobText(stopped)).toContain("Structured output");
      // An API or a page from before this reason refuses the whole list of proposals for one code that it does not know.
      expect(stopped.stages[0]!.failure!.code).toBe("authoring_provider_unavailable");
      expect((await api.list(scope)).jobs.find((job) => job.id === id)).toMatchObject({ status: "recoverable" });
      // It waits for the player now, and does not come back when a lease ends.
      expect(await run()).toBe(false);
      expect(await read()).toEqual(stopped);

      // Retry alone does not help. After the change it does.
      await api.retry(scope, id, stopped.stages[0]!.id, stopped.revision);
      expect(stoppedJobText(await read())).toBeNull();
      await run();
      const again = await read(), current = again.stages.find((entry) => entry.generation === 2)!;
      expect(current).toMatchObject({ status: "recoverable", failure: { issues: [{ code: "model_unverified" }] } });
      expect(requests).toHaveLength(0);

      await profile("auto");
      await api.retry(scope, id, current.id, again.revision);
      replies = [JSON.stringify(kind === "character" ? fixture.character : fixture.world)];
      expect(await run()).toBe(true);
      const resumed = await read();
      expect(resumed.stages.find((entry) => entry.generation === 3)).toMatchObject({ status: "validated" });
      expect(stoppedJobText(resumed)).toBeNull();
      // A story import plans its parts before it asks the model.
      expect(requests).toMatchObject(kind === "story_source" ? [] : [{ response_format: { type: "json_object" } }]);
      await api.cancel(scope, id, resumed.revision);
    });

    it.each([401, 500])("stops a queued job at once when the model list that it needs answers %i, and goes on when it can be read", async (status) => {
      await profile("required"); modelListStatus = status;
      const scope = { ownerUserId: await initialOwnerId(pool) };
      const api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
      const { id } = await api.submit(scope, { kind: "world_concept", idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" }, prompt });
      const read = async () => (await api.get(scope, id))!;
      const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: createWorkerProviderApplicationComposition(pool, options()).worldGeneration, nativePresetPlansEnabled: true, sha256 });
      const run = () => worker.runNext({ workerId: "unread-list-test", leaseSeconds: 60 });

      expect(await run()).toBe(false);
      const stopped = await read();
      expect(stopped).toMatchObject({ status: "recoverable", stages: [{ status: "recoverable", attemptCount: 1, failure: { code: "authoring_provider_unavailable", stage: "world", retryable: true, issues: [] } }] });
      expect(stoppedJobText(stopped)).toContain("Check it in Settings");
      expect(JSON.stringify(stopped)).not.toContain(fixture.sentinel);
      expect(requests).toHaveLength(0);
      // It waits for the player now, and does not come back when a lease ends.
      expect(await run()).toBe(false);
      expect(await read()).toEqual(stopped);

      // With the list, the job gets as far as the reason that the player can act on.
      modelListStatus = 200;
      await api.retry(scope, id, stopped.stages[0]!.id, stopped.revision);
      await run();
      expect((await read()).stages.find((entry) => entry.generation === 2)).toMatchObject({ status: "recoverable", failure: { issues: [{ code: "model_unverified" }] } });
      // An open job counts against the limit of its owner, and would refuse the jobs of later tests.
      await pool.query("DELETE FROM authoring_jobs WHERE id = $1", [id]);
    });

    describe("a story import that does not fit the text model", () => {
      /** What planning may use: 80 percent of the 16,384 tokens that the model reports, less the output. It counts bytes. */
      const roomFor = (bytes: number) => pool.query("UPDATE provider_profiles SET max_output_tokens = $2 WHERE id = $1", [providerId, Math.floor(16_384 * 0.8) - bytes]);
      afterAll(async () => { await pool.query("UPDATE provider_profiles SET max_output_tokens = 4096 WHERE id = $1", [providerId]); });

      async function submitted(text: string) {
        await profile("auto");
        const scope = { ownerUserId: await initialOwnerId(pool) };
        const api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
        const { id } = await api.submit(scope, authoringSubmitSchema.parse({ kind: "story_source", idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" },
          name: "chapter.txt", text, mode: "faithful", boundaryParagraphId: sourceParagraphMap(text).at(-1)!.id, instructions: "" }));
        const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: createWorkerProviderApplicationComposition(pool, options()).worldGeneration, nativePresetPlansEnabled: true, sha256 });
        const read = async () => { const job = (await api.get(scope, id))!; if (job.kind !== "story_source") throw new Error("Expected a story import."); return job; };
        return { api, scope, id, read, run: () => worker.runNext({ workerId: "source-budget-test", leaseSeconds: 60 }) };
      }

      const paragraph = "The keeper walked the long road to the harbor and counted every lamp on the way.";
      const instructions = serializeLegacyProviderRequest({ providerType: "openai_compatible", model: "synthetic-authoring", maxOutputTokens: 4096, temperature: 0 },
        renderSourceExtractionProviderRequest({ instructions: "", sourceText: "", sourceRange: { start: 0, end: 0 }, paragraphSpans: [], mode: "faithful", repair: true, issues: [] })).body.length;
      it.each([
        ["no room for a story", paragraph, 0, "authoring_context_exceeded", "does not have enough room for a story import"],
        ["room for less than a 200th of the story", Array.from({ length: 800 }, () => paragraph).join("\n\n"), instructions + 350, "source_requires_larger_context", "needs more parts than one import can have"]
      ])("ends the job at the first try with the reason, and asks no model: %s", async (_name, text, room, code, reason) => {
        await roomFor(room);
        const { api, scope, id, read, run } = await submitted(text);
        expect(await run()).toBe(false);
        const stopped = await read();
        expect(stopped).toMatchObject({ status: "failed", stages: [{ key: "source:plan", status: "failed", attemptCount: 1, failure: { code, stage: "source", retryable: false } }] });
        expect(stoppedJobText(stopped)).toContain(reason);
        expect((await api.list(scope)).jobs.find((job) => job.id === id)).toMatchObject({ status: "failed" });
        // Nothing is left to claim, so it does not come back when a lease ends.
        expect(await run()).toBe(false);
        expect(await read()).toEqual(stopped);
        expect(requests).toHaveLength(0);
      });

      it("keeps the reviewed facts when they are too long for the world draft, and goes on with fewer", async () => {
        await roomFor(9_000);
        const { api, scope, id, read, run } = await submitted(paragraph);
        replies = [({ messages }) => {
          const { chunk } = JSON.parse(messages.at(-1)!.content), citations = [{ evidenceId: chunk.paragraphSpans[0].evidenceId }];
          return JSON.stringify({ facts: Array.from({ length: 60 }, (_, index) => ({ category: "rule", subject: `Lamp ${index}`, predicate: "rule", value: `Lamp ${index} is counted. ${paragraph}`, provenance: "stated", citations })) });
        }];
        expect([await run(), await run()]).toEqual([true, true]);
        const facts = (await read()).source!.facts.map((fact) => fact.id);
        expect(facts).toHaveLength(60); expect(requests).toHaveLength(1);

        const draft = async (acceptedFactIds: string[]) => {
          const reviewed = await api.reviewSourceFacts(scope, id, { expectedRevision: (await read()).revision, acceptedFactIds,
            rejectedFactIds: facts.filter((fact) => !acceptedFactIds.includes(fact)), uncertainFactIds: [], selectedCharacterFactIds: [], characterIdentityGroups: [], manualFacts: [] });
          expect(stoppedJobText(reviewed)).toBeNull();
          await api.startSourceSynthesis(scope, id, reviewed.revision);
          return run();
        };
        expect(await draft(facts)).toBe(false);
        const stopped = await read();
        expect(stopped).toMatchObject({ status: "recoverable", source: { extractionComplete: true } });
        expect(stopped.stages.find(({ key }) => key === "source:synthesis")).toMatchObject({ status: "recoverable", attemptCount: 1, failure: { code: "authoring_context_exceeded", stage: "source" } });
        expect(stoppedJobText(stopped)).toContain("Accept fewer facts");
        expect(requests).toHaveLength(1);

        replies = [JSON.stringify({ fields: [], characterFields: [] })];
        expect(await draft(facts.slice(0, 5))).toBe(true);
        expect(await read()).toMatchObject({ status: "awaiting_review" }); expect(requests).toHaveLength(2);
      });
    });

    it("keeps an unverified Auto playable character proposal reviewable without changing the draft", async () => {
      await profile("auto");
      const scope = { ownerUserId: await initialOwnerId(pool) };
      const before = await snapshot();
      const api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
      const job = await api.submit(scope, { kind: "character", idempotencyKey: crypto.randomUUID(),
        target: { kind: "world_draft", worldId, expectedRevision: before.drafts[0].revision }, content, prompt });
      const graph = createWorkerProviderApplicationComposition(pool, options());
      const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: graph.worldGeneration, nativePresetPlansEnabled: true, sha256 });
      replies = [JSON.stringify(fixture.character)];
      await worker.runNext({ workerId: "character-test", leaseSeconds: 60 });
      expect(await api.get(scope, job.id)).toMatchObject({ status: "awaiting_review" });
      expect(requests).toMatchObject([{ response_format: { type: "json_object" } }]);
      expect(await snapshot()).toEqual(before);
    });
  });
  it("sends unsaved existing and new section candidates to the provider without saving", async () => {
    const before = await snapshot();
    for (const mode of ["existing", "new"] as const) {
      const candidate = structuredClone(content.playableCharacters[0]!);
      if (mode === "new") candidate.id = "unsaved-new";
      candidate.profile!.story.role = `Unsaved ${mode} navigator`;
      replies = [JSON.stringify(fixture.character)]; requests = [];
      const payload = sectionRefineRequest(content, candidate, "story", `Make ${mode} brave`, `refine-${mode}`);
      const response = await app.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/generate-preview", payload });
      expect(response.statusCode).toBe(200);
      const sent = JSON.stringify(requests);
      expect(sent).toContain(`Unsaved ${mode} navigator`); expect(sent).toContain(`Make ${mode} brave`);
    }
    expect(await snapshot()).toEqual(before);
  });
  it("repairs world output and preserves the legacy preview shape without persistence", async () => {
    replies = [fixture.malformed, JSON.stringify(fixture.world), ...fixture.world.character_seeds.map((seed) => JSON.stringify({ ...fixture.character, id: seed.id, name: seed.name }))];
    const before = await snapshot();
    const response = await app.inject({ method: "POST", url: "/api/v1/worlds/generate-preview", payload: { prompt } });
    expect(response.statusCode).toBe(200);
    expect(response.json().content.world.title).toBe(fixture.world.title);
    expect(response.json().content.playableCharacters).toHaveLength(3);
    expect(requests).toHaveLength(5);
    expect(await snapshot()).toEqual(before);
  });
  it("reports charged native attempts across successful outline and terminal seed in the actual preview error", async () => {
    const marker = `PRIVATE_CHARGED_${crypto.randomUUID()}`;
    const ownerUserId = await initialOwnerId(pool);
    const provider = await createProvider(pool, {
      name: `task-accounting-charged-${crypto.randomUUID()}`, providerType: "openrouter", providerRole: "text",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, defaultModel: "@preset/charged-terminal",
      textSelection: { kind: "openrouter_preset", slug: "charged-terminal" }, contextWindowTokens: 16_384,
      maxOutputTokens: 2_048, temperature: 0.2, enabled: true, isDefault: true, configuration: {}, apiKey: "test"
    }, config.credentialEncryptionKey);
    const nativeConfig = { ...config, nativeTextExecutionPlanAdmission: true };
    const graph = createApiProviderApplicationComposition(pool, {
      credentialSecret: config.credentialEncryptionKey, transport, nativeTextExecutionPlanAdmission: true
    });
    const openNativeApp = (worldGenerationGraph: typeof graph) => buildServer(inertStorageServerOptions({
      config: nativeConfig, pool, providers: createProviderApplicationAdapter(worldGenerationGraph),
      worldCampaign: createApiWorldCampaignApplication(pool, worldGenerationGraph)
    }));
    nativeAccountingFixture = true;
    try {
      const before = await snapshot();
      const nativeApp = await openNativeApp(graph);
      let first;
      try {
        first = await nativeApp.inject({ method: "POST", url: "/api/v1/worlds/generate-preview", payload: { prompt: marker } });
      } finally { await nativeApp.close(); }
      expect(first.statusCode).toBe(500);
      const firstError = apiErrorEnvelopeSchema.parse(first.json());
      expect(firstError.error).toBe("Internal server error");
      expect(firstError.details).toEqual({});
      expect(firstError.physicalAccounting).toEqual({
        attemptCount: 2, completedCount: 2,
        observedUsage: { inputTokens: 5, outputTokens: 7, totalTokens: null },
        usageCoverage: { inputTokens: 1, outputTokens: 1, totalTokens: 0 },
        reportedCosts: [{ amount: "0.2", currency: "EUR" }, { amount: "0.1", currency: "USD" }]
      });
      expect(nativeRequests).toHaveLength(2);
      expect(first.body).not.toContain(marker);
      expect(first.body).not.toContain("Synthetic native prompt.");
      expect(first.body).not.toContain("unapproved-model");
      expect(await snapshot()).toEqual(before);
      const scopes = await pool.query<{ request_scope_id: string }>(
        `SELECT DISTINCT logical_reservation->>'requestScopeId' AS request_scope_id
           FROM prepared_text_physical_attempts
          WHERE logical_kind='direct' AND request_body LIKE $1`, [`%${marker}%`]
      );
      expect(scopes.rows).toHaveLength(1);
      const attempts = await pool.query<{ outcome: string; usage: unknown; reported_cost: unknown }>(
        `SELECT outcome, usage, reported_cost FROM prepared_text_physical_attempts
          WHERE owner_user_id=$1 AND logical_kind='direct' AND logical_reservation->>'requestScopeId'=$2 ORDER BY id`,
        [ownerUserId, scopes.rows[0]!.request_scope_id]
      );
      expect(attempts.rows.map((row) => row.outcome).sort()).toEqual(["failed", "succeeded"]);
      expect(attempts.rows).toHaveLength(2);
      const accounting = createPostgresPreparedTextAttemptRepository(pool);
      const accountScope = { kind: "job", ownerUserId, logicalKind: "direct", scopeId: scopes.rows[0]!.request_scope_id } as const;
      expect(await accounting.summarize(accountScope)).toEqual(firstError.physicalAccounting);
      expect(await accounting.summarize(accountScope)).toEqual(firstError.physicalAccounting);
      expect((await accounting.summarize({ ...accountScope, ownerUserId: crypto.randomUUID() })).attemptCount).toBe(0);

      const preparedExecutor = graph.worldGeneration.authoringTextPlans?.preparedExecutor;
      if (!preparedExecutor?.summarize) throw new Error("Prepared summary fixture unavailable");
      const originalSummarize = preparedExecutor.summarize;
      const faultGraph = { ...graph, worldGeneration: { ...graph.worldGeneration,
        authoringTextPlans: { ...graph.worldGeneration.authoringTextPlans!, preparedExecutor: {
          ...preparedExecutor,
          summarize: (scope: Parameters<typeof originalSummarize>[0]) => scope.kind === "job"
            ? Promise.reject(new Error("summary read unavailable")) : originalSummarize(scope)
        } }
      } };
      const faultApp = await openNativeApp(faultGraph);
      let second;
      try {
        second = await faultApp.inject({ method: "POST", url: "/api/v1/worlds/generate-preview", payload: { prompt: marker } });
      } finally { await faultApp.close(); }
      expect(second.statusCode).toBe(first.statusCode);
      const secondError = apiErrorEnvelopeSchema.parse(second.json());
      expect(secondError.error).toBe(firstError.error);
      expect(secondError.code).toBe(firstError.code);
      expect(secondError.message).toBe(firstError.message);
      expect(secondError.details).toEqual(firstError.details);
      expect(secondError.physicalAccounting).toBeUndefined();
      expect(nativeRequests).toHaveLength(4);
      expect(await snapshot()).toEqual(before);
    } finally {
      nativeAccountingFixture = false;
      await pool.query("DELETE FROM provider_profiles WHERE id=$1", [provider.id]);
    }
  });
  describe("a queued job that stops with native text plans", () => {
    let nativeId: string, jobIds: string[] = [];
    beforeEach(async () => {
      nativeAccountingFixture = true; jobIds = [];
      nativeId = (await createProvider(pool, { name: `native-budget-${crypto.randomUUID()}`, providerType: "openrouter", providerRole: "text", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
        defaultModel: "@preset/charged-terminal", textSelection: { kind: "openrouter_preset", slug: "charged-terminal" }, contextWindowTokens: 16_384, maxOutputTokens: 2_048, temperature: 0.2, enabled: true, isDefault: true, configuration: {}, apiKey: "test" }, config.credentialEncryptionKey)).id;
    });
    // A job that is left open counts against the limit of its owner, and would refuse the job of the next test.
    afterEach(async () => {
      await pool.query("DELETE FROM authoring_jobs WHERE id = ANY($1::uuid[])", [jobIds]);
      await pool.query("DELETE FROM provider_profiles WHERE id = $1", [nativeId]);
    });
    const long = "The keeper walked the long road to the harbor and counted every lamp on the way. ".repeat(1_100);

    /** What a test compares. The whole job also holds the long text, which would bury the reason of a failure. */
    const summary = (job: AuthoringJobView) => ({ status: job.status, revision: job.revision, stages: job.stages.map(({ key, status, generation, attemptCount, failure }) => ({ key, status, generation, attemptCount, failure })) });

    async function submitted(request: object) {
      const scope = { ownerUserId: await initialOwnerId(pool) }, api = createRuntimeAuthoringApplication(pool, sha256, { nativePresetPlansEnabled: true });
      const { id } = await api.submit(scope, authoringSubmitSchema.parse({ idempotencyKey: crypto.randomUUID(), target: { kind: "new_world" }, ...request }));
      jobIds.push(id);
      const graph = createWorkerProviderApplicationComposition(pool, { credentialSecret: config.credentialEncryptionKey, transport, nativeTextExecutionPlanAdmission: true });
      const worker = createRuntimeAuthoringWorkerApplication({ pool, providers: graph.worldGeneration, nativePresetPlansEnabled: true, sha256 });
      return { api, scope, id, read: async () => (await api.get(scope, id))!, run: () => worker.runNext({ workerId: "native-budget-test", leaseSeconds: 60 }) };
    }

    it.each([
      ["world_concept", "world", { prompt: long }, "shorter text"],
      ["character", "character", { prompt: long, content }, "the details of the world are together too long"]
    ] as const)("ends a %s job at the first try with the reason, and asks no model", async (kind, stage, request, reason) => {
      const { api, scope, id, read, run } = await submitted({ kind, ...request });
      expect(await run()).toBe(false);
      const stopped = await read();
      expect(summary(stopped)).toMatchObject({ status: "failed", stages: [{ status: "failed", attemptCount: 1, failure: { code: "authoring_context_exceeded", stage, retryable: false } }] });
      expect(stoppedJobText(stopped)).toContain(reason);
      expect((await api.list(scope)).jobs.find((job) => job.id === id)?.status).toBe("failed");
      // Nothing is left to claim, so it does not come back when a lease ends.
      expect(await run()).toBe(false);
      expect(summary(await read())).toEqual(summary(stopped));
      expect(nativeRequests).toHaveLength(0);
      expect((await pool.query("SELECT execution_snapshot->>'version' AS version FROM authoring_jobs WHERE id = $1", [id])).rows).toEqual([{ version: "3" }]);
      expect((await pool.query("SELECT 1 FROM prepared_text_physical_attempts WHERE logical_reservation->>'jobId' = $1", [id])).rows).toEqual([]);
    });

    it("keeps the finished world when it is too long for the requests for its characters", async () => {
      const { api, scope, id, read, run } = await submitted({ kind: "world_concept", prompt });
      replies = [JSON.stringify({ ...fixture.world, backgroundStory: long.trim() })];
      expect(await run()).toBe(true);
      expect(await run()).toBe(false);
      const stopped = await read(), characters = ({ stages }: typeof stopped) => stages.filter(({ key }) => key.startsWith("character:"));
      const keptWorld = (job: typeof stopped) => worldContentSchema.parse(job.result).world;
      expect(stopped.status).toBe("recoverable");
      expect(keptWorld(stopped).title).toBe(fixture.world.title);
      expect(keptWorld(stopped).backgroundStory === long.trim()).toBe(true);
      expect(characters(stopped).filter(({ status }) => status === "failed")).toMatchObject([{ attemptCount: 1, failure: { code: "authoring_context_exceeded", stage: "character", retryable: false } }]);
      expect(stoppedJobText(stopped)).toMatch(/generated world is too long.*choose Review available results/u);
      expect(await run()).toBe(false);
      expect(summary(await read())).toEqual(summary(stopped));

      // Retry lets the other characters run too. The world stays, whatever they do.
      await api.retry(scope, id, characters(stopped).find(({ status }) => status === "failed")!.id, stopped.revision);
      expect(await run()).toBe(false);
      const again = await read();
      expect(again.status).toBe("recoverable");
      expect(keptWorld(again).title).toBe(fixture.world.title);
      expect(characters(again).filter(({ status, generation }) => status === "failed" && generation === 1)).toHaveLength(2);
      expect(nativeRequests).toHaveLength(1);

      const world = again.stages.find(({ key }) => key === "world")!;
      const { canApply, reviewedStageIds } = (await api.review(scope, id, { expectedRevision: again.revision, content: worldContentSchema.parse(again.result), selectedStageIds: [world.id] }))!;
      expect({ canApply, reviewedStageIds }).toEqual({ canApply: true, reviewedStageIds: [world.id] });
    });

    const noAnswer = () => new Promise<never>(() => undefined);
    it.each([
      ["refuses the request", 400, "failed", { code: "authoring_provider_rejected", retryable: false }, "refused the request"],
      ["has reached its rate limit", 429, "recoverable", { code: "authoring_provider_unavailable", retryable: true }, "was not available"],
      ["is not available", 503, "recoverable", { code: "authoring_provider_unavailable", retryable: true }, "was not available"],
      ["does not answer in time", noAnswer, "recoverable", { code: "authoring_provider_timeout", retryable: true }, "took too long to answer"],
      ["answers with a model outside the route", undefined, "recoverable", { code: "invalid_authoring_output", retryable: true, issues: [{ code: "model_mismatch" }] }, "came from another model"]
    ] as const)("stores the reason at the first try when the provider %s", async (_name, reply, status, failure, text) => {
      if (reply === noAnswer) await pool.query("UPDATE provider_profiles SET request_timeout_ms = 5000 WHERE id = $1", [nativeId]);
      replies = reply === undefined ? [] : [reply];
      const { api, scope, id, read, run } = await submitted({ kind: "character", prompt, content });
      expect(await run()).toBe(false);
      const stopped = await read();
      expect(summary(stopped)).toMatchObject({ status, stages: [{ status, attemptCount: 1, failure: { stage: "character", ...failure } }] });
      expect(stoppedJobText(stopped)).toContain(text);
      expect(JSON.stringify(stopped)).not.toContain(fixture.sentinel);
      expect((await api.list(scope)).jobs.find((job) => job.id === id)?.status).toBe(status);
      // Nothing is left to claim, so it does not come back when a lease ends.
      expect(await run()).toBe(false);
      expect(summary(await read())).toEqual(summary(stopped));
      expect(nativeRequests).toHaveLength(1);
      if (status === "failed") return;

      await api.retry(scope, id, stopped.stages[0]!.id, stopped.revision);
      replies = [JSON.stringify(fixture.character)];
      expect(await run()).toBe(true);
      expect(await read()).toMatchObject({ status: "awaiting_review" });
    });

    it.each([[400, "authoring_provider_rejected"], [503, "authoring_provider_unavailable"]] as const)("keeps the finished world when a request for a character ends with HTTP %s", async (reply, code) => {
      const { api, scope, id, read, run } = await submitted({ kind: "world_concept", prompt });
      replies = [JSON.stringify(fixture.world), reply];
      expect([await run(), await run()]).toEqual([true, false]);
      const stopped = await read();
      expect(stopped.status).toBe("recoverable");
      expect(stopped.stages.flatMap(({ key, failure }) => failure ? [{ key: key.split(":")[0], ...failure }] : [])).toMatchObject([{ key: "character", code, stage: "character" }]);
      expect(await run()).toBe(false);
      expect(nativeRequests).toHaveLength(2);

      const result = worldContentSchema.parse(stopped.result), world = stopped.stages.find(({ key }) => key === "world")!;
      expect(result.world.title).toBe(fixture.world.title);
      expect(await api.review(scope, id, { expectedRevision: stopped.revision, content: result, selectedStageIds: [world.id] })).toMatchObject({ canApply: true, reviewedStageIds: [world.id] });
    });

    it("keeps the reviewed facts of a story import when the provider refuses the world draft", async () => {
      const text = "The keeper counts every lamp in the harbor.";
      const { api, scope, id, read, run } = await submitted({ kind: "story_source", name: "chapter.txt", text, mode: "faithful", boundaryParagraphId: sourceParagraphMap(text).at(-1)!.id, instructions: "" });
      replies = [({ messages }) => {
        const { chunk } = JSON.parse(messages.at(-1)!.content);
        return JSON.stringify({ facts: [{ category: "rule", subject: "Lamps", predicate: "rule", value: "Every lamp is counted.", provenance: "stated", citations: [{ evidenceId: chunk.paragraphSpans[0].evidenceId }] }] });
      }];
      expect([await run(), await run()]).toEqual([true, true]);
      const extracted = await read();
      if (extracted.kind !== "story_source") throw new Error("Expected a story import.");
      const reviewed = await api.reviewSourceFacts(scope, id, { expectedRevision: extracted.revision, acceptedFactIds: extracted.source!.facts.map((fact) => fact.id),
        rejectedFactIds: [], uncertainFactIds: [], selectedCharacterFactIds: [], characterIdentityGroups: [], manualFacts: [] });
      await api.startSourceSynthesis(scope, id, reviewed.revision);
      replies = [400];
      expect(await run()).toBe(false);
      const stopped = await read(), draft = stopped.stages.find(({ key }) => key === "source:synthesis")!;
      expect(stopped.status).toBe("recoverable");
      expect(draft).toMatchObject({ status: "recoverable", attemptCount: 1, failure: { code: "authoring_provider_rejected", stage: "source", retryable: true } });

      await api.retry(scope, id, draft.id, stopped.revision);
      replies = [JSON.stringify({ fields: [], characterFields: [] })];
      expect(await run()).toBe(true);
      expect(await read()).toMatchObject({ status: "awaiting_review" });
    });

    it("stores nothing for a job that another worker has claimed, and does not send its request again", async () => {
      let asked!: () => void, answer!: (status: number) => void;
      const received = new Promise<void>((resolve) => { asked = resolve; });
      replies = [() => { asked(); return new Promise<number>((resolve) => { answer = resolve; }); }];
      const { api, scope, id, read, run } = await submitted({ kind: "character", prompt, content });
      const first = run().then(() => null, (error: unknown) => error);
      await received;
      await pool.query("UPDATE authoring_job_stages SET lease_token = gen_random_uuid(), lease_owner = 'another-worker', lease_expires_at = now() + interval '1 minute' WHERE job_id = $1", [id]);
      answer(400);
      expect(await first).toMatchObject({ code: "prepared_route_lease_lost" });
      expect(summary(await read()).stages).toEqual([expect.objectContaining({ status: "running", attemptCount: 1, failure: undefined })]);

      // The other worker stops too. Nobody knows what became of the request, so only the player can send it again.
      await pool.query("UPDATE authoring_job_stages SET lease_expires_at = now() - interval '1 second' WHERE job_id = $1", [id]);
      expect(await run()).toBe(false);
      const stopped = await read();
      expect(summary(stopped)).toMatchObject({ status: "recoverable", stages: [{ status: "recoverable", attemptCount: 2, failure: { code: "authoring_retry_exhausted", retryable: true } }] });
      expect(nativeRequests).toHaveLength(1);
      await api.retry(scope, id, stopped.stages[0]!.id, stopped.revision);
      replies = [JSON.stringify(fixture.character)];
      expect(await run()).toBe(true);
      expect(nativeRequests).toHaveLength(2);
    });
  });
  it.each(["world", "character", "organizer"] as const)("exhausted %s repair is sanitized 502, logs safe, and database revisions unchanged", async (stage) => {
    const spies = ["info", "warn", "error", "debug"].map((method) => vi.spyOn(logger, method as "info").mockImplementation(() => logger));
    try {
      replies = [fixture.malformed + fixture.sentinel, fixture.malformed + fixture.sentinel];
      const before = await snapshot();
      expect(before.drafts.length).toBeGreaterThan(0);
      expect(before.profiles.length).toBeGreaterThan(0);
      const url = stage === "world" ? "/api/v1/worlds/generate-preview" : stage === "character" ? "/api/v1/worlds/playable-characters/generate-preview" : `/api/v1/campaigns/${campaignId}/character-profile/organize`;
      const payload = stage === "world" ? { prompt } : stage === "character" ? { content, prompt } : { expectedRevision: before.profiles[0].character_profile_revision, character: content.playableCharacters[0] };
      const response = await app.inject({ method: "POST", url, payload });
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ code: "invalid_authoring_output", details: { code: "invalid_authoring_output", stage, retryable: true } });
      expect(requests).toHaveLength(2);
      expect(response.body).not.toContain(fixture.sentinel);
      expect(await snapshot()).toEqual(before);
      const captured = JSON.stringify({ runtime: spies.map((spy) => spy.mock.calls), api: apiLogs });
      expect(captured).toContain("authoring");
      expect(captured).not.toContain(fixture.sentinel);
    } finally { spies.forEach((spy) => spy.mockRestore()); }
  });
  it("preserves the mechanics reason across actual provider, API and browser projection", async () => {
    const rejected = JSON.stringify({ ...fixture.character, profile: { ...fixture.character.profile, story: { ...fixture.character.profile.story, role: "Roll 1d20 for a skill check." } } });
    replies = [rejected, rejected];
    const response = await app.inject({ method: "POST", url: "/api/v1/worlds/playable-characters/generate-preview", payload: { content, prompt } });
    expect(response.statusCode).toBe(502);
    const failure = parseAuthoringFailure(response.json().details);
    expect(failure?.issues).toContainEqual({ path: "profile.story.role", code: "custom", message: "Generated fictional content contains mechanics language." });
    expect(requests).toHaveLength(2);
  });
  it.each(["world", "character"] as const)("retains real no-provider 409 for %s", async (stage) => {
    await pool.query("UPDATE provider_profiles SET enabled = false, is_default = false WHERE id = $1", [providerId]);
    const response = await app.inject({ method: "POST", url: stage === "world" ? "/api/v1/worlds/generate-preview" : "/api/v1/worlds/playable-characters/generate-preview", payload: stage === "world" ? { prompt } : { content, prompt } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ details: { code: "default_text_provider_unavailable" } });
    expect(response.body).toContain("provider");
    expect(response.body).not.toContain(fixture.sentinel);
    expect(requests).toHaveLength(0);
  });
});
