import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { evaluateCastFacts, isHeldBackCastFactParagraph, scoreCastFacts, type CastFactFixture, type CastFactScore } from "../../packages/domain/src/cast-fact-evaluation.js";

const fixture = JSON.parse(readFileSync("tests/fixtures/cast-facts/sentence-v2.v1.json", "utf8")) as CastFactFixture & { baseline: { all: CastFactScore; heldBack: CastFactScore } };
const heldBack = { ...fixture, paragraphs: fixture.paragraphs.filter((paragraph) => isHeldBackCastFactParagraph(paragraph.id)) };
const score = (part: CastFactFixture, policy: "strict" | "sentence_v2") => scoreCastFacts(evaluateCastFacts(part, policy), part.paragraphs.length);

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
