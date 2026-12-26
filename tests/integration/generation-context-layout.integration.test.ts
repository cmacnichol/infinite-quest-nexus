import { CURRENT_TEXT_DIALECT_REVISION } from "../../packages/contracts/src/text-provider-capabilities.js";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { generationRequestSchema, generationRetryLatestRequestSchema } from "../../packages/contracts/src/generation.js";
import { PROMPT_TEMPLATE_CATALOG, type PromptTemplateKey } from "../../packages/contracts/src/prompt-library.js";
import { toSafeProviderConfiguration } from "../../packages/application/src/providers/index.js";
import { createPostgresCampaignCastRepository, ensureStartingCharacterCastRow } from "../../packages/database/src/campaign-cast-repository.js";
import { createPostgresGenerationExecutionRepository } from "../../packages/database/src/generation-execution-repository.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { providerAuthorityRevision } from "../../packages/database/src/provider-repository.js";
import { buildCanonicalChronicleFacts } from "../../packages/domain/src/chronicle-memory-helpers.js";
import { sha256 } from "../../packages/domain/src/index.js";
import { serializeProviderRequest, type ProviderRequest } from "../../packages/story-engine/src/index.js";
import { createApiGenerationApplication } from "../../services/runtime/src/generation-api-composition.js";
import { createGenerationExecutor, type GenerationExecutionCollaborators } from "../../services/runtime/src/generation-executor-adapter.js";
import { createPostgresChronicleGenerationTransactionPort } from "../../packages/database/src/chronicle-repository.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { createStoryContextPreview } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { apiProviderGraph } from "../helpers/provider-application-fixtures.js";
import { storeStartingProfile } from "../helpers/starting-profile.js";

const integration = process.env.TEST_DATABASE_URL ? describe : describe.skip;
const credentialSecret = "context-layout-test-secret";
const STABLE = "stable-prefix-v1";

integration("the frozen context layout", () => {
  let pool: DatabasePool, ownerUserId: string;
  const providerProfileId = randomUUID();
  beforeAll(async () => {
    pool = createDatabasePool(process.env.TEST_DATABASE_URL!, 8);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model,context_window_tokens,max_output_tokens,temperature,configuration)
      VALUES($1,$2,'Context layout','openai_compatible','text','http://127.0.0.1:9912','layout-test',32768,4096,0,'{}')`, [providerProfileId, ownerUserId]);
  }, 60_000);
  afterAll(async () => { await pool?.end(); });
  // A worker claims the oldest job of any campaign.
  beforeEach(async () => { await pool.query("UPDATE generation_jobs SET status='cancelled' WHERE status NOT IN ('completed','cancelled','failed')"); });

  const application = (historyCoverageEnabled = true) => createApiGenerationApplication(pool, apiProviderGraph(pool, credentialSecret).generation, undefined, {
    installedCapability: "r3", enforceEnabled: false, pointOfViewContextEnabled: true, castEditingEnabled: true, castDiscoveryEnabled: false, castContextEnabled: true,
    historyCoverageEnabled });

  async function campaign({ characterTracking = "track_and_use", style = "flexible_scene", facts = [] as string[] } = {}) {
    const worldId = randomUUID(), worldVersionId = randomUUID(), campaignId = randomUUID(), scope = { ownerUserId, campaignId };
    await pool.query("INSERT INTO worlds(id,owner_user_id,title) VALUES($1,$2,'Context layout')", [worldId, ownerUserId]);
    await pool.query("INSERT INTO world_versions(id,world_id,owner_user_id,version_number,content) VALUES($1,$2,$3,1,$4)",
      [worldVersionId, worldId, ownerUserId, JSON.stringify({ world: { title: "Context layout" } })]);
    await pool.query(`INSERT INTO campaigns(id,owner_user_id,world_version_id,title,active_turn_number,turn_control_style,character_tracking)
      VALUES($1,$2,$3,'Context layout',0,$5,$4)`, [campaignId, ownerUserId, worldVersionId, characterTracking, style]);
    await pool.query("INSERT INTO campaign_state(campaign_id,owner_user_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(campaign_id,owner_user_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3',review_mode='off'", [campaignId, ownerUserId]);
    await pool.query("INSERT INTO campaign_cast_state(owner_user_id,campaign_id) VALUES($1,$2) ON CONFLICT DO NOTHING", [ownerUserId, campaignId]);
    await withTransaction(pool, (client) => ensureStartingCharacterCastRow(client, scope));
    await storeStartingProfile(pool, campaignId, { name: "Alden", profile: { story: { role: "courier" } } });
    // Mara joins before the first turn, so a replaced turn can be hers.
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const fences = async () => { const current = await cast.current(scope); return { expectedCastRevision: current.revision, expectedBoundary: current.boundary, idempotencyKey: randomUUID() }; };
    const { id: mara, revision } = (await cast.create(scope, { ...await fences(), name: "Mara", aliases: [], profile: { "story.role": "harbor keeper" } })).character;
    await cast.edit(scope, mara, { ...await fences(), expectedCharacterRevision: revision, pointOfViewEligible: true } as never);
    const turnId = randomUUID(), snapshot = { canonicalFacts: facts, canonicalFactUpdates: [] };
    await pool.query("INSERT INTO turns(id,owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private,accepted_at) VALUES($1,$2,$3,1,'Look around.','You see the harbor.',$4,'2026-01-01T00:00:00Z')",
      [turnId, ownerUserId, campaignId, JSON.stringify(snapshot)]);
    await pool.query("INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private,accepted_at) VALUES($1,$2,2,'Wait.','The harbor is quiet.',$3,'2026-01-01T00:01:00Z')",
      [ownerUserId, campaignId, JSON.stringify({ canonicalFacts: [], canonicalFactUpdates: [] })]);
    const stored = buildCanonicalChronicleFacts({ campaignId, turnId, ...snapshot, entityCatalog: [] });
    for (const fact of stored) await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn)
      VALUES($1,$2,$3,$4,$5,1,$6,$7,lower($7),1)`, [fact.id, ownerUserId, campaignId, worldVersionId, turnId, fact.factIndex, fact.content]);
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [campaignId]);
    return { scope, mara, factIds: stored.map((fact) => fact.id) };
  }
  type Campaign = Awaited<ReturnType<typeof campaign>>;

  const body = (extra: Record<string, unknown> = {}, context: Record<string, unknown> = {}) => ({ action: "Open the door.", requestedInputMode: "scene", resolvedInputMode: "scene",
    providerProfileId, idempotencyKey: randomUUID(), context: { budgetTokens: 16_000, ...context }, ...extra });
  const append = async (f: Campaign, jobs = application(), extra: Record<string, unknown> = {}) => (await jobs.enqueueAppend(f.scope, generationRequestSchema.parse(body(extra)))).id;
  const options = async (jobId: string) => (await pool.query("SELECT context_options FROM generation_jobs WHERE id=$1", [jobId])).rows[0].context_options;
  /** The job as a build without this layout stores and reads it. */
  const withoutLayout = (jobId: string) => pool.query("UPDATE generation_jobs SET context_options=context_options-'contextLayout'-'historyRevision'-'castWireRevision' WHERE id=$1", [jobId]);
  /** The job as a build that sends the evidence IDs of character fields stores and reads it. */
  const withoutCastWireRevision = (jobId: string) => pool.query("UPDATE generation_jobs SET context_options=context_options-'castWireRevision' WHERE id=$1", [jobId]);
  /** Records what Mara wears in turn 2. The result is the ID of that observation. */
  async function observeCloak(f: Campaign): Promise<string> {
    const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
    const source = (await pool.query("SELECT id,narration FROM turns WHERE campaign_id=$1 AND turn_number=2", [f.scope.campaignId])).rows[0];
    return (await cast.applyBatch(f.scope, { boundary: (await cast.current(f.scope)).boundary, idempotencyKey: randomUUID(), commands: [
      { kind: "observe", characterId: f.mara, field: "state.clothing", value: "a grey cloak", mode: "fact", speakerCharacterId: null, supersedesObservationId: null,
        evidence: { kind: "turn", turnId: source.id, turnNumber: 2, narrationRevision: 0, sourceHash: sha256(source.narration), paragraphId: "p1", quote: source.narration } }
    ] })).observationIds[0]!;
  }
  const askMara = { action: "Ask Mara to open the door." };
  /** What submission froze. The job is then cancelled, so the campaign can take another. */
  const frozen = async (jobId: string) => {
    const value = await options(jobId);
    await application().cancel({ ownerUserId, jobId });
    return { layout: value.contextLayout, revision: value.historyRevision, cast: value.castWireRevision, protocol: value.storyMemoryPolicy?.contextProtocol };
  };

  const story = (updates: unknown[] = []) => JSON.stringify({ narration: "You open the harbor door, and Alden steps in from the rain.", choices: ["Knock.", "Wait.", "Call out.", "Leave."], custom_action_suggestion: "Listen at the door.",
    scratchpad: "", tracker_updates: [], image_prompt: "", continuity_summary: "The harbor door is open.", canonical_facts: updates.map((update) => (update as { content: string }).content),
    superseded_facts: [], canonical_fact_updates: updates, open_threads: [] });
  const illustrations = { enabled: false, sourcePolicy: "off", matchingScope: "world", confidenceProfile: "balanced", repetitionWindow: 5, providerProfileId: null, model: "",
    size: "1024x1024", aspectRatio: "1:1", quality: "auto", outputFormat: "png", maxAttempts: 3, segmentWordCount: 10, imagesPerSegment: 1, segmentPromptMode: "direct",
    refinementPrompt: "disabled", defaultRefinementPrompt: "disabled", artStyle: "", negativePrompt: "", defaultNegativePrompt: "", updatedAt: null,
    campaignImageProviderProfileId: null, campaignTextProviderProfileId: null };
  const provider = { id: providerProfileId, name: "Context layout", providerRole: "text", providerType: "openai_compatible", model: "layout-test", contextWindowTokens: 32_768, maxOutputTokens: 4_096, temperature: 0 };

  /** Claims and runs the queued job with a synthetic provider. `loseWorkerAfterDraft` ends the lease once the draft is validated. */
  async function run(jobId: string, settings: { content?: (request: ProviderRequest) => string; loseWorkerAfterDraft?: boolean; memory?: ReturnType<typeof memoryGeneration> } = {}) {
    const efforts: Array<string | null | undefined> = [];
    const requests: ProviderRequest[] = [], workerId = `layout-${randomUUID()}`, stored = createPostgresGenerationExecutionRepository(pool);
    const profile = (await pool.query("SELECT base_url,request_timeout_ms,configuration,provider_type,default_model FROM provider_profiles WHERE id=$1", [providerProfileId])).rows[0];
    const repository = { ...stored, saveOrchestration: async (...args: Parameters<typeof stored.saveOrchestration>) => {
      const saved = await stored.saveOrchestration(...args);
      if (settings.loseWorkerAfterDraft && saved && "validatedMainDraft" in args[1]) await pool.query("UPDATE generation_jobs SET lease_expires_at=now()-interval '1 second' WHERE id=$1", [jobId]);
      return saved;
    } };
    const collaborators = {
      memory: settings.memory ?? memoryGeneration(pool, credentialSecret),
      illustration: { loadStreamingIllustrationConfig: async () => illustrations, createProvisionalSet: async () => null, createProvisionalSegment: async () => false,
        promoteProvisionalSet: async () => undefined, orphanProvisionalSet: async () => undefined, enqueueAcceptedTurnIllustrationSegments: async () => null },
      loadTextExecution: async () => ({ ...provider, providerType: profile.provider_type, model: profile.default_model, requestTimeoutMs: profile.request_timeout_ms, configuration: toSafeProviderConfiguration(profile.configuration), endpointIdentity: sha256(profile.base_url),
        authorityRevision: await withTransaction(pool, client => providerAuthorityRevision(client, ownerUserId, providerProfileId)),
        execute: async (request: ProviderRequest, policy?: { frozenReasoningEffort?: string | null }) => {
          efforts.push(policy?.frozenReasoningEffort);
          requests.push(request);
          // A continuity review accepts only the answer to the exact body that it prepared.
          const review = String(request.input).includes('"protocol":"story-continuity-review-v1"');
          return { ...(review ? { preparedRequest: serializeProviderRequest({ ...provider, baseUrl: "" } as never, request) } : {}),
            content: settings.content?.(request) ?? story(), responseId: randomUUID(), finishReason: "stop", outputLimited: false, modelInstanceId: "synthetic",
            usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30, cachedInputTokens: 4, cacheWriteInputTokens: 2 }, reportedCost: null, rawMetadata: {} };
        } }),
      promptFromSnapshot: (snapshot: Record<string, { content?: string }> | undefined, key: PromptTemplateKey) => snapshot?.[key]?.content ?? PROMPT_TEMPLATE_CATALOG[key].defaultContent,
      recordProfileCost: async () => null, attributeGenerationCostsToTurn: async () => undefined
    } as unknown as GenerationExecutionCollaborators;
    const claim = await repository.claimNext({ workerId, leaseSeconds: 60 });
    expect(claim?.jobId).toBe(jobId);
    await createGenerationExecutor({ pool, repository, collaborators }).execute({ workerId, leaseSeconds: 60, claim: claim! });
    const job = (await pool.query("SELECT status,error_code,attempts,recovery_metadata FROM generation_jobs WHERE id=$1", [jobId])).rows[0];
    return { requests, job, efforts };
  }
  const sentKeys = (request: ProviderRequest) => Object.keys(JSON.parse(String(request.input)).authoritative_context);
  const factsFirst = (request: ProviderRequest) => { const keys = sentKeys(request); return keys.indexOf("protectedFacts") < keys.indexOf("selectedCharacterId"); };
  const turnCount = async (f: Campaign) => (await pool.query("SELECT count(*)::int AS count FROM turns WHERE campaign_id=$1 AND turn_number=3", [f.scope.campaignId])).rows[0].count;

  it("append and replace-latest freeze the layout, with and without a switch", async () => {
    const f = await campaign(), { mara } = f;
    const expected = { layout: STABLE, revision: 2, cast: 2, protocol: "current-continuity-v13" };
    expect(await frozen(await append(f))).toEqual(expected);
    expect(await frozen(await append(f, application(), { pointOfViewCharacterId: mara }))).toEqual(expected);
    const replace = async () => (await application().enqueueReplacement(f.scope, generationRetryLatestRequestSchema.parse({ ...body(), expectedCurrentTurnNumber: 2 }))).id;
    expect(await frozen(await replace())).toEqual(expected);
    await pool.query("UPDATE turns SET pov_character_id=$2 WHERE campaign_id=$1 AND turn_number=2", [f.scope.campaignId, mara]);
    const switched = await replace();
    expect((await options(switched)).pointOfView).toEqual({ characterId: mara });
    expect(await frozen(switched)).toEqual(expected);
  });

  it("freezes typed evidence without changing the layout when history coverage is off", async () => {
    const f = await campaign(), untracked = await campaign({ characterTracking: "off" });
    expect(await frozen(await append(f, application(false)))).toEqual({ layout: undefined, revision: 2, cast: 2, protocol: "current-continuity-v12" });
    const expected = { layout: undefined, revision: 2, cast: undefined, protocol: "current-continuity-v3" };
    expect(await frozen(await append(untracked))).toEqual(expected);
    const replacement = await application().enqueueReplacement(untracked.scope,
      generationRetryLatestRequestSchema.parse({ ...body(), expectedCurrentTurnNumber: 2 }));
    expect(await frozen(replacement.id)).toEqual(expected);
    for (const capability of ["r1", "r2"]) {
      await pool.query("UPDATE campaign_story_memory_enrollments SET capability=$2 WHERE campaign_id=$1", [untracked.scope.campaignId, capability]);
      expect(await frozen(await append(untracked))).toEqual(expected);
    }
    await pool.query("DELETE FROM campaign_story_memory_enrollments WHERE campaign_id=$1", [untracked.scope.campaignId]);
    expect(await frozen(await append(untracked))).toEqual({ layout: undefined, revision: undefined, cast: undefined, protocol: undefined });
  });

  it.each([1, 2])("keeps v3 Story Memory on the original layout and replays evidence revision %i", async revision => {
    const f = await campaign({ characterTracking: "off" });
    await pool.query(`INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private)
      SELECT $1,$2,n,'Wait.','The mist deepens.','{}'::jsonb FROM generate_series(3,5) n`, [ownerUserId, f.scope.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=5 WHERE id=$1", [f.scope.campaignId]);
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
      SELECT t.owner_user_id,t.campaign_id,c.world_version_id,t.id,'turn_fiction',1,
        'Turn 1' || chr(10) || 'Player action: ' || t.action || chr(10) || 'Narration: ' || t.narration,20,1
      FROM turns t JOIN campaigns c ON c.id=t.campaign_id WHERE t.campaign_id=$1 AND t.turn_number=1`, [f.scope.campaignId]);
    if (revision === 2) {
      await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [f.scope.campaignId, providerProfileId]);
      const memory = memoryGeneration(pool, credentialSecret);
      const preview = createStoryContextPreview(pool, { storyMemoryCapability: "r3", castContextEnabled: true }, {
        ...memory,
        loadGenerationCandidates(...args) {
          // The v3 worker does not reserve recent turns before bounded retrieval.
          expect(args[3]).toBeUndefined();
          return memory.loadGenerationCandidates(...args);
        }
      });
      const result = await preview(ownerUserId, f.scope.campaignId, { query: "Open the door.", inputMode: "scene" });
      expect(result.estimate?.chronicleTurns).toEqual([1]);
    }
    const jobId = await append(f);
    if (revision === 1) await withoutLayout(jobId);
    const interrupted = await run(jobId, { loseWorkerAfterDraft: true });
    const authority = JSON.parse(String(interrupted.requests[0]!.input)).authoritative_context;
    expect(authority).not.toHaveProperty("storyLedger");
    expect(authority).not.toHaveProperty("protectedFacts");
    expect(authority.chronicle).toMatchObject([revision === 2
      ? { inputMode: "action", intent: "Look around.", contentRole: "accepted_narration", content: "You see the harbor." }
      : { content: "Turn 1\nPlayer action: Look around.\nNarration: You see the harbor." }]);
    const resumed = await run(jobId);
    expect(resumed.requests).toEqual([]);
    expect(resumed.job).toMatchObject({ status: "completed", error_code: null });
  });

  it("a client cannot set the layout", async () => {
    const f = await campaign();
    const request = generationRequestSchema.parse(body({ contextLayout: STABLE, historyRevision: 99, castWireRevision: 99 }, { contextLayout: STABLE, historyRevision: 99, castWireRevision: 99, routeSettingsSource: "profile" }));
    expect(JSON.stringify(request)).not.toContain("castWireRevision");
    expect(JSON.stringify(request)).not.toContain("historyRevision");
    expect(JSON.stringify(request)).not.toContain("routeSettingsSource");
    expect(JSON.stringify(request)).not.toContain("contextLayout");
    expect(await options((await application(false).enqueueAppend(f.scope, request)).id)).not.toHaveProperty("contextLayout");
  });

  it("append and replace-latest freeze the current dialect revision, which a client cannot set", async () => {
    const revision = async (jobId: string) => (await options(jobId)).dialectRevision;
    expect(await revision(await append(await campaign()))).toBe(CURRENT_TEXT_DIALECT_REVISION);
    expect(await revision(await append(await campaign(), application(false)))).toBe(CURRENT_TEXT_DIALECT_REVISION);
    const replaced = await application().enqueueReplacement((await campaign()).scope, generationRetryLatestRequestSchema.parse({ ...body(), expectedCurrentTurnNumber: 2 }));
    expect(await revision(replaced.id)).toBe(CURRENT_TEXT_DIALECT_REVISION);
    const request = generationRequestSchema.parse(body({ dialectRevision: 99 }, { dialectRevision: 99 }));
    expect(await revision((await application().enqueueAppend((await campaign()).scope, request)).id)).toBe(CURRENT_TEXT_DIALECT_REVISION);
  });

  it("freezes compatible Chat options from the profile on append and replace, ignoring browser input", async () => {
    const update = (configuration: object) => pool.query("UPDATE provider_profiles SET configuration=$2 WHERE id=$1", [providerProfileId, configuration]);
    try {
      await update({ chatCompletions: { preset: "modern", streamUsageOption: true } });
      const replace = await application().enqueueReplacement((await campaign()).scope, generationRetryLatestRequestSchema.parse({ ...body(), expectedCurrentTurnNumber: 2 }));
      const appendId = await append(await campaign());
      await update({});
      for (const id of [appendId, replace.id]) {
        expect((await options(id)).chatCompletions).toMatchObject({ preset: "modern", streamUsageOption: true, instructionRole: "developer" });
      }
      const request = generationRequestSchema.parse(body({ chatCompletions: { preset: "modern" } }));
      expect(await options((await application().enqueueAppend((await campaign()).scope, request)).id)).not.toHaveProperty("chatCompletions");
    } finally {
      await update({});
    }
  });

  it("append and replace-latest freeze a five-minute cache lifetime from an Anthropic profile, which a client cannot set", async () => {
    const lifetime = async (jobId: string) => (await options(jobId)).promptCacheLifetime;
    const profile = (providerType: string, configuration: object) => pool.query("UPDATE provider_profiles SET provider_type=$2, configuration=$3 WHERE id=$1", [providerProfileId, providerType, JSON.stringify(configuration)]);
    const replace = async () => (await application().enqueueReplacement((await campaign()).scope, generationRetryLatestRequestSchema.parse({ ...body(), expectedCurrentTurnNumber: 2 }))).id;
    try {
      await profile("anthropic", { textResponseFormatPolicy: "legacy", promptCacheLifetime: "5m" });
      expect(await lifetime(await append(await campaign()))).toBe("5m");
      expect(await lifetime(await replace())).toBe("5m");
      // One hour is the default and is frozen as no value.
      await profile("anthropic", { textResponseFormatPolicy: "legacy", promptCacheLifetime: "1h" });
      expect(await options(await append(await campaign()))).not.toHaveProperty("promptCacheLifetime");
      const request = generationRequestSchema.parse(body({ promptCacheLifetime: "5m" }, { promptCacheLifetime: "5m" }));
      expect(await options((await application().enqueueAppend((await campaign()).scope, request)).id)).not.toHaveProperty("promptCacheLifetime");
      // Only an Anthropic request carries a marker with a lifetime.
      await profile("openai_compatible", { promptCacheLifetime: "5m" });
      expect(await options(await append(await campaign()))).not.toHaveProperty("promptCacheLifetime");
    } finally {
      await profile("openai_compatible", {});
    }
  });

  it("freezes native reasoning effort on append and replace and replays after a profile change", async () => {
    const update = (type: string, model: string, configuration: object) =>
      pool.query("UPDATE provider_profiles SET provider_type=$2, default_model=$3, configuration=$4 WHERE id=$1", [providerProfileId, type, model, configuration]);
    try {
      await update("openai", "gpt-5.4", { reasoningEffort: "low", textResponseFormatPolicy: "legacy" });
      const jobId = await append(await campaign());
      const replace = await application().enqueueReplacement((await campaign()).scope, generationRetryLatestRequestSchema.parse({ ...body({ reasoningEffort: "high" }), expectedCurrentTurnNumber: 2 }));
      await update("openai", "gpt-5.4", { reasoningEffort: "high", textResponseFormatPolicy: "legacy" });
      for (const id of [jobId, replace.id]) expect((await options(id)).reasoningEffort).toBe("low");
      const { requests, job, efforts } = await run(jobId);
      expect(job).toMatchObject({ status: "completed", error_code: null });
      expect(requests.length).toBeGreaterThan(0);
      expect(new Set(efforts)).toEqual(new Set(["low"]));
    } finally {
      await update("openai_compatible", "layout-test", {});
    }
  });

  it("a worker refuses malformed frozen reasoning settings before dispatch", async () => {
    const jobId = await append(await campaign());
    await pool.query(`UPDATE generation_jobs SET context_options=context_options||'{"reasoningEffort":"invalid"}' WHERE id=$1`, [jobId]);
    const { requests, job } = await run(jobId);
    expect(requests).toEqual([]);
    expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible" });
  });

  it("replays a compatible profile's frozen settings even when the saved preset changes", async () => {
    const update = (configuration: object) => pool.query("UPDATE provider_profiles SET configuration=$2 WHERE id=$1", [providerProfileId, configuration]);
    try {
      await update({ chatCompletions: { preset: "modern" } });
      const jobId = await append(await campaign());
      await update({ chatCompletions: { preset: "legacy" } });
      const { requests, job } = await run(jobId);
      expect(job).toMatchObject({ status: "completed", error_code: null });
      expect(requests.length).toBeGreaterThan(0);
    } finally {
      await update({});
    }
  });

  it("a worker that claims a job with malformed frozen Chat settings refuses it before any provider call", async () => {
    const jobId = await append(await campaign());
    await pool.query(`UPDATE generation_jobs SET context_options=context_options||'{"chatCompletions":{"preset":"invalid"}}' WHERE id=$1`, [jobId]);
    const { requests, job } = await run(jobId);
    expect(requests).toEqual([]);
    expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible" });
  });

  it("a worker that claims a job with an unknown cache lifetime refuses it before any provider call", async () => {
    const f = await campaign(), jobId = await append(f);
    await pool.query(`UPDATE generation_jobs SET context_options=context_options||'{"promptCacheLifetime":"30m"}' WHERE id=$1`, [jobId]);
    const { requests, job } = await run(jobId);
    expect(requests).toEqual([]);
    expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible" });
  });

  it("a worker that claims a job with an unknown dialect revision refuses it before any provider call", async () => {
    const f = await campaign(), jobId = await append(f);
    await pool.query(`UPDATE generation_jobs SET context_options=context_options||'{"dialectRevision":99}' WHERE id=$1`, [jobId]);
    const { requests, job } = await run(jobId);
    expect(requests).toEqual([]);
    expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible" });
  });

  it("a job from before dialect revisions runs as the first revision", async () => {
    const f = await campaign(), jobId = await append(f);
    await pool.query("UPDATE generation_jobs SET context_options=context_options-'dialectRevision' WHERE id=$1", [jobId]);
    const { requests, job } = await run(jobId);
    expect(requests.length).toBeGreaterThan(0);
    expect(requests.every((sent) => sent.dialectRevision === undefined)).toBe(true);
    expect(job.error_code).not.toBe("generation_checkpoint_incompatible");
  });

  it.each([{ contextLayout: "stable-prefix-v9" }, { historyRevision: 99 }, { castWireRevision: 99 }])("a worker refuses unknown layout, history or cast markers %j before any provider call", async marker => {
    const f = await campaign(), jobId = await append(f);
    await pool.query("UPDATE generation_jobs SET context_options=context_options||$2::jsonb WHERE id=$1", [jobId, marker]);
    const { requests, job } = await run(jobId);
    expect(requests).toEqual([]);
    expect(job).toMatchObject({ status: "recoverable", error_code: "generation_checkpoint_incompatible", recovery_metadata: { reason: "generation_base_identity_policy_invalid" } });
  });

  it("a job from before the layout keeps the original order", async () => {
    const before = await campaign(), after = await campaign();
    const queuedBefore = await append(before);
    await withoutLayout(queuedBefore);
    const old = await run(queuedBefore);
    expect(old.job).toMatchObject({ status: "completed", error_code: null });
    expect(factsFirst(old.requests[0]!)).toBe(false);
    const stable = await run(await append(after));
    expect(stable.job).toMatchObject({ status: "completed", error_code: null });
    expect(sentKeys(stable.requests[0]!).slice(0, 6)).toEqual(["authoritativeRules", "worldCanon", "protectedFacts", "protectedFactsOmitted", "storyLedger", "selectedCharacterId"]);
  });

  it.each([1, 2])("replays revision %i with the frozen option policy and no duplicate recent evidence", async revision => {
    const f = await campaign({ facts: Array.from({ length: 90 }, (_, n) =>
      `The harbor clerk entered ship ${n} in the registry at the east pier before the autumn storms.`) });
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
      SELECT t.owner_user_id,t.campaign_id,c.world_version_id,t.id,'turn_fiction',1,
        'Turn 1' || chr(10) || 'Player action: ' || t.action || chr(10) || 'Narration: ' || t.narration,20,1
      FROM turns t JOIN campaigns c ON c.id=t.campaign_id WHERE t.campaign_id=$1 AND t.turn_number=1`, [f.scope.campaignId]);
    const jobId = await append(f);
    if (revision === 1) await pool.query("UPDATE generation_jobs SET context_options=context_options-'historyRevision' WHERE id=$1", [jobId]);
    const lost = await run(jobId, { loseWorkerAfterDraft: true });
    const context = JSON.parse(String(lost.requests[0]!.input)).authoritative_context;
    expect(context.recentTurns.map((turn: { turnNumber: number }) => turn.turnNumber)).toEqual(revision === 2 ? [1] : []);
    if (revision === 2) {
      expect(context.storyLedger).toMatchObject({ omittedThroughTurn: null, entries: [] });
      expect(JSON.stringify(context.chronicle)).not.toContain("You see the harbor.");
    }
    const resumed = await run(jobId);
    expect(resumed.requests).toEqual([]);
    expect(resumed.job).toMatchObject({ status: "completed", error_code: null, attempts: 2 });
    expect(await turnCount(f)).toBe(1);
  });

  it.each(["append", "replace_latest"])("returns the frozen Story context settings and ignores deprecated %s choices", async operation => {
    const f = await campaign(), jobs = application();
    const request = body({ expectedCurrentTurnNumber: 2 }, { recentTurns: 99, compression: "summary", budgetTokens: 512 });
    const submit = () => operation === "append" ? jobs.enqueueAppend(f.scope, generationRequestSchema.parse(request))
      : jobs.enqueueReplacement(f.scope, generationRetryLatestRequestSchema.parse(request));
    const queued = await submit();
    expect(queued.effectiveContext).toMatchObject({ budgetTokens: 32_000, recentTurnTarget: 3, protectsLatestScene: true,
      earlierTurnWindow: 11, retrievalRecentTurns: 8, compression: "full", excerptPolicy: "verified_spans_v1",
      deprecatedRequestFields: ["budgetTokens", "compression", "recentTurns"] });
    expect((await submit()).effectiveContext).toEqual(queued.effectiveContext);
    const actual = await options(queued.id);
    expect(actual).not.toHaveProperty("recentTurns");
    expect(actual).not.toHaveProperty("compression");
    const executed = await run(queued.id);
    const context = JSON.parse(String(executed.requests[0]!.input)).authoritative_context;
    expect(context.currentScene.narration).toBe(operation === "append" ? "The harbor is quiet." : "You see the harbor.");
    expect(context.recentTurns).toHaveLength(operation === "append" ? 1 : 0);
    expect(context.storyLedger.omittedThroughTurn).toBeNull();
    expect(executed.job.status).toBe("completed");
  });

  it.each([8_000, 32_000])("previews the serialized Story selection read-only and reads reported cache counts at %i", async budgetTokens => {
    const f = await campaign({ facts: ["The harbor charter is sealed."] });
    await pool.query(`INSERT INTO turns(owner_user_id,campaign_id,turn_number,input_mode,action,narration,state_snapshot_private)
      SELECT $1,$2,n,'action','Check the door.','The gate remains closed.','{}' FROM generate_series(3,6) n`, [ownerUserId, f.scope.campaignId]);
    await pool.query("UPDATE campaigns SET active_turn_number=6 WHERE id=$1", [f.scope.campaignId]);
    await pool.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
      SELECT $1,$2,id,1,'A bell rings by the harbor door.',$3,'user_edit',$1 FROM turns WHERE campaign_id=$2 AND turn_number=1`,
      [ownerUserId, f.scope.campaignId, sha256("You see the harbor.")]);
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
      SELECT t.owner_user_id,t.campaign_id,c.world_version_id,t.id,'turn_fiction',t.turn_number,
        'Turn ' || t.turn_number || chr(10) || 'Player action: ' || t.action || chr(10) || 'Narration: ' ||
        CASE WHEN t.turn_number=1 THEN 'A bell rings by the harbor door.' ELSE t.narration END,20,1
      FROM turns t JOIN campaigns c ON c.id=t.campaign_id WHERE t.campaign_id=$1`, [f.scope.campaignId]);
    await pool.query("UPDATE campaigns SET text_provider_profile_id=$2 WHERE id=$1", [f.scope.campaignId, providerProfileId]);
    // Resolve a dedicated profile, then fail its embedding call. Both planner passes must agree on lexical fallback.
    const embedding = randomUUID();
    await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model)
      VALUES($1,$2,$3,'openai_compatible','embedding','http://fixture.invalid/v1','embed-layout')`, [embedding, ownerUserId, embedding]);
    await pool.query(`INSERT INTO campaign_memory_configs(campaign_id,owner_user_id,embedding_enabled,
      embedding_provider_profile_id,embedding_model,retrieval_implementation) VALUES($1,$2,true,$3,'embed-layout','legacy_hybrid')`,
      [f.scope.campaignId, ownerUserId, embedding]);
    const memory = createPostgresChronicleGenerationTransactionPort({ embeddings: {
      async resolve() { return { status: "resolved" as const, resolutionSource: "dedicated_embedding" as const,
        resolvedRole: "embedding" as const, providerProfileId: embedding, providerType: "openai_compatible", model: "embed-layout" }; },
      async load() { return { id: embedding, model: "embed-layout", providerType: "openai_compatible",
        async embed() { throw new Error("offline synthetic provider"); } }; },
      async embed(profile, documents) { return profile.embed(documents); },
      async fingerprint() { return "synthetic-layout-provider"; },
      async recordHealth() {}, async recordCost() { return null; }, logDiagnostic() {}
    } });
    const preview = createStoryContextPreview(pool, { castContextEnabled: true, castEditingEnabled: true,
      storyMemoryCapability: "r3", storyMemoryEnforceEnabled: false, historyCoverageEnabled: true }, memory);
    if (budgetTokens === 8_000) {
      await pool.query("UPDATE campaign_story_memory_enrollments SET review_mode='observe' WHERE campaign_id=$1", [f.scope.campaignId]);
    }
    const execution = { memory, content: (request: ProviderRequest) => String(request.input).startsWith('{"authoritative_context"')
      ? story() : JSON.stringify({ version: "story-continuity-review-v1", verdict: "pass", findings: [] }) };
    const input = { query: "Open the door.", inputMode: "scene" as const, budgetTokens };
    const inspect = () => preview(ownerUserId, f.scope.campaignId, input);
    await expect(preview(randomUUID(), f.scope.campaignId, input)).rejects.toMatchObject({ statusCode: 404 });
    const before = await inspect();
    expect(before.last).toBeNull();
    expect((await pool.query("SELECT id FROM generation_jobs WHERE campaign_id=$1", [f.scope.campaignId])).rowCount).toBe(0);
    const jobId = await append(f);
    // Simulate a persisted campaign target below today's UI minimum.
    await pool.query("UPDATE generation_jobs SET context_options=jsonb_set(context_options,'{budgetTokens}',to_jsonb($2::int)) WHERE id=$1", [jobId, budgetTokens]);
    const { requests, job } = await run(jobId, execution);
    expect(job.status).toBe("completed");
    const sent = JSON.parse(String(requests[0]!.input)).authoritative_context;
    const after = await inspect();
    expect(before.estimate?.recentTurns).toEqual(sent.recentTurns.map((row: {turnNumber:number}) => row.turnNumber));
    expect(before.estimate?.chronicleTurns).toEqual(sent.chronicle.map((row: {ordinal:number}) => row.ordinal));
    expect(before.estimate?.chronicleTurns).toContain(1);
    expect(JSON.stringify(sent.chronicle)).toContain("A bell rings by the harbor door.");
    expect(before.estimate?.retrieval).toMatchObject({ effectiveMode: "lexical_only", providerCallOutcome: "failed" });
    expect(after.last?.plan?.retrieval).toEqual(before.estimate?.retrieval);
    expect(after.last?.plan?.sections).toEqual(before.estimate?.sections);
    if (budgetTokens === 8_000) {
      expect(requests).toHaveLength(2);
      expect(before.estimate?.reviewerTokens).toBeGreaterThan(0);
      expect(after.last?.plan?.reviewerTokens).toBe(before.estimate?.reviewerTokens);
      expect(after.last?.plan?.reviewerLimit).toBe(before.estimate?.reviewerLimit);
    }
    expect(after.last?.cache).toMatchObject({ inputTokens: 10, cachedInputTokens: 4, cacheWriteInputTokens: 2, reusePercent: 40 });
    expect(JSON.stringify(after)).not.toMatch(/charter is sealed|harbor is quiet|Open the door|scratchpad|context-layout-test-secret|You open|requestBody/i);
    const next = await run(await append(f), execution);
    expect(next.job.status).toBe("completed");
    const pair = await inspect();
    expect(pair.last?.turnNumber).toBe(8);
    expect(pair.last?.cache).toMatchObject({ comparison: "adjacent_append", elapsedSeconds: expect.any(Number), firstChange: expect.any(String) });
    expect((await preview(ownerUserId, f.scope.campaignId, { ...input, turnNumber: 7 })).last).toEqual(after.last);
  });

  it("a validated draft resumes on another worker without a second provider call", async () => {
    const f = await campaign(), jobId = await append(f);
    const lost = await run(jobId, { loseWorkerAfterDraft: true });
    expect(lost.requests).toHaveLength(1);
    expect(await turnCount(f)).toBe(0);
    const resumed = await run(jobId);
    expect(resumed.requests).toEqual([]);
    expect(resumed.job).toMatchObject({ status: "completed", error_code: null, attempts: 2 });
    expect(await turnCount(f)).toBe(1);
  });

  it("a validated draft is refused when the order it was sent in is gone", async () => {
    // What a build without this layout does with the job: it rebuilds the original order.
    const f = await campaign(), jobId = await append(f);
    await run(jobId, { loseWorkerAfterDraft: true });
    await withoutLayout(jobId);
    const resumed = await run(jobId);
    expect(resumed.requests).toEqual([]);
    expect(resumed.job.error_code).toBe("generation_checkpoint_incompatible");
    expect(await turnCount(f)).toBe(0);
  });

  it("a recovery request starts with the original input", async () => {
    const f = await campaign({ style: "flexible_action" }), jobId = await append(f);
    const coverage = (covered: boolean) => (request: ProviderRequest) => String(request.input).startsWith('{"authoritative_context"') ? story()
      : JSON.stringify({ covered, missing_required_beats: covered ? [] : ["The door opens."], contradictions: [] });
    const first = await run(jobId, { content: coverage(false) });
    const review = await application().getReview({ ownerUserId, jobId });
    expect(review.stage).toBe("scene_coverage");
    await application().decideReview({ ownerUserId, jobId }, { reviewId: review.reviewId, revision: review.revision, decision: "retry" });
    const second = await run(jobId, { content: coverage(true) });
    expect(second.job).toMatchObject({ status: "completed", error_code: null });
    const messages = (request: ProviderRequest) => JSON.parse(serializeProviderRequest(provider as never, request).body).messages as { role: string; content: string }[];
    const original = messages(first.requests[0]!), rewrite = second.requests.find((request) => request.recoveryInput)!;
    expect(messages(rewrite).length).toBeGreaterThan(original.length);
    expect(messages(rewrite).slice(0, original.length)).toEqual(original);
    expect(factsFirst(rewrite)).toBe(true);
  });

  it("accepts a superseded fact that was sent, and refuses one that was not", async () => {
    const f = await campaign({ facts: ["The harbor lamp is lit."] }), other = await campaign();
    const sentFact = f.factIds[0]!, unsentFact = randomUUID();
    // An active fact that its turn does not record is withheld from the prompt.
    await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn)
      SELECT $1,t.owner_user_id,t.campaign_id,c.world_version_id,t.id,1,0,'The harbor bell is cracked.','the harbor bell is cracked.',1
        FROM turns t JOIN campaigns c ON c.id=t.campaign_id WHERE t.campaign_id=$2 AND t.turn_number=1`, [unsentFact, other.scope.campaignId]);
    const active = async (id: string) => (await pool.query("SELECT valid_until_turn IS NULL AS active FROM campaign_canonical_facts WHERE id=$1", [id])).rows[0].active;
    const supersede = (id: string) => story([{ content: "The harbor lamp is dark.", supersedes_fact_ids: [id] }]);
    const accepted = await run(await append(f), { content: () => supersede(sentFact) });
    expect(String(accepted.requests[0]!.input)).toContain(sentFact);
    expect(accepted.job).toMatchObject({ status: "completed", error_code: null });
    expect(await active(sentFact)).toBe(false);

    const refused = await run(await append(other), { content: () => supersede(unsentFact) });
    expect(String(refused.requests[0]!.input)).not.toContain(unsentFact);
    expect(refused.job.status).not.toBe("completed");
    expect(await active(unsentFact)).toBe(true);
    expect(await turnCount(other)).toBe(0);
  });

  it.each([1, 2])("keeps a turn that takes the evidence ID of a recorded character field for a fact ID (cast wire revision %i)", async revision => {
    const f = await campaign({ facts: ["The harbor lamp is lit."] }), observationId = await observeCloak(f);
    const stored = async () => ({
      facts: (await pool.query("SELECT content,valid_until_turn FROM campaign_canonical_facts WHERE campaign_id=$1 ORDER BY content", [f.scope.campaignId])).rows,
      observations: (await pool.query("SELECT id,value FROM campaign_cast_observations WHERE campaign_id=$1", [f.scope.campaignId])).rows
    });

    const jobId = await append(f, undefined, askMara);
    if (revision === 1) await withoutCastWireRevision(jobId);
    const accepted = await run(jobId, {
      content: () => story([{ content: "Mara has put her cloak away.", supersedes_fact_ids: [observationId] }])
    });
    const sent = String(accepted.requests[0]!.input);
    expect(sent).toContain("a grey cloak");
    // A job from before the revision offers this ID, which is why a model names it. A new job does not show it.
    if (revision === 1) expect(sent).toContain(`"evidenceId":"${observationId}:state.clothing"`);
    else expect(sent).not.toContain(observationId);
    expect(accepted.job).toMatchObject({ status: "completed", error_code: null });
    expect(await stored()).toEqual({
      facts: [{ content: "Mara has put her cloak away.", valid_until_turn: null }, { content: "The harbor lamp is lit.", valid_until_turn: null }],
      observations: [{ id: observationId, value: "a grey cloak" }]
    });
    expect((await pool.query("SELECT state_snapshot_private->'canonicalFactUpdates' AS updates FROM turns WHERE campaign_id=$1 AND turn_number=3", [f.scope.campaignId])).rows)
      .toEqual([{ updates: [{ content: "Mara has put her cloak away.", supersedesFactIds: [] }] }]);
  });

  it("replays a job from before the cast wire revision, and refuses a draft whose cast block is gone", async () => {
    const old = await campaign(), oldCloak = await observeCloak(old), oldJob = await append(old, undefined, askMara);
    await withoutCastWireRevision(oldJob);
    const lost = await run(oldJob, { loseWorkerAfterDraft: true });
    expect(String(lost.requests[0]!.input)).toContain(`${oldCloak}:state.clothing`);
    const resumed = await run(oldJob);
    expect(resumed.requests).toEqual([]);
    expect(resumed.job).toMatchObject({ status: "completed", error_code: null, attempts: 2 });

    // What an earlier build does with a new job: it sends the IDs again, so the draft no longer matches its request.
    const rolledBack = await campaign();
    await observeCloak(rolledBack);
    const newJob = await append(rolledBack, undefined, askMara);
    expect((await run(newJob, { loseWorkerAfterDraft: true })).requests).toHaveLength(1);
    await withoutCastWireRevision(newJob);
    const refused = await run(newJob);
    expect(refused.requests).toEqual([]);
    expect(refused.job.error_code).toBe("generation_checkpoint_incompatible");
    expect(await turnCount(rolledBack)).toBe(0);
  });

  it("gives the continuity review the evidence of a character field without showing its ID", async () => {
    const f = await campaign(), observationId = await observeCloak(f);
    await pool.query("UPDATE campaign_story_memory_enrollments SET review_mode='observe' WHERE campaign_id=$1", [f.scope.campaignId]);
    const jobId = await append(f, undefined, askMara);
    // The reviewer cites the entry that carries the cloak.
    const { requests, job } = await run(jobId, { content: (request) => {
      const input = JSON.parse(String(request.input));
      if (input.protocol !== "story-continuity-review-v1") return story();
      const cited = input.evidence.find((entry: { content: string }) => entry.content.startsWith('{"authority":"observation","field":"state.clothing"'));
      const quote = input.draft.narration.slice(0, 3);
      return JSON.stringify({ version: "story-continuity-review-v1", verdict: "conflict", findings: [{ kind: "contradiction", category: "object_state", severity: "contradiction",
        basis: { kind: "source", evidenceId: cited.id, quote: "a grey cloak" }, output: { path: "/narration", start: 0, end: 3, quote }, explanation: "The cloak is missing." }] });
    } });
    expect(job).toMatchObject({ status: "completed", error_code: null });
    expect(requests).toHaveLength(2);
    expect(requests.map((request) => String(request.input)).join("\n")).not.toContain(observationId);

    const saved = (await pool.query("SELECT orchestration_private AS value FROM generation_jobs WHERE id=$1", [jobId])).rows[0].value;
    const evidence = saved.sourceEvidenceManifest.entries.find((entry: { source: { id: string } }) => entry.source.id === `${f.mara}:${observationId}:state.clothing`);
    expect(evidence).toMatchObject({ semanticRole: "accepted_narration", selectionGroup: "cast", source: { kind: "cast", turnNumber: 2 } });
    expect(JSON.parse(evidence.content)).toEqual({ field: "state.clothing", value: "a grey cloak", authority: "observation", source: { kind: "turn", turnNumber: 2 } });
    expect(saved.sourceEvidenceManifest.requiredReviewEvidenceIds).toContain(evidence.id);
    // The finding holds, so the review accepted the citation.
    expect(saved.continuityReview).toMatchObject({ status: "completed", verdict: "conflict" });
    expect(JSON.stringify(saved.continuityReview)).toContain(evidence.id);
  });
});
