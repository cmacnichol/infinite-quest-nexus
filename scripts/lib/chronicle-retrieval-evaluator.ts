import { createHash } from "node:crypto";
import type { MemoryGenerationContextPreviewScope } from "../../packages/application/src/memory/index.js";
import type { ChronicleProductionRankFusionProfile } from "../../packages/domain/src/chronicle-rank-fusion.js";
import type { ChronicleRetrievalAudit } from "../../packages/contracts/src/index.js";
import type { DatabaseClient } from "../../packages/database/src/pool.js";

export const CHRONICLE_METRICS_VERSION = "generation-rank-and-evidence-v1" as const;

type RankedEntry = Readonly<{
  id: string;
  rank: number;
  lexicalRelevance?: number;
  semanticRelevance?: number;
}>;

export type ChronicleRetrievalObservation = Readonly<{
  candidates: readonly RankedEntry[];
  serializedRequest: string;
  omitted: readonly Readonly<{ id: string; reason: string }>[];
  contextTokens: number;
  audit: ChronicleRetrievalAudit;
}>;

export type ChronicleRetrievalApplication = Readonly<{
  retrieveAndPack(database: DatabaseClient, fixture: ChronicleRetrievalCase): Promise<ChronicleRetrievalObservation>;
}>;

export type ChronicleLongParentFixture = Readonly<{
  paragraphCount: number;
  relevantParagraphIndex: number;
  relevantParagraph: string;
}>;

export type ChronicleRetrievalCase = Readonly<{
  id: string;
  scope: MemoryGenerationContextPreviewScope;
  expectedLabels: readonly string[];
  labelByMemoryId: Readonly<Record<string, string>>;
  longParent?: ChronicleLongParentFixture;
  forbiddenLabels?: Readonly<{
    crossCampaign?: readonly string[];
    futureTurn?: readonly string[];
    supersededFact?: readonly string[];
  }>;
  excludedLabels?: Readonly<Record<string, readonly string[]>>;
  /**
   * In-scope, authorized, but irrelevant memories that compete for the same prompt slots.
   * Without enough of them every grid candidate scores a perfect recall and the profile
   * choice collapses onto tie-breakers instead of retrieval quality.
   */
  distractorCount?: number;
}>;

export type ChronicleRetrievalCorpus = Readonly<{
  version: string;
  cases: readonly ChronicleRetrievalCase[];
}>;

export type ChronicleEvaluationCaseResult = Readonly<{
  id: string;
  caseHash: string;
  expectedLabels: readonly string[];
  retrievedLabels: readonly string[];
  ranks: Readonly<Record<string, number | null>>;
  writer: Readonly<{
    whole: readonly string[];
    verifiedExcerpts: readonly string[];
    budgetOmissions: readonly string[];
    relevant: readonly string[];
    leakage: ReturnType<typeof emptyLeakage>;
  }>;
  promptTokens: number;
  latencyMs: number;
  embeddingRequests: number;
  embeddingCost: number;
  queryVariants: number;
  semanticOnlyHits: number;
  promotions: number;
  demotions: number;
  leakage: Readonly<{ crossCampaign: number; futureTurn: number; supersededFact: number }>;
}>;

export type ChronicleEvaluationMetrics = Readonly<{
  recallAt5: number;
  recallAt10: number;
  recallAt20: number;
  mrr: number;
  ndcg: number;
  duplicateRate: number;
  writer: Readonly<{
    recall: number;
    whole: number;
    verifiedExcerpts: number;
    budgetOmissions: number;
    duplicateRate: number;
    leakageCounts: ReturnType<typeof emptyLeakage>;
  }>;
  relevantMemoriesPerPromptToken: number;
  leakageCounts: Readonly<{ crossCampaign: number; futureTurn: number; supersededFact: number }>;
  latencyMs: Readonly<{ p50: number; p95: number }>;
  embedding: Readonly<{ requests: number; cost: number }>;
  semanticOnlyHits: number;
  promotions: number;
  demotions: number;
}>;

export type ChronicleEvaluationReport = Readonly<{
  metricsVersion: typeof CHRONICLE_METRICS_VERSION;
  corpusVersion: string;
  corpusHash: string;
  implementation: string;
  cases: readonly ChronicleEvaluationCaseResult[];
  metrics: ChronicleEvaluationMetrics;
}>;

export type ChronicleRetrievalEvaluationOptions = Readonly<{
  implementation?: string;
  now?: () => number;
  corpusHash?: string;
}>;

export type ChronicleRetrievalProfileParameters = Readonly<{
  rrfK: number;
  entityExpandedVariantWeight: number;
  sceneVariantWeight: number;
  openThreadVariantWeight: number;
  lexicalEntityWeight: number;
  recencyChronologyWeight: number;
  candidateLimit: number;
}>;

export type ChronicleCalibrationCandidate = Readonly<{
  profile: ChronicleRetrievalProfileParameters;
  metrics: ChronicleEvaluationMetrics;
}>;

export type ChronicleRetrievalProfileV2 = ChronicleProductionRankFusionProfile & Readonly<{
  version: "chronicle-retrieval-profile-v2";
  metricsVersion: typeof CHRONICLE_METRICS_VERSION;
  corpusHash: string;
  metrics: ChronicleEvaluationMetrics;
  generatedAt: string;
}>;

const RRF_K_GRID = [20, 40, 60] as const;
const QUERY_VARIANT_WEIGHT_GRID = Object.freeze([
  Object.freeze({ entityExpanded: 1, scene: 1, openThread: 1 }),
  Object.freeze({ entityExpanded: 0.5, scene: 1, openThread: 1 }),
  Object.freeze({ entityExpanded: 0.75, scene: 1, openThread: 1 }),
  Object.freeze({ entityExpanded: 1, scene: 0.5, openThread: 1 }),
  Object.freeze({ entityExpanded: 1, scene: 0.75, openThread: 1 }),
  Object.freeze({ entityExpanded: 1, scene: 1, openThread: 0.5 }),
  Object.freeze({ entityExpanded: 1, scene: 1, openThread: 0.75 })
]);
const LEXICAL_ENTITY_WEIGHT_GRID = [0.75, 1, 1.25] as const;
const RECENCY_CHRONOLOGY_WEIGHT_GRID = [0.25, 0.5, 0.75] as const;
const CANDIDATE_LIMIT_GRID = [16, 32, 64] as const;

export const CHRONICLE_RETRIEVAL_CALIBRATION_GRID: readonly ChronicleRetrievalProfileParameters[] = Object.freeze(
  RRF_K_GRID.flatMap((rrfK) => QUERY_VARIANT_WEIGHT_GRID.flatMap((variantWeights) => (
    LEXICAL_ENTITY_WEIGHT_GRID.flatMap((lexicalEntityWeight) => RECENCY_CHRONOLOGY_WEIGHT_GRID.flatMap(
      (recencyChronologyWeight) => CANDIDATE_LIMIT_GRID.map((candidateLimit) => Object.freeze({
        rrfK,
        entityExpandedVariantWeight: variantWeights.entityExpanded,
        sceneVariantWeight: variantWeights.scene,
        openThreadVariantWeight: variantWeights.openThread,
        lexicalEntityWeight,
        recencyChronologyWeight,
        candidateLimit
      }))
    ))
  )))
);

type LeakCategory = keyof ReturnType<typeof emptyLeakage>;

function emptyLeakage() {
  return { crossCampaign: 0, futureTurn: 0, supersededFact: 0 };
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function deterministicChronicleEvaluationUuid(
  corpusVersion: string,
  caseId: string,
  role: string,
): string {
  const digest = hash({ corpusVersion, caseId, role });
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function validateLongParentFixture(fixture: ChronicleLongParentFixture): void {
  if (!Number.isSafeInteger(fixture.paragraphCount) || fixture.paragraphCount < 2) {
    throw new Error("Chronicle evaluation long parent requires at least two paragraphs.");
  }
  if (!Number.isSafeInteger(fixture.relevantParagraphIndex)
    || fixture.relevantParagraphIndex < 0
    || fixture.relevantParagraphIndex >= fixture.paragraphCount) {
    throw new Error("Chronicle evaluation relevant paragraph index is out of range.");
  }
}

export function validateChronicleRetrievalCorpus(corpus: ChronicleRetrievalCorpus): void {
  for (const fixture of corpus.cases) {
    if (fixture.longParent) validateLongParentFixture(fixture.longParent);
  }
}

export function isDiagnosticChronicleCorpus(corpusPath: string, productionCorpusPath: string): boolean {
  return corpusPath !== productionCorpusPath;
}

function average(values: readonly number[]): number {
  return values.length === 0 ? 0 : values.reduce((sum, value) => sum + value, 0) / values.length;
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function serializedProfile(profile: ChronicleRetrievalProfileParameters): string {
  return JSON.stringify(profile);
}

export function chronicleProductionRankFusionProfile(
  parameters: ChronicleRetrievalProfileParameters,
): ChronicleProductionRankFusionProfile {
  return Object.freeze({
    rrfK: parameters.rrfK,
    weights: Object.freeze({
      signals: Object.freeze({
        semantic: 1,
        full_text: parameters.lexicalEntityWeight,
        entity: parameters.lexicalEntityWeight,
        recency: parameters.recencyChronologyWeight,
        chronology: parameters.recencyChronologyWeight,
        importance: 1,
        kind: 1,
        temporal: 1
      }),
      variants: Object.freeze({
        action: 1,
        entity_expanded: parameters.entityExpandedVariantWeight,
        scene: parameters.sceneVariantWeight,
        open_thread: parameters.openThreadVariantWeight
      })
    }),
    candidateLimits: Object.freeze({ perSignal: parameters.candidateLimit }),
    diversityPolicy: Object.freeze({
      maximumParents: 16,
      maximumParentsPerTurn: 2,
      includeAdjacentNarration: true,
      semanticSimilarityPenalty: 4,
      kindDiversityBonus: 1,
      entityDiversityBonus: 0.5
    })
  });
}

function productionProfile(
  corpusHash: string,
  candidate: ChronicleCalibrationCandidate,
  generatedAt: string,
): ChronicleRetrievalProfileV2 {
  if (!/^[a-f0-9]{64}$/u.test(corpusHash)) {
    throw new Error("Chronicle retrieval corpus hash must be a lowercase SHA-256 digest.");
  }
  if (!Number.isFinite(Date.parse(generatedAt))) {
    throw new Error("Chronicle retrieval profile generation timestamp must be an ISO date.");
  }
  return Object.freeze({
    version: "chronicle-retrieval-profile-v2",
    metricsVersion: CHRONICLE_METRICS_VERSION,
    corpusHash,
    ...chronicleProductionRankFusionProfile(candidate.profile),
    metrics: candidate.metrics,
    generatedAt
  });
}

export function chronicleRetrievalCorpusHash(corpus: ChronicleRetrievalCorpus): string {
  return hash(corpus);
}

export function chronicleProfilePassesGates(
  candidate: ChronicleEvaluationMetrics,
  legacy: ChronicleEvaluationMetrics,
): boolean {
  const leakage = candidate.leakageCounts;
  const maximumP95 = Math.max(legacy.latencyMs.p95 * 1.2, legacy.latencyMs.p95 + 25);
  return leakage.crossCampaign === 0
    && leakage.futureTurn === 0
    && leakage.supersededFact === 0
    && Object.values(candidate.writer.leakageCounts).every((count) => count === 0)
    && candidate.writer.duplicateRate <= legacy.writer.duplicateRate
    && candidate.recallAt10 >= legacy.recallAt10
    && candidate.ndcg >= legacy.ndcg
    && candidate.duplicateRate <= legacy.duplicateRate
    && candidate.latencyMs.p95 <= maximumP95;
}

/**
 * Selection keys must be reproducible from the corpus alone. Wall-clock latency and
 * embedding request counts are deliberately excluded: p95 is measurement noise and the
 * request count depends on how warm the query cache happened to be when a candidate ran,
 * so including either made calibration pick a different profile on every run. Both remain
 * recorded as diagnostics, and p95 is still enforced as a gate by chronicleProfilePassesGates.
 */
function compareCalibrationCandidates(
  left: ChronicleCalibrationCandidate,
  right: ChronicleCalibrationCandidate,
): number {
  return right.metrics.recallAt10 - left.metrics.recallAt10
    || right.metrics.ndcg - left.metrics.ndcg
    || right.metrics.mrr - left.metrics.mrr
    || right.metrics.recallAt5 - left.metrics.recallAt5
    || right.metrics.recallAt20 - left.metrics.recallAt20
    || right.metrics.relevantMemoriesPerPromptToken - left.metrics.relevantMemoriesPerPromptToken
    || left.metrics.duplicateRate - right.metrics.duplicateRate
    || compareText(serializedProfile(left.profile), serializedProfile(right.profile));
}

export function selectChronicleRetrievalProfile(input: Readonly<{
  corpusHash: string;
  baselineMetrics: ChronicleEvaluationMetrics;
  candidates: readonly ChronicleCalibrationCandidate[];
  generatedAt: string;
}>): ChronicleRetrievalProfileV2 {
  const selected = input.candidates
    .filter((candidate) => chronicleProfilePassesGates(candidate.metrics, input.baselineMetrics))
    .sort(compareCalibrationCandidates)[0];
  if (!selected) {
    throw new Error("No Chronicle retrieval profile satisfied every calibration gate.");
  }
  return productionProfile(input.corpusHash, selected, input.generatedAt);
}

export async function calibrateChronicleRetrievalProfile(input: Readonly<{
  corpusHash: string;
  baselineMetrics: ChronicleEvaluationMetrics;
  generatedAt?: string;
  evaluate(profile: ChronicleRetrievalProfileParameters): Promise<ChronicleEvaluationMetrics | null>;
}>): Promise<ChronicleRetrievalProfileV2> {
  const candidates: ChronicleCalibrationCandidate[] = [];
  for (const profile of CHRONICLE_RETRIEVAL_CALIBRATION_GRID) {
    const metrics = await input.evaluate(profile);
    if (metrics) candidates.push({ profile, metrics });
  }
  return selectChronicleRetrievalProfile({
    corpusHash: input.corpusHash,
    baselineMetrics: input.baselineMetrics,
    candidates,
    generatedAt: input.generatedAt ?? new Date().toISOString()
  });
}

export function renderChronicleRetrievalProfileModule(profile: ChronicleRetrievalProfileV2): string {
  return `// Generated by pnpm evaluate:chronicle -- --calibrate. Do not edit by hand.\n`
    + `export const CHRONICLE_RETRIEVAL_PROFILE_V2 = Object.freeze(${JSON.stringify(profile, null, 2)} as const);\n`;
}

// Parse the final provider body. Preview, candidate text and planner selections
// are not evidence that a label or its answer reached the writer.
export function readWriterAuthority(serializedRequest: string) {
  const body = JSON.parse(serializedRequest) as { messages: { role: string; content: string }[] };
  const user = body.messages.find((message) => message.role === "user");
  if (!user) throw new Error("Missing Story writer input.");
  const { authoritative_context: authority } = JSON.parse(user.content);
  if (!Array.isArray(authority?.chronicle)) throw new Error("Missing Story writer Chronicle.");
  return authority as {
    storyLedger?: { entries: Array<{ turnNumber: number; direction: string }> };
    chronicle: Array<{
      id: string; ordinal: number; content?: string; acceptedNarration?: string; intent?: string; contentRole?: string;
      evidenceForm?: "excerpt"; sourceHash?: string; sourceSpans?: unknown[]
    }>;
  };
}

export function recallAt(rankedLabels: readonly string[], relevantLabels: ReadonlySet<string>, limit: number): number {
  if (relevantLabels.size === 0) return 1;
  const found = new Set(rankedLabels.slice(0, limit).filter((label) => relevantLabels.has(label)));
  return found.size / relevantLabels.size;
}

export function reciprocalRank(rankedLabels: readonly string[], relevantLabels: ReadonlySet<string>): number {
  const rank = rankedLabels.findIndex((label) => relevantLabels.has(label));
  return rank === -1 ? 0 : 1 / (rank + 1);
}

export function ndcgAt(rankedLabels: readonly string[], relevantLabels: ReadonlySet<string>, limit = 20): number {
  if (relevantLabels.size === 0) return 1;
  const remaining = new Set(relevantLabels);
  const actual = rankedLabels.slice(0, limit).reduce((sum, label, index) => (
    sum + (remaining.delete(label) ? 1 / Math.log2(index + 2) : 0)
  ), 0);
  const ideal = [...relevantLabels].slice(0, limit).reduce((sum, _label, index) => sum + 1 / Math.log2(index + 2), 0);
  return ideal === 0 ? 0 : actual / ideal;
}

export function percentile(values: readonly number[], fraction: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * fraction) - 1))]!;
}

export function leakageCounts(results: readonly Pick<ChronicleEvaluationCaseResult, "leakage">[]) {
  return results.reduce((total, result) => ({
    crossCampaign: total.crossCampaign + result.leakage.crossCampaign,
    futureTurn: total.futureTurn + result.leakage.futureTurn,
    supersededFact: total.supersededFact + result.leakage.supersededFact
  }), emptyLeakage());
}

function caseLeakage(retrievedLabels: readonly string[], fixture: ChronicleRetrievalCase) {
  const forbidden = fixture.forbiddenLabels ?? {};
  const result = emptyLeakage();
  for (const category of Object.keys(result) as LeakCategory[]) {
    const labels = new Set(forbidden[category] ?? []);
    if (category === "crossCampaign") {
      for (const label of Object.values(fixture.excludedLabels ?? {}).flat()) labels.add(label);
    }
    result[category] = retrievedLabels.filter((label) => labels.has(label)).length;
  }
  return result;
}

function rankLabels(retrievedLabels: readonly string[], expectedLabels: readonly string[]) {
  return Object.fromEntries(expectedLabels.map((label) => {
    const index = retrievedLabels.indexOf(label);
    return [label, index === -1 ? null : index + 1];
  }));
}

function orderedRanks(entries: readonly RankedEntry[], score: (entry: RankedEntry) => number): ReadonlyMap<string, number> {
  return new Map(entries
    .map((entry, index) => ({ entry, index, score: score(entry) }))
    .sort((left, right) => right.score - left.score || left.index - right.index)
    .map(({ entry }, index) => [entry.id, index + 1]));
}

function rankingMovements(entries: readonly RankedEntry[]) {
  const lexicalRanks = orderedRanks(entries, (entry) => Number(entry.lexicalRelevance ?? 0));
  const selectedRanks = orderedRanks(entries, (entry) => -entry.rank);
  return entries.reduce((totals, entry) => {
    const lexicalRank = lexicalRanks.get(entry.id)!;
    const selectedRank = selectedRanks.get(entry.id)!;
    if (selectedRank < lexicalRank) totals.promotions += 1;
    if (selectedRank > lexicalRank) totals.demotions += 1;
    return totals;
  }, { promotions: 0, demotions: 0 });
}

export async function evaluateChronicleRetrieval(
  application: ChronicleRetrievalApplication,
  database: unknown,
  corpus: ChronicleRetrievalCorpus,
  options: ChronicleRetrievalEvaluationOptions = {},
): Promise<ChronicleEvaluationReport> {
  validateChronicleRetrievalCorpus(corpus);
  const now = options.now ?? Date.now;
  const cases: ChronicleEvaluationCaseResult[] = [];
  for (const fixture of corpus.cases) {
    const startedAt = now();
    const observation = await application.retrieveAndPack(database as DatabaseClient, fixture);
    const latencyMs = Math.max(0, now() - startedAt);
    const entries = [...observation.candidates].sort((a, b) => a.rank - b.rank);
    const labelOf = (id: string) => fixture.labelByMemoryId[id] ?? "hash:" + hash(id).slice(0, 16);
    const retrievedLabels = entries.map(({ id }) => labelOf(id));
    const records = readWriterAuthority(observation.serializedRequest).chronicle;
    const whole: string[] = [];
    const verifiedExcerpts: string[] = [];
    const relevant = new Set<string>();
    for (const record of records) {
      const label = labelOf(record.id);
      const content = record.acceptedNarration ?? record.content ?? "";
      if (record.evidenceForm === "excerpt") {
        if (!record.sourceHash || !record.sourceSpans?.length) throw new Error("Unverified Story excerpt.");
        verifiedExcerpts.push(label);
      } else {
        whole.push(label);
      }
      if (fixture.expectedLabels.includes(label) && content && (!fixture.longParent
        || content.includes(fixture.longParent.relevantParagraph))) relevant.add(label);
    }
    const ids = new Set(entries.map((entry) => entry.id));
    const budgetOmissions = observation.omitted
      .filter(({ id, reason }) => ids.has(id) && (reason === "context_limit" || reason === "request_limit"))
      .map(({ id }) => labelOf(id));
    const { audit } = observation;
    const semanticOnlyHits = entries.filter((entry) => (
      Number(entry.semanticRelevance ?? 0) > 0 && Number(entry.lexicalRelevance ?? 0) <= 0
    )).length;
    const movements = rankingMovements(entries);
    cases.push({
      id: fixture.id,
      caseHash: hash({ id: fixture.id, expectedLabels: fixture.expectedLabels, labelByMemoryId: fixture.labelByMemoryId }),
      expectedLabels: fixture.expectedLabels,
      retrievedLabels,
      ranks: rankLabels(retrievedLabels, fixture.expectedLabels),
      writer: {
        whole, verifiedExcerpts, budgetOmissions, relevant: [...relevant],
        leakage: caseLeakage([...whole, ...verifiedExcerpts], fixture)
      },
      promptTokens: observation.contextTokens,
      latencyMs,
      embeddingRequests: audit.queryEmbeddingRequests,
      embeddingCost: 0,
      queryVariants: audit.queryCacheHits + audit.queryCacheMisses,
      semanticOnlyHits,
      promotions: movements.promotions,
      demotions: movements.demotions,
      leakage: caseLeakage(retrievedLabels, fixture)
    });
  }

  const expectedSets = cases.map((result) => new Set(result.expectedLabels));
  const retrievedTotal = cases.reduce((sum, result) => sum + result.retrievedLabels.length, 0);
  const duplicateTotal = cases.reduce((sum, result) => sum + result.retrievedLabels.length - new Set(result.retrievedLabels).size, 0);
  const relevantSelected = cases.reduce((sum, result) => sum + result.writer.relevant.length, 0);
  const writerLabels = cases.map(({ writer }) => [...writer.whole, ...writer.verifiedExcerpts]);
  const writerCount = writerLabels.reduce((count, labels) => count + labels.length, 0);
  const writerDuplicates = writerLabels.reduce((count, labels) => count + labels.length - new Set(labels).size, 0);
  const countRelevant = (key: "whole" | "verifiedExcerpts" | "budgetOmissions") => cases.reduce((sum, result) => {
    const expected = key === "budgetOmissions" ? result.expectedLabels : result.writer.relevant;
    return sum + expected.filter((label) => result.writer[key].includes(label)).length;
  }, 0);
  const promptTokens = cases.reduce((sum, result) => sum + result.promptTokens, 0);
  return {
    metricsVersion: CHRONICLE_METRICS_VERSION,
    corpusVersion: corpus.version,
    corpusHash: options.corpusHash ?? chronicleRetrievalCorpusHash(corpus),
    implementation: options.implementation ?? "legacy_hybrid",
    cases,
    metrics: {
      recallAt5: average(cases.map((result, index) => recallAt(result.retrievedLabels, expectedSets[index]!, 5))),
      recallAt10: average(cases.map((result, index) => recallAt(result.retrievedLabels, expectedSets[index]!, 10))),
      recallAt20: average(cases.map((result, index) => recallAt(result.retrievedLabels, expectedSets[index]!, 20))),
      mrr: average(cases.map((result, index) => reciprocalRank(result.retrievedLabels, expectedSets[index]!))),
      ndcg: average(cases.map((result, index) => ndcgAt(result.retrievedLabels, expectedSets[index]!))),
      duplicateRate: retrievedTotal === 0 ? 0 : duplicateTotal / retrievedTotal,
      writer: {
        recall: average(cases.map((result, index) => recallAt(result.writer.relevant, expectedSets[index]!, Infinity))),
        whole: countRelevant("whole"), verifiedExcerpts: countRelevant("verifiedExcerpts"),
        budgetOmissions: countRelevant("budgetOmissions"),
        duplicateRate: writerCount === 0 ? 0 : writerDuplicates / writerCount,
        leakageCounts: leakageCounts(cases.map((result) => result.writer))
      },
      relevantMemoriesPerPromptToken: promptTokens === 0 ? 0 : relevantSelected / promptTokens,
      leakageCounts: leakageCounts(cases),
      latencyMs: { p50: percentile(cases.map((result) => result.latencyMs), 0.5), p95: percentile(cases.map((result) => result.latencyMs), 0.95) },
      embedding: {
        requests: cases.reduce((sum, result) => sum + result.embeddingRequests, 0),
        cost: cases.reduce((sum, result) => sum + result.embeddingCost, 0)
      },
      semanticOnlyHits: cases.reduce((sum, result) => sum + result.semanticOnlyHits, 0),
      promotions: cases.reduce((sum, result) => sum + result.promotions, 0),
      demotions: cases.reduce((sum, result) => sum + result.demotions, 0)
    }
  };
}
