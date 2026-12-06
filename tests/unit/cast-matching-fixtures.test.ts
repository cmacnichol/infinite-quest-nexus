import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { castMatchingFixtureSchema, castMatchingOutcomes, castMatchingTopics, measureCastMatching, type CastMatchingCase } from "../../scripts/lib/cast-matching-metrics.js";

const { cases } = castMatchingFixtureSchema.parse(JSON.parse(readFileSync(new URL("../fixtures/cast-matching/confident-v3.v1.json", import.meta.url), "utf8")));

describe("cast matching fixture", () => {
  it("is well formed and covers every topic", () => {
    expect(cases.length).toBeGreaterThanOrEqual(30);
    expect(new Set(cases.map(item => item.id)).size).toBe(cases.length);
    expect(new Set(cases.map(item => item.topic))).toEqual(new Set(castMatchingTopics));
    for (const item of cases) {
      const ids = item.roster.map(person => person.id), keys = item.output.map(candidate => candidate.localKey);
      expect(new Set(ids).size, item.id).toBe(ids.length);
      expect(Object.keys(item.expected).sort(), item.id).toEqual([...keys].sort());
      for (const outcome of Object.values(item.expected)) if (outcome.startsWith("attach:")) expect(ids, item.id).toContain(outcome.slice("attach:".length));
      for (const candidate of item.output) {
        if (candidate.existingCharacterId) expect(ids, item.id).toContain(candidate.existingCharacterId);
        for (const quote of candidate.quotes) expect(item.narration, item.id).toContain(quote);
      }
      for (const entity of item.worldNames) if (entity.characterId) expect(ids, item.id).toContain(entity.characterId);
      if (item.pointOfView) expect(ids, item.id).toContain(item.pointOfView);
      expect(item.reason !== undefined, item.id).toBe(item.knownWrong === true);
    }
  });

  // A case marked knownWrong must still be wrong, so a fix removes the mark.
  it.each(cases.map(item => [item.id, item] as const))("confident_v3: %s", (_id, item) => {
    const outcomes = castMatchingOutcomes(item, "confident_v3");
    if (item.knownWrong) expect(outcomes).not.toEqual(item.expected);
    else expect(outcomes).toEqual(item.expected);
  });
});

describe("measureCastMatching", () => {
  const sample = (name: string, existingCharacterId: string | null, expected: string, narration = `${name} nodded.`): CastMatchingCase => castMatchingFixtureSchema.shape.cases.element.parse({
    id: `${name}/${expected}`, topic: "name_part", roster: [{ id: "aldous", name: "Aldous Vane" }], worldNames: [], rules: [], narration,
    output: [{ localKey: "a", name, existingCharacterId, quotes: [narration] }], expected: { a: expected } });
  const samples = [sample("Aldous Vane", "aldous", "attach:aldous"), sample("Vane", "aldous", "review"), sample("Mrs Vane", "aldous", "review"),
    sample("The guard", null, "filter"), sample("Corin Marsh", null, "create")];

  it("counts outcomes, and an attachment nobody wanted as wrong", () => {
    expect(measureCastMatching(samples, "confident_v3")).toEqual({ turns: 5, attached: 2, wrongAttachments: 1, reviewItems: 1, reviewItemsPerTurn: 0.2, filtered: 1, created: 1 });
  });
  it("applies the policy it is given", () => {
    expect(measureCastMatching(samples, "unique_name")).toEqual({ turns: 5, attached: 1, wrongAttachments: 0, reviewItems: 2, reviewItemsPerTurn: 0.4, filtered: 0, created: 2 });
    expect(measureCastMatching(samples, "strict")).toEqual({ turns: 5, attached: 0, wrongAttachments: 0, reviewItems: 3, reviewItemsPerTurn: 0.6, filtered: 0, created: 2 });
  });
  it("measures no turns as zero", () => {
    expect(measureCastMatching([], "strict")).toEqual({ turns: 0, attached: 0, wrongAttachments: 0, reviewItems: 0, reviewItemsPerTurn: 0, filtered: 0, created: 0 });
  });
});
