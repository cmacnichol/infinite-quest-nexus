import { describe, expect, it } from "vitest";
import type { IllustrationCastMember } from "../../packages/contracts/src/illustration-cast.js";
import { sceneOutfits, type SceneClothingChange, type SceneTexts } from "../../packages/domain/src/illustration-clothes.js";

const member = (id: string, name: string, pronouns: string, clothes: string, leads = false): IllustrationCastMember => ({ id, characterId: null, name, aliases: [], pronouns, leads, named: !leads,
  look: `age: forty; hair: short grey hair${clothes ? `; ${clothes}` : ""}; marks: scar` });
const marian = (clothes = "usually wears: a long grey cloak") => member("C1", "Marian", "she/her", clothes, true);
const jon = (clothes = "usually wears: a black waistcoat") => member("C2", "Jon", "he/him", clothes);
const change = (id: string, quote: string, putsOn: string[], takesOff: string[] = [], all = false): SceneClothingChange => ({ id, putsOn, takesOff, all, quote });
const outfits = (members: IllustrationCastMember[], texts: Partial<SceneTexts>, changes: SceneClothingChange[], worn: Record<string, string>) =>
  Object.fromEntries(sceneOutfits(members, { previous: "", earlier: "", passage: "They look out over the water.", ...texts }, changes, new Map(Object.entries(worn))));

describe("clothes in a picture", () => {
  const raincoat = "Jon hangs up his waistcoat and puts on a yellow raincoat.";
  it.each([
    ["names the right person", [change("C2", raincoat, ["yellow raincoat"], ["waistcoat"])], { C1: "a long grey cloak", C2: "a yellow raincoat" }],
    ["gives everyone the new coat", [change("C2", raincoat, ["yellow raincoat"], ["waistcoat"])], { C1: "a yellow raincoat", C2: "a yellow raincoat" }],
    ["gives the change to the wrong person", [change("C1", raincoat, ["yellow raincoat"], ["waistcoat"])], { C1: "a yellow raincoat", C2: "a yellow raincoat" }],
    ["splits one change over two people", [change("C1", raincoat, ["a yellow raincoat"], ["a waistcoat"], true), change("C2", raincoat, [], ["a black waistcoat"])], { C1: "a yellow raincoat", C2: "a bare chest" }],
    ["does not list the change", [], { C1: "a yellow raincoat over a grey cloak", C2: "a yellow raincoat" }]
  ])("keeps two people apart when the answer %s", (_name, changes, worn) => {
    expect(outfits([marian(), jon()], { earlier: raincoat }, changes, worn)).toEqual({ C1: "a long grey cloak", C2: expect.stringMatching(/^(?:a )?yellow raincoat$/u) });
  });

  it("finds a sentence that is quoted with the label in front of it", () => {
    const earlier = "You hand the lamp to Jon and pull on a red jacket.";
    expect(outfits([marian(), jon()], { earlier }, [change("C1", `Earlier in this turn: ${earlier}`, ["a red jacket"], [], true)], { C1: "a long grey cloak" })).toEqual({ C1: "red jacket" });
  });

  it("ignores an entry without garments, and leaves out words that are no clothes", () => {
    const earlier = "You change into a green gown while Jon waits at the door.", passage = "Jon offers you his arm, and you walk into the hall together.";
    const changes = [change("C1", earlier, ["a green gown"], ["a long grey cloak"], true), change("C1", passage, [], [])];
    expect(outfits([marian(), jon()], { earlier, passage }, changes, { C1: "now a green gown", C2: "still wearing a black waistcoat" })).toEqual({ C1: "a green gown", C2: "a black waistcoat" });
  });

  it("applies the changes in the order of the story, whatever order the answer has", () => {
    const texts = { previous: "You change into a green gown for the supper.", earlier: "Back in your room you swap the gown for a dark riding coat." };
    const changes = [change("C1", texts.earlier, ["dark riding coat"], ["gown"]), change("C1", texts.previous, ["green gown"], [], true)];
    expect(outfits([marian()], texts, changes, { C1: "a green gown" })).toEqual({ C1: "dark riding coat" });
  });

  it("does not use the previous scene again when the record already has it", () => {
    const texts = { previous: "You put on a red jacket and take off the boots. Later you swap the red jacket for a blue one." };
    const changes = [change("C1", "You put on a red jacket and take off the boots.", ["red jacket"], ["boots"])];
    expect(outfits([marian("wears now: blue jacket, linen trousers")], texts, changes, { C1: "red jacket" })).toEqual({ C1: "blue jacket, linen trousers" });
    expect(outfits([marian("wore last: grey cloak, linen trousers")], texts, changes, { C1: "red jacket" })).toEqual({ C1: "red jacket, grey cloak, linen trousers" });
  });

  it("does not take clothes from plans, memories, speech or words that are not in the story", () => {
    for (const [earlier, item] of [["Tomorrow you will wear the green gown.", "green gown"], ["You remember the red dress you wore years ago.", "red dress"], ["\"Put on the red coat,\" says Jon.", "red coat"]] as const) {
      expect(outfits([marian(), jon()], { earlier }, [change("C1", earlier, [item])], { C1: item })).toEqual({ C1: "a long grey cloak" });
    }
    expect(outfits([marian()], {}, [change("C1", "You put on a crown.", ["crown"])], { C1: "a crown" })).toEqual({ C1: "a long grey cloak" });
  });

  it("believes the answer about a garment that comes off, only with a sentence about it", () => {
    const coat = marian("usually wears: a brown coat over a white linen shirt");
    expect(outfits([coat], { earlier: "You hang your brown coat on the hook by the door." }, [], { C1: "a white linen shirt" })).toEqual({ C1: "a white linen shirt" });
    expect(outfits([coat], {}, [], { C1: "a white linen shirt" })).toEqual({ C1: "a brown coat over a white linen shirt" });
  });

  it("lets the answer choose plain clothes for somebody without a record, but not those of another person", () => {
    expect(outfits([marian(), jon("")], { earlier: "You button your blue jacket." }, [], { C2: "a wool sweater and a blue jacket" })).toEqual({ C2: "wool sweater" });
    expect(outfits([marian(), jon("")], {}, [], { C2: "" })).toEqual({ C2: "" });
  });

  it("ignores people who are not in the cast list", () => {
    expect(outfits([marian()], {}, [change("C7", "They look out over the water.", ["hat"])], { C7: "a hat" })).toEqual({});
  });
});
