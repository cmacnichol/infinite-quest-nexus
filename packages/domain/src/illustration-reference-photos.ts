import type { IllustrationCast } from "../../contracts/src/illustration-cast.js";
import {
  MAX_ILLUSTRATION_REFERENCE_PHOTOS,
  type IllustrationReferencePerson,
  type IllustrationReferencePhotos
} from "../../contracts/src/illustration-reference-photos.js";
import { findName, leaderWord } from "./illustration-cast.js";
import { illustrationPromptStyle } from "./illustrations.js";

/** What the prompt knows about someone in the picture. */
export type PhotographedPerson = Pick<IllustrationReferencePerson, "name" | "aliases" | "leads" | "look">;

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
/** Holds a place in the text, so that words already used are not found again for someone else. */
const mark = (index: number) => `\uE000${index}\uE001`;
const MARKS = /\uE000(\d+)\uE001/gu;
const anyCase = (character: string) => [...new Set([character.toLowerCase(), character.toUpperCase()])].map(literal).join("|");
const uncapitalized = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);

/** Words of a prompt that stand for someone. `withImage` writes them again with the number of the picture. */
type Place = Readonly<{ original: string; withImage(image: string): string }>;

/** Every place that has this look. "a man (hair: silver)" is how a prompt writes a look that is a list. */
function placesOfLook(look: string): RegExp {
  const [first = ""] = look;
  return new RegExp(`(?<![\\p{L}\\p{N}])([Aa] (?:person|man|woman|boy|girl|(?:fe)?male [\\p{L}' -]{1,30}) \\()?((?:${anyCase(first)})${literal(look.slice(first.length))})(?![\\p{L}\\p{N}])`, "gu");
}

function placeOfLook(look: string, original: string, listed: string | undefined, found: string, after: string): Place {
  const capital = (words: string) => original.charAt(0) === original.charAt(0).toLowerCase() ? words : words.charAt(0).toUpperCase() + words.slice(1);
  if (listed) return { original, withImage: (image) => `${capital(`the ${listed.slice(2, -2)} in ${image}`)} (${look}` };
  if (!/^(?:an?|the|one)\s/iu.test(look)) return { original, withImage: (image) => `the person in ${image} (${found})` };
  // The comma closes the description before the sentence goes on.
  const described = `${uncapitalized(look)}${/^\s+[\p{L}\p{N}]/u.test(after) ? "," : ""}`;
  return { original, withImage: (image) => capital(`the person in ${image}, ${described}`) };
}

/** "a person" stands for someone without a recorded look. */
const UNKNOWN_LOOK = /(?<![\p{L}\p{N}])[Aa] person(?![\p{L}\p{N}]| \()/gu;

/** How a text that keeps the names calls someone. A name that another visible person has too says nothing. */
function calledInText(text: string, person: PhotographedPerson, everyone: readonly PhotographedPerson[]): string | null {
  const own = (term: string) => Boolean(term) && !everyone.some((other) => other !== person && [other.name, ...other.aliases].includes(term));
  const [name = "", ...aliases] = [person.name, ...person.aliases].filter(own);
  const found = name ? findName({ name, aliases }, text) : undefined;
  const leader = person.leads ? leaderWord(text) : null;
  return found?.[0] ?? (leader && `"${leader === "you" ? "You" : "I"}"`);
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
 * the prompt clearly speaks of, in the order in which their portraits must be sent. `others` are the visible people whose
 * portraits do not go along. Words that fit two people, or that the prompt has twice, could mean either. Then the name says who
 * it is, and without a name there is no portrait, because the model would give that face to somebody else.
 */
export function illustrationPromptWithPhotos<P extends PhotographedPerson>(
  prompt: string, people: readonly P[], others: readonly PhotographedPerson[],
): { prompt: string; shown: P[] } {
  const everyone: readonly PhotographedPerson[] = [...people, ...others];
  const places: Place[] = [], placeOf = new Map<PhotographedPerson, number>();
  let text = prompt.replace(/[\uE000\uE001]/gu, "");
  // The longest look first, because a short one can be a part of it.
  const looks = [...new Set(everyone.map((person) => uncapitalized(person.look)))].filter(Boolean).sort((a, b) => b.length - a.length);
  for (const look of looks) {
    const owners = everyone.filter((person) => uncapitalized(person.look) === look), first = places.length;
    text = text.replace(placesOfLook(look), (original: string, listed: string | undefined, found: string, offset: number, whole: string) =>
      mark(places.push(placeOfLook(owners[0]!.look, original, listed, found, whole.slice(offset + original.length))) - 1));
    if (owners.length === 1 && places.length === first + 1) placeOf.set(owners[0]!, first);
  }

  const names = new Map<PhotographedPerson, string>();
  for (const person of people) {
    const called = placeOf.has(person) ? null : calledInText(text, person, everyone);
    if (called) names.set(person, called);
  }
  const unknown = everyone.filter((person) => !person.look);
  if (unknown.length === 1 && !names.has(unknown[0]!) && [...text.matchAll(UNKNOWN_LOOK)].length === 1) {
    placeOf.set(unknown[0]!, places.length);
    text = text.replace(UNKNOWN_LOOK, (original: string) =>
      mark(places.push({ original, withImage: (image) => `${original.startsWith("A") ? "The" : "the"} person in ${image}` }) - 1));
  }

  const shown = people.filter((person) => placeOf.has(person) || names.has(person));
  if (!shown.length) return { prompt, shown: [] };
  const imageAt = new Map<number, string>(), captions: string[] = [];
  for (const [index, person] of shown.entries()) {
    const image = `image ${index + 1}`, place = placeOf.get(person);
    if (place !== undefined) imageAt.set(place, image);
    else captions.push(`${names.get(person)!} is the person in ${image}.`);
  }
  const scene = text.replace(MARKS, (_, index: string) => {
    const place = places[Number(index)]!, image = imageAt.get(Number(index));
    return image ? place.withImage(image) : place.original;
  }).trim();
  return { prompt: [scene, [...captions, photoRules(shown.length, Boolean(illustrationPromptStyle(prompt)))].join(" ")].join("\n\n"), shown };
}

/** The portraits for a picture: those of the first four visible people who have one and of whom the finished prompt clearly speaks. */
export function planIllustrationReferencePhotos(
  cast: IllustrationCast | null, prompt: string, portraits: ReadonlyMap<string, string>,
): Pick<IllustrationReferencePhotos, "people" | "others"> {
  const visible = (cast?.visible ?? []).flatMap(({ id, look }) => {
    const member = cast!.members.find((candidate) => candidate.id === id);
    return member ? [{ ...member, look }] : [];
  });
  const described = ({ name, aliases, leads, look }: PhotographedPerson): PhotographedPerson => ({ name, aliases, leads, look });
  const portrayed = visible.flatMap((person) => {
    const assetId = person.characterId ? portraits.get(person.characterId) : undefined;
    return assetId ? [{ ...described(person), characterId: person.characterId!, assetId }] : [];
  });
  const without = visible.filter((person) => !portrayed.some((other) => other.characterId === person.characterId)).map(described);
  const shown = illustrationPromptWithPhotos(prompt, portrayed, without).shown, people = shown.slice(0, MAX_ILLUSTRATION_REFERENCE_PHOTOS);
  return { people, others: [...without, ...portrayed.filter((person) => !people.includes(person)).map(described)] };
}
