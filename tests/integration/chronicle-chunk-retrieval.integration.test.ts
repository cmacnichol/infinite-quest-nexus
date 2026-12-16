import { createPostgresTurnCorrectionRepository } from "../../packages/database/src/turn-correction-repository.js";
import { createTurnCorrectionApplication } from "../../packages/application/src/turn-corrections/index.js";
import { memoryGeneration } from "../helpers/memory-applications.js";
import { rebuildCampaignMemories } from "../helpers/memory-aware-services.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { planGenerationPromptContext } from "../../services/runtime/src/generation-context-planner.js";
import { normalizeStoryEvidenceSource } from "../../packages/domain/src/story-evidence-spans.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { performance } from "node:perf_hooks";
import { resolve } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import * as rankFusion from "../../packages/domain/src/chronicle-rank-fusion.js";
import { createPostgresChronicleGenerationTransactionPort } from "../../packages/database/src/chronicle-repository.js";
import { storyMemoryPolicySchema, defaultStoryMemoryPolicy, storyMemoryPolicyHash } from "../../packages/contracts/src/story-memory-policy.js";
import { chronicleContentHash } from "../../packages/domain/src/chronicle-memory-helpers.js";
import {
  CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION,
  HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION
} from "../../packages/contracts/src/story-prompt.js";
import { CHRONICLE_RETRIEVAL_PROFILE_V2 } from "../../packages/domain/src/generated/chronicle-retrieval-profile-v2.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import {
  createDatabasePool,
  initialOwnerId,
  type DatabaseClient,
  type DatabasePool,
  withTransaction
} from "../../packages/database/src/pool.js";
import { snapshotTurnRows } from "../helpers/turn-row-snapshot.js";
import { fullScope } from "../helpers/test-scope.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe.sequential : describe.skip;

type CampaignFixture = Readonly<{
  ownerUserId: string;
  campaignId: string;
  worldVersionId: string;
}>;

integration("PostgreSQL Chronicle chunk retrieval", () => {
  let pool: DatabasePool;
  let ownerUserId = "";

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 6);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  });

  afterEach(async () => {
    await pool.query("DELETE FROM campaigns");
    await pool.query("DELETE FROM provider_profiles");
    await pool.query("DELETE FROM world_versions");
    await pool.query("DELETE FROM worlds");
  });

  afterAll(async () => {
    await pool?.end();
  });

  async function campaignFixture(label: string, owner = ownerUserId): Promise<CampaignFixture> {
    const world = await pool.query<{ id: string }>(
      "INSERT INTO worlds (owner_user_id,title) VALUES ($1,$2) RETURNING id",
      [owner, `${label} world`]
    );
    const worldVersion = await pool.query<{ id: string }>(
      `INSERT INTO world_versions (world_id,owner_user_id,version_number,content)
       VALUES ($1,$2,1,$3::jsonb) RETURNING id`,
      [world.rows[0]!.id, owner, JSON.stringify({
        world: { title: `${label} world`, rules: "Moonlight reveals what shadows conceal." },
        entities: [{ id: "moon-warden", name: "Moon Warden", aliases: ["Shade", "Future Codename"], kind: "character" }]
      })]
    );
    const campaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id,world_version_id,title) VALUES ($1,$2,$3) RETURNING id",
      [owner, worldVersion.rows[0]!.id, `${label} campaign`]
    );
    await pool.query(
      `INSERT INTO campaign_state
         (campaign_id,owner_user_id,scratchpad_private,scratchpad_safe_for_prompt)
       VALUES ($1,$2,'private future traitor note',false)`,
      [campaign.rows[0]!.id, owner]
    );
    return {
      ownerUserId: owner,
      campaignId: campaign.rows[0]!.id,
      worldVersionId: worldVersion.rows[0]!.id
    };
  }

  async function turn(
    fixture: CampaignFixture,
    ordinal: number,
    action: string,
    narration: string
  ): Promise<string> {
    const result = await pool.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private)
       VALUES ($1,$2,$3,$4,$5,'{}'::jsonb) RETURNING id`,
      [fixture.ownerUserId, fixture.campaignId, ordinal, action, narration]
    );
    return result.rows[0]!.id;
  }

  async function parent(
    fixture: CampaignFixture,
    input: Readonly<{
      id?: string;
      turnId: string | null;
      kind: "turn_fiction" | "open_thread" | "campaign_summary" | "legacy_summary" | "canonical_fact";
      ordinal: number;
      content: string;
      entities?: readonly string[];
      entityIds?: readonly string[];
      metadata?: Readonly<Record<string, unknown>>;
    }>
  ): Promise<Readonly<{ id: string; contentHash: string }>> {
    const result = await pool.query<{ id: string; content_hash: string }>(
      `INSERT INTO chronicle_memories
         (id,owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,
          token_estimate,importance,entities,entity_ids,metadata)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,CEIL(length($8::text)/4.0),0.8,$9::text[],$10::text[],$11::jsonb)
       RETURNING id,content_hash`,
      [input.id ?? crypto.randomUUID(), fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId,
        input.turnId, input.kind, input.ordinal, input.content, [...(input.entities ?? [])], [...(input.entityIds ?? [])],
        JSON.stringify(input.metadata ?? {})]
    );
    return { id: result.rows[0]!.id, contentHash: result.rows[0]!.content_hash };
  }

  async function embeddedChunk(
    fixture: CampaignFixture,
    providerId: string,
    value: Readonly<{
      id?: string;
      parentId: string;
      parentContentHash: string;
      chunkOrdinal?: number;
      kind: "turn_action" | "turn_narration" | "open_thread" | "campaign_summary" | "canonical_fact";
      content: string;
      vector: readonly [number, number];
      entities?: readonly string[];
      entityIds?: readonly string[];
    }>
  ): Promise<void> {
    const id = value.id ?? crypto.randomUUID();
    await pool.query(
      `INSERT INTO chronicle_memory_chunks
         (id,owner_user_id,campaign_id,world_version_id,parent_memory_id,parent_content_hash,
          chunking_protocol_version,chunk_ordinal,chunk_kind,content,source_start_offset,source_end_offset,
          token_estimate,entities,entity_ids,embedding,embedding_status,embedding_provider_profile_id,
          embedding_model,embedding_dimensions,embedding_protocol_version,embedding_provider_fingerprint,
          embedding_content_hash,embedding_updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,'chronicle-chunk-v1',$7,$8,$9,0,length($9),
               CEIL(length($9::text)/4.0),$10::text[],$11::text[],$12::vector,'embedded',$13,
               'chunk-embed-v1',2,'chronicle-embedding-v1','chunk-fingerprint',$14,now())`,
      [id, fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId, value.parentId,
        value.parentContentHash, value.chunkOrdinal ?? 0, value.kind, value.content, [...(value.entities ?? [])],
        [...(value.entityIds ?? [])], `[${value.vector.join(",")}]`, providerId,
        chronicleContentHash(value.content)]
    );
  }

  async function configuredFixture(label: string) {
    const fixture = await campaignFixture(label);
    const provider = await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles
         (owner_user_id,name,provider_type,provider_role,base_url,default_model)
       VALUES ($1,$2,'openai_compatible','embedding','http://fixture.invalid/v1','chunk-embed-v1')
       RETURNING id`,
      [ownerUserId, `${label} provider`]
    );
    const providerId = provider.rows[0]!.id;
    await pool.query(
      `INSERT INTO campaign_memory_configs
         (campaign_id,owner_user_id,embedding_enabled,embedding_provider_profile_id,embedding_model,
          retrieval_implementation,retrieval_shadow_enabled)
       VALUES ($1,$2,true,$3,'chunk-embed-v1','chunked_hybrid',false)`,
      [fixture.campaignId, ownerUserId, providerId]
    );
    return { fixture, providerId };
  }

  function transaction(
    providerId: string,
    queries: string[],
    configuredDimensions: number | null = 2,
    embedBatches: string[][] = [],
    responseVector: (document: string, index: number) => number[] = () => [1, 0],
    charge?: (amount: string) => void
  ) {
    return createPostgresChronicleGenerationTransactionPort({
      embeddings: {
        async resolve(_database, requested) {
          return requested.selectedProviderProfileId === providerId
            ? {
                status: "resolved" as const,
                resolutionSource: "dedicated_embedding" as const,
                resolvedRole: "embedding" as const,
                providerProfileId: providerId,
                providerType: "openai_compatible",
                model: "chunk-embed-v1"
              }
            : { status: "unconfigured" as const, resolutionSource: "none" as const, resolvedRole: null };
        },
        async load() {
          return {
            id: providerId,
            model: "chunk-embed-v1",
            providerType: "openai_compatible",
            configuration: configuredDimensions === null ? {} : { embeddingDimensions: configuredDimensions },
            async embed(documents: readonly string[]) {
              return { embeddings: documents.map(responseVector), responseId: "unused", usage: {}, reportedCost: charge ? { amount: "0.003", currency: "USD" } : null };
            }
          };
        },
        async embed(provider, documents) {
          queries.push(...documents);
          embedBatches.push([...documents]);
          return provider.embed(documents);
        },
        async fingerprint() { return "chunk-fingerprint"; },
        async recordHealth() {},
        async recordCost(_client, _provider, _scope, result) {
          if (result.reportedCost) charge?.(result.reportedCost.amount);
          return null;
        },
        logDiagnostic() {}
      }
    });
  }

  it("passes actual historical fact UUIDs into enrolled rank fusion", async () => {
    const { fixture, providerId } = await configuredFixture("historical UUID rank identity");
    const turnId = await turn(fixture, 1, "Ask about the covenant.", "The courtyard is quiet.");
    const memory = await parent(fixture, { turnId, kind: "turn_fiction", ordinal: 1, content: "The courtyard is quiet." });
    await embeddedChunk(fixture, providerId, { parentId: memory.id, parentContentHash: memory.contentHash,
      kind: "turn_narration", content: "The courtyard is quiet.", vector: [1, 0] });
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [fixture.campaignId]);
    const factId = crypto.randomUUID();
    await pool.query(`INSERT INTO campaign_canonical_facts(id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn)
      VALUES($1,$2,$3,$4,$5,1,0,'The obsidian covenant is binding.','the obsidian covenant is binding.',1)`,
      [factId, fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId, turnId]);
    const policy = defaultStoryMemoryPolicy("r1");
    const spy = vi.spyOn(rankFusion, "fuseChronicleRanks");
    try {
      await transaction(providerId, []).loadGenerationContext(pool, { ...fixture, operationKind: "append", expectedTurnNumber: 2,
        query: "obsidian covenant", storyMemoryPolicy: { policy, policyHash: storyMemoryPolicyHash(policy),
          contextProtocol: "current-continuity-v3", promptProtocol: "story-v14-continuity-context", providerConfigurationFingerprint: "a".repeat(64) } });
      const facts = spy.mock.calls.flatMap(([inputs]) => inputs.flatMap((input) => input.candidates))
        .filter((candidate) => candidate.memoryKind === "canonical_fact");
      expect(facts.length).toBeGreaterThan(0);
      expect(new Set(facts.map((fact) => fact.candidateId))).toEqual(new Set([factId]));
    } finally { spy.mockRestore(); }
  });

  it("uses the captured corrected base narration tail for v5 queries even when Chronicle is stale", async () => {
    const { fixture, providerId } = await configuredFixture("captured v5 scene tail");
    await turn(fixture, 1, "Enter the observatory.", "The observatory doors open.");
    const baseTurnId = await turn(fixture, 2, "Read the old inscription.", "STALE_CHRONICLE_OPENING The old inscription remains.");
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [fixture.campaignId]);
    const corrections = createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool) });
    const correctedNarration = `CORRECTED_BASE_OPENING ${"corrected scene detail ".repeat(90)} CORRECTED_BASE_ENDING`;
    await corrections.correctNarration({ ownerUserId: fixture.ownerUserId, campaignId: fixture.campaignId }, {
      turnId: baseTurnId, expectedActiveTurnNumber: 2, expectedCorrectionRevision: 0,
      narration: correctedNarration, source: "user_edit"
    });
    await pool.query("DELETE FROM chronicle_memories WHERE campaign_id=$1 AND turn_id=$2", [fixture.campaignId, baseTurnId]);
    await parent(fixture, { turnId: baseTurnId, kind: "turn_fiction", ordinal: 2,
      content: `STALE_CHRONICLE_OPENING ${"derived memory ".repeat(80)} STALE_CHRONICLE_ENDING` });
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const readQueries = async (query: string) => {
      const queries: string[] = [];
      const embedBatches: string[][] = [];
      const context = await transaction(providerId, queries, 2, embedBatches).loadGenerationContext(pool, {
        ...fixture, operationKind: "append", expectedTurnNumber: 3, query, storyMemoryPolicy
      });
      expect(embedBatches.length).toBeLessThanOrEqual(1);
      expect(queries.every((value) => value.length <= 1_000)).toBe(true);
      expect(queries.join("\n")).toContain("CORRECTED_BASE_ENDING");
      expect(queries.join("\n")).not.toContain("CORRECTED_BASE_OPENING");
      expect(queries.join("\n")).not.toMatch(/STALE_CHRONICLE_(?:OPENING|ENDING)/);
      expect(queries.join("\n")).not.toContain("The observatory doors open.");
      return context;
    };
    const staleContext = await readQueries("Inspect the inscription after a stale Chronicle row.");
    expect(staleContext.chronicleRetrieval).toMatchObject({ fallbackCode: "chunk_index_not_ready" });
  });

  it("uses the captured v5 base narration tail when its Chronicle row is missing", async () => {
    const { fixture, providerId } = await configuredFixture("missing v5 scene row");
    await turn(fixture, 1, "Enter the observatory.", "The observatory doors open.");
    const baseTurnId = await turn(fixture, 2, "Read the old inscription.", "The old inscription remains.");
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [fixture.campaignId]);
    const correctedNarration = `MISSING_ROW_OPENING ${"corrected scene detail ".repeat(90)} MISSING_ROW_ENDING`;
    await createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool) }).correctNarration(
      { ownerUserId: fixture.ownerUserId, campaignId: fixture.campaignId }, {
        turnId: baseTurnId, expectedActiveTurnNumber: 2, expectedCorrectionRevision: 0,
        narration: correctedNarration, source: "user_edit"
      }
    );
    await pool.query("DELETE FROM chronicle_memories WHERE campaign_id=$1", [fixture.campaignId]);
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const queries: string[] = [];
    const embedBatches: string[][] = [];
    await transaction(providerId, queries, 2, embedBatches).loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: 3,
      query: "Inspect the inscription without derived memory.", storyMemoryPolicy
    });

    expect(embedBatches.length).toBeLessThanOrEqual(1);
    expect(queries.join("\n")).toContain("MISSING_ROW_ENDING");
    expect(queries.join("\n")).not.toContain("MISSING_ROW_OPENING");
  });

  it("uses the corrected N-1 scene for v5 replacement queries and excludes the replaced turn", async () => {
    const { fixture, providerId } = await configuredFixture("replacement base scene tail");
    const baseTurnId = await turn(fixture, 1, "Study the map.", "The old map is folded away.");
    const replacedTurnId = await turn(fixture, 2, "Cross the bridge.", "REPLACED_TURN_CANARY The bridge collapses.");
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [fixture.campaignId]);
    const correctedNarration = `REPLACEMENT_BASE_OPENING ${"corrected base passage ".repeat(90)} REPLACEMENT_BASE_ENDING`;
    await createPostgresTurnCorrectionRepository(pool, { memory: memoryGeneration(pool) }).correctNarration(
      { ownerUserId: fixture.ownerUserId, campaignId: fixture.campaignId }, {
        turnId: baseTurnId, expectedActiveTurnNumber: 2, expectedCorrectionRevision: 0,
        narration: correctedNarration, source: "user_edit"
      }
    );
    await pool.query("DELETE FROM chronicle_memories WHERE campaign_id=$1", [fixture.campaignId]);
    await parent(fixture, { turnId: replacedTurnId, kind: "turn_fiction", ordinal: 2,
      content: "REPLACED_TURN_CANARY stale narration for the turn being replaced." });
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const queries: string[] = [];
    const embedBatches: string[][] = [];
    await transaction(providerId, queries, 2, embedBatches).loadGenerationContext(pool, {
      ...fixture, operationKind: "replace_latest", expectedTurnNumber: 2,
      query: "Replace the crossing narration.", storyMemoryPolicy
    });

    expect(embedBatches.length).toBeLessThanOrEqual(1);
    expect(queries.join("\n")).toContain("REPLACEMENT_BASE_ENDING");
    expect(queries.join("\n")).not.toContain("REPLACEMENT_BASE_OPENING");
    expect(queries.join("\n")).not.toContain("REPLACED_TURN_CANARY");
  });

  it("keeps v4 scene query prefixes unchanged", async () => {
    const { fixture, providerId } = await configuredFixture("v4 scene query prefix");
    const currentTurnId = await turn(fixture, 1, "Wait by the fountain.", "The fountain ripples.");
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [fixture.campaignId]);
    await parent(fixture, { turnId: currentTurnId, kind: "turn_fiction", ordinal: 1,
      content: `V4_PREFIX_CANARY ${"historical scene detail ".repeat(80)} V4_ENDING_CANARY` });
    const policy = defaultStoryMemoryPolicy("r1");
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3" as const,
      promptProtocol: "story-v14-continuity-context" as const, providerConfigurationFingerprint: "a".repeat(64) } as const;
    const queries: string[] = [];
    await transaction(providerId, queries).loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: 2,
      query: "Remember the fountain.", storyMemoryPolicy
    });

    expect(queries.join("\n")).toContain("V4_PREFIX_CANARY");
    expect(queries.join("\n")).not.toContain("V4_ENDING_CANARY");
  });

  it.each(["chunked_hybrid", "legacy_hybrid", "chunked_unavailable"])("uses balanced queries only for enrolled generation and separates its query cache: %s", async (implementation) => {
    const { fixture, providerId } = await configuredFixture("balanced private queries");
    const memory = await parent(fixture, { turnId: null, kind: "open_thread", ordinal: 0,
      content: "Zephyra seeks the missing sapphire behind the orchard gate." });
    if (implementation !== "chunked_unavailable") await embeddedChunk(fixture, providerId, { parentId: memory.id, parentContentHash: memory.contentHash,
      kind: "open_thread", content: "Zephyra seeks the missing sapphire.", vector: [1, 0] });
    await pool.query("UPDATE campaign_memory_configs SET retrieval_implementation=$2 WHERE campaign_id=$1", [fixture.campaignId, implementation === "chunked_unavailable" ? "chunked_hybrid" : implementation]);
    const queries: string[] = [];
    const generation = transaction(providerId, queries);
    const query = `${"Wait beside the empty courtyard. ".repeat(320)}Find Zephyra and the missing sapphire.`;
    const scope = { ...fixture, operationKind: "append" as const, expectedTurnNumber: 1, query };
    await generation.loadGenerationContext(pool, scope);
    queries.length = 0;
    const policy = defaultStoryMemoryPolicy("r1");
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy),
      contextProtocol: "current-continuity-v3" as const, promptProtocol: "story-v14-continuity-context" as const,
      providerConfigurationFingerprint: "a".repeat(64) };
    const lexicalParameters: unknown[][] = [];
    const observedPool = new Proxy(pool, { get(target, property) {
      if (property === "connect") return async () => {
        const client = await target.connect();
        return new Proxy(client, { get(database, member) {
          if (member === "query") return (statement: string, values?: unknown[]) => {
            if (statement.includes("WITH base AS")) lexicalParameters.push(values ?? []);
            return database.query(statement, values);
          };
          const value = Reflect.get(database, member);
          return typeof value === "function" ? value.bind(database) : value;
        } });
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const context = await generation.loadGenerationContext(observedPool, { ...scope, storyMemoryPolicy });
    expect(lexicalParameters.length).toBeGreaterThan(0);
    for (const parameters of lexicalParameters) {
      expect(String(parameters[3]).length).toBeLessThanOrEqual(1_000);
      expect(parameters[16]).toEqual(expect.any(Array));
      expect((parameters[16] as string[]).every((value) => value.length <= 1_000)).toBe(true);
      expect((parameters[16] as string[]).join(" ")).toContain("Find Zephyra");
    }
    expect(context.chronicleRetrieval).toMatchObject({ queryPlanning: {
      planner: "balanced-v1", rankAggregation: "query_family_max_v1",
      variantCount: expect.any(Number), uncoveredSegmentCount: expect.any(Number)
    } });
    expect(queries.some((value) => value.includes("Find Zephyra"))).toBe(true);
    expect(queries.length).toBeLessThanOrEqual(8);
    expect(queries.every((value) => value.length <= 1_650)).toBe(true);
    queries.length = 0;
    await generation.loadGenerationContext(pool, { ...scope, storyMemoryPolicy });
    expect(queries).toEqual([]);
  });

  it("carries a v5-certified long narration through selection and never truncates stale evidence", async () => {
    const { fixture, providerId } = await configuredFixture("certified middle passage");
    const passage = 'The copper gate was not unlocked. Vale said, "It is open." He was lying.';
    const content = normalizeStoryEvidenceSource(`Turn 1\nPlayer action: Listen.\nNarration: ${"A distant lantern glowed. ".repeat(8000)}${passage} ${"Waves crossed the bay. ".repeat(8000)}`);
    const oldTurn = await turn(fixture, 1, "Listen.", content);
    const latestId = await turn(fixture, 2, "Wait.", "Present scene.");
    await pool.query("UPDATE campaigns SET active_turn_number=2 WHERE id=$1", [fixture.campaignId]);
    const memory = await parent(fixture, { turnId: oldTurn, kind: "turn_fiction", ordinal: 1, content });
    const latest = await parent(fixture, { turnId: latestId, kind: "turn_fiction", ordinal: 2, content: "Present scene." });
    await embeddedChunk(fixture, providerId, { parentId: latest.id, parentContentHash: latest.contentHash, kind: "turn_narration", content: "Present scene.", vector: [1, 0] });
    await embeddedChunk(fixture, providerId, { parentId: memory.id, parentContentHash: memory.contentHash,
      kind: "turn_action", content: "copper gate Vale ".repeat(30), vector: [1, 0] });
    const chunkId = crypto.randomUUID();
    await embeddedChunk(fixture, providerId, { id: chunkId, parentId: memory.id, parentContentHash: memory.contentHash,
      chunkOrdinal: 1, kind: "turn_narration", content: passage, vector: [1, 0] });
    const factContent = "The complete canonical fact says Vale keeps the copper gate locked, even when v5 admits an excerpt-capable narration.";
    const factId = crypto.randomUUID();
    await pool.query(`INSERT INTO campaign_canonical_facts
      (id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn)
      VALUES($1,$2,$3,$4,$5,1,0,$6,lower($6),1)`,
    [factId, fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId, oldTurn, factContent]);
    // V5 may retrieve only facts verified against their captured turn source.
    await pool.query("UPDATE turns SET state_snapshot_private=jsonb_build_object('canonicalFacts',jsonb_build_array(jsonb_build_object('id',$2::text,'content',$3::text))) WHERE id=$1", [oldTurn, factId, factContent]);
    const certificate = { normalizationVersion: "story-fiction-source-v1", sourceHash: sha256(content), start: content.indexOf(passage), end: content.indexOf(passage) + passage.length };
    await pool.query("UPDATE chronicle_memory_chunks SET metadata=jsonb_build_object('sourceEvidence',$2::jsonb) WHERE id=$1", [chunkId, JSON.stringify(certificate)]);
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    await pool.query("UPDATE world_versions SET content=jsonb_set(content,'{world,internal}',to_jsonb('WORLD_INTERNAL_CANARY'::text)) WHERE id=$1", [fixture.worldVersionId]);
    let captured = await withTransaction(pool, (client) => resolveGenerationAuthoritySnapshot(client, {
      ownerUserId: fixture.ownerUserId, campaignId: fixture.campaignId, operationKind: "append", expectedTurnNumber: 3, baseIdentityVersion: "generation-base-v4", captureRecentWindow: true,
      recentWindowTurns: 11, captureStoryLedger: true, captureProtectedFacts: true
    }));
    const read = () => transaction(providerId, []).loadGenerationContext(pool, { ...fixture, operationKind: "append", expectedTurnNumber: 3,
      query: "copper gate Vale", retrievalBudgetTokens: 32_000, storyMemoryPolicy, expectedBaseIdentity: captured.baseIdentity });
    const context = await read();
    expect(context.chronicleRetrieval?.effectiveImplementation).toBe("chunked_hybrid");
    expect(context.candidates.map((candidate) => candidate.id)).toContain(memory.id);
    expect(context.candidates.find((candidate) => candidate.id === factId)?.content).toContain(factContent);
    expect(context.candidates.find((candidate) => candidate.id === factId)?.narrativeSource).toBeUndefined();
    expect(context.candidates.find((candidate) => candidate.id === memory.id)?.narrativeSource).toMatchObject({ sourceHash: sha256(content), spans: [{ start: certificate.start, end: certificate.end }] });
    const provider: any = { id: "provider", providerType: "openai_compatible", model: "model", contextWindowTokens: 8000, maxOutputTokens: 100, temperature: 0, requestTimeoutMs: 1000, configuration: {} };
    const plan = (source: typeof context) => planGenerationPromptContext(source, provider, "System", "copper gate Vale", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 8000, 7900, crypto.randomUUID(), "story_memory", policy);
    const result = plan(context);
    expect(result.storyInput).not.toContain("WORLD_INTERNAL_CANARY");
    expect((JSON.parse(result.storyInput).authoritative_context.chronicle as Array<{ content: string }>)
      .some((candidate) => candidate.content.includes(passage))).toBe(true);
    expect(result.sourceManifest?.entries.some((entry) => entry.form === "excerpt" && entry.source.id === oldTurn)).toBe(true);
    expect(result.contextPlan.requestTokens + result.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(7900);
    await pool.query("UPDATE chronicle_memory_chunks SET metadata=jsonb_set(metadata,'{sourceEvidence,sourceHash}',to_jsonb($2::text)) WHERE id=$1", [chunkId, "a".repeat(64)]);
    const stale = await read();
    expect(stale.candidates.find((candidate) => candidate.id === memory.id)).toBeUndefined();
    expect(plan(stale).sourceManifest?.entries.some((entry) => entry.form === "excerpt")).toBe(false);
    expect(plan(stale).layerDiagnostics.sourceValidationFailures).toBe(0);
  });

  it("reports the v5 distinct-parent input guard on index-unready fallback", async () => {
    const { fixture, providerId } = await configuredFixture("v5 fallback parent guard");
    const parentCount = 2_001;
    await pool.query(`INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private)
      SELECT $1,$2,n,'Guard action','Guard narration','{}'::jsonb FROM generate_series(1,$3) n`,
    [fixture.ownerUserId, fixture.campaignId, parentCount]);
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
      SELECT $1,$2,$3,t.id,'turn_fiction',t.turn_number,'Fallback parent ' || t.turn_number,8,0.8
      FROM turns t WHERE t.campaign_id=$2`, [fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId]);
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [fixture.campaignId, parentCount]);
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const context = await transaction(providerId, []).loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: parentCount + 1, query: "fallback parent",
      retrievalBudgetTokens: 4_000_000, storyMemoryPolicy
    });
    expect(context.chronicleRetrieval?.effectiveImplementation).toBe("legacy_hybrid");
    expect(context.chronicleSelectionDiagnostics).toMatchObject({
      candidatePoolLimit: 2_000,
      candidatePoolCandidatesRemoved: 1,
      stopReason: "candidate_pool_limit"
    });
  });

  it("does not report the v5 candidate-pool guard for more than 2,000 fused chunks from two parents", async () => {
    const { fixture, providerId } = await configuredFixture("v5 multichunk parent guard");
    const firstTurn = await turn(fixture, 1, "Remember the first guard.", "The first guard watches the gate.");
    const secondTurn = await turn(fixture, 2, "Remember the second guard.", "The second guard watches the gate.");
    const latestTurn = await turn(fixture, 3, "Wait.", "The present guard watches the gate.");
    await pool.query("UPDATE campaigns SET active_turn_number=3 WHERE id=$1", [fixture.campaignId]);
    const first = await parent(fixture, { turnId: firstTurn, kind: "turn_fiction", ordinal: 1, content: "The first guard watches the gate." });
    const second = await parent(fixture, { turnId: secondTurn, kind: "turn_fiction", ordinal: 2, content: "The second guard watches the gate." });
    const latest = await parent(fixture, { turnId: latestTurn, kind: "turn_fiction", ordinal: 3, content: "The present guard watches the gate." });
    for (const source of [first, second, latest]) {
      await embeddedChunk(fixture, providerId, { parentId: source.id, parentContentHash: source.contentHash,
        kind: "turn_narration", content: "guard watches the gate", vector: [1, 0] });
    }
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const originalFuse = rankFusion.fuseChronicleRanks;
    const spy = vi.spyOn(rankFusion, "fuseChronicleRanks").mockImplementation((inputs, profile) => {
      const fused = originalFuse(inputs, profile);
      const representatives = fused.slice(0, 2);
      return representatives.length ? Array.from({ length: 2_100 }, (_, index) => ({
        ...representatives[index % representatives.length]!, score: 2_100 - index
      })) : fused;
    });
    try {
      const context = await transaction(providerId, []).loadGenerationContext(pool, {
        ...fixture, operationKind: "append", expectedTurnNumber: 4, query: "guard gate",
        retrievalBudgetTokens: 32_000, storyMemoryPolicy
      });
      expect(context.chronicleSelectionDiagnostics).toMatchObject({
        candidatePoolLimit: 2_000,
        candidatePoolCandidatesRemoved: 0
      });
      expect(context.chronicleSelectionDiagnostics?.stopReason).not.toBe("candidate_pool_limit");
    } finally {
      spy.mockRestore();
    }
  });

  it.each(fullScope ? [300, 2_000] : [300])("measures bounded v5 PostgreSQL retrieval over %i embedded turns", async (turnCount) => {
    const { fixture, providerId } = await configuredFixture(`v5 bounded benchmark ${turnCount}`);
    await pool.query(`INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private)
      SELECT $1,$2,n,'Benchmark action','Benchmark narration','{}'::jsonb FROM generate_series(1,$3) n`,
    [fixture.ownerUserId, fixture.campaignId, turnCount]);
    await pool.query(`INSERT INTO chronicle_memories(owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
      SELECT $1,$2,$3,t.id,'turn_fiction',t.turn_number,'Benchmark moon gate turn ' || t.turn_number,8,0.8
      FROM turns t WHERE t.campaign_id=$2`, [fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId]);
    await pool.query(`INSERT INTO chronicle_memory_chunks
      (owner_user_id,campaign_id,world_version_id,parent_memory_id,parent_content_hash,chunking_protocol_version,chunk_ordinal,chunk_kind,content,
       source_start_offset,source_end_offset,token_estimate,embedding,embedding_status,embedding_provider_profile_id,embedding_model,
       embedding_dimensions,embedding_protocol_version,embedding_provider_fingerprint,embedding_content_hash,embedding_updated_at)
      SELECT $1,$2,$3,m.id,m.content_hash,'chronicle-chunk-v1',0,'turn_narration',m.content,0,length(m.content),8,
       '[1,0]'::vector,'embedded',$4,'chunk-embed-v1',2,'chronicle-embedding-v1','chunk-fingerprint',encode(digest(m.content,'sha256'),'hex'),now()
      FROM chronicle_memories m WHERE m.campaign_id=$2`, [fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId, providerId]);
    // Without fresh statistics the planner expects one row and this fixture can exceed its time limit.
    await pool.query("ANALYZE turns, chronicle_memories, chronicle_memory_chunks");
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [fixture.campaignId, turnCount]);
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const storyMemoryPolicy = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true, promptProtocol: "story-v17-campaign-cast", providerConfigurationFingerprint: "a".repeat(64) } as const;
    const legacyContext = await transaction(providerId, []).loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: turnCount + 1, query: "benchmark moon gate",
      retrievalBudgetTokens: 32_000, storyMemoryPolicy: {
        ...storyMemoryPolicy,
        contextProtocol: CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION
      }
    });
    const v5CoverageContext = await transaction(providerId, []).loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: turnCount + 1, query: "benchmark moon gate",
      retrievalBudgetTokens: 32_000, storyMemoryPolicy
    });
    expect(v5CoverageContext.candidates.length).toBeGreaterThan(legacyContext.candidates.length);
    process.stdout.write(`TASK4_COVERAGE_MEASURE ${JSON.stringify({ turnCount,
      retrievalBudgetTokens: 32_000, v4SelectedDistinctSources: legacyContext.candidates.length,
      v5SelectedDistinctSources: v5CoverageContext.candidates.length
    })}\n`);
    for (const retrievalBudgetTokens of [32_000, 128_000, 1_000_000, 4_000_000]) {
      const rankRows: number[] = [];
      const observedPool = new Proxy(pool, { get(target, property, receiver) {
        if (property === "connect") return async () => {
          const client = await target.connect();
          return new Proxy(client, { get(database, member, proxyReceiver) {
            if (member === "query") return async (statement: string, values?: readonly unknown[]) => {
              const result = await database.query(statement, values as never);
              if (statement.includes("/* chronicle_rank")) rankRows.push(result.rows.length);
              return result;
            };
            const value = Reflect.get(database, member, proxyReceiver);
            return typeof value === "function" ? value.bind(database) : value;
          } });
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      } });
      const started = performance.now();
      const context = await transaction(providerId, []).loadGenerationContext(observedPool, {
        ...fixture, operationKind: "append", expectedTurnNumber: turnCount + 1, query: "benchmark moon gate",
        retrievalBudgetTokens, storyMemoryPolicy
      });
      const runtimeMs = Number((performance.now() - started).toFixed(3));
      const plan = planGenerationPromptContext(context, {
        id: "benchmark-provider", name: "Benchmark provider", providerRole: "text", providerType: "openai_compatible", model: "benchmark", contextWindowTokens: 4_000_000,
        maxOutputTokens: 100, temperature: 0, requestTimeoutMs: 1_000, configuration: {},
        execute: async () => { throw new Error("benchmark provider execution is not used"); }
      }, "System", "benchmark moon gate", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 4_000_000,
      3_999_900, crypto.randomUUID(), "story_memory", policy);
      const maximumParents = Math.min(2_000, Math.ceil(retrievalBudgetTokens / 32_000) * 16 * 4);
      expect(context.candidates.length).toBeLessThanOrEqual(maximumParents);
      process.stdout.write(`TASK4_DB_MEASURE ${JSON.stringify({ turnCount, retrievalBudgetTokens, vectorDimensions: 2,
        rankQueryCount: rankRows.length, rankRows: rankRows.reduce((total, rows) => total + rows, 0), peakRankRows: Math.max(0, ...rankRows),
        selectedCandidates: context.candidates.length, finalRequestTokens: plan.contextPlan.requestTokens, runtimeMs })}\n`);
    }
  }, 90_000);

  it("runs the private generation candidate read through the chunked hybrid stage", async () => {
    const { fixture, providerId } = await configuredFixture("private hybrid candidates");
    const turnId = await turn(fixture, 1, "Ask about the moon key.", "The Moon Warden carries the complete silver key record.");
    const currentTurnId = await turn(fixture, 2, "Follow the lantern.", "The Moon Warden points toward the current silver key trail.");
    const latestTurnId = await turn(fixture, 3, "Cross the harbor.", "The latest scene stays protected by authority.");
    await pool.query("UPDATE campaigns SET active_turn_number=3 WHERE id=$1", [fixture.campaignId]);
    const completeOlderContent = `Turn 1 full record: ${"The complete silver key record remains intact. ".repeat(10_000)}`;
    const memory = await parent(fixture, {
      turnId,
      kind: "turn_fiction",
      ordinal: 1,
      content: completeOlderContent,
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    const currentMemory = await parent(fixture, {
      turnId: currentTurnId,
      kind: "turn_fiction",
      ordinal: 2,
      content: "Turn 2 current parent record: the Moon Warden points toward the silver key trail.",
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    const latestMemory = await parent(fixture, {
      turnId: latestTurnId,
      kind: "turn_fiction",
      ordinal: 3,
      content: "Turn 3 latest protected record: the harbor crossing continues.",
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "turn_narration",
      content: "The Moon Warden carries the complete silver key record.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      parentId: latestMemory.id,
      parentContentHash: latestMemory.contentHash,
      kind: "turn_narration",
      content: "The latest harbor crossing continues.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      parentId: currentMemory.id,
      parentContentHash: currentMemory.contentHash,
      kind: "turn_narration",
      content: "The Moon Warden points toward the current silver key trail.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    const generation = transaction(providerId, []);

    const context = await generation.loadGenerationContext(pool, {
      ownerUserId: fixture.ownerUserId,
      campaignId: fixture.campaignId,
      worldVersionId: fixture.worldVersionId,
      operationKind: "append",
      expectedTurnNumber: 4,
      query: "Where is the moon key?"
    });

    expect(context.chronicleRetrieval).toMatchObject({
      configuredImplementation: "chunked_hybrid",
      effectiveImplementation: "chunked_hybrid",
      effectiveMode: "semantic_hybrid"
    });
    expect(context.candidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: memory.id, content: completeOlderContent, rank: expect.any(Number) })
    ]));
    expect(context.candidates.every((candidate) => typeof candidate.rank === "number" && candidate.rank >= 1)).toBe(true);
    expect(context.candidates.some((candidate) => candidate.id === latestMemory.id)).toBe(false);
    expect(context.authority.latestTurn).toEqual({
      action: "Cross the harbor.", narration: "The latest scene stays protected by authority."
    });
  });

  it("releases campaign authority locks before a generation query embedding waits", async () => {
    const fixture = await campaignFixture("authority lock release");
    const provider = await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles
         (owner_user_id,name,provider_type,provider_role,base_url,default_model)
       VALUES ($1,'authority lock embedding','openai_compatible','embedding','http://fixture.invalid/v1','embed-v1')
       RETURNING id`,
      [fixture.ownerUserId]
    );
    await pool.query(
      `INSERT INTO campaign_memory_configs
         (campaign_id,owner_user_id,embedding_enabled,embedding_provider_profile_id,embedding_model,
          retrieval_implementation,retrieval_shadow_enabled)
       VALUES ($1,$2,true,$3,'embed-v1','legacy_hybrid',false)`,
      [fixture.campaignId, fixture.ownerUserId, provider.rows[0]!.id]
    );
    await parent(fixture, {
      turnId: null,
      kind: "open_thread",
      ordinal: 0,
      content: "The moon key remains behind the lantern door."
    });
    let releaseEmbedding!: () => void;
    const embeddingGate = new Promise<void>((resolve) => { releaseEmbedding = resolve; });
    let signalEmbeddingStarted!: () => void;
    const embeddingStarted = new Promise<void>((resolve) => { signalEmbeddingStarted = resolve; });
    const generation = createPostgresChronicleGenerationTransactionPort({
      embeddings: {
        async resolve() {
          return { status: "resolved" as const, resolutionSource: "dedicated_embedding" as const,
            resolvedRole: "embedding" as const, providerProfileId: provider.rows[0]!.id,
            providerType: "openai_compatible", model: "embed-v1" };
        },
        async load() {
          return { id: provider.rows[0]!.id, model: "embed-v1", providerType: "openai_compatible",
            configuration: { embeddingDimensions: 2 }, async embed() {
              signalEmbeddingStarted();
              await embeddingGate;
              return { embeddings: [[1, 0]], responseId: "blocked-query", usage: {}, reportedCost: null };
            } };
        },
        async embed(providerBinding, documents) { return providerBinding.embed(documents); },
        async fingerprint() { return "authority-lock-fingerprint"; },
        async recordHealth() {}, async recordCost() { return null; }, logDiagnostic() {}
      }
    });
    const pending = generation.loadGenerationContext(pool, {
      ...fixture, operationKind: "append", expectedTurnNumber: 1, query: "Where is the moon key?"
    });
    try {
      await embeddingStarted;
      const verifier = await pool.connect();
      try {
        await expect(verifier.query(
          `SELECT c.id FROM campaigns c JOIN campaign_state cs ON cs.campaign_id=c.id
            WHERE c.id=$1 AND c.owner_user_id=$2 FOR UPDATE OF c, cs NOWAIT`,
          [fixture.campaignId, fixture.ownerUserId]
        )).resolves.toMatchObject({ rowCount: 1 });
        await verifier.query("ROLLBACK");
      } finally {
        verifier.release();
      }
    } finally {
      releaseEmbedding();
    }
    await expect(pending).resolves.toMatchObject({ candidates: expect.any(Array) });
  });

  it("keeps recent turn records when more than 512 mixed Chronicle rows are eligible", async () => {
    const fixture = await campaignFixture("bounded recent candidate pool");
    await pool.query(
      `INSERT INTO campaign_memory_configs
         (campaign_id,owner_user_id,embedding_enabled,embedding_provider_profile_id,embedding_model,
          retrieval_implementation,retrieval_shadow_enabled)
       VALUES ($1,$2,false,null,'', 'legacy_hybrid',false)`,
      [fixture.campaignId, fixture.ownerUserId]
    );
    await pool.query(
      `INSERT INTO turns (id,owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private)
       SELECT gen_random_uuid(),$1::uuid,$2::uuid,ordinal,'Action ' || ordinal,'Narration ' || ordinal,'{}'::jsonb
         FROM generate_series(1,600) AS ordinal`,
      [fixture.ownerUserId, fixture.campaignId]
    );
    await pool.query(
      `INSERT INTO chronicle_memories
         (id,owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,
          token_estimate,importance,entities,entity_ids,metadata)
       SELECT gen_random_uuid(),$1::uuid,$2::uuid,$3::uuid,turn_row.id,'turn_fiction',turn_row.turn_number,
              'Turn ' || turn_row.turn_number || ' current beacon',8,0.8,'{}'::text[],'{}'::text[],'{}'::jsonb
         FROM turns turn_row
        WHERE turn_row.campaign_id=$2::uuid`,
      [fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId]
    );
    await pool.query("UPDATE campaigns SET active_turn_number=600 WHERE id=$1", [fixture.campaignId]);
    const generation = transaction("unused-provider", []);

    const preview = await generation.buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "full", query: "current beacon", recentTurns: 8 }
    });

    expect((preview.scopes as { currentScene: { ordinal: number; content: string } | null }).currentScene)
      .toEqual(expect.objectContaining({ ordinal: 600, content: "Turn 600 current beacon" }));
  });

  it("fuses exact, semantic, and authorized alias ranks without future, cross-scope, or superseded leakage", async () => {
    const { fixture, providerId } = await configuredFixture("chunk fusion");
    const firstTurn = await turn(fixture, 1, "Enter the moon court.", "The Moon Warden carries the silver key.");
    const secondTurn = await turn(fixture, 2, "Wait beneath the arch.", "Rain darkens the empty stones.");
    const futureTurn = await turn(fixture, 5, "Open the sealed vault.", "The future vault answer is obsidian.");
    const target = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000001",
      turnId: firstTurn,
      kind: "turn_fiction",
      ordinal: 1,
      content: "Turn 1\nPlayer action: Enter the moon court.\nNarration: The Moon Warden carries the silver key.",
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    const current = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000002",
      turnId: secondTurn,
      kind: "turn_fiction",
      ordinal: 2,
      content: "Turn 2\nPlayer action: Wait beneath the arch.\nNarration: Rain darkens the empty stones."
    });
    const future = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000005",
      turnId: futureTurn,
      kind: "turn_fiction",
      ordinal: 5,
      content: "Turn 5\nNarration: The future vault answer is obsidian.",
      entities: ["Future Oracle"],
      entityIds: ["world:future-oracle"]
    });
    const openThread = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000003",
      turnId: null,
      kind: "open_thread",
      ordinal: 2,
      content: "Discover why the Moon Warden carries the silver key.",
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    const staleLegacySummary = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000004",
      turnId: null,
      kind: "legacy_summary",
      ordinal: 0,
      content: "Full history: a later turn reveals the obsidian vault answer."
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000001",
      parentId: target.id,
      parentContentHash: target.contentHash,
      kind: "turn_action",
      content: "Shade seeks the key.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000002",
      parentId: target.id,
      parentContentHash: target.contentHash,
      chunkOrdinal: 1,
      kind: "turn_narration",
      content: "Shade seeks the key beside the Moon Warden.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000006",
      parentId: staleLegacySummary.id,
      parentContentHash: staleLegacySummary.contentHash,
      kind: "campaign_summary",
      content: "Full history: a later turn reveals the obsidian vault answer.",
      vector: [1, 0]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000003",
      parentId: current.id,
      parentContentHash: current.contentHash,
      kind: "turn_narration",
      content: "Shade seeks the key. Turn 2 Player action Wait beneath the arch. Narration Rain darkens the empty stones. Turn 1 Player action Enter the moon court. Narration The Moon Warden carries the silver key.",
      vector: [0, 1],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000007",
      parentId: future.id,
      parentContentHash: future.contentHash,
      kind: "turn_narration",
      content: "The future vault answer is obsidian.",
      vector: [1, 0],
      entities: ["Future Oracle"],
      entityIds: ["world:future-oracle"]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000004",
      parentId: openThread.id,
      parentContentHash: openThread.contentHash,
      kind: "open_thread",
      content: "Shade seeks the key. Discover why the Moon Warden carries the silver key.",
      vector: [1, 0],
      entities: ["Moon Warden"],
      entityIds: ["world:moon-warden"]
    });

    const replacedId = crypto.randomUUID();
    const replacementId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO campaign_canonical_facts
         (id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,
          content,normalized_content,valid_from_turn,valid_until_turn,superseded_by_fact_id)
       VALUES ($1,$2,$3,$4,$5,1,0,'The iron key opens the gate.','the iron key opens the gate.',1,2,$6),
              ($6,$2,$3,$4,$7,2,0,'The silver key opens the gate.','the silver key opens the gate.',2,null,null)`,
      [replacedId, ownerUserId, fixture.campaignId, fixture.worldVersionId, firstTurn, replacementId, secondTurn]
    );
    const supersededFactParent = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000006",
      turnId: firstTurn,
      kind: "canonical_fact",
      ordinal: 1,
      content: `- [fact_id: ${replacedId}] The iron key opens the gate.`,
      metadata: { structuredFactIds: [replacedId] }
    });
    const activeFactParent = await parent(fixture, {
      id: "10000000-0000-4000-8000-000000000007",
      turnId: secondTurn,
      kind: "canonical_fact",
      ordinal: 2,
      content: `- [fact_id: ${replacementId}] The silver key opens the gate.`,
      metadata: { structuredFactIds: [replacementId] }
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000008",
      parentId: supersededFactParent.id,
      parentContentHash: supersededFactParent.contentHash,
      kind: "canonical_fact",
      content: "The iron key opens the gate.",
      vector: [1, 0]
    });
    await embeddedChunk(fixture, providerId, {
      id: "20000000-0000-4000-8000-000000000009",
      parentId: activeFactParent.id,
      parentContentHash: activeFactParent.contentHash,
      kind: "canonical_fact",
      content: "The silver key opens the gate.",
      vector: [1, 0]
    });
    await pool.query(
      `UPDATE chronicle_memories
          SET embedding='[1,0]'::vector,embedding_provider_profile_id=$2,
              embedding_model='chunk-embed-v1',embedding_dimensions=2,
              embedding_provider_fingerprint='chunk-fingerprint',
              embedding_content_hash=content_hash,embedding_updated_at=now()
        WHERE id=$1`,
      [supersededFactParent.id, providerId]
    );

    const decoy = await campaignFixture("cross campaign decoy");
    const decoyParent = await parent(decoy, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "Cross campaign silver key answer."
    });
    await embeddedChunk(decoy, providerId, {
      parentId: decoyParent.id,
      parentContentHash: decoyParent.contentHash,
      kind: "campaign_summary",
      content: "Cross campaign silver key answer.",
      vector: [1, 0]
    });

    const embeddingQueries: string[] = [];
    const generation = transaction(providerId, embeddingQueries);
    const before = await snapshotTurnRows(pool, ownerUserId, fixture.campaignId);
    const currentFacts = await generation.buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto", query: "key opens the gate", recentTurns: 1 }
    });
    const currentFactChronicle = (currentFacts.scopes as {
      chronicle: Array<{ content: string; semanticRelevance: number | null }>;
    }).chronicle;
    const activeFact = currentFactChronicle.find((memory) => memory.content.includes("The silver key opens the gate"));
    expect(activeFact?.semanticRelevance).toEqual(expect.any(Number));
    expect(Number(activeFact?.semanticRelevance)).toBeGreaterThan(0);
    expect(currentFactChronicle.some((memory) => memory.content.includes("The iron key opens the gate"))).toBe(false);

    embeddingQueries.length = 0;
    const historicalSummary = await generation.buildContextPreview(pool, {
      ...fixture,
      request: {
        budgetTokens: 4_096,
        compression: "summary",
        query: "obsidian vault answer",
        recentTurns: 1,
        throughTurnNumber: 2
      }
    });
    expect.soft(JSON.stringify(historicalSummary.scopes)).not.toContain("later turn reveals the obsidian vault answer");

    embeddingQueries.length = 0;
    const statements: string[] = [];
    const staticBatchRequests = [
        { signal: "recency", variant: "action" },
        { signal: "chronology", variant: "action" },
        { signal: "importance", variant: "action" },
        { signal: "kind", variant: "action" },
        { signal: "temporal", variant: "action" }
    ] as const;
    type DynamicBatchFamily = "semantic" | "full_text" | "entity";
    type BatchFamily = DynamicBatchFamily | "static";
    const boundVariantKinds: Record<DynamicBatchFamily, ReadonlyMap<number, string>> = {
      semantic: new Map(),
      full_text: new Map(),
      entity: new Map()
    };
    const batchRows: Array<Readonly<{
      family: BatchFamily;
      requestOrdinal: number;
      signal: string;
      variant: string;
      candidateId: string;
      parentMemoryId: string;
      signalRank: number;
    }>> = [];
    const preview = await withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return async (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string") statements.push(statement);
              const result = await target.query(statement as never, values as never);
              const sql = typeof statement === "string" ? statement : undefined;
              const family = sql
                ? sql.match(/chronicle_rank_batch:(semantic|full_text|entity|static)/)?.[1] as BatchFamily | undefined
                : undefined;
              if (family) {
                const dynamicFamily = family === "static" ? undefined : family as DynamicBatchFamily;
                if (dynamicFamily) {
                  const variantBindings = [...sql!.matchAll(
                    /\((\d+)::integer,\$(\d+)::text,\$\d+::(?:vector|text|text\[\])\)/g
                  )];
                  boundVariantKinds[dynamicFamily] = new Map(variantBindings.map((match) => [
                    Number(match[1]),
                    String(values?.[Number(match[2]) - 1])
                  ]));
                }
                for (const row of result.rows as unknown as Array<Record<string, unknown>>) {
                  const requestOrdinal = Number(row.request_ordinal);
                  const staticRequest = family === "static" ? staticBatchRequests[requestOrdinal] : undefined;
                  batchRows.push({
                    family,
                    requestOrdinal,
                    signal: staticRequest?.signal ?? family,
                    variant: staticRequest?.variant ?? boundVariantKinds[dynamicFamily!].get(requestOrdinal) ?? "missing_bound_variant_kind",
                    candidateId: String(row.candidate_id),
                    parentMemoryId: String(row.parent_memory_id),
                    signalRank: Number(row.signal_rank)
                  });
                }
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      return generation.buildContextPreview(intercepted, {
        ...fixture,
        request: {
          budgetTokens: 4_096,
          compression: "auto",
          query: "Shade seeks the key [[roll d20 target 18]].",
          recentTurns: 1,
          throughTurnNumber: 2
        }
      });
    });
    const serialized = JSON.stringify(preview.scopes);

    expect(preview).toMatchObject({
      retrieval: {
        implementation: "chunked_hybrid",
        mode: "hybrid",
        semanticAvailable: true,
        diversity: {
          candidateChunks: expect.any(Number),
          candidateParents: expect.any(Number),
          collapsedChunks: expect.any(Number),
          selectedParents: expect.any(Number),
          latestSceneParentsProtected: 1
        }
      },
      chronicleRetrieval: {
        configuredImplementation: "chunked_hybrid",
        effectiveImplementation: "chunked_hybrid",
        effectiveMode: "semantic_hybrid",
        provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding" },
        queryVectorPath: "provider_only"
      }
    });
    const diversity = (preview.retrieval as { diversity: { collapsedChunks: number } }).diversity;
    expect(diversity.collapsedChunks).toBeGreaterThan(0);
    const targetParents = (preview.scopes as { chronicle: Array<{ id: string; content: string }> }).chronicle
      .filter((memory) => memory.id === target.id);
    expect((preview.scopes as { chronicle: Array<{ id: string }> }).chronicle.map((entry) => entry.id))
      .toEqual([target.id, ...[openThread.id, replacementId].sort()]);
    expect(statements.filter((sql) => sql.includes("chronicle_rank_batch:"))).toHaveLength(4);
    expect(statements.some((sql) => sql.includes("chronicle_rank:"))).toBe(false);
    expect(new Set(statements.flatMap((sql) => (
      sql.match(/chronicle_rank_batch:(semantic|full_text|entity|static)/)?.[1] ?? []
    )))).toEqual(new Set(["semantic", "full_text", "entity", "static"]));
    expect(statements.filter((sql) => /chronicle_rank_batch:(semantic|full_text|entity)/.test(sql))
      .every((sql) => sql.includes("request_variants(request_ordinal,variant_kind,"))).toBe(true);
    expect(boundVariantKinds).toEqual({
      semantic: new Map([[0, "action"], [1, "entity_expanded"], [2, "scene"], [3, "open_thread"]]),
      full_text: new Map([[0, "action"], [1, "entity_expanded"], [2, "scene"], [3, "open_thread"]]),
      entity: new Map([[0, "entity_expanded"]])
    });
    const rankedRows = (
      family: BatchFamily,
      requestOrdinal: number,
      signal: string,
      variant: string,
      candidates: ReadonlyArray<readonly [candidateId: string, parentMemoryId: string]>
    ) => candidates.map(([candidateId, parentMemoryId], index) => ({
      family,
      requestOrdinal,
      signal,
      variant,
      candidateId,
      parentMemoryId,
      signalRank: index + 1
    }));
    const targetAction = ["20000000-0000-4000-8000-000000000001", target.id] as const;
    const targetNarration = ["20000000-0000-4000-8000-000000000002", target.id] as const;
    const currentNarration = ["20000000-0000-4000-8000-000000000003", current.id] as const;
    const openThreadChunk = ["20000000-0000-4000-8000-000000000004", openThread.id] as const;
    expect(batchRows).toEqual([
      ...rankedRows("semantic", 0, "semantic", "action", [targetAction, targetNarration, openThreadChunk, currentNarration]),
      ...rankedRows("semantic", 1, "semantic", "entity_expanded", [targetAction, targetNarration, openThreadChunk, currentNarration]),
      ...rankedRows("semantic", 2, "semantic", "scene", [targetAction, targetNarration, openThreadChunk, currentNarration]),
      ...rankedRows("semantic", 3, "semantic", "open_thread", [targetAction, targetNarration, openThreadChunk, currentNarration]),
      ...rankedRows("full_text", 0, "full_text", "action", [targetAction, targetNarration, currentNarration, openThreadChunk]),
      ...rankedRows("full_text", 1, "full_text", "entity_expanded", [targetNarration, currentNarration, openThreadChunk, targetAction]),
      ...rankedRows("full_text", 2, "full_text", "scene", [currentNarration, openThreadChunk, targetNarration, targetAction]),
      ...rankedRows("full_text", 3, "full_text", "open_thread", [openThreadChunk, currentNarration, targetNarration, targetAction]),
      ...rankedRows("entity", 0, "entity", "entity_expanded", [targetAction, targetNarration, currentNarration, openThreadChunk]),
      ...rankedRows("static", 0, "recency", "action", [currentNarration, openThreadChunk, targetAction, targetNarration]),
      ...rankedRows("static", 1, "chronology", "action", [targetAction, targetNarration, currentNarration, openThreadChunk]),
      ...rankedRows("static", 2, "importance", "action", [openThreadChunk]),
      ...rankedRows("static", 3, "kind", "action", [openThreadChunk])
    ]);
    expect(targetParents).toHaveLength(1);
    expect(targetParents[0]?.content).toMatch(/Player action:[\s\S]+Narration:/);
    expect(targetParents[0]?.content).not.toBe("The Moon Warden carries the silver key.");
    expect(serialized).toContain("Moon Warden carries the silver key");
    expect(serialized).toContain("The silver key opens the gate");
    expect(serialized).not.toMatch(/future vault answer|Cross campaign silver key answer|iron key opens|private future traitor/i);
    expect(embeddingQueries).toHaveLength(4);
    expect(embeddingQueries.join("\n")).toContain("Moon Warden");
    expect(embeddingQueries.join("\n")).not.toMatch(
      /roll|d20|target 18|future vault answer|private future traitor|future codename/i
    );
    expect(await snapshotTurnRows(pool, ownerUserId, fixture.campaignId)).toEqual(before);

    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const legacy = await generation.buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto", query: "iron key opens the gate", recentTurns: 1, throughTurnNumber: 2 }
    });
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    await pool.query("DELETE FROM chronicle_memory_chunks WHERE parent_memory_id=$1", [current.id]);
    const fallback = await generation.buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto", query: "iron key opens the gate", recentTurns: 1, throughTurnNumber: 2 }
    });

    expect(fallback).toMatchObject({
      retrieval: { fallbackReason: "chunk_index_not_ready" },
      chronicleRetrieval: {
        configuredImplementation: "chunked_hybrid",
        effectiveImplementation: "legacy_hybrid",
        effectiveMode: "lexical_only",
        fallbackCode: "chunk_index_not_ready"
      }
    });
    expect(legacy).toMatchObject({
      retrieval: { semanticAvailable: false, fallbackReason: "semantic_retrieval_unavailable" }
    });
    expect(JSON.stringify(legacy.scopes)).not.toContain("The iron key opens the gate");
    expect(JSON.stringify(fallback.scopes)).not.toContain("The iron key opens the gate");
    expect(fallback.scopes).toEqual(legacy.scopes);
    expect(fallback.budget).toEqual(legacy.budget);
    expect(fallback.metrics).toEqual(legacy.metrics);
    expect(await snapshotTurnRows(pool, ownerUserId, fixture.campaignId)).toEqual(before);
  });

  it("uses the generated profile only after a campaign explicitly opts into chunked retrieval", async () => {
    const { fixture, providerId } = await configuredFixture("generated profile gate");
    const summary = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The generated profile gate remembers the moonlit crossing."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: summary.id,
      parentContentHash: summary.contentHash,
      kind: "campaign_summary",
      content: "The generated profile gate remembers the moonlit crossing.",
      vector: [1, 0]
    });
    const rankLimits: number[] = [];
    const generation = transaction(providerId, []);
    const preview = async () => withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string" && statement.includes("/* chronicle_rank_batch:")) {
                const parameter = Number(statement.match(/LIMIT \$(\d+)/)?.[1]);
                rankLimits.push(Number(values?.[parameter - 1]));
              }
              return target.query(statement as never, values as never);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      return generation.buildContextPreview(intercepted, {
        ...fixture,
        request: {
          budgetTokens: 4_096,
          compression: "auto",
          query: "Where is the moonlit crossing?",
          recentTurns: 1
        }
      });
    });

    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const legacy = await preview();
    expect(legacy).toMatchObject({ retrieval: { implementation: "legacy_hybrid" } });
    expect(rankLimits).toEqual([]);

    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const chunked = await preview();
    expect(chunked).toMatchObject({ retrieval: { implementation: "chunked_hybrid" } });
    expect(rankLimits.length).toBeGreaterThan(0);
    expect(new Set(rankLimits)).toEqual(new Set([CHRONICLE_RETRIEVAL_PROFILE_V2.candidateLimits.perSignal]));
  });

  it("applies one effective diversity selection to cutoff-valid historical canonical parents", async () => {
    const { fixture, providerId } = await configuredFixture("historical canonical diversity");
    const sameTurnId = await turn(
      fixture,
      2,
      "Review the moon court records.",
      "Three surviving facts are written beneath the arch."
    );
    const duplicateFactId = crypto.randomUUID();
    const lineageFactId = crypto.randomUUID();
    const turnLimitFactId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO campaign_canonical_facts
         (id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,
          content,normalized_content,valid_from_turn,valid_until_turn,superseded_by_fact_id)
       VALUES ($1,$4,$5,$6,$7,2,0,'Café gate opens.','café gate opens.',2,null,null),
              ($2,$4,$5,$6,$7,2,1,'The river oath binds the Moon Warden.',
               'the river oath binds the moon warden.',2,null,null),
              ($3,$4,$5,$6,$7,2,2,'The third surviving fact remains distinct.',
               'the third surviving fact remains distinct.',2,null,null)`,
      [duplicateFactId, lineageFactId, turnLimitFactId, fixture.ownerUserId, fixture.campaignId,
        fixture.worldVersionId, sameTurnId]
    );
    const duplicateParent = await parent(fixture, {
      turnId: sameTurnId,
      kind: "open_thread",
      ordinal: 2,
      content: `- [fact_id: ${duplicateFactId}] CAFE\u0301 GATE OPENS.`,
      metadata: { structuredFactIds: [duplicateFactId] }
    });
    const lineageParent = await parent(fixture, {
      turnId: sameTurnId,
      kind: "campaign_summary",
      ordinal: 2,
      content: "An unrelated inscription is filed here.",
      metadata: { structuredFactIds: [lineageFactId] }
    });
    await embeddedChunk(fixture, providerId, {
      parentId: duplicateParent.id,
      parentContentHash: duplicateParent.contentHash,
      kind: "open_thread",
      content: "CAFE\u0301 GATE OPENS.",
      vector: [1, 0]
    });
    await embeddedChunk(fixture, providerId, {
      parentId: lineageParent.id,
      parentContentHash: lineageParent.contentHash,
      kind: "campaign_summary",
      content: "An unrelated inscription is filed here.",
      vector: [0, 1]
    });

    const preview = await transaction(providerId, []).buildContextPreview(pool, {
      ...fixture,
      request: {
        budgetTokens: 4_096,
        compression: "auto",
        query: "café gate",
        recentTurns: 1,
        throughTurnNumber: 2
      }
    });
    const renderedParents = (preview.scopes as {
      chronicle: Array<{ id: string; turnId: string | null; kind: string }>;
    }).chronicle;
    const retrieval = preview.retrieval as {
      implementation: string;
      diversity: Record<string, number>;
    };

    expect(renderedParents).toHaveLength(2);
    expect(renderedParents.every((memory) => memory.turnId === sameTurnId)).toBe(true);
    expect(retrieval.implementation).toBe("chunked_hybrid");
    expect(retrieval.diversity).toEqual({
      candidateChunks: 5,
      candidateParents: 5,
      collapsedChunks: 0,
      canonicalLineagesCollapsed: 1,
      normalizedDuplicatesRemoved: 1,
      latestSceneParentsProtected: 0,
      semanticPenaltiesApplied: 0,
      selectedKinds: 2,
      selectedEntityIds: 0,
      turnLimitParentsRemoved: 1,
      selectedParents: 2
    });
  });

  it("fails closed instead of throwing for malformed canonical parent metadata", async () => {
    const { fixture, providerId } = await configuredFixture("malformed canonical metadata");
    await parent(fixture, {
      turnId: null,
      kind: "canonical_fact",
      ordinal: 1,
      content: "Malformed canonical metadata must not enter context.",
      metadata: { structuredFactIds: "not-an-array" }
    });

    const preview = await transaction(providerId, []).buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto", query: "malformed canonical", recentTurns: 1 }
    });

    expect(JSON.stringify(preview.scopes)).not.toContain("Malformed canonical metadata must not enter context");
  });

  it("uses the complete legacy path without chunk ranks when every current chunk is sanitized-skipped", async () => {
    const { fixture, providerId } = await configuredFixture("all skipped readiness");
    const memory = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The all-skipped archive remembers the amber lantern."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "campaign_summary",
      content: "The all-skipped archive remembers the amber lantern.",
      vector: [1, 0]
    });
    await pool.query(
      `UPDATE chronicle_memory_chunks
          SET embedding=NULL,embedding_status='skipped',embedding_skip_reason='chunk_embedding_skipped',
              embedding_provider_profile_id=NULL,embedding_model=NULL,embedding_dimensions=NULL,
              embedding_protocol_version=NULL,embedding_provider_fingerprint=NULL,
              embedding_content_hash=NULL,embedding_updated_at=NULL
        WHERE parent_memory_id=$1`,
      [memory.id]
    );
    const generation = transaction(providerId, []);
    const request = {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto" as const, query: "amber lantern", recentTurns: 1 }
    };
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const legacy = await generation.buildContextPreview(pool, request);
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const chunkRankStatements: string[] = [];
    const actual = await withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string" && statement.includes("/* chronicle_rank_batch:")) {
                chunkRankStatements.push(statement);
              }
              return target.query(statement as never, values as never);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      return generation.buildContextPreview(intercepted, request);
    });

    expect(actual).toMatchObject({ retrieval: { fallbackReason: "chunk_index_not_ready" } });
    expect(actual.scopes).toEqual(legacy.scopes);
    expect(actual.budget).toEqual(legacy.budget);
    expect(actual.metrics).toEqual(legacy.metrics);
    expect(chunkRankStatements).toEqual([]);
  });

  it("bounds legacy chronological coverage with a dedicated embedding provider while still spanning long history", async () => {
    const { fixture, providerId } = await configuredFixture("long legacy campaign");
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const turnCount = 120;
    for (let turn = 1; turn <= turnCount; turn += 1) {
      const created = await pool.query<{ id: string }>(
        `INSERT INTO turns (owner_user_id,campaign_id,turn_number,action,narration,state_snapshot_private,accepted_at)
         VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,now()) RETURNING id`,
        [fixture.ownerUserId, fixture.campaignId, turn, `Action ${turn}.`, `The company records passage ${turn}.`]
      );
      await pool.query(
        `INSERT INTO chronicle_memories
           (owner_user_id,campaign_id,world_version_id,turn_id,memory_kind,ordinal,content,token_estimate,importance)
         VALUES ($1,$2,$3,$4,'turn_fiction',$5,$6,12,0.5)`,
        [fixture.ownerUserId, fixture.campaignId, fixture.worldVersionId, created.rows[0]!.id, turn,
          `The company records passage ${turn}.`]
      );
    }
    await pool.query("UPDATE campaigns SET active_turn_number=$2 WHERE id=$1", [fixture.campaignId, turnCount]);

    const embeddingQueries: string[] = [];
    const preview = await transaction(providerId, embeddingQueries).buildContextPreview(pool, {
      ...fixture,
      request: { budgetTokens: 32_000, compression: "auto" as const, query: "passage", recentTurns: 8 }
    });

    const chronicle = (preview.scopes as {
      chronicle: readonly Readonly<{ ordinal: number; reason: string }>[];
    }).chronicle;
    const chronological = chronicle.filter((entry) => entry.reason === "chronological");
    // Previously every turn memory was added and only the token budget trimmed the prompt, so
    // the Chronicle scope grew with campaign length and crowded out relevance-selected entries.
    expect(chronological.length).toBeLessThanOrEqual(32);
    expect(chronicle.length).toBeLessThan(turnCount);
    // The sweep reaches the start of the campaign and most of the way to its end; the final
    // turns are claimed earlier by the dedicated recency selection rather than by this sweep.
    const ordinals = chronological.map((entry) => entry.ordinal);
    expect(Math.min(...ordinals)).toBeLessThanOrEqual(5);
    expect(Math.max(...ordinals)).toBeGreaterThanOrEqual(Math.floor(turnCount * 0.7));
    // The newest accepted turn is rendered as the current scene rather than Chronicle history,
    // so recency selection reaches the turn immediately before it.
    expect(chronicle.some((entry) => entry.ordinal >= turnCount - 1)).toBe(true);
    expect(embeddingQueries).toHaveLength(1);
    expect(preview.chronicleRetrieval).toMatchObject({
      configuredImplementation: "legacy_hybrid",
      effectiveImplementation: "legacy_hybrid",
      effectiveMode: "lexical_only",
      fallbackCode: "semantic_retrieval_unavailable",
      provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding" },
      queryVectorPath: "provider_only",
      providerCallOutcome: "succeeded",
      queryEmbeddingRequests: 1
    });
  });

  it("loads candidate vectors once instead of rendering them in every rank query", async () => {
    const { fixture, providerId } = await configuredFixture("vector loading");
    const memory = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The lantern keeper recorded the amber ledger."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "campaign_summary",
      content: "The lantern keeper recorded the amber ledger.",
      vector: [1, 0]
    });
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid' WHERE campaign_id=$1",
      [fixture.campaignId]
    );

    const rankStatements: string[] = [];
    const vectorLoads: string[] = [];
    const generation = transaction(providerId, []);
    const preview = await withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string") {
                if (statement.includes("/* chronicle_rank_batch:")) rankStatements.push(statement);
                if (statement.includes("embedding::text AS embedding")) vectorLoads.push(statement);
              }
              return target.query(statement as never, values as never);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      });
      return generation.buildContextPreview(intercepted as typeof database, {
        ...fixture,
        request: { budgetTokens: 4_096, compression: "auto" as const, query: "amber ledger", recentTurns: 1 }
      });
    });

    expect(preview.retrieval).toMatchObject({ implementation: "chunked_hybrid" });
    expect(rankStatements.length).toBeGreaterThan(1);
    // Rendering the campaign's vectors as text inside each rank query made retrieval latency
    // grow with campaign length; they are now fetched once for the fused candidate set.
    for (const statement of rankStatements) {
      expect(statement).not.toContain("embedding::text");
    }
    expect(vectorLoads).toHaveLength(1);
  });

  it.each([
    {
      failure: "times out",
      embed: async () => { throw new Error("fixture text embedding request timed out"); }
    },
    {
      failure: "returns a malformed vector",
      embed: async () => ({ embeddings: [[]], responseId: "malformed", usage: {}, reportedCost: null })
    },
    {
      failure: "returns an incompatible vector dimension",
      embed: async () => ({ embeddings: [[1, 0, 0]], responseId: "wrong-dimension", usage: {}, reportedCost: null })
    },
    {
      failure: "returns an all-zero vector",
      embed: async () => ({ embeddings: [[0, 0]], responseId: "zero-vector", usage: {}, reportedCost: null })
    }
  ])("uses the complete legacy path when an embedding provider $failure for a ready chunk query", async ({ failure, embed }) => {
    const { fixture, providerId } = await configuredFixture(`embedding provider runtime fallback ${failure}`);
    const memory = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The legacy fallback ledger remembers the cobalt lantern."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "campaign_summary",
      content: "The legacy fallback ledger remembers the cobalt lantern.",
      vector: [1, 0]
    });
    const request = {
      ...fixture,
      request: {
        budgetTokens: 4_096,
        compression: "auto" as const,
        query: "cobalt lantern",
        recentTurns: 1
      }
    };
    let embeddingAttempts = 0;
    const generation = createPostgresChronicleGenerationTransactionPort({
      embeddings: {
        async resolve(_database, requested) {
          return requested.selectedProviderProfileId === providerId
            ? { status: "resolved" as const, resolutionSource: "dedicated_embedding" as const, resolvedRole: "embedding" as const, providerProfileId: providerId, providerType: "openai_compatible", model: "chunk-embed-v1" }
            : { status: "unconfigured" as const, resolutionSource: "none" as const, resolvedRole: null };
        },
        async load() {
          return {
            id: providerId,
            model: "chunk-embed-v1",
            providerType: "openai_compatible",
            configuration: {},
            embed
          };
        },
        async embed(provider, documents) {
          embeddingAttempts += 1;
          return provider.embed(documents);
        },
        async fingerprint() { return "chunk-fingerprint"; },
        async recordHealth() {},
        async recordCost() { return null; },
        logDiagnostic() {}
      }
    });
    await pool.query(
      `UPDATE campaign_memory_configs
          SET retrieval_implementation='legacy_hybrid',embedding_enabled=false
        WHERE campaign_id=$1`,
      [fixture.campaignId]
    );
    const legacy = await generation.buildContextPreview(pool, request);
    await pool.query(
      `UPDATE campaign_memory_configs
          SET retrieval_implementation='chunked_hybrid',embedding_enabled=true
        WHERE campaign_id=$1`,
      [fixture.campaignId]
    );
    const chunkRankStatements: string[] = [];
    const actual = await withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string" && statement.includes("/* chronicle_rank_batch:")) {
                chunkRankStatements.push(statement);
              }
              return target.query(statement as never, values as never);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      return generation.buildContextPreview(intercepted, request);
    });

    expect(actual).toMatchObject({
      retrieval: {
        implementation: "chunked_hybrid",
        mode: "lexical_fallback",
        semanticAvailable: false,
        fallbackReason: "semantic_retrieval_unavailable"
      },
      chronicleRetrieval: {
        configuredImplementation: "chunked_hybrid",
        effectiveImplementation: "legacy_hybrid",
        effectiveMode: "lexical_only",
        fallbackCode: "semantic_retrieval_unavailable",
        provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding" },
        queryVectorPath: "provider_only",
        providerCallOutcome: "failed",
        queryEmbeddingRequests: 1,
        queryCacheHits: 0,
        queryCacheMisses: 1
      }
    });
    expect(actual.scopes).toEqual(legacy.scopes);
    expect(actual.budget).toEqual(legacy.budget);
    expect(actual.metrics).toEqual(legacy.metrics);
    expect(embeddingAttempts).toBe(1);
    expect(chunkRankStatements).toEqual([]);
    const cached = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM chronicle_query_embedding_cache WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    expect(cached.rows[0]?.count).toBe("0");
  });

  it("excludes a stale mixed-dimension chunk from inference before Legacy fallback embeds the query", async () => {
    const { fixture, providerId } = await configuredFixture("stale chunk dimension inference");
    const memory = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The legacy fallback ledger remembers the violet lantern."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "campaign_summary",
      content: "The legacy fallback ledger remembers the violet lantern.",
      vector: [1, 0]
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      chunkOrdinal: 1,
      kind: "campaign_summary",
      content: "A stale duplicate chunk must not influence inferred dimensions.",
      vector: [0, 1]
    });
    await pool.query(
      `UPDATE chronicle_memory_chunks
          SET embedding='[1,0,0]'::vector,embedding_dimensions=3,embedding_content_hash=NULL
        WHERE parent_memory_id=$1 AND chunk_ordinal=1`,
      [memory.id]
    );
    const request = {
      ...fixture,
      request: {
        budgetTokens: 4_096,
        compression: "auto" as const,
        query: "violet lantern",
        recentTurns: 1
      }
    };
    let embeddingAttempts = 0;
    const generation = createPostgresChronicleGenerationTransactionPort({
      embeddings: {
        async resolve() {
          return {
            status: "resolved" as const,
            resolutionSource: "dedicated_embedding" as const,
            resolvedRole: "embedding" as const,
            providerProfileId: providerId,
            providerType: "openai_compatible",
            model: "chunk-embed-v1"
          };
        },
        async load() {
          return {
            id: providerId,
            model: "chunk-embed-v1",
            providerType: "openai_compatible",
            configuration: {},
            async embed() {
              return { embeddings: [[1, 0, 0]], responseId: "wrong-dimension", usage: {}, reportedCost: null };
            }
          };
        },
        async embed(provider, documents) {
          embeddingAttempts += 1;
          return provider.embed(documents);
        },
        async fingerprint() { return "chunk-fingerprint"; },
        async recordHealth() {},
        async recordCost() { return null; },
        logDiagnostic() {}
      }
    });
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid',embedding_enabled=false WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const legacy = await generation.buildContextPreview(pool, request);
    await pool.query(
      "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid',embedding_enabled=true WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    const inferredDimensionRows: unknown[] = [];
    const chunkRankStatements: string[] = [];
    const actual = await withTransaction(pool, async (database) => {
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return async (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string" && statement.includes("/* chronicle_rank_batch:")) {
                chunkRankStatements.push(statement);
              }
              const result = await target.query(statement as never, values as never);
              if (typeof statement === "string" && statement.includes("FROM chronicle_memory_chunks chunk")
                && statement.includes("END AS expected_dimensions")
                && !statement.includes("AS chunk_index_ready")) {
                inferredDimensionRows.push(...result.rows);
              }
              return result;
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      return generation.buildContextPreview(intercepted, request);
    });

    expect(inferredDimensionRows).toEqual([{ expected_dimensions: 2 }]);
    expect(actual.scopes).toEqual(legacy.scopes);
    expect(actual.budget).toEqual(legacy.budget);
    expect(actual.chronicleRetrieval).toMatchObject({
      configuredImplementation: "chunked_hybrid",
      effectiveImplementation: "legacy_hybrid",
      effectiveMode: "lexical_only",
      fallbackCode: "chunk_index_not_ready",
      provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding" },
      queryVectorPath: "provider_only",
      providerCallOutcome: "failed",
      queryEmbeddingRequests: 1,
      queryCacheHits: 0,
      queryCacheMisses: 1
    });
    expect(embeddingAttempts).toBe(1);
    expect(chunkRankStatements).toEqual([]);
    const cached = await pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM chronicle_query_embedding_cache WHERE campaign_id=$1",
      [fixture.campaignId]
    );
    expect(cached.rows[0]?.count).toBe("0");
  });

  it("avoids partial query cache writes when a later vector has incompatible dimensions", async () => {
    const { fixture, providerId } = await configuredFixture("partial query cache");
    const content = "The amber lantern marks the safe archive crossing.";
    const turnId = await turn(fixture, 1, "Open the gate.", content);
    const memory = await parent(fixture, { turnId, kind: "turn_fiction", ordinal: 1, content });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id, parentContentHash: memory.contentHash, kind: "turn_narration", content, vector: [1, 0]
    });
    await pool.query("UPDATE campaigns SET active_turn_number=1 WHERE id=$1", [fixture.campaignId]);
    const queries: string[] = [];
    const charges: string[] = [];
    const generation = transaction(providerId, queries, 2, [], (_, index) => index ? [1, 0, 0] : [1, 0], (amount) => charges.push(amount));
    const request = { ...fixture, request: { budgetTokens: 4096, compression: "auto" as const, query: "Search the archive.", recentTurns: 1 } };
    const preview = await generation.buildContextPreview(pool, request);
    expect(queries.length).toBeGreaterThan(1);
    expect(charges).toEqual(["0.003"]);
    expect(preview.retrieval).toMatchObject({ semanticAvailable: false });
    const cached = await pool.query("SELECT id FROM chronicle_query_embedding_cache WHERE campaign_id=$1", [fixture.campaignId]);
    expect(cached.rows).toHaveLength(0);
    const recovered = await transaction(providerId, []).buildContextPreview(pool, request);
    expect(recovered.retrieval).toMatchObject({ semanticAvailable: true });
  });

  it("treats a stale incompatible cached chunk query vector as a miss and replaces it from the provider", async () => {
    const { fixture, providerId } = await configuredFixture("stale chunk query cache");
    const memory = await parent(fixture, {
      turnId: null,
      kind: "campaign_summary",
      ordinal: 1,
      content: "The amber lantern marks the safe archive crossing."
    });
    await embeddedChunk(fixture, providerId, {
      parentId: memory.id,
      parentContentHash: memory.contentHash,
      kind: "campaign_summary",
      content: "The amber lantern marks the safe archive crossing.",
      vector: [1, 0]
    });
    const queries: string[] = [];
    const generation = transaction(providerId, queries, null);
    const request = {
      ...fixture,
      request: { budgetTokens: 4_096, compression: "auto" as const, query: "amber lantern", recentTurns: 1 }
    };

    const initial = await generation.buildContextPreview(pool, request);
    expect(initial.chronicleRetrieval).toMatchObject({
      effectiveImplementation: "chunked_hybrid",
      effectiveMode: "semantic_hybrid",
      queryVectorPath: "provider_only",
      providerCallOutcome: "succeeded",
      queryEmbeddingRequests: 1,
      queryCacheHits: 0,
      queryCacheMisses: 1
    });
    await pool.query(
      `UPDATE chronicle_query_embedding_cache
          SET embedding='[1,0,0]'::vector,embedding_dimensions=3
        WHERE campaign_id=$1`,
      [fixture.campaignId]
    );
    queries.length = 0;

    const recovered = await generation.buildContextPreview(pool, request);

    expect(recovered.scopes).toEqual(initial.scopes);
    expect(recovered.budget).toEqual(initial.budget);
    expect(recovered.chronicleRetrieval).toMatchObject({
      effectiveImplementation: "chunked_hybrid",
      effectiveMode: "semantic_hybrid",
      queryVectorPath: "provider_only",
      providerCallOutcome: "succeeded",
      queryEmbeddingRequests: 1,
      queryCacheHits: 0,
      queryCacheMisses: 1
    });
    expect(queries).toHaveLength(1);
    const cached = await pool.query<{ embedding: string; embedding_dimensions: number }>(
      `SELECT embedding::text AS embedding,embedding_dimensions
         FROM chronicle_query_embedding_cache WHERE campaign_id=$1`,
      [fixture.campaignId]
    );
    expect(cached.rows).toEqual([{ embedding: "[1,0]", embedding_dimensions: 2 }]);
  });

  it("gates chunk retrieval on the complete terminal current-protocol readiness matrix", async () => {
    const cases = [
      { name: "wrong protocol", expected: "fallback" },
      { name: "wrong hash", expected: "fallback" },
      { name: "wrong provider", expected: "fallback" },
      { name: "wrong model", expected: "fallback" },
      { name: "wrong dimensions", expected: "fallback" },
      { name: "wrong embedding protocol", expected: "fallback" },
      { name: "wrong fingerprint", expected: "fallback" },
      { name: "pending", expected: "fallback" },
      { name: "embedded plus sanitized skipped", expected: "chunked" },
      { name: "embedded plus semantic disabled skip", expected: "chunked" },
      { name: "embedded plus capacity skip", expected: "chunked" },
      { name: "queued job", expected: "fallback" },
      { name: "running job", expected: "fallback" },
      { name: "failed job", expected: "fallback" },
      { name: "completed job", expected: "chunked" }
    ] as const;

    for (const readinessCase of cases) {
      const { fixture, providerId } = await configuredFixture(`readiness ${readinessCase.name}`);
      const firstTurn = await turn(fixture, 1, "Enter the archive.", "The first lantern is lit.");
      const secondTurn = await turn(fixture, 2, "Read the old oath.", "The second lantern is lit.");
      const first = await parent(fixture, {
        turnId: firstTurn,
        kind: "turn_fiction",
        ordinal: 1,
        content: "Turn 1\nNarration: The first lantern is lit."
      });
      const second = await parent(fixture, {
        turnId: secondTurn,
        kind: "turn_fiction",
        ordinal: 2,
        content: "Turn 2\nNarration: The second lantern is lit."
      });
      await embeddedChunk(fixture, providerId, {
        parentId: first.id,
        parentContentHash: first.contentHash,
        kind: "turn_narration",
        content: "The first lantern is lit.",
        vector: [1, 0]
      });
      await embeddedChunk(fixture, providerId, {
        parentId: second.id,
        parentContentHash: second.contentHash,
        kind: "turn_narration",
        content: "The second lantern is lit.",
        vector: [0, 1]
      });

      if (readinessCase.name === "wrong protocol") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET chunking_protocol_version='chronicle-chunk-v0' WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "wrong hash") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET parent_content_hash=repeat('a',64) WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "wrong provider") {
        const staleProvider = await pool.query<{ id: string }>(
          `INSERT INTO provider_profiles
             (owner_user_id,name,provider_type,provider_role,base_url,default_model)
           VALUES ($1,$2,'openai_compatible','embedding','http://stale.invalid/v1','chunk-embed-v1')
           RETURNING id`,
          [ownerUserId, `readiness stale provider ${fixture.campaignId}`]
        );
        await pool.query(
          "UPDATE chronicle_memory_chunks SET embedding_provider_profile_id=$2 WHERE parent_memory_id=$1",
          [second.id, staleProvider.rows[0]!.id]
        );
      } else if (readinessCase.name === "wrong model") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET embedding_model='chunk-embed-v0' WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "wrong dimensions") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET embedding_dimensions=3 WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "wrong embedding protocol") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET embedding_protocol_version='chronicle-embedding-v0' WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "wrong fingerprint") {
        await pool.query(
          "UPDATE chronicle_memory_chunks SET embedding_provider_fingerprint='stale-fingerprint' WHERE parent_memory_id=$1",
          [second.id]
        );
      } else if (readinessCase.name === "pending") {
        await pool.query(
          `UPDATE chronicle_memory_chunks
              SET embedding=NULL,embedding_status='pending',embedding_skip_reason=NULL,
                  embedding_provider_profile_id=NULL,embedding_model=NULL,embedding_dimensions=NULL,
                  embedding_protocol_version=NULL,embedding_provider_fingerprint=NULL,
                  embedding_content_hash=NULL,embedding_updated_at=NULL
            WHERE parent_memory_id=$1`,
          [second.id]
        );
      } else if (readinessCase.name === "embedded plus sanitized skipped"
        || readinessCase.name === "embedded plus semantic disabled skip"
        || readinessCase.name === "embedded plus capacity skip") {
        const reason = readinessCase.name === "embedded plus semantic disabled skip"
          ? "semantic_retrieval_disabled"
          : readinessCase.name === "embedded plus capacity skip"
            ? "chunk_exceeds_provider_capacity"
            : "chunk_embedding_skipped";
        await pool.query(
          `UPDATE chronicle_memory_chunks
              SET embedding=NULL,embedding_status='skipped',embedding_skip_reason=$2,
                  embedding_provider_profile_id=NULL,embedding_model=NULL,embedding_dimensions=NULL,
                  embedding_protocol_version=NULL,embedding_provider_fingerprint=NULL,
                  embedding_content_hash=NULL,embedding_updated_at=NULL
            WHERE parent_memory_id=$1`,
          [second.id, reason]
        );
      } else if (readinessCase.name === "queued job") {
        await pool.query(
          "INSERT INTO chronicle_chunk_jobs (owner_user_id,campaign_id,status) VALUES ($1,$2,'queued')",
          [ownerUserId, fixture.campaignId]
        );
      } else if (readinessCase.name === "running job") {
        await pool.query(
          `INSERT INTO chronicle_chunk_jobs
             (owner_user_id,campaign_id,status,lease_owner,lease_token,lease_expires_at)
           VALUES ($1,$2,'running','readiness-worker',gen_random_uuid(),now()+interval '5 minutes')`,
          [ownerUserId, fixture.campaignId]
        );
      } else if (readinessCase.name === "failed job") {
        await pool.query(
          "INSERT INTO chronicle_chunk_jobs (owner_user_id,campaign_id,status,error_message) VALUES ($1,$2,'failed','fixture')",
          [ownerUserId, fixture.campaignId]
        );
      } else if (readinessCase.name === "completed job") {
        await pool.query(
          "INSERT INTO chronicle_chunk_jobs (owner_user_id,campaign_id,status,completed_at) VALUES ($1,$2,'completed',now())",
          [ownerUserId, fixture.campaignId]
        );
      }

      const queries: string[] = [];
      const generation = transaction(providerId, queries);
      await pool.query(
        "UPDATE campaign_memory_configs SET retrieval_implementation='legacy_hybrid' WHERE campaign_id=$1",
        [fixture.campaignId]
      );
      const legacy = await generation.buildContextPreview(pool, {
        ...fixture,
        request: {
          budgetTokens: 4_096,
          compression: "auto",
          query: "old oath",
          recentTurns: 1,
          throughTurnNumber: 2
        }
      });
      await pool.query(
        "UPDATE campaign_memory_configs SET retrieval_implementation='chunked_hybrid' WHERE campaign_id=$1",
        [fixture.campaignId]
      );
      const chunkRankStatements: string[] = [];
      const actual = await withTransaction(pool, async (database) => {
        const intercepted = new Proxy(database, {
          get(target, property) {
            if (property === "query") {
              return (statement: unknown, values?: readonly unknown[]) => {
                if (typeof statement === "string" && statement.includes("/* chronicle_rank_batch:")) {
                  chunkRankStatements.push(statement);
                }
                return target.query(statement as never, values as never);
              };
            }
            const value = Reflect.get(target, property, target) as unknown;
            return typeof value === "function" ? value.bind(target) : value;
          }
        }) as DatabaseClient;
        return generation.buildContextPreview(intercepted, {
          ...fixture,
          request: {
            budgetTokens: 4_096,
            compression: "auto",
            query: "old oath",
            recentTurns: 1,
            throughTurnNumber: 2
          }
        });
      });

      if (readinessCase.expected === "chunked") {
        expect(actual, readinessCase.name).toMatchObject({
          retrieval: { implementation: "chunked_hybrid" }
        });
      } else {
        expect(actual, readinessCase.name).toMatchObject({
          retrieval: { fallbackReason: "chunk_index_not_ready" }
        });
        expect(actual.scopes, readinessCase.name).toEqual(legacy.scopes);
        expect(actual.budget, readinessCase.name).toEqual(legacy.budget);
        expect(actual.metrics, readinessCase.name).toEqual(legacy.metrics);
        expect(chunkRankStatements, readinessCase.name).toEqual([]);
      }
    }
  });
});
