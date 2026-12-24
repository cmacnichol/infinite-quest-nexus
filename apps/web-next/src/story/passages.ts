/** What a narration consists of: its passages in order, and the text after them that has no passage of its own. */
export type PlacedPassages = Readonly<{ count: number; rest: string }>;

/**
 * Finds the passages at the beginning of the narration. Only the words count, not the space between them.
 * `count` is smaller than the number of passages while the text of the next one is still arriving.
 * Null when a passage is not what the narration says, as after a correction.
 */
export function placePassages(passages: readonly Readonly<{ text: string }>[], narration: string): PlacedPassages | null {
  const words = [...narration.matchAll(/\S+/gu)];
  let count = 0, next = 0;
  for (const { text } of passages) {
    const own = text.match(/\S+/gu) ?? [];
    const differs = own.findIndex((word, index) => words[next + index]?.[0] !== word);
    if (differs >= 0) {
      const at = next + differs, half = words[at]?.[0];
      if (half !== undefined && !(at === words.length - 1 && own[differs]!.startsWith(half))) return null;
      break;
    }
    next += own.length;
    count += 1;
  }
  return { count, rest: narration.slice(words[next]?.index ?? narration.length) };
}
