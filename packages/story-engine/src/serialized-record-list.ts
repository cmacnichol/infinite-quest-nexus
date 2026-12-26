/** One run of ASCII characters, with what the estimate needs to continue it on either side. */
type AsciiRun = Readonly<{ length: number; words: number; startsWord: boolean; endsWord: boolean }>;

/**
 * A text in the form that `estimateStoryTokens` counts. Only the ASCII runs at its two ends can still change when
 * other text is put beside it. `last` is null when the complete text is one ASCII run, which is then `first`.
 */
type CountedText = Readonly<{ first: AsciiRun; inner: number; last: AsciiRun | null }>;

const EMPTY_RUN: AsciiRun = Object.freeze({ length: 0, words: 0, startsWord: false, endsWord: false });
const encoder = new TextEncoder();

/** The ASCII characters that `estimateTokens` joins to one word. */
function isWordCode(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || (code >= 48 && code <= 57)
    || code === 39 || code === 45 || code === 95;
}

function isSpaceCode(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

/** `estimateStoryTokens` of one ASCII run. A third of the length is never less than the other length rule, a quarter. */
function runTokens(run: AsciiRun): number {
  return Math.max(Math.ceil(run.words * 0.72), Math.ceil(run.length / 3));
}

function joinRuns(left: AsciiRun, right: AsciiRun): AsciiRun {
  if (!left.length) return right;
  if (!right.length) return left;
  return {
    length: left.length + right.length,
    words: left.words + right.words - (left.endsWord && right.startsWord ? 1 : 0),
    startsWord: left.startsWord,
    endsWord: right.endsWord
  };
}

function countText(text: string): CountedText {
  let first: AsciiRun | null = null;
  let inner = 0;
  let start = 0;
  for (;;) {
    let words = 0;
    let inWord = false;
    let end = start;
    for (let code; end < text.length && (code = text.charCodeAt(end)) <= 0x7f; end++) {
      const wordCode = isWordCode(code);
      if (wordCode ? !inWord : !isSpaceCode(code)) words++;
      inWord = wordCode;
    }
    const run = end === start ? EMPTY_RUN
      : { length: end - start, words, startsWord: isWordCode(text.charCodeAt(start)), endsWord: inWord };
    if (end === text.length) return first ? { first, inner, last: run } : { first: run, inner, last: null };
    if (first) inner += runTokens(run);
    else first = run;
    start = end;
    while (start < text.length && text.charCodeAt(start) > 0x7f) start++;
    inner += encoder.encode(text.slice(end, start)).length;
  }
}

function joinTexts(left: CountedText, right: CountedText): CountedText {
  if (!left.last) return { first: joinRuns(left.first, right.first), inner: right.inner, last: right.last };
  const middle = joinRuns(left.last, right.first);
  return right.last
    ? { first: left.first, inner: left.inner + runTokens(middle) + right.inner, last: right.last }
    : { first: left.first, inner: left.inner, last: middle };
}

function textTokens(text: CountedText): number {
  return runTokens(text.first) + text.inner + (text.last ? runTokens(text.last) : 0);
}

const SEPARATOR = countText(",");

function joinRecords(left: CountedText | null, right: CountedText | null): CountedText | null {
  return left && right ? joinTexts(joinTexts(left, SEPARATOR), right) : left ?? right;
}

/** `estimateStoryTokens` of one serialized text for any selection of the records in its list. */
export type RecordListCounter = Readonly<{
  /** Selects one more record and returns the estimate of the complete text with it. */
  add: (index: number) => number;
  remove: (index: number) => void;
  /** The complete text with the selected records. */
  text: () => string;
}>;

/**
 * Reads the text around the list from the serialization without records and the one with all of them. Returns null
 * unless the second is exactly the first with `records` inserted at one place, as one comma-separated list. The list
 * may hold other items before them. A record must not start or end within a surrogate pair, which JSON never does.
 *
 * Changing the selection costs the logarithm of the list's length: the counts are the leaves of a binary tree, and
 * every node holds the count of its part of the list.
 */
export function createRecordListCounter(
  withoutRecords: string,
  withAllRecords: string,
  records: readonly string[]
): RecordListCounter | null {
  let position = 0;
  while (position < withoutRecords.length && withoutRecords.charCodeAt(position) === withAllRecords.charCodeAt(position)) position++;
  const before = withoutRecords.slice(0, position);
  const after = withoutRecords.slice(position);
  const compose = (selected: readonly string[], lead: string) => `${before}${selected.length ? lead : ""}${selected.join(",")}${after}`;
  const lead = ["", ","].find((candidate) => compose(records, candidate) === withAllRecords);
  if (lead === undefined || records.some((record) => !record)) return null;

  const countedBefore = countText(before + lead);
  const countedAfter = countText(after);
  const counted = records.map(countText);
  let leaves = 1;
  while (leaves < records.length) leaves *= 2;
  const tree: (CountedText | null)[] = Array.from({ length: leaves * 2 }, () => null);
  const select = (index: number, text: CountedText | null) => {
    let node = leaves + index;
    tree[node] = text;
    while (node > 1) {
      node = Math.floor(node / 2);
      tree[node] = joinRecords(tree[node * 2]!, tree[node * 2 + 1]!);
    }
  };
  return Object.freeze({
    add: (index: number) => {
      select(index, counted[index]!);
      return textTokens(joinTexts(joinTexts(countedBefore, tree[1]!), countedAfter));
    },
    remove: (index: number) => select(index, null),
    text: () => compose(records.filter((_, index) => tree[leaves + index]), lead)
  });
}
