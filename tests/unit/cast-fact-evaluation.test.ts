import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { countCastFacts, recentCastFacts } from "../../packages/domain/src/cast-fact-counts.js";
import { evaluateCastFacts, isHeldBackCastFactParagraph, scoreCastFacts, type CastFactFixture, type CastFactScore } from "../../packages/domain/src/cast-fact-evaluation.js";

const fixture = JSON.parse(readFileSync("tests/fixtures/cast-facts/sentence-v2.v1.json", "utf8")) as CastFactFixture & { baseline: { all: CastFactScore; heldBack: CastFactScore } };
const heldBack = { ...fixture, paragraphs: fixture.paragraphs.filter((paragraph) => isHeldBackCastFactParagraph(paragraph.id)) };
const score = (part: CastFactFixture, policy: "strict" | "sentence_v2") => scoreCastFacts(evaluateCastFacts(part, policy), part.paragraphs.length);

describe("counts of proposed facts", () => {
  const clothing = { field: "state.clothing" } as const, place = { field: "state.location" } as const;
  const proposed = [{ localKey: "a", observations: [clothing, clothing, place] }, { localKey: "b", observations: [clothing] }, { localKey: "c", observations: [place] }];

  it("gives every proposed fact one outcome", () => {
    expect(countCastFacts({ proposed, dropped: [{ localKey: "a", facts: [clothing], reason: "unsupported_field" }], held: [{ localKey: "b", facts: [clothing], reason: "identity_not_supported" }],
      rejected: [{ localKey: "c", code: "quote_not_in_source" }], recorded: ["state.clothing"] })).toEqual({
      "state.clothing": { proposed: 3, recorded: 1, held: { identity_not_supported: 1 }, dropped: { unsupported_field: 1 } },
      "state.location": { proposed: 2, recorded: 0, held: {}, dropped: { quote_not_in_source: 1, not_recorded: 1 } } });
  });

  it("counts a fact once when both checks judge it", () => {
    const twice = { localKey: "b", facts: [clothing], reason: "unsupported_field" };
    expect(countCastFacts({ proposed: [proposed[1]!], dropped: [twice, twice], held: [{ ...twice, reason: "identity_changed" }], rejected: [{ localKey: "b", code: "unknown_character_id" }], recorded: [] }))
      .toEqual({ "state.clothing": { proposed: 1, recorded: 0, held: {}, dropped: { unsupported_field: 1 } } });
  });

  it("adds up the latest turns, and skips counts that it cannot read", () => {
    const facts = countCastFacts({ proposed, dropped: [], held: [{ localKey: "b", facts: [clothing], reason: "identity_not_supported" }], rejected: [], recorded: ["state.clothing"] });
    expect(recentCastFacts([{ turnNumber: 4, facts }, { turnNumber: 2, facts }, { turnNumber: 9, facts: { "state.unknown": facts["state.clothing"] } }])).toEqual({ fromTurn: 2, throughTurn: 4,
      all: { proposed: 10, recorded: 2, held: 2, dropped: 6 }, clothing: { proposed: 6, recorded: 2, held: 2, dropped: 2 } });
    expect(recentCastFacts([{ turnNumber: 1, facts: {} }])).toBeUndefined();
  });
});

describe("character fact evaluation", () => {
  it("has enough labelled paragraphs, and at least half of the proposals are not true", () => {
    const proposals = fixture.paragraphs.flatMap((paragraph) => paragraph.proposals);
    expect(fixture.paragraphs.length).toBeGreaterThanOrEqual(100);
    expect(heldBack.paragraphs).toHaveLength(30);
    expect(new Set(fixture.paragraphs.map((paragraph) => paragraph.id)).size).toBe(fixture.paragraphs.length);
    expect(proposals.filter((proposal) => proposal.label !== "true").length * 2).toBeGreaterThanOrEqual(proposals.length);
    for (const paragraph of fixture.paragraphs) for (const proposal of paragraph.proposals) expect(paragraph.text, paragraph.id).toContain(proposal.quote);
  });

  it("the old policy still gives the recorded baseline", () => {
    expect({ all: score(fixture, "strict"), heldBack: score(heldBack, "strict") }).toEqual(fixture.baseline);
  });

  it.each([["all paragraphs", fixture], ["the held-back paragraphs", heldBack]] as const)("sentence_v2 meets the gate on %s", (name, part) => {
    const before = score(part, "strict"), after = score(part, "sentence_v2");
    const numbers = `${name}: ${JSON.stringify({ strict: before, sentence_v2: after })}`;
    expect(after.situation.falseRate, numbers).toBeLessThanOrEqual(0.05);
    expect(after.stable.precision, numbers).toBeGreaterThanOrEqual(before.stable.precision);
    expect(after.reviewItemsPerParagraph, numbers).toBeLessThanOrEqual(before.reviewItemsPerParagraph);
    expect(after.situation.correct, numbers).toBeGreaterThan(before.situation.correct);
  });
});
