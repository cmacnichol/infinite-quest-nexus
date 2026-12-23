import { withoutSensitiveKeys } from "../../contracts/src/sensitive-keys.js";
import { INFINITE_WORLDS_SOURCE_DOCUMENT_ID, infiniteWorldsUnusedEntries, USED_CHARACTER_FIELDS, USED_TRIGGER_FIELDS, USED_WORLD_FIELDS, type InfiniteWorldsOriginal } from "../../contracts/src/infinite-worlds-source.js";
import { sourceIntakeTextSchema } from "../../contracts/src/source-authoring.js";
import type { WorldSourceMaterial } from "../../contracts/src/world-library.js";
import { fitText } from "./infinite-worlds-mapping.js";
import { buildWorldSourceMaterial, normalizeSourceDocument } from "./source-authoring.js";

type JsonObject = Record<string, unknown>;

/** The preview is stored, and a source can hold any number of odd fields. The last entry carries the most general message. */
export function capped(entries: readonly string[], maximum = 50): readonly string[] {
  return entries.length <= maximum ? entries : [...entries.slice(0, maximum - 2), `${entries.length - maximum + 1} more`, entries.at(-1)!];
}

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

/** Names what the import stored without using it, and what it did not recognise. */
export function infiniteWorldsUnusedFields(source: JsonObject): { kept: readonly string[]; unknown: readonly string[] } {
  const entries = infiniteWorldsUnusedEntries(source);
  return {
    kept: [...new Set(entries.flatMap(({ label }) => label ?? []))],
    unknown: capped([...new Set(entries.flatMap(({ field, label }) => label === undefined ? fitText(field, 100).text : []))])
  };
}

/** A signed link is a credential, so only the plain address of a link stays. */
function plainAddresses(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plainAddresses);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, plainAddresses(entry)]));
  if (typeof value !== "string" || !/^https?:\/\/\S+$/iu.test(value.trim())) return value;
  try {
    const address = new URL(value.trim());
    if (!address.search && !address.hash && !address.username && !address.password) return value;
    return `${address.origin}${address.pathname}`;
  } catch {
    return "";
  }
}

/** Holds every part that `infiniteWorldsUnusedEntries` names, because the preview says that those parts are kept. */
function unusedParts(source: JsonObject): JsonObject {
  // The names stay, so that the editors can say which character or trigger holds a field.
  const unusedRows = (value: unknown, used: ReadonlySet<string>, also: readonly string[]): JsonObject[] => (Array.isArray(value) ? value : [])
    .map((row) => Object.fromEntries(Object.entries(object(row)).filter(([key]) => also.includes(key) || !used.has(key))));
  return {
    ...Object.fromEntries(Object.entries(source).filter(([key]) => !USED_WORLD_FIELDS.has(key))),
    possibleCharacters: unusedRows(source.possibleCharacters, USED_CHARACTER_FIELDS, ["name", "portraitPromptDetails"]),
    // The import uses nothing of triggers that are not a list, so those stay whole.
    triggerEvents: !Array.isArray(source.triggerEvents) ? source.triggerEvents
      : unusedRows(source.triggerEvents, USED_TRIGGER_FIELDS, ["name", "title"]).filter((row) => Object.keys(row).some((key) => !USED_TRIGGER_FIELDS.has(key)))
  };
}

/** Stores the export as the world's source material, which every archive type carries. No prompt builder reads it (ADR 0055). */
export function infiniteWorldsSourceMaterial(source: JsonObject): { original: InfiniteWorldsOriginal; sourceMaterial?: WorldSourceMaterial } {
  const safe = plainAddresses(withoutSensitiveKeys(source)) as JsonObject;
  const candidates: [InfiniteWorldsOriginal, () => string][] = [
    ["whole", () => JSON.stringify(safe, null, 2)],
    ["whole", () => JSON.stringify(safe)],
    ["unused_parts", () => JSON.stringify(unusedParts(safe))]
  ];
  for (const [original, serialize] of candidates) {
    const text = serialize();
    if (!sourceIntakeTextSchema.safeParse(text).success) continue;
    // A fixed name, because a file name can contain personal details.
    const document = normalizeSourceDocument("Infinite Worlds world export", text, INFINITE_WORLDS_SOURCE_DOCUMENT_ID);
    return { original, sourceMaterial: buildWorldSourceMaterial({ source: document, boundaryParagraphId: document.paragraphs.at(-1)!.id, acceptedFacts: [], fieldEvidence: [] }) };
  }
  return { original: "none" };
}
