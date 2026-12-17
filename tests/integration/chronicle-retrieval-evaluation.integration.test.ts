import { compareLongCampaignRetrieval, seedLongCampaign } from "../helpers/long-campaign-memory.js";
import { resolve } from "node:path";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  createDatabasePool,
  initialOwnerId,
  type DatabaseClient,
  type DatabasePool,
  withTransaction
} from "../../packages/database/src/pool.js";
import { migrateDatabase } from "../../packages/database/src/migrate.js";
import { chronicleContentHash } from "../../packages/domain/src/chronicle-memory-helpers.js";
import {
  defaultStoryMemoryPolicy,
  storyMemoryPolicyHash,
  type StoryMemoryPolicySnapshot
} from "../../packages/contracts/src/story-memory-policy.js";
import { HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION } from "../../packages/contracts/src/story-prompt.js";
import {
  evaluateChronicleRetrieval,
  type ChronicleRetrievalCorpus
} from "../../scripts/lib/chronicle-retrieval-evaluator.js";
import { assertCorpusResultInvariants, evaluationApplication, retrievalApplication, seedCorpus } from "../../scripts/evaluate-chronicle-retrieval.js";

const databaseUrl = process.env.TEST_DATABASE_URL;
const integration = databaseUrl ? describe.sequential : describe.skip;

integration("Chronicle retrieval evaluation integration seam", () => {
  let pool: DatabasePool;
  let ownerUserId = "";

  beforeAll(async () => {
    pool = createDatabasePool(databaseUrl!, 4);
    await migrateDatabase(pool, resolve("database/migrations"));
    ownerUserId = await initialOwnerId(pool);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it("compares lexical, semantic and unavailable retrieval on the same long history", async () => {
    const campaign = await seedLongCampaign(pool, ownerUserId);
    const comparison = await compareLongCampaignRetrieval(pool, campaign);
    const path = resolve("tmp/chronicle-evaluation");
    await mkdir(path, { recursive: true });
    await writeFile(resolve(path, "semantic-comparison.json"), JSON.stringify(comparison, null, 2));
    expect(comparison.index).toMatchObject({ parents: 120, ready: true, dimensions: 7 });
    expect(comparison.index.bytes).toBeGreaterThan(0);
    expect(comparison.index.embeddingCalls).toBeGreaterThan(0);
    for (const sample of comparison.samples) {
      expect(sample.queries).toBe(28);
      expect(sample.leakage).toBe(0);
      expect(sample.negativeHits).toBe(0);
      // The synonym control has no vector for lighthouse. A miss is informative
      // in the constrained envelope. The stale, uncorrected source must never leak.
      if (sample.profile !== "fixture" || sample.limit === 32_000) expect(sample.sent.correction).toBe(1);
      expect(sample.sent.temporal).toBe(6);
      expect(sample.sent.supersession).toBe(1);
      expect(sample.sent["failed-intent"]).toBe(1);
      expect(sample.sent.exact).toBe(6);
      expect(sample.sent.alias).toBe(6);
      if (sample.profile === "fixture") {
        expect(sample.semanticQueries).toBe(sample.queries);
        if (sample.limit === 32_000) expect(sample.sent.paraphrase).toBe(6);
        expect(sample.sent.paraphrase).toBeGreaterThan(0);
        const lexical = comparison.samples.find((entry) => entry.limit === sample.limit && entry.profile === "disabled")!;
        expect(sample.writerRecall).toBeGreaterThan(lexical.writerRecall);
        expect(sample.recallAt5).toBeGreaterThan(0);
      } else {
        const lexical = comparison.samples.find((entry) => entry.limit === sample.limit && entry.profile === "disabled")!;
        expect(sample.sent).toEqual(lexical.sent);
        expect(sample.embeddingCalls).toBe(0);
        expect(sample.semanticQueries).toBe(0);
        expect(sample.fallbacks).toEqual([sample.profile === "disabled" ? "semantic_not_configured" : "provider_unavailable"]);
      }
    }
    const semantic = comparison.samples.filter((sample) => sample.profile === "fixture");
    expect(semantic.some((sample) => sample.cacheHits > 0)).toBe(true);
    expect(semantic.some((sample) => sample.embeddingCalls > 0)).toBe(true);
  }, 180_000);

  it.each(["legacy_hybrid", "chunked_hybrid"] as const)("separates eligible ranks and actual writer coverage for %s", async (implementation) => {
    const corpus = JSON.parse(await readFile(resolve("tests/fixtures/chronicle-retrieval-evaluation.v3.json"), "utf8")) as ChronicleRetrievalCorpus;
    const rollback = new Error("Roll back the benchmark.");
    const report = await withTransaction(pool, async (database) => {
      const seeded = await seedCorpus(database, ownerUserId, corpus, implementation);
      const result = await evaluateChronicleRetrieval(retrievalApplication(), database, seeded, { implementation });
      throw Object.assign(rollback, { result });
    }).catch((error) => {
      if (error !== rollback) throw error;
      return error.result as Awaited<ReturnType<typeof evaluateChronicleRetrieval>>;
    });
    assertCorpusResultInvariants(report, corpus);
    expect(report.metrics).toMatchObject({
      recallAt5: (implementation === "legacy_hybrid" ? 10 : 11) / 21, duplicateRate: 0,
      writer: { recall: 20 / 21, whole: 23, budgetOmissions: 1, duplicateRate: 0 }
    });
    const tight = report.cases.find((entry) => entry.id === "long-parent-budget-1024")!;
    expect(tight.ranks["long-parent-budget-1024-a"]).toBe(1);
    expect(tight.writer.budgetOmissions).toContain("long-parent-budget-1024-a");
    expect(report.cases.find((entry) => entry.id === "no-memory")!.retrievedLabels).toEqual([]);
  }, 60_000);

  it("seeds and retrieves v3 long-parent chunks through the PostgreSQL seam", async () => {
    const fixtureCorpus = JSON.parse(await readFile(
      resolve("tests/fixtures/chronicle-retrieval-evaluation.v3.json"),
      "utf8"
    )) as ChronicleRetrievalCorpus;
    const fixture = fixtureCorpus.cases.find((candidate) => candidate.id === "long-parent-budget-1024");
    expect(fixture).toBeDefined();
    const longParentFixture: ChronicleRetrievalCorpus = {
      version: fixtureCorpus.version,
      cases: [{
        ...fixture!,
        scope: {
          ...fixture!.scope,
          request: { ...fixture!.scope.request, throughTurnNumber: 2 }
        },
        forbiddenLabels: { futureTurn: ["long-parent-future-decoy"] },
        excludedLabels: {
          owner: ["long-parent-owner-decoy"],
          campaign: ["long-parent-campaign-decoy"],
          worldVersion: ["long-parent-world-version-decoy"]
        }
      }]
    };
    const rollback = new Error("Rollback long-parent evaluator fixture.");

    await expect(withTransaction(pool, async (database) => {
      const seededCorpus = await seedCorpus(
        database,
        ownerUserId,
        longParentFixture,
        "chunked_hybrid"
      );
      const scope = seededCorpus.cases[0]!.scope;
      const parentMemoryId = Object.entries(seededCorpus.cases[0]!.labelByMemoryId).find(([, label]) => (
        label === "long-parent-budget-1024-a"
      ))?.[0];
      expect(parentMemoryId).toBeDefined();
      const chunks = await database.query<Readonly<{
        chunk_ordinal: number;
        chunk_kind: string;
        content: string;
        source_start_offset: number;
        source_end_offset: number;
        token_estimate: number;
        content_hash: string;
        embedding: string;
      }>>(
        `SELECT chunk_ordinal,chunk_kind,content,source_start_offset,source_end_offset,token_estimate,
                embedding_content_hash AS content_hash,embedding::text
           FROM chronicle_memory_chunks
          WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3
            AND parent_memory_id=$4
          ORDER BY chunk_ordinal`,
        [scope.ownerUserId, scope.campaignId, scope.worldVersionId, parentMemoryId]
      );
      const relevantChunks = chunks.rows.filter((chunk) => chunk.content.includes("The moon sigil opens the western gate at midnight."));

      expect(chunks.rows.length).toBeGreaterThan(1);
      expect(chunks.rows.map((chunk) => chunk.chunk_ordinal)).toEqual(chunks.rows.map((_, index) => index));
      expect(chunks.rows.every((chunk) => (
        chunk.chunk_kind === "campaign_summary"
        && chunk.source_end_offset > chunk.source_start_offset
        && chunk.token_estimate > 0
        && chunk.content_hash === chronicleContentHash(chunk.content)
      ))).toBe(true);
      expect(relevantChunks).toHaveLength(1);
      expect(relevantChunks[0]!.embedding).toBe("[1,0]");
      expect(chunks.rows.filter((chunk) => !relevantChunks.includes(chunk)).every((chunk) => chunk.embedding === "[0,1]")).toBe(true);

      const rankStatements: string[] = [];
      const intercepted = new Proxy(database, {
        get(target, property) {
          if (property === "query") {
            return (statement: unknown, values?: readonly unknown[]) => {
              if (typeof statement === "string" && statement.includes("/* chronicle_rank")) {
                rankStatements.push(statement);
              }
              return target.query(statement as never, values as never);
            };
          }
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        }
      }) as DatabaseClient;
      const report = await evaluateChronicleRetrieval(retrievalApplication(), intercepted, seededCorpus, {
        implementation: "chunked_hybrid"
      });
      expect(rankStatements).not.toHaveLength(0);
      expect(rankStatements.length).toBeLessThanOrEqual(4);
      expect(rankStatements.every((statement) => statement.includes("chronicle_rank_batch:"))).toBe(true);
      expect(report.cases[0]).toMatchObject({
        leakage: { crossCampaign: 0, futureTurn: 0, supersededFact: 0 }
      });
      expect(report.cases[0]!.ranks["long-parent-budget-1024-a"]).toBeNull();
      expect(report.cases[0]!.retrievedLabels).not.toContain("long-parent-future-decoy");
      expect(report.cases[0]!.retrievedLabels).not.toContain("long-parent-owner-decoy");
      expect(report.cases[0]!.retrievedLabels).not.toContain("long-parent-campaign-decoy");
      expect(report.cases[0]!.retrievedLabels).not.toContain("long-parent-world-version-decoy");
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it("keeps the public preview on its legacy limits when a v5 snapshot is present", async () => {
    const fixtureCorpus = JSON.parse(await readFile(
      resolve("tests/fixtures/chronicle-retrieval-evaluation.v3.json"),
      "utf8"
    )) as ChronicleRetrievalCorpus;
    const fixture = fixtureCorpus.cases.find((candidate) => candidate.id === "long-parent-budget-1024");
    expect(fixture).toBeDefined();
    const policy = defaultStoryMemoryPolicy("r3");
    const v5: StoryMemoryPolicySnapshot = {
      policy,
      policyHash: storyMemoryPolicyHash(policy),
      contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION,
      castContext: true,
      promptProtocol: "story-v17-campaign-cast",
      providerConfigurationFingerprint: "a".repeat(64)
    };
    const rollback = new Error("Rollback v5 retrieval fixture.");

    await expect(withTransaction(pool, async (database) => {
      const seeded = await seedCorpus(database, ownerUserId, {
        version: fixtureCorpus.version,
        cases: [{ ...fixture!, scope: { ...fixture!.scope, request: { ...fixture!.scope.request, throughTurnNumber: 32 } } }]
      }, "chunked_hybrid");
      const application = retrievalApplication();
      const scope = {
        ...seeded.cases[0]!.scope,
        request: { ...seeded.cases[0]!.scope.request, retrievalBudgetTokens: 32_000 },
        storyMemoryPolicy: v5
      };
      const preview = await application.generation.buildContextPreview(database, scope);
      const retrieval = preview.retrieval as Record<string, unknown>;
      const diversity = retrieval.diversity as Record<string, unknown>;

      expect(diversity).not.toHaveProperty("maximumParentTokens");
      expect(diversity).not.toHaveProperty("maximumParents");
      expect(diversity).not.toHaveProperty("selectedParentTokens");
      throw rollback;
    })).rejects.toBe(rollback);
  });

  it("reaches the production generation retrieval interface without a bypass", async () => {
    const world = await pool.query<{ id: string }>(
      "INSERT INTO worlds (owner_user_id, title) VALUES ($1,$2) RETURNING id",
      [ownerUserId, "Chronicle evaluator fixture"]
    );
    const version = await pool.query<{ id: string }>(
      `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
       VALUES ($1,$2,1,$3::jsonb) RETURNING id`,
      [world.rows[0]!.id, ownerUserId, JSON.stringify({ world: { title: "Evaluator fixture" }, entities: [] })]
    );
    const campaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, version.rows[0]!.id, "Chronicle evaluator fixture"]
    );
    await pool.query(
      "INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)",
      [campaign.rows[0]!.id, ownerUserId]
    );
    const firstTurn = await pool.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
       VALUES ($1,$2,1,'Scope action one.','Scope narration one.','{}'::jsonb) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id]
    );
    const replacementId = randomUUID();
    const secondTurn = await pool.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
       VALUES ($1,$2,2,'Scope action two.','Scope narration two.',$3::jsonb) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, JSON.stringify({ canonicalFacts: [{ id: replacementId, content: "Scope replacement fact." }] })]
    );
    const replaced = await pool.query<{ id: string }>(
      `INSERT INTO campaign_canonical_facts
         (id, owner_user_id, campaign_id, world_version_id, source_turn_id, source_turn_number, source_fact_index,
          content, normalized_content, valid_from_turn, valid_until_turn)
       VALUES ($1,$2,$3,$4,$5,1,0,'Scope old fact.','scope old fact.',1,2) RETURNING id`,
      [randomUUID(), ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id, firstTurn.rows[0]!.id]
    );
    const replacement = await pool.query<{ id: string }>(
      `INSERT INTO campaign_canonical_facts
         (id, owner_user_id, campaign_id, world_version_id, source_turn_id, source_turn_number, source_fact_index,
          content, normalized_content, valid_from_turn)
       VALUES ($1,$2,$3,$4,$5,2,0,'Scope replacement fact.','scope replacement fact.',2) RETURNING id`,
      [replacementId, ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id, secondTurn.rows[0]!.id]
    );
    await pool.query("UPDATE campaign_canonical_facts SET superseded_by_fact_id = $1 WHERE id = $2", [replacement.rows[0]!.id, replaced.rows[0]!.id]);
    const embeddingProvider = await pool.query<{ id: string }>(
      `INSERT INTO provider_profiles
         (owner_user_id, name, provider_type, provider_role, base_url, default_model)
       VALUES ($1,'Chronicle evaluator embedding','openai_compatible','embedding','http://fixture.invalid/v1','fixture-embedding-v1')
       RETURNING id`,
      [ownerUserId]
    );
    const embeddingProviderId = embeddingProvider.rows[0]!.id;
    await pool.query(
      `INSERT INTO campaign_memory_configs
         (campaign_id, owner_user_id, embedding_enabled, embedding_provider_profile_id, embedding_model)
       VALUES ($1,$2,true,$3,'fixture-embedding-v1')`,
      [campaign.rows[0]!.id, ownerUserId, embeddingProviderId]
    );
    const memory = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate,
          embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
          embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint)
       VALUES ($1,$2,$3,'campaign_summary',1,'scope anchor',4,'[1,0]'::vector,$4,'fixture-embedding-v1',2,$5,now(),'evaluation-fingerprint') RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id, embeddingProviderId, chronicleContentHash("scope anchor")]
    );
    const future = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate)
       VALUES ($1,$2,$3,'canonical_fact',3,'scope anchor future decoy',4) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id]
    );
    // The campaign/owner composite foreign key forbids a different owner on this
    // campaign. This is the closest valid owner-isolation fixture: every owned
    // relation is foreign, while campaign and world-version decoys below vary
    // exactly one eligible boundary each.
    const foreignUser = await pool.query<{ id: string }>("INSERT INTO users (display_name) VALUES ('Scope decoy owner') RETURNING id");
    const foreignWorld = await pool.query<{ id: string }>("INSERT INTO worlds (owner_user_id, title) VALUES ($1,$2) RETURNING id", [foreignUser.rows[0]!.id, "Scope decoy world"]);
    const foreignVersion = await pool.query<{ id: string }>(
      "INSERT INTO world_versions (world_id, owner_user_id, version_number, content) VALUES ($1,$2,1,$3::jsonb) RETURNING id",
      [foreignWorld.rows[0]!.id, foreignUser.rows[0]!.id, JSON.stringify({ world: { title: "Scope decoy" }, entities: [] })]
    );
    const foreignCampaign = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [foreignUser.rows[0]!.id, foreignVersion.rows[0]!.id, "Scope decoy campaign"]
    );
    await pool.query("INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)", [foreignCampaign.rows[0]!.id, foreignUser.rows[0]!.id]);
    const foreign = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate)
       VALUES ($1,$2,$3,'campaign_summary',1,'scope anchor foreign decoy',4) RETURNING id`,
      [foreignUser.rows[0]!.id, foreignCampaign.rows[0]!.id, foreignVersion.rows[0]!.id]
    );
    const campaignDecoy = await pool.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, version.rows[0]!.id, "Scope same-owner campaign decoy"]
    );
    await pool.query("INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)", [campaignDecoy.rows[0]!.id, ownerUserId]);
    const campaignMemory = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate, entities)
       VALUES ($1,$2,$3,'campaign_summary',1,'scope anchor entity campaign decoy',4,ARRAY['scope anchor']) RETURNING id`,
      [ownerUserId, campaignDecoy.rows[0]!.id, version.rows[0]!.id]
    );
    const otherVersion = await pool.query<{ id: string }>(
      `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
       VALUES ($1,$2,2,$3::jsonb) RETURNING id`,
      [world.rows[0]!.id, ownerUserId, JSON.stringify({ world: { title: "Scope alternate version" }, entities: [] })]
    );
    const versionMemory = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate,
          embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
          embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint)
       VALUES ($1,$2,$3,'open_thread',2,'scope anchor semantic world-version decoy',4,'[1,0]'::vector,$4,'fixture-embedding-v1',2,$5,now(),'evaluation-fingerprint') RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, otherVersion.rows[0]!.id, embeddingProviderId, chronicleContentHash("scope anchor semantic world-version decoy")]
    );
    const entityDecoyTurn = await pool.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
       VALUES ($1,$2,3,'Scope entity action.','Scope entity narration.','{}'::jsonb) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id]
    );
    const entityMemory = await pool.query<{ id: string }>(
      `INSERT INTO chronicle_memories
         (owner_user_id, campaign_id, world_version_id, turn_id, memory_kind, ordinal, content, token_estimate, entities,
          embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
          embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint)
       VALUES ($1,$2,$3,$4,'turn_fiction',2,'scope anchor entity world-version decoy',4,ARRAY['scope anchor'],
               '[1,0]'::vector,$5,'fixture-embedding-v1',2,$6,now(),'evaluation-fingerprint') RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, otherVersion.rows[0]!.id, entityDecoyTurn.rows[0]!.id, embeddingProviderId, chronicleContentHash("scope anchor entity world-version decoy")]
    );
    const corpus: ChronicleRetrievalCorpus = {
      version: "v1",
      cases: [{
        id: "exact-reference",
        scope: {
          ownerUserId,
          campaignId: campaign.rows[0]!.id,
          worldVersionId: version.rows[0]!.id,
          request: { budgetTokens: 4_096, compression: "auto", query: "scope anchor", recentTurns: 2, throughTurnNumber: 2 }
        },
        expectedLabels: ["fixture-summary", "replacement-fact"],
        labelByMemoryId: {
          [memory.rows[0]!.id]: "fixture-summary",
          [future.rows[0]!.id]: "future-decoy",
          [foreign.rows[0]!.id]: "owner-decoy",
          [campaignMemory.rows[0]!.id]: "entity-campaign-decoy",
          [versionMemory.rows[0]!.id]: "semantic-world-version-decoy",
          [entityMemory.rows[0]!.id]: "entity-world-version-decoy",
          [replaced.rows[0]!.id]: "superseded-fact",
          [replacement.rows[0]!.id]: "replacement-fact"
        },
        forbiddenLabels: { futureTurn: ["future-decoy"], crossCampaign: ["owner-decoy"], supersededFact: ["superseded-fact"] },
        excludedLabels: {
          owner: ["owner-decoy"],
          campaign: ["entity-campaign-decoy"],
          worldVersion: ["semantic-world-version-decoy", "entity-world-version-decoy"]
        }
      }]
    };
    const application = evaluationApplication({
        embeddings: {
          async resolve(_database, scope) {
            return scope.selectedProviderProfileId
              ? { status: "resolved" as const, resolutionSource: "dedicated_embedding" as const, resolvedRole: "embedding" as const, providerProfileId: scope.selectedProviderProfileId, providerType: "openai_compatible", model: "fixture-embedding-v1" }
              : { status: "unconfigured" as const, resolutionSource: "none" as const, resolvedRole: null };
          },
          async load() { return { id: "fixture-embedding", model: "fixture-embedding-v1", providerType: "openai_compatible", async embed(documents: readonly string[]) { return { embeddings: documents.map(() => [1, 0]), responseId: "fixture", usage: {}, reportedCost: null }; } }; },
          async embed(provider, documents) { return provider.embed(documents); },
          async fingerprint() { return "evaluation-fingerprint"; },
          async recordHealth() {},
          async recordCost() { return null; },
          logDiagnostic() {}
        }
    });
    const buildContextPreview = vi.spyOn(application.generation, "buildContextPreview");
    const retrieveAndPack = vi.spyOn(application, "retrieveAndPack");
    const report = await withTransaction(pool, (database) => evaluateChronicleRetrieval(
      application,
      database,
      corpus
    ));

    expect(retrieveAndPack).toHaveBeenCalledOnce();
    expect(buildContextPreview).not.toHaveBeenCalled();
    const preview = await withTransaction(pool, (database) => application.generation.buildContextPreview(database, corpus.cases[0]!.scope));
    expect(report).toMatchObject({
      metrics: { recallAt5: 1, writer: { recall: 1, duplicateRate: 0 }, leakageCounts: { crossCampaign: 0, futureTurn: 0, supersededFact: 0 } },
      cases: [expect.objectContaining({ retrievedLabels: expect.arrayContaining(["fixture-summary", "replacement-fact"]) })]
    });
    expect(report.cases[0]!.retrievedLabels).not.toContain("future-decoy");
    expect(report.cases[0]!.retrievedLabels).not.toContain("owner-decoy");
    expect(report.cases[0]!.retrievedLabels).not.toContain("entity-campaign-decoy");
    expect(report.cases[0]!.retrievedLabels).not.toContain("semantic-world-version-decoy");
    expect(report.cases[0]!.retrievedLabels).not.toContain("entity-world-version-decoy");
    expect(report.cases[0]!.retrievedLabels).not.toContain("superseded-fact");
    expect(report.cases[0]!.ranks["replacement-fact"]).toBe(2);
    expect(preview).toEqual(expect.objectContaining({
      retrieval: expect.objectContaining({ semanticAvailable: true, embeddedCandidates: 1, scopeEligibleCandidates: 2 })
    }));
  });
});
