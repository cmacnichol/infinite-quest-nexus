import { describe, expect, it } from "vitest";
import {
  ContextBudgetError,
  assertOutputFeasible,
  planContext,
  type ContextBudgetBlock,
  type ContextPlanOptions
} from "../../packages/story-engine/src/context-budget.js";
import { estimateStoryTokens } from "../../packages/story-engine/src/token-estimate.js";
import { seededRandom } from "../helpers/seeded-random.js";

const stringify = (value: unknown) => JSON.stringify(value);
const count = (value: string) => value.length;

describe("context budget planning", () => {
  it("packs optional records against the review input and preserves primary request measurements", () => {
    const options = {
      blocks: [
        { id: "authority", revision: "1", content: "canon", protected: true, priority: 0, ordinal: 0 },
        { id: "history", revision: "1", content: "history", protected: false, priority: 1, ordinal: 1 }
      ],
      contextLimit: 1000, inputLimit: 100, count,
      serializeContext: () => "context", serializeRequest: () => "story",
      safetyAllowanceTokens: (tokens: number) => Math.ceil(tokens * 0.2),
      additionalRequestTokens: (blocks: readonly unknown[]) => 60 + blocks.length * 10
    };
    expect(planContext(options).selected).toHaveLength(2);
    const tight = { ...options, additionalRequestTokens: (blocks: readonly unknown[]) => 65 + blocks.length * 10 };
    const plan = planContext(tight);
    expect(plan.selected.map((block) => block.id)).toEqual(["authority"]);
    expect(plan.requestTokens).toBe(5);
    expect(plan.omitted[0]?.reason).toBe("request_limit");
    expect(() => planContext({ ...tight, inputLimit: 80 })).toThrow(/context_budget_exceeded/);
  });
  it("fails before serialization when protected context alone exceeds its ceiling", () => {
    expect(() => planContext({
      blocks: [{ id: "latest", revision: "1", content: "x".repeat(100), protected: true, priority: 0, ordinal: 1 }],
      contextLimit: 50,
      inputLimit: 1_000,
      count,
      serializeContext: stringify,
      serializeRequest: (context) => JSON.stringify({ context })
    })).toThrowError(/context_budget_exceeded/);
  });

  it("deduplicates identical revisions, rejects conflicting revisions, and packs optional records stably", () => {
    const plan = planContext({
      blocks: [
        { id: "late", revision: "1", content: "late", protected: false, priority: 1, ordinal: 2 },
        { id: "early", revision: "1", content: "early", protected: false, priority: 1, ordinal: 1 },
        { id: "protected", revision: "1", content: "rule", protected: true, priority: 99, ordinal: 0 },
        { id: "early", revision: "1", content: "early", protected: false, priority: 1, ordinal: 1 },
        { id: "oversized", revision: "1", content: "z".repeat(500), protected: false, priority: 0, ordinal: 3 }
      ],
      contextLimit: 350,
      inputLimit: 500,
      count,
      serializeContext: stringify,
      serializeRequest: (context) => JSON.stringify({ context })
    });

    expect(plan.selected.map((block) => block.id)).toEqual(["protected", "early", "late"]);
    expect(plan.omitted).toEqual([{ id: "oversized", revision: "1", reason: "context_limit" }]);

    expect(() => planContext({
      blocks: [
        { id: "same", revision: "1", content: "first", protected: false, priority: 0, ordinal: 1 },
        { id: "same", revision: "1", content: "second", protected: false, priority: 0, ordinal: 1 }
      ],
      contextLimit: 100,
      inputLimit: 100,
      count,
      serializeContext: stringify,
      serializeRequest: (context) => JSON.stringify({ context })
    })).toThrow(ContextBudgetError);
  });

  it("enforces the final request ceiling including immutable request framing once", () => {
    expect(() => planContext({
      blocks: [{ id: "latest", revision: "1", content: "ok", protected: true, priority: 0, ordinal: 1 }],
      contextLimit: 100,
      inputLimit: 20,
      safetyAllowanceTokens: 4,
      count,
      serializeContext: stringify,
      serializeRequest: (context) => JSON.stringify({ context, instructions: "immutable instruction framing" })
    })).toThrowError(/context_budget_exceeded/);
  });

  it("is order-independent for identical records and rejects conflicting duplicate metadata", () => {
    const shared = [
      { id: "b", revision: "1", content: "same", protected: false, priority: 1, ordinal: 2 },
      { id: "a", revision: "1", content: "same", protected: false, priority: 1, ordinal: 2 },
      { id: "a", revision: "1", content: "same", protected: false, priority: 1, ordinal: 2 }
    ] as const;
    const options = {
      contextLimit: 1_000,
      inputLimit: 1_000,
      count,
      serializeContext: stringify,
      serializeRequest: (context: unknown) => JSON.stringify({ context })
    };
    expect(planContext({ ...options, blocks: shared }).selected.map((block) => block.id)).toEqual(["a", "b"]);
    expect(planContext({ ...options, blocks: [...shared].reverse() }).selected.map((block) => block.id)).toEqual(["a", "b"]);
    for (const blocks of [
      [{ id: "same", revision: "1", content: "state", protected: true, priority: 0, ordinal: 1 }, { id: "same", revision: "1", content: "state", protected: false, priority: 0, ordinal: 1 }],
      [{ id: "same", revision: "1", content: "state", protected: true, priority: 0, ordinal: 1 }, { id: "same", revision: "1", content: "state", protected: true, priority: 1, ordinal: 1 }]
    ]) {
      expect(() => planContext({ ...options, blocks })).toThrow(ContextBudgetError);
    }
  });

  it("keeps a small request small under a large configured ceiling", () => {
    const plan = planContext({
      blocks: [{ id: "latest", revision: "1", content: "small", protected: true, priority: 0, ordinal: 1 }],
      contextLimit: 1_000_000,
      inputLimit: 1_000_000,
      count,
      serializeContext: stringify,
      serializeRequest: (context) => JSON.stringify({ context })
    });

    expect(plan.contextTokens).toBeLessThan(100);
    expect(plan.requestTokens).toBeLessThan(200);
  });

  it("reports token and extension-narration feasibility independently before transport", () => {
    try {
      assertOutputFeasible({
        inputTokens: 80,
        contextWindowTokens: 100,
        outputReserveTokens: 30,
        count,
        serializeOutput: stringify,
        output: { narration: "new", scratchpad: "", continuity_summary: "", canonical_facts: [], canonical_fact_updates: [], open_threads: [] }
      });
      throw new Error("Expected token feasibility to fail.");
    } catch (error) {
      expect(error).toMatchObject({ code: "context_budget_exceeded" });
    }

    try {
      assertOutputFeasible({
        inputTokens: 1,
        contextWindowTokens: 1_000,
        outputReserveTokens: 500,
        count,
        serializeOutput: stringify,
        output: { narration: "preserved", scratchpad: "unchanged", continuity_summary: "unchanged", canonical_facts: [], canonical_fact_updates: [], open_threads: [] },
        extension: { preservedNarration: "preserved narration", appendedNarration: "x", narrationCharacterLimit: 10 }
      });
      throw new Error("Expected extension narration feasibility to fail.");
    } catch (error) {
      expect(error).toMatchObject({ code: "extension_narration_limit_exceeded" });
    }
  });

  it("does not spend an input safety allowance from the configured output reserve", () => {
    expect(() => assertOutputFeasible({
      inputTokens: 10_000,
      contextWindowTokens: 12_000,
      outputReserveTokens: 1_000,
      safetyAllowanceTokens: 1_000,
      count,
      serializeOutput: JSON.stringify,
      output: { narration: "x" }
    })).not.toThrow();
  });

  it("omits optional context when its serialized request needs the estimated-input allowance", () => {
    const plan = planContext({
      blocks: [
        { id: "authority", revision: "1", content: "abc", protected: true, priority: 0, ordinal: 0 },
        { id: "history", revision: "1", content: "x".repeat(50), protected: false, priority: 1, ordinal: 1 }
      ],
      contextLimit: 100,
      inputLimit: 70,
      safetyAllowanceTokens: (requestTokens) => Math.ceil(requestTokens * 0.2) + 10,
      contextSafetyAllowanceTokens: 0,
      count,
      serializeContext: (blocks) => blocks.map((block) => block.content).join(""),
      serializeRequest: (blocks) => blocks.map((block) => block.content).join("")
    });

    expect(plan.selected.map((block) => block.id)).toEqual(["authority"]);
    expect(plan.omitted).toEqual([{ id: "history", revision: "1", reason: "request_limit" }]);
  });
});

type ListContext = Readonly<{ rules: string; chronicle: readonly Readonly<{ id: string; content: string }>[]; scene: string }>;

/**
 * The selection as it was before the planner could count a trial from its parts, kept here in its first form: queued
 * jobs must keep getting exactly this plan. Protected blocks fit in all inputs below.
 */
function planByMeasuringEveryBlock(options: ContextPlanOptions<ListContext>) {
  const contextOrder = (left: ContextBudgetBlock, right: ContextBudgetBlock) => (left.scope ?? "").localeCompare(right.scope ?? "")
    || left.ordinal - right.ordinal || left.id.localeCompare(right.id) || left.revision.localeCompare(right.revision);
  const allowance = options.safetyAllowanceTokens as (tokens: number) => number;
  const measure = (blocks: readonly ContextBudgetBlock[]) => {
    const context = options.contextValue!([...blocks].sort(contextOrder));
    const serializedContext = options.serializeContext([...blocks].sort(contextOrder));
    const serializedRequest = options.serializeRequest(context);
    const additional = options.additionalRequestTokens?.(context) ?? 0;
    return { serializedContext, serializedRequest, contextTokens: options.count(serializedContext), requestTokens: options.count(serializedRequest),
      additionalRequestTokens: typeof additional === "number" ? additional : additional.tokens };
  };
  let selected = options.blocks.filter((block) => block.protected).sort(contextOrder);
  let current = measure(selected);
  const omitted: { id: string; revision: string; reason: string }[] = [];
  for (const block of options.blocks.filter((candidate) => !candidate.protected)
    .sort((left, right) => left.priority - right.priority || contextOrder(left, right))) {
    const trial = measure([...selected, block]);
    if (trial.contextTokens > options.contextLimit) {
      omitted.push({ id: block.id, revision: block.revision, reason: "context_limit" });
    } else if (trial.requestTokens + allowance(trial.requestTokens) > options.inputLimit
      || trial.additionalRequestTokens + allowance(trial.additionalRequestTokens) > options.additionalRequestInputLimit!) {
      omitted.push({ id: block.id, revision: block.revision, reason: "request_limit" });
    } else {
      selected = [...selected, block].sort(contextOrder);
      current = trial;
    }
  }
  return { selected, omitted, ...current, safetyAllowanceTokens: allowance(current.requestTokens) };
}

describe("counting optional records from their texts", () => {
  const random = seededRandom(1_226);
  const words = ["The keeper", "waits;", "\"Stay,\"", "she said.\n\n", "C:\\path", "雪の門", "🧭", "café —", "42", "it's", "\ud800", "a".repeat(64)];
  const text = (length: number) => Array.from({ length }, () => random.pick(words)).join(" ");

  function listOptions(recordCount: number, limits: Readonly<{ context: number; input: number; review: number }>) {
    let requests = 0;
    const blocks: ContextBudgetBlock[] = [
      { id: "authority", revision: "1", content: "canon", protected: true, priority: 0, ordinal: 0, scope: "authority" },
      ...Array.from({ length: recordCount }, (_, index) => ({ id: `record-${index}`, revision: "1", content: text(1 + random.below(random.below(8) ? 12 : 120)),
        protected: false, priority: random.below(recordCount), ordinal: random.below(recordCount), scope: "chronicle" }))
    ];
    const rules = text(20);
    const scene = text(20);
    const contextValue = (selected: readonly ContextBudgetBlock[]): ListContext => {
      const ids = new Set(selected.map((block) => block.id));
      return { rules, chronicle: blocks.filter((block) => !block.protected && ids.has(block.id)).map(({ id, content }) => ({ id, content })), scene };
    };
    const inString = (value: unknown) => JSON.stringify(JSON.stringify(value)).slice(1, -1);
    const review = (context: ListContext) => `{"evidence":[${context.chronicle.map((record) => JSON.stringify(record.content)).join(",")}]}`;
    const options = {
      blocks, contextLimit: limits.context, inputLimit: limits.input, additionalRequestInputLimit: limits.review, count: estimateStoryTokens,
      safetyAllowanceTokens: (tokens: number) => Math.ceil(tokens * 0.2) + 10, contextSafetyAllowanceTokens: 0,
      contextValue,
      serializeContext: (selected: readonly ContextBudgetBlock[]) => JSON.stringify(contextValue(selected)),
      serializeRequest: (context: ListContext) => {
        requests++;
        return JSON.stringify({ model: "m", input: JSON.stringify(context), stream: true });
      },
      additionalRequestTokens: (context: ListContext) => ({ tokens: estimateStoryTokens(review(context)) + 300, parts: () => ({ text: review(context),
        records: new Map(context.chronicle.map((record) => [record.id, JSON.stringify(record.content)])) }) }),
      recordTexts: (context: ListContext) => context.chronicle.map((record) => ({ id: record.id, context: JSON.stringify(record), request: inString(record) }))
    } satisfies ContextPlanOptions<ListContext>;
    return { options, requestCount: () => requests };
  }

  it("makes the same plan as one complete measurement for each block, with at most three of them", () => {
    const reasons = new Set<string>();
    for (let round = 0; round < 120; round++) {
      const { options, requestCount } = listOptions(3 + random.below(40), {
        context: 400 + random.below(3_000), input: 700 + random.below(5_000), review: 700 + random.below(4_000)
      });
      const plan = planContext(options);
      expect(requestCount()).toBeLessThanOrEqual(3);
      expect(plan).toEqual(planByMeasuringEveryBlock(options));
      for (const { reason } of plan.omitted) reasons.add(reason);
      if (!plan.omitted.length) reasons.add("everything fits");
    }
    expect([...reasons].sort()).toEqual(["context_limit", "everything fits", "request_limit"]);
  });

  it("needs no more complete measurements for a longer history", () => {
    const { options, requestCount } = listOptions(1_500, { context: 20_000, input: 1_000_000, review: 1_000_000 });
    const plan = planContext(options);
    expect(plan.omitted.length).toBeGreaterThan(100);
    expect(plan.selected.length).toBeGreaterThan(100);
    expect(requestCount()).toBe(3);
  });

  it.each<[string, (options: ReturnType<typeof listOptions>["options"]) => ContextPlanOptions<ListContext>]>([
    ["no texts are given", ({ recordTexts: _, ...options }) => options],
    ["a text is wrong", (options) => ({ ...options, recordTexts: (context) => options.recordTexts(context).map((record, index) => index ? record : { ...record, request: "{}" }) })],
    ["a block has no text", (options) => ({ ...options, recordTexts: (context) => options.recordTexts(context).slice(1) })],
    ["the later request gives only a number", (options) => ({ ...options, additionalRequestTokens: (context) => options.additionalRequestTokens(context).tokens })],
    ["the later request has a changing reserve", (options) => ({ ...options, additionalRequestTokens: (context) => {
      const request = options.additionalRequestTokens(context);
      return { ...request, tokens: request.tokens + context.chronicle.length };
    } })],
    ["the count is another one", (options) => ({ ...options, count: (value) => estimateStoryTokens(value) + 1 })],
    ["the request says how many records it has", (options) => ({ ...options, serializeRequest: (context) => `${options.serializeRequest(context)}${context.chronicle.length}` })],
    ["one selection is written differently", (options) => ({ ...options, serializeRequest: (context) =>
      `${options.serializeRequest(context)}${context.chronicle.length > 0 && context.chronicle.length < 25 ? "." : ""}` })],
    ["the request with every record cannot be written", (options) => ({ ...options, serializeRequest: (context) => {
      if (context.chronicle.length === 25) throw new Error("too large");
      return options.serializeRequest(context);
    } })],
    ["two blocks share an ID", (options) => ({ ...options, blocks: [...options.blocks, { ...options.blocks[1]!, revision: "2" }] })]
  ])("measures every block when %s", (_reason, change) => {
    const { options: counted, requestCount } = listOptions(25, { context: 800, input: 100_000, review: 100_000 });
    const options = change(counted);
    const plan = planContext(options);
    expect(requestCount()).toBeGreaterThanOrEqual(options.blocks.length);
    expect(plan.omitted.length).toBeGreaterThan(0);
    expect(plan).toEqual(planByMeasuringEveryBlock(options));
  });

  it("reports a block that cannot be written, as before", () => {
    const { options } = listOptions(10, { context: 100_000, input: 100_000, review: 100_000 });
    expect(() => planContext({ ...options, serializeRequest: (context) => {
      if (context.chronicle.some((record) => record.id === "record-7")) throw new Error("record-7 cannot be written");
      return options.serializeRequest(context);
    } })).toThrow("record-7 cannot be written");
  });
});
