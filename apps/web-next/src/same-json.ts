function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(Object.entries(value).sort(([left], [right]) => left < right ? -1 : 1).map(([key, child]) => [key, ordered(child)]));
}

/**
 * Whether two values hold the same JSON. The order of an object's keys does not count: the database returns them in an
 * order of its own, so the text of an unchanged draft differs between the browser and the server.
 */
export function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(ordered(left)) === JSON.stringify(ordered(right));
}
