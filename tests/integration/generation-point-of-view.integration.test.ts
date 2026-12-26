import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { generationRequestSchema, generationRetryLatestRequestSchema } from "../../packages/contracts/src/generation.js";
import { playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { projectSafeGenerationDiagnostic } from "../../packages/contracts/src/story-prompt.js";
import { PROMPT_TEMPLATE_CATALOG, type PromptTemplateKey } from "../../packages/contracts/src/prompt-library.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { createGenerationExecutor, type GenerationExecutionCollaborators } from "../../services/runtime/src/generation-executor-adapter.js";
import { toSafeProviderConfiguration } from "../../packages/application/src/providers/index.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow, seedCampaignCastWithClient } from "../../packages/database/src/campaign-cast-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { providerAuthorityRevision } from "../../packages/database/src/provider-repository.js";
import { loadPostgresChronicleGenerationAuthorityContext } from "../../packages/database/src/chronicle-generation-context.js";
import { sha256, stableStringify } from "../../packages/domain/src/index.js";
import { loadRuntimeConfig } from "../../packages/database/src/config.js";
import { buildServer } from "../../services/api/src/server.js";
import { createCastContextPreview } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { planGenerationPromptContext } from "../../services/runtime/src/generation-context-planner.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { inertStorageServerOptions } from "../helpers/build-server-options.js";
import { apiProviderGraph } from "../helpers/provider-application-fixtures.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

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

  type Installation = { castContextEnabled?: boolean; historyCoverageEnabled?: boolean };
  const application = (installation: Installation = {}) => createApiGenerationApplication(pool, apiProviderGraph(pool, credentialSecret).generation, undefined, {
    installedCapability: "r3", enforceEnabled: false, pointOfViewContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false,
    castContextEnabled: installation.castContextEnabled !== false, historyCoverageEnabled: installation.historyCoverageEnabled !== false });

  /** A Storyteller campaign with Story Memory. `nextId` keeps the ids stable for the recorded job. */
  async function campaign(options: { nextId?: () => string; style?: string } = {}) {
    const nextId = options.nextId ?? randomUUID;
    const worldId = nextId(), worldVersionId = nextId(), campaignId = nextId(), alden = nextId(), scope = { ownerUserId, campaignId };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Point of view')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Point of view" } })]);
    await pool.query(`INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,turn_control_style,character_tracking)
      VALUES($1,$2,$3,'Point of view',0,$4,'track_and_use')`,
      [campaignId, ownerUserId, worldVersionId, options.style ?? "flexible_scene"]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3',review_mode='off'", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [ownerUserId, campaignId]);
    await pool.query(`INSERT INTO campaign_cast_characters(id,owner_user_id,campaign_id,origin,first_observed_turn) VALUES($1,$2,$3,'{"kind":"protagonist","selectedCharacterId":null}',0)
      ON CONFLICT DO NOTHING`, [alden, ownerUserId, campaignId]);
    expect(await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope))).toBe(alden);
    await storeStartingProfile(pool, campaignId, { name: "Alden", profile: { story: { role: "courier" } } });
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
      status: async (characterId: string, status: string) => { await repo.edit(scope, characterId, { ...await fences(), expectedCharacterRevision: await revision(characterId), setOverrides: { "state.status": status } } as never); },
      pin: async (characterId: string) => { await repo.edit(scope, characterId, { ...await fences(), expectedCharacterRevision: await revision(characterId), pinned: true } as never); },
      eligible: async (characterId: string, pointOfViewEligible: boolean) => { await repo.edit(scope, characterId, { ...await fences(), expectedCharacterRevision: await revision(characterId), pointOfViewEligible } as never); },
      async create(name: string, eligible = true, profile: Record<string, string> = { "story.role": "harbor keeper" }) {
        const characterId = (await repo.create(scope, { ...await fences(), name, aliases: [], profile })).character.id;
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
    context_options: { pointOfView: { characterId }, storyMemoryPolicy: { promptProtocol: "story-v21-character-status", contextProtocol: "current-continuity-v13" } },
    generation_base_identity: { version: "generation-base-v5", pointOfViewCharacterId: characterId }
  });

  const recorded = async (name: string) => JSON.parse(await readFile(resolve("tests/fixtures/point-of-view", name), "utf8"));

  it("a job for a campaign that never switched differs from v19 only in the listed parts", async () => {
    let next = 10;
    const f = await campaign({ nextId: () => id(next++) });
    await f.turn(null);
    await f.turn(f.alden);
    const jobs = JSON.parse(JSON.stringify({ append: await f.append(), replacement: await f.replace() }));
    // The fixture holds the jobs of the last release before point-of-view switching: v19, v9 and a V4 base.
    const previous = await recorded("unswitched-jobs.json");
    for (const kind of ["append", "replacement"]) {
      const job = jobs[kind], before = previous[kind], base = job.generation_base_identity;
      expect(job).toMatchObject(switchedTo(f.alden));
      before.context_options.pointOfView = { characterId: f.alden };
      before.context_options.contextLayout = "stable-prefix-v1";
      before.context_options.historyRevision = 2;
      before.context_options.castWireRevision = 2;
      delete before.context_options.compression;
      delete before.context_options.recentTurns;
      // Every new job records the dialect revision its requests are written in.
      before.context_options.dialectRevision = CURRENT_TEXT_DIALECT_REVISION;
      // This fixed profile has no credential. New jobs bind its original endpoint and credential authority.
      before.context_options.storyMemoryPolicy.providerAuthorityRevision = "83330e2e9a32c4cd86e58cc49212eb6dcdb4ff31f11d52d10a3d174e12ba9e39";
      Object.assign(before.context_options.storyMemoryPolicy, { promptProtocol: "story-v21-character-status", contextProtocol: "current-continuity-v13" });
      // A stored profile starts at revision 1. The recorded release kept it on the campaign, at 0.
      before.generation_base_identity.characterProfileRevision = 1;
      // The snapshot's version and its Starting Character's fields are part of the fingerprint.
      expect(base.castFingerprint).not.toBe(before.generation_base_identity.castFingerprint);
      Object.assign(before.generation_base_identity, { version: "generation-base-v5", pointOfViewCharacterId: f.alden,
        pointOfViewProfileFingerprint: base.pointOfViewProfileFingerprint, castFingerprint: base.castFingerprint });
      // A job for a story also carries the prompts of its pictures and of world authoring. These have newer texts.
      for (const key of ["illustration_direct", "illustration_refinement", "character_generation"] as const) {
        const content = PROMPT_TEMPLATE_CATALOG[key].defaultContent;
        before.prompt_snapshot.templates[key] = { ...before.prompt_snapshot.templates[key], content, hash: sha256(content) };
      }
      before.prompt_snapshot.storyMemoryCompatibility.protocolIdentity = "story-v21-character-status|story-output-v2|current-continuity-v12";
      before.prompt_protocol_version = before.prompt_protocol_version.replace("story-v19-state-edit-precedence|current-continuity-v9", "story-v21-character-status|current-continuity-v13");
      expect(job).toEqual(before);
    }
  });

  it("the v21 request of a campaign that never switched differs from v19 only in the listed parts", async () => {
    let next = 100;
    const f = await campaign({ nextId: () => id(next++) });
    await f.turn(null);
    await f.turn(f.alden);
    const { request: body, sent } = await planned(f, await f.append());
    const before = (await recorded("unswitched-request.json")).request, input = JSON.parse(before.messages[1].content), now = JSON.parse(body);
    // The story names the Point-of-View Character by their cast id. There is no history of leaders, because there was one.
    input.authoritative_context.selectedCharacterId = f.alden;
    expect(sent).not.toHaveProperty("pointOfViewHistory");
    before.messages[1].content = JSON.stringify(input);
    expect(now).toEqual(before);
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

  it("leaves out a dead pinned character, says so in the preview, and sends one the direction names", async () => {
    const f = await campaign(), tomas = await f.create("Tomas");
    await f.turn(f.alden); await f.pin(tomas);
    const preview = async (query: string) => createCastContextPreview(pool, { castContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false, storyMemoryCapability: "r3", storyMemoryEnforceEnabled: false, historyCoverageEnabled: true })(
      ownerUserId, f.scope.campaignId, { query, inputMode: "scene" } as never);
    expect((await planned(f, await f.append())).sent.cast.characters).toMatchObject([{ name: "Tomas" }]);
    await f.status(tomas, "dead");
    expect((await planned(f, await f.append())).sent).not.toHaveProperty("cast");
    expect(await preview("Wait.")).toMatchObject({ selected: [], omitted: [{ characterId: tomas, reason: "status" }] });
    expect(await preview("Bury Tomas.")).toMatchObject({ selected: [{ characterId: tomas, reason: "direct_reference" }], omitted: [] });
  });

  it("the last leader, who died in the base turn, is sent with the status after a switch", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden); await f.turn(mara); await f.status(mara, "dead");
    const { sent } = await planned(f, await f.append(f.alden));
    expect(sent.cast.characters).toMatchObject([{ name: "Mara", fields: [{ field: "state.status", value: "dead", authority: "user", source: { kind: "user", effectiveTurnNumber: 2 } }, { field: "story.role" }] }]);
  });

  it("keeps a dead point-of-view character's situation", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden); await f.turn(mara); await f.status(mara, "dead");
    const { sent } = await planned(f, await f.append(mara));
    expect(sent.pointOfViewSituation).toMatchObject({ name: "Mara", fields: [{ field: "state.status", value: "dead", turnNumber: 2 }] });
  });

  it("gives the same job when the request names the Starting Character", async () => {
    const f = await campaign();
    await f.turn(f.alden);
    expect(await f.append(f.alden)).toEqual(await f.append());
  });

  it("a submission adds the Starting Character's row when a campaign has none", async () => {
    const f = await campaign();
    await f.turn(null);
    await pool.query("DELETE FROM campaign_cast_characters WHERE campaign_id=$1", [f.scope.campaignId]);
    const job = await f.append();
    const rows = (await pool.query("SELECT id,origin->>'kind' AS kind FROM campaign_cast_characters WHERE campaign_id=$1", [f.scope.campaignId])).rows;
    expect(rows).toEqual([{ id: job.context_options.pointOfView.characterId, kind: "protagonist" }]);
  });

  it("freezes v21, V5 and the id for a switch", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden);
    const job = await f.append(mara);
    expect(job).toMatchObject(switchedTo(mara));
    expect(job.prompt_protocol_version).toContain("story-v21-character-status|current-continuity-v13");
    expect(job.generation_base_identity.pointOfViewProfileFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(job.prompt_snapshot)).toContain("story-v21-character-status");
  });

  it("switching back freezes v21 with the Starting Character's id", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden); await f.turn(mara);
    expect(await f.append(f.alden)).toMatchObject(switchedTo(f.alden));
  });

  it("an omitted id uses the default", async () => {
    const f = await campaign(), mara = await f.create("Mara");
    await f.turn(f.alden);
    expect(await f.append()).toMatchObject(switchedTo(f.alden));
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
    expect(await f.replace(mara)).toMatchObject(switchedTo(f.alden));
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

  describe("running the job", () => {
    // A worker claims the oldest job of any campaign.
    beforeEach(async () => { await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE status='queued'"); });
    const disabledIllustrations = { enabled: false, sourcePolicy: "off", matchingScope: "world", confidenceProfile: "balanced", repetitionWindow: 5, providerProfileId: null, model: "",
      size: "1024x1024", aspectRatio: "1:1", quality: "auto", outputFormat: "png", maxAttempts: 3, segmentWordCount: 10, imagesPerSegment: 1, segmentPromptMode: "direct",
      refinementPrompt: "disabled", defaultRefinementPrompt: "disabled", artStyle: "", negativePrompt: "", defaultNegativePrompt: "", updatedAt: null,
      campaignImageProviderProfileId: null, campaignTextProviderProfileId: null };
    const story = (narration: string) => JSON.stringify({ narration, choices: ["Knock.", "Wait.", "Call out.", "Leave."], custom_action_suggestion: "Listen at the door.",
      scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "Mara opens the harbor door for Alden.", canonical_facts: ["Alden gave Mara the harbor key."],
      superseded_facts: [], canonical_fact_updates: [], open_threads: [] });

    /** Runs the campaign's queued job with a synthetic provider. `during` runs while the provider is answering. */
    async function run(jobId: string, options: { during?: () => Promise<void>; narration?: string } = {}) {
      const requests: string[] = [], streamed: string[] = [], repository = createPostgresGenerationExecutionRepository(pool), workerId = "point-of-view";
      // The executor compares the provider with what submission froze.
      const profile = (await pool.query("SELECT base_url,request_timeout_ms,configuration FROM provider_profiles WHERE id=$1", [providerProfileId])).rows[0];
      const collaborators = {
        memory: memoryGeneration(pool, credentialSecret),
        illustration: { loadStreamingIllustrationConfig: async () => disabledIllustrations,
          createProvisionalSet: async (_pool: unknown, _scope: unknown, input: { visualReference: string }) => { streamed.push(input.visualReference); return null; }, createProvisionalSegment: async () => false,
          promoteProvisionalSet: async () => undefined, orphanProvisionalSet: async () => undefined, enqueueAcceptedTurnIllustrationSegments: async () => null },
        loadTextExecution: async () => ({ id: providerProfileId, name: "Point of view", providerRole: "text", providerType: "openai_compatible", model: "pov-test", contextWindowTokens: 32_768,
          authorityRevision: await withTransaction(pool, client => providerAuthorityRevision(client, ownerUserId, providerProfileId)),
          maxOutputTokens: 4_096, temperature: 0, requestTimeoutMs: profile.request_timeout_ms, configuration: toSafeProviderConfiguration(profile.configuration), endpointIdentity: sha256(profile.base_url),
          execute: async (request: { input?: string; onChunk?: (delta: string, accumulated: string) => Promise<void> }) => {
            requests.push(String(request.input));
            const content = story(options.narration ?? "You open the harbor door, and Alden steps in from the rain.");
            await request.onChunk?.(content, content);
            await options.during?.();
            return { content, responseId: randomUUID(), finishReason: "stop", outputLimited: false,
              modelInstanceId: "synthetic", usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 }, reportedCost: null, rawMetadata: {} };
          } }),
        promptFromSnapshot: (snapshot: Record<string, { content?: string }> | undefined, key: PromptTemplateKey) => snapshot?.[key]?.content ?? PROMPT_TEMPLATE_CATALOG[key].defaultContent,
        recordProfileCost: async () => null, attributeGenerationCostsToTurn: async () => undefined
      } as unknown as GenerationExecutionCollaborators;
      const claim = await repository.claimNext({ workerId, leaseSeconds: 60 });
      expect(claim?.jobId).toBe(jobId);
      await createGenerationExecutor({ pool, repository, collaborators }).execute({ workerId, leaseSeconds: 60, claim: claim! });
      return { requests, streamed, job: (await pool.query("SELECT status,error_code,recovery_metadata,result_turn_id FROM generation_jobs WHERE id=$1", [jobId])).rows[0] };
    }
    const enqueue = async (f: Campaign, characterId?: string) => (await f.jobs.enqueueAppend(f.scope, request(characterId))).id;
    const leaders = async (f: Campaign) => (await pool.query("SELECT pov_character_id FROM turns WHERE campaign_id=$1 ORDER BY turn_number", [f.scope.campaignId])).rows.map((row) => row.pov_character_id);
    const storyState = async (f: Campaign) => (await pool.query(`SELECT (SELECT json_agg(t ORDER BY t.turn_number) FROM turns t WHERE t.campaign_id=$1) AS turns,
      (SELECT json_agg(c.content ORDER BY c.id) FROM campaign_canonical_facts c WHERE c.campaign_id=$1) AS facts, (SELECT count(*) FROM campaign_cast_events WHERE campaign_id=$1) AS events,
      (SELECT active_turn_number FROM campaigns WHERE id=$1) AS active`, [f.scope.campaignId])).rows[0];

    /** The API refuses cast edits during a generation. This hides the job for the edit, to test an edit that slips through. */
    async function behind(jobId: string, edit: () => Promise<unknown>) {
      const { status } = (await pool.query("SELECT status FROM generation_jobs WHERE id=$1", [jobId])).rows[0];
      await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE id=$1", [jobId]);
      await edit();
      await pool.query("UPDATE generation_jobs SET status=$2 WHERE id=$1", [jobId, status]);
    }
    type Campaign = Awaited<ReturnType<typeof campaign>>;
    const lost = [
      ["an untick", "pov_not_eligible", async (f: Campaign, mara: string, _tomas: string) => f.eligible(mara, false)],
      ["a removal", "pov_character_unavailable", async (f: Campaign, mara: string, _tomas: string) => f.remove(mara)],
      ["a merge", "pov_character_unavailable", async (f: Campaign, mara: string, tomas: string) => f.merge(mara, tomas)]
    ] as const;
    const unavailable = (pointOfViewCode: string) => ({ status: "recoverable", error_code: "pov_character_unavailable", result_turn_id: null, recovery_metadata: { reason: "pov_character_unavailable", pointOfViewCode,
      diagnostic: { code: "pov_character_unavailable", operation: "story_generation", action: "discard_and_reenqueue" } } });

    it("sends the chosen character, writes their id on the turn and the Starting Character's on older null turns", async () => {
      const f = await campaign(), mara = await f.create("Mara");
      await f.turn(null); await f.turn(null);
      const { job, requests } = await run(await enqueue(f, mara));
      expect(job).toMatchObject({ status: "completed", error_code: null });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toContain("Point of view changes to Mara.\\nOpen the door.");
      expect(JSON.parse(requests[0]!).authoritative_context).toMatchObject({ selectedCharacterId: mara, selectedCharacterAuthority: { name: "Mara" }, cast: { characters: [{ name: "Alden" }] } });
      expect(await leaders(f)).toEqual([f.alden, f.alden, mara]);

      const back = await run(await enqueue(f, f.alden));
      expect(back.job.status).toBe("completed");
      expect(back.requests[0]).toContain("Point of view changes to Alden.");
      expect(await leaders(f)).toEqual([f.alden, f.alden, mara, f.alden]);
    });

    it("streamed illustrations show the character the job froze", async () => {
      const f = await campaign(), mara = await f.create("Mara", true, { "appearance.hair": "short black hair" });
      await storeStartingProfile(pool, f.scope.campaignId, { name: "Alden", profile: { appearance: { hair: "copper braid" } } });
      await f.turn(f.alden);
      const shown = async (characterId: string) => [...new Set((await run(await enqueue(f, characterId))).streamed)];
      await pool.query(`UPDATE provider_profiles SET configuration='{"streaming":true}' WHERE id=$1`, [providerProfileId]);
      try {
        expect(await shown(f.alden)).toEqual(["Name: Alden Hair: copper braid"]);
        expect(await shown(mara)).toEqual(["Name: Mara Hair: short black hair"]);
        expect(await shown(f.alden)).toEqual(["Name: Alden Hair: copper braid"]);
      } finally { await pool.query("UPDATE provider_profiles SET configuration='{}' WHERE id=$1", [providerProfileId]); }
    });

    it("commits a job without a switch", async () => {
      const f = await campaign();
      await f.turn(null);
      const jobId = await enqueue(f);
      expect((await pool.query("SELECT generation_base_identity->>'version' AS version FROM generation_jobs WHERE id=$1", [jobId])).rows[0].version).toBe("generation-base-v5");
      expect((await run(jobId)).job.status).toBe("completed");
      expect(await leaders(f)).toEqual([f.alden, f.alden]);
    });

    it.each([[false, "current-continuity-v12"], [true, "current-continuity-v13"]])("a job without (%s) or with history coverage goes from enqueue to commit as %s", async (historyCoverageEnabled, contextProtocol) => {
      const f = await campaign(), tomas = await f.create("Tomas");
      await f.turn(f.alden); await f.status(tomas, "missing");
      const jobId = (await application({ historyCoverageEnabled }).enqueueAppend(f.scope, generationRequestSchema.parse({ ...request(), action: "Look for Tomas." }))).id;
      expect((await pool.query("SELECT context_options#>>'{storyMemoryPolicy,contextProtocol}' AS protocol FROM generation_jobs WHERE id=$1", [jobId])).rows[0].protocol).toBe(contextProtocol);
      const { job, requests } = await run(jobId);
      expect(job).toMatchObject({ status: "completed", error_code: null });
      expect(JSON.parse(requests[0]!).authoritative_context.cast.characters).toMatchObject([{ name: "Tomas", fields: [{ field: "state.status", value: "missing" }, { field: "story.role" }] }]);
    });

    it("a status change between enqueue and commit makes the job stale", async () => {
      const f = await campaign(), tomas = await f.create("Tomas");
      await f.turn(f.alden);
      const jobId = await enqueue(f);
      const { job } = await run(jobId, { during: () => behind(jobId, () => f.status(tomas, "dead")) });
      expect(job).toMatchObject({ status: "failed" });
      expect((await pool.query("SELECT orchestration_private->'lastFailureDiagnostic'->>'code' AS code FROM generation_jobs WHERE id=$1", [jobId])).rows[0].code).toBe("stale_campaign");
      expect(await leaders(f)).toEqual([f.alden]);
    });

    it("a replacement keeps the turn's character, also after an untick", async () => {
      const f = await campaign(), mara = await f.create("Mara");
      await f.turn(f.alden); await f.turn(mara);
      await f.eligible(mara, false);
      const jobId = (await f.jobs.enqueueReplacement(f.scope, generationRetryLatestRequestSchema.parse({ ...request(), expectedCurrentTurnNumber: 2 }))).id;
      expect((await run(jobId)).job).toMatchObject({ status: "completed", error_code: null });
      expect(await leaders(f)).toEqual([f.alden, mara]);
    });

    it("the untick, remove and merge routes are refused while a job is unfinished", async () => {
      const f = await campaign(), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(f.alden);
      const jobId = await enqueue(f, mara);
      for (const [, , edit] of lost) await expect(edit(f, mara, tomas)).rejects.toMatchObject({ code: "cast_generation_active" });
      await application().cancel({ ownerUserId, jobId });
    });

    it.each(lost)("%s between submission and claim leaves the job recoverable and calls no provider", async (_name, code, edit) => {
      const f = await campaign(), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(f.alden);
      const jobId = await enqueue(f, mara);
      await behind(jobId, () => edit(f, mara, tomas));
      const { job, requests } = await run(jobId);
      expect(job).toMatchObject(unavailable(code));
      expect(JSON.stringify(job.recovery_metadata)).not.toContain("Mara");
      expect(requests).toEqual([]);
      expect(await leaders(f)).toEqual([f.alden]);
      await application().cancel({ ownerUserId, jobId });
    });

    it.each(lost)("%s between claim and commit leaves the job recoverable and changes nothing", async (_name, code, edit) => {
      const f = await campaign(), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(null);
      const jobId = await enqueue(f, mara);
      let before: unknown;
      const { job } = await run(jobId, { during: async () => { await behind(jobId, () => edit(f, mara, tomas)); before = await storyState(f); } });
      expect(job).toMatchObject(unavailable(code));
      expect(await storyState(f)).toEqual(before);

      // Retrying cannot help, because the cast has moved on. A new submission can.
      expect(projectSafeGenerationDiagnostic(job.recovery_metadata.diagnostic)).toMatchObject({ code: "pov_character_unavailable", action: "discard_and_reenqueue" });
      await expect(f.jobs.retry({ ownerUserId, jobId })).rejects.toMatchObject({ details: { reason: "retry_protocol_incompatible" } });
      await f.jobs.cancel({ ownerUserId, jobId });
      expect((await run(await enqueue(f, tomas))).job.status).toBe("completed");
      expect(await leaders(f)).toEqual([f.alden, tomas]);
    });

    it("another cast change between claim and commit still reports a changed campaign", async () => {
      const f = await campaign(), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(f.alden);
      const jobId = await enqueue(f, mara);
      const { job } = await run(jobId, { during: () => behind(jobId, () => f.eligible(tomas, false)) });
      expect(job).toMatchObject({ status: "failed" });
      expect((await pool.query("SELECT orchestration_private->'lastFailureDiagnostic'->>'code' AS code FROM generation_jobs WHERE id=$1", [jobId])).rows[0].code).toBe("stale_campaign");
      expect(await leaders(f)).toEqual([f.alden]);
    });

    it("holds a job whose frozen ids differ", async () => {
      const f = await campaign(), mara = await f.create("Mara"), tomas = await f.create("Tomas");
      await f.turn(f.alden);
      const jobId = await enqueue(f, mara);
      await pool.query("UPDATE generation_jobs SET context_options=jsonb_set(context_options,'{pointOfView,characterId}',to_jsonb($2::text)) WHERE id=$1", [jobId, tomas]);
      const { job, requests } = await run(jobId);
      expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible" });
      expect(requests).toEqual([]);
      await application().cancel({ ownerUserId, jobId });
    });

    it("a Chronicle rebuild gives a switched turn the entities its commit stored", async () => {
      const f = await campaign(), mara = await f.create("Mara");
      await f.turn(f.alden);
      expect((await run(await enqueue(f, mara))).job.status).toBe("completed");
      const stored = async () => ({
        memories: (await pool.query("SELECT memory_kind,content,entities,entity_ids FROM chronicle_memories WHERE campaign_id=$1 AND turn_id=(SELECT id FROM turns WHERE campaign_id=$1 AND turn_number=2) ORDER BY memory_kind,content", [f.scope.campaignId])).rows,
        facts: (await pool.query("SELECT content,entities,entity_ids FROM campaign_canonical_facts WHERE campaign_id=$1 ORDER BY content", [f.scope.campaignId])).rows
      });
      const committed = await stored(), worldVersionId = (await pool.query("SELECT world_version_id FROM campaigns WHERE id=$1", [f.scope.campaignId])).rows[0].world_version_id;
      expect(committed.facts[0].entities).toEqual(expect.arrayContaining(["Alden"]));
      await withTransaction(pool, (client) => memoryGeneration(pool, credentialSecret).rebuildCampaignMemories(client, { ...f.scope, worldVersionId }));
      expect(await stored()).toEqual(committed);
    });
  });
});
