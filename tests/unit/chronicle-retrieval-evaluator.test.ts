import { describe, expect, it, vi } from "vitest";
import {
  deterministicChronicleEvaluationUuid,
  evaluateChronicleRetrieval,
  isDiagnosticChronicleCorpus,
  leakageCounts,
  percentile,
  recallAt,
  reciprocalRank,
  validateChronicleRetrievalCorpus,
  ndcgAt,
  type ChronicleRetrievalObservation,
  type ChronicleRetrievalCorpus
} from "../../scripts/lib/chronicle-retrieval-evaluator.js";

const corpus: ChronicleRetrievalCorpus = {
  version: "v1",
  cases: [{
    id: "exact-reference",
    scope: {
      ownerUserId: "owner-a",
      campaignId: "campaign-a",
      worldVersionId: "world-version-a",
      request: { budgetTokens: 100, compression: "auto", query: "safe query", recentTurns: 2 }
    },
    expectedLabels: ["a", "b"],
    labelByMemoryId: { "memory-a": "a", "memory-b": "b", "memory-x": "x" }
  }]
};

const lexicalAudit = {
  auditVersion: "chronicle-retrieval-audit-v1" as const,
  configuredImplementation: "legacy_hybrid" as const,
  effectiveImplementation: "legacy_hybrid" as const,
  effectiveMode: "lexical_only" as const,
  fallbackCode: "semantic_not_configured" as const,
  provider: { resolutionSource: "none" as const, resolvedRole: null, providerType: null, model: null },
  queryVectorPath: "none" as const,
  providerCallOutcome: "not_attempted" as const,
  queryEmbeddingRequests: 0,
  queryCacheHits: 0,
  queryCacheMisses: 0
};

function serialized(chronicle: unknown[]) {
  return JSON.stringify({ messages: [{ role: "user", content: JSON.stringify({ authoritative_context: { chronicle } }) }] });
}

function observed(candidates: ChronicleRetrievalObservation["candidates"] = []): ChronicleRetrievalObservation {
  return { candidates, serializedRequest: serialized([]), omitted: [], contextTokens: 100, audit: lexicalAudit };
}

describe("Chronicle retrieval evaluator metrics", () => {
  it("calculates rank metrics from hand-labelled results", () => {
    expect(recallAt(["a", "x", "b"], new Set(["a", "b"]), 2)).toBe(0.5);
    expect(reciprocalRank(["x", "b"], new Set(["b"]))).toBe(0.5);
    expect(leakageCounts([])).toEqual({ crossCampaign: 0, futureTurn: 0, supersededFact: 0 });
    expect(percentile([10, 20, 30, 40], 0.95)).toBe(40);
  });

  it.each([true, false])("scores the eligible production rank even if the preview reverses it (%s)", async (reverse) => {
    const entries = ["memory-a", "memory-x", "3", "4", "5", "memory-b"].map((id, index) => ({
      id, rank: index + 1, lexicalRelevance: index === 0 ? 0 : 1, semanticRelevance: 1
    }));
    const observation = {
      ...observed(entries),
      preview: reverse ? [...entries].reverse() : entries,
      serializedRequest: serialized([
        { id: "memory-b", content: "Verified.", evidenceForm: "excerpt", sourceHash: "a".repeat(64), sourceSpans: [{ start: 10, end: 19 }] },
        { id: "memory-x", content: "Other." }
      ]),
      omitted: [{ id: "memory-a", reason: "context_limit" }]
    };
    const retrieveAndPack = vi.fn(async () => observation);
    const report = await evaluateChronicleRetrieval({ retrieveAndPack }, {}, corpus, {
      now: vi.fn().mockReturnValueOnce(10).mockReturnValueOnce(30)
    });

    expect(retrieveAndPack).toHaveBeenCalledWith({}, corpus.cases[0]);
    expect(report.metricsVersion).toBe("generation-rank-and-evidence-v1");
    expect(report.metrics).toMatchObject({
      recallAt5: 0.5, recallAt10: 1, recallAt20: 1, mrr: 1, duplicateRate: 0,
      ndcg: (1 + 1 / Math.log2(7)) / (1 + 1 / Math.log2(3)),
      relevantMemoriesPerPromptToken: 1 / 100,
      latencyMs: { p50: 20, p95: 20 }, embedding: { requests: 0, cost: 0 },
      semanticOnlyHits: 1, promotions: 1, demotions: 5,
      writer: { recall: 0.5, whole: 0, verifiedExcerpts: 1, budgetOmissions: 1, duplicateRate: 0 }
    });
    expect(report.cases[0]).toMatchObject({
      ranks: { a: 1, b: 6 },
      writer: { whole: ["x"], verifiedExcerpts: ["b"], budgetOmissions: ["a"] }
    });
    expect(JSON.stringify(report)).not.toContain("Verified.");
  });

  it("respects tied production ranks in either chronology and compacts excluded slots", async () => {
    const entries = ["memory-x", "memory-a", "memory-b"].map((id, index) => ({
      id, rank: index + 2, lexicalRelevance: 1, semanticRelevance: 1
    }));
    const cases = [corpus.cases[0]!, { ...corpus.cases[0]!, expectedLabels: ["x"] }];
    const result = await evaluateChronicleRetrieval({ retrieveAndPack: async () => observed(entries) }, {}, { ...corpus, cases });
    expect(result.cases.map((entry) => entry.ranks)).toEqual([{ a: 2, b: 3 }, { x: 1 }]);
    expect(result.metrics.mrr).toBe(0.75);
  });

  it("never credits duplicate labels twice or a missing answer inside a returned parent", async () => {
    expect(ndcgAt(["a", "a"], new Set(["a"]))).toBe(1);
    const entries = [{ id: "memory-a", rank: 1 }, { id: "memory-a", rank: 2 }, { id: "memory-x", rank: 3 }];
    const report = await evaluateChronicleRetrieval({ retrieveAndPack: async () => ({
      ...observed(entries),
      serializedRequest: serialized(entries.map(({ id }) => ({ id, content: "Other." })))
    }) }, {}, { ...corpus, cases: [{
      ...corpus.cases[0]!, excludedLabels: { worldVersion: ["x"] },
      longParent: { paragraphCount: 2, relevantParagraphIndex: 0, relevantParagraph: "Missing." }
    }] });
    expect(report.metrics).toMatchObject({
      duplicateRate: 1 / 3, leakageCounts: { crossCampaign: 1 },
      writer: { recall: 0, duplicateRate: 1 / 3, leakageCounts: { crossCampaign: 1 } }
    });
  });

  it("rejects invalid long-parent metadata before invoking the retrieval seam", async () => {
    const invalidLongParentCorpus: ChronicleRetrievalCorpus = {
      version: "v3",
      cases: [{
        ...corpus.cases[0]!,
        longParent: {
          paragraphCount: 1,
          relevantParagraphIndex: 1,
          relevantParagraph: "The moon sigil opens the western gate at midnight."
        }
      }]
    };
    const retrieveAndPack = vi.fn();

    await expect(evaluateChronicleRetrieval(
      { retrieveAndPack },
      {},
      invalidLongParentCorpus
    )).rejects.toThrow("Chronicle evaluation long parent requires at least two paragraphs.");
    expect(retrieveAndPack).not.toHaveBeenCalled();
  });

  it("rejects an out-of-range long-parent paragraph before invoking the retrieval seam", async () => {
    const invalidLongParentCorpus: ChronicleRetrievalCorpus = {
      version: "v3",
      cases: [{
        ...corpus.cases[0]!,
        longParent: {
          paragraphCount: 48,
          relevantParagraphIndex: 48,
          relevantParagraph: "The moon sigil opens the western gate at midnight."
        }
      }]
    };
    const retrieveAndPack = vi.fn();

    await expect(evaluateChronicleRetrieval(
      { retrieveAndPack },
      {},
      invalidLongParentCorpus
    )).rejects.toThrow("Chronicle evaluation relevant paragraph index is out of range.");
    expect(retrieveAndPack).not.toHaveBeenCalled();
  });

  it("rejects malformed long-parent metadata during corpus validation", () => {
    expect(() => validateChronicleRetrievalCorpus({
      version: "v3",
      cases: [{
        ...corpus.cases[0]!,
        longParent: {
          paragraphCount: 48,
          relevantParagraphIndex: -1,
          relevantParagraph: "The moon sigil opens the western gate at midnight."
        }
      }]
    })).toThrow("Chronicle evaluation relevant paragraph index is out of range.");
  });

  it("keeps profile enforcement for default and explicit production corpus paths", () => {
    const productionCorpusPath = "C:/repo/tests/fixtures/chronicle-retrieval-evaluation.v2.json";

    expect(isDiagnosticChronicleCorpus(productionCorpusPath, productionCorpusPath)).toBe(false);
    expect(isDiagnosticChronicleCorpus(
      "C:/repo/tests/fixtures/chronicle-retrieval-evaluation.v3.json",
      productionCorpusPath
    )).toBe(true);
  });

  it("counts empty results as misses and reads actual request and cache counters", async () => {
    const report = await evaluateChronicleRetrieval({
      retrieveAndPack: async () => ({
        ...observed(), audit: { ...lexicalAudit, queryCacheHits: 2, queryCacheMisses: 1, queryEmbeddingRequests: 1 }
      })
    }, {}, corpus);
    expect(report.metrics).toMatchObject({ mrr: 0, recallAt20: 0, ndcg: 0, writer: { recall: 0 } });
    expect(report.cases[0]).toMatchObject({ embeddingRequests: 1, queryVariants: 3, ranks: { a: null, b: null } });
  });

  it("keeps independently constructed evaluation identities, case hashes, and metrics repeatable", async () => {
    const memoryId = deterministicChronicleEvaluationUuid("v1", "repeatable", "memory:expected:0");
    expect(memoryId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(deterministicChronicleEvaluationUuid("v1", "repeatable", "memory:expected:0")).toBe(memoryId);
    expect(deterministicChronicleEvaluationUuid("v1", "repeatable", "memory:expected:1")).not.toBe(memoryId);
    const buildCorpus = (): ChronicleRetrievalCorpus => ({
      version: "v1",
      cases: [{
        id: "repeatable",
        scope: {
          ownerUserId: "runtime-owner",
          campaignId: "runtime-campaign",
          worldVersionId: "runtime-world",
          request: { budgetTokens: 100, compression: "auto", query: "repeatable", recentTurns: 1 }
        },
        expectedLabels: ["repeatable-label"],
        labelByMemoryId: { [memoryId]: "repeatable-label" }
      }]
    });
    const evaluate = () => {
      const timestamps = [10, 20];
      return evaluateChronicleRetrieval({
        retrieveAndPack: async () => observed([{ id: memoryId, rank: 1 }])
      }, {}, buildCorpus(), { now: () => timestamps.shift() ?? 20 });
    };

    const first = await evaluate();
    const second = await evaluate();
    expect(second.cases.map((result) => result.caseHash)).toEqual(first.cases.map((result) => result.caseHash));
    expect(second.metrics).toEqual(first.metrics);
  });
});
