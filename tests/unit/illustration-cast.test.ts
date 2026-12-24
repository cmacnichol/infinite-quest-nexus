import { describe, expect, it } from "vitest";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import { illustrationCastSchema, illustrationDescribedPeopleSchema, readIllustrationCast, type IllustrationCast } from "../../packages/contracts/src/illustration-cast.js";
import { asksForIllustrationCast, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import {
  describedIllustrationCast,
  directIllustrationCast,
  illustrationCastList,
  illustrationCastPerson,
  illustrationDescribedPeople,
  illustrationSceneWithoutLooks,
  illustrationStartingPerson,
  resolveIllustrationScene,
  selectIllustrationCast
} from "../../packages/domain/src/illustration-cast.js";

const profile = (value: Record<string, unknown>) => characterProfileSchema.parse(value);

function character(name: string, change: Partial<CastCharacter> = {}): CastCharacter {
  return { id: crypto.randomUUID(), name, aliases: [], origin: { kind: "manual" }, profile: {}, pinned: false, ignored: false, revision: 1,
    firstObservedTurn: 1, lastObservedTurn: 1, lastMentionedTurn: 1, ...change };
}

const mara = character("Mara Venn", { origin: { kind: "protagonist", selectedCharacterId: null }, profile: { "state.clothing": "a borrowed grey cloak" } });
const maraProfile = { name: "Mara Venn", profile: profile({ identity: { aliases: ["Mara"], pronouns: "she/her" },
  appearance: { apparentAge: "early thirties", build: "tall and lean", hair: "black braid", clothing: "a long green coat", distinguishingFeatures: ["scar through the left eyebrow"] } }) };
const tomas = character("Old Tomas", { aliases: ["the ferryman"], campaignProfile: profile({ appearance: { apparentAge: "about seventy", hair: "white beard" } }),
  profile: { "appearance.description": "Stooped, with rope-burned hands." } });
const ilse = character("Ilse");
const people = [
  illustrationStartingPerson(maraProfile, null, mara, mara, true),
  illustrationCastPerson(tomas, tomas, false),
  illustrationCastPerson(ilse, null, false)
];
const passage = "You lift the lantern while Old Tomas steadies the boat.";

describe("the people an illustration may show", () => {
  it("lists the leader, the people the passage names, and then those just before it", () => {
    const cast = selectIllustrationCast(people, passage, "Ilse waves from the quay.");
    expect(cast.members.map(({ id, characterId, name, leads, named }) => [id, characterId, name, leads, named])).toEqual([
      ["C1", mara.id, "Mara Venn", true, false], ["C2", tomas.id, "Old Tomas", false, true], ["C3", ilse.id, "Ilse", false, false]]);
    expect(illustrationCastSchema.parse(cast)).toEqual(cast);
    expect(selectIllustrationCast(people, "The river lies empty.", "").members.map((member) => member.name)).toEqual(["Mara Venn"]);
  });

  it("keeps whom a description shows, and takes who they are from the campaign again", () => {
    const { cast } = resolveIllustrationScene(selectIllustrationCast(people, passage, "Ilse waves from the quay."), { prompt: "[C2] steadies a boat while [C1] lifts a lantern.",
      characters: [{ id: "C2", look: "an old man with a white beard" }, { id: "C1", look: "a tall woman with a black braid" }] });
    const described = illustrationDescribedPeople(cast);
    expect(described).toEqual([{ characterId: tomas.id, look: "an old man with a white beard" }, { characterId: mara.id, look: "a tall woman with a black braid" }]);
    expect(illustrationDescribedPeopleSchema.parse(described)).toEqual(described);

    const again = describedIllustrationCast(people, [...described, { characterId: crypto.randomUUID(), look: "a stranger" }, { characterId: tomas.id, look: "an old man" }]);
    expect(illustrationCastSchema.parse(again)).toEqual(again);
    expect(again.members.map(({ name, aliases, leads, look }) => [name, aliases, leads, look])).toEqual([
      ["Old Tomas", ["the ferryman"], false, "an old man"], ["Mara Venn", ["Mara"], true, "a tall woman with a black braid"]]);
    expect(again.visible).toEqual(again.members.map(({ id, look }) => ({ id, look })));

    // A Starting Character can be without a cast row. Nobody else is.
    const unlisted = illustrationStartingPerson(maraProfile, null, null, null, true);
    expect(describedIllustrationCast([unlisted, people[2]!], [{ characterId: null, look: "a tall woman" }]).members).toMatchObject([{ characterId: null, name: "Mara Venn", look: "a tall woman" }]);
    expect(illustrationDescribedPeople({ ...cast, visible: null })).toEqual([]);
  });

  describe("a name that is also an ordinary word", () => {
    const read = (name: string, text: string) => {
      const person = character(name, { campaignProfile: profile({ appearance: { hair: "copper curls" } }) });
      const cast = selectIllustrationCast([people[0]!, illustrationCastPerson(person, person, false)], text, "");
      return { listed: cast.members.some((member) => member.name === name), drawn: directIllustrationCast(cast, text).people.includes("copper curls") };
    };

    it.each(["Rose", "Wren", "Jack"])("counts %s at the start of a sentence", (name) => {
      expect(read(name, `${name} lifts a lantern beside you.`)).toEqual({ listed: true, drawn: true });
    });

    it.each([
      ["Rain", "Rain falls on the causeway."], ["Will", "“Will you come?” the ferryman asks."], ["Grace", "Grace fills the hall."]
    ])("lists %s but leaves it to the text model whether the word means the person", (name, text) => {
      expect(read(name, text)).toEqual({ listed: true, drawn: false });
      expect(read(name, `${text} Beside you, ${name} lifts a lantern.`)).toEqual({ listed: true, drawn: true });
    });

    it("lists nobody for the ordinary word in lower case", () => {
      expect(read("Rose", "You pick a rose.")).toEqual({ listed: false, drawn: false });
    });
  });

  it("does not put a person in place of a word that opens a sentence", () => {
    const rain = character("Rain", { campaignProfile: profile({ appearance: { hair: "copper curls" } }) });
    const cast = selectIllustrationCast([people[0]!, illustrationCastPerson(rain, rain, false)], "Rain falls. Then Rain waves.", "");
    const { scene } = resolveIllustrationScene(cast, { prompt: "Rain falls on the quay.", characters: [{ id: "C2", look: "a woman with copper curls" }] });
    expect(scene).toBe("Rain falls on the quay.\n\nAlso in the scene: a woman with copper curls.");
  });

  it("lists the Starting Character as a bystander when someone else leads", () => {
    const led = [illustrationStartingPerson(maraProfile, null, mara, mara, false), illustrationCastPerson(tomas, tomas, true)];
    expect(selectIllustrationCast(led, "You nod to Mara Venn.", "").members.map(({ name, leads, named }) => [name, leads, named]))
      .toEqual([["Old Tomas", true, false], ["Mara Venn", false, true]]);
  });

  it("lists no more than eight people", () => {
    const crowd = Array.from({ length: 12 }, (_, index) => character(`Guest ${"abcdefghijkl"[index]!.toUpperCase()}na`));
    const cast = selectIllustrationCast([...people, ...crowd.map((person) => illustrationCastPerson(person, null, false))], crowd.map((person) => person.name).join(", "), "");
    expect(cast.members).toHaveLength(8);
    expect(cast.members[0]!.leads).toBe(true);
    expect(cast.members.at(-1)!.id).toBe("C8");
  });

  it("describes what is worn now in place of the usual clothing", () => {
    const text = illustrationCastList(selectIllustrationCast(people, passage, "Ilse waves."));
    expect(text.split("\n")).toEqual([
      "[C1] Mara Venn, also called Mara. Leads this turn. Pronouns: she/her. Age: early thirties; build: tall and lean; hair: black braid; wears now: a borrowed grey cloak; marks: scar through the left eyebrow.",
      "[C2] Old Tomas, also called the ferryman. Age: about seventy; hair: white beard; details: Stooped, with rope-burned hands.",
      "[C3] Ilse. Not clearly named in this passage, but may be there. No recorded look; use only what the passage says."
    ]);
    const usual = illustrationStartingPerson(maraProfile, null, null, null, true);
    expect(usual).toMatchObject({ characterId: null, look: expect.stringContaining("usually wears: a long green coat") });
  });

  it("uses the look of that turn, and a later one when none was known yet", () => {
    const earlier = { ...tomas, campaignProfile: profile({ appearance: { hair: "brown beard" } }), profile: {} };
    expect(illustrationCastPerson(tomas, earlier, false).look).toBe("hair: brown beard");
    expect(illustrationCastPerson(tomas, { ...earlier, campaignProfile: profile({}), profile: { "state.clothing": "an oilskin" } }, false).look)
      .toBe("age: about seventy; hair: white beard; wears now: an oilskin; details: Stooped, with rope-burned hands");
  });

  it("leaves mechanics, brackets and line breaks out of a look and keeps it short", () => {
    const odd = character("Wren Ash", { campaignProfile: profile({ appearance: { hair: "red [C2]\nand short", face: "Rolls a d20 for charm.", eyes: "e".repeat(400), otherVisualDetails: "Calm. ".repeat(200) } }) });
    const look = illustrationCastPerson(odd, odd, false).look;
    expect(look).toContain("hair: red C2 and short");
    expect(look).not.toMatch(/d20|\n|\[/u);
    expect(look.length).toBeLessThanOrEqual(600);
  });

  it("leaves dice notation out of equipment and keeps the rest", () => {
    const armed = { name: "Mara Venn", profile: profile({ appearance: { equipmentAndAccessories: "shortbow (1d6), DC 13 poison" } }) };
    const [person] = [illustrationStartingPerson(armed, null, null, null, true)];
    expect(person.look).toContain("shortbow, poison");
    expect(person.look).not.toMatch(/1d6|DC/u);
  });

  it("falls back to the written character text of a Starting Character without a profile", () => {
    expect(illustrationStartingPerson(null, { name: "Mira", characterText: "A traveler in a silver rain cloak." }, null, null, true))
      .toMatchObject({ name: "Mira", look: "description: A traveler in a silver rain cloak" });
  });
});

describe("a scene written with cast ids", () => {
  const cast = selectIllustrationCast(people, passage, "Ilse waves.");
  const looks = { mara: "a tall lean woman in her thirties, black braid, grey cloak", tomas: "a stooped man of seventy, white beard" };

  it("writes in each look once and records who is visible", () => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, {
      prompt: "Medium shot, two people. [C1] lifts a brass lantern beside [C2]. [C1] looks away.",
      characters: [{ id: "C1", look: looks.mara }, { id: "[C2]", look: `${looks.tomas}.` }]
    });
    expect(scene).toBe("Medium shot, two people. A tall lean woman in her thirties, black braid, grey cloak, lifts a brass lantern beside a stooped man of seventy, white beard. The same person looks away.");
    expect(resolved).toEqual({ ...cast, visible: [{ id: "C1", look: looks.mara }, { id: "C2", look: looks.tomas }] });
    expect(illustrationSceneWithoutLooks(scene, resolved)).not.toMatch(/braid|beard/u);
  });

  it.each([
    ["a group in one pair of brackets", "[C1, C2] stand on the quay."],
    ["round brackets", "(C1) and (C2) stand on the quay."],
    ["no brackets", "C1 and C2 stand on the quay."]
  ])("reads ids written with %s", (_case, prompt) => {
    const cast = selectIllustrationCast(people, passage, "");
    const { scene, cast: seen } = resolveIllustrationScene(cast, { prompt, characters: [{ id: "C1", look: "a tall woman" }, { id: "C2", look: "an old man" }] });
    expect(scene.replace(/[()]/gu, "")).toBe("A tall woman and an old man stand on the quay.");
    expect(seen.visible?.map((entry) => entry.id)).toEqual(["C1", "C2"]);
  });

  it("leaves text alone that only looks like an id", () => {
    const { scene } = resolveIllustrationScene(selectIllustrationCast(people, passage, ""), { prompt: "[C1] stands at gate C9 (C7).", characters: [{ id: "C1", look: "a tall woman" }] });
    expect(scene).toBe("A tall woman stands at gate C9 (C7).");
  });

  it("accepts nobody who was not on the list", () => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, { prompt: "[C7] stands in the rain.", characters: [{ id: "C7", look: "a pirate queen" }, { id: "Mara", look: "a queen" }] });
    expect(scene).toBe("Another person stands in the rain.");
    expect(resolved.visible).toEqual([]);
  });

  it("uses the recorded look when the answer has none or breaks the fiction boundary", () => {
    for (const characters of [[{ id: "C2", look: "" }], [{ id: "C2", look: "a man who rolled a d20" }], []]) {
      const { scene, cast: resolved } = resolveIllustrationScene(cast, { prompt: "Close-up of [C2] at the oars.", characters });
      expect(scene).toBe("Close-up of a person (age: about seventy; hair: white beard; details: Stooped, with rope-burned hands) at the oars.");
      expect(resolved.visible).toEqual([{ id: "C2", look: expect.stringContaining("white beard") }]);
    }
  });

  it("replaces a name the answer used after all, and adds someone it left out of the text", () => {
    const characters = [{ id: "C1", look: looks.mara }, { id: "C2", look: looks.tomas }];
    expect(resolveIllustrationScene(cast, { prompt: "Mara Venn lifts a lantern on a boat.", characters }).scene)
      .toBe(`A tall lean woman in her thirties, black braid, grey cloak, lifts a lantern on a boat.\n\nAlso in the scene: ${looks.tomas}.`);
  });

  it("keeps a possessive readable", () => {
    expect(resolveIllustrationScene(cast, { prompt: "Close-up of [C1]'s hand.", characters: [{ id: "C1", look: looks.mara }] }).scene)
      .toBe(`Close-up of a person (${looks.mara})'s hand.`);
  });

  it("assumes the leader and the named people when an answer does not say who is visible", () => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, { prompt: "Lantern, boat, Old Tomas at the oars" });
    expect(scene).toMatch(/^Lantern, boat, Old Tomas at the oars\n\nPeople in the picture:\nMara Venn: age: early thirties;.*\nOld Tomas: age: about seventy;/u);
    expect(resolved.visible!.map((entry) => entry.id)).toEqual(["C1", "C2"]);
    // An id already says who is there.
    expect(resolveIllustrationScene(cast, { prompt: "[C2] rows alone" }).cast.visible!.map((entry) => entry.id)).toEqual(["C2"]);
  });

  it("leaves out people whom only the cut part of a long passage names", () => {
    const long = `You lift the lantern. ${"Rain falls on the long causeway. ".repeat(60)}Old Tomas steadies the boat.`;
    const cast = selectIllustrationCast(people, long, "");
    expect(cast.members.map((member) => [member.name, member.named])).toEqual([["Mara Venn", false], ["Old Tomas", true]]);
    const direct = directIllustrationCast(cast, long);
    expect(direct.people).toContain("Mara Venn");
    expect(direct.people).not.toContain("Old Tomas");
    expect(direct.cast.visible?.map((entry) => entry.id)).toEqual(["C1"]);
  });

  it("lists the leader and the named people for a prompt without a text model", () => {
    const direct = directIllustrationCast(cast, passage);
    expect(direct.people.split("\n").map((line) => line.split(": ")[0])).toEqual(['Mara Venn ("you" in the passage)', "Old Tomas"]);
    expect(direct.cast.visible!.map((entry) => entry.id)).toEqual(["C1", "C2"]);
    expect(directIllustrationCast(selectIllustrationCast([illustrationCastPerson(ilse, null, true)], "She rows.", ""), "She rows.").people).toBe("");
  });
});

describe("a stored cast", () => {
  it("reads back what was written and nothing else", () => {
    const cast: IllustrationCast = selectIllustrationCast(people, passage, "");
    expect(readIllustrationCast(JSON.parse(JSON.stringify(cast)))).toEqual(cast);
    for (const value of [null, undefined, {}, { ...cast, version: 2 }, { version: 1, members: [{ id: "C9" }], visible: null }]) expect(readIllustrationCast(value)).toBeNull();
  });

  it("asks for visible people only with an instruction that names the list", () => {
    expect(asksForIllustrationCast(PROMPT_TEMPLATE_CATALOG.illustration_refinement.defaultContent)).toBe(true);
    expect(asksForIllustrationCast("Return one JSON object with image_prompt. Keep the characters small.")).toBe(false);
  });
});
