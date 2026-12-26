import { describe, expect, it } from "vitest";
import type { FactSubject } from "../../packages/domain/src/cast-fact-policy.js";
import { decideGarmentV3 } from "../../packages/domain/src/cast-garment-policy.js";
import { applyOutfitChange, decideClothing, outfitHolds, outfitItem, outfitItems } from "../../packages/domain/src/cast-outfit.js";

const cast: FactSubject[] = [["Kai", "they"], ["Mara", "she"], ["Tom", "he"], ["Elena", "she"], ["Anders", "he"]].map(([name, pronouns]) => ({ characterId: name!, names: [name!], pronouns: pronouns as "they" }));
/** Who has the garment on, or took it off, when a model says so about each person in turn. "?": the story does not say whom it means. */
function answer(turn: string, item: string, worn: boolean): string {
  const paragraphs = turn.split("\n"), quoteOf = (paragraph: string) => paragraph.split(/(?<=[.!?]["”]?) (?=\S)/u).findLast((sentence) => sentence.includes(item));
  const at = paragraphs.findLastIndex((paragraph) => quoteOf(paragraph) !== undefined);
  return cast.flatMap((subject) => {
    const { kind } = decideGarmentV3({ before: paragraphs.slice(0, at).join("\n"), paragraph: paragraphs[at]!, after: paragraphs.slice(at + 1).join("\n"), quote: quoteOf(paragraphs[at]!)!, item, worn, subject,
      others: cast.filter((other) => other !== subject), pointOfViewCharacterId: "Kai" });
    return kind === "publish" ? [subject.characterId] : kind === "review" ? [`${subject.characterId}?`] : [];
  }).join(" ");
}

describe("a garment in the prose of a story", () => {
  it.each([
    ["You reach for your red jacket, pulling it on and fastening it against the draft.", "red jacket", "Kai"],
    ["Tom reaches for a yellow raincoat by the door, pulling the waterproof fabric over his black waistcoat.", "yellow raincoat", "Tom"],
    ["Tom reaches for his felt hat and pulls it low over his brow.", "felt hat", "Tom"],
    ["Mara thinks for a moment, pulling on her coat.", "coat", "Mara"],
    ["As you sort the lamps, Elena appears from the shadows, her navy coat wrapped tight around her.", "navy coat", "Elena"],
    ["Mara comes out of the dressing room, her costume replaced by blue overalls and a plain white T-shirt.", "plain white T-shirt", "Mara"],
    ["Elena stands at the desk, her navy coat draped over a grey dress.", "navy coat", "Elena"],
    ["Mara wipes her hands on her linen apron.", "linen apron", "Mara"],
    ["You dry off, find a clean shirt in the locker and button it up.", "clean shirt", "Kai"],
    ["Without a word, Tom puts on his cap.", "cap", "Tom"],
    ["Before you leave, you put on the thick coat.", "thick coat", "Kai"],
    ["When the bell rings, Mara slips into the velvet gown.", "velvet gown", "Mara"],
    ["Tom steps out in a wool cap he bought years ago.", "wool cap", "Tom"],
    ["Mara steps on stage in a red gown.", "red gown", "Mara"],
    ["Tom wraps his jacket around Elena.", "jacket", "Elena"],
    ["You lend Anders your gloves, and he puts them on.", "gloves", "Anders"],
    ["Tom finds a straw hat in the box.\nHe plops the hat onto his head and bows to Mara.", "hat", "Tom"],
    ["Tom lifts the straw hat from his own head and plops it onto yours.", "straw hat", "Kai"],
    ["Mara goes back to her easel while you tidy up, the felt hat still perched crookedly atop your head.", "felt hat", "Kai"],
    ["Mara goes back to her easel, the felt hat resting low on your brow.", "felt hat", "Kai"],
    ["Mara goes back to her easel, the felt hat still sitting on Tom's head.", "felt hat", "Tom"],
    ["You go back to the easel, a pair of goggles perched on Mara's nose.", "goggles", "Mara"],
    ["Mara smiles at you, the felt hat still perched on her head.", "felt hat", "Mara"]
  ])("is on: %s", (turn, item, who) => { expect(answer(turn, item, true)).toBe(who); });

  it.each([
    ["When Mara comes back, the overalls are gone.", "overalls", "Mara"],
    ["Tom steps inside, shaking off the rain.\n“She holds,” he says.\nHe peels off the sodden yellow coat.", "yellow coat", "Tom"],
    ["You help Elena out of her wet coat.", "wet coat", "Elena"],
    ["Anders is tired. You move to the breastplate, carefully lifting the metal from his shoulders.", "breastplate", "Anders"],
    ["Tom sits by the fire. Anders comes in and hangs his coat on a nail.", "coat", "Anders"],
    ["Mara no longer wears the crown.", "crown", "Mara"],
    ["Tom wraps his jacket around Elena.", "jacket", "Tom"]
  ])("is off: %s", (turn, item, who) => { expect(answer(turn, item, false)).toBe(who); });
  it.each([
    ["You slide your grey cloak off your shoulders and hang it on the iron hook.", "grey cloak", "Kai"], ["Mara slips off her gown behind the screen.", "gown", "Mara"], ["Tom peels off the wet coat.", "wet coat", "Tom"],
    ["Mara changes out of her overalls.", "overalls", "Mara"], ["Tom lifts the hat from his head and bows.", "hat", "Tom"], ["Mara lets the shawl slide from her shoulders.", "shawl", "Mara"], ["Tom sheds his raincoat at the door.", "raincoat", "Tom"],
    ["You unclasp the cloak and toss it onto the bench.", "cloak", "Kai"], ["Mara unbuttons her cardigan and lets it fall to the floor.", "cardigan", "Mara"]
  ])("is off and no proof that somebody wears it: %s", (turn, item, who) => { expect([answer(turn, item, false), answer(turn, item, true)]).toEqual([who, ""]); });
  it.each([
    ["Tom takes off his cap and puts it on Mara's head.", "cap", "Mara"], ["Tom takes off his cap, wipes his brow and puts it back on.", "cap", "Tom"], ["A pair of goggles dangles from Mara's neck.", "goggles", "Mara"], ["Mara unbuttons her cardigan.", "cardigan", "Mara"],
    ["Tom brushes the sawdust off his apron.", "apron", "Tom"], ["Mara wears her blouse off the shoulder.", "blouse", "Mara"]
  ])("is still on: %s", (turn, item, who) => { expect(answer(turn, item, true)).toBe(who); });

  it("follows a garment through the paragraphs of a turn", () => {
    const turn = "Elena shivers by the door.\nYou take a thick cardigan from the chair and hold it out to her.\n“Here,” you say.\nShe pulls it over her shoulders.";
    expect(answer(turn, "thick cardigan", true)).toBe("Elena");
    const quoted = (quote: string, item: string) => cast.filter((subject) => decideGarmentV3({ before: turn.slice(0, turn.lastIndexOf("\n")), paragraph: turn.slice(turn.lastIndexOf("\n") + 1), quote, item, worn: true, subject,
      others: cast.filter((other) => other !== subject), pointOfViewCharacterId: "Kai" }).kind === "publish").map((subject) => subject.characterId);
    expect(quoted("She pulls it over her shoulders.", "thick cardigan")).toEqual(["Elena"]);
    expect(quoted("She pulls it over her shoulders.", "red cloak")).toEqual([]);
  });

  it("does not give a garment to the person who closes it on somebody else, or who only sees it hang", () => {
    const closing = (turn: string, quote: string) => cast.filter((subject) => decideGarmentV3({ before: "", paragraph: turn, after: "", quote, item: "red coat", worn: true, subject, others: cast.filter((other) => other !== subject), pointOfViewCharacterId: "Kai" }).kind === "publish").map((subject) => subject.characterId);
    expect(closing("You hold the red coat open, and Mara steps into it. You fasten the buttons.", "You fasten the buttons.")).toEqual([]);
    expect(closing("You help Mara, and the red coat settles over her shoulders. You adjust the collar.", "You adjust the collar.")).toEqual([]);
    expect(closing("You find the red coat and step into it. You fasten the buttons.", "You fasten the buttons.")).toEqual(["Kai"]);
    expect(closing("The red coat is old and heavy. You button it and fasten the collar.", "You button it and fasten the collar.")).toEqual(["Kai"]);
    expect(["You walk to the racks, where a heavy coat hangs, shimmering in the light.", "You walk to the racks, where a coat of velvet hangs."].map((turn) => answer(turn, "coat", true))).toEqual(["", ""]);
  });

  it("says when the story does not tell whom it means", () => {
    expect(answer("Mara looks at Elena. She buttons her cardigan.", "cardigan", true)).toBe("Mara? Elena?");
    expect(answer("Elena pins the hem of Mara's gown.", "gown", true)).toBe("Mara?");
    expect(answer("Everyone pulls on a mask.", "mask", true).split(" ")).toHaveLength(cast.length);
    expect(answer("Elena has changed. The grey dress is gone.", "grey dress", false)).toContain("Elena?");
  });

  it.each([
    ["Tom shows Mara the red cloak from last season.", "red cloak"], ["If the rain stops, you will not need the coat.", "coat"], ["Mara considers wearing the blue dress.", "blue dress"], ["Elena wonders whether the grey coat would suit her.", "grey coat"],
    ["You remember the uniform you wore as a cadet.", "uniform"], ["In the painting a woman wears a yellow gown.", "yellow gown"], ["On the screen, the hero rides into town. The sun catches his white hat.", "white hat"], ["Mara no longer wears the crown.", "crown"],
    ["A stranger in a red hat greets Tom.", "red hat"], ["Tom sits down, his steel helmet resting on the bench beside him.", "steel helmet"], ["The heavy fabric of Tom's navy jacket lies draped across your knees.", "navy jacket"], ["You move to the chain mail.", "chain mail"],
    ["The heat wraps around you like a blanket.", "blanket"], ["Tom carries the costume to the stage. Mara waits there. She tries on the hat.", "costume"], ["Mara no longer reaches for it. “Wear the blue dress,” she says.", "blue dress"]
  ])("is on nobody: %s", (turn, item) => { expect(answer(turn, item, true)).toBe(""); });
  it("is not taken off by somebody without a name", () => { expect(answer("The porter takes off his cap and bows to Tom.", "cap", false)).toBe(""); });
});

describe("the outfit after a turn", () => {
  const change = (current: string, tookOff: string[], wears: string[], all = false) => { const result = applyOutfitChange(current, { all, tookOff, wears }); return result.kind === "changed" ? `${result.value}${result.unclear ? " (unclear)" : ""}` : result.kind; };
  it.each([
    ["the coat is the raincoat of the list", "yellow raincoat, black waistcoat", ["sodden yellow coat"], [], "black waistcoat"], ["a waistcoat is no coat", "black waistcoat, shirt", ["coat"], [], "unclear"],
    ["the dress is the gown", "green gown, shoes", [], ["the dress"], "unchanged"], ["another colour is another one", "green gown", [], ["blue dress"], "blue dress"], ["a dry shirt is a new one", "T-shirt, cardigan", [], ["a dry shirt"], "dry shirt, cardigan"],
    ["a dressing gown is no dress", "quilted dressing gown, shirt", [], ["blue dress"], "blue dress, shirt"], ["adjectives stay together", "shirt", [], ["a long, flowing green gown"], "long flowing green gown, shirt"]
  ] as const)("knows that %s", (_name, current, off, on, expected) => { expect(change(current, [...off], [...on])).toBe(expected); });
  it("keeps the better description after a complete change", () => { expect(change("long green gown, crown", [], ["green gown"], true)).toBe("long green gown");
    expect([change("long green gown", [], ["green silk gown"], true), change("long green gown", [], ["green silk gown"]), change("long green gown", [], ["fresh green gown"]), change("long green gown", [], ["red silk gown"])])
      .toEqual(["unchanged", "unchanged", "fresh green gown", "red silk gown"]);
  });
  it("knows which coat is meant by its fabric", () => {
    const change = (current: string, item: string) => { const quote = `Tom peels off the ${item}.`; const result = decideClothing({ change: { wears: [], tookOff: [{ item, quote, paragraphId: "p1" }], whole: false }, paragraphs: new Map([["p1", quote]]), current, subject: cast[2]!, others: cast.filter((other) => other !== cast[2]), pointOfViewCharacterId: "Kai" }); return result.kind === "changed" ? result.value : result.kind; };
    expect(change("yellow raincoat, black waistcoat, shirt", "heavy, waxed fabric")).toBe("black waistcoat, shirt");
    expect(change("grey cloak, shirt", "heavy wool")).toBe("shirt");
    expect(change("yellow raincoat, shirt", "heavy waterproof jacket")).toBe("shirt");
    expect([change("yellow raincoat, shirt", "red jacket"), change("yellow raincoat, shirt", "spare jacket"), change("yellow raincoat, red jacket, shirt", "heavy waterproof cape")]).toEqual(["unclear", "unclear", "unclear"]);
    expect([change("grey cloak, brown coat, shirt", "heavy wool"), change("shirt, trousers", "heavy wool"), change("grey cloak, shirt", "scarf")]).toEqual(["unclear", "unclear", "unclear"]);
  });

  it("does not take a placeholder for a garment", () => {
    expect(["n/a", "N/A.", "none", "unknown", "not mentioned", "straw hat, n/a", "-", "nonesuch cap"].map(outfitItems)).toEqual([[], [], [], [], [], ["straw hat"], [], ["nonesuch cap"]]);
    // "A" stands in nearly every sentence, so "n/a" looked like a garment that the story names.
    const line = "Tom buys a map.", on = "Tom puts on a red scarf.";
    expect(after([line], [["n/a", line]], [])).toBe("refused");
    expect(after([line, on], [["red scarf", on], ["n/a", line]], [["none", line]])).toBe("red scarf, black waistcoat, shirt");
  });

  it("does not take an adjective for a garment", () => {
    expect(outfitItems("a sweeping, long green gown, a wide, weathered hat")).toEqual(["sweeping long green gown", "wide weathered hat"]);
    expect(outfitItems("stockings, a stocking, leggings, tweed, a belt")).toEqual(["stockings", "stocking", "leggings", "tweed", "belt"]);
  });

  it("reads adjectives with a comma as one item", () => {
    expect(outfitItems("long, flowing green gown, silver shoes")).toEqual(["long flowing green gown", "silver shoes"]);
    expect(outfitHolds("black waistcoat", "coat")).toBe(false);
    expect(["the green silk of her gown", "the heavy fabric of his navy coat", "a dress of green silk", "a pair of old boots"].map(outfitItem)).toEqual(["green silk gown", "heavy navy coat", "dress of green silk", "old boots"]);
  });

  /** What Tom wears after the turn, by the words of the answer. */
  const after = (paragraphs: string[], wears: [string, string][], tookOff: [string, string][], current = "black waistcoat, shirt") => {
    const texts = new Map(paragraphs.map((text, index) => [`p${index + 1}`, text])), cited = (items: [string, string][]) => items.map(([item, quote]) => ({ item, quote, paragraphId: [...texts].find(([, text]) => text.includes(quote))![0] }));
    const result = decideClothing({ change: { wears: cited(wears), tookOff: cited(tookOff), whole: false }, paragraphs: texts, current, subject: cast[2]!, others: cast.filter((person) => person !== cast[2]), pointOfViewCharacterId: "Kai" });
    return result.kind === "changed" ? `${result.value}${result.unclear ? " (unclear)" : ""}` : result.kind;
  };
  const home = ["Tom steps inside, his yellow raincoat dripping.", "He peels off the wet coat and hangs it by the door."];
  it("counts what the turn says last about a garment that comes on and off", () => {
    expect(after(home, [["yellow raincoat", "his yellow raincoat dripping"]], [["wet coat", "He peels off the wet coat"]])).toBe("unchanged");
    expect(after(home, [["yellow raincoat", "his yellow raincoat dripping"]], [["wet coat", "He peels off the wet coat"]], "yellow raincoat, shirt")).toBe("shirt");
    // The other way round it is on in the end.
    const again = ["Tom takes off his cap and wipes his brow.", "Then he puts the cap back on."];
    expect(after(again, [["cap", "he puts the cap back on"]], [["cap", "Tom takes off his cap"]], "cap, shirt")).toBe("unchanged");
  });
  it("keeps a new garment when the story does not show that it came off", () => {
    const on = "Tom puts on a red parka.", kept = "red parka, black waistcoat, shirt (unclear)";
    for (const later of ["Tomorrow he will take off the red parka.", "\"Take off the red parka,\" says Mara.", "Mara takes off her red parka."]) {
      expect(after([on, later], [["red parka", on]], [["red parka", later]]), later).toBe(kept);
    }
    // The quote is not in the paragraph that the answer names.
    const wrong = decideClothing({ change: { wears: [{ item: "red parka", quote: on, paragraphId: "p1" }], tookOff: [{ item: "red parka", quote: "He takes off the red parka.", paragraphId: "p2" }], whole: false },
      paragraphs: new Map([["p1", on], ["p2", "He waits at the door."]]), current: "shirt", subject: cast[2]!, others: cast.filter((person) => person !== cast[2]), pointOfViewCharacterId: "Kai" });
    expect(wrong).toMatchObject({ kind: "changed", value: "red parka, shirt", unclear: true });
    // Of a garment that he wore before the turn, nothing changed.
    expect(after(["Tom buttons his red parka.", "Tomorrow he will take off the red parka."], [["red parka", "Tom buttons his red parka."]], [["red parka", "Tomorrow he will take off the red parka."]], "red parka, shirt")).toBe("unchanged");
    expect(after([on, "At home he takes off the red parka."], [["red parka", on]], [["red parka", "At home he takes off the red parka."]])).toBe("unchanged");
  });
  it("lets somebody else take a garment off again", () => {
    const on = "Mara plops the straw hat onto Tom's head.", off = "Mara laughs and finally removes the hat, setting it back into the box.";
    expect(after([on, "Tom waits.", off], [["straw hat", on]], [["straw hat", off]])).toBe("unchanged");
    // He had it on before the turn.
    expect(after(["Tom adjusts his straw hat.", off], [["straw hat", "Tom adjusts his straw hat."]], [["straw hat", off]], "straw hat, shirt")).toBe("shirt");
    // The answer gives him the hat of somebody else, so nobody took off his own.
    expect(after(["Mara puts on a straw hat.", off], [["straw hat", "Mara puts on a straw hat."]], [["straw hat", off]], "straw hat, shirt")).toBe("refused");
    for (const other of ["Mara takes off her hat.", "Tomorrow Mara will remove the hat."]) expect(after([on, other], [["straw hat", on]], [["straw hat", other]]), other).toBe("straw hat, black waistcoat, shirt (unclear)");
  });
  it("takes a garment off once, however often the answer names it", () => {
    const hook = ["Tom slides his grey coat off his shoulders and hangs it on the hook.", "He pulls on a red jacket."];
    const took: [string, string][] = [["grey coat", "Tom slides his grey coat off his shoulders"], ["coat", "hangs it on the hook"]], on: [string, string] = ["red jacket", "He pulls on a red jacket."];
    expect(after(hook, [on], took, "grey coat, shirt")).toBe("red jacket, shirt");
    // The answer puts the coat in both lists, and the sentence only takes it off.
    expect(after(hook, [["grey coat", "Tom slides his grey coat off his shoulders"], on], took.slice(0, 1), "grey coat, shirt")).toBe("red jacket, shirt");
  });
  it("knows what a new garment replaces, also when the answer leaves that out", () => {
    const old = "blue overalls, T-shirt, grey scarf", costume = "Tom steps out from behind the curtain. The blue overalls are gone, replaced by a heavy, dark brown costume.";
    expect(after([costume], [["dark brown costume", "replaced by a heavy, dark brown costume"]], [], old)).toBe("dark brown costume, grey scarf");
    expect(after(["Tom comes back in a red costume."], [["red costume", "Tom comes back in a red costume."]], [], old)).toBe("red costume, grey scarf");
    expect(after(["Tom pulls a red costume over his T-shirt."], [["red costume", "Tom pulls a red costume over his T-shirt."]], [], "T-shirt, jeans")).toBe("red costume, T-shirt, jeans");
    expect(after(["Tom comes back in a red costume that flows over the floor."], [["red costume", "Tom comes back in a red costume that flows over the floor."]], [], old)).toBe("red costume, grey scarf");
    expect(after(["Tom ties the robe."], [["robe", "Tom ties the robe."]], [], "pyjamas, socks")).toBe("robe, pyjamas, socks");
    expect(after(["Tom trades his wet cloak for a red jacket."], [["red jacket", "Tom trades his wet cloak for a red jacket."]], [], "grey cloak, shirt")).toBe("red jacket, shirt");
  });
  it("trusts the answer where the story only says he or she", () => {
    expect(after(["Tom nods to Anders.", "He shrugs into a green parka."], [["green parka", "He shrugs into a green parka."]], [])).toBe("green parka, black waistcoat, shirt");
    expect(after(["Tom nods to Mara.", "She shrugs into a green parka."], [["green parka", "She shrugs into a green parka."]], [])).toBe("refused");
  });
});
