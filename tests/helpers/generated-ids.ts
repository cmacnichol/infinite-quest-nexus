/**
 * Removes UUIDs and hex digests. Their random characters can spell short words such as "1d20" or "d100",
 * so a check that such a word is absent has to ignore them.
 */
export function withoutGeneratedIds(text: string): string {
  return text.replace(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,}/gi, "");
}
