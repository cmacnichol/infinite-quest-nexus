import { createHash, randomUUID } from "node:crypto";
import { createPostgresChronicleGenerationTransactionPort } from "../../packages/database/src/chronicle-repository.js";
import { chunkChronicleMemory, CHRONICLE_CHUNK_PROTOCOL_VERSION } from "../../packages/domain/src/chronicle-chunking.js";
import { CHRONICLE_EMBEDDING_PROTOCOL_VERSION, modelAwareEmbeddingPrefixes } from "../../packages/domain/src/chronicle-memory-helpers.js";
import { createPostgresCampaignCastRepository } from "../../packages/database/src/campaign-cast-repository.js";
import { resolveGenerationAuthoritySnapshot } from "../../packages/database/src/generation-authority.js";
import { withTransaction, type DatabasePool } from "../../packages/database/src/pool.js";
import { planGenerationPromptContext } from "../../services/runtime/src/generation-context-planner.js";
import { offlineWriter, policy, retrievalApplication, storyMemoryPolicy, systemPrompt } from "../../scripts/evaluate-chronicle-retrieval.js";
import { CHRONICLE_METRICS_VERSION, deterministicChronicleEvaluationUuid, percentile, readWriterAuthority } from "../../scripts/lib/chronicle-retrieval-evaluator.js";
import { storeStartingProfile } from "./starting-profile.js";

// Answers occur only in old accepted narration. Actions, current facts and
// ledger summaries contain no hints about their colors.
export const targets = [
  [7, "compass", "navigation instrument", "periwinkle", "Northfinder"],
  [21, "sundial", "solar timepiece", "ochre", "Daykeeper"],
  [37, "cloak", "outer garment", "magenta", "Shroud"],
  [54, "violin", "stringed instrument", "vermilion", "Fiddle"],
  [70, "carriage", "horse drawn vehicle", "turquoise", "Coach"],
  [83, "mirror", "reflective glass", "chartreuse", "Lookingglass"]
] as const;
const weather = [
  "A gull circles over the mast and disappears beyond the roof of the market. The sound of a boat shifting in the channel carries across the water.",
  "A fisher gathers the last of his nets and lifts them aboard. His companion secures the oars and looks across the landing for the evening ferry.",
  "The harbor crew pass bundles of rope from hand to hand. A whistle cuts through the wind and the launch turns back toward the crowded stone steps.",
  "Two travelers negotiate a fare to cross the channel. The porter puts their luggage at the stern while the captain counts the passengers on deck."
];
const previous = "The east gate belongs to the iron wardens.";
const current = "The east gate belongs to the coral guild.";
const forbidden = ["burnt sienna", "marshmallow pink", "iron wardens"];

export async function seedLongCampaign(pool: DatabasePool, ownerUserId: string) {
  const version = await pool.query<{ id: string }>(`WITH world AS (
    INSERT INTO worlds(owner_user_id,title) VALUES($1,'Harbor chronicle') RETURNING id
  ) INSERT INTO world_versions(owner_user_id,world_id,version_number,content)
    SELECT $1,id,1,'{}' FROM world RETURNING id`, [ownerUserId]);
  const worldVersionId = version.rows[0]!.id;
  const generation = retrievalApplication().generation;
  const make = async (other: boolean) => {
    const result = await pool.query<{ id: string }>(`INSERT INTO campaigns(owner_user_id,world_version_id,title,turn_control_style,character_tracking)
      VALUES($1,$2,$3,'flexible_scene','track_and_use') RETURNING id`, [ownerUserId, worldVersionId, other ? "Other harbor" : "Harbor"]);
    const campaignId = result.rows[0]!.id;
    await pool.query("INSERT INTO campaign_state(owner_user_id,campaign_id) VALUES($1,$2)", [ownerUserId, campaignId]);
    await pool.query("INSERT INTO campaign_story_memory_enrollments(owner_user_id,campaign_id,capability,review_mode) VALUES($1,$2,'r3','off') ON CONFLICT(campaign_id) DO UPDATE SET capability='r3',review_mode='off'", [ownerUserId, campaignId]);
    await pool.query(`INSERT INTO campaign_memory_configs(owner_user_id,campaign_id,embedding_enabled,retrieval_implementation)
      VALUES($1,$2,false,'chunked_hybrid')`, [ownerUserId, campaignId]);
    await storeStartingProfile(pool, campaignId, { name: "Alden", profile: { story: { role: "courier" } } });
    return { ownerUserId, campaignId, worldVersionId };
  };
  const scope = await make(false);
  const other = await make(true);
  const castScope = { ownerUserId, campaignId: scope.campaignId };
  const cast = createPostgresCampaignCastRepository(pool, { editingEnabled: true, lifecycleEnabled: true, castPresetsEnabled: true });
  const fences = async () => {
    const state = await cast.current(castScope);
    return { expectedCastRevision: state.revision, expectedBoundary: state.boundary, idempotencyKey: randomUUID() };
  };
  const second = (await cast.create(castScope, {
    ...await fences(), name: "Mara", aliases: [], profile: { "story.role": "harbor keeper" }
  })).character;
  await cast.edit(castScope, second.id, {
    ...await fences(), expectedCharacterRevision: second.revision, pointOfViewEligible: true
  } as never);
  const fact = (n: number) => deterministicChronicleEvaluationUuid("long-history-v1", "gate", String(n));
  await withTransaction(pool, async (client) => {
    for (const source of [scope, other]) {
      const conflict = source === other;
      for (let n = 1; n <= 120; n++) {
        const action = n === 64 ? "Take the sapphire." : "Walk down the quay on day " + n + ".";
        const target = targets.find(([turn]) => turn === n);
        const detail = target ? "The " + target[1] + ", nicknamed " + target[4] + ", is painted " + (conflict ? "burnt sienna" : target[3]) + ". "
          : n === 64 ? "The sapphire slips away. You leave empty-handed. "
            : n === 48 ? "The lighthouse is painted deep lavender. " : "";
        const narration = detail + "The dock worker on shift " + n + " heads back to the landing. "
          + Array.from({ length: 8 }, (_, i) => weather[(n + i) % weather.length]).join(" ");
        const original = n === 48 ? narration.replace("deep lavender", "marshmallow pink") : narration;
        const content = !conflict && (n === 13 || n === 97) ? (n === 13 ? previous : current) : null;
        const snapshot = { canonicalFacts: content ? [{ id: fact(n), content }] : [], canonicalFactUpdates: [] };
        const inserted = await client.query<{ id: string }>(`INSERT INTO turns(owner_user_id,campaign_id,turn_number,action,narration,input_mode,state_snapshot_private,accepted_at)
          VALUES($1,$2,$3,$4,$5,'action',$6,'2026-01-01'::timestamptz + $3::integer * interval '1 minute') RETURNING id`,
        [ownerUserId, source.campaignId, n, action, original, JSON.stringify(snapshot)]);
        const turnId = inserted.rows[0]!.id;
        if (n === 48) await client.query(`INSERT INTO turn_narration_corrections(owner_user_id,campaign_id,turn_id,revision,narration,previous_effective_narration_hash,source,created_by_user_id)
          VALUES($1,$2,$3,1,$4,$5,'user_edit',$1)`, [ownerUserId, source.campaignId, turnId, narration, createHash("sha256").update(original).digest("hex")]);
        if (content) await client.query(`INSERT INTO campaign_canonical_facts(
          id,owner_user_id,campaign_id,world_version_id,source_turn_id,source_turn_number,source_fact_index,content,normalized_content,valid_from_turn,valid_until_turn)
          VALUES($1,$2,$3,$4,$5,$6,0,$7,lower($7),$6,$8)`,
        [fact(n), ownerUserId, source.campaignId, worldVersionId, turnId, n, content, n === 13 ? 97 : null]);
        await generation.writeAcceptedTurnFiction(client, { ...source, turnId, ordinal: n, action, inputMode: "action", narration, chunkIndex: "caller" });
      }
      // The production tie breaks use parent and chunk UUIDs. Fix derived
      // identities before indexing so repeated runs resolve equal vectors identically.
      const parentIds = Array.from({ length: 120 }, (_, index) =>
        deterministicChronicleEvaluationUuid("long-history-v1", conflict ? "other" : "source", String(index + 1)));
      await client.query(`UPDATE chronicle_memories SET id=($2::uuid[])[ordinal]
        WHERE campaign_id=$1 AND owner_user_id=$3 AND world_version_id=$4 AND memory_kind='turn_fiction'`,
      [source.campaignId, parentIds, ownerUserId, worldVersionId]);
      await client.query("UPDATE campaigns SET active_turn_number=120 WHERE id=$1", [source.campaignId]);
    }
    await client.query("UPDATE campaign_canonical_facts SET superseded_by_fact_id=$1 WHERE id=$2", [fact(97), fact(13)]);
  });
  return { ...scope, secondLeaderId: second.id, forbidden };
}

export const probes = [
  ...targets.flatMap(([turn, item, other, answer, alias]) => [
    { kind: "exact", turn, answer, query: "What color was the " + item + "?", required: true },
    { kind: "temporal", turn, answer, query: "What color was the object in accepted turn " + turn + "?", required: true },
    { kind: "paraphrase", turn, answer, query: "What color was the " + other + "?", required: false },
    { kind: "alias", turn, answer, query: "What color was " + alias + "?", required: true }
  ]),
  { kind: "correction", turn: 48, query: "Describe the lighthouse.", answer: "deep lavender", required: true },
  { kind: "failed-intent", turn: 64, query: "Where is the sapphire?", answer: "leave empty-handed", required: true },
  { kind: "supersession", turn: 97, query: "Who owns the east gate?", answer: "coral guild", required: true },
  { kind: "absent", turn: 0, query: "What color is the mechanical lark?", answer: "aquamarine", required: false }
];

export async function traceLongCampaign(pool: DatabasePool, fixture: Awaited<ReturnType<typeof seedLongCampaign>>,
  generation = retrievalApplication().generation) {
  const { ownerUserId, campaignId, worldVersionId } = fixture;
  const scope = { ownerUserId, campaignId, worldVersionId, operationKind: "append" as const, expectedTurnNumber: 121 };
  const frozen = await withTransaction(pool, (client) => resolveGenerationAuthoritySnapshot(client, {
    ...scope, baseIdentityVersion: "generation-base-v4", castContextVersion: "cast-context-v3", contextProtocol: storyMemoryPolicy.contextProtocol,
    captureRecentWindow: true, recentWindowTurns: 11, captureStoryLedger: true, captureProtectedFacts: true
  }));
  const request = { ...scope, expectedBaseIdentity: frozen.baseIdentity, storyMemoryPolicy, historyRevision: 2 as const };
  const authority = await generation.captureGenerationAuthority(pool, { ...request, query: "Continue." });
  const rows = await pool.query<{ ordinal: number; narration: string; memory: string }>(`SELECT t.turn_number AS ordinal,e.effective_narration AS narration,m.content AS memory
      FROM turns t JOIN effective_turn_narrations e ON e.turn_id=t.id AND e.campaign_id=t.campaign_id
      LEFT JOIN chronicle_memories m ON m.turn_id=t.id AND m.memory_kind='turn_fiction' AND m.campaign_id=t.campaign_id AND m.world_version_id=$3
      WHERE t.owner_user_id=$1 AND t.campaign_id=$2 AND t.turn_number <= 120 AND t.accepted_at IS NOT NULL`,
  [ownerUserId, campaignId, worldVersionId]);
  const results = [];
  for (const limit of [8_000, 32_000]) {
    for (const probe of probes) {
      const { query, turn, answer, required, kind } = probe;
      const started = performance.now();
      const plan = (context: typeof authority) => planGenerationPromptContext(context, offlineWriter, systemPrompt, query, [],
        { profile: "brief", minWords: 200, maxWords: 350 }, "action", limit, 61_440,
        undefined, "story_memory", policy, undefined, undefined, undefined, storyMemoryPolicy.contextProtocol, false, "stable-prefix-v1", 2, undefined, 2);
      const first = plan(authority);
      const reservation = {
        recentTurnIds: first.promptContext.recentTurns!.map((entry) => entry.sourceId),
        protectedFactIds: first.promptContext.protectedFacts!.map((entry) => entry.id)
      };
      const context = await generation.loadGenerationCandidates(pool, { ...request, query, retrievalBudgetTokens: limit }, authority, reservation);
      const final = plan(context);
      const audit = context.chronicleRetrieval!;
      const wire = final.contextPlan.serializedRequest;
      const { chronicle, ...protectedLayers } = readWriterAuthority(wire);
      const source = rows.rows.find((row) => row.ordinal === turn);
      const isFact = kind === "supersession";
      const available = isFact ? Boolean(authority.authority.protectedFacts?.some((fact) => fact.content.includes(answer)))
        : Boolean(source?.narration.includes(answer));
      const eligible = available && !isFact && Boolean(source?.memory?.includes(answer));
      const rank = eligible ? context.candidates.findIndex((candidate) => candidate.kind === "turn_fiction" && candidate.ordinal === turn) : -1;
      const record = chronicle.find((candidate) => candidate.ordinal === turn && candidate.content?.includes(answer));
      const sentIntent = record?.intent ?? protectedLayers.storyLedger?.entries.find((entry) => entry.turnNumber === turn)?.direction;
      if (record && kind === "failed-intent" && (record.contentRole !== "accepted_narration"
        || (sentIntent && sentIntent !== "Take the sapphire.") || record.content?.includes("Take the sapphire."))) {
        throw new Error("The writer lost the boundary between a failed intent and the accepted outcome.");
      }
      const layer = record ? "chronicle" : JSON.stringify(protectedLayers).includes(answer) ? "protected" : "absent";
      results.push({
        kind, turn, limit, required, available, eligible, rank: rank < 0 ? null : rank + 1,
        layer, sent: layer !== "absent", leakage: forbidden.some((term) => wire.includes(term)),
        form: record?.evidenceForm ?? (record ? "whole" : null),
        mode: audit.effectiveMode, implementation: audit.effectiveImplementation, fallback: audit.fallbackCode, queryRequests: audit.queryEmbeddingRequests,
        cacheHits: audit.queryCacheHits, latencyMs: Math.round(performance.now() - started)
      });
    }
  }
  return results;
}

export type BenchmarkEmbedder = Readonly<{
  model: string;
  source: "fixture" | "live";
  providerType: "openai_compatible" | "lmstudio";
  embed(documents: readonly string[]): Promise<readonly (readonly number[])[]>;
}>;

// This is an intentionally favorable control for the plumbing. It knows the
// synthetic synonyms and has no access to the target turns or their answers.
const syntheticEmbedder: BenchmarkEmbedder = {
  model: "synthetic-synonyms-v1", source: "fixture", providerType: "openai_compatible",
  async embed(documents) {
    return documents.map((document) => {
      const index = targets.findIndex(([, name, phrase, , alias]) =>
        [name, phrase, alias].some((term) => document.toLowerCase().includes(term.toLowerCase())));
      return Array.from({ length: targets.length + 1 }, (_, i) => (i === (index < 0 ? targets.length : index) ? 1 : 0));
    });
  }
};

type LongHistory = Awaited<ReturnType<typeof seedLongCampaign>>;
type Trace = Awaited<ReturnType<typeof traceLongCampaign>>[number];

function summarize(rows: Trace[], profile: "disabled" | "fixture" | "live" | "unavailable", limit: number) {
  const batch = rows.filter((row) => row.limit === limit);
  // Every eligible query in this corpus has exactly one labelled record.
  // Exclude the negative control and the protected fact from ranking.
  const eligible = batch.filter((row) => row.eligible);
  const average = (score: (rank: number) => number) =>
    eligible.reduce((sum, row) => sum + (row.rank ? score(row.rank) : 0), 0) / eligible.length;
  const counts = (input: Trace[]) => Object.fromEntries([...new Set(batch.map((row) => row.kind))]
    .map((kind) => [kind, input.filter((row) => row.kind === kind).length]));
  return {
    profile, limit, queries: batch.length, rankQueries: eligible.length,
    semanticQueries: batch.filter((row) => row.mode === "semantic_hybrid").length,
    implementations: [...new Set(batch.map((row) => row.implementation))],
    fallbacks: [...new Set(batch.flatMap((row) => row.fallback ? [row.fallback] : []))],
    recallAt5: average((rank) => Number(rank <= 5)), recallAt10: average((rank) => Number(rank <= 10)),
    recallAt20: average((rank) => Number(rank <= 20)), mrr: average((rank) => 1 / rank),
    ndcg: average((rank) => rank <= 20 ? 1 / Math.log2(rank + 1) : 0),
    writerRecall: eligible.filter((row) => row.sent).length / eligible.length,
    cases: counts(batch), sent: counts(batch.filter((row) => row.sent)),
    excerpts: batch.filter((row) => row.form === "excerpt").length,
    misses: eligible.filter((row) => !row.sent).map(({ kind, turn, rank }) => ({ kind, turn, rank })),
    leakage: batch.filter((row) => row.leakage).length,
    negativeHits: batch.filter((row) => row.kind === "absent" && row.sent).length,
    embeddingCalls: batch.reduce((sum, row) => sum + row.queryRequests, 0),
    cacheHits: batch.reduce((sum, row) => sum + row.cacheHits, 0),
    latencyMs: { p50: percentile(batch.map((row) => row.latencyMs), 0.5), p95: percentile(batch.map((row) => row.latencyMs), 0.95) }
  };
}

export async function compareLongCampaignRetrieval(pool: DatabasePool, fixture: LongHistory, adapter = syntheticEmbedder) {
  const { ownerUserId, campaignId, worldVersionId } = fixture;
  const disabled = await traceLongCampaign(pool, fixture);
  const { model, providerType } = adapter;
  const providerId = randomUUID();
  const fingerprint = createHash("sha256").update(providerId + model).digest("hex");
  const documentPrefix = modelAwareEmbeddingPrefixes(model, null, null).documentPrefix;
  const parents = await pool.query<{ id: string; content: string; content_hash: string; entities: string[]; entity_ids: string[] }>(
    `SELECT id, content, content_hash, entities, entity_ids FROM chronicle_memories
     WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3 AND memory_kind='turn_fiction' ORDER BY ordinal`,
    [ownerUserId, campaignId, worldVersionId]);
  const chunks = parents.rows.flatMap((parent) => chunkChronicleMemory({
    id: parent.id, memoryKind: "turn_fiction", content: parent.content
  }).map((chunk) => ({ parent, chunk })));
  let dimensions = 0;
  let embeddingCalls = 0;
  const started = performance.now();
  // Only synthetic test rows are configured. An opt-in adapter owns any
  // actual endpoint. The database never receives its URL or credentials.
  await pool.query(`INSERT INTO provider_profiles(id,owner_user_id,name,provider_type,provider_role,base_url,default_model)
    VALUES($1,$2,'Long history benchmark',$3,'embedding','http://fixture.invalid/v1',$4)`, [providerId, ownerUserId, providerType, model]);
  for (let start = 0; start < chunks.length; start += 16) {
    const batch = chunks.slice(start, start + 16);
    const vectors = await adapter.embed(batch.map(({ chunk }) => documentPrefix + chunk.content));
    dimensions ||= vectors[0]?.length ?? 0;
    if (!dimensions || vectors.length !== batch.length || vectors.some((v) => v.length !== dimensions || !v.every(Number.isFinite))) {
      throw new Error("Invalid long-campaign embedding batch.");
    }
    embeddingCalls++;
    await withTransaction(pool, async (client) => {
      for (const [index, { parent, chunk }] of batch.entries()) {
        await client.query(`INSERT INTO chronicle_memory_chunks (
          id, owner_user_id, campaign_id, world_version_id, parent_memory_id, parent_content_hash,
          chunking_protocol_version, chunk_ordinal, chunk_kind, content, source_start_offset, source_end_offset,
          token_estimate, entities, entity_ids, embedding, embedding_status, embedding_provider_profile_id,
          embedding_model, embedding_dimensions, embedding_protocol_version, embedding_provider_fingerprint,
          embedding_content_hash, embedding_updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16::vector,'embedded',$17,$18,$19,$20,$21,$22,now())`,
        [deterministicChronicleEvaluationUuid("long-history-v1", parent.id, String(chunk.chunkIndex)),
          ownerUserId, campaignId, worldVersionId, parent.id, parent.content_hash,
          CHRONICLE_CHUNK_PROTOCOL_VERSION, chunk.chunkIndex, chunk.kind, chunk.content, chunk.sourceStartOffset,
          chunk.sourceEndOffset, chunk.estimatedTokens, parent.entities, parent.entity_ids, JSON.stringify(vectors[index]),
          providerId, model, dimensions, CHRONICLE_EMBEDDING_PROTOCOL_VERSION, fingerprint, chunk.contentHash]);
      }
    });
  }
  const size = await pool.query<{ bytes: number; parents: number; chunks: number }>(
    `SELECT sum(pg_column_size(c))::int AS bytes, count(DISTINCT parent_memory_id)::int AS parents, count(*)::int AS chunks
       FROM chronicle_memory_chunks c WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3`,
    [ownerUserId, campaignId, worldVersionId]);
  const index = { ...size.rows[0]!, model, dimensions, embeddingCalls, latencyMs: Math.round(performance.now() - started) };
  await pool.query(`UPDATE campaign_memory_configs SET embedding_enabled=true,embedding_provider_profile_id=$3,embedding_model=$4
      WHERE owner_user_id=$1 AND campaign_id=$2`, [ownerUserId, campaignId, providerId, model]);
  const generation = (available: boolean) => createPostgresChronicleGenerationTransactionPort({
    embeddings: {
      async resolve(_client, selection) {
        return available && selection.selectedProviderProfileId === providerId
          ? { status: "resolved", resolutionSource: "dedicated_embedding", resolvedRole: "embedding", providerProfileId: providerId, providerType, model }
          : { status: "unconfigured", resolutionSource: "none", resolvedRole: null };
      },
      async load() {
        return {
          id: providerId, model, providerType, configuration: { embeddingDimensions: dimensions },
          async embed(documents) {
            if (!available) throw new Error("Unexpected unavailable provider dispatch.");
            return { embeddings: await adapter.embed(documents), responseId: "long-history", usage: {}, reportedCost: null };
          }
        };
      },
      async embed(provider, documents) { return provider.embed(documents); },
      async fingerprint() { return fingerprint; },
      async recordCost() { return null; },
      async recordHealth() {},
      logDiagnostic() {}
    }
  });
  const semantic = await traceLongCampaign(pool, fixture, generation(true));
  const unavailable = await traceLongCampaign(pool, fixture, generation(false));
  const ready = semantic.every((row) => row.implementation === "chunked_hybrid" && row.mode === "semantic_hybrid");
  return {
    metricsVersion: CHRONICLE_METRICS_VERSION, source: adapter.source, index: { ...index, ready },
    reportedCostUsd: adapter.source === "fixture" ? 0 : null,
    samples: [8_000, 32_000].flatMap((limit) => [
      summarize(disabled, "disabled", limit), summarize(semantic, adapter.source, limit), summarize(unavailable, "unavailable", limit)
    ])
  };
}