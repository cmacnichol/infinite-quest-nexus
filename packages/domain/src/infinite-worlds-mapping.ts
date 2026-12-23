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

const PORTRAIT_LINE = /^(?:an?\s+)?(\d{1,4})[- ]years?[- ]old\s+(male|female|man|woman|boy|girl|non-?binary|androgynous)\b\s*(.*?)\s*\bwith\s+(.+)$/isu;
const PORTRAIT_FIELDS = [
  ["eyes", /\beyes\b/iu],
  ["hair", /\b(?:hair|haired|pigtails?|ponytail|braids?|mohawk|bald|beard|moustache|mustache|mutton\s?chops?|sideburns|stubble)\b/iu],
  ["skinOrComplexion", /\b(?:skin|complexion)\b/iu]
] as const;

/** Splits "a 30 year old male pilot with grey eyes and short hair". Any other text stays whole. */
export function portraitAppearance(value: string): Record<string, string> {
  const line = value.trim();
  const match = PORTRAIT_LINE.exec(line);
  if (!match) return line ? { otherVisualDetails: line } : {};
  const fields: Record<string, string> = { apparentAge: `${match[1]} years old`, genderPresentation: match[2]!.toLowerCase() };
  const add = (field: string, part: string) => { fields[field] = fields[field] ? `${fields[field]}; ${part}` : part; };
  if (match[3]!.trim()) add("otherVisualDetails", match[3]!.trim());
  for (const part of match[4]!.split(/\s*,\s*(?:and\s+)?|\s+and\s+(?=[^,]*$)/iu).map((entry) => entry.trim()).filter(Boolean)) {
    add(PORTRAIT_FIELDS.find(([, pattern]) => pattern.test(part))?.[0] ?? "otherVisualDetails", part);
  }
  return fields;
}

/** "Tobin Reed (Ferryman)" gives both names. "(age 12)" and "(female)" are not names. */
export function parentheticalAliases(name: string): string[] {
  const match = /^(.+?)\s*\(([^()]{1,80})\)$/u.exec(name.trim());
  if (!match) return [];
  const inner = match[2]!.trim();
  const isName = inner.length >= 3 && /^\p{Lu}[\p{L}'’.-]*(?:\s+(?:(?:the|of|de|von|van)\s+)?\p{Lu}[\p{L}'’.-]*){0,3}$/u.test(inner);
  return isName ? [match[1]!.trim(), inner] : [];
}

const OTHER_NARRATION = /\b(?:in|use|using|maintain|keep)\s+(?:the\s+|a\s+)?(?:first|third)[- ]person\b(?!\s+(?:who|that|to|they|he|she|you|i|we|in|on|at)\b)|\b(?:first|third)[- ]person\s+(?:perspective|narrat\w*|point of view|pov|voice|view|present|past|limited|omniscient)\b|\bas\s+['"‘“]I['"’”]/iu;

/** Whether rules ask for first or third person. The import only warns about it and never changes the rules. */
export const asksForOtherNarration = (rules: string): boolean => OTHER_NARRATION.test(rules);
