import { describe, expect, it } from "vitest";
import { isBlockedByNonCharacterRule, isGenericPersonPhrase, isPronounForm, isTeachableForm, matchedForm, matchPartialName, nameParts, partInOtherName, partStandsAlone, suggestCastIdentity }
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
  it("treats hyphens, initials, particles, nicknames and one line break as part of a longer name", () => {
    for (const text of ["Smith-Vane nodded.", "Elena Smith-Vane nodded.", "Vane-Marsh nodded.", "O'Vane nodded.", "Smith\u2011Vane nodded.", "Vane\u2010Marsh nodded.", "Then al\u2011Rashid Vane nodded.", "E. Vane nodded.", "J.R. Vane nodded.", "E.Vane nodded.",
      "Elena von Vane nodded.", "Elena de la Vane nodded.", "Elena al-Vane nodded.", "Vane de Marsh nodded.", "Then al-Rashid Vane nodded.",
      "Elena “Fox” Vane nodded.", 'Elena "Fox" Vane nodded.', "Elena 'Fox' Vane nodded.", "Vane “Fox” Marsh nodded.",
      "Elena\nVane nodded.", "Elena\r\nVane nodded.", "Vane\nMarsh nodded.", "Young Vane nodded.", "Old Vane nodded."]) {
      expect(partInOtherName(text, "Vane", ["Aldous Vane"]), text).toBe(true);
      expect(partStandsAlone(text, "Vane"), text).toBe(false);
    }
    for (const text of ["Then Vane nodded.", "Elena\n\nVane nodded.", "Elena\r\n\r\nVane nodded.", "She saw Vane-like shadows around Vane.", "He parked the van. Vane nodded.",
      "Elena left.\nVane nodded.", "“Stop.” Vane nodded.", "She called to Mara, “Go,” Vane said.", "Elena--Vane nodded--Mara left."]) {
      expect(partInOtherName(text, "Vane", ["Aldous Vane"]), text).toBe(false);
      expect(partStandsAlone(text, "Vane"), text).toBe(true);
    }
  });
  it("exempts only a complete own name", () => {
    for (const text of ["Aldous Vane Marsh entered.", "Aldous Vane-Marsh entered.", "Aldous Vane de Marsh entered.", "Jean-Aldous Vane entered."]) {
      expect(partInOtherName(text, "Vane", ["Aldous Vane"]), text).toBe(true);
    }
    expect(partInOtherName("Aldous Vane Marsh entered.", "Vane", ["Aldous Vane", "Aldous Vane Marsh"])).toBe(false);
    expect(partInOtherName("Aldous Smith-Vane entered. Smith-Vane nodded.", "Smith-Vane", ["Aldous Smith-Vane"])).toBe(false);
    expect(partInOtherName("Smith-Vane entered.", "Vane", ["Aldous Vane", "Smith-Vane"])).toBe(false);
    expect(partInOtherName("Dr. Aldous Vane entered.", "Vane", ["Aldous Vane"])).toBe(false);
  });
  it("stays fast on a long unbroken token and still sees the words beside a part far into the text", () => {
    // Linear work takes milliseconds here; quadratic work takes many minutes, so only that can reach the timeout.
    for (const token of ["a".repeat(600_000), "A".repeat(600_000)]) {
      expect(partStandsAlone(`${token}, Vane nodded.`, "Vane")).toBe(true);
      // The start of a cut word is unknown, so it counts as a name word.
      expect(partStandsAlone(`${token} Vane nodded.`, "Vane")).toBe(false);
      expect(partInOtherName(`${token} Vane nodded.`, "Vane", ["Aldous Vane"])).toBe(true);
    }
    const filler = "The rain went on over the empty square. ".repeat(50);
    for (const name of ["Elena Vane", "Maximiliana-Theodora Vane", "Elena “the Fox of the Northern Harbour” de la Vane", `${"E".padEnd(190, "a")} Vane`]) {
      expect(partInOtherName(`${filler}${name} nodded.`, "Vane", ["Aldous Vane"]), name).toBe(true);
    }
    expect(partStandsAlone(`${filler}Then Vane nodded.`, "Vane")).toBe(true);
    // The limit falls exactly on a word start: that word is whole.
    expect(partStandsAlone(`She saw ${"a".repeat(199)} Vane nod.`, "Vane")).toBe(true);
  }, 60_000);
  it("treats a part as beside a name word when the limit hides what stands before it", () => {
    for (const before of [`Elena${" ".repeat(200)}`, `Elena${" ".repeat(5_000)}`, `Elena${" ".repeat(150)}
${" ".repeat(150)}`, `Elena ${"de la ".repeat(60)}`,
      `E${"a".repeat(250)}-`, `E${"a".repeat(250)}‑`, `Elena-${"a".repeat(198)} `, `Elena-${"a".repeat(250)}-`]) {
      const text = `She saw ${before}Vane nod.`;
      expect(partStandsAlone(text, "Vane"), before.slice(0, 20)).toBe(false);
      expect(partInOtherName(text, "Vane", ["Aldous Vane"]), before.slice(0, 20)).toBe(true);
    }
    expect(partInOtherName(`She saw J${"e".repeat(250)}-Aldous Vane nod.`, "Vane", ["Aldous Vane"])).toBe(true);
    // Whole words, a sentence end or a blank line inside the limit still separate.
    for (const before of [`She saw ${"a".repeat(199)}-`, `She saw Elena.${" ".repeat(150)}`, `She saw Elena${" ".repeat(250)}

`]) expect(partStandsAlone(`${before}Vane nod.`, "Vane"), before.slice(0, 20)).toBe(true);
  });
  it("stays fast on a long run of quoted words beside a part", () => {
    for (const run of ["'a' ", "' ' ", "'a 'b' ", "“a' 'a” "]) {
      expect(partStandsAlone(`Then Vane ${run.repeat(2_000)}- nodded.`, "Vane"), run).toBe(true);
      partStandsAlone(`He saw ${run.repeat(2_000)}-Vane nod.`, "Vane");
    }
    expect(partStandsAlone("Elena “the King's Fox” Vane nodded.", "Vane")).toBe(false);
  }, 60_000);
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

describe("cast identity suggestions", () => {
  const person = (characterId: string, name: string, changes: { aliases?: string[]; learnedAliases?: string[]; ignored?: boolean; removed?: boolean } = {}) =>
    ({ characterId, names: [name, ...changes.aliases ?? []], learnedAliases: changes.learnedAliases ?? [], ignored: changes.ignored ?? false, removed: changes.removed ?? false });
  const suggest = (form: string, people: ReturnType<typeof person>[], changes: { proposed?: string; world?: { entityId: string; names: string[]; characterId?: string }[] } = {}) =>
    suggestCastIdentity({ form, proposedCharacterId: changes.proposed ?? null, cast: people, world: changes.world ?? [] });
  const aldous = person(A, "Aldous Vane", { learnedAliases: ["your father"] }), mara = person(B, "Mara Venn"), elena = person(C, "Elena Vane");

  it("ranks an exact name, a Learned alias, the proposed character, then a name part", () => {
    expect(suggest("Mara Venn", [aldous, mara], { proposed: A })).toEqual({ answer: "same_as",
      targets: [{ characterId: B, reason: "exact_name" }, { characterId: A, reason: "proposed" }] });
    expect(suggest("your father", [aldous, mara], { proposed: B })).toEqual({ answer: "same_as",
      targets: [{ characterId: A, reason: "learned_alias" }, { characterId: B, reason: "proposed" }] });
    expect(suggest("Vane", [aldous, mara])).toEqual({ answer: "same_as", targets: [{ characterId: A, reason: "name_part" }] });
    expect(suggest("the manager", [aldous, mara], { proposed: A })).toEqual({ answer: "same_as", targets: [{ characterId: A, reason: "proposed" }] });
    expect(suggest("He", [aldous, mara], { proposed: A }).answer).toBe("same_as");
    // An alias the author wrote counts as a name even after it was also taught.
    expect(suggest("the fox", [person(A, "Aldous Vane", { aliases: ["the fox"], learnedAliases: ["the fox"] })]).targets).toEqual([{ characterId: A, reason: "exact_name" }]);
  });
  it("offers every namesake without choosing one", () => {
    expect(suggest("Mara", [person(B, "Mara"), person(A, "Mara")], { proposed: B })).toEqual({ answer: null,
      targets: [{ characterId: A, reason: "exact_name" }, { characterId: B, reason: "exact_name" }] });
    expect(suggest("Vane", [elena, aldous])).toEqual({ answer: null,
      targets: [{ characterId: A, reason: "name_part" }, { characterId: C, reason: "name_part" }] });
    expect(suggest("Mara", [A.replaceAll("a", "d"), C, B, A].map(id => person(id, "Mara"))).targets.map(target => target.characterId)).toEqual([A, B, C]);
  });
  it("does not choose when someone else shares the name", () => {
    expect(suggest("Vane", [aldous], { world: [{ entityId: "w1", names: ["Corin Vane"] }] })).toEqual({ answer: null, targets: [{ characterId: A, reason: "name_part" }] });
    expect(suggest("Vane", [aldous], { proposed: A, world: [{ entityId: "w1", names: ["Corin Vane"] }] })).toEqual({ answer: null, targets: [{ characterId: A, reason: "proposed" }] });
    expect(suggest("Vane", [aldous, elena], { proposed: A }).answer).toBeNull();
    expect(suggest("Venn", [aldous, mara], { proposed: A }).answer).toBeNull();
    expect(suggest("Mara Venn", [mara], { world: [{ entityId: "w1", names: ["Mara Venn"] }] }).answer).toBeNull();
    expect(suggest("Mara Venn", [mara], { world: [{ entityId: "w1", names: ["Mara Venn"], characterId: B }] }).answer).toBe("same_as");
  });
  it("never targets an ignored or removed character, and never doubles one", () => {
    for (const state of [{ ignored: true }, { removed: true }]) {
      expect(suggest("Mara", [person(A, "Mara", state)])).toEqual({ answer: null, targets: [] });
      expect(suggest("Mara", [person(A, "Mara", state), person(B, "Mara")])).toEqual({ answer: null, targets: [{ characterId: B, reason: "exact_name" }] });
      expect(suggest("Vane", [aldous, person(C, "Elena Vane", state)])).toEqual({ answer: null, targets: [{ characterId: A, reason: "name_part" }] });
    }
  });
  it("answers forms that match nobody", () => {
    expect(suggest("the manager", [aldous, mara])).toEqual({ answer: "not_a_character", targets: [] });
    expect(suggest("Corin", [aldous, mara])).toEqual({ answer: "new_character", targets: [] });
    expect(suggest("He", [aldous, mara])).toEqual({ answer: null, targets: [] });
    expect(suggest("the captain", [aldous], { world: [{ entityId: "w1", names: ["The Captain"] }] })).toEqual({ answer: "new_character", targets: [] });
    expect(suggest("guard", [person(A, "Harbour Guard")])).toEqual({ answer: "not_a_character", targets: [] });
  });
  it("does not offer a new character when the world or a longer name may already hold the person", () => {
    const none = { answer: null, targets: [] };
    expect(suggest("Corin Marsh", [aldous], { world: [{ entityId: "w1", names: ["Corin Marsh"] }, { entityId: "w2", names: ["Corin Marsh"] }] })).toEqual(none);
    // The world entity is in the cast under another name.
    for (const state of [{}, { removed: true }, { ignored: true }]) {
      expect(suggest("Corin Marsh", [person(A, "Harbourmaster", state)], { world: [{ entityId: "w1", names: ["Corin Marsh"], characterId: A }] })).toEqual(none);
    }
    expect(suggest("Corin", [person(A, "Harbourmaster", { aliases: ["Corin Marsh"] })])).toEqual(none);
    expect(suggest("Corin", [person(A, "Harbourmaster", { learnedAliases: ["Corin Marsh"], removed: true })])).toEqual(none);
    expect(suggest("Marsh", [aldous], { world: [{ entityId: "w1", names: ["Corin Marsh"] }, { entityId: "w2", names: ["Elena Marsh"] }] })).toEqual(none);
    expect(suggest("Corin", [aldous], { world: [{ entityId: "w1", names: ["Corin Marsh"] }] })).toEqual(none);
    expect(suggest("Corin", [aldous], { world: [{ entityId: "w1", names: ["Corin"] }, { entityId: "w2", names: ["Corin Marsh"] }] })).toEqual(none);
    // One unrepresented entity that is called exactly this is the person to create.
    expect(suggest("Corin", [aldous], { world: [{ entityId: "w1", names: ["Corin Marsh", "Corin"] }] })).toEqual({ answer: "new_character", targets: [] });
  });
});
