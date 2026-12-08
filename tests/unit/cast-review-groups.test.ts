import { describe, expect, it } from "vitest";
import { groupReviewIdentities, type ReviewCandidate } from "../../packages/client-web/src/cast-review-groups.js";

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const dana = uuid(901), ilse = uuid(902), gone = uuid(903), people = new Set([dana, ilse]);
let next = 0;
type Suggestion = NonNullable<ReviewCandidate["suggestion"]>;
function item(name: string, answer?: Suggestion["answer"], targets: string[] = [], extra: Partial<ReviewCandidate> = {}): ReviewCandidate {
  const id = uuid(++next);
  return { id, reason: "identity_needs_review", reviewRevision: 0,
    ...(answer === undefined ? {} : { suggestion: { answer, targets: targets.map(characterId => ({ characterId, reason: "name_part" as const })) } }),
    proposal: { localKey: id, name, aliases: [], existingCharacterId: null, identityEvidence: [{ paragraphId: "p1", quote: name }], observations: [] },
    source: { turnId: uuid(800), turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64) }, ...extra };
}

describe("review groups", () => {
  it("groups same_as items by their first target, whatever their names", () => {
    const items = [item("Dana", "same_as", [dana]), item("Ilse", "same_as", [ilse]), item("Dana Reyes", "same_as", [dana, ilse]), item("dana", "same_as", [dana])];
    const groups = groupReviewIdentities(items, people);
    expect(groups).toMatchObject([
      { names: ["Dana", "Dana Reyes"], suggested: { kind: "same_as", characterId: dana }, targetIds: [dana, ilse] },
      { names: ["Ilse"], suggested: { kind: "same_as", characterId: ilse }, targetIds: [ilse] }
    ]);
    expect(groups.map(group => group.items)).toEqual([[items[0], items[2], items[3]], [items[1]]]);
  });

  it("groups new characters by name and non-characters by phrase", () => {
    const groups = groupReviewIdentities([item("Brannoc", "new_character"), item("The manager", "not_a_character"),
      item("BRANNOC", "new_character"), item("a manager", "not_a_character"), item("The Brannoc", "new_character")], people);
    expect(groups.map(({ names, suggested, items }) => [names, suggested, items.length])).toEqual([
      [["Brannoc"], { kind: "new_character" }, 2],
      [["The manager", "a manager"], { kind: "not_a_character" }, 2],
      [["The Brannoc"], { kind: "new_character" }, 1]
    ]);
  });

  it("keeps unanswered items apart from answered ones and unites their targets", () => {
    const groups = groupReviewIdentities([item("Reyes", null, [dana]), item("Reyes", "new_character"), item("reyes", null, [ilse, dana])], people);
    expect(groups.map(({ suggested, targetIds, items }) => ({ suggested, targetIds, items: items.length }))).toEqual([
      { suggested: { kind: "new_character" }, targetIds: [], items: 1 },
      { suggested: null, targetIds: [dana, ilse], items: 2 }
    ]);
    expect(new Set(groups.map(group => group.key)).size).toBe(2);
  });

  it("suggests nothing for a missing target or an older server", () => {
    const groups = groupReviewIdentities([item("Corin", "same_as", [gone]), item("Hob")], people);
    expect(groups.map(({ names, suggested }) => ({ names, suggested }))).toEqual([{ names: ["Corin"], suggested: null }, { names: ["Hob"], suggested: null }]);
  });

  it("leaves out resolved items and puts suggestions first, then first appearance", () => {
    const groups = groupReviewIdentities([item("Vane", null), item("Mara", undefined, [], { resolvedCharacterId: dana }), item("Hob", "new_character"),
      item("Corin", null), item("Dana", "same_as", [dana]), item("vane", null)], people);
    expect(groups.map(group => group.names[0])).toEqual(["Hob", "Dana", "Vane", "Corin"]);
  });
});
