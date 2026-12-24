import sharp from "sharp";
import { describe, expect, it } from "vitest";
import type { IllustrationCast } from "../../packages/contracts/src/illustration-cast.js";
import { readIllustrationReferencePhotos } from "../../packages/contracts/src/illustration-reference-photos.js";
import { resolveIllustrationScene } from "../../packages/domain/src/illustration-cast.js";
import { composeIllustrationProviderPrompt } from "../../packages/domain/src/illustrations.js";
import { illustrationPromptWithPhotos, planIllustrationReferencePhotos } from "../../packages/domain/src/illustration-reference-photos.js";
import { containsMechanicsLanguage } from "../../packages/story-engine/src/index.js";
import { createReferencePhotoReader, shrinkReferencePhoto } from "../../services/runtime/src/illustration-reference-photos.js";

const member = (index: number, name: string, look: string, change: Partial<IllustrationCast["members"][number]> = {}) => ({
  id: `C${index}`, characterId: `00000000-0000-4000-8000-00000000000${index}`, name, aliases: [], pronouns: "", leads: false, named: true, look, ...change
});
const person = (name: string, look: string, change: { aliases?: string[]; leads?: boolean } = {}) => ({ name, look, aliases: [], leads: false, ...change });
const scene = (prompt: string, ...people: ReturnType<typeof person>[]) => {
  const result = illustrationPromptWithPhotos(prompt, people);
  return { text: result.prompt.split("\n\n").slice(0, -1).join("\n\n"), rules: result.prompt.split("\n\n").at(-1)!, shown: result.shown.map(({ name }) => name) };
};

describe("a prompt that goes with portraits", () => {
  const woman = person("Mara", "a lean woman, grey coat"), man = person("Tomas", "hair: white; wears now: an oilskin");

  it("names the picture of each person where the prompt describes them", () => {
    const cast: IllustrationCast = { version: 1, visible: null, members: [member(1, "Mara", "hair: black"), member(2, "Tomas", man.look), member(3, "Ilse", "")] };
    const resolved = resolveIllustrationScene(cast, { prompt: "[C1] lifts a lantern beside [C2]. [C1] smiles at [C2]'s dog.", characters: [{ id: "C1", look: woman.look }, { id: "C2", look: "" }] });
    const result = scene(composeIllustrationProviderPrompt(resolved.scene, "", undefined, { artStyle: "Ink wash" }), woman, man);
    expect(result.text).toBe("Art style: Ink wash\n\nThe person in image 1, a lean woman, grey coat, lifts a lantern beside the person in image 2 (hair: white; wears now: an oilskin). The same person smiles at the same person's dog.");
    expect(result.shown).toEqual(["Mara", "Tomas"]);
  });

  it("numbers the pictures in the order of the people, not of the text", () => {
    expect(scene("A lean woman, grey coat, waves to a person (hair: white; wears now: an oilskin).", man, woman).text)
      .toBe("The person in image 2, a lean woman, grey coat, waves to the person in image 1 (hair: white; wears now: an oilskin).");
  });

  it("says what comes from the pictures and what comes from the text", () => {
    expect(scene("Art style: Ink wash\n\nA lean woman, grey coat, waits.", woman).rules).toBe("Image 1 shows who this person is. Keep the face, hair, skin tone and build from it. "
      + "Take clothing, pose, expression, light and background from the description above, not from the image. Draw everything in the art style named at the beginning, whatever the style of the image.");
    const two = scene(`A lean woman, grey coat, waits for a person (${man.look}).`, woman, man).rules;
    expect(two).toContain("Images 1 to 2 show who these people are. Keep each person's face");
    expect(two).toContain("Draw everything in one style, whatever the style of the images.");
    expect(containsMechanicsLanguage(two)).toBe(false);
  });

  it("follows the lines of a direct prompt, which keeps the names", () => {
    const text = "Mara holds the lantern.\n\nPeople in it:\nMara: hair: black.\nTomas (\"you\" in the passage): hair: white; wears now: an oilskin.";
    expect(scene(text, person("Mara", "hair: black"), man).text)
      .toBe("Mara holds the lantern.\n\nPeople in it:\nMara: the person in image 1 (hair: black).\nTomas (\"you\" in the passage): the person in image 2 (hair: white; wears now: an oilskin).");
  });

  it("does not take a short look for a part of a longer one", () => {
    const result = scene("A lean woman, grey coat, waves to a lean woman.", person("Ilse", "a lean woman"), woman);
    expect(result.text).toBe("The person in image 2, a lean woman, grey coat, waves to the person in image 1, a lean woman.");
    // Two people can have the same look. Each one keeps an own place.
    expect(scene("A guard speaks to a guard.", person("Anna", "a guard"), person("Berta", "a guard")).text)
      .toBe("The person in image 1, a guard, speaks to the person in image 2, a guard.");
  });

  it("finds someone without a recorded look only when it is clear who is meant", () => {
    const ilse = person("Ilse", "");
    expect(scene("A person waits at the quay.", ilse).text).toBe("The person in image 1 waits at the quay.");
    expect(scene("A person waves to a person.", ilse).shown).toEqual([]);
    expect(scene("Ilse waits at the quay.", ilse).rules).toMatch(/^Ilse is the person in image 1\. Image 1 shows/u);
    expect(scene("You wait at the quay.", person("Ilse", "", { leads: true })).rules).toMatch(/^"You" is the person in image 1\. /u);
    expect(scene("The ferryman waits.", person("Ilse", "", { aliases: ["ferryman"] })).rules).toMatch(/^ferryman is the person in image 1\. /u);
  });

  it("leaves out someone the prompt no longer speaks of, and stays the same without anyone", () => {
    expect(scene("Only a person (hair: white; wears now: an oilskin) is left.", woman, man)).toMatchObject({
      text: "Only the person in image 1 (hair: white; wears now: an oilskin) is left.", shown: ["Tomas"] });
    expect(illustrationPromptWithPhotos("An empty harbor.", [woman])).toEqual({ prompt: "An empty harbor.", shown: [] });
  });
});

describe("the portraits planned for a picture", () => {
  const looks = ["a lean woman", "a tall man", "a child in red", "an old sailor", "a nun", "a guard"];
  const cast = (visible: IllustrationCast["visible"]): IllustrationCast => ({ version: 1, visible, members: looks.map((look, index) => member(index + 1, `Guest ${"ABCDEF"[index]}`, look)) });
  const all = cast(looks.map((look, index) => ({ id: `C${index + 1}`, look })));
  const prompt = `${looks.join(", ")}.`;
  const portraits = (...indexes: number[]) => new Map(indexes.map((index) => [`00000000-0000-4000-8000-00000000000${index}`, `10000000-0000-4000-8000-00000000000${index}`]));

  it("are those of the first four visible people who have one", () => {
    const planned = planIllustrationReferencePhotos(all, prompt, portraits(1, 3, 4, 5, 6));
    expect(planned.map((entry) => entry.look)).toEqual(["a lean woman", "a child in red", "an old sailor", "a nun"]);
    expect(planned[1]).toEqual({ characterId: "00000000-0000-4000-8000-000000000003", assetId: "10000000-0000-4000-8000-000000000003", name: "Guest C", aliases: [], leads: false, look: "a child in red" });
    expect(readIllustrationReferencePhotos({ version: 1, outcome: "planned", people: planned })).toEqual({ version: 1, outcome: "planned", people: planned });
  });

  it("are never those of someone who is not in the picture", () => {
    expect(planIllustrationReferencePhotos(cast([{ id: "C2", look: "a tall man" }]), "A tall man.", portraits(1, 2, 3)).map((entry) => entry.look)).toEqual(["a tall man"]);
    // Until it is known who is in the picture, and for a passage from before cast lists, there are none.
    expect(planIllustrationReferencePhotos(cast(null), prompt, portraits(1))).toEqual([]);
    expect(planIllustrationReferencePhotos(null, prompt, portraits(1))).toEqual([]);
    expect(planIllustrationReferencePhotos({ ...all, members: all.members.map((entry) => ({ ...entry, characterId: null })) }, prompt, portraits(1))).toEqual([]);
  });

  it("do not guess who \"a person\" is when someone else has no recorded look either", () => {
    const unknown = cast([{ id: "C1", look: "" }, { id: "C2", look: "" }]);
    expect(planIllustrationReferencePhotos(unknown, "A person waits.", portraits(1))).toEqual([]);
    expect(planIllustrationReferencePhotos(cast([{ id: "C1", look: "" }]), "A person waits.", portraits(1))).toHaveLength(1);
  });

  it("are unreadable when the stored value is not what this version writes", () => {
    for (const value of [null, {}, { version: 2, outcome: "planned", people: [] }, { version: 1, outcome: "planned", people: [] }]) expect(readIllustrationReferencePhotos(value)).toBeNull();
  });
});

describe("a portrait that leaves the server", () => {
  const picture = (width: number, height: number) => sharp({ create: { width, height, channels: 4, background: { r: 20, g: 90, b: 160, alpha: 0.5 } } });

  it("is at most 1,024 pixels on a side and has no metadata", async () => {
    const original = await picture(3_000, 1_500).png().withExif({ IFD0: { Copyright: "Fixture Studio" }, IFD3: { GPSLatitude: "51/1 30/1 0/1" } }).toBuffer();
    expect((await sharp(original).metadata()).exif).toBeDefined();
    const photo = await shrinkReferencePhoto(original), metadata = await sharp(photo.bytes).metadata();
    expect(metadata).toMatchObject({ format: "jpeg", width: 1_024, height: 512, hasAlpha: false });
    for (const kind of ["exif", "icc", "iptc", "xmp"] as const) expect(metadata[kind], kind).toBeUndefined();
    expect(Buffer.from(photo.bytes).toString("latin1")).not.toContain("Fixture Studio");
    expect(await sharp((await shrinkReferencePhoto(await picture(300, 200).webp().toBuffer())).bytes).metadata()).toMatchObject({ width: 300, height: 200 });
  });

  it("stands upright without the note that says how it was held", async () => {
    const turned = await picture(400, 200).flatten().jpeg().withMetadata({ orientation: 6 }).toBuffer();
    expect(await sharp((await shrinkReferencePhoto(turned)).bytes).metadata()).toMatchObject({ width: 200, height: 400 });
  });

  it("is left out when it cannot be read", async () => {
    const asset = { ownerUserId: "owner", assetId: "asset" };
    await expect(createReferencePhotoReader(async () => { throw new Error("Asset not found."); }).loadReferencePhoto(asset)).resolves.toBeNull();
    await expect(createReferencePhotoReader(async () => Buffer.from("not a picture")).loadReferencePhoto(asset)).resolves.toBeNull();
  });
});
