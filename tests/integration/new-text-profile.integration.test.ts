import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { storyImportRequestSchema } from "../../packages/contracts/src/imports.js";
import { TEXT_PROVIDER_TYPES, type TextProviderType } from "../../packages/contracts/src/text-provider-capabilities.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, type DatabasePool } from "../../packages/database/src/pool.js";
import { createProviderApplicationAdapter } from "../../services/api/src/provider-application-adapter.js";
import { buildServer } from "../../services/api/src/server.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { createApiProviderApplicationComposition } from "../../services/runtime/src/provider-application-composition.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { runGenerationJob } from "../helpers/generation-worker-harness.js";
import { bootstrap } from "../helpers/instance-settings-runtime.js";
import { importLegacyStory } from "../helpers/memory-aware-services.js";
import { installIntegrationProviderTransport } from "./provider-transport-test-helper.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe : describe.skip;
const credentialSecret = "new-text-profile-fixture-secret";
const model = "vendor/first-turn-model";
const story = JSON.stringify({
  narration: "Mira opens the observatory archive.", choices: ["Read the ledger.", "Listen outside.", "Wait.", "Leave."],
  custom_action_suggestion: "Study the archive.", scratchpad: "", tracker_updates: [], image_prompt: "An observatory archive.",
  continuity_summary: "Mira opened the archive.", canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: []
});

type Sent = Readonly<{ path: string; body: Record<string, any> }>;

/** Answers every text dialect with the same story and no reported context size, and keeps each request for text. */
function recordingProvider(sent: Sent[]): Server {
  const answers: Record<string, (body: Sent["body"]) => unknown> = {
    "/api/v1/chat": () => ({ response_id: randomUUID(), model_instance_id: model, finish_reason: "stop", output: [{ type: "message", content: story }] }),
    "/v1/chat/completions": (body) => ({ id: randomUUID(), model: body.model, choices: [{ message: { content: story }, finish_reason: "stop" }] }),
    "/v1/responses": () => ({ id: `resp_${randomUUID()}`, object: "response", model, status: "completed", store: false, error: null, incomplete_details: null,
      output: [{ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text: story, annotations: [] }] }] }),
    "/v1/messages": () => ({ id: "msg_1", type: "message", role: "assistant", model, content: [{ type: "text", text: story }], stop_reason: "end_turn",
      usage: { input_tokens: 12, output_tokens: 5 } })
  };
  return createServer(async (request, response) => {
    const path = new URL(request.url ?? "/", "http://provider").pathname;
    let text = "";
    for await (const chunk of request) text += chunk;
    const reply = (status: number, value: unknown, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify(value));
    };
    if (path === "/api/v1/models") return reply(200, { models: [{ key: model, type: "llm", loaded_instances: [{ id: model }] }] });
    if (path === "/v1/models") return reply(200, { data: [{ id: model, display_name: model }], has_more: false, last_id: model });
    const answer = answers[path];
    if (!answer) return reply(404, { error: { message: "No such route." } });
    const body = JSON.parse(text) as Sent["body"];
    sent.push({ path, body });
    reply(200, answer(body), { "x-manifest-provider": "vendor", "x-manifest-model": model, "x-manifest-tier": "direct" });
  });
}

integration("a new text profile", () => {
  let pool: DatabasePool;
  let provider: Server;
  let transport: ReturnType<typeof installIntegrationProviderTransport>;
  const sent: Sent[] = [];
  const servers: Awaited<ReturnType<typeof buildServer>>[] = [];

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    transport = installIntegrationProviderTransport();
    provider = recordingProvider(sent);
    await new Promise<void>((done) => provider.listen(0, "127.0.0.1", done));
  });

  afterEach(async () => {
    sent.length = 0;
    await Promise.all(servers.splice(0).map((server) => server.close()));
    await pool.query("UPDATE generation_jobs SET status='cancelled',lease_owner=NULL,lease_expires_at=NULL WHERE status IN ('queued','assessing','generating','validating','committing','recoverable')");
  });

  afterAll(async () => {
    await new Promise<void>((done, reject) => provider.close((error) => error ? reject(error) : done()));
    await transport.close();
    await pool.end();
  });

  /** The composed API as an installation without verification records runs it. */
  async function install(native: boolean) {
    const graph = createApiProviderApplicationComposition(pool, { credentialSecret, transport, nativeTextExecutionPlanAdmission: native });
    const server = await buildServer(inertStorageServerOptions({
      pool,
      config: { ...bootstrap(), role: "api", databaseUrl: databaseUrl!, credentialEncryptionKey: credentialSecret, nativeTextExecutionPlanAdmission: native },
      providers: createProviderApplicationAdapter(graph),
      generation: createApiGenerationApplication(pool, graph.generation, undefined, { installedCapability: "r3", enforceEnabled: true }, native)
    }));
    servers.push(server);
    const call = async (method: "POST" | "PATCH", url: string, payload: object) => {
      const answer = await server.inject({ method, url: `/api/v1${url}`, payload });
      return { status: answer.statusCode, body: answer.json() };
    };
    const fixture = JSON.parse(await readFile(resolve("tests/fixtures/legacy-story.json"), "utf8"));
    fixture.world.title = `New text profile ${randomUUID()}`;
    const { campaignId } = await importLegacyStory(pool, storyImportRequestSchema.parse({ sourceName: "new-text-profile.story", story: fixture }));
    const jobs = async () => (await pool.query("SELECT id,status,error_code FROM generation_jobs WHERE campaign_id=$1", [campaignId])).rows;
    return {
      jobs,
      /** Only what a person has to enter. Everything else is the default. */
      save: async (providerType: TextProviderType, extra: object = {}) => {
        const saved = await call("POST", "/providers", {
          name: `New ${providerType} ${randomUUID()}`, providerType, providerRole: "text", defaultModel: model, apiKey: "synthetic-key",
          baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, ...extra
        });
        expect(saved.status, JSON.stringify(saved.body)).toBe(201);
        return saved.body as { id: string; configuration: Record<string, unknown> };
      },
      change: async (id: string, changes: object) => {
        const saved = await call("PATCH", `/providers/${id}`, changes);
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        return saved.body as { id: string; configuration: Record<string, unknown> };
      },
      send: (providerProfileId: string) => call("POST", `/campaigns/${campaignId}/generations`, {
        action: "Open the observatory archive.", providerProfileId, idempotencyKey: randomUUID()
      }),
      async plays(providerProfileId: string) {
        const queued = await this.send(providerProfileId);
        expect(queued.status, JSON.stringify(queued.body)).toBe(202);
        await runGenerationJob(pool, `new-text-profile-${randomUUID()}`, 30, credentialSecret);
        expect(await jobs()).toEqual([{ id: queued.body.id, status: "completed", error_code: null }]);
      }
    };
  }

  it.each(TEXT_PROVIDER_TYPES.flatMap((providerType) => [{ providerType, native: false }, { providerType, native: true }]))(
    "plays its first turn with the defaults of $providerType, native text execution $native", async ({ providerType, native }) => {
      const installed = await install(native);
      const profile = await installed.save(providerType);
      expect(profile.configuration).toMatchObject({ textResponseFormatPolicy: "legacy" });
      await installed.plays(profile.id);
      expect(sent).toHaveLength(1);
      expect(sent[0]!.path).toBe({
        lmstudio: "/api/v1/chat", anthropic: "/v1/messages", openai: "/v1/responses",
        openrouter: "/v1/chat/completions", manifest: "/v1/chat/completions", openai_compatible: "/v1/chat/completions"
      }[providerType]);
      expect(JSON.stringify(sent[0]!.body)).not.toContain("json_schema");
    }
  );

  it.each(TEXT_PROVIDER_TYPES.flatMap((providerType) => [{ providerType, native: false }, { providerType, native: true }]))(
    "is refused before a turn of $providerType is queued when it requires a schema without records, native text execution $native", async ({ providerType, native }) => {
      const installed = await install(native);
      const profile = await installed.save(providerType, { configuration: { textResponseFormatPolicy: "required" } });
      expect(profile.configuration).toMatchObject({ textResponseFormatPolicy: "required" });
      const refused = await installed.send(profile.id);
      expect(refused.status).toBe(409);
      expect(refused.body.details.code).toMatch(/^(?:response_schema_v2_required|required_response_schema_\w+)$/u);
      expect(refused.body.message).toContain("Structured output");
      expect(await installed.jobs()).toEqual([]);
      expect(sent).toEqual([]);
    }
  );

  it.each([false, true])("still plays after a change of only its model, native text execution %s", async (native) => {
    const installed = await install(native);
    // The settings form sends empty overrides with a new OpenRouter profile.
    const profile = await installed.save("openrouter", { defaultModel: "vendor/earlier-model", configuration: { textExecutionOverrides: null } });
    expect(profile.configuration).not.toHaveProperty("textExecutionOverrides");
    const changed = await installed.change(profile.id, { defaultModel: model });
    expect(changed.configuration).toEqual(profile.configuration);
    await installed.plays(profile.id);
  });

  it("names the settings when the answer fills the whole context window", async () => {
    const installed = await install(true);
    const profile = await installed.save("lmstudio");
    // The saved limits fit. The override is what an operator can set too low.
    await installed.change(profile.id, { configuration: { textExecutionOverrides: { conservativeContextWindowTokens: 4_096 } } });
    const refused = await installed.send(profile.id);
    expect(refused).toMatchObject({ status: 409, body: { details: { code: "context_window_too_small" } } });
    expect(refused.body.message).toContain("Context window");
    expect(refused.body.message).toContain("Maximum output");
    expect(await installed.jobs()).toEqual([]);
  });
});
