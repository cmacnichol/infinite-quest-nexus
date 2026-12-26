const STRING = String.raw`"(?:[^"\\]|\\.)*"`;
/** A prompt that is not followed by the next field broke off in the middle. */
const promptField = new RegExp(`"image_prompt"\\s*:\\s*(${STRING})(?=\\s*[,}])`, "u");
const entry = new RegExp(`\\{(?:[^{}"]|${STRING})*\\}`, "gu");
/** Models list somebody twice now and then and still finish. A list that goes on after this many repeats does not end. */
const REPEATED_ENTRIES = 3;

type Entry = Readonly<{ id: string }> & Readonly<Record<string, unknown>>;

/** The finished entries of the list of people in an answer that may stop anywhere: the first one of each person, and how many came again. */
function listedPeople(content: string): { first: Entry[]; repeated: number } {
  const list = /"characters"\s*:\s*\[/u.exec(content), first = new Map<string, Entry>();
  let repeated = 0;
  for (const [text] of list ? content.slice(list.index + list[0].length).matchAll(entry) : []) {
    let person: Entry;
    try { person = JSON.parse(text) as Entry; } catch { continue; }
    if (typeof person.id !== "string") continue;
    const id = person.id.replace(/[[\]\s]/gu, "").toUpperCase();
    if (first.has(id)) repeated++; else first.set(id, person);
  }
  return { first: [...first.values()], repeated };
}

/** Whether a picture prompt that a model is still writing lists the same people again and again. Without an enforced format nothing else ends such a list. */
export const repeatsPeople = (content: string): boolean => listedPeople(content).repeated >= REPEATED_ENTRIES;

/**
 * The complete part of a picture prompt that ends in the middle, as a complete answer: the prompt and the first entry of each
 * person. Null when the prompt itself is not finished.
 */
export function finishedIllustrationPart(content: string): string | null {
  const prompt = promptField.exec(content);
  if (!prompt) return null;
  try { return JSON.stringify({ image_prompt: JSON.parse(prompt[1]!) as string, characters: listedPeople(content).first }); } catch { return null; }
}
