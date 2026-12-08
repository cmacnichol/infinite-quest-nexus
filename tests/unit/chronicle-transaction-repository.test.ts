import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  createPostgresChronicleConfigurationRepository,
  createPostgresChronicleGenerationTransactionPort,
  createPostgresChronicleJobRepository,
  createPostgresChronicleWorkerStatePort,
  type ChronicleTransactionEmbeddingPort
} from "../../packages/database/src/chronicle-repository.js";
import { MAX_CONTINUITY_OPEN_THREADS } from "../../packages/contracts/src/story-prompt.js";
import { loadPostgresChronicleGenerationContext } from "../../packages/database/src/chronicle-generation-context.js";
import { createPostgresChronicleQueryCacheRepository } from "../../packages/database/src/chronicle-query-cache-repository.js";
import { projectStateCorrection } from "../../packages/database/src/chronicle-state-correction-repository.js";
import type { DatabaseClient, DatabasePool } from "../../packages/database/src/pool.js";

type QueryResult = Readonly<{
  rows: readonly Record<string, unknown>[];
  rowCount?: number;
}>;

function databaseClient(
  query: (sql: string, values: readonly unknown[]) => QueryResult | Promise<QueryResult>
): DatabaseClient {
  return {
    query: vi.fn((sql: string, values: readonly unknown[]) => {
      if (sql.includes("JOIN campaign_state_edits edit")) return { rows: [], rowCount: 0 };
      if (/^(?:SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) chronicle_(?:retrieval|query_embedding_cache)_/.test(sql)) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("UPDATE chronicle_query_embedding_cache")) return { rows: [], rowCount: 0 };
      if (sql.includes("END AS expected_dimensions") && !sql.includes("AS chunk_index_ready")) {
        return { rows: [{ expected_dimensions: 2 }], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO chronicle_query_embedding_cache")
        || sql.includes("DELETE FROM chronicle_query_embedding_cache")
        || (sql.includes("pg_advisory_xact_lock")
          && typeof values[0] === "string" && values[0].startsWith("chronicle-query-cache:"))) {
        return { rows: [], rowCount: 0 };
      }
      return query(sql, values);
    })
  } as unknown as DatabaseClient;
}

function databasePool(
  query: (sql: string, values: readonly unknown[]) => QueryResult | Promise<QueryResult>
): DatabasePool {
  const client = {
    ...databaseClient((sql, values) => {
      if (["BEGIN", "COMMIT", "ROLLBACK"].includes(sql)) return { rows: [], rowCount: 0 };
      return query(sql, values);
    }),
    release: vi.fn()
  } as unknown as DatabaseClient;
  return {
    connect: vi.fn(async () => client),
    query: vi.fn(query),
    totalCount: 0
  } as unknown as DatabasePool;
}

function acceptsDisabledAutomaticChunkEnqueue(sql: string): QueryResult | null {
  if (sql === "SAVEPOINT automatic_chronicle_chunk_enqueue"
    || sql === "RELEASE SAVEPOINT automatic_chronicle_chunk_enqueue") {
    return { rows: [], rowCount: 0 };
  }
  if (sql.includes("JOIN campaign_memory_configs config")) return { rows: [] };
  return null;
}

function embeddingPort(
  overrides: Partial<ChronicleTransactionEmbeddingPort> = {}
): ChronicleTransactionEmbeddingPort {
  const unavailable = async (): Promise<never> => {
    throw new Error("unexpected embedding operation");
  };
  return {
    resolve: unavailable,
    load: unavailable,
    embed: unavailable,
    fingerprint: unavailable,
    recordHealth: unavailable,
    recordCost: unavailable,
    logDiagnostic: vi.fn(),
    ...overrides
  };
}

const scope = {
  ownerUserId: "owner-1",
  campaignId: "campaign-1",
  worldVersionId: "world-version-1"
} as const;

describe("PostgreSQL Chronicle generation transaction port", () => {
  it("loads complete private authority from accepted rows when Chronicle has no derived memory", async () => {
    const contextScope = {
      ownerUserId: "owner",
      campaignId: "campaign",
      worldVersionId: "world-version",
      operationKind: "append" as const,
      expectedTurnNumber: 2,
      query: "moon gate"
    };
    const client = {
      query: vi.fn(async (sql: string) => {
      if (sql.includes("FOR UPDATE OF campaign, state")) return { rows: [{ active_turn_number: 1, world_version_id: "world-version", revision: 3 }] };
      if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [{ state_snapshot_private: { continuitySummary: "The warden is dead.", scratchpad: "password: moonfall", canonicalFacts: [], openThreads: [] }, revision: 5 }] };
      if (sql.includes("FROM effective_turn_narrations") && sql.includes("correction_revision")) return { rows: [{ id: "11111111-1111-4111-8111-111111111111", effective_narration: "The warden dies at dawn.", correction_revision: 2 }] };
      if (sql.includes("generation_context_state")) return { rows: [{
        world_content: { world: { rules: "Never resurrect the warden." } }, selected_character_id: "hero",
        initial_state_snapshot: { continuitySummary: "", scratchpad: "", openThreads: [], canonicalFacts: [] }, scratchpad_private: ""
      }] };
      if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [{ state_snapshot_private: { continuitySummary: "The warden is dead.", scratchpad: "password: moonfall", canonicalFacts: [], openThreads: [] } }] };
      if (sql.includes("FROM turns") && sql.includes("state_snapshot_private")) return { rows: [{ state_snapshot_private: {
        continuitySummary: "The warden lives.", scratchpad: "old", canonicalFacts: [], openThreads: ["Old thread."],
        trackers: [{ id: "ward", name: "Ward", value: "thin", rules: "fiction" }], rpgStats: [{ id: "courage", name: "Courage", value: 50, note: "steady" }], eventTriggers: [{ id: "bell", label: "Bell", timing: "after", condition: "The gate opens.", effect: "The bell rings." }], pendingEventTriggers: [{ id: "pending-bell", sourceTriggerId: "bell", name: "Bell", timing: "after", instructions: "Ring once." }]
      } }] };
      if (sql.includes("effective_turn_narrations effective") && sql.includes("turn_row.action")) return { rows: [{ action: "Open the gate.", narration: "The warden dies at dawn." }] };
      if (sql.includes("FROM campaign_canonical_facts") || sql.includes("FROM chronicle_memories")) return { rows: [] };
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected query: ${sql}`);
      })
    } as unknown as DatabaseClient;

    const actual = await loadPostgresChronicleGenerationContext(client, contextScope);

    expect(actual.authority.latestTurn).toEqual({ action: "Open the gate.", narration: "The warden dies at dawn." });
    expect(actual.authority.scratchpad).toBe("password: moonfall");
    expect(actual.authority.rules).toEqual(["Never resurrect the warden."]);
    expect(actual.authority.openThreads).toEqual([]);
    expect(actual.authority.currentContinuity).toEqual({ continuitySummary: "The warden is dead.", scratchpad: "password: moonfall", canonicalFacts: [], openThreads: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] });
    expect(actual.candidates).toEqual([]);
    expect(actual.baseIdentity.baseTurnNumber).toBe(1);
    expect(vi.mocked(client.query).mock.calls.some(([sql]) => (
      typeof sql === "string" && sql.includes("FROM campaign_canonical_facts")
    ))).toBe(false);
  });
  it("uses accepted state fields but suppresses legacy scratchpad text when no exact correction exists", async () => {
    const client = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("FOR UPDATE OF campaign, state")) return { rows: [{ active_turn_number: 1, world_version_id: "world-version", revision: 3 }] };
        if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [] };
        if (sql.includes("FROM effective_turn_narrations") && sql.includes("correction_revision")) return { rows: [{ id: "11111111-1111-4111-8111-111111111111", effective_narration: "The warden dies at dawn.", correction_revision: 2 }] };
        if (sql.includes("generation_context_state")) return { rows: [{
          world_content: { world: { rules: "First rule.\nSecond rule.", glossary: { warden: "keeper" }, conditions: ["dawn"] } },
          selected_character_id: "hero",
          initial_state_snapshot: { continuitySummary: "At the gate.", scratchpad: "initial", openThreads: ["Find the key."], canonicalFacts: [] },
          scratchpad_private: "late ".repeat(20_000), trackers: [], rpg_stats: [], event_triggers: [], pending_event_triggers: []
        }] };
        if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [] };
        if (sql.includes("FROM turns") && sql.includes("state_snapshot_private")) return { rows: [{ state_snapshot_private: { continuitySummary: "The warden is dead.", scratchpad: "late password: moonfall", openThreads: ["Bury the warden."], canonicalFacts: [] } }] };
        if (sql.includes("effective_turn_narrations effective") && sql.includes("turn_row.action")) return { rows: [{ action: "Open the gate.", narration: "The warden dies at dawn." }] };
        if (sql.includes("FROM campaign_canonical_facts") || sql.includes("FROM chronicle_memories")) return { rows: [] };
        if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
        throw new Error(`Unexpected query: ${sql}`);
      })
    } as unknown as DatabaseClient;

    const actual = await loadPostgresChronicleGenerationContext(client, {
      ownerUserId: "owner", campaignId: "campaign", worldVersionId: "world-version",
      operationKind: "append", expectedTurnNumber: 2, query: "warden password"
    });

    expect(actual.authority.worldCanon).toEqual({ rules: "First rule.\nSecond rule.", glossary: { warden: "keeper" }, conditions: ["dawn"] });
    expect(actual.authority.scratchpad).toBe("");
    expect(actual.authority.openThreads).toEqual(["Bury the warden."]);
  });
  it("keeps private generation authority off the public preview port", () => {
    const embeddings = embeddingPort({ resolve: vi.fn() });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings });
    expect(transaction).toHaveProperty("loadGenerationContext");
    expect(transaction).toHaveProperty("captureGenerationAuthority");
    expect(transaction).toHaveProperty("loadGenerationCandidates");
    expect(transaction).not.toHaveProperty("previewGenerationContext");
  });
  it("keeps hybrid retrieval selection and audit provenance for complete private candidates", async () => {
    const retrievalCalls: Array<readonly unknown[]> = [];
    const pool = databasePool((sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FOR UPDATE OF campaign, state")) return { rows: [{ active_turn_number: 0, world_version_id: scope.worldVersionId, revision: 1 }] };
        if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [] };
        if (sql.includes("generation_context_state")) return { rows: [{ world_content: { world: { rules: "Stay in the lantern city." } }, selected_character_id: null, initial_state_snapshot: { continuitySummary: "", scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] }, scratchpad_private: "" }] };
        if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [] };
        if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) return { rows: [{ id: scope.campaignId, title: "Lantern City", active_turn_number: 0, world_version_id: scope.worldVersionId, selected_character_id: null, character_profile_revision: 0, world_content: { world: { rules: "Stay in the lantern city." } }, character_snapshot: null, character_profile: null, scratchpad_private: "", scratchpad_safe_for_prompt: false, trackers: [] }] };
        if (sql.includes("WITH base AS (") && sql.includes("FROM chronicle_memories")) {
          retrievalCalls.push(values);
          return { rows: [{ id: "hybrid-memory", turn_id: null, memory_kind: "open_thread", ordinal: 0, content: "The lantern password remains hidden.", token_estimate: 8, importance: 0.8, entities: [], entity_ids: [], metadata: {}, relevance: 1 }] };
        }
        if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
        if (sql.includes("FROM campaign_memory_configs")) return { rows: [{ embedding_enabled: true, embedding_provider_profile_id: "missing-provider", embedding_model: "embed-v1", embedding_batch_size: 8, embedding_document_prefix: null, embedding_query_prefix: null, retrieval_implementation: "legacy_hybrid", retrieval_shadow_enabled: false }] };
        if (/^(?:SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT) chronicle_retrieval_/.test(sql)) return { rows: [] };
        if (sql.includes("estimated_tokens") && sql.includes("memory_count")) return { rows: [{ turns: "0", characters: "0", estimated_tokens: "0", memory_count: "0", memory_tokens: "0", embedded_memories: "0", turn_memory_tokens: "0", recent_turn_tokens: "0", summary_tokens: "0" }] };
        if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
        throw new Error(`Unexpected query: ${sql}`);
      });
    const embeddings = embeddingPort({ resolve: vi.fn(async () => ({ status: "unconfigured" as const, resolutionSource: "none" as const, resolvedRole: null })) });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings });

    const result = await transaction.loadGenerationContext(pool, {
      ...scope, operationKind: "append", expectedTurnNumber: 1, query: "lantern password"
    });

    expect(retrievalCalls).toHaveLength(1);
    expect(retrievalCalls[0]?.slice(0, 3)).toEqual([scope.ownerUserId, scope.campaignId, scope.worldVersionId]);
    expect(retrievalCalls[0]?.[3]).toBe("lantern password");
    expect(retrievalCalls[0]?.[4]).toBe(8);
    expect(retrievalCalls[0]?.[5]).toBe(0);
    expect(embeddings.resolve).toHaveBeenCalledTimes(1);
    expect(result.candidates).toEqual([expect.objectContaining({ id: "hybrid-memory", content: "The lantern password remains hidden." })]);
    expect(result.chronicleRetrieval).toMatchObject({
      configuredImplementation: "legacy_hybrid",
      effectiveImplementation: "legacy_hybrid"
    });
  });
  it("releases the authority transaction before a query embedding waits on its provider", async () => {
    const events: string[] = [];
    let unblockEmbedding!: () => void;
    const embeddingBlocked = new Promise<void>((resolve) => { unblockEmbedding = resolve; });
    let signalEmbeddingStarted!: () => void;
    const embeddingStarted = new Promise<void>((resolve) => { signalEmbeddingStarted = resolve; });
    const pool = databasePool((sql) => {
      events.push(sql);
      if (sql.includes("FOR UPDATE OF campaign, state")) {
        return { rows: [{ active_turn_number: 0, world_version_id: scope.worldVersionId, revision: 1 }] };
      }
      if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [] };
      if (sql.includes("generation_context_state")) {
        return { rows: [{
          world_content: { world: { rules: "Stay in the lantern city." } },
          selected_character_id: null,
          initial_state_snapshot: { continuitySummary: "", scratchpad: "", openThreads: [], canonicalFacts: [] },
          scratchpad_private: ""
        }] };
      }
      if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [] };
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId, title: "Lantern City", active_turn_number: 0,
          world_version_id: scope.worldVersionId, selected_character_id: null,
          character_profile_revision: 0, world_content: { world: { rules: "Stay in the lantern city." } },
          character_snapshot: null, character_profile: null, scratchpad_private: "", scratchpad_safe_for_prompt: false, trackers: []
        }] };
      }
      if (sql.includes("WITH base AS (") && sql.includes("FROM chronicle_memories")) return { rows: [] };
      if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true, embedding_provider_profile_id: "embedding-profile", embedding_model: "embed-v1",
          embedding_batch_size: 8, embedding_document_prefix: null, embedding_query_prefix: null,
          retrieval_implementation: "legacy_hybrid", retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("embedding <=>")) return { rows: [] };
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async () => ({ status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" }),
        load: async () => ({ id: "embedding-profile", model: "embed-v1", providerType: "openai_compatible", configuration: { embeddingDimensions: 2 }, embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null }) }),
        fingerprint: async () => "embedding-fingerprint",
        embed: async () => {
          signalEmbeddingStarted();
          await embeddingBlocked;
          return { embeddings: [[1, 0]], responseId: "embedding-response", usage: {}, reportedCost: null };
        },
        recordCost: async () => null,
        recordHealth: async () => undefined
      })
    });

    const pending = transaction.loadGenerationContext(pool, {
      ...scope, operationKind: "append", expectedTurnNumber: 1, query: "lantern password"
    });
    try {
      await embeddingStarted;
      const authorityClient = await pool.connect();
      expect(vi.mocked(authorityClient.query).mock.calls.map(([sql]) => sql)).toContain("COMMIT");
      expect(vi.mocked(authorityClient.release)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(authorityClient.query).mock.calls.filter(([sql]) => sql === "BEGIN")).toHaveLength(1);
    } finally {
      unblockEmbedding();
    }
    await expect(pending).resolves.toMatchObject({ candidates: [] });
  });
  it("keeps caller-owned transactions authority-only instead of starting provider retrieval", async () => {
    const client = databaseClient((sql) => {
      if (sql.includes("FOR UPDATE OF campaign, state")) {
        return { rows: [{ active_turn_number: 0, world_version_id: scope.worldVersionId, revision: 1 }] };
      }
      if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [] };
      if (sql.includes("generation_context_state")) {
        return { rows: [{
          world_content: { world: { rules: "Stay in the lantern city." } },
          selected_character_id: null,
          initial_state_snapshot: { continuitySummary: "", scratchpad: "", openThreads: [], canonicalFacts: [] },
          scratchpad_private: ""
        }] };
      }
      if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [] };
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const embeddings = embeddingPort({ resolve: vi.fn() });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings });

    await expect(transaction.loadGenerationContext(client, {
      ...scope, operationKind: "append", expectedTurnNumber: 1, query: "lantern password"
    })).resolves.toMatchObject({ candidates: [] });

    expect(embeddings.resolve).not.toHaveBeenCalled();
  });
  it("does not run optional retrieval for an authority-only direct reader", async () => {
    const privateCandidateCalls: Array<readonly unknown[]> = [];
    const client = {
      query: vi.fn(async (sql: string, values: readonly unknown[] = []) => {
        if (sql.includes("FOR UPDATE OF campaign, state")) return { rows: [{ active_turn_number: 0, world_version_id: scope.worldVersionId, revision: 1 }] };
        if (sql.includes("FROM campaign_state_edits") && sql.includes("state_snapshot_private, revision")) return { rows: [] };
        if (sql.includes("generation_context_state")) return { rows: [{ world_content: { world: { rules: "Stay in the lantern city." } }, selected_character_id: null, initial_state_snapshot: { continuitySummary: "", scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] }, scratchpad_private: "" }] };
        if (sql.includes("ORDER BY edit.revision DESC")) return { rows: [] };
        if (sql.includes("generation_context_candidates")) {
          privateCandidateCalls.push(values);
          return { rows: [{ id: "private-memory", turn_id: null, memory_kind: "turn_fiction", ordinal: 0, content: `The entire final sentence remains intact. ${"x".repeat(200_000)}`, token_estimate: 50_000, importance: 0.8, entities: [], entity_ids: [], metadata: {}, relevance: 1 }] };
        }
        if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
          throw new Error("private generation candidates must not use the public preview campaign query");
        }
        if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
        if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
        throw new Error(`Unexpected query: ${sql}`);
      })
    } as unknown as DatabaseClient;

    const result = await loadPostgresChronicleGenerationContext(client, {
      ...scope, operationKind: "append", expectedTurnNumber: 1, query: "lantern password"
    });

    expect(privateCandidateCalls).toEqual([]);
    expect(result.candidates).toEqual([]);
    expect(result.chronicleRetrieval).toBeUndefined();
  });
  it("auto-enables semantic memory and queues embedding work on the exact caller client", async () => {
    let callerClient: DatabaseClient;
    const queries: string[] = [];
    const client = databaseClient((sql) => {
      queries.push(sql);
      if (sql.includes("FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("SELECT default_model FROM provider_profiles")) {
        return { rows: [{ default_model: "embed-v1" }] };
      }
      if (sql.includes("INSERT INTO campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      if (sql.includes("INSERT INTO chronicle_jobs")) {
        return { rows: [{ id: "embedding-job-1" }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    callerClient = client;
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async (database, requestedScope) => {
          expect(database).toBe(callerClient);
          expect(requestedScope).toEqual({
            ownerUserId: scope.ownerUserId,
            campaignId: scope.campaignId,
            selectedProviderProfileId: null
          });
          return { status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" };
        }
      })
    });

    await expect(transaction.autoEnableCampaignEmbedding(client, scope)).resolves.toMatchObject({
      enabled: true,
      providerProfileId: "embedding-profile",
      model: "embed-v1",
      effectiveDocumentPrefix: "",
      effectiveQueryPrefix: ""
    });
    expect(queries.some((sql) => sql.includes("INSERT INTO campaign_memory_configs"))).toBe(true);
    expect(queries.some((sql) => sql.includes("INSERT INTO chronicle_jobs"))).toBe(true);
  });

  it("enqueues embedding reindex work directly when the caller transaction has an eligible config", async () => {
    const client = databaseClient((sql) => {
      if (sql.includes("FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      if (sql.includes("INSERT INTO chronicle_jobs")) {
        return { rows: [{ id: "embedding-job-2" }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      // All provider operations throw: scheduling must only read persisted configuration.
      embeddings: embeddingPort()
    });

    await expect(transaction.enqueueEmbeddingReindex(client, scope)).resolves.toBe("embedding-job-2");
  });

  it("writes only sanitized accepted fiction with owner, campaign, and world-version scope", async () => {
    let inserted: readonly unknown[] = [];
    const client = databaseClient((sql, values) => {
      const automaticChunkEnqueue = acceptsDisabledAutomaticChunkEnqueue(sql);
      if (automaticChunkEnqueue) return automaticChunkEnqueue;
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) {
        return { rows: [{
          id: scope.campaignId,
          world_version_id: scope.worldVersionId,
          world_content: {},
          character_snapshot: null,
          character_profile: null
        }] };
      }
      if (sql.includes("INSERT INTO chronicle_memories")) {
        inserted = values;
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort()
    });

    await transaction.writeAcceptedTurnFiction(client, {
      ...scope,
      turnId: "turn-1",
      ordinal: 4,
      inputMode: "scene",
      action: "Open the ancient gate. [[ROLL d20=19]]",
      narration: "The gate opens. Difficulty: hard. Beyond it waits the Moon Warden."
    });

    expect(inserted.slice(0, 5)).toEqual([
      scope.ownerUserId,
      scope.campaignId,
      scope.worldVersionId,
      "turn-1",
      4
    ]);
    expect(String(inserted[5])).toContain("The gate opens.");
    expect(String(inserted[5])).toContain("Moon Warden");
    expect(String(inserted[5])).toContain("Story Direction (intent):");
    expect(String(inserted.at(-1))).toContain('"inputMode":"scene"');
    expect(String(inserted[5])).not.toMatch(/ROLL|Difficulty|d20/i);
    expect(String(inserted.at(-1))).toContain('"generated":true');
  });

  it("stores sanitized derived summary, canonical facts, and open threads directly", async () => {
    const memoryWrites: Array<{ sql: string; values: readonly unknown[] }> = [];
    const client = databaseClient((sql, values) => {
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) {
        return { rows: [{
          id: scope.campaignId,
          world_version_id: scope.worldVersionId,
          world_content: {},
          character_snapshot: null,
          character_profile: null
        }] };
      }
      if (sql.includes("INSERT INTO campaign_canonical_facts")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("UPDATE campaign_canonical_facts")) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.includes("SELECT id, source_turn_id") && sql.includes("campaign_canonical_facts")) {
        return { rows: [{
          id: "fact-1",
          source_turn_id: "turn-2",
          source_turn_number: 2,
          content: "The Moon Warden guards the gate.",
          entities: ["Moon Warden"],
          entity_ids: []
        }] };
      }
      if (sql.includes("DELETE FROM chronicle_memories")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("INSERT INTO chronicle_memories")) {
        memoryWrites.push({ sql, values });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort()
    });

    await transaction.storeDerivedTurnMemories(client, {
      ...scope,
      turnId: "turn-2",
      ordinal: 2,
      derived: {
        continuitySummary: "The Moon Warden wakes. [[ROLL 1d20=20]]",
        canonicalFacts: ["The Moon Warden guards the gate. Difficulty: 18"],
        openThreads: ["Find the silver key. [CHECK dexterity]"]
      }
    });

    expect(memoryWrites.map(({ sql }) => sql.match(/'(canonical_fact|campaign_summary|open_thread)'/)?.[1]))
      .toEqual(["canonical_fact", "campaign_summary", "open_thread"]);
    const serializedValues = JSON.stringify(memoryWrites.map(({ values }) => values));
    expect(serializedValues).toContain("Moon Warden");
    expect(serializedValues).toContain("silver key");
    expect(serializedValues).not.toMatch(/ROLL|CHECK|Difficulty|1d20|dexterity/i);
  });

  it("keeps every editor-valid open thread in an accepted-turn projection", async () => {
    const memoryWrites: Array<{ sql: string; values: readonly unknown[] }> = [];
    const threads = Array.from({ length: MAX_CONTINUITY_OPEN_THREADS }, (_, index) => `Find the lost letter ${index + 1}.`);
    const client = databaseClient((sql, values) => {
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) {
        return { rows: [{
          id: scope.campaignId,
          world_version_id: scope.worldVersionId,
          world_content: {},
          character_snapshot: null,
          character_profile: null
        }] };
      }
      if (sql.includes("SELECT id, source_turn_id") && sql.includes("campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("DELETE FROM chronicle_memories")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO chronicle_memories")) {
        memoryWrites.push({ sql, values });
        return { rows: [{ id: "correction-memory" }], rowCount: 1 };
      }
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings: embeddingPort() });

    await transaction.storeDerivedTurnMemories(client, {
      ...scope,
      turnId: "turn-500-threads",
      ordinal: 4,
      derived: { continuitySummary: "", canonicalFacts: [], openThreads: threads }
    });

    const openThreadWrite = memoryWrites.find(({ sql }) => sql.includes("'open_thread'"));
    expect(openThreadWrite).toBeDefined();
    expect(String(openThreadWrite?.values[4])).toContain("Find the lost letter 500.");
  });

  it("keeps every editor-valid open thread in a direct correction projection", async () => {
    const memoryWrites: Array<{ sql: string; values: readonly unknown[] }> = [];
    const threads = Array.from({ length: MAX_CONTINUITY_OPEN_THREADS }, (_, index) => `Follow the correction thread ${index + 1}.`);
    const client = databaseClient((sql, values) => {
      if (sql.includes("SELECT id,memory_kind") && sql.includes("FROM chronicle_memories")) return { rows: [] };
      if (sql.includes("DELETE FROM chronicle_memories")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO chronicle_memories")) {
        memoryWrites.push({ sql, values });
        return { rows: [{ id: "correction-memory" }], rowCount: 1 };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    await projectStateCorrection(client, scope, [], {
      id: "correction-500-threads",
      effectiveTurnNumber: 4,
      snapshot: { continuitySummary: "", openThreads: threads, canonicalFacts: [] }
    }, new Set(["openThreads"]));

    const openThreadWrite = memoryWrites[0];
    expect(openThreadWrite).toBeDefined();
    expect(String(openThreadWrite?.values[3])).toContain("Follow the correction thread 500.");
  });

  it("persists an explicit empty continuity summary as the newest clear marker", async () => {
    const memoryWrites: Array<readonly unknown[]> = [];
    const client = databaseClient((sql, values) => {
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) return { rows: [{
        id: scope.campaignId, world_version_id: scope.worldVersionId, world_content: {}, character_snapshot: null, character_profile: null
      }] };
      if (sql.includes("SELECT id, source_turn_id") && sql.includes("campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("DELETE FROM chronicle_memories")) return { rows: [], rowCount: 1 };
      if (sql.includes("INSERT INTO chronicle_memories")) {
        memoryWrites.push(values);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings: embeddingPort() });

    await transaction.storeDerivedTurnMemories(client, {
      ...scope,
      turnId: "turn-clear-summary",
      ordinal: 5,
      derived: { continuitySummary: "", canonicalFacts: [], openThreads: [] }
    });

    expect(memoryWrites).toContainEqual(expect.arrayContaining(["", expect.any(Number)]));
  });

  it("clears a correction projection without selecting accepted-turn summaries for deletion", async () => {
    let correctionLookup = "";
    const client = databaseClient((sql) => {
      if (sql.includes("SELECT id,memory_kind") && sql.includes("FROM chronicle_memories")) {
        correctionLookup = sql;
        return { rows: [] };
      }
      if (sql.includes("DELETE FROM chronicle_memories")) throw new Error("accepted-turn history must not be deleted");
      throw new Error(`Unexpected SQL: ${sql}`);
    });

    await projectStateCorrection(client, scope, [], {
      id: "clear-correction-only",
      effectiveTurnNumber: 5,
      snapshot: { continuitySummary: "", openThreads: [], canonicalFacts: [] }
    }, new Set(["continuitySummary", "openThreads"]));

    expect(correctionLookup).toContain("metadata->>'manualCorrection' = 'true'");
  });

  it("rebuilds Chronicle rows from accepted turns without opening a nested transaction", async () => {
    const sqlStatements: string[] = [];
    const rebuiltFiction: string[] = [];
    const campaignRow = {
      id: scope.campaignId,
      world_version_id: scope.worldVersionId,
      world_content: {},
      character_snapshot: null,
      character_profile: null
    };
    const client = databaseClient((sql, values) => {
      sqlStatements.push(sql);
      const automaticChunkEnqueue = acceptsDisabledAutomaticChunkEnqueue(sql);
      if (automaticChunkEnqueue) return automaticChunkEnqueue;
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) {
        return { rows: [campaignRow] };
      }
      if (sql.includes("FROM turns turn_row") && sql.includes("effective_turn_narrations")) {
        return { rows: [
          { id: "turn-1", turn_number: 1, action: "Enter.", narration: "The Moon Warden watches.", state_snapshot_private: {} },
          { id: "turn-2", turn_number: 2, action: "Advance.", narration: "The gate opens.", state_snapshot_private: {} }
        ] };
      }
      if (sql.includes("FROM campaign_state_edits")) return { rows: [] };
      if (sql.includes("SELECT id, source_turn_id") && sql.includes("campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("INSERT INTO chronicle_memories") && sql.includes("'turn_fiction'")) {
        rebuiltFiction.push(String(values[5]));
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("DELETE FROM") || sql.includes("INSERT INTO chronicle_memories")) {
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort()
    });

    await expect(transaction.rebuildCampaignMemories(client, scope)).resolves.toBe(2);
    expect(rebuiltFiction).toHaveLength(2);
    expect(rebuiltFiction.join("\n")).toContain("Moon Warden");
    expect(sqlStatements.some((sql) => /^\s*(BEGIN|COMMIT|ROLLBACK)\b/i.test(sql))).toBe(false);
  });

  it("replays state edits with state-edit provenance and no fabricated turn id", async () => {
    const canonicalWrites: Array<{ sql: string; values: readonly unknown[] }> = [];
    const memoryWrites: Array<{ sql: string; values: readonly unknown[] }> = [];
    const client = databaseClient((sql, values) => {
      const automaticChunkEnqueue = acceptsDisabledAutomaticChunkEnqueue(sql);
      if (automaticChunkEnqueue) return automaticChunkEnqueue;
      if (sql.includes("FROM campaigns") && sql.includes("world_versions")) {
        return { rows: [{
          id: scope.campaignId,
          world_version_id: scope.worldVersionId,
          world_content: {},
          character_snapshot: null,
          character_profile: null
        }] };
      }
      if (sql.includes("FROM turns turn_row") && sql.includes("effective_turn_narrations")) return { rows: [] };
      if (sql.includes("FROM campaign_state_edits")) {
        return { rows: [{
          id: "state-edit-1",
          effective_turn_number: 0,
          state_snapshot_private: {
            continuitySummary: "The gate was corrected to open.",
            openThreads: ["Find the silver key."],
            canonicalFacts: [{ id: null, content: "The moon gate is open." }]
          }
        }] };
      }
      if (sql.includes("FROM campaign_canonical_facts") && sql.includes("valid_from_turn <=")) {
        return { rows: [] };
      }
      if (sql.includes("INSERT INTO campaign_canonical_facts")) {
        canonicalWrites.push({ sql, values });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes("SELECT id,source_turn_id") && sql.includes("valid_until_turn IS NULL")) {
        return { rows: [{
          id: "corrected-fact-1",
          source_turn_id: null,
          source_turn_number: 0,
          content: "The moon gate is open.",
          entities: [],
          entity_ids: []
        }] };
      }
      if (sql.includes("INSERT INTO chronicle_memories")) {
        memoryWrites.push({ sql, values });
        return { rows: [{ id: `memory-${memoryWrites.length}` }], rowCount: 1 };
      }
      if (sql.includes("SELECT id,memory_kind,turn_id,content") && sql.includes("FROM chronicle_memories")) return { rows: [] };
      if (sql.includes("DELETE FROM")) return { rows: [], rowCount: 1 };
      if (sql.includes("campaign_starting_profiles")) return { rows: [{ stored: null, revision: 0, snapshot: null }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort()
    });

    await expect(transaction.rebuildCampaignMemories(client, scope)).resolves.toBe(0);

    expect(canonicalWrites).toHaveLength(1);
    expect(canonicalWrites[0]!.sql).toContain("source_state_edit_id");
    expect(canonicalWrites[0]!.values).toContain("state-edit-1");
    const canonicalMemory = memoryWrites.find(({ values }) => values[10] === "canonical_fact");
    expect(canonicalMemory?.values[11]).toBeNull();
    expect(memoryWrites.every(({ values }) => String(values[7]).includes('"stateEditId":"state-edit-1"'))).toBe(true);
    expect(memoryWrites.every(({ values }) => values[11] !== "state-edit-1")).toBe(true);
  });

  it("builds a scoped context preview and attributes semantic retrieval on the caller client", async () => {
    let callerClient: DatabaseClient;
    const client = databaseClient((sql) => {
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Moon Gate",
          active_turn_number: 2,
          world_version_id: scope.worldVersionId,
          selected_character_id: null,
          character_profile_revision: 0,
          world_content: { world: { rules: "The gate answers only to moonlight." } },
          character_snapshot: null,
          character_profile: null,
          scratchpad_private: "The Moon Warden is alert.",
          scratchpad_safe_for_prompt: true,
          trackers: [{ privateReasoning: "secret", label: "Gate is open" }]
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        return { rows: [{
          id: "memory-1",
          turn_id: "turn-2",
          memory_kind: "turn_fiction",
          ordinal: 2,
          content: "Turn 2\nNarration: The Moon Warden opens the gate.",
          token_estimate: 14,
          importance: 0.8,
          entities: ["Moon Warden"],
          entity_ids: [],
          relevance: 0.5
        }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      if (sql.includes("SELECT") && sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "2",
          characters: "100",
          estimated_tokens: "25",
          memory_count: "1",
          memory_tokens: "14",
          embedded_memories: "1",
          turn_memory_tokens: "14",
          recent_turn_tokens: "14",
          summary_tokens: "0"
        }] };
      }
      if (sql.includes("embedding <=>")) {
        const content = "Turn 2\nNarration: The Moon Warden opens the gate.";
        return { rows: [{
          id: "memory-1",
          turn_id: "turn-2",
          memory_kind: "turn_fiction",
          ordinal: 2,
          content,
          token_estimate: 14,
          importance: 0.8,
          entities: ["Moon Warden"],
          entity_ids: [],
          relevance: 0,
          embedding_content_hash: createHash("sha256").update(content).digest("hex"),
          semantic_relevance: 0.9
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    callerClient = client;
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async (database) => {
          expect(database).toBe(callerClient);
          return { status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openai-compatible", model: "embed-v1" };
        },
        load: async (database) => {
          expect(database).toBe(callerClient);
          return {
            id: "embedding-profile",
            model: "embed-v1",
            providerType: "openai-compatible",
            embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null }),
          };
        },
        embed: async (_provider, documents) => {
          expect(documents.join("\n")).toContain("Moon Warden");
          return {
            embeddings: [[0.1, 0.2]],
            responseId: "embedding-response-1",
            usage: { inputTokens: 4 },
            reportedCost: { amount: "0.001", currency: "USD" }
          };
        },
        fingerprint: async () => "fingerprint-1",
        recordHealth: async (database, _providerScope, healthy) => {
          expect(database).toBe(callerClient);
          expect(healthy).toBe(true);
        },
        recordCost: async (database, _provider, attribution) => {
          expect(database).toBe(callerClient);
          expect(attribution).toMatchObject({
            ownerUserId: scope.ownerUserId,
            campaignId: scope.campaignId,
            generationJobId: "generation-1",
            operation: "retrieval_embedding"
          });
          return "cost-1";
        }
      })
    });

    const preview = await transaction.buildContextPreview(client, {
      ...scope,
      request: { budgetTokens: 4_000, compression: "auto", recentTurns: 4, query: "Moon Warden" },
      costAttribution: { generationJobId: "generation-1", operation: "retrieval_embedding" }
    });

    expect(preview).toMatchObject({
      campaign: { id: scope.campaignId, worldVersionId: scope.worldVersionId },
      retrieval: {
        mode: "hybrid",
        semanticAvailable: true,
        embeddingRequests: 1,
        queryCacheHits: 0,
        queryCacheMisses: 1
      },
      chronicleRetrieval: {
        configuredImplementation: "legacy_hybrid",
        effectiveImplementation: "legacy_hybrid",
        effectiveMode: "semantic_hybrid",
        provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerType: "openai-compatible", model: "embed-v1" },
        queryVectorPath: "provider_only",
        providerCallOutcome: "succeeded"
      },
      scopes: {
        campaignCanon: { continuityScratchpad: "The Moon Warden is alert." },
        currentScene: { memoryId: "memory-1" }
      }
    });
    expect(vi.mocked(client.query).mock.calls.some(([sql]) => (
      typeof sql === "string" && sql.includes("JOIN campaign_state_edits edit")
    ))).toBe(false);

    const originalQuery = vi.mocked(client.query).getMockImplementation()!;
    let failProductionRelease = true;
    vi.mocked(client.query).mockImplementation((sql, values = []) => {
      if (failProductionRelease && sql === "RELEASE SAVEPOINT chronicle_retrieval_production_legacy_hybrid") {
        failProductionRelease = false;
        throw new Error("late production savepoint failure");
      }
      return (originalQuery as unknown as (text: string, parameters: readonly unknown[]) => unknown)(sql, values);
    });
    const fallback = await transaction.buildContextPreview(client, {
      ...scope,
      request: { budgetTokens: 4_000, compression: "auto", recentTurns: 4, query: "Moon Warden after the storm" },
      costAttribution: { generationJobId: "generation-1", operation: "retrieval_embedding" }
    });
    expect(fallback).toMatchObject({
      retrieval: { semanticAvailable: false, fallbackReason: "semantic_retrieval_unavailable" },
      chronicleRetrieval: {
        effectiveImplementation: "legacy_hybrid",
        effectiveMode: "lexical_only",
        fallbackCode: "semantic_retrieval_unavailable",
        provider: { resolutionSource: "dedicated_embedding", resolvedRole: "embedding" },
        queryVectorPath: "provider_only",
        providerCallOutcome: "succeeded",
        queryEmbeddingRequests: 1,
        queryCacheMisses: 1
      }
    });
    expect(JSON.stringify(preview)).not.toMatch(/diceResult|privateReasoning|credential-secret|embedding\.example/i);
  });

  it("uses the complete legacy preview with an explicit fallback when the current chunk index is not terminal", async () => {
    const queries: Array<{ sql: string; values: readonly unknown[] }> = [];
    const client = databaseClient((sql, values) => {
      queries.push({ sql, values });
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Fallback Gate",
          active_turn_number: 2,
          world_version_id: scope.worldVersionId,
          selected_character_id: null,
          character_profile_revision: 0,
          world_content: { world: { title: "Fallback Gate" } },
          character_snapshot: null,
          character_profile: null,
          scratchpad_private: "",
          scratchpad_safe_for_prompt: false,
          trackers: []
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        return { rows: [{
          id: "legacy-memory",
          turn_id: "turn-2",
          memory_kind: "turn_fiction",
          ordinal: 2,
          content: "Turn 2\nNarration: The fallback gate opens.",
          token_estimate: 12,
          importance: 0.8,
          entities: ["Fallback Gate"],
          entity_ids: ["world:fallback-gate"],
          relevance: 0.4
        }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: false,
          embedding_provider_profile_id: null,
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "chunked_hybrid",
          retrieval_shadow_enabled: true
        }] };
      }
      if (sql.includes("AS chunk_index_ready")) {
        return { rows: [{ chunk_index_ready: false }] };
      }
      if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "2", characters: "80", estimated_tokens: "20", memory_count: "1", memory_tokens: "12",
          embedded_memories: "0", turn_memory_tokens: "12", recent_turn_tokens: "12", summary_tokens: "0"
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings: embeddingPort() });

    const preview = await transaction.buildContextPreview(client, {
      ...scope,
      request: { budgetTokens: 4_000, compression: "auto", recentTurns: 2, query: "fallback gate" }
    });

    expect(preview).toMatchObject({
      retrieval: {
        mode: "lexical",
        semanticAvailable: false,
        fallbackReason: "semantic_not_configured"
      },
      chronicleRetrieval: {
        configuredImplementation: "chunked_hybrid",
        effectiveImplementation: "legacy_hybrid",
        effectiveMode: "lexical_only",
        fallbackCode: "semantic_not_configured",
        provider: { resolutionSource: "none" },
        queryVectorPath: "none"
      },
      scopes: { currentScene: { memoryId: "legacy-memory" } }
    });
    expect(queries.some(({ sql }) => sql.includes("AS chunk_index_ready"))).toBe(false);
    expect(queries.some(({ sql }) => sql.includes("chronicle_rank:") || sql.includes("chronicle_rank_batch:")))
      .toBe(false);
  });

  it("creates every chunk rank input only after owner, campaign, version, and cutoff authorization", async () => {
    const rankQueries: string[] = [];
    const memoryQueries: string[] = [];
    const client = databaseClient((sql) => {
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Authorized Gate",
          active_turn_number: 3,
          world_version_id: scope.worldVersionId,
          selected_character_id: null,
          character_profile_revision: 0,
          world_content: {
            world: { title: "Authorized Gate" },
            entities: [{ id: "moon-warden", name: "Moon Warden", aliases: ["Shade"] }]
          },
          character_snapshot: null,
          character_profile: null,
          scratchpad_private: "",
          scratchpad_safe_for_prompt: false,
          trackers: []
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        memoryQueries.push(sql);
        return { rows: [{
          id: "authorized-memory",
          turn_id: "turn-3",
          memory_kind: "turn_fiction",
          ordinal: 3,
          content: "Turn 3\nNarration: The Moon Warden waits at the gate.",
          token_estimate: 14,
          importance: 0.8,
          entities: ["Moon Warden"],
          entity_ids: ["world:moon-warden"],
          relevance: 0.5
        }] };
      }
      if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "chunked_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("FROM chronicle_query_embedding_cache")) return { rows: [] };
      if (sql.includes("AS chunk_index_ready")) return { rows: [{ chunk_index_ready: true }] };
      // Fused candidate vectors are loaded once per preview instead of being rendered
      // inside every rank query.
      if (sql.includes("embedding::text AS embedding")) return { rows: [] };
      if (sql.includes("chronicle_rank_batch:")) {
        rankQueries.push(sql);
        return { rows: [{
          request_ordinal: 0,
          signal_rank: 1,
          candidate_id: "authorized-chunk",
          parent_memory_id: "authorized-memory",
          parent_turn_id: "turn-3",
          parent_memory_kind: "turn_fiction",
          parent_ordinal: 3,
          parent_content: "Turn 3\nNarration: The Moon Warden waits at the gate.",
          parent_token_estimate: 14,
          parent_importance: 0.8,
          parent_entities: ["Moon Warden"],
          parent_entity_ids: ["world:moon-warden"],
          parent_metadata: {},
          chunk_ordinal: 0,
          chunk_kind: "turn_narration",
          chunk_content: "The Moon Warden waits at the gate.",
          active_fact: true
        }] };
      }
      if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "3", characters: "120", estimated_tokens: "30", memory_count: "1", memory_tokens: "14",
          embedded_memories: "0", turn_memory_tokens: "14", recent_turn_tokens: "14", summary_tokens: "0"
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async () => ({ status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" }),
        load: async () => ({
          id: "embedding-profile",
          model: "embed-v1",
          providerType: "openai_compatible",
          configuration: { embeddingDimensions: 2 },
          embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null })
        }),
        embed: async (_provider, documents) => ({
          embeddings: documents.map(() => [1, 0]),
          responseId: "query-batch",
          usage: {},
          reportedCost: null
        }),
        fingerprint: async () => "fingerprint",
        recordCost: async () => null,
        recordHealth: async () => undefined
      })
    });

    const preview = await transaction.buildContextPreview(client, {
      ...scope,
      request: {
        budgetTokens: 4_000,
        compression: "auto",
        recentTurns: 2,
        query: "Moon Warden",
        throughTurnNumber: 3
      }
    });

    expect(preview).toMatchObject({ retrieval: { implementation: "chunked_hybrid" } });
    expect(memoryQueries.length).toBeGreaterThan(0);
    expect(memoryQueries.every((sql) => sql.includes(
      "CASE WHEN jsonb_typeof(metadata->'structuredFactIds')='array'"
    ))).toBe(true);
    expect(rankQueries.length).toBeGreaterThan(0);
    expect(rankQueries.filter((sql) => sql.includes("chronicle_rank_batch:entity"))).toHaveLength(1);
    for (const sql of rankQueries) {
      const authorization = sql.indexOf("authorized AS MATERIALIZED");
      const ranking = Math.max(sql.indexOf("request_variants"), sql.indexOf("ranked AS"));
      expect(authorization).toBeGreaterThanOrEqual(0);
      expect(ranking).toBeGreaterThan(authorization);
      expect(sql.slice(authorization, ranking)).toMatch(
        /owner_user_id\s*=\s*\$1[\s\S]*campaign_id\s*=\s*\$2[\s\S]*world_version_id\s*=\s*\$3[\s\S]*parent\.ordinal\s*<=\s*\$4/i
      );
      expect(sql.slice(authorization, ranking)).toContain(
        "CASE WHEN jsonb_typeof(parent.metadata->'structuredFactIds')='array'"
      );
    }
  });

  it("does not derive historical entity ranks from a current character-profile-only alias", async () => {
    const rankQueries: Array<{ sql: string; values: readonly unknown[] }> = [];
    const client = databaseClient((sql, values) => {
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Historical Alias Gate",
          active_turn_number: 4,
          world_version_id: scope.worldVersionId,
          selected_character_id: "hero",
          character_profile_revision: 2,
          world_content: { world: { title: "Historical Alias Gate" } },
          character_snapshot: { id: "hero", name: "Moon Warden" },
          character_profile: { profile: { identity: { aliases: ["Future Codename"] } } },
          scratchpad_private: "",
          scratchpad_safe_for_prompt: false,
          trackers: []
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        return { rows: [{
          id: "historical-memory",
          turn_id: "turn-1",
          memory_kind: "turn_fiction",
          ordinal: 1,
          content: "Turn 1\nNarration: The moonlit court is quiet.",
          token_estimate: 12,
          importance: 0.8,
          entities: ["Moon Warden"],
          entity_ids: ["character:hero"],
          relevance: 0
        }] };
      }
      if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: false,
          embedding_provider_profile_id: null,
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "chunked_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("AS chunk_index_ready")) return { rows: [{ chunk_index_ready: true }] };
      // Fused candidate vectors are loaded once per preview instead of being rendered
      // inside every rank query.
      if (sql.includes("embedding::text AS embedding")) return { rows: [] };
      if (sql.includes("chronicle_rank_batch:")) {
        rankQueries.push({ sql, values });
        return { rows: [] };
      }
      if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "1", characters: "60", estimated_tokens: "15", memory_count: "1", memory_tokens: "12",
          embedded_memories: "0", turn_memory_tokens: "12", recent_turn_tokens: "12", summary_tokens: "0"
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({ embeddings: embeddingPort() });

    await transaction.buildContextPreview(client, {
      ...scope,
      request: {
        budgetTokens: 4_000,
        compression: "auto",
        recentTurns: 1,
        query: "Future Codename",
        throughTurnNumber: 1
      }
    });

    expect(rankQueries.filter(({ sql }) => sql.includes("chronicle_rank_batch:entity"))).toHaveLength(0);
    expect(rankQueries.flatMap(({ values }) => values).join("\n")).not.toContain("Moon Warden");
  });

  it("keeps post-cutoff character aliases out of legacy and readiness-fallback provider inputs", async () => {
    for (const retrievalImplementation of ["legacy_hybrid", "chunked_hybrid"] as const) {
      const providerInputs: string[] = [];
      const client = databaseClient((sql) => {
        if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
          return { rows: [{
            id: scope.campaignId,
            title: "Historical Provider Alias Gate",
            active_turn_number: 4,
            world_version_id: scope.worldVersionId,
            selected_character_id: "hero",
            character_profile_revision: 2,
            world_content: { world: { title: "Historical Provider Alias Gate" } },
            character_snapshot: { id: "hero", name: "Moon Warden" },
            character_profile: { profile: { identity: { aliases: ["Future Codename"] } } },
            scratchpad_private: "",
            scratchpad_safe_for_prompt: false,
            trackers: []
          }] };
        }
        if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
          return { rows: [{
            id: "historical-memory",
            turn_id: "turn-1",
            memory_kind: "turn_fiction",
            ordinal: 1,
            content: "Turn 1\nNarration: The moonlit court is quiet.",
            token_estimate: 12,
            importance: 0.8,
            entities: ["Moon Warden"],
            entity_ids: ["character:hero"],
            relevance: 0
          }] };
        }
        if (sql.includes("FROM campaign_canonical_facts")) return { rows: [] };
        if (sql.includes("FROM campaign_memory_configs")) {
          return { rows: [{
            embedding_enabled: true,
            embedding_provider_profile_id: "embedding-profile",
            embedding_model: "embed-v1",
            embedding_batch_size: 8,
            embedding_document_prefix: null,
            embedding_query_prefix: null,
            retrieval_implementation: retrievalImplementation,
            retrieval_shadow_enabled: false
          }] };
        }
        if (sql.includes("AS chunk_index_ready")) return { rows: [{ chunk_index_ready: false }] };
        if (sql.includes("1 - (embedding <=>")) return { rows: [] };
        if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
          return { rows: [{
            turns: "1", characters: "60", estimated_tokens: "15", memory_count: "1", memory_tokens: "12",
            embedded_memories: "0", turn_memory_tokens: "12", recent_turn_tokens: "12", summary_tokens: "0"
          }] };
        }
        throw new Error(`Unexpected SQL: ${sql}`);
      });
      const transaction = createPostgresChronicleGenerationTransactionPort({
        embeddings: embeddingPort({
          resolve: async () => ({ status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" }),
          load: async () => ({
            id: "embedding-profile",
            model: "embed-v1",
            providerType: "openai_compatible",
            embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null })
          }),
          embed: async (_provider, documents) => {
            providerInputs.push(...documents);
            return { embeddings: [[1, 0]], responseId: "legacy-query", usage: {}, reportedCost: null };
          },
          fingerprint: async () => "fingerprint",
          recordCost: async () => null,
          recordHealth: async () => undefined
        })
      });

      await transaction.buildContextPreview(client, {
        ...scope,
        request: {
          budgetTokens: 4_000,
          compression: "auto",
          recentTurns: 1,
          query: "Future Codename",
          throughTurnNumber: 1
        }
      });

      expect(providerInputs).toHaveLength(1);
      expect(providerInputs[0]).toContain("Future Codename");
      expect(providerInputs[0]).not.toContain("Moon Warden");
    }
  });

  it("keeps nonsemantic fused candidates out of semantic and lexical diagnostics", async () => {
    const candidate = (id: string, kind: "turn_fiction" | "open_thread", content: string) => ({
      candidate_id: `${id}-chunk`,
      parent_memory_id: id,
      parent_turn_id: kind === "turn_fiction" ? "turn-1" : null,
      parent_memory_kind: kind,
      parent_ordinal: kind === "turn_fiction" ? 1 : 2,
      parent_content: content,
      parent_token_estimate: 12,
      parent_importance: 0.8,
      parent_entities: [],
      parent_entity_ids: [],
      active_fact: true
    });
    const client = databaseClient((sql) => {
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Signal Diagnostics",
          active_turn_number: 3,
          world_version_id: scope.worldVersionId,
          selected_character_id: null,
          character_profile_revision: 0,
          world_content: { world: { title: "Signal Diagnostics" } },
          character_snapshot: null,
          character_profile: null,
          scratchpad_private: "",
          scratchpad_safe_for_prompt: false,
          trackers: []
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        return { rows: [{
          id: "current-memory",
          turn_id: "turn-3",
          memory_kind: "turn_fiction",
          ordinal: 3,
          content: "Turn 3\nNarration: The current scene remains quiet.",
          token_estimate: 12,
          importance: 0.8,
          entities: [],
          entity_ids: [],
          relevance: 0
        }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "chunked_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("AS chunk_index_ready")) return { rows: [{ chunk_index_ready: true }] };
      // Fused candidate vectors are loaded once per preview instead of being rendered
      // inside every rank query.
      if (sql.includes("embedding::text AS embedding")) return { rows: [] };
      if (sql.includes("chronicle_rank_batch:semantic")) {
        return { rows: [{
          ...candidate("semantic-parent", "turn_fiction", "A semantically related memory."),
          request_ordinal: 0,
          signal_rank: 1
        }] };
      }
      if (sql.includes("chronicle_rank_batch:full_text") || sql.includes("chronicle_rank_batch:entity")) {
        return { rows: [] };
      }
      if (sql.includes("chronicle_rank_batch:static")) {
        return { rows: [{
          ...candidate("skipped-parent", "open_thread", "A nonsemantic open thread."),
          request_ordinal: 0,
          signal_rank: 1
        }] };
      }
      if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "3", characters: "120", estimated_tokens: "30", memory_count: "1", memory_tokens: "12",
          embedded_memories: "0", turn_memory_tokens: "12", recent_turn_tokens: "12", summary_tokens: "0"
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async () => ({ status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" }),
        load: async () => ({
          id: "embedding-profile",
          model: "embed-v1",
          providerType: "openai_compatible",
          embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null })
        }),
        embed: async (_provider, documents) => ({
          embeddings: documents.map(() => [1, 0]),
          responseId: "query-batch",
          usage: {},
          reportedCost: null
        }),
        fingerprint: async () => "fingerprint",
        recordCost: async () => null,
        recordHealth: async () => undefined
      })
    });

    const preview = await transaction.buildContextPreview(client, {
      ...scope,
      request: { budgetTokens: 4_000, compression: "auto", recentTurns: 1, query: "find the old oath" }
    });
    const chronicle = (preview.scopes as { chronicle: Array<Record<string, unknown>> }).chronicle;
    const nonsemantic = chronicle.find((memory) => memory.id === "skipped-parent");

    expect(preview.scopes).toMatchObject({
      currentScene: { memoryId: "current-memory", ordinal: 3 }
    });
    expect(nonsemantic?.relevance).toEqual(expect.any(Number));
    expect(Number(nonsemantic?.relevance)).toBeGreaterThan(0);
    expect(nonsemantic).toMatchObject({ semanticRelevance: 0, lexicalRelevance: 0 });
  });

  it("discards all semantic rank inputs when the semantic family query fails", async () => {
    let semanticQueries = 0;
    let nonsemanticRankQueries = 0;
    const client = databaseClient((sql) => {
      if (sql.includes("FROM campaigns c") && sql.includes("campaign_state")) {
        return { rows: [{
          id: scope.campaignId,
          title: "Semantic Failure Gate",
          active_turn_number: 2,
          world_version_id: scope.worldVersionId,
          selected_character_id: null,
          character_profile_revision: 0,
          world_content: { world: { title: "Semantic Failure Gate" } },
          character_snapshot: null,
          character_profile: null,
          scratchpad_private: "",
          scratchpad_safe_for_prompt: false,
          trackers: []
        }] };
      }
      if (sql.includes("WITH base AS") && sql.includes("chronicle_memories")) {
        return { rows: [{
          id: "current-memory",
          turn_id: "turn-2",
          memory_kind: "turn_fiction",
          ordinal: 2,
          content: "Turn 2\nNarration: The current scene remains quiet.",
          token_estimate: 12,
          importance: 0.8,
          entities: [],
          entity_ids: [],
          relevance: 0
        }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 8,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "chunked_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("AS chunk_index_ready")) return { rows: [{ chunk_index_ready: true }] };
      // Fused candidate vectors are loaded once per preview instead of being rendered
      // inside every rank query.
      if (sql.includes("embedding::text AS embedding")) return { rows: [] };
      if (sql.includes("chronicle_rank_batch:semantic")) {
        semanticQueries += 1;
        throw new Error("semantic rank family failed");
      }
      // Fused candidate vectors are loaded once per preview instead of being rendered
      // inside every rank query.
      if (sql.includes("embedding::text AS embedding")) return { rows: [] };
      if (sql.includes("chronicle_rank_batch:")) {
        nonsemanticRankQueries += 1;
        return { rows: [] };
      }
      if (sql.includes("estimated_tokens") && sql.includes("memory_count")) {
        return { rows: [{
          turns: "2", characters: "80", estimated_tokens: "20", memory_count: "1", memory_tokens: "12",
          embedded_memories: "0", turn_memory_tokens: "12", recent_turn_tokens: "12", summary_tokens: "0"
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const transaction = createPostgresChronicleGenerationTransactionPort({
      embeddings: embeddingPort({
        resolve: async () => ({ status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: "embedding-profile", providerType: "openrouter", model: "embed-v1" }),
        load: async () => ({
          id: "embedding-profile",
          model: "embed-v1",
          providerType: "openai_compatible",
          embed: async () => ({ embeddings: [], responseId: "unused", usage: {}, reportedCost: null })
        }),
        embed: async (_provider, documents) => ({
          embeddings: documents.map(() => [1, 0]),
          responseId: "query-batch",
          usage: {},
          reportedCost: null
        }),
        fingerprint: async () => "fingerprint",
        recordCost: async () => null,
        recordHealth: async () => undefined
      })
    });

    const preview = await transaction.buildContextPreview(client, {
      ...scope,
      request: { budgetTokens: 4_000, compression: "auto", recentTurns: 1, query: "quiet scene" }
    });

    expect(semanticQueries).toBe(1);
    expect(preview).toMatchObject({
      retrieval: {
        semanticAvailable: false,
        fallbackReason: "semantic_retrieval_unavailable"
      }
    });
    expect(nonsemanticRankQueries).toBe(0);
    expect(JSON.stringify(preview.scopes)).not.toContain("Partial semantic content must not survive");
  });
});

describe("PostgreSQL Chronicle query cache outside a retrieval transaction", () => {
  it("rolls back a failed post-provider cache write without savepoints", async () => {
    const queries: string[] = [];
    const diagnostic = vi.fn();
    const client = { query: vi.fn(async (sql: string) => {
      queries.push(sql);
      if (sql.includes("INSERT INTO chronicle_query_embedding_cache")) throw new Error("cache write failed");
      return { rows: [] };
    }) } as unknown as DatabaseClient;
    const cache = createPostgresChronicleQueryCacheRepository(client, { logDiagnostic: diagnostic }, false);

    await expect(cache.putQueryEmbedding({ ownerUserId: "owner-1", campaignId: "campaign-1" }, {
      normalizedQueryHash: createHash("sha256").update("moon key").digest("hex"),
      providerProfileId: "provider-1", model: "embed-v1", providerFingerprint: "fingerprint",
      queryPrefixHash: createHash("sha256").update("").digest("hex"), embeddingProtocolVersion: "chronicle-embedding-v1"
    }, [1, 0])).resolves.toBeUndefined();

    expect(queries).toContain("BEGIN");
    expect(queries).toContain("ROLLBACK");
    expect(queries.some((sql) => sql.startsWith("SAVEPOINT"))).toBe(false);
    expect(diagnostic).toHaveBeenCalledWith(expect.any(Error), { campaignId: "campaign-1", cacheOperation: "put" });
  });
});

describe("PostgreSQL Chronicle worker state port", () => {
  it("unconditionally requeues stale completed work even when the legacy opt-in flag is false", async () => {
    const job = { status: "running", workVersion: 2 };
    const pool = databaseClient((sql, values) => {
      const claimedWorkVersion = Number(values[4]);
      const stale = job.workVersion > claimedWorkVersion;
      const optInGatePresent = sql.includes("$8::boolean");
      const shouldRequeue = stale && (!optInGatePresent || values[7] === true);
      job.status = shouldRequeue ? "queued" : "completed";
      return { rows: [{ status: job.status }], rowCount: 1 };
    }) as unknown as DatabasePool;
    const state = createPostgresChronicleWorkerStatePort(pool);

    await expect(state.completeClaim({
      ...scope,
      jobId: "chronicle-job-1",
      jobType: "embed_campaign",
      workVersion: 1,
      workerId: "worker-1",
      leaseSeconds: 30
    }, {
      progress: { embedded: 12 },
      requeueIfWorkVersionChanged: false
    })).resolves.toBe(true);

    expect(job.status).toBe("queued");
  });
});

describe("PostgreSQL Chronicle embedding configuration policy", () => {
  const input = {
    enabled: true,
    providerProfileId: "embedding-profile",
    model: "embed-v1",
    batchSize: 16,
    documentPrefix: null,
    queryPrefix: null
  } as const;

  it("rejects an image provider before persisting embedding configuration", async () => {
    let persisted = false;
    const pool = databasePool((sql) => {
      if (sql.includes("SELECT world_version_id FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) return { rows: [] };
      if (sql.includes("provider_role = 'embedding'")) return { rows: [] };
      if (sql.includes("SELECT provider_role,default_model,text_selection FROM provider_profiles")) {
        return { rows: [{ provider_role: "image", default_model: "image-model", text_selection: null }] };
      }
      if (sql.includes("INSERT INTO campaign_memory_configs")) {
        persisted = true;
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "image-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const configuration = createPostgresChronicleConfigurationRepository(pool);

    await expect(configuration.setEmbeddingConfig(scope, {
      ...input,
      providerProfileId: "image-profile"
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(persisted).toBe(false);
  });

  it("rejects a text provider while a dedicated embedding provider is enabled", async () => {
    let persisted = false;
    const pool = databasePool((sql) => {
      if (sql.includes("SELECT world_version_id FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) return { rows: [] };
      if (sql.includes("provider_role = 'embedding'")) {
        return { rows: [{ id: "embedding-profile", is_default: true }] };
      }
      if (sql.includes("SELECT provider_role,default_model,text_selection FROM provider_profiles")) {
        return { rows: [{ provider_role: "text", default_model: "text-model", text_selection: null }] };
      }
      if (sql.includes("INSERT INTO campaign_memory_configs")) {
        persisted = true;
        return { rows: [] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const configuration = createPostgresChronicleConfigurationRepository(pool);

    await expect(configuration.setEmbeddingConfig(scope, {
      ...input,
      providerProfileId: "text-profile"
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(persisted).toBe(false);
  });

  it("persists the enabled dedicated default when the provider is omitted", async () => {
    let persistedProviderId: unknown;
    const pool = databasePool((sql, values) => {
      if (sql.includes("SELECT world_version_id FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("provider_role = 'embedding'")) {
        return { rows: [{ id: "embedding-default", is_default: true }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: false,
          embedding_provider_profile_id: null,
          embedding_model: null,
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "legacy_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("INSERT INTO campaign_memory_configs")) {
        persistedProviderId = values[3];
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: values[3],
          embedding_model: "embed-v1",
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      if (sql.includes("UPDATE chronicle_memory_chunks")) return { rows: [], rowCount: 0 };
      if (sql.includes("JOIN campaign_memory_configs config")) {
        return { rows: [{
          world_version_id: scope.worldVersionId,
          embedding_enabled: true,
          embedding_provider_profile_id: "embedding-default",
          embedding_model: "embed-v1",
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null,
          retrieval_implementation: "legacy_hybrid",
          retrieval_shadow_enabled: false
        }] };
      }
      if (sql.includes("INSERT INTO chronicle_chunk_jobs")) return { rows: [{ id: "chunk-job-1" }] };
      throw new Error(`Unexpected SQL: ${sql}`);
    });
    const configuration = createPostgresChronicleConfigurationRepository(pool);

    await expect(configuration.setEmbeddingConfig(scope, {
      ...input,
      providerProfileId: null
    })).resolves.toMatchObject({ providerProfileId: "embedding-default" });
    expect(persistedProviderId).toBe("embedding-default");
  });

  it("rejects a stored text fallback before enqueue when a dedicated provider is enabled", async () => {
    let enqueued = false;
    const pool = databaseClient((sql) => {
      if (sql.includes("SELECT world_version_id FROM campaigns")) {
        return { rows: [{ world_version_id: scope.worldVersionId }] };
      }
      if (sql.includes("FROM campaign_memory_configs")) {
        return { rows: [{
          embedding_enabled: true,
          embedding_provider_profile_id: "text-profile",
          embedding_model: "embed-v1",
          embedding_batch_size: 16,
          embedding_document_prefix: null,
          embedding_query_prefix: null
        }] };
      }
      if (sql.includes("provider_role = 'embedding'")) {
        return { rows: [{ id: "embedding-profile", is_default: true }] };
      }
      if (sql.includes("SELECT provider_role,default_model,text_selection FROM provider_profiles")) {
        return { rows: [{ provider_role: "text", default_model: "text-model", text_selection: null }] };
      }
      if (sql.includes("INSERT INTO chronicle_jobs")) {
        enqueued = true;
        return { rows: [{ id: "job-1" }] };
      }
      throw new Error(`Unexpected SQL: ${sql}`);
    }) as unknown as DatabasePool;
    const jobs = createPostgresChronicleJobRepository(pool);

    await expect(jobs.enqueueEmbeddingReindex(scope)).rejects.toMatchObject({ statusCode: 400 });
    expect(enqueued).toBe(false);
  });
});
