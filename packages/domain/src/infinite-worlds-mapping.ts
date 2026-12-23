/** Deterministic rules that place Infinite Worlds source text. Nothing here interprets, adds or removes authored material. */

/** Shortens at a word boundary. The full text stays in the original file. */
export function fitText(value: string, maximum: number): { text: string; shortened: boolean } {
  const trimmed = value.trim();
  if (trimmed.length <= maximum) return { text: trimmed, shortened: false };
  const cut = trimmed.slice(0, maximum - 1).replace(/[\uD800-\uDBFF]$/u, "");
  const space = cut.lastIndexOf(" ");
  return { text: `${(space > maximum / 2 ? cut.slice(0, space) : cut).trimEnd()}…`, shortened: true };
}

/** Source objects as plain words, so a rule never holds raw JSON. */
export function readableSource(value: unknown): string {
  if (Array.isArray(value)) return value.map(readableSource).filter(Boolean).join("; ");
  if (value && typeof value === "object") {
    return Object.entries(value)
      .map(([key, entry]) => [key.replace(/([a-z])([A-Z])/gu, "$1 $2").replace(/_/gu, " ").toLowerCase(), readableSource(entry)] as const)
      .filter(([, entry]) => entry).map(([key, entry]) => `${key}: ${entry}`).join("; ");
  }
  return value === null || value === undefined ? "" : String(value).trim();
}
