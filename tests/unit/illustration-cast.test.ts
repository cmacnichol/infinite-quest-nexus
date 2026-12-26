import { describe, expect, it } from "vitest";
import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import { illustrationCastSchema, illustrationDescribedPeopleSchema, readIllustrationCast, type IllustrationCast } from "../../packages/contracts/src/illustration-cast.js";
import { asksForIllustrationCast, asksForIllustrationClothes, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import {
  describedIllustrationCast,
  directIllustrationCast,
  illustrationCastList,
  illustrationCastPerson,
  illustrationDescribedPeople,
  illustrationSceneWithoutLooks,
  illustrationStartingPerson,
  leaderWord,
  resolveIllustrationScene,
  selectIllustrationCast
} from "../../packages/domain/src/illustration-cast.js";
import { buildBriefIllustrationStoryContext } from "../../services/runtime/src/illustration-segment-job-adapter.js";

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
    expect(described).toEqual([{ characterId: tomas.id, look: "an old man with a white beard" }, { characterId: mara.id, look: "a tall woman with a black braid, early thirties, scar through the left eyebrow" }]);
    expect(illustrationDescribedPeopleSchema.parse(described)).toEqual(described);

    const again = describedIllustrationCast(people, [...described, { characterId: crypto.randomUUID(), look: "a stranger" }, { characterId: tomas.id, look: "an old man" }]);
    expect(illustrationCastSchema.parse(again)).toEqual(again);
    expect(again.members.map(({ name, aliases, leads, look }) => [name, aliases, leads, look])).toEqual([
      ["Old Tomas", ["the ferryman"], false, "an old man"], ["Mara Venn", ["Mara"], true, "a tall woman with a black braid, early thirties, scar through the left eyebrow"]]);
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
      "[C1] Mara Venn, also called Mara. Leads this turn: \"you\" or \"I\" in the passage. Pronouns: she/her. Age: early thirties; build: tall and lean; hair: black braid; wears now: a borrowed grey cloak; marks: scar through the left eyebrow.",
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
  const looks = { mara: "a tall lean woman in her thirties, black braid, scarred eyebrow, grey cloak", tomas: "a stooped man of seventy, white beard" };

  it("writes in each look once and records who is visible", () => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, {
      prompt: "Medium shot, two people. [C1] lifts a brass lantern beside [C2]. [C1] looks away.",
      characters: [{ id: "C1", look: looks.mara }, { id: "[C2]", look: `${looks.tomas}.` }]
    });
    expect(scene).toBe("Medium shot, two people. A tall lean woman in her thirties, black braid, scarred eyebrow, grey cloak, lifts a brass lantern beside a stooped man of seventy, white beard. The same woman looks away.");
    expect(resolved).toEqual({ ...cast, visible: [{ id: "C1", look: looks.mara }, { id: "C2", look: looks.tomas }] });
    expect(illustrationSceneWithoutLooks(scene, resolved)).not.toMatch(/braid|beard/u);
  });

  it.each([
    ["a group in one pair of brackets", "[C1, C2] stand on the quay."],
    ["round brackets", "(C1) and (C2) stand on the quay."],
    ["no brackets", "C1 and C2 stand on the quay."]
  ])("reads ids written with %s", (_case, prompt) => {
    const cast = selectIllustrationCast([illustrationCastPerson(ilse, null, true), illustrationCastPerson(character("Old Tomas"), null, false)], passage, "");
    const { scene, cast: seen } = resolveIllustrationScene(cast, { prompt, characters: [{ id: "C1", look: "a tall woman" }, { id: "C2", look: "an old man" }] });
    expect(scene.replace(/[()]/gu, "")).toBe("A tall woman and an old man stand on the quay.");
    expect(seen.visible?.map((entry) => entry.id)).toEqual(["C1", "C2"]);
  });

  it("leaves text alone that only looks like an id", () => {
    const { scene } = resolveIllustrationScene(selectIllustrationCast([illustrationCastPerson(ilse, null, true)], passage, ""), { prompt: "[C1] stands at gate C9 (C7).", characters: [{ id: "C1", look: "a tall woman" }] });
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
      .toBe(`A tall lean woman in her thirties, black braid, scarred eyebrow, grey cloak, lifts a lantern on a boat.\n\nAlso in the scene: ${looks.tomas}.`);
  });

  it.each([
    ["Medium shot, one person. [C1] waits by the window.", false], ["Medium shot, 1 person. [C1] waits by the window.", false],
    ["Medium shot, one person. Mara Venn waits by the window.", false],
    ["Medium shot, two people. [C1] waits by the window.", true], ["Medium shot. [C1] waits by the window.", true]
  ])("adds nobody beyond the number of people that the prompt states: %s", (prompt, added) => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, { prompt, characters: [{ id: "C1", look: looks.mara }, { id: "C2", look: looks.tomas }] });
    expect(scene.includes("Also in the scene")).toBe(added);
    // Reference photos follow this list, so somebody who is not in the picture may not stay on it.
    expect(resolved.visible!.map((entry) => entry.id)).toEqual(added ? ["C1", "C2"] : ["C1"]);
  });

  it("keeps a possessive readable", () => {
    expect(resolveIllustrationScene(cast, { prompt: "Close-up of [C1]'s hand.", characters: [{ id: "C1", look: looks.mara }] }).scene)
      .toBe(`Close-up of a woman (${looks.mara})'s hand.`);
  });

  it("assumes the leader and the named people when an answer does not say who is visible", () => {
    const { scene, cast: resolved } = resolveIllustrationScene(cast, { prompt: "Lantern, boat, Old Tomas at the oars" });
    expect(scene).toMatch(/^Lantern, boat, Old Tomas at the oars\n\nPeople in the picture:\nMara Venn: woman; age: early thirties;.*\nOld Tomas: age: about seventy;/u);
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

describe("how a prompt calls the people", () => {
  const appearance = { apparentAge: "18-year-old", genderPresentation: "Boy, androgynous", build: "wiry", hair: "dark red braid", eyes: "Pale grey", clothing: "a blue coat" };
  const corin = character("Corin Hale", { campaignProfile: profile({ appearance }) });
  const led = (person: CastCharacter, ...others: CastCharacter[]) =>
    selectIllustrationCast([illustrationCastPerson(person, null, true), ...others.map((other) => illustrationCastPerson(other, null, false))], "You wait.", others.map((other) => other.name).join(" and "));
  const scene = (person: CastCharacter, look: string, prompt = "[C1] waits.") => resolveIllustrationScene(led(person), { prompt, characters: [{ id: "C1", look }] }).scene;
  const known = (value: Record<string, string>, pronouns = "") => character("Robin", { campaignProfile: profile({ identity: { pronouns }, appearance: value }) });

  it.each([
    ["18-year-old with a blue coat", "An 18-year-old boy with a blue coat, androgynous, wiry, dark red braid, pale grey eyes, waits."],
    ["18-year-old boy, wiry, red braid, grey eyes", "An 18-year-old boy, wiry, red braid, grey eyes, androgynous, waits."],
    ["a wiry teenager with a red braid and grey eyes", "A wiry teenage boy with a red braid and grey eyes, androgynous, waits."],
    ["an androgynous 18-year-old figure, slim, short hair, eyes closed", "An androgynous 18-year-old boy, slim, short hair, eyes closed, waits."]
  ])("adds the recorded gender and lasting features that %j leaves out", (look, expected) => {
    expect(scene(corin, look)).toBe(expected);
  });

  it("keeps what the passage changed, and never adds clothes", () => {
    const text = scene(corin, "a slim androgynous 18-year-old boy, hair cropped and bleached, one eye swollen shut, a borrowed uniform");
    expect(text).toBe("A slim androgynous 18-year-old boy, hair cropped and bleached, one eye swollen shut, a borrowed uniform, waits.");
    expect(scene(corin, "a boy")).not.toContain("coat");
  });

  it.each([
    [{ genderPresentation: "male", apparentAge: "12" }, "", "boy"], [{ genderPresentation: "feminine", apparentAge: "about forty" }, "", "woman"],
    [{ hair: "red" }, "he/him", "man"], [{ apparentAge: "early teens" }, "she/her", "girl"], [{ ancestryOrSpecies: "elf" }, "she/her", "female elf"],
    [{ genderPresentation: "non-binary woman-born" }, "she/her", "person"], [{ genderPresentation: "androgynous" }, "he/him", "man"], [{ genderPresentation: "androgynous" }, "", "person"], [{ hair: "red" }, "they/them", "person"], [{ hair: "red" }, "", "person"]
  ])("calls someone with %j and the pronouns %j a %s", (value, pronouns, word) => {
    expect(resolveIllustrationScene(led(known(value, pronouns)), { prompt: "[C1] waits. [C1] sighs." }).scene).toMatch(new RegExp(`^A ${word} \\(.*\\) waits\\. The same ${word} sighs\\.$`, "u"));
  });

  it("says the gender of someone whose look is not recorded", () => {
    expect(resolveIllustrationScene(led(known({}, "she/her")), { prompt: "[C1] waits." }).scene).toBe("A woman waits.");
    expect(directIllustrationCast(led(known({ hair: "red" }, "she/her")), "You wait.").people).toBe('Robin ("you" in the passage): woman; hair: red.');
  });

  it.each([
    ["You are pressed against a wall. Rain falls on your hood.", "A boy in a hood is pressed against a wall. Rain falls on the same boy's hood."],
    ["I'm at the door, and Tomas waves to me.", "A boy in a hood is at the door, and an old man waves to the same boy."],
    ["Close-up of [C1]. Snow lies on my sleeve.", "Close-up of a boy in a hood. Snow lies on the same boy's sleeve."],
    ['A sign reads "You are here" above [C1].', 'A sign reads "You are here" above a boy in a hood.'],
    ["A portrait of King Henry I hangs behind [C1].", "A portrait of King Henry I hangs behind a boy in a hood."]
  ])("puts the leader where a scene says %j", (prompt, expected) => {
    const cast = led(character("Corin Hale"), character("Tomas"));
    expect(resolveIllustrationScene(cast, { prompt, characters: [{ id: "C1", look: "a boy in a hood" }, ...prompt.includes("Tomas") ? [{ id: "C2", look: "an old man" }] : []] }).scene).toBe(expected);
  });

  it("takes a scene that leaves the leader out for a look through their eyes", () => {
    const { scene: text, cast } = resolveIllustrationScene(led(corin, character("Tomas")), { prompt: "Close-up. [C2] smiles at you.", characters: [{ id: "C2", look: "an old man" }] });
    expect(text).toBe("Close-up. An old man smiles at the viewer.");
    expect(cast.visible!.map((entry) => entry.id)).toEqual(["C2"]);
  });

  it("hears who leads a passage in the first person, but not from what somebody says", () => {
    expect(["You wait.", "I wait by my door.", "“You there!” Tomas calls.", 'Tomas says, "I am late."', "Tomas waits."].map(leaderWord)).toEqual(["you", "I", null, null, null]);
    expect(directIllustrationCast(led(corin), "I wait by the door.").people).toMatch(/^Corin Hale \("I" in the passage\): age/u);
  });
});

describe("someone whom the passage calls by a part of the name", () => {
  const marian = character("Marian Wells", { campaignProfile: profile({ appearance: { hair: "grey curls" } }) });
  const read = (text: string, ...others: CastCharacter[]) => {
    const cast = selectIllustrationCast([people[0]!, ...[marian, ...others].map((person) => illustrationCastPerson(person, null, false))], text, "");
    return cast.members.filter((member) => !member.leads).map(({ name, named }) => [name, named]);
  };

  it("is in the cast and is drawn", () => {
    const text = "Marian places a hand on your shoulder.";
    expect(read(text)).toEqual([["Marian Wells", true]]);
    expect(directIllustrationCast(selectIllustrationCast([people[0]!, illustrationCastPerson(marian, null, false)], text, ""), text).people).toContain("Marian Wells: hair: grey curls");
  });

  it("is still known by the part after the story gave the full name", () => {
    const cast = selectIllustrationCast([people[0]!, illustrationCastPerson(marian, null, false)], "Marian steps forward.", "This is Marian Wells, the harbour master.");
    expect(cast.members[1]).toMatchObject({ name: "Marian Wells", aliases: ["Marian"], named: true });
    expect(illustrationCastList(cast)).not.toContain("Not clearly named");
    expect(read("Marian Wells waves. Marian smiles.")).toEqual([["Marian Wells", true]]);
  });

  it("is not guessed when the part can mean somebody else", () => {
    expect(read("Marian waves.", character("Marian Reed"))).toEqual([]);
    expect(read("You wait on Marian Avenue.")).toEqual([]);
    expect(selectIllustrationCast([people[0]!, illustrationCastPerson(marian, null, false)], "Marian waves.", "Marian Wells Stone and Marian Wells nod.").members[1]).toMatchObject({ aliases: [] });
  });

  it("can be the leader, whom only the text model names", () => {
    const cast = selectIllustrationCast([illustrationCastPerson(character("Corin Hale"), null, true)], "You wait.", "");
    expect(resolveIllustrationScene(cast, { prompt: "Corin waits.", characters: [{ id: "C1", look: "a boy in a hood" }] }).scene).toBe("A boy in a hood waits.");
  });
});

describe("a stored cast", () => {
  it("reads back what was written and nothing else", () => {
    const cast: IllustrationCast = selectIllustrationCast(people, passage, "");
    expect(readIllustrationCast(JSON.parse(JSON.stringify(cast)))).toEqual(cast);
    for (const value of [null, undefined, {}, { ...cast, version: 2 }, { version: 1, members: [{ id: "C9" }], visible: null }]) expect(readIllustrationCast(value)).toBeNull();
  });

  it("orders the texts about clothing by the headings that the text model reads", () => {
    const instruction = PROMPT_TEMPLATE_CATALOG.illustration_refinement.defaultContent;
    const context = buildBriefIllustrationStoryContext({ campaignTitle: "", worldContent: {}, characterSnapshot: null, previousNarration: "You hang up the coat.", precedingExcerpt: "You put on a hat." });
    const working = character("Ilse", { profile: { "state.clothing": "an apron", "state.condition": "a cut hand" } });
    const now = illustrationCastPerson(working, null, false).look, older = illustrationCastPerson(working, null, false, { text: "an apron", current: false }).look;
    const usual = illustrationStartingPerson(maraProfile, null, null, null, true).look;
    const sources = [[now, "condition"], [context, "Previous scene"], [context, "Earlier in this turn"], [now, "wears now"], [older, "wore last"], [usual, "usually wears"]] as const;
    for (const [text, heading] of sources) expect(text).toContain(`${heading}: `);
    const positions = sources.map(([, heading]) => instruction.indexOf(`"${heading}"`));
    expect(positions.every((position) => position > 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
  });

  it("asks for visible people only with an instruction that names the list", () => {
    expect(asksForIllustrationCast(PROMPT_TEMPLATE_CATALOG.illustration_refinement.defaultContent)).toBe(true);
    expect(asksForIllustrationClothes(PROMPT_TEMPLATE_CATALOG.illustration_refinement.defaultContent)).toBe(true);
    expect(asksForIllustrationClothes("Answer with \"characters\", each with a \"look\".")).toBe(false);
    expect(asksForIllustrationCast("Return one JSON object with image_prompt. Keep the characters small.")).toBe(false);
  });
});

describe("clothes apart from the look", () => {
  const leader = illustrationStartingPerson(maraProfile, null, mara, mara, true), bystander = illustrationCastPerson(tomas, tomas, false);
  const earlier = "Old Tomas pulls on a yellow oilskin.", cast = selectIllustrationCast([leader, bystander], passage, earlier), texts = { previous: "", earlier, passage };
  const looks = (characters: { id: string; look: string; wears?: string }[]) =>
    Object.fromEntries(resolveIllustrationScene(cast, { prompt: "[C1] lifts a lantern beside [C2].", characters }, texts).cast.visible!.map((entry) => [entry.id, entry.look]));

  it("puts what each person wears behind their look", () => {
    const { scene } = resolveIllustrationScene(cast, { prompt: "[C1] lifts a lantern beside [C2].", characters: [{ id: "C1", look: "a tall woman of thirty with a black braid", wears: "a borrowed grey cloak" },
      { id: "C2", look: "a man of seventy with a white beard", wears: "a yellow oilskin" }] }, texts);
    expect(scene).toContain("wearing a borrowed grey cloak, lifts a lantern beside a man of seventy with a white beard");
    expect(scene).toMatch(/white beard.*, wearing a yellow oilskin/u);
  });
  it("does not let an answer mix up two people", () => {
    const mixed = looks([{ id: "C1", look: "a tall woman", wears: "a yellow oilskin" }, { id: "C2", look: "an old man", wears: "a yellow oilskin" }]);
    expect(mixed.C1).toMatch(/, wearing a borrowed grey cloak$/u);
    expect(mixed.C2).toMatch(/, wearing a yellow oilskin$/u);
  });
  it("takes the first entry when a model repeats somebody", () => {
    const entries = Array.from({ length: 40 }, (_, index) => ({ id: index % 2 ? "C2" : "C1", look: index % 2 ? "an old man" : "a tall woman", wears: index < 2 ? (index ? "a yellow oilskin" : "a borrowed grey cloak") : "a red sash" }));
    const twice = looks(entries);
    expect(Object.keys(twice)).toEqual(["C1", "C2"]);
    expect(twice.C1).toMatch(/, wearing a borrowed grey cloak$/u);
    expect(twice.C2).toMatch(/, wearing a yellow oilskin$/u);
  });
  it("uses the record when a model that knows only the older format leaves the clothes out", () => {
    expect(looks([{ id: "C1", look: "a tall woman" }]).C1).toMatch(/^a tall woman.*, wearing a borrowed grey cloak$/u);
    expect(looks([{ id: "C1", look: "" }]).C1).toMatch(/^a woman.*tall and lean.*black braid.*, wearing a borrowed grey cloak$/u);
  });
  it("keeps the clothes that an answer in the older format has in the look", () => {
    const own = (look: string, wears?: string) => looks([{ id: "C1", look, ...(wears === undefined ? {} : { wears }) }]).C1;
    for (const clothes of ["a long green gown", "a navy suit", "a red raincoat", "torn leather armour"]) expect(own(`a tall woman with a black braid in ${clothes}`), clothes).not.toContain("cloak");
    for (const look of ["a short woman with short hair", "a tall woman with a bun on top of her head"]) expect(own(look), look).toMatch(/, wearing a borrowed grey cloak$/u);
    // With clothes of their own, the look does not decide.
    expect(own("a tall woman in a long green gown", "a borrowed grey cloak")).toMatch(/, wearing a borrowed grey cloak$/u);
  });
  it("does not name the clothes twice when the look has them", () => {
    expect(looks([{ id: "C1", look: "a tall woman with a black braid in a borrowed grey cloak" }]).C1).not.toContain("wearing");
    expect(looks([{ id: "C1", look: "a tall woman with a cloakroom key" }]).C1).toMatch(/, wearing a borrowed grey cloak$/u);
  });
  it("keeps the features and the clothes within the length of a look", () => {
    const long = looks([{ id: "C1", look: `a tall woman with ${"a very long braid and ".repeat(30)}`, wears: "wears now a borrowed grey cloak" }]).C1!;
    expect(long.length).toBeLessThanOrEqual(300);
    expect(long).toMatch(/, wearing a borrowed grey cloak$/u);
  });
});
