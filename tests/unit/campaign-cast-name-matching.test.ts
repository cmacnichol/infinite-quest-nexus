import { describe, expect, it } from "vitest";
import { isBlockedByNonCharacterRule, isGenericPersonPhrase, isPronounForm, isTeachableForm, matchedForm, matchPartialName, nameParts, partInOtherName, partStandsAlone }
  from "../../packages/domain/src/campaign-cast-name-matching.js";

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", C = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const cast = [{ characterId: A, names: ["Aldous Vane", "the Grey Fox"] }, { characterId: B, names: ["Mara Venn"] }];

describe("campaign cast name matching", () => {
  it("matches a first or last name part of exactly one identity", () => {
    expect(matchPartialName("Vane", cast, [])).toEqual({ kind: "unique", characterId: A });
    expect(matchPartialName("aldous", cast, [])).toEqual({ kind: "unique", characterId: A });
    expect(matchPartialName("Fox", cast, [])).toEqual({ kind: "none" });
    expect(matchPartialName("Mrs Vane", cast, [])).toEqual({ kind: "none" });
  });
  it("is ambiguous when any other identity or world-only name has the token", () => {
    expect(matchPartialName("Vane", [...cast, { characterId: C, names: ["Elena Vane"] }], []).kind).toBe("ambiguous");
    expect(matchPartialName("Vane", cast, [{ entityId: "w1", names: ["Corin Vane"] }]).kind).toBe("ambiguous");
    expect(matchPartialName("Vane", cast, [{ entityId: "w1", names: ["Aldous Vane"], characterId: A }]).kind).toBe("unique");
    expect(matchPartialName("Fox", [...cast, { characterId: C, names: ["Elena Fox"] }], [{ entityId: "w1", names: ["Fox"] }]).kind).toBe("ambiguous");
    expect(matchPartialName("Vane", [...cast, { characterId: C, names: ["Elena Smith-Vane"] }], []).kind).toBe("ambiguous");
    expect(matchPartialName("Vane", cast, [{ entityId: "w1", names: ["Vane's Rest"] }]).kind).toBe("ambiguous");
    expect(matchPartialName("Venn", [...cast, { characterId: C, names: ["Mara the Venn"] }], [])).toEqual({ kind: "ambiguous", characterIds: [B, C] });
    expect(matchPartialName("Venn", [...cast, { characterId: C, names: ["Mara the Venn"] }], [])).toEqual({ kind: "ambiguous", characterIds: [B, C] });
  });
  it.each([["The Grey Man", []], ["Captain Aldous Vane", ["Aldous", "Vane"]], ["Smith", []], ["Will Hunter", ["Will", "Hunter"]]])("nameParts(%s)", (name, parts) => expect(nameParts(name)).toEqual(parts));
  it("drops short, lower-case and role-noun parts", () => {
    expect(nameParts("Al Vane")).toEqual(["Vane"]);
    expect(nameParts("Aldous of Vane")).toEqual(["Aldous", "Vane"]);
    expect(nameParts("Aldous Guard")).toEqual(["Aldous"]);
    expect(nameParts("Dr Aldous")).toEqual([]);
  });
  it.each(["your father", "the manager", "a guard", "the old innkeeper", "Mara's brother", "Father", "Mum", "some guards", "the women", "A guard"])("%s is generic", p => expect(isGenericPersonPhrase(p)).toBe(true));
  it.each(["Smith", "Hunter", "Father Aldous", "the Hunter", "the Black Knight", "Aldous", "the", "his"])("%s is a name", p => expect(isGenericPersonPhrase(p)).toBe(false));
  it("checks that a part stands alone", () => {
    expect(partStandsAlone("Then Vane nodded.", "Vane")).toBe(true);
    expect(partStandsAlone("He saw Elena Vane nod.", "Vane")).toBe(false);
    expect(partStandsAlone("Will you come?", "Will")).toBe(false);
    expect(partStandsAlone("Will you come? I said Will.", "Will")).toBe(true);
    expect(partStandsAlone("Nobody here.", "Vane")).toBe(false);
    expect(partStandsAlone("Elena Vane nodded.", "Vane")).toBe(false);
    expect(partStandsAlone("Mrs Vane nodded.", "Vane")).toBe(false);
    expect(partStandsAlone("Suddenly Vane stood.", "Vane")).toBe(true);
    expect(partStandsAlone("He left. Elena Vane followed.", "Vane")).toBe(false);
    expect(partStandsAlone("Mr. Vane nodded.", "Vane")).toBe(false);
    expect(partStandsAlone("Mrs. Vane nodded.", "Vane")).toBe(false);
    expect(partStandsAlone("Dr. Vane nodded.", "Vane")).toBe(false);
    expect(partStandsAlone("Ask Mara. Vane nodded.", "Vane")).toBe(true);
    expect(partStandsAlone("He left. Vane followed.", "Vane")).toBe(true);
    expect(partStandsAlone("The weather vane creaked.", "Vane")).toBe(false);
    expect(partStandsAlone("Vane watched the weather vane.", "Vane")).toBe(true);
    expect(partStandsAlone("He met Elena and saw Marcus Vane.", "Vane")).toBe(false);
    expect(partStandsAlone("Before Vane spoke, Mara left.", "Vane")).toBe(true);
    expect(partStandsAlone("Even Vane smiled. Still Vane waited.", "Vane")).toBe(true);
  });
  it("finds a part inside someone else's longer name", () => {
    const own = ["Aldous Vane", "Dr. Vane"];
    for (const text of ["Elena Vane entered. Vane nodded.", "Aldous Vane met Elena Vane.", "Mrs. Vane nodded.", "Mrs Vane nodded.", "He saw Vane Marsh.", "He met Old Vane."]) {
      expect(partInOtherName(text, "Vane", own), text).toBe(true);
    }
    for (const text of ["Aldous Vane entered. Vane nodded.", "Aldous  Vane entered.", "Dr. Vane nodded.", "Then Vane nodded.", "Ask Mara. Vane nodded.",
      "Elena's weather vane creaked.", "The Vanes left.", "Nobody here."]) {
      expect(partInOtherName(text, "Vane", own), text).toBe(false);
    }
    // A common word at sentence start is not a name of someone else; only its neighbours matter.
    expect(partInOtherName("Will you come?", "Will", ["Will Turner"])).toBe(false);
    expect(partInOtherName("Aldous Vane entered.", "Vane", [])).toBe(true);
  });
  it("blocks only the exact phrase", () => {
    expect(isBlockedByNonCharacterRule("The Manager", ["manager"], [])).toBe(true);
    expect(isBlockedByNonCharacterRule("the manager's daughter", ["manager"], [])).toBe(false);
    expect(isBlockedByNonCharacterRule("The Manager", ["manager"], ["the manager"])).toBe(false);
  });
  it("does not teach pronouns or another identity's name", () => {
    expect(isPronounForm("He")).toBe(true);
    expect(isTeachableForm("he", A, cast, [])).toBe(false);
    expect(isTeachableForm("Mara Venn", A, cast, [])).toBe(false);
    expect(isTeachableForm("Corin Vane", A, cast, [{ entityId: "w1", names: ["Corin Vane"] }])).toBe(false);
    expect(isTeachableForm("your father", A, cast, [])).toBe(true);
  });
  it("finds the matched form", () => {
    expect(matchedForm("Vane nodded.", ["Aldous Vane"])).toBe("Vane");
    expect(matchedForm("She nodded.", ["Aldous Vane"])).toBe("Aldous Vane");
    expect(matchedForm("Aldous Vane nodded.", ["Aldous Vane"])).toBe("Aldous Vane");
    expect(matchedForm("Aldous\nVane nodded.", ["Aldous Vane"])).toBe("Aldous Vane");
  });
});
