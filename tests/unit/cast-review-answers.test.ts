import { describe, expect, it } from "vitest";
import type { CastWriteResult } from "../../packages/contracts/src/campaign-cast.js";
import { NexusApiError } from "../../packages/client-core/src/errors.js";
import { groupReviewIdentities, type ReviewAnswer, type ReviewCandidate, type ReviewGroup } from "../../packages/client-web/src/cast-review-groups.js";
import { acceptAllSuggestions, answerReviewGroup, undoReviewAnswer, type ReviewAnswerApi, type ReviewAnswerContext, type ReviewFence } from "../../packages/client-web/src/cast-review-answers.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dana = uuid(901), created = uuid(902), boundary = { turnNumber: 3, timelineRevision: 0 }, sourceHash = "a".repeat(64);
const start: ReviewFence = { revision: 5, boundary, reviewRevision: 2 };
let next = 0;
/** Every item comes from its own turn unless `turnId` says otherwise. */
function item(name: string, answer: NonNullable<ReviewCandidate["suggestion"]>["answer"] = null, turnId = uuid(10_000 + ++next)): ReviewCandidate {
  const id = uuid(++next);
  return { id, reason: "identity_needs_review", reviewRevision: 2,
    suggestion: { answer, targets: answer === "same_as" ? [{ characterId: dana, reason: "exact_name" }] : [] },
    proposal: { localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: "The passage." }], observations: [] },
    source: { turnId, turnNumber: 1, narrationRevision: 0, sourceHash } };
}
const group = (...items: ReviewCandidate[]): ReviewGroup => ({ key: "group", names: items.map(entry => entry.proposal.name), suggested: null, targetIds: [], items });
const refusal = (statusCode: number, domainCode: string) => new NexusApiError("Refused.", { statusCode, domainCode });

type Call = { method: "resolve" | "decide" | "list" | "add" | "remove"; id?: string; phrase?: string; input?: any };
/** A server that moves its cast revision on every resolve and its review revision on every decision. `fail` may refuse a call. */
function harness(options: { rules?: string[]; fail?: (call: Call, writes: number) => unknown; writesAllowed?: number } = {}) {
  const calls: Call[] = [], keys = new Map<string, string>();
  let revision = start.revision, reviewRevision = start.reviewRevision, rules = options.rules ?? [], asked = 0;
  const writes = () => calls.filter(call => call.method !== "list");
  const record = (call: Call) => {
    calls.push(call);
    const error = options.fail?.(call, writes().length);
    if (error) throw error;
  };
  const api: ReviewAnswerApi = {
    async resolveCandidate(_campaign, id, input) {
      record({ method: "resolve", id, input });
      const characterId = input.action === "attach" ? input.characterId : created;
      return { candidateId: id, character: { id: characterId, revision: ++revision } as CastWriteResult["character"], revision, boundary, observationIds: [] };
    },
    async reviewDecision(_campaign, id, input) {
      record({ method: "decide", id, input });
      return { decisionId: uuid(500 + ++reviewRevision), candidateId: id, reviewRevision, revision, boundary, disposition: input.action };
    },
    nonCharacterRules: {
      async list() { record({ method: "list" }); return { rules }; },
      async add(_campaign, phrase) { record({ method: "add", phrase }); rules = [...rules, phrase]; return { rules }; },
      async remove(_campaign, phrase) { record({ method: "remove", phrase }); rules = rules.filter(rule => rule !== phrase); return { rules }; }
    }
  };
  const context: ReviewAnswerContext = { api, campaign: "campaign",
    key(operation, payload) {
      const text = JSON.stringify([operation, payload]);
      if (!keys.has(text)) keys.set(text, `key-${keys.size + 1}`);
      return keys.get(text)!;
    },
    canWrite: async () => ++asked <= (options.writesAllowed ?? Infinity) };
  return { calls, context, writes };
}
const sameAs: ReviewAnswer = { kind: "same_as", characterId: dana };

describe("answering a review group", () => {
  it("each write uses the previous result's revisions", async () => {
    const h = harness(), items = [item("Dana"), item("Dana"), item("Dana Reyes")];
    const result = await answerReviewGroup(h.context, group(...items), sameAs, start);
    expect(h.calls.map(({ id, input }) => ({ id, input }))).toEqual([5, 6, 7].map((revision, index) => ({ id: items[index]!.id, input: {
      action: "attach", characterId: dana, expectedCastRevision: revision, expectedBoundary: boundary, expectedReviewRevision: 2, idempotencyKey: `key-${index + 1}` } })));
    expect(result).toMatchObject({ fence: { revision: 8, boundary, reviewRevision: 2 }, character: { id: dana, revision: 8 }, undo: null, note: null, refused: 0, stopped: false });
  });

  it("new_character creates once and attaches the rest", async () => {
    const h = harness();
    const result = await answerReviewGroup(h.context, group(item("Brannoc"), item("Brannoc"), item("Brannoc")), { kind: "new_character" }, start);
    expect(h.calls.map(({ input }) => [input.action, input.characterId, input.expectedCastRevision])).toEqual([["create", undefined, 5], ["attach", created, 6], ["attach", created, 7]]);
    expect(result).toMatchObject({ character: { id: created, revision: 8 }, undo: null, stopped: false });
  });

  it("goes on after an item the server refuses, so the next one creates", async () => {
    const items = [item("Brannoc"), item("Brannoc"), item("Brannoc")];
    const h = harness({ fail: call => call.id === items[0]!.id ? refusal(422, "cast_invalid_request") : null });
    const result = await answerReviewGroup(h.context, group(...items), { kind: "new_character" }, start);
    expect(h.calls.map(({ input }) => [input.action, input.characterId, input.expectedCastRevision])).toEqual([["create", undefined, 5], ["create", undefined, 5], ["attach", created, 6]]);
    expect(result).toEqual({ fence: { revision: 7, boundary, reviewRevision: 2 }, character: { id: created, revision: 7 }, undo: null, refused: 1, stopped: false,
      note: "“Brannoc” could not be saved from this passage and is still in review." });
  });

  it("reports a group whose every item is refused, once per distinct name", async () => {
    const h = harness({ fail: () => refusal(422, "cast_invalid_request") });
    expect(await answerReviewGroup(h.context, group(item("Dana"), item("dana"), item("Dana Reyes")), sameAs, start)).toEqual({ fence: start, character: null, undo: null, refused: 3, stopped: false,
      note: "“Dana” could not be saved from this passage and is still in review. “Dana Reyes” could not be saved from this passage and is still in review." });
  });

  it("a retry after a lost response repeats the same idempotency keys", async () => {
    const keys = async (fence: ReviewFence, again: ReviewFence) => {
      const h = harness({ fail: (_call, writes) => writes === 1 ? new Error("offline") : null }), answered = group(item("Dana"));
      await expect(answerReviewGroup(h.context, answered, sameAs, fence)).rejects.toThrow("offline");
      await answerReviewGroup(h.context, answered, sameAs, again);
      return h.calls.map(call => call.input.idempotencyKey);
    };
    expect(await keys(start, start)).toEqual(["key-1", "key-1"]);
    expect(await keys(start, { ...start, revision: 6 })).toEqual(["key-1", "key-2"]);
  });

  it("not_a_character adds one rule per distinct phrase, then dismisses each item", async () => {
    const h = harness({ rules: ["harbour"] }), items = [item("The manager"), item("a manager"), item("the Harbour"), item("the clerk")];
    const result = await answerReviewGroup(h.context, group(...items), { kind: "not_a_character" }, start);
    expect(h.calls.map(call => call.phrase ?? call.id ?? call.method)).toEqual(["list", "The manager", "the clerk", ...items.map(entry => entry.id)]);
    expect(h.calls.slice(3).map(({ input }) => [input.action, input.expectedCastRevision, input.expectedReviewRevision, input.sourceHash]))
      .toEqual([2, 3, 4, 5].map(review => ["dismiss_identity", 5, review, sourceHash]));
    expect(result).toEqual({ fence: { revision: 5, boundary, reviewRevision: 6 }, character: null, note: null, refused: 0, stopped: false,
      undo: { rules: ["The manager", "the clerk"], restore: items.map((entry, index) => ({ candidateId: entry.id, decisionId: uuid(503 + index), sourceHash })) } });
  });

  it.each([
    ["a known name", "Dana", refusal(422, "cast_non_character_known_name"), "“Dana” is a known name, so no rule was saved. The item was dismissed."],
    ["another refusal", "the clerk", refusal(422, "cast_invalid_request"), "No rule was saved for “the clerk”. The item was dismissed."],
    ["a phrase too long for a rule", "x".repeat(121), null, `No rule was saved for “${"x".repeat(121)}”. The item was dismissed.`]
  ])("a refused rule still dismisses: %s", async (_case, phrase, error, note) => {
    const h = harness({ fail: call => call.method === "add" ? error : null });
    const result = await answerReviewGroup(h.context, group(item(phrase)), { kind: "not_a_character" }, start);
    expect(h.writes().map(call => call.method)).toEqual(error ? ["add", "decide"] : ["decide"]);
    expect(result).toMatchObject({ note, stopped: false, undo: { rules: [], restore: [{ sourceHash }] } });
  });

  it("any other rule error stops before a dismissal", async () => {
    const error = refusal(409, "cast_generation_active"), h = harness({ fail: call => call.method === "add" ? error : null });
    await expect(answerReviewGroup(h.context, group(item("the clerk")), { kind: "not_a_character" }, start)).rejects.toBe(error);
    expect(h.writes().map(call => call.method)).toEqual(["add"]);
  });

  it("dismiss adds no rule", async () => {
    const h = harness(), entry = item("the clerk");
    const result = await answerReviewGroup(h.context, group(entry), { kind: "dismiss" }, start);
    expect(h.calls.map(call => call.method)).toEqual(["decide"]);
    expect(result.undo).toEqual({ rules: [], restore: [{ candidateId: entry.id, decisionId: uuid(503), sourceHash }] });
  });

  it("dismisses a repeated item once, because the first dismissal covers it", async () => {
    const h = harness(), first = item("the clerk"), repeated = item("The clerk", null, first.source.turnId), later = item("the clerk");
    await answerReviewGroup(h.context, group(first, repeated, later), { kind: "dismiss" }, start);
    expect(h.calls.map(call => call.id)).toEqual([first.id, later.id]);
  });

  it("canWrite false stops before the next write", async () => {
    const h = harness({ writesAllowed: 1 });
    expect(await answerReviewGroup(h.context, group(item("Dana"), item("Dana")), sameAs, start)).toMatchObject({ fence: { revision: 6 }, stopped: true });
    expect(h.calls).toHaveLength(1);
    const none = harness({ writesAllowed: 0 });
    expect(await answerReviewGroup(none.context, group(item("the clerk")), { kind: "dismiss" }, start)).toEqual({ fence: start, character: null, undo: null, note: null, refused: 0, stopped: true });
    expect(none.calls).toEqual([]);
  });

  it("keeps the undo of a stopped answer and claims no dismissal that did not happen", async () => {
    const h = harness({ writesAllowed: 2 }), items = [item("the clerk"), item("the clerk")];
    expect(await answerReviewGroup(h.context, group(...items), { kind: "not_a_character" }, start))
      .toMatchObject({ stopped: true, note: null, undo: { rules: ["the clerk"], restore: [{ candidateId: items[0]!.id }] } });
    const refused = harness({ writesAllowed: 1, fail: call => call.method === "add" ? refusal(422, "cast_invalid_request") : null });
    expect(await answerReviewGroup(refused.context, group(item("the clerk")), { kind: "not_a_character" }, start)).toMatchObject({ stopped: true, note: null, undo: null });
  });
});

describe("accepting every suggestion", () => {
  const groups = (...items: ReviewCandidate[]) => groupReviewIdentities(items, new Set([dana]));

  it("acceptAllSuggestions skips groups without a suggestion and counts groups, not items", async () => {
    const h = harness(), open = item("Vane"), progress: number[][] = [];
    const result = await acceptAllSuggestions(h.context, groups(item("Dana", "same_as"), open, item("Dana Reyes", "same_as"), item("Brannoc", "new_character"), item("the clerk", "not_a_character")),
      start, (done, total) => progress.push([done, total]));
    expect(result).toEqual({ accepted: 3, total: 3, fence: { revision: 8, boundary, reviewRevision: 3 }, notes: [], stopped: false, error: null });
    expect(progress).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
    expect(h.calls.map(call => call.id)).not.toContain(open.id);
  });

  it("collects the notes of refused rules", async () => {
    const h = harness({ fail: call => call.method === "add" ? refusal(422, "cast_invalid_request") : null });
    expect((await acceptAllSuggestions(h.context, groups(item("the clerk", "not_a_character")), start, () => {})).notes).toEqual(["No rule was saved for “the clerk”. The item was dismissed."]);
  });

  it("goes on past a group with a refused item and does not count it", async () => {
    const refused = item("Bea", "new_character"), progress: number[][] = [];
    const h = harness({ fail: call => call.id === refused.id ? refusal(422, "cast_invalid_request") : null });
    expect(await acceptAllSuggestions(h.context, groups(item("Ada", "new_character"), refused, item("Bea", "new_character"), item("Cleo", "new_character")), start, (done, total) => progress.push([done, total])))
      .toEqual({ accepted: 2, total: 3, fence: { revision: 8, boundary, reviewRevision: 2 }, stopped: false, error: null,
        notes: ["“Bea” could not be saved from this passage and is still in review."] });
    expect(h.calls.map(({ input }) => input.expectedCastRevision)).toEqual([5, 6, 6, 7]);
    expect(progress).toEqual([[0, 3], [1, 3], [2, 3], [3, 3]]);
  });

  it("acceptAllSuggestions stops at the first error", async () => {
    const error = refusal(409, "cast_revision_conflict"), h = harness({ fail: (_call, writes) => writes === 4 ? error : null });
    const result = await acceptAllSuggestions(h.context, groups(...["Ada", "Bea", "Cleo", "Dot", "Eve"].map(name => item(name, "new_character"))), start, () => {});
    expect(result).toMatchObject({ accepted: 3, total: 5, stopped: false, fence: { revision: 8 } });
    expect(result.error).toBe(error);
    expect(h.calls).toHaveLength(4);
  });

  it("canWrite false stops before the next write", async () => {
    const h = harness({ writesAllowed: 1 });
    expect(await acceptAllSuggestions(h.context, groups(item("Ada", "new_character"), item("Bea", "new_character"), item("Cleo", "new_character")), start, () => {}))
      .toEqual({ accepted: 1, total: 3, fence: { revision: 6, boundary, reviewRevision: 2 }, notes: [], stopped: true, error: null });
    expect(h.calls).toHaveLength(1);
  });
});

describe("undoing an answer", () => {
  const undo = { rules: ["the clerk", "a manager"], restore: [1, 2].map(n => ({ candidateId: uuid(n), decisionId: uuid(500 + n), sourceHash })) };

  it("undoReviewAnswer removes the rules first, then restores each dismissal", async () => {
    const h = harness({ rules: undo.rules });
    expect(await undoReviewAnswer(h.context, undo, start)).toEqual({ ...start, reviewRevision: 4 });
    expect(h.calls.map(({ phrase, id, input }) => phrase ?? [id, input.action, input.decisionId, input.expectedReviewRevision]))
      .toEqual(["the clerk", "a manager", [uuid(1), "restore", uuid(501), 2], [uuid(2), "restore", uuid(502), 3]]);
  });

  it("rejects when it may not finish, so a partial undo never reads as done", async () => {
    const h = harness({ rules: undo.rules, writesAllowed: 3 });
    await expect(undoReviewAnswer(h.context, undo, start)).rejects.toThrow("The undo was not finished.");
    expect(h.calls).toHaveLength(3);
  });
});
