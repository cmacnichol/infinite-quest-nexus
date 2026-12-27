import { describe, expect, it } from "vitest";
import type { IllustrationCastMember } from "../../packages/contracts/src/illustration-cast.js";
import { sceneOutfits, type SceneTexts } from "../../packages/domain/src/illustration-clothes.js";

const member = (id: string, name: string, pronouns: string, clothes: string, leads = false): IllustrationCastMember => ({ id, characterId: null, name, aliases: [], pronouns, leads, named: !leads,
  look: `age: forty; hair: short grey hair${clothes ? `; ${clothes}` : ""}; marks: scar` });
const marian = (clothes = "usually wears: a long grey cloak") => member("C1", "Marian", "she/her", clothes, true);
const jon = (clothes = "usually wears: a black waistcoat") => member("C2", "Jon", "he/him", clothes);
const outfits = (members: IllustrationCastMember[], texts: Partial<SceneTexts>, worn: Record<string, string>) =>
  Object.fromEntries(sceneOutfits(members, { previous: "", earlier: "", passage: "They look out over the water.", ...texts }, new Map(Object.entries(worn))));

describe("clothes in a picture", () => {
  it.each([
    ["is right", { C1: "a long grey cloak", C2: "a yellow raincoat" }],
    ["gives everyone the new coat", { C1: "a yellow raincoat", C2: "a yellow raincoat" }],
    ["puts the new coat over the old clothes of the other one", { C1: "a yellow raincoat over a grey cloak", C2: "a yellow raincoat" }],
    ["gives the new coat only to the wrong person", { C1: "a long grey cloak and a yellow raincoat", C2: "a black waistcoat" }],
    ["keeps what came off", { C1: "a long grey cloak", C2: "a black waistcoat and a yellow raincoat" }]
  ])("keeps two people apart when the answer %s", (_name, worn) => {
    expect(outfits([marian(), jon()], { earlier: "Jon hangs up his waistcoat and puts on a yellow raincoat." }, worn)).toEqual({ C1: "a long grey cloak", C2: expect.stringMatching(/^(?:a )?yellow raincoat$/u) });
  });

  it.each([
    ["You change into a green gown while Jon waits at the door.", "a green gown", "a black waistcoat"],
    ["You change out of your wet clothes into a green gown.", "a green gown", "a black waistcoat"],
    ["Dressed in a green gown, you greet Jon.", "a green gown", "a black waistcoat"],
    ["You put on a green gown.", "a green gown", "a black waistcoat"],
    ["You come down the stairs in a green gown.", "a green gown", "a black waistcoat"],
    ["Jon changes into a green gown.", "a long grey cloak", "green gown"],
    ["\"Change into a green gown,\" says Jon.", "a long grey cloak", "a black waistcoat"],
    ["Tomorrow you will change into a green gown.", "a long grey cloak", "a black waistcoat"]
  ])("drops the old clothes only after a complete change: %s", (earlier, own, other) => {
    expect(outfits([marian(), jon()], { earlier }, { C1: "now a green gown", C2: "still wearing a black waistcoat" })).toEqual({ C1: own, C2: other });
  });

  it("does not dress anybody in what they hold, or in an arm", () => {
    const passage = "Jon slips off the red robe and folds it neatly over his arm. You nod, tucking the hat under your arm.";
    for (const wears of ["black waistcoat, red robe over his arm", "black waistcoat and a red robe over his arm", "black waistcoat with a red robe draped over one arm"]) {
      expect(outfits([marian("wears now: a green gown"), jon("wears now: a black waistcoat")], { passage }, { C1: "a green gown", C2: wears }), wears).toEqual({ C1: "a green gown", C2: expect.stringMatching(/^(?:a )?black waistcoat$/u) });
    }
  });

  it("keeps the old clothes when the answer does not know the new ones", () => {
    expect(outfits([marian()], { earlier: "You change into a green gown." }, { C1: "a long grey cloak" })).toEqual({ C1: "a long grey cloak" });
    expect(outfits([marian(), jon()], { earlier: "You change into a green gown. Jon buttons his blue jacket." }, { C1: "a blue jacket" })).toEqual({ C1: "a long grey cloak" });
  });

  it("follows two changes, and a garment that changes hands", () => {
    expect(outfits([marian()], { previous: "You change into a green gown for the supper.", earlier: "Back in your room you swap the gown for a dark riding coat." }, { C1: "a dark riding coat" })).toEqual({ C1: "a dark riding coat" });
    expect(outfits([marian("wears now: a long grey cloak, brown wool dress"), jon()], { earlier: "You take off your grey cloak and lay it around Jon's shoulders." }, { C1: "a brown wool dress", C2: "a grey cloak over a black waistcoat" }))
      .toEqual({ C1: "a brown wool dress", C2: "a grey cloak over a black waistcoat" });
  });

  it("follows a garment that comes off and goes on again", () => {
    expect(outfits([marian()], { earlier: "You take off your grey cloak at the door.", passage: "Later you put on your grey cloak and leave." }, { C1: "a long grey cloak" })).toEqual({ C1: "a long grey cloak" });
    expect(outfits([marian("wears now: a long grey cloak, brown wool dress")], { earlier: "You put on your grey cloak.", passage: "At the inn you take off your grey cloak." }, { C1: "a long grey cloak, a brown wool dress" })).toEqual({ C1: "brown wool dress" });
  });

  it("takes a garment off by the words of the story only when they are about that garment", () => {
    const dressed = () => marian("wears now: a brown coat, a wool scarf");
    for (const earlier of ["You leave your brown coat on.", "You take off the hat and button your brown coat.", "You hang the lamp beside your brown coat.", "Jon takes off his brown coat."]) {
      expect(outfits([dressed(), jon()], { earlier }, { C1: "a brown coat, a wool scarf" }), earlier).toEqual({ C1: "a brown coat, a wool scarf" });
    }
    for (const earlier of ["You take off your brown coat.", "You take your brown coat off.", "You leave the brown coat at the inn.", "You slip out of the brown coat.", "You hang up your heavy, wet coat."]) {
      expect(outfits([dressed(), jon()], { earlier }, { C1: "a brown coat, a wool scarf" }), earlier).toEqual({ C1: "wool scarf, plain clothes" });
    }
  });

  it("does not use the previous scene again when the record already has it", () => {
    const texts = { previous: "You put on a red jacket and take off the boots." };
    expect(outfits([marian("wears now: blue jacket, linen trousers")], texts, { C1: "red jacket" })).toEqual({ C1: "blue jacket, linen trousers" });
    expect(outfits([marian("wore last: grey cloak, linen trousers")], texts, { C1: "red jacket" })).toEqual({ C1: "red jacket, grey cloak, linen trousers" });
  });

  it("does not take clothes from plans, memories, speech or words that are not in the story", () => {
    for (const [earlier, item] of [["Tomorrow you will wear the green gown.", "green gown"], ["You remember the red dress you wore years ago.", "red dress"], ["\"Put on the red coat,\" says Jon.", "red coat"]] as const) {
      expect(outfits([marian(), jon()], { earlier }, { C1: item })).toEqual({ C1: "a long grey cloak" });
    }
    expect(outfits([marian()], {}, { C1: "a crown" })).toEqual({ C1: "a long grey cloak" });
  });

  it("believes the answer about a garment that comes off, only with a sentence about it", () => {
    const coat = marian("usually wears: a brown coat over a white linen shirt");
    expect(outfits([coat], { earlier: "You hang your brown coat on the hook by the door." }, { C1: "a white linen shirt" })).toEqual({ C1: "a white linen shirt" });
    expect(outfits([coat], {}, { C1: "a white linen shirt" })).toEqual({ C1: "a brown coat over a white linen shirt" });
  });

  it("lets the answer choose plain clothes for somebody without a record, but not those of another person", () => {
    expect(outfits([marian(), jon("")], { earlier: "You button your blue jacket." }, { C2: "a wool sweater and a blue jacket" })).toEqual({ C2: "wool sweater" });
    expect(outfits([marian(), jon("")], {}, { C2: "" })).toEqual({ C2: "" });
  });

  it("adds one garment to the rest, also when the answer forgets the rest", () => {
    expect(outfits([marian()], { earlier: "You put on a wide straw hat against the sun." }, { C1: "a wide straw hat" })).toEqual({ C1: "wide straw hat, long grey cloak" });
  });

  it("believes the answer when it cannot tell whom a sentence means, and nothing speaks for another person", () => {
    const earlier = "The fur hat is still wet from the snow.";
    expect(outfits([marian(), jon()], { earlier }, { C1: "a fur hat and a long grey cloak", C2: "a black waistcoat" })).toEqual({ C1: "a fur hat and a long grey cloak", C2: "a black waistcoat" });
    expect(outfits([marian(), jon()], { earlier }, { C1: "a fur hat and a long grey cloak", C2: "a fur hat and a black waistcoat" })).toEqual({ C1: "a long grey cloak", C2: "a black waistcoat" });
    expect(outfits([marian(), jon("usually wears: a fur hat")], { earlier }, { C1: "a fur hat and a long grey cloak" })).toEqual({ C1: "a long grey cloak" });
    expect(outfits([marian(), jon()], { earlier: "You fold Jon's green scarf and put it on the shelf." }, { C1: "a green scarf", C2: "a black waistcoat" })).toEqual({ C1: "a long grey cloak", C2: "a black waistcoat" });
  });

  it("leaves a coat with the person who is helped into it", () => {
    const earlier = "You walk to the racks, where a heavy garment of crimson velvet hangs. You hold the coat open, and Jon steps into it. You fasten the gold buttons.";
    for (const C1 of ["a long grey cloak", "a crimson velvet coat, a long grey cloak"])
      expect(outfits([marian(), jon()], { earlier }, { C1, C2: "a crimson velvet coat over a black waistcoat" })).toEqual({ C1: "a long grey cloak", C2: "a crimson velvet coat over a black waistcoat" });
  });

  it("shows a new gown alone, also when the answer names only its fabric", () => {
    const earlier = "The curtain parts, and Marian steps out. The overalls are gone, replaced by a sweeping, long green gown. The fabric flows around her feet.", other = member("C3", "Marian", "she/her", "usually wears: blue overalls, white T-shirt");
    expect(outfits([other, jon()], { earlier }, { C3: "a sweeping, long green gown", C2: "a black waistcoat" })).toEqual({ C3: "a sweeping, long green gown", C2: "a black waistcoat" });
    expect(outfits([other, jon()], { earlier }, { C3: "rich emerald fabric", C2: "a black waistcoat" })).toEqual({ C3: "rich emerald gown", C2: "a black waistcoat" });
  });

  it("takes a garment off that the story names only by its material", () => {
    const wears = "a dark green wool coat, a white shirt", other = member("C3", "Marian", "she/her", `wears now: ${wears}`);
    const left = (earlier: string) => outfits([other, jon()], { earlier }, { C3: wears, C2: "a black waistcoat" }).C3;
    for (const earlier of ["Marian smiles before sliding the green wool off her shoulders.", "Marian shrugs the heavy wool off.", "Marian shrugs the heavy green wool from her shoulders.", "Marian lifts the green coat off her shoulders."]) expect(left(earlier), earlier).toBe("white shirt");
    // Another colour, another garment of that material, and a coat that only hangs somewhere.
    for (const earlier of ["Marian shrugs the red wool off her shoulders.", "Marian takes off the green wool gloves.", "Marian lifts a green coat off the hook."]) expect(left(earlier), earlier).toBe(wears);
  });

  it("moves a hat from one head to another", () => {
    expect(outfits([marian(), jon("wears now: a straw hat, a black waistcoat")], { earlier: "Jon lifts the straw hat from his own head and plops it firmly onto yours." }, { C1: "a straw hat, a long grey cloak", C2: "a straw hat, a black waistcoat" }))
      .toEqual({ C1: "a straw hat, a long grey cloak", C2: "black waistcoat" });
    const hatted = jon("wears now: a wide straw hat, a black waistcoat"), still = "The straw hat still sits on Jon's head. ", worn = { C1: "a yellowed straw hat, a long grey cloak" };
    // Two words for one hat are no second hat, and the right answer stays as it is.
    for (const [C2, left] of [["a black waistcoat", "a black waistcoat"], ["a wide straw hat, a black waistcoat", "black waistcoat"]] as const) expect(outfits([marian(), hatted], { earlier: `${still}He grins and plops the yellowed hat firmly onto your head.` }, { ...worn, C2 }), C2).toEqual({ C1: "a yellowed straw hat, a long grey cloak", C2: left });
    // Jon keeps his own hat when he only straightens yours, or finds another one for you.
    for (const earlier of ["Jon straightens the hat on your head.", "Jon plops a hat onto your head."]) expect(outfits([marian(), hatted], { earlier: still + earlier }, { ...worn, C2: "a wide straw hat, a black waistcoat" }).C2, earlier).toBe("a wide straw hat, a black waistcoat");
  });

  it("moves a hat also when the sentence calls it \"it\"", () => {
    const hatted = jon("wears now: a wide straw hat, a black waistcoat"), earlier = "The wide straw hat still sits on Jon's head. With a grin, he lifts the hat and plops it firmly onto your head.";
    expect(outfits([marian(), hatted], { earlier }, { C1: "a wide straw hat, a long grey cloak", C2: "a wide straw hat, a black waistcoat" })).toEqual({ C1: "a wide straw hat, a long grey cloak", C2: "black waistcoat" });
    expect(outfits([marian(), hatted], { earlier: `${earlier} "Keep it," says Jon, patting the brim of the hat.` }, { C1: "a wide straw hat, a long grey cloak", C2: "a wide straw hat, a black waistcoat" }).C2).toBe("black waistcoat");
    // "It" is the hat here and not the scarf.
    const scarf = "a red scarf, a black waistcoat";
    for (const text of ["Jon loosens his scarf, takes the straw hat and puts it on your head.", "Jon folds the scarf, picks up a hat and puts it on your head."]) expect(outfits([marian(), jon(`wears now: ${scarf}`)], { earlier: text }, { C1: "a straw hat, a long grey cloak", C2: scarf }).C2, text).toBe(scarf);
  });

  it("gives a hat only to the person on whose head it sits", () => {
    const earlier = "Jon climbs the ladder again as you hold it steady, the wide straw hat still perched crookedly atop your head.";
    for (const C2 of ["a black waistcoat", "a wide straw hat, a black waistcoat"]) expect(outfits([marian(), jon()], { earlier }, { C1: "a wide straw hat, a long grey cloak", C2 }), C2).toEqual({ C1: "a wide straw hat, a long grey cloak", C2: "a black waistcoat" });
  });

  it("does not bring the last known garment back after it came off", () => {
    const off = { passage: "You take off your grey cloak." };
    expect([outfits([marian()], off, { C1: "" }), outfits([marian()], off, { C1: "a long grey cloak" }), outfits([marian("wears now: a long grey cloak")], off, { C1: "n/a" })]).toEqual([{ C1: "plain clothes" }, { C1: "plain clothes" }, { C1: "plain clothes" }]);
    // The answer may choose what shows under it, but not the clothes of somebody else.
    expect(outfits([marian()], off, { C1: "a white linen shirt" })).toEqual({ C1: "a white linen shirt" });
    expect(outfits([marian(), jon()], { passage: "You take off your grey cloak. Jon buttons his blue jacket." }, { C1: "a blue jacket", C2: "a black waistcoat" }).C1).toBe("plain clothes");
    expect(outfits([marian(), jon()], { passage: "You take off your grey cloak and lay it around Jon's shoulders." }, { C1: "a long grey cloak", C2: "a grey cloak over a black waistcoat" })).toEqual({ C1: "plain clothes", C2: "a grey cloak over a black waistcoat" });
    expect(outfits([marian()], { passage: "Tomorrow you will take off your grey cloak." }, { C1: "" })).toEqual({ C1: "a long grey cloak" });
    // Boots alone are no outfit.
    expect([outfits([marian("wears now: a long grey cloak, brown boots")], off, { C1: "brown boots" }), outfits([marian()], off, { C1: "brown boots" })]).toEqual([{ C1: "brown boots, plain clothes" }, { C1: "brown boots, plain clothes" }]);
    expect(outfits([marian("wears now: a straw hat, brown boots")], { passage: "You take off your straw hat." }, { C1: "" })).toEqual({ C1: "brown boots" });
  });

  it("does not show a placeholder of the answer", () => {
    const earlier = "You buy a map, and Jon looks for a boat.";
    expect(outfits([marian(), jon()], { earlier }, { C1: "a long grey cloak, n/a", C2: "N/A" })).toEqual({ C1: "a long grey cloak", C2: "a black waistcoat" });
    expect(outfits([marian(""), jon("")], { earlier }, { C1: "a straw hat, none", C2: "not mentioned" })).toEqual({ C1: "a straw hat", C2: "" });
  });

  it("ignores people who are not in the cast list", () => {
    expect(outfits([marian()], {}, { C7: "a hat" })).toEqual({});
  });
});
