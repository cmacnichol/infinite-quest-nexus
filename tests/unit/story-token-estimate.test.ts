import { describe, expect, it } from "vitest";
import { estimateStoryTokens } from "../../packages/story-engine/src/token-estimate.js";
import { createRecordListCounter } from "../../packages/story-engine/src/serialized-record-list.js";
import { seededRandom } from "../helpers/seeded-random.js";
import { summarizeStoryTokenEstimates, pairStoryTokenUsage } from "../../scripts/lib/story-token-estimates.js";
import { sha256 } from "../../packages/domain/src/text.js";
import { estimatedInputSafetyAllowanceTokens, serializeProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { planContext } from "../../packages/story-engine/src/context-budget.js";
import samples from "../fixtures/history-coverage/story-token-observations.json" with { type: "json" };

describe("story token estimation", () => {
  it.each([
    ["ASCII prose", "one two", 3],
    ["punctuation-heavy JSON", "{\"a\":1}", 6],
    ["ASCII whitespace", "   \n\t", 2],
    ["CJK text", "雪山", 6],
    ["emoji", "🧭", 4],
    ["mixed content", "A雪🧭B", 9]
  ])("returns the documented deterministic estimate for %s", (_name, text, expected) => {
    const estimate = estimateStoryTokens(text);

    expect(estimate).toBe(expected);
    expect(estimate).toBe(estimateStoryTokens(text));
    expect(Number.isInteger(estimate)).toBe(true);
    expect(estimate).toBeGreaterThanOrEqual(0);
  });
});

describe("counting a serialized record list", () => {
  const random = seededRandom(20_261_226);
  const pieces = ["word", "it's", "a-b", "_x9", " ", "\n", "\t", "  ", ",", ".", "{\"a\":1}", "\\\"", "é", "雪山", "🧭", "\u00a0", "—", "I", "7"];
  const randomText = (length: number) => Array.from({ length }, () => random.pick(pieces)).join("");

  it("equals the estimate of the complete text for every selection", () => {
    for (let round = 0; round < 150; round++) {
      const before = `${randomText(random.below(12))}[`;
      const after = `]${randomText(random.below(12))}`;
      const records = Array.from({ length: 1 + random.below(9) }, () => `{${randomText(random.below(14))}}`);
      const compose = (items: readonly string[]) => before + (round % 2 ? ["{fixed}", ...items] : items).join(",") + after;
      const counter = createRecordListCounter(compose([]), compose(records), records)!;
      const selected = new Set<number>();
      for (let step = 0; step < 20; step++) {
        const index = random.below(records.length);
        const tokens = counter.add(index);
        selected.add(index);
        const text = compose(records.filter((_, position) => selected.has(position)));
        expect(tokens).toBe(estimateStoryTokens(text));
        expect(counter.text()).toBe(text);
        if (random.below(2)) {
          counter.remove(index);
          selected.delete(index);
        }
      }
    }
  });

  it("refuses a text that is not the first one with the records inserted", () => {
    expect(createRecordListCounter("[]", "[{1},{2}]", ["{1}", "{2}"])).not.toBeNull();
    expect(createRecordListCounter("[]", "[{1}, {2}]", ["{1}", "{2}"])).toBeNull();
    expect(createRecordListCounter("[]", "[{2},{1}]", ["{1}", "{2}"])).toBeNull();
    expect(createRecordListCounter("{\"n\":0,\"list\":[]}", "{\"n\":1,\"list\":[{1}]}", ["{1}"])).toBeNull();
    expect(createRecordListCounter("[]", "[{1}]", ["{1}", ""])).toBeNull();
  });
});

describe("offline story estimate calibration", () => {
  const identity = { provider: "openai_compatible", model: "fixture", operation: "writer" as const, routeHash: sha256("route") };
  const request = (id: string, input: string, split: "training" | "held-out" = "training") => {
    const wire = serializeProviderRequest({ providerType: "openai_compatible", model: identity.model, maxOutputTokens: 512,
      baseUrl: "", temperature: 0, contextWindowTokens: 8192 }, { systemPrompt: "Use JSON.", input });
    return { ...identity, physicalAttemptId: id, payloadHash: wire.payloadHash, body: wire.body, split,
      scenario: "short" as const, contextTokens: estimateStoryTokens(input) };
  };
  it("pairs one physical envelope including cached occupancy and distinguishes missing observations", () => {
    const sent = request("one", "Private fixture. ".repeat(100));
    const response = { ...identity, physicalAttemptId: "one", payloadHash: sent.payloadHash, usage: { inputTokens: 380, cachedInputTokens: 300 } };
    const measured = pairStoryTokenUsage(sent, response);
    expect(measured).toMatchObject({ estimatedInput: estimateStoryTokens(sent.body), contextTokens: sent.contextTokens,
      inputTokens: 380, cachedInputTokens: 300 });
    expect(JSON.stringify(measured)).not.toContain("Private fixture");
    expect(pairStoryTokenUsage(sent, { ...response, usage: {} })).toMatchObject({ inputTokens: null, cachedInputTokens: null });
    for (const change of [{ model: "switched" }, { provider: "different" }, { routeHash: sha256("changed") }, { operation: "reviewer" as const },
      { physicalAttemptId: "retry" }, { payloadHash: sha256("different") }, { usage: { inputTokens: 10, cachedInputTokens: 11 } }]) {
      expect(() => pairStoryTokenUsage(sent, { ...response, ...change })).toThrow();
    }
    expect(() => pairStoryTokenUsage({ ...sent, body: sent.body + " " }, response)).toThrow();
  });

  it("separates retry usage, held-out safety failures and changed routes before considering a multiplier", () => {
    const training = request("first", "A quiet shore. ".repeat(500));
    const retry = { ...training, physicalAttemptId: "retry" };
    const heldOut = request("held-out", "B124eda47".repeat(1000), "held-out");
    const reviewer = { ...training, operation: "reviewer" as const, physicalAttemptId: "review" };
    const switched = { ...heldOut, routeHash: sha256("other"), physicalAttemptId: "new-route" };
    const result = summarizeStoryTokenEstimates([
      pairStoryTokenUsage(training, { ...training, usage: { inputTokens: 1600 } }),
      pairStoryTokenUsage(retry, { ...retry, usage: { inputTokens: 1600, cachedInputTokens: 1500 } }),
      pairStoryTokenUsage(heldOut, { ...heldOut, usage: { inputTokens: 5100 } }),
      pairStoryTokenUsage(reviewer, { ...reviewer, usage: null }),
      pairStoryTokenUsage(switched, { ...switched, usage: { inputTokens: 2800 } })
    ]);
    expect(result).toHaveLength(3);
    expect(result[0]).toMatchObject({ attempts: 3, uniqueTrainingRequests: 1, uniqueHeldOutRequests: 1,
      heldOut: { underestimated: 1, exceededAllowance: 1 }, candidateHeldOut: { underestimated: 1, exceededAllowance: 1 }, eligibleForReplay: false });
    expect(result[1]).toMatchObject({ operation: "reviewer", missingUsage: 1, eligibleForReplay: false });
    expect(result[2]).toMatchObject({ routeHash: switched.routeHash, candidateMultiplier: null, eligibleForReplay: false });
    const sample = pairStoryTokenUsage(training, { ...training, usage: { inputTokens: 1600 } });
    expect(() => summarizeStoryTokenEstimates([sample, sample])).toThrow();
    expect(() => summarizeStoryTokenEstimates([sample, { ...sample, physicalAttemptId: "leak", split: "held-out" }])).toThrow();
  });

  it("rejects the fitted cut on held-out oMLX data and replays each independent admission limit", () => {
    const report = summarizeStoryTokenEstimates(samples);
    expect(report).toHaveLength(4);
    expect(report.every((group) => !group.eligibleForReplay)).toBe(true);
    const json = report.filter((group) => group.format === "json_object");
    const writer = json.find((group) => group.operation === "writer")!;
    const reviewer = json.find((group) => group.operation === "reviewer")!;
    expect(writer).toMatchObject({ candidateMultiplier: 0.86, heldOut: { exceededAllowance: 1, largestShortfall: 10_753 } });
    expect(reviewer).toMatchObject({ candidateMultiplier: 1.31, heldOut: { exceededAllowance: 1, largestShortfall: 16_076 } });

    // Replay two measured envelope sizes as a protected 4-fact base and a
    // discrete, optional expansion to 152 facts. No live estimator is changed.
    const observed = (operation: string, expanded: boolean) => samples.find((row) => row.split === "held-out"
      && row.operation === operation && row.scenario === (expanded ? "long" : "short"))!;
    const replay = (trial: boolean, writerWindow = 22_000, reviewerWindow = 45_000, campaignLimit = 12_563) => planContext({
      blocks: [true, false].map((required, ordinal) => ({ id: required ? "base" : "expansion",
        content: "", revision: observed("writer", !required).payloadHash, protected: required, priority: ordinal, ordinal })),
      contextLimit: campaignLimit,
      inputLimit: writerWindow - 16,
      additionalRequestInputLimit: reviewerWindow - 16,
      safetyAllowanceTokens: estimatedInputSafetyAllowanceTokens,
      contextSafetyAllowanceTokens: 0,
      count: Number,
      serializeContext: (selected) => String(observed("writer", selected.length > 1).contextTokens),
      serializeRequest: (selected) => String(Math.ceil(observed("writer", selected.length > 1).estimatedInput * (trial ? writer.candidateMultiplier! : 1))),
      additionalRequestTokens: (selected) => Math.ceil(observed("reviewer", selected.length > 1).estimatedInput * (trial ? reviewer.candidateMultiplier! : 1))
    });
    const baseline = replay(false);
    expect(baseline.omitted).toMatchObject([{ id: "expansion", reason: "request_limit" }]);
    const trial = replay(true);
    expect(trial.selected.map((block) => block.id)).toEqual(["base", "expansion"]);
    expect(replay(true, trial.requestTokens + trial.safetyAllowanceTokens + 15).omitted).toMatchObject([{ reason: "request_limit" }]);
    expect(replay(true, 22_000, 40_000).omitted).toMatchObject([{ reason: "request_limit" }]);
    expect(replay(true, 22_000, 45_000, 12_562).omitted).toMatchObject([{ reason: "context_limit" }]);
    expect(replay(false)).toEqual(baseline);
  });
});
