import { estimateStoryTokens } from "./token-estimate.js";

/** `silent`: most of the tokens gave no text. `repeating`: the text ends in the same passage again and again. */
export type RunawayAnswer = "silent" | "repeating";

/** A repeated passage is at most this long, and one entry of a list of people stays well below it. */
const LONGEST_PASSAGE = 2000;
/** Closing brackets and a short refrain also repeat, so the repeated part has to be longer than those. */
const SHORTEST_REPEAT = 400;

/** Whether the text ends in one passage at least three times. A number that counts up does not make a passage new. */
function endsInRepeats(content: string): boolean {
  const text = content.slice(-4 * LONGEST_PASSAGE).replace(/\d+/gu, "0");
  for (let length = 1; length <= LONGEST_PASSAGE; length++) {
    const start = text.length - Math.max(3 * length, SHORTEST_REPEAT);
    if (start < 0) return false;
    let at = text.length - 1;
    while (at >= start + length && text[at] === text[at - length]) at--;
    if (at < start + length) return true;
  }
  return false;
}

/**
 * How an answer that its output limit cut off went wrong. Null for a finished answer and for one that was only too long.
 *
 * A model that lost its thread writes until something stops it, so a higher limit or a shorter text does not help, but
 * the same request often succeeds the next time. A model that thinks for that long looks `silent` as well.
 */
export function runawayAnswer(answer: Readonly<{ content: string; outputLimited: boolean; usage?: Readonly<{ outputTokens?: number }> | undefined }>): RunawayAnswer | null {
  if (!answer.outputLimited) return null;
  // The estimate is on the high side, so half of the reported tokens is far below any language or notation.
  if (estimateStoryTokens(answer.content) * 2 < (answer.usage?.outputTokens ?? 0)) return "silent";
  return endsInRepeats(answer.content) ? "repeating" : null;
}
