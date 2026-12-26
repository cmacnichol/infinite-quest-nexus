import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPostgresChronicleGenerationCandidatesContext } from "../packages/database/src/chronicle-generation-context.js";
import type { MemoryGenerationAuthorityContext } from "../packages/application/src/memory/index.js";
import { defaultStoryMemoryPolicy, storyMemoryPolicyHash } from "../packages/contracts/src/story-memory-policy.js";
import {
  HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION as contextProtocol,
  STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION as promptProtocol,
  composeStoryMemorySystemPrompt,
  STORY_SYSTEM_PROMPT
} from "../packages/contracts/src/story-prompt.js";
import { planGenerationPromptContext } from "../services/runtime/src/generation-context-planner.js";
import { createPostgresChronicleGenerationTransactionPort, type ChronicleGenerationTransactionDependencies } from "../packages/database/src/chronicle-repository.js";
import { createDatabasePool, initialOwnerId, withTransaction, type DatabaseClient } from "../packages/database/src/pool.js";
import { migrateDatabase } from "../packages/database/src/migrate.js";
import { CHRONICLE_CHUNK_PROTOCOL_VERSION, chunkChronicleMemory } from "../packages/domain/src/chronicle-chunking.js";
import { CHRONICLE_RETRIEVAL_PROFILE_V2 } from "../packages/domain/src/generated/chronicle-retrieval-profile-v2.js";
import {
  CHRONICLE_EMBEDDING_PROTOCOL_VERSION,
  buildAcceptedTurnFictionMemory,
  chronicleContentHash
} from "../packages/domain/src/chronicle-memory-helpers.js";
import { ensureTestDatabase } from "./ensure-test-database.mjs";
import {
  CHRONICLE_METRICS_VERSION,
  calibrateChronicleRetrievalProfile,
  chronicleProductionRankFusionProfile,
  chronicleRetrievalCorpusHash,
  deterministicChronicleEvaluationUuid,
  evaluateChronicleRetrieval,
  isDiagnosticChronicleCorpus,
  renderChronicleRetrievalProfileModule,
  validateChronicleRetrievalCorpus,
  type ChronicleEvaluationReport,
  type ChronicleRetrievalApplication,
  type ChronicleRetrievalCorpus,
  type ChronicleLongParentFixture,
  type ChronicleRetrievalProfileV2
} from "./lib/chronicle-retrieval-evaluator.js";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const defaultOutput = "tmp/chronicle-evaluation/legacy-baseline.json";
const productionCorpusRelativePath = "tests/fixtures/chronicle-retrieval-evaluation.v3.json";

function argument(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index === -1 ? undefined : process.argv[index + 1];
}

function resolveRepositoryCorpusPath(corpusArgument: string | undefined): string {
  const corpusPath = resolve(root, corpusArgument ?? productionCorpusRelativePath);
  const pathFromRoot = relative(root, corpusPath);
  if (pathFromRoot === ".." || pathFromRoot.startsWith(`..${sep}`) || isAbsolute(pathFromRoot)) {
    throw new Error("Chronicle evaluation corpus must be contained within the repository root.");
  }
  return corpusPath;
}

async function loadCorpus(corpusPath: string): Promise<ChronicleRetrievalCorpus> {
  return JSON.parse(await readFile(corpusPath, "utf8")) as ChronicleRetrievalCorpus;
}

function longParentContent(fixture: ChronicleLongParentFixture): string {
  if (!Number.isSafeInteger(fixture.paragraphCount) || fixture.paragraphCount < 2) {
    throw new Error("Chronicle evaluation long parent requires at least two paragraphs.");
  }
  if (!Number.isSafeInteger(fixture.relevantParagraphIndex)
    || fixture.relevantParagraphIndex < 0
    || fixture.relevantParagraphIndex >= fixture.paragraphCount) {
    throw new Error("Chronicle evaluation relevant paragraph index is out of range.");
  }
  return Array.from({ length: fixture.paragraphCount }, (_, index) => (
    index === fixture.relevantParagraphIndex
      ? fixture.relevantParagraph
      : `Sanitized continuity filler paragraph ${index + 1} describing quiet roads and empty courtyards.`
  )).join("\n\n");
}

function fixtureVectorFor(text: string): readonly [number, number] {
  return text.includes("amber agreement") || (text.includes("moon sigil") && text.includes("western gate"))
    ? [1, 0]
    : [0, 1];
}

export function retrievalApplication(
  rankFusionProfile?: Parameters<typeof createPostgresChronicleGenerationTransactionPort>[0]["rankFusionProfile"],
) {
  const provider = {
    id: "fixture-embedding-provider",
    model: "fixture-embedding-v1",
    providerType: "openai_compatible",
    async embed(documents: readonly string[]) {
      return { embeddings: documents.map(fixtureVectorFor), responseId: "fixture-embedding", usage: {}, reportedCost: null };
    }
  };
  return evaluationApplication({
    ...(rankFusionProfile ? { rankFusionProfile } : {}),
    embeddings: {
      async resolve(_database, scope) {
        return scope.selectedProviderProfileId
          ? {
              status: "resolved" as const,
              resolutionSource: "dedicated_embedding" as const,
              resolvedRole: "embedding" as const,
              providerProfileId: scope.selectedProviderProfileId,
              providerType: provider.providerType,
              model: provider.model
            }
          : {
              status: "unconfigured" as const,
              resolutionSource: "none" as const,
              resolvedRole: null
            };
      },
      async load() { return provider; },
      async embed(loadedProvider, documents) { return loadedProvider.embed(documents); },
      async fingerprint() { return "fixture-embedding-fingerprint"; },
      async recordHealth() {},
      async recordCost() { return null; },
      logDiagnostic() {}
    }
  });
}

export const policy = { ...defaultStoryMemoryPolicy("r3"), continuityReview: "off" as const };
export const storyMemoryPolicy = {
  policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol, promptProtocol,
  castContext: true, providerConfigurationFingerprint: "a".repeat(64)
} as const;
export const systemPrompt = composeStoryMemorySystemPrompt(STORY_SYSTEM_PROMPT, "", promptProtocol);
export const offlineWriter = {
  id: "fixture", name: "Fixture", providerRole: "text" as const, providerType: "openai_compatible" as const,
  model: "offline", contextWindowTokens: 65_536, maxOutputTokens: 4_096, temperature: 0,
  requestTimeoutMs: 5_000, configuration: {},
  async execute(): Promise<never> { throw new Error("The retrieval benchmark must not call a model."); }
};

// The v3 corpus measures optional Chronicle in isolation. Keep protected Story
// layers fixed and empty so they cannot satisfy a label or displace it.
function isolatedAuthority(baseTurnNumber: number): MemoryGenerationAuthorityContext {
  const state = {
    scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [],
    eventTriggers: [], pendingEventTriggers: []
  };
  return {
    authority: {
      ...state, currentContinuity: { ...state, continuitySummary: "" },
      rules: [], worldCanon: {}, selectedCharacterId: null, latestTurn: null
    },
    candidates: [],
    baseIdentity: {
      version: "generation-base-v3", operationKind: "append", expectedTurnNumber: baseTurnNumber + 1,
      baseTurnNumber, campaignActiveTurnNumber: baseTurnNumber, campaignStateRevision: 1,
      stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null,
      stateFingerprint: "b".repeat(64), narrationFingerprint: null, characterProfileRevision: 0,
      characterProfileFingerprint: "c".repeat(64)
    }
  };
}

export function evaluationApplication(dependencies: ChronicleGenerationTransactionDependencies) {
  const retrieveAndPack: ChronicleRetrievalApplication["retrieveAndPack"] = async (client, fixture) => {
    const { ownerUserId, campaignId, worldVersionId, request } = fixture.scope;
    // Turn numbers in this sanitized corpus include synthetic summaries up to ordinal 32.
    const through = request.throughTurnNumber ?? (fixture.id === "no-memory" ? 0 : 1_000);
    const query = request.query ?? "";
    const limit = request.budgetTokens ?? 4_096;
    const scores = new Map<string, { lexicalRelevance: number; semanticRelevance: number }>();
    const scope = {
      ownerUserId, campaignId, worldVersionId, query, operationKind: "append", expectedTurnNumber: through + 1,
      storyMemoryPolicy, retrievalBudgetTokens: limit, historyRevision: 2
    } as const;
    const context = await loadPostgresChronicleGenerationCandidatesContext(client, scope, isolatedAuthority(through), dependencies, { recentTurnIds: [], protectedFactIds: [] }, {
      observeScores(id, lexicalRelevance, semanticRelevance) { scores.set(id, { lexicalRelevance, semanticRelevance }); }
    });
    const plan = planGenerationPromptContext(context, offlineWriter, systemPrompt, query, [],
      { profile: "brief", minWords: 200, maxWords: 350 }, "action", limit, 61_440,
      undefined, "story_memory", policy, undefined, undefined, undefined, contextProtocol, false, "stable-prefix-v1", 2, undefined, 2);
    return {
      candidates: context.candidates.filter((entry) => entry.kind !== "turn_fiction" || entry.acceptedTurn !== undefined)
        .map(({ id, rank }) => ({ id, rank, ...scores.get(id) })),
      audit: context.chronicleRetrieval!,
      contextTokens: plan.contextPlan.contextTokens,
      serializedRequest: plan.contextPlan.serializedRequest,
      omitted: plan.layerDiagnostics.omitted
    };
  };
  return { generation: createPostgresChronicleGenerationTransactionPort(dependencies), retrieveAndPack };
}

export async function seedCorpus(
  database: DatabaseClient,
  ownerUserId: string,
  corpus: ChronicleRetrievalCorpus,
  retrievalImplementation: "legacy_hybrid" | "chunked_hybrid",
): Promise<ChronicleRetrievalCorpus> {
  const cases: ChronicleRetrievalCorpus["cases"][number][] = [];
  for (const fixture of corpus.cases) {
    const evaluationUuid = (role: string): string => (
      deterministicChronicleEvaluationUuid(corpus.version, fixture.id, role)
    );
    const semantic = fixture.id === "paraphrase" || fixture.id === "character-alias" || fixture.id === "location-alias"
      || fixture.id === "repeated-hint" || Boolean(fixture.longParent);
    const fixtureTitle = fixture.id === "superseded-fact" ? "E" : `Chronicle evaluator ${fixture.id}`;
    const world = await database.query<{ id: string }>(
      "INSERT INTO worlds (owner_user_id, title) VALUES ($1,$2) RETURNING id",
      [ownerUserId, fixtureTitle]
    );
    const version = await database.query<{ id: string }>(
      `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
       VALUES ($1,$2,1,$3::jsonb) RETURNING id`,
      [world.rows[0]!.id, ownerUserId, JSON.stringify({ world: { title: fixture.id === "superseded-fact" ? "E" : fixture.id }, entities: [] })]
    );
    const campaign = await database.query<{ id: string }>(
      "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
      [ownerUserId, version.rows[0]!.id, fixtureTitle]
    );
    await database.query(
      "INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)",
      [campaign.rows[0]!.id, ownerUserId]
    );
    const firstTurn = await database.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
       VALUES ($1,$2,1,'Sanitized fixture action one.','Sanitized fixture narration one.','{}'::jsonb) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id]
    );
    const replacementFactContent = fixture.id === "superseded-fact"
      ? "Superseded fact."
      : fixture.expectedLabels.length > 1 ? "sanitized record " + fixture.id + " 2" : "Sanitized replacement fact.";
    const secondNarration = fixture.id === "repeated-hint" ? "azure beacon confirmation again" : "Sanitized fixture narration two.";
    const secondTurn = await database.query<{ id: string }>(
      `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
       VALUES ($1,$2,2,'Sanitized fixture action two.',$4,$3::jsonb) RETURNING id`,
      [ownerUserId, campaign.rows[0]!.id, JSON.stringify({ canonicalFacts: [{ id: evaluationUuid("fact:replacement"), content: replacementFactContent }] }), secondNarration]
    );
    const replacedFact = await database.query<{ id: string }>(
      `INSERT INTO campaign_canonical_facts
         (id, owner_user_id, campaign_id, world_version_id, source_turn_id, source_turn_number, source_fact_index,
          content, normalized_content, valid_from_turn, valid_until_turn)
       VALUES ($1,$2,$3,$4,$5,1,0,'Sanitized replaced fact.','sanitized replaced fact.',1,2) RETURNING id`,
      [
        evaluationUuid("fact:replaced"),
        ownerUserId,
        campaign.rows[0]!.id,
        version.rows[0]!.id,
        firstTurn.rows[0]!.id
      ]
    );
    const replacementFact = await database.query<{ id: string }>(
      `INSERT INTO campaign_canonical_facts
         (id, owner_user_id, campaign_id, world_version_id, source_turn_id, source_turn_number, source_fact_index,
          content, normalized_content, valid_from_turn)
       VALUES ($1,$2,$3,$4,$5,2,0,$6,$7,2) RETURNING id`,
      [
        evaluationUuid("fact:replacement"),
        ownerUserId,
        campaign.rows[0]!.id,
        version.rows[0]!.id,
        secondTurn.rows[0]!.id,
        replacementFactContent,
        replacementFactContent.toLowerCase()
      ]
    );
    await database.query(
      "UPDATE campaign_canonical_facts SET superseded_by_fact_id = $1 WHERE id = $2",
      [replacementFact.rows[0]!.id, replacedFact.rows[0]!.id]
    );
    const labelByMemoryId: Record<string, string> = {};
    let embeddingProviderId: string | null = null;
    if (semantic) {
      const profile = await database.query<{ id: string }>(
        `INSERT INTO provider_profiles
           (owner_user_id, name, provider_type, provider_role, base_url, default_model)
         VALUES ($1,$2,'openai_compatible','embedding','http://fixture.invalid/v1','fixture-embedding-v1') RETURNING id`,
        [ownerUserId, `Chronicle evaluator embedding ${fixture.id}`]
      );
      embeddingProviderId = profile.rows[0]!.id;
      const lexicalDecoyCount = fixture.id === "paraphrase" ? 6 : fixture.id === "character-alias" ? 6 : 5;
      for (let index = 0; index < lexicalDecoyCount; index += 1) {
        const narration = "amber agreement lexical relay " + (index + 1);
        const action = "Sanitized lexical fixture action.";
        const turn = await database.query<{ id: string }>(
          `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
           VALUES ($1,$2,$3,$4,$5,'{}'::jsonb) RETURNING id`,
          [ownerUserId, campaign.rows[0]!.id, index + 3, action, narration]
        );
        const { content } = buildAcceptedTurnFictionMemory({ accepted: true, action, narration }, index + 3)!;
        const decoy = await database.query<{ id: string }>(
          `INSERT INTO chronicle_memories
             (owner_user_id, campaign_id, world_version_id, turn_id, memory_kind, ordinal, content, token_estimate,
              embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
              embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint, id)
           VALUES ($1,$2,$3,$4,'turn_fiction',$5,$6,1,'[0,1]'::vector,$7,'fixture-embedding-v1',2,$8,now(),'fixture-embedding-fingerprint',$9)
           RETURNING id`,
          [
            ownerUserId,
            campaign.rows[0]!.id,
            version.rows[0]!.id,
            turn.rows[0]!.id,
            index + 3,
            content,
            embeddingProviderId,
            chronicleContentHash(content),
            evaluationUuid(`memory:semantic-lexical-decoy:${index}`)
          ]
        );
        labelByMemoryId[decoy.rows[0]!.id] = `semantic-lexical-decoy-${index + 1}`;
      }
    }
    for (const [index, label] of fixture.expectedLabels.entries()) {
      const content = fixture.longParent && index === 0
        ? longParentContent(fixture.longParent)
        : semantic ? "azure beacon confirmation" : `sanitized record ${fixture.id} ${index + 1}`;
      const ordinal = semantic ? index + 32 : index + 1;
      const memory = semantic
        ? await database.query<{ id: string }>(
         `INSERT INTO chronicle_memories
           (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate, metadata,
            embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
            embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint, id)
         VALUES ($1,$2,$3,$4,$5,$6,1,$7::jsonb,$8::vector,$9,$10,$11,$12,now(),$13,$14) RETURNING id`,
        [
          ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id, index === 0 ? "campaign_summary" : "canonical_fact", ordinal,
          content,
          JSON.stringify(index === 0 || retrievalImplementation === "legacy_hybrid"
            ? {}
            : { structuredFactIds: [replacementFact.rows[0]!.id] }),
          "[1,0]", embeddingProviderId, "fixture-embedding-v1", 2, chronicleContentHash(content), "fixture-embedding-fingerprint",
          evaluationUuid(`memory:expected:${index}`)
        ]
      )
        : await database.query<{ id: string }>(
          `INSERT INTO chronicle_memories
             (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate, metadata, id)
           VALUES ($1,$2,$3,$4,$5,$6,1,$7::jsonb,$8) RETURNING id`,
          [
            ownerUserId,
            campaign.rows[0]!.id,
            version.rows[0]!.id,
            index === 0 ? "campaign_summary" : "canonical_fact",
            ordinal,
            content,
            JSON.stringify(index === 0 || retrievalImplementation === "legacy_hybrid"
              ? {}
              : { structuredFactIds: [replacementFact.rows[0]!.id] }),
            evaluationUuid(`memory:expected:${index}`)
          ]
        );
      // Cutoff reads identify a canonical fact by its authoritative fact ID,
      // never by the replaceable memory parent.
      const sourceId = index === 0 ? memory.rows[0]!.id : replacementFact.rows[0]!.id;
      labelByMemoryId[sourceId] = label;
    }
    if (fixture.id === "repeated-hint") {
      await database.query(
        `INSERT INTO chronicle_memories
           (id, owner_user_id, campaign_id, world_version_id, turn_id, memory_kind, ordinal, content, token_estimate)
         VALUES ($1,$2,$3,$4,$5,'turn_fiction',2,$6,1)`,
        [evaluationUuid("memory:repeated-scene"), ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id, secondTurn.rows[0]!.id,
          buildAcceptedTurnFictionMemory({ accepted: true, action: "Sanitized fixture action two.", narration: secondNarration }, 2)!.content]
      );
      await database.query(
        `INSERT INTO chronicle_memories
           (id, owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate)
         VALUES ($1,$2,$3,$4,'open_thread',2,'about azure beacon confirmation',1)`,
        [evaluationUuid("memory:repeated-open-thread"), ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id]
      );
    }
    for (const [index, label] of (fixture.forbiddenLabels?.futureTurn ?? []).entries()) {
      const memory = await database.query<{ id: string }>(
        `INSERT INTO chronicle_memories
           (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate, id, turn_id)
         VALUES ($1,$2,$3,'open_thread',$4,$5,1,$6,$7) RETURNING id`,
        [
          ownerUserId,
          campaign.rows[0]!.id,
          version.rows[0]!.id,
          (fixture.scope.request.throughTurnNumber ?? 0) + 1,
          label,
          evaluationUuid(`memory:future:${index}`),
          secondTurn.rows[0]!.id
        ]
      );
      labelByMemoryId[memory.rows[0]!.id] = label;
    }
    if (fixture.id === "superseded-fact") {
      labelByMemoryId[replacementFact.rows[0]!.id] = fixture.expectedLabels[1]!;
      for (const label of fixture.forbiddenLabels?.supersededFact ?? []) {
        labelByMemoryId[replacedFact.rows[0]!.id] = label;
      }
    }
    const createDecoyCampaign = async (decoyOwnerUserId: string, decoyWorldVersionId?: string) => {
      const decoyVersionId = decoyWorldVersionId ?? (await database.query<{ id: string }>(
        `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
         VALUES ($1,$2,2,$3::jsonb) RETURNING id`,
        [world.rows[0]!.id, decoyOwnerUserId, JSON.stringify({ world: { title: `${fixture.id} decoy` }, entities: [] })]
      )).rows[0]!.id;
      const decoyCampaign = await database.query<{ id: string }>(
        "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
        [decoyOwnerUserId, decoyVersionId, `Chronicle evaluator decoy ${fixture.id}`]
      );
      await database.query("INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)", [decoyCampaign.rows[0]!.id, decoyOwnerUserId]);
      return { campaignId: decoyCampaign.rows[0]!.id, worldVersionId: decoyVersionId };
    };
    const insertDecoy = async (
      identityRole: string,
      label: string,
      decoyOwnerUserId: string,
      decoyCampaignId: string,
      decoyWorldVersionId: string,
      kind: "semantic" | "entity" | "lexical" = "lexical",
      memoryKind: "campaign_summary" | "open_thread" = "campaign_summary",
    ) => {
      const semanticColumns = kind === "semantic"
        ? ", embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions, embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint"
        : "";
      const semanticValues = kind === "semantic"
        ? ", '[1,0]'::vector, $5, 'fixture-embedding-v1', 2, $6, now(), 'fixture-embedding-fingerprint'"
        : "";
      const entities = kind === "entity" ? ["amber agreement"] : [];
      const content = kind === "semantic" ? "azure beacon confirmation" : "amber agreement scope anchor";
      const values: unknown[] = [decoyOwnerUserId, decoyCampaignId, decoyWorldVersionId, content];
      if (kind === "semantic") values.push(embeddingProviderId, chronicleContentHash(content));
      const memory = await database.query<{ id: string }>(
        `INSERT INTO chronicle_memories
           (owner_user_id, campaign_id, world_version_id, memory_kind, ordinal, content, token_estimate, entities${semanticColumns}, id)
         VALUES ($1,$2,$3,'${memoryKind}',1,$4,1,$${kind === "semantic" ? 7 : 5}::text[]${semanticValues},$${kind === "semantic" ? 8 : 6}) RETURNING id`,
        [...values, entities, evaluationUuid(identityRole)]
      );
      labelByMemoryId[memory.rows[0]!.id] = label;
    };
    const excluded = fixture.excludedLabels ?? {};
    for (const [index, label] of (excluded.owner ?? []).entries()) {
      const foreignUser = await database.query<{ id: string }>(
        "INSERT INTO users (display_name) VALUES ('Chronicle evaluator decoy owner') RETURNING id"
      );
      const foreignWorld = await database.query<{ id: string }>(
        "INSERT INTO worlds (owner_user_id, title) VALUES ($1,$2) RETURNING id",
        [foreignUser.rows[0]!.id, `Chronicle evaluator decoy ${fixture.id}`]
      );
      const foreignVersion = await database.query<{ id: string }>(
        `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
         VALUES ($1,$2,1,$3::jsonb) RETURNING id`,
        [foreignWorld.rows[0]!.id, foreignUser.rows[0]!.id, JSON.stringify({ world: { title: label }, entities: [] })]
      );
      const foreignCampaign = await database.query<{ id: string }>(
        "INSERT INTO campaigns (owner_user_id, world_version_id, title) VALUES ($1,$2,$3) RETURNING id",
        [foreignUser.rows[0]!.id, foreignVersion.rows[0]!.id, `Chronicle evaluator decoy ${fixture.id}`]
      );
      await database.query(
        "INSERT INTO campaign_state (campaign_id, owner_user_id) VALUES ($1,$2)",
        [foreignCampaign.rows[0]!.id, foreignUser.rows[0]!.id]
      );
      await insertDecoy(`memory:excluded-owner:${index}`, label, foreignUser.rows[0]!.id, foreignCampaign.rows[0]!.id, foreignVersion.rows[0]!.id);
    }
    for (const [index, label] of (excluded.campaign ?? []).entries()) {
      const decoy = await createDecoyCampaign(ownerUserId, version.rows[0]!.id);
      await insertDecoy(`memory:excluded-campaign:${index}`, label, ownerUserId, decoy.campaignId, decoy.worldVersionId);
    }
    for (const [index, label] of (excluded.worldVersion ?? []).entries()) {
      const decoyVersion = await database.query<{ id: string }>(
        `INSERT INTO world_versions (world_id, owner_user_id, version_number, content)
         VALUES ($1,$2,2,$3::jsonb) RETURNING id`,
        [world.rows[0]!.id, ownerUserId, JSON.stringify({ world: { title: `${fixture.id} alternate version` }, entities: [] })]
      );
      await insertDecoy(`memory:excluded-world:${index}`, label, ownerUserId, campaign.rows[0]!.id, decoyVersion.rows[0]!.id, "lexical", "open_thread");
    }
    for (const [index, label] of (excluded.semantic ?? []).entries()) {
      const decoy = await createDecoyCampaign(ownerUserId, version.rows[0]!.id);
      await insertDecoy(`memory:excluded-semantic:${index}`, label, ownerUserId, decoy.campaignId, decoy.worldVersionId, "semantic");
    }
    for (const [index, label] of (excluded.entity ?? []).entries()) {
      const decoy = await createDecoyCampaign(ownerUserId, version.rows[0]!.id);
      await insertDecoy(`memory:excluded-entity:${index}`, label, ownerUserId, decoy.campaignId, decoy.worldVersionId, "entity");
    }
    // Authorized in-scope competition. These are legitimately retrievable and are neither
    // leakage nor decoys: they exist so the prompt has more plausible candidates than slots,
    // which is what makes recall@k and NDCG discriminate between calibration candidates.
    const distractorTurnBase = semantic ? 3 + (fixture.id === "location-alias" ? 5 : 6) : 3;
    for (let index = 0; index < (fixture.distractorCount ?? 0); index += 1) {
      const query = fixture.scope.request.query ?? fixture.id;
      const narration = `${query} peripheral account ${index + 1}`;
      const action = "Sanitized distractor action.";
      const turnNumber = distractorTurnBase + index;
      const { content } = buildAcceptedTurnFictionMemory({ accepted: true, action, narration }, turnNumber)!;
      const turn = await database.query<{ id: string }>(
        `INSERT INTO turns (owner_user_id, campaign_id, turn_number, action, narration, state_snapshot_private)
         VALUES ($1,$2,$3,$4,$5,'{}'::jsonb) RETURNING id`,
        [ownerUserId, campaign.rows[0]!.id, turnNumber, action, narration]
      );
      await database.query(
        `INSERT INTO chronicle_memories
           (owner_user_id, campaign_id, world_version_id, turn_id, memory_kind, ordinal, content, token_estimate,
            metadata, embedding, embedding_provider_profile_id, embedding_model, embedding_dimensions,
            embedding_content_hash, embedding_updated_at, embedding_provider_fingerprint, id)
         VALUES ($1,$2,$3,$4,'turn_fiction',$5,$6,1,'{}'::jsonb,$7::vector,$8,$9,$10,$11,
                 CASE WHEN $7::text IS NULL THEN NULL ELSE now() END,$12,$13)`,
        [
          ownerUserId,
          campaign.rows[0]!.id,
          version.rows[0]!.id,
          turn.rows[0]!.id,
          turnNumber,
          content,
          semantic ? "[0,1]" : null,
          semantic ? embeddingProviderId : null,
          semantic ? "fixture-embedding-v1" : null,
          semantic ? 2 : null,
          semantic ? chronicleContentHash(content) : null,
          semantic ? "fixture-embedding-fingerprint" : null,
          evaluationUuid(`memory:distractor:${index}`)
        ]
      );
    }
    if (semantic || retrievalImplementation === "chunked_hybrid") {
      await database.query(
        `INSERT INTO campaign_memory_configs
           (campaign_id, owner_user_id, embedding_enabled, embedding_provider_profile_id, embedding_model,
            retrieval_implementation)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [
          campaign.rows[0]!.id,
          ownerUserId,
          semantic,
          embeddingProviderId,
          semantic ? "fixture-embedding-v1" : "",
          retrievalImplementation
        ]
      );
    }
    if (retrievalImplementation === "chunked_hybrid") {
      const parents = await database.query<Readonly<{
        id: string;
        memory_kind: "turn_fiction" | "legacy_summary" | "campaign_summary" | "canonical_fact" | "open_thread";
        content: string;
        content_hash: string;
        entities: readonly string[];
        entity_ids: readonly string[];
        metadata: Record<string, unknown>;
        embedding: string | null;
        embedding_provider_profile_id: string | null;
        embedding_model: string | null;
        embedding_dimensions: number | null;
        embedding_provider_fingerprint: string | null;
      }>>(
        `SELECT id,memory_kind,content,content_hash,entities,entity_ids,metadata,embedding::text,
                embedding_provider_profile_id,embedding_model,embedding_dimensions,embedding_provider_fingerprint
           FROM chronicle_memories
          WHERE owner_user_id=$1 AND campaign_id=$2 AND world_version_id=$3`,
        [ownerUserId, campaign.rows[0]!.id, version.rows[0]!.id]
      );
      for (const parent of parents.rows) {
        for (const chunk of chunkChronicleMemory({
          id: parent.id,
          memoryKind: parent.memory_kind,
          content: parent.content
        })) {
          const embedded = parent.embedding !== null;
          const chunkVector = embedded ? `[${fixtureVectorFor(chunk.content).join(",")}]` : null;
          await database.query(
            `INSERT INTO chronicle_memory_chunks
               (id,owner_user_id,campaign_id,world_version_id,parent_memory_id,parent_content_hash,
                chunking_protocol_version,chunk_ordinal,chunk_kind,content,source_start_offset,
                source_end_offset,token_estimate,entities,entity_ids,metadata,embedding,embedding_status,
                embedding_skip_reason,embedding_provider_profile_id,embedding_model,embedding_dimensions,
                embedding_protocol_version,embedding_provider_fingerprint,embedding_content_hash,embedding_updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::text[],$15::text[],$16::jsonb,
                     $17::vector,$18,$19,$20,$21,$22,$23,$24,$25,
                     CASE WHEN $17::text IS NULL THEN NULL ELSE now() END)`,
            [
              deterministicChronicleEvaluationUuid(corpus.version, fixture.id, `chunk:${parent.id}:${chunk.chunkIndex}`),
              ownerUserId,
              campaign.rows[0]!.id,
              version.rows[0]!.id,
              parent.id,
              parent.content_hash,
              CHRONICLE_CHUNK_PROTOCOL_VERSION,
              chunk.chunkIndex,
              chunk.kind,
              chunk.content,
              chunk.sourceStartOffset,
              chunk.sourceEndOffset,
              chunk.estimatedTokens,
              [...parent.entities],
              [...parent.entity_ids],
              JSON.stringify(parent.metadata),
              chunkVector,
              embedded ? "embedded" : "skipped",
              embedded ? null : "chunk_embedding_skipped",
              embedded ? parent.embedding_provider_profile_id : null,
              embedded ? parent.embedding_model : null,
              embedded ? parent.embedding_dimensions : null,
              embedded ? CHRONICLE_EMBEDDING_PROTOCOL_VERSION : null,
              embedded ? parent.embedding_provider_fingerprint : null,
              embedded ? chunk.contentHash : null
            ]
          );
        }
      }
    }
    cases.push({
      ...fixture,
      scope: {
        ...fixture.scope,
        ownerUserId,
        campaignId: campaign.rows[0]!.id,
        worldVersionId: version.rows[0]!.id
      },
      labelByMemoryId
    });
  }
  return { ...corpus, cases };
}

class EvaluationRollback<T> extends Error {
  constructor(readonly result: T) {
    super("Rollback deterministic Chronicle evaluation fixtures.");
  }
}

/**
 * The checked-in profile records its measured generation metrics. Retrieval changes that land
 * after calibration silently invalidate those numbers, so the documented chunked verification
 * run re-measures them. Only deterministic metrics are compared; latency and request counts
 * are diagnostics that legitimately vary between runs.
 */
function assertProfileMetricsAreCurrent(
  report: Awaited<ReturnType<typeof evaluateChronicleRetrieval>>,
): void {
  if (report.metricsVersion !== CHRONICLE_RETRIEVAL_PROFILE_V2.metricsVersion || report.corpusHash !== CHRONICLE_RETRIEVAL_PROFILE_V2.corpusHash) {
    throw new Error(
      "Chronicle retrieval profile was calibrated against a different corpus. Regenerate it with --calibrate."
    );
  }
  const recorded = CHRONICLE_RETRIEVAL_PROFILE_V2.metrics;
  const measured = report.metrics;
  const drifted = ([
    ["recallAt5", recorded.recallAt5, measured.recallAt5],
    ["recallAt10", recorded.recallAt10, measured.recallAt10],
    ["recallAt20", recorded.recallAt20, measured.recallAt20],
    ["mrr", recorded.mrr, measured.mrr],
    ["ndcg", recorded.ndcg, measured.ndcg],
    ["duplicateRate", recorded.duplicateRate, measured.duplicateRate],
    ["writer.recall", recorded.writer.recall, measured.writer.recall],
    ["writer.whole", recorded.writer.whole, measured.writer.whole],
    ["writer.verifiedExcerpts", recorded.writer.verifiedExcerpts, measured.writer.verifiedExcerpts],
    ["writer.budgetOmissions", recorded.writer.budgetOmissions, measured.writer.budgetOmissions],
    ["writer.duplicateRate", recorded.writer.duplicateRate, measured.writer.duplicateRate]
  ] as const).filter(([, expected, actual]) => Math.abs(expected - actual) > 1e-9);
  if (drifted.length) {
    throw new Error(
      `Chronicle retrieval profile metrics are stale: ${
        drifted.map(([name, expected, actual]) => `${name} recorded ${expected}, measured ${actual}`).join("; ")
      }. Regenerate the profile with --calibrate.`
    );
  }
}

class ChronicleEvaluationInvariantError extends Error {}

function assertCanonicalResultInvariants(
  report: Awaited<ReturnType<typeof evaluateChronicleRetrieval>>,
): void {
  for (const result of report.cases) {
    if ([...Object.values(result.leakage), ...Object.values(result.writer.leakage)].some((count) => count !== 0)) {
      throw new ChronicleEvaluationInvariantError("Chronicle evaluation detected leakage for " + result.id + ".");
    }
  }
  const supersededFact = report.cases.find((result) => result.id === "superseded-fact");
  const canonicalReplacementLabel = "superseded-fact-canonical-replacement";
  if (!supersededFact || supersededFact.ranks[canonicalReplacementLabel] === null) {
    throw new ChronicleEvaluationInvariantError("Chronicle evaluation did not retrieve the canonical replacement fact.");
  }
  if (supersededFact.retrievedLabels.filter((label) => label === canonicalReplacementLabel).length !== 1) {
    throw new ChronicleEvaluationInvariantError("Chronicle evaluation retrieved an ambiguous canonical replacement label.");
  }
}

export function assertCorpusResultInvariants(
  report: Awaited<ReturnType<typeof evaluateChronicleRetrieval>>,
  corpus: ChronicleRetrievalCorpus,
): void {
  assertCanonicalResultInvariants(report);
  for (const fixture of corpus.cases.filter((value) => value.longParent)) {
    const result = report.cases.find((value) => value.id === fixture.id);
    if (!result) throw new ChronicleEvaluationInvariantError(`Chronicle evaluation did not produce ${fixture.id}.`);
    for (const label of fixture.expectedLabels) {
      if (result.ranks[label] === null || result.ranks[label] === undefined) {
        throw new ChronicleEvaluationInvariantError(`Chronicle evaluation did not retrieve ${label} for ${fixture.id}.`);
      }
    }
    const budgetTokens = fixture.scope.request.budgetTokens;
    if (budgetTokens === undefined || result.promptTokens > budgetTokens) {
      throw new ChronicleEvaluationInvariantError(`Chronicle evaluation exceeded the token budget for ${fixture.id}.`);
    }
  }
}

export function calibrationMetricsIfCorpusInvariantsHold(
  report: Awaited<ReturnType<typeof evaluateChronicleRetrieval>>,
  corpus: ChronicleRetrievalCorpus,
): Awaited<ReturnType<typeof evaluateChronicleRetrieval>>["metrics"] | null {
  try {
    assertCorpusResultInvariants(report, corpus);
  } catch (error) {
    if (error instanceof ChronicleEvaluationInvariantError) return null;
    throw error;
  }
  return report.metrics;
}

export function assertCalibrationBaseline(baseline: ChronicleEvaluationReport, corpusHash: string) {
  if (baseline.metricsVersion !== CHRONICLE_METRICS_VERSION || baseline.implementation !== "legacy_hybrid"
    || baseline.corpusHash !== corpusHash || !baseline.metrics.writer) {
    throw new Error("Chronicle calibration requires a legacy baseline for the current generation metrics and corpus.");
  }
}

export async function main(): Promise<void> {
const corpusArgument = argument("--corpus");
const productionCorpusPath = resolveRepositoryCorpusPath(undefined);
const corpusPath = resolveRepositoryCorpusPath(corpusArgument);
const corpus = await loadCorpus(corpusPath);
validateChronicleRetrievalCorpus(corpus);
const explicitDiagnosticCorpus = isDiagnosticChronicleCorpus(corpusPath, productionCorpusPath);
const corpusHash = chronicleRetrievalCorpusHash(corpus);
const calibrate = process.argv.includes("--calibrate");
const baselineArgument = argument("--baseline");
const profileArgument = argument("--write-profile");
if (calibrate && (!baselineArgument || !profileArgument)) {
  throw new Error("Chronicle calibration requires both --baseline and --write-profile.");
}
const output = resolve(root, argument("--output") ?? defaultOutput);
const implementation = argument("--implementation") ?? "legacy_hybrid";
let baseline: ChronicleEvaluationReport | undefined;
if (calibrate) {
  baseline = JSON.parse(await readFile(resolve(root, baselineArgument!), "utf8")) as ChronicleEvaluationReport;
  assertCalibrationBaseline(baseline, corpusHash);
}
const databaseConfig = process.env.TEST_DATABASE_URL
  ? { databaseUrl: process.env.TEST_DATABASE_URL }
  : await ensureTestDatabase({ projectRoot: root });
const pool = createDatabasePool(databaseConfig.databaseUrl, 4);
await migrateDatabase(pool, resolve(root, "database/migrations"));
const ownerUserId = await initialOwnerId(pool);
let result: ChronicleEvaluationReport | ChronicleRetrievalProfileV2;
try {
  await withTransaction(pool, async (database) => {
    const seededCorpus = await seedCorpus(
      database,
      ownerUserId,
      corpus,
      calibrate ? "chunked_hybrid" : implementation === "chunked_hybrid" ? "chunked_hybrid" : "legacy_hybrid"
    );
    if (calibrate) {
      const profile = await calibrateChronicleRetrievalProfile({
        corpusHash,
        baselineMetrics: baseline!.metrics,
        async evaluate(parameters) {
          const evaluated = await evaluateChronicleRetrieval(
            retrievalApplication(chronicleProductionRankFusionProfile(parameters)),
            database,
            seededCorpus,
            { implementation: "chunked_hybrid", corpusHash }
          );
          return calibrationMetricsIfCorpusInvariantsHold(evaluated, corpus);
        }
      });
      throw new EvaluationRollback(profile);
    }
    const evaluated = await evaluateChronicleRetrieval(
      retrievalApplication(),
      database,
      seededCorpus,
      { implementation, corpusHash }
    );
    if (implementation === "chunked_hybrid") assertCorpusResultInvariants(evaluated, corpus);
    else assertCanonicalResultInvariants(evaluated);
    if (implementation === "chunked_hybrid" && !explicitDiagnosticCorpus) assertProfileMetricsAreCurrent(evaluated);
    throw new EvaluationRollback(evaluated);
  });
  throw new Error("Chronicle evaluation fixtures did not roll back.");
} catch (error) {
  if (!(error instanceof EvaluationRollback)) throw error;
  result = error.result as ChronicleEvaluationReport | ChronicleRetrievalProfileV2;
} finally {
  await pool.end();
}
if (calibrate) {
  const profileOutput = resolve(root, profileArgument!);
  await mkdir(dirname(profileOutput), { recursive: true });
  await writeFile(profileOutput, renderChronicleRetrievalProfileModule(result as ChronicleRetrievalProfileV2), "utf8");
  process.stdout.write(`${profileOutput}\n`);
} else {
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, `${JSON.stringify(result, null, 2)}\n`, "utf8");
  process.stdout.write(`${output}\n`);
}
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  await main();
}
