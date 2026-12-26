import { describe, expect, it } from "vitest";
import { decideFactV2, factSentences, namesActualPersonV2, sentenceNamingActualPerson, statesValueV2, type CastStatus, type FactSubject } from "../../packages/domain/src/cast-fact-policy.js";
import { decideGarmentV3 } from "../../packages/domain/src/cast-garment-policy.js";
import { applyOutfitChange, decideClothing, garmentWord, outfitItems } from "../../packages/domain/src/cast-outfit.js";
import type { CastTrackedField } from "../../packages/contracts/src/campaign-cast.js";

const person = (name: string, pronouns: FactSubject["pronouns"]): FactSubject => ({ characterId: name.toLowerCase(), names: [name], pronouns });
const people = { Mara: person("Mara", "she"), Tom: person("Tom", "he"), Elena: person("Elena", "she"), Ren: person("Ren", "they"), Wren: person("Wren", null), Kai: person("Kai", "they") };
type Name = keyof typeof people;
function decide(paragraph: string, who: Name, field: CastTrackedField, value: string, options: { status?: CastStatus; mode?: "fact" | "claim"; quote?: string } = {}) {
  const decision = decideFactV2({ paragraph, quote: options.quote ?? paragraph, field, value, mode: options.mode ?? "fact", subject: people[who],
    others: Object.values(people).filter((item) => item !== people[who]), pointOfViewCharacterId: "kai", ...(options.status ? { currentStatus: options.status } : {}) });
  return decision.kind;
}

describe("sentence_v2 fact rules", () => {
  it.each<[string, Name, CastTrackedField, string, "publish" | "review" | "drop"]>([
    ["Mara limps to the gate. \"I'm fine,\" she says.", "Mara", "state.condition", "limps", "publish"],
    ["\"Mara is dead,\" said Tom.", "Mara", "state.status", "dead", "review"],
    ["Mara is wounded, as if the fall had not been enough.", "Mara", "state.condition", "wounded", "publish"],
    ["She moves as if her leg were broken.", "Mara", "state.condition", "broken", "drop"],
    ["She moves as if her leg were broken.", "Mara", "state.condition", "broken leg", "drop"],
    ["If Mara is wounded, we stop.", "Mara", "state.condition", "wounded", "drop"],
    ["Mara was not hurt. Tom was bleeding.", "Tom", "state.condition", "bleeding", "publish"],
    ["Mara met Elena. She was bleeding.", "Mara", "state.condition", "bleeding", "drop"],
    ["Mara met Elena. She was bleeding.", "Elena", "state.condition", "bleeding", "drop"],
    ["Mara sat down. She was bleeding.", "Mara", "state.condition", "bleeding", "publish"],
    ["Mara dreamed that Tom was dead.", "Tom", "state.status", "dead", "drop"],
    ["Tom drew one last breath and was gone.", "Tom", "state.status", "dead", "publish"],
    ["Mara, dead tired, sat down.", "Mara", "state.status", "dead", "drop"],
    ["You pull on the grey cloak.", "Kai", "state.clothing", "grey cloak", "publish"],
    ["Mara came in. Her hair was red.", "Mara", "appearance.hair", "red", "drop"],
    ["Mara's hair is red.", "Mara", "appearance.hair", "red", "publish"]
  ])("%s → %s %s %s: %s", (paragraph, who, field, value, expected) => {
    expect(decide(paragraph, who, field, value)).toBe(expected);
  });

  it.each<[string, Name, string, "publish" | "drop"]>([
    ["Mara and Tom were wounded.", "Tom", "wounded", "publish"],
    ["Mara wounded Tom.", "Mara", "wounded", "drop"],
    ["Mara's horse was wounded.", "Mara", "wounded", "drop"],
    ["Mara's left arm is bandaged.", "Mara", "bandaged", "publish"],
    ["Mara carried Tom home, bleeding.", "Mara", "bleeding", "drop"],
    ["Mara sat down, bleeding.", "Mara", "bleeding", "publish"],
    ["The lamp beside Mara is broken.", "Mara", "broken", "drop"],
    ["Mara is nearly unconscious.", "Mara", "unconscious", "drop"],
    ["Mara would be exhausted.", "Mara", "exhausted", "drop"],
    ["Mara isn't hurt.", "Mara", "hurt", "drop"],
    ["Even if Tom objects, Mara is exhausted.", "Mara", "exhausted", "publish"],
    ["Tom said Mara was wounded.", "Mara", "wounded", "drop"],
    ["Mara was wounded, Tom said.", "Mara", "wounded", "drop"],
    ["Mara has a fever.", "Mara", "fever", "publish"],
    ["Mara has no fever.", "Mara", "fever", "drop"],
    ["A stranger nodded at Mara. She was bleeding.", "Mara", "bleeding", "drop"],
    ["Mara met Isolde. She was bleeding.", "Mara", "bleeding", "drop"],
    ["Mara reached Harrow. She was bleeding.", "Mara", "bleeding", "publish"]
  ])("condition: %s → %s %s: %s", (paragraph, who, value, expected) => {
    expect(decide(paragraph, who, "state.condition", value)).toBe(expected);
  });

  it.each<[string, Name, CastStatus, CastStatus | undefined, "publish" | "review" | "drop"]>([
    ["Tom was killed at the ford.", "Tom", "dead", undefined, "publish"],
    ["Mara killed Tom.", "Tom", "dead", undefined, "publish"],
    ["Mara did not kill Tom.", "Tom", "dead", undefined, "drop"],
    ["Mara killed Tom's horse.", "Tom", "dead", undefined, "drop"],
    ["Tom is dying.", "Tom", "dead", undefined, "drop"],
    ["They left Tom for dead.", "Tom", "dead", undefined, "drop"],
    ["Tom left the room.", "Tom", "departed", undefined, "drop"],
    ["Tom left the city for good.", "Tom", "departed", undefined, "publish"],
    ["Tom left the city, never to return.", "Tom", "departed", undefined, "publish"],
    ["Nobody knows where Tom is.", "Tom", "missing", undefined, "publish"],
    ["Tom is missing a glove.", "Tom", "missing", undefined, "drop"],
    ["The letter said that Tom was dead.", "Tom", "dead", undefined, "review"],
    ["Tom is alive.", "Tom", "alive", undefined, "drop"],
    ["Tom is alive.", "Tom", "alive", "missing", "publish"],
    ["Tom came back at noon.", "Tom", "alive", "departed", "publish"],
    ["Tom is alive.", "Tom", "alive", "dead", "review"],
    ["Tom left the city for good.", "Tom", "departed", "dead", "review"],
    ["You died.", "Kai", "dead", undefined, "publish"],
    ["Mara and Tom are dead.", "Mara", "dead", undefined, "publish"],
    ["Mara and Tom are dead.", "Tom", "dead", undefined, "publish"],
    ["Mara and Tom are dead.", "Elena", "dead", undefined, "drop"],
    ["Mara and Tom are missing.", "Tom", "missing", undefined, "publish"],
    ["Mara and Tom left the village for good.", "Tom", "departed", undefined, "publish"],
    ["Mara and Tom are alive.", "Tom", "alive", "missing", "publish"],
    ["Mara and Tom's horse are dead.", "Tom", "dead", undefined, "drop"],
    ["Mara and Tom's back is broken.", "Tom", "alive", "missing", "drop"],
    ["The letter said that Mara and Tom were dead.", "Tom", "dead", undefined, "review"],
    ["\"He is dead,\" said Mara. Tom nodded.", "Tom", "dead", undefined, "drop"]
  ])("status: %s → %s %s (was %s): %s", (paragraph, who, value, status, expected) => {
    expect(decide(paragraph, who, "state.status", value, status ? { status } : {})).toBe(expected);
  });

  it("lets a pronoun mean a character that this turn introduces, who has no identity yet", () => {
    const elena: FactSubject = { characterId: "", names: ["Elena"], pronouns: null };
    const read = (paragraph: string, subject: FactSubject, others: FactSubject[]) => decideFactV2({ paragraph, quote: paragraph, field: "state.condition", value: "bleeding", mode: "fact",
      subject, others, pointOfViewCharacterId: "kai" }).kind;
    expect(read("Elena sat down. She was bleeding.", elena, [people.Mara, people.Tom])).toBe("publish");
    expect(read("Elena met Mara. She was bleeding.", elena, [people.Mara])).toBe("drop");
    expect(read("Mara sat down. She was bleeding.", elena, [people.Mara])).toBe("drop");
    expect(read("Elena met Isa. She was bleeding.", elena, [{ characterId: "unrecorded:0", names: ["Isa"], pronouns: null }])).toBe("drop");
  });

  // Figures of speech, tales, conditions, other times and other people. None of them is a present fact about the subject.
  it.each<[string, string, string, string]>([
    ["Mara was wounded in the first war.", "Mara", "state.condition", "wounded"],
    ["Mara had been wounded before.", "Mara", "state.condition", "wounded"],
    ["By spring Mara was healed, but that day Mara was wounded.", "Mara", "state.condition", "healed"],
    ["No one believed Mara was wounded.", "Mara", "state.condition", "wounded"],
    ["It was not true that Mara was wounded.", "Mara", "state.condition", "wounded"],
    ["Mara was wounded only in pride.", "Mara", "state.condition", "wounded"],
    ["The song tells how Mara was wounded.", "Mara", "state.condition", "wounded"],
    ["Mara was once unconscious here.", "Mara", "state.condition", "unconscious"],
    ["Tom thinks Mara is dead.", "Mara", "state.status", "dead"],
    ["Tom convinced the court that Mara was dead.", "Mara", "state.status", "dead"],
    ["Everyone assumed Mara was dead.", "Mara", "state.status", "dead"],
    ["To the council, Mara was dead.", "Mara", "state.status", "dead"],
    ["Mara was dead to him.", "Mara", "state.status", "dead"],
    ["Mara is dead wrong.", "Mara", "state.status", "dead"],
    ["Mara died a little inside.", "Mara", "state.status", "dead"],
    ["Mara died in the third act.", "Mara", "state.status", "dead"],
    ["Mara was killed in every version of the tale.", "Mara", "state.status", "dead"],
    ["Mara was almost killed.", "Mara", "state.status", "dead"],
    ["Mara was killed, or so it seemed.", "Mara", "state.status", "dead"],
    ["Mara took one last look at the sea.", "Mara", "state.status", "dead"],
    ["Mara takes a final bow.", "Mara", "state.status", "dead"],
    ["Mara left her coat for good.", "Mara", "state.status", "departed"],
    ["Mara left Tom for good.", "Mara", "state.status", "departed"],
    ["Mara went home for good measure.", "Mara", "state.status", "departed"],
    ["Mara is missing the point.", "Mara", "state.status", "missing"],
    ["Mara is missing home.", "Mara", "state.status", "missing"],
    ["Mara went missing as a child.", "Mara", "state.status", "missing"],
    ["When Mara is wounded, she hides it.", "Mara", "state.condition", "wounded"],
    ["Whenever it rains, Mara is exhausted.", "Mara", "state.condition", "exhausted"],
    ["Until Mara is exhausted, the trial goes on.", "Mara", "state.condition", "exhausted"],
    ["Before Mara is wounded again, we leave.", "Mara", "state.condition", "wounded"],
    ["Mara stood in for Tom.", "Mara", "state.location", "Tom"],
    ["Mara was in her element.", "Mara", "state.location", "element"],
    ["Mara was on fire.", "Mara", "state.location", "fire"],
    ["Mara sat on the story for years.", "Mara", "state.location", "story"],
    ["Mara reached the end of her patience.", "Mara", "state.location", "end of her patience"],
    ["Mara reached an agreement.", "Mara", "state.location", "agreement"],
    ["Mara enters the conversation.", "Mara", "state.location", "conversation"],
    ["Mara was at a loss.", "Mara", "state.location", "loss"],
    ["Mara wore the look of a beaten dog and Tom's cloak.", "Mara", "state.clothing", "cloak"],
    ["Mara was sick of the noise.", "Mara", "state.condition", "sick"],
    ["Mara was tired of waiting.", "Mara", "state.condition", "tired"],
    ["Mara was hungry for revenge.", "Mara", "state.condition", "hungry"],
    ["Mara was blind to it.", "Mara", "state.condition", "blind"],
    ["Mara is weak with numbers.", "Mara", "state.condition", "weak"],
    ["Mara was hurt by his words.", "Mara", "state.condition", "hurt"],
    ["Mara's eyes are blind windows.", "Mara", "state.condition", "blind"],
    ["Mara and the guard fought. She was bleeding.", "Mara", "state.condition", "bleeding"],
    ["Mara held the portrait. She was bleeding in it.", "Mara", "state.condition", "bleeding"],
    ["Mara washed the corpse. She was dead.", "Mara", "state.status", "dead"],
    ["Mara looked at her mother. She was dead.", "Mara", "state.status", "dead"],
    ["Mara wept over Queen Ysolde. She was dead.", "Mara", "state.status", "dead"],
    ["Mara fed the cat. She was dead by morning.", "Mara", "state.status", "dead"],
    ["You are dead if you stay.", "Kai", "state.status", "dead"],
    ["You are dead unless you run.", "Kai", "state.status", "dead"],
    ["You are dead meat.", "Kai", "state.status", "dead"],
    ["Make Tom believe you are wounded.", "Kai", "state.condition", "wounded"],
    ["Had Tom been faster, Mara was dead.", "Mara", "state.status", "dead"],
    ["Tom claims that the arrow missed and Mara is wounded.", "Mara", "state.condition", "wounded"],
    ["Mara is wounded in the painting.", "Mara", "state.condition", "wounded"],
    ["Mara killed Tom in the game of cards.", "Tom", "state.status", "dead"],
    ["Mara killed Tom with kindness.", "Tom", "state.status", "dead"],
    ["Tomorrow Mara is at the gate.", "Mara", "state.location", "gate"],
    ["Yesterday Mara was at the gate.", "Mara", "state.location", "gate"],
    ["Mara was at the gate yesterday.", "Mara", "state.location", "gate"],
    ["Mara used to be exhausted.", "Mara", "state.condition", "exhausted"],
    ["Mara was exhausted last night.", "Mara", "state.condition", "exhausted"],
    ["Mara wants nothing.", "Mara", "story.goals", "nothing"],
    ["Mara was nowhere to be found in the archives.", "Mara", "state.status", "missing"],
    ["Mara returned the book.", "Mara", "state.status", "alive"],
    ["Mara returned fire.", "Mara", "state.status", "alive"],
    ["Mara is back to back with Tom.", "Mara", "state.status", "alive"]
  ])("never publishes: %s", (paragraph, who, field, value) => {
    expect(decide(paragraph, who as "Mara", field as "state.status", value, value === "alive" ? { status: "missing" } : {})).not.toBe("publish");
  });

  it("reads location from presence and arrival, not from a direction or a look", () => {
    expect(decide("Mara stands at the gate.", "Mara", "state.location", "gate")).toBe("publish");
    expect(decide("Mara enters the old mill.", "Mara", "state.location", "mill")).toBe("publish");
    expect(decide("Mara looks at the castle.", "Mara", "state.location", "castle")).toBe("drop");
    expect(decide("Mara walks toward the castle.", "Mara", "state.location", "castle")).toBe("drop");
    expect(decide("Mara is in trouble.", "Mara", "state.location", "trouble")).toBe("drop");
  });

  it("ends a dream when somebody wakes", () => {
    expect(decide("In the dream the hall burned. Tom was wounded.", "Tom", "state.condition", "wounded")).toBe("drop");
    expect(decide("In the dream the hall burned. Then you woke. Tom was wounded.", "Tom", "state.condition", "wounded")).toBe("publish");
  });

  it("marks speech across sentences, curly quotes and dialogue that a dash opens", () => {
    const long = factSentences("“Listen. Tom is hurt.” Mara ran.");
    expect(long.map((sentence) => sentence.text.trim())).toEqual(["“Listen. Tom is hurt.”", "Mara ran."]);
    expect(long[0]!.speech).toEqual([{ start: 0, end: 22 }]);
    expect(decide("— Tom is hurt, she said.", "Tom", "state.condition", "hurt")).toBe("drop");
    expect(decide("‘Tom is hurt,’ she said. Tom's hand is bleeding.", "Tom", "state.condition", "bleeding")).toBe("publish");
    expect(decide("\"Tom is hurt.", "Tom", "state.condition", "hurt")).toBe("drop");
  });

  it("checks names and values for review by clause, not by paragraph", () => {
    const comparison = "Mara is wounded, as if the fall had not been enough.";
    expect(namesActualPersonV2(comparison, comparison, ["Mara"])).toBe(true);
    expect(namesActualPersonV2("If Mara comes, hide.", "If Mara comes, hide.", ["Mara"])).toBe(false);
    expect(sentenceNamingActualPerson("The door opens before Mara steps inside. \"Mara is late,\" you say. Mara's chair is empty. Mara smiles.", ["Mara"])).toBe("Mara smiles.");
    expect(sentenceNamingActualPerson("If Mara comes, hide. \"Mara is late,\" you say. Mara's chair is empty.", ["Mara"])).toBeNull();
    expect(statesValueV2(comparison, comparison, "wounded")).toBe(true);
    expect(statesValueV2("If Mara is wounded, we stop.", "If Mara is wounded, we stop.", "wounded")).toBe(false);
    expect(statesValueV2("Mara is not wounded.", "Mara is not wounded.", "wounded")).toBe(false);
  });
});

describe("one reported garment", () => {
  const you = { characterId: "you", names: ["Marian"], pronouns: "she" as const }, tom = { characterId: "tom", names: ["Tom", "Tom Reed"], pronouns: "he" as const }, ada = { characterId: "ada", names: ["Ada"], pronouns: "she" as const };
  const people = { you, tom, ada };
  const says = (paragraph: string, item: string, who: keyof typeof people, worn = true, alsoCalled?: string) => decideGarmentV3({ paragraph, quote: paragraph, item, worn, subject: people[who],
    others: Object.values(people).filter((person) => person !== people[who]), pointOfViewCharacterId: "you", ...(alsoCalled ? { alsoCalled } : {}) }).kind === "publish";
  /** Each sentence with the one person who wears the garment afterwards, or who took it off. */
  it.each([
    ["You button your long grey cloak.", "long grey cloak", "you"],
    ["Tom shrugs into a sheepskin coat.", "sheepskin coat", "tom"],
    ["Tom helps you into a dark coat.", "dark coat", "you"],
    ["You help Tom into a dark coat.", "dark coat", "tom"],
    ["Ada drapes a shawl over Tom's shoulders.", "shawl", "tom"],
    ["Back in your room you swap the gown for a dark riding coat.", "dark riding coat", "you"],
    ["In your room Tom puts on a dark coat.", "dark coat", "tom"],
    ["In the small room Tom puts on his coat while you wait.", "coat", "tom"],
    ["After the walk with Tom you put on a hat.", "hat", "you"],
    ["Behind Tom you put on a hat.", "hat", "you"],
    ["Tom packs while you wait, and puts on a coat.", "coat", "tom"],
    ["Dressed in a green gown, Ada greets Tom.", "green gown", "ada"],
    ["You take the coat from its hook and put it on.", "coat", "you"],
    ["You take off your grey cloak and lay it around Tom's shoulders.", "grey cloak", "tom"],
    ["You find an old army coat in the cupboard and help Tom into it.", "army coat", "tom"],
    ["The felt hat slides down over Tom's ears.", "felt hat", "tom"],
    ["Ada unpins her shawl and wraps it around Tom.", "shawl", "tom"],
    ["Tom takes a coat from the hook and drapes it over your shoulders.", "coat", "you"]
  ] as const)("belongs to one person: %s", (paragraph, item, who) => {
    expect((Object.keys(people) as (keyof typeof people)[]).filter((person) => says(paragraph, item, person))).toEqual([who]);
  });
  it.each(["You hang your brown coat on the hook.", "Your brown coat goes back on its hook.", "You let the brown coat fall to the floor."])("comes off: %s", (paragraph) => {
    expect((Object.keys(people) as (keyof typeof people)[]).filter((person) => says(paragraph, "brown coat", person, false))).toEqual(["you"]);
  });
  it.each(["\"Put on the red coat,\" says Tom.", "Tomorrow you will wear the red coat.", "If you wear the red coat, they will know you.", "Do you put on the red coat?", "You do not put on the red coat.", "You remember the red coat you wore years ago.",
    "You fold the red coat.", "You mend the red coat.", "The portrait shows you in the red coat.", "You want to put on the red coat.", "You hand Tom the red coat.",
    "You lay the red coat on Tom's chair.", "You pick up the red coat and throw it over Tom's bed.", "You pick up the red coat, but you do not lay it around Tom's shoulders.", "You find the red coat, but you do not help Tom into it."])("is not worn: %s", (paragraph) => {
    for (const person of Object.keys(people) as (keyof typeof people)[]) expect(says(paragraph, "red coat", person), person).toBe(false);
  });
  it("does not take a part of a garment for clothes", () => {
    for (const worn of [true, false]) expect(says("Tom rolls up the sleeves of his shirt.", "sleeves", "tom", worn)).toBe(false);
    expect(says("Tom puts on a shirt with long sleeves.", "shirt with long sleeves", "tom")).toBe(true);
  });
  it("lets only something that comes off have another name", () => {
    expect(says("You hang up the mantle.", "cloak", "you", false, "cloak")).toBe(true);
    expect(says("You put on the mantle.", "cloak", "you", true, "cloak")).toBe(false);
  });
});

describe("an outfit", () => {
  const change = (current: string | null, tookOff: string[], wears: string[], all = false) => {
    const result = applyOutfitChange(current, { all, tookOff, wears });
    return result.kind === "changed" ? `${result.value}${result.unclear ? " (unclear)" : ""}` : result.kind;
  };
  it.each([
    ["a long grey cloak over a linen shirt", ["long grey cloak", "linen shirt"]],
    ["A black and white shirt, and a pair of old boots.", ["black and white shirt", "old boots"]],
    ["blue jacket; the grey trousers\nhis hat", ["blue jacket", "grey trousers", "hat"]],
    ["", []]
  ])("is a list of items: %s", (outfit, items) => { expect(outfitItems(outfit)).toEqual(items); });
  it("knows the garment by its last word before a description", () => {
    expect(["a long coat with brass buttons", "the gown from Paris", "her riding boots"].map(garmentWord)).toEqual(["coat", "gown", "boots"]);
  });
  it.each([
    ["one comes off", "grey cloak, linen shirt", ["the cloak"], [], "linen shirt"],
    ["one comes on", "linen shirt", [], ["a red jacket"], "red jacket, linen shirt"],
    ["one for another", "grey cloak, linen shirt", ["cloak"], ["a red jacket"], "red jacket, linen shirt"],
    ["a second coat replaces the first", "brown coat, hat", [], ["a red coat"], "red coat, hat"],
    ["a better description of the same one", "coat, hat", [], ["a brown coat"], "brown coat, hat"],
    ["the same one again", "brown coat, hat", [], ["the coat"], "unchanged"],
    ["the wet one is the one that is worn", "long grey cloak, shirt", ["the wet cloak"], ["a leather coat"], "leather coat, shirt"],
    ["another colour is another one", "brown coat, shirt", ["the red coat"], ["a hat"], "hat, brown coat, shirt (unclear)"],
    ["nobody knew of it", "shirt", ["gloves"], [], "unclear"],
    ["everything is new", "grey cloak, linen shirt", ["cloak"], ["a green gown"], "green gown", true],
    ["out of all clothes, and into new ones", "grey cloak, linen shirt", ["the wet clothes"], ["a dry shirt", "brown trousers"], "dry shirt, brown trousers"],
    ["out of all clothes, and nobody says into what", "grey cloak, linen shirt", ["everything"], [], "unclear"],
    ["the last one comes off", "gown", ["gown"], [], "unclear"],
    ["nothing was known before", null, [], ["a red jacket"], "red jacket"]
  ] as const)("changes: %s", (_name, current, tookOff, wears, expected, all: boolean = false) => { expect(change(current, [...tookOff], [...wears], all)).toBe(expected); });

  it("takes only what the story says, and tells when a part of the change is missing", () => {
    const tom = { characterId: "tom", names: ["Tom"], pronouns: "he" as const }, ada = { characterId: "ada", names: ["Ada"], pronouns: "she" as const };
    const says = (paragraph: string, wears: string[], tookOff: string[] = []) => {
      const cited = (items: string[]) => items.map((item) => ({ item, paragraphId: "p1", quote: paragraph }));
      return decideClothing({ change: { wears: cited(wears), tookOff: cited(tookOff), whole: false }, paragraphs: new Map([["p1", paragraph]]), current: "grey cloak, shirt", subject: tom, others: [ada], pointOfViewCharacterId: null });
    };
    expect(says("Tom puts on a red jacket.", ["red jacket"])).toMatchObject({ kind: "changed", value: "red jacket, grey cloak, shirt", unclear: false, quote: "Tom puts on a red jacket." });
    // The answer claims a hat that is not in the text, so the new outfit may lack something.
    expect(says("Tom puts on a red jacket.", ["red jacket", "hat"])).toMatchObject({ kind: "changed", value: "red jacket, grey cloak, shirt", unclear: true });
    // An answer may write "a" where the story writes "his".
    expect(says("Tom hangs up his wet cloak.", [], ["a wet cloak"])).toMatchObject({ kind: "changed", value: "shirt", unclear: false });
    // What he already wears needs no proof.
    expect(says("Tom puts on a red jacket.", ["red jacket", "shirt"])).toMatchObject({ kind: "changed", unclear: false });
    expect(says("Ada puts on a red jacket.", ["red jacket"])).toMatchObject({ kind: "refused" });
  });
});
