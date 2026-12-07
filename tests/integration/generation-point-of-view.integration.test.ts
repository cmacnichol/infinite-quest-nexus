import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { generationRequestSchema, generationRetryLatestRequestSchema } from "../../packages/contracts/src/generation.js";
import { playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow, seedCampaignCastWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { loadPostgresChronicleGenerationAuthorityContext } from "../../packages/database/src/chronicle-generation-context.js";
import { stableStringify } from "../../packages/domain/src/index.js";
import { loadRuntimeConfig } from "../../packages/database/src/config.js";
import { buildServer } from "../../services/api/src/server.js";
import { createCastContextPreview } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { planGenerationPromptContext } from "../../services/runtime/src/generation-context-planner.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { apiProviderGraph } from "../helpers/provider-application-fixtures.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const credentialSecret = "point-of-view-test-secret";
/** Fixed ids, so the job recorded from the release before this feature can be compared whole. */
const id = (last: number) => `0f8a4c10-0000-4000-8000-${String(last).padStart(12, "0")}`;
const providerProfileId = id(1);

integration("submitting a turn with a point of view", () => {
  let pool: DatabasePool, ownerUserId: string;
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    await pool.query("UPDATE users SET system_key=NULL WHERE system_key='initial-owner'");
    await pool.query("INSERT INTO users(id,system_key,display_name) VALUES($1,'initial-owner','Point of view')", [id(2)]);
    ownerUserId = await initialOwnerId(pool);
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model,context_window_tokens,max_output_tokens,temperature,configuration)
      VALUES($1,$2,'Point of view','openai_compatible','text','http://127.0.0.1:9911','pov-test',32768,4096,0,'{}')`, [providerProfileId, ownerUserId]);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });

  type Installation = { castContextEnabled?: boolean };
  const application = (installation: Installation = {}) => createApiGenerationApplication(pool, apiProviderGraph(pool, credentialSecret).generation, undefined, {
    installedCapability: "r3", enforceEnabled: false, pointOfViewContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false,
    castContextEnabled: installation.castContextEnabled !== false });

  /** A Storyteller campaign with Story Memory. `nextId` keeps the ids stable for the recorded job. */
  async function campaign(options: { nextId?: () => string; style?: string } = {}) {
    const nextId = options.nextId ?? randomUUID;
    const worldId = nextId(), worldVersionId = nextId(), campaignId = nextId(), alden = nextId(), scope = { ownerUserId, campaignId };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Point of view')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Point of view" } })]);
    await pool.query(`INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,character_profile,turn_control_style,character_tracking)
      VALUES($1,$2,$3,'Point of view',0,$4,$5,'track_and_use')`,
      [campaignId, ownerUserId, worldVersionId, JSON.stringify({ name: "Alden", profile: { story: { role: "courier" } } }), options.style ?? "flexible_scene"]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3',review_mode='off'", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [ownerUserId, campaignId]);
    await pool.query(`INSERT INTO campaign_cast_characters(id,owner_user_id,campaign_id,origin,first_observed_turn) VALUES($1,$2,$3,'{"kind":"protagonist","selectedCharacterId":null}',0)
      ON CONFLICT DO NOTHING`, [alden, ownerUserId, campaignId]);
    expect(await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope))).toBe(alden);
    const repo = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const fences = async () => { const current = await repo.current(scope); return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() }; };
    const revision = async (characterId: string) => (await repo.detail(scope, characterId)).character.revision;
    const jobs = application();
    let turns = 0;
    return {
      scope, alden, jobs,
      async turn(leader: string | null) {
        turns += 1;
        await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,action,narration,pov_character_id,accepted_at) VALUES($1,$2,$3,$4,'Look around.',$5,$6,'2026-01-01T00:00:00Z')",
          [nextId(), ownerUserId, campaignId, turns, `You act in turn ${turns}.`, leader]);
        await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [campaignId, turns]);
      },
      eligible: async (characterId: string, pointOfViewEligible: boolean) => { await repo.edit(scope, characterId, { ...await fences(), expectedCharacterRevision: await revision(characterId), pointOfViewEligible } as never); },
      async create(name: string, eligible = true) {
        const characterId = (await repo.create(scope, { ...await fences(), name, aliases: [], profile: { "story.role": "harbor keeper" } })).character.id;
        if (eligible) await this.eligible(characterId, true);
        return characterId;
      },
      remove: async (characterId: string) => { await repo.changeRemoval!(scope, characterId, "remove", { ...await fences(), expectedCharacterRevision: await revision(characterId) }); },
      merge: async (sourceCharacterId: string, targetId: string) => { await repo.merge!(scope, targetId, { ...await fences(), expectedCharacterRevision: await revision(targetId),
        expectedSourceCharacterRevision: await revision(sourceCharacterId), sourceCharacterId, reviewedAliases: [], choices: {} }); },
      append: async (pointOfViewCharacterId?: string, using = jobs) => frozen((await using.enqueueAppend(scope, request(pointOfViewCharacterId))).id),
      replace: async (pointOfViewCharacterId?: string) => frozen((await jobs.enqueueReplacement(scope,
        generationRetryLatestRequestSchema.parse({ ...request(pointOfViewCharacterId), expectedCurrentTurnNumber: turns }))).id)
    };
  }

  const request = (pointOfViewCharacterId?: string, idempotencyKey: string = randomUUID()) => generationRequestSchema.parse({ action: "Open the door.", requestedInputMode: "scene", resolvedInputMode: "scene",
    providerProfileId, idempotencyKey, context: { budgetTokens: 16_000 }, ...(pointOfViewCharacterId ? { pointOfViewCharacterId } : {}) });

  /** What submission froze. The job is then cancelled, so the campaign can take another. */
  async function frozen(jobId: string) {
    const row = (await pool.query<{ context_options: any; generation_base_identity: any; prompt_snapshot: any; prompt_protocol_version: string }>(
      "SELECT context_options,generation_base_identity,prompt_snapshot,prompt_protocol_version FROM generation_jobs WHERE id=$1", [jobId])).rows[0]!;
    await application().cancel({ ownerUserId, jobId });
    return row;
  }

  /** The story request a frozen job sends, without Chronicle candidates. */
  async function planned(f: Awaited<ReturnType<typeof campaign>>, job: Awaited<ReturnType<typeof frozen>>) {
    const storyMemoryPolicy = job.context_options.storyMemoryPolicy, base = job.generation_base_identity;
    const worldVersionId = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [f.scope.campaignId])).rows[0].world_version_id;
    const context = await withTransaction(pool, (client) => loadPostgresChronicleGenerationAuthorityContext(client, { ...f.scope, worldVersionId, operationKind: base.operationKind,
      expectedTurnNumber: base.expectedTurnNumber, query: "Open the door.", expectedBaseIdentity: base, storyMemoryPolicy, pointOfView: job.context_options.pointOfView }));
    const provider = { id: providerProfileId, providerType: "openai_compatible", model: "pov-test", contextWindowTokens: 32_768, maxOutputTokens: 4_096, temperature: 0, requestTimeoutMs: 1_000, configuration: {} };
    const plan = planGenerationPromptContext(context, provider as never, "System", "Open the door.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 16_000, 28_672,
      id(9), "story_memory", storyMemoryPolicy.policy, undefined, undefined, undefined, storyMemoryPolicy.contextProtocol, true);
    return { input: plan.storyInput, sent: JSON.parse(plan.storyInput).authoritative_context, request: plan.contextPlan.serializedRequest, manifest: plan.sourceManifest };
  }

  const switchedTo = (characterId: string) => ({
    context_options: { pointOfView: { characterId }, storyMemoryPolicy: { promptProtocol: "story-v20-point-of-view", contextProtocol: "current-continuity-v11" } },
    generation_base_identity: { version: "generation-base-v5", pointOfViewCharacterId: characterId }
  });
  const unswitched = {
    context_options: { pointOfView: { characterId: null }, storyMemoryPolicy: { promptProtocol: "story-v19-state-edit-precedence", contextProtocol: "current-continuity-v9" } },
    generation_base_identity: { version: "generation-base-v4" }
  };

  it("stores the previous release's job for a campaign that never switched", async () => {
    let next = 10;
    const f = await campaign({ nextId: () => id(next++) });
    await f.turn(null);
    await f.turn(f.alden);
    const appended = await f.append(), replacement = await f.replace();
    expect(appended).toMatchObject(unswitched);
    // Recorded by running this test on the release before point-of-view switching.
    await expect(`${JSON.stringify(JSON.parse(stableStringify({ append: appended, replacement })), null, 2)}\n`)
      .toMatchFileSnapshot("../fixtures/point-of-view/unswitched-jobs.json");
  });

  it("sends the previous release's request for a campaign that never switched", async () => {
    let next = 100;
    const f = await campaign({ nextId: () => id(next++) });
    await f.turn(null);
    await f.turn(f.alden);
    const { request: body, manifest } = await planned(f, await f.append());
    // Recorded by running this test on the release before point-of-view switching.
    await expect(`${JSON.stringify({ request: JSON.parse(body), manifest }, null, 2)}\n`).toMatchFileSnapshot("../fixtures/point-of-view/unswitched-request.json");
  });

  it("writes the turn from the chosen character and sends the previous one as a Supporting Character", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(null); await f.turn(f.alden);
    const { input, sent } = await planned(f, await f.append(mara));
    expect(sent).toMatchObject({ selectedCharacterId: mara, selectedCharacterAuthority: { name: "Mara" }, pointOfViewSituation: { characterId: mara, name: "Mara" },
      pointOfViewHistory: { latestTurnCharacter: "Alden", runs: [{ name: "Alden", fromTurn: 1, toTurn: 2 }] } });
    expect(JSON.stringify(sent.selectedCharacterAuthority)).toContain("harbor keeper");
    expect(JSON.stringify(sent.selectedCharacterAuthority)).not.toContain("courier");
    expect(sent.cast.characters.map((person: any) => person.name)).toEqual(["Alden"]);
    expect(JSON.stringify(sent.cast)).toContain("courier");
    expect(input).toContain("Point of view changes to Mara.\\nOpen the door.");

    await f.turn(mara);
    const stayed = await planned(f, await f.append(mara));
    expect(stayed.input).not.toContain("Point of view changes to");
    expect(stayed.sent.pointOfViewHistory).toMatchObject({ latestTurnCharacter: "Mara", runs: [{ name: "Alden" }, { name: "Mara", fromTurn: 3, toTurn: 3 }] });

    const back = await planned(f, await f.append(f.alden));
    expect(back.input).toContain("Point of view changes to Alden.");
    expect(back.sent).toMatchObject({ selectedCharacterId: f.alden, selectedCharacterAuthority: { name: "Alden" }, pointOfViewHistory: { latestTurnCharacter: "Mara" } });
    expect(back.sent.cast.characters.map((person: any) => person.name)).toEqual(["Mara"]);
  });

  it("sends no stats, triggers, trackers or mechanics of a chosen world character", async () => {
    const f = await campaign(), characterId = randomUUID();
    const entry = { id: "tomas", name: "Tomas", campaignUse: "supporting", characterText: "A quiet smuggler.", profile: { story: { role: "smuggler" } },
      rpgStats: [{ id: "strength", name: "MECHANIC_STRENGTH", value: 17 }], defaultTriggers: [{ id: "t", name: "MECHANIC_TRIGGER", condition: "MECHANIC_CONDITION" }],
      trackers: [{ name: "MECHANIC_TRACKER", value: "3" }], mechanics: { note: "MECHANIC_NOTE" } };
    const worldVersionId = (await pool.query("UPDATE world_versions SET content=$2 WHERE id=(SELECT world_version_id FROM campaigns WHERE id=$1) RETURNING id",
      [f.scope.campaignId, JSON.stringify({ world: { title: "Point of view" }, playableCharacters: [entry] })])).rows[0].id;
    await withTransaction(pool, (client) => seedCampaignCastWithClient(client, f.scope, { characterId, worldVersionId, index: 0, idempotencyKey: "tomas", boundary: { turnNumber: 0, timelineRevision: 0 },
      entry: playableCharacterSchema.parse({ id: "tomas", name: "Tomas", campaignUse: "supporting", characterText: entry.characterText, profile: entry.profile }) }));
    await f.eligible(characterId, true);
    await f.turn(null);
    const { sent, request: body } = await planned(f, await f.append(characterId));
    expect(sent.selectedCharacterAuthority).toMatchObject({ name: "Tomas", profile: { story: { role: "smuggler" } } });
    expect(body).not.toMatch(/MECHANIC_|rpgStats|eventTriggers|"trackers"/u);
  });

  it("the context preview follows the character the next turn would use, and writes nothing", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    const preview = () => createCastContextPreview(pool, { castContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false, storyMemoryCapability: "r3", storyMemoryEnforceEnabled: false, historyCoverageEnabled: true })(
      ownerUserId, f.scope.campaignId, { query: "Mara and Alden wait.", inputMode: "scene" } as never);
    const rows = async () => (await pool.query(`SELECT (SELECT count(*) FROM generation_jobs WHERE campaign_id=$1) AS jobs, (SELECT count(*) FROM campaign_cast_events WHERE campaign_id=$1) AS events,
      (SELECT count(*) FROM campaign_cast_characters WHERE campaign_id=$1) AS characters, (SELECT revision FROM campaign_cast_state WHERE campaign_id=$1) AS revision`, [f.scope.campaignId])).rows[0];
    await f.turn(f.alden);
    const before = await rows(), unswitchedPreview = await preview();
    expect(unswitchedPreview).toMatchObject({ disabledReason: null, selected: [{ name: "Mara" }] });
    await f.turn(mara);
    expect((await preview()).selected.map((person) => person.characterId)).toEqual([f.alden]);
    expect(await rows()).toEqual(before);
  });

  it("gives the same job when the request names the Starting Character", async () => {
    const f = await campaign();
    await f.turn(f.alden);
    expect(await f.append(f.alden)).toEqual(await f.append());
  });

  it("an unswitched campaign without cast rows gets none from a submission", async () => {
    const f = await campaign();
    await f.turn(null);
    await pool.query("DELETE FROM campaign_cast_characters WHERE campaign_id=$1", [f.scope.campaignId]);
    const job = await f.append();
    expect(job.context_options).not.toHaveProperty("pointOfView");
    expect((await pool.query("SELECT 1 FROM campaign_cast_characters WHERE campaign_id=$1", [f.scope.campaignId])).rowCount).toBe(0);
  });

  it("freezes v20, V5 and the id for a switch", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden);
    const job = await f.append(mara);
    expect(job).toMatchObject(switchedTo(mara));
    expect(job.prompt_protocol_version).toContain("story-v20-point-of-view|current-continuity-v11");
    expect(job.generation_base_identity.pointOfViewProfileFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(job.prompt_snapshot)).toContain("story-v20-point-of-view");
  });

  it("switching back freezes v20 with the Starting Character's id", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden); await f.turn(mara);
    expect(await f.append(f.alden)).toMatchObject(switchedTo(f.alden));
  });

  it("an omitted id uses the default", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden);
    expect(await f.append()).toMatchObject(unswitched);
    await f.turn(mara);
    expect(await f.append()).toMatchObject(switchedTo(mara));
    await f.eligible(mara, false);
    expect(await f.append()).toMatchObject(switchedTo(f.alden));
  });

  it("falls back to the previous release's job when context is off after a switch", async () => {
    const f = await campaign(), mara = await f.create("Mara"), off = application({ castContextEnabled: false });
    await f.turn(f.alden); await f.turn(mara);
    for (const requested of [undefined, f.alden]) {
      const job = await f.append(requested, off);
      expect(job.context_options.pointOfView).toEqual({ characterId: null });
      expect(job.generation_base_identity.version).toBe("generation-base-v3");
    }
  });

  it("a replacement uses the replaced turn's character and ignores the request's", async () => {
    const f = await campaign(), mara = await f.create("Mara"), keela = await f.create("Keela");
    await f.turn(f.alden); await f.turn(mara);
    await f.eligible(mara, false);
    // The base turn is the turn before, where nobody had switched yet. Mara still leads the replacement.
    expect(await f.replace(keela)).toMatchObject(switchedTo(mara));
    await f.turn(f.alden);
    expect(await f.replace(keela)).toMatchObject(switchedTo(f.alden));
  });

  it("replacing a turn the Starting Character led ignores a switch in the request", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden); await f.turn(null);
    expect(await f.replace(mara)).toMatchObject(unswitched);
  });

  it("a replacement follows a merge and refuses a removed character", async () => {
    const f = await campaign(), mara = await f.create("Mara"), marin = await f.create("Marin", false);
    await f.turn(f.alden); await f.turn(mara);
    await f.merge(mara, marin);
    expect(await f.replace()).toMatchObject(switchedTo(marin));
    await f.remove(marin);
    await expect(f.replace()).rejects.toMatchObject({ details: { reason: "pov_character_unavailable" } });
  });

  it("a repeated idempotency key returns the first job after an untick", async () => {
    const f = await campaign(), mara = await f.create("Mara"), key = randomUUID();
    await f.turn(f.alden);
    const first = await f.jobs.enqueueAppend(f.scope, request(mara, key));
    await f.jobs.cancel({ ownerUserId, jobId: first.id });
    await f.eligible(mara, false);
    expect(await f.jobs.enqueueAppend(f.scope, request(mara, key))).toMatchObject({ id: first.id, duplicate: true });
    await expect(f.append(mara)).rejects.toMatchObject({ details: { reason: "pov_not_eligible" } });
  });

  describe("through the HTTP route", () => {
    async function submit(f: Awaited<ReturnType<typeof campaign>>, characterId: string, installation: Installation = {}) {
      const previous = process.env.DATABASE_URL; process.env.DATABASE_URL = process.env.TEST_DATABASE_URL!;
      const config = { ...loadRuntimeConfig(), systemArchiveEnabled: false };
      if (previous === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = previous;
      const app = await buildServer(inertStorageServerOptions({ pool, config, generation: application(installation) }));
      try {
        const response = await app.inject({ method: "POST", url: `/api/v1/campaigns/${f.scope.campaignId}/generations`, payload: request(characterId) });
        return { status: response.statusCode, code: response.json().details?.code as string | undefined };
      } finally { await app.close(); }
    }
    const jobCount = async (f: Awaited<ReturnType<typeof campaign>>) => (await pool.query("SELECT 1 FROM generation_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rowCount;

    it("refuses each unusable character with its own code and stores no job", async () => {
      const f = await campaign(), other = await campaign();
      const plain = await f.create("Plain", false), gone = await f.create("Gone"), mara = await f.create("Mara"), foreign = await other.create("Foreign");
      await f.turn(f.alden);
      await f.remove(gone);
      expect(await submit(f, foreign)).toEqual({ status: 422, code: "pov_not_in_cast" });
      expect(await submit(f, gone)).toEqual({ status: 422, code: "pov_character_unavailable" });
      expect(await submit(f, plain)).toEqual({ status: 422, code: "pov_not_eligible" });
      expect(await submit(f, mara, { castContextEnabled: false })).toEqual({ status: 422, code: "pov_context_unavailable" });
      expect(await jobCount(f)).toBe(0);
      expect(await submit(f, mara)).toMatchObject({ status: 202 });
    });

    it("refuses a switch in Game mode and accepts the Starting Character there", async () => {
      const f = await campaign({ style: "flexible_action" }), mara = await f.create("Mara");
      await f.turn(f.alden);
      expect(await submit(f, mara)).toEqual({ status: 422, code: "pov_game_mode" });
      expect(await submit(f, f.alden)).toMatchObject({ status: 202 });
    });
  });
});
