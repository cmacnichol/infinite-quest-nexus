import type { IllustrationCast } from "../../contracts/src/illustration-cast.js";
import { MAX_ILLUSTRATION_REFERENCE_PHOTOS, type IllustrationReferencePerson } from "../../contracts/src/illustration-reference-photos.js";
import { illustrationPromptStyle } from "./illustrations.js";

/** What the prompt knows about someone whose portrait goes with it. */
export type PhotographedPerson = Pick<IllustrationReferencePerson, "name" | "aliases" | "leads" | "look">;

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
const wholeWord = (term: string, flags = "u") => new RegExp(`(?<![\\p{L}\\p{N}])${literal(term)}(?![\\p{L}\\p{N}])`, flags);
/** Holds a place in the text, so that a look already used is not found again for someone else. */
const mark = (index: number) => `\uE000${index}\uE001`;
const MARKS = /\uE000(\d+)\uE001/gu;
const anyCase = (character: string) => [...new Set([character.toLowerCase(), character.toUpperCase()])].map(literal).join("|");

/** The words of a prompt that stand for someone, split around them. `words` writes them again with the number of the picture. */
type Place = Readonly<{ before: string; after: string; words(image: string): string }>;

function placeOfLook(text: string, look: string): Place | null {
  if (!look) return null;
  const [first = ""] = look;
  const found = new RegExp(`(?<![\\p{L}\\p{N}])(?:${anyCase(first)})${literal(look.slice(first.length))}(?![\\p{L}\\p{N}])`, "u").exec(text);
  if (!found) return null;
  const before = text.slice(0, found.index), after = text.slice(found.index + found[0].length), article = /^(?:an?|the|one)\s/iu;
  const capital = (words: string, original: string) => original.charAt(0) === original.charAt(0).toLowerCase() ? words : words.charAt(0).toUpperCase() + words.slice(1);
  // "a person (hair: silver)" is how a prompt writes a look that is a list.
  const listed = /(?<![\p{L}\p{N}])a person \($/iu.exec(before);
  if (listed) return { before: before.slice(0, listed.index), after, words: (image) => `${capital(`the person in ${image}`, listed[0])} (${look}` };
  if (!article.test(look)) return { before, after, words: (image) => `the person in ${image} (${found[0]})` };
  // The comma closes the description before the sentence goes on.
  const described = `${look.charAt(0).toLowerCase()}${look.slice(1)}${/^\s+[\p{L}\p{N}]/u.test(after) ? "," : ""}`;
  return { before, after, words: (image) => capital(`the person in ${image}, ${described}`, found[0]) };
}

/** "a person" stands for someone without a recorded look. With two of them nothing says who is who. */
function placeOfUnknownLook(text: string): Place | null {
  const found = [...text.matchAll(/(?<![\p{L}\p{N}])a person(?![\p{L}\p{N}]| \()/giu)];
  if (found.length !== 1) return null;
  const { index, 0: words } = found[0]!;
  return { before: text.slice(0, index), after: text.slice(index + words.length), words: (image) => `${words.startsWith("A") ? "The" : "the"} person in ${image}` };
}

/** How a text that keeps the names calls someone. */
function calledInText(text: string, person: PhotographedPerson): string | null {
  const name = [person.name, ...person.aliases].find((term) => term && wholeWord(term).test(text));
  return name ?? (person.leads && /\byou(?:r|rs|rself)?\b/iu.test(text) ? "\"You\"" : null);
}

/** Only who the people are comes from the pictures. Everything else would make every scene look like the portrait. */
function photoRules(count: number, styled: boolean): string {
  const one = count === 1;
  return [
    one ? "Image 1 shows who this person is. Keep the face, hair, skin tone and build from it."
      : `Images 1 to ${count} show who these people are. Keep each person's face, hair, skin tone and build from their own image.`,
    `Take clothing, pose, expression, light and background from the description above, not from the ${one ? "image" : "images"}.`,
    `Draw everything in ${styled ? "the art style named at the beginning" : "one style"}, whatever the style of the ${one ? "image" : "images"}.`
  ].join(" ");
}

/**
 * A finished prompt with the words that connect it to portraits: "the person in image 2, a tall man". `shown` are the people
 * the prompt speaks of, in the order in which their portraits must be sent. Someone the prompt does not speak of gets no
 * portrait, because the model could give that face to anyone.
 */
export function illustrationPromptWithPhotos<P extends PhotographedPerson>(prompt: string, people: readonly P[]): { prompt: string; shown: P[] } {
  let text = prompt.replace(/[\uE000\uE001]/gu, "");
  const words = new Map<number, (image: string) => string>(), named = new Map<number, string>();
  const place = (index: number, found: Place | null) => {
    if (!found) return;
    text = `${found.before}${mark(index)}${found.after}`;
    words.set(index, found.words);
  };
  // The longest look first, because a short one can be a part of it.
  const order = people.map((_, index) => index).sort((a, b) => people[b]!.look.length - people[a]!.look.length);
  for (const index of order) place(index, placeOfLook(text, people[index]!.look));
  const unknown = order.filter((index) => !people[index]!.look);
  if (unknown.length === 1) place(unknown[0]!, placeOfUnknownLook(text));
  for (const [index, person] of people.entries()) {
    const called = words.has(index) ? null : calledInText(text, person);
    if (called) named.set(index, called);
  }

  const shown = people.flatMap((person, index) => words.has(index) || named.has(index) ? [{ person, index }] : []);
  if (!shown.length) return { prompt, shown: [] };
  const image = new Map(shown.map(({ index }, position) => [index, `image ${position + 1}`]));
  const scene = text.replace(MARKS, (_, index: string) => words.get(Number(index))!(image.get(Number(index))!)).trim();
  const names = [...named].map(([index, called]) => `${called} is the person in ${image.get(index)!}.`);
  return {
    prompt: [scene, [...names, photoRules(shown.length, Boolean(illustrationPromptStyle(prompt)))].join(" ")].join("\n\n"),
    shown: shown.map(({ person }) => person)
  };
}

/** The portraits for a picture: the visible people who have one and of whom the finished prompt speaks, the first four. */
export function planIllustrationReferencePhotos(
  cast: IllustrationCast | null, prompt: string, portraits: ReadonlyMap<string, string>,
): IllustrationReferencePerson[] {
  const visible = (cast?.visible ?? []).flatMap(({ id, look }) => {
    const member = cast!.members.find((candidate) => candidate.id === id);
    return member ? [{ ...member, look }] : [];
  });
  const lookless = visible.filter(({ look }) => !look).length;
  const people = visible.flatMap(({ characterId, name, aliases, leads, look }) => {
    const assetId = characterId ? portraits.get(characterId) : undefined;
    return assetId ? [{ characterId: characterId!, assetId, name, aliases, leads, look }] : [];
  });
  // "a person" in the prompt can be someone else without a recorded look, whose portrait is missing.
  const certain = people.filter((person) => person.look || lookless === 1 || calledInText(prompt, person));
  return illustrationPromptWithPhotos(prompt, certain).shown.slice(0, MAX_ILLUSTRATION_REFERENCE_PHOTOS);
}
