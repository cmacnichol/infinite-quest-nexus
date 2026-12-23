import { withoutSensitiveKeys } from "../../contracts/src/sensitive-keys.js";
import { INFINITE_WORLDS_SOURCE_DOCUMENT_ID, sourceIntakeTextSchema } from "../../contracts/src/source-authoring.js";
import type { WorldSourceMaterial } from "../../contracts/src/world-library.js";
import { fitText } from "./infinite-worlds-mapping.js";
import { buildWorldSourceMaterial, normalizeSourceDocument } from "./source-authoring.js";

type JsonObject = Record<string, unknown>;

/** How much of the export is stored with the world. `unused_parts` holds only what the world has no place for. */
export type InfiniteWorldsOriginal = "whole" | "unused_parts" | "none";

/** The preview is stored, and a source can hold any number of odd fields. The last entry carries the most general message. */
export function capped(entries: readonly string[], maximum = 50): readonly string[] {
  return entries.length <= maximum ? entries : [...entries.slice(0, maximum - 2), `${entries.length - maximum + 1} more`, entries.at(-1)!];
}

/** Fields that become part of the world. */
const USED_WORLD_FIELDS = new Set([
  "title", "name", "description", "background", "instructions", "instructionBlocks", "summaryRequest", "authorStyle",
  "firstInput", "objective", "possibleCharacters", "triggerEvents", "victoryCondition", "defeatCondition"
]);
const USED_CHARACTER_FIELDS = new Set(["name", "description", "skills", "initialTrackedItemValues", "portraitPromptDetails"]);
const USED_TRIGGER_FIELDS = new Set(["name", "title", "triggerOnStartOfGame", "triggerConditions", "triggerEffects", "effect", "instructions", "data"]);

/** Known fields that are only stored. A null label means the preview has nothing useful to say about the field. */
const KEPT_WORLD_FIELDS = new Map<string, string | null>([
  ["designNotes", "design notes"], ["version", "source version"], ["schemaVersion", null],
  ["contentWarnings", "content warnings"], ["mature", "mature content marks"], ["nsfw", "mature content marks"],
  ["imageStyle", "art style"], ["illustrationStyleNonCharacterLowPriority", "art style"], ["illustrationStyleNonCharacterHighPriority", "art style"],
  ["illustrationStyleCharacterLowPriority", "art style"], ["illustrationStyleCharacterHighPriority", "art style"],
  ["imageStyleCharacterPre", "image model instructions"], ["imageStyleCharacterPost", "image model instructions"],
  ["imageStyleNonCharacterPre", "image model instructions"], ["imageStyleNonCharacterPost", "image model instructions"],
  ["imageStylePromptRewriting", "image model instructions"], ["imageStyleFilters", "image model instructions"], ["imageModel", "image model instructions"],
  ["imagePromptDetails", "picture descriptions"], ["previewImage", "cover picture"], ["fullSizePreviewImage", "cover picture"],
  ["previewImageOptions", "cover picture"], ["fullSizePreviewImageOptions", "cover picture"], ["currentPreviewImageIndex", null],
  ["conditions", "conditions"], ["recommendedAIModel", null], ["enableAISpecificInstructionBlocks", null], ["favorite", null],
  ["permissionsOnceShared", null], ["autoAdvanceVersion", null], ["skills", null], ["allowChangeCharacterName", null],
  ["allowChangeCharacterDescription", null], ["allowChangeCharacterSkills", null], ["allowUnlimitedSkillPoints", null],
  ["allowChangeCharacterItemValues", null], ["allowChangeCharacterPortrait", null], ["allowChangeCharacterNewPortrait", null]
]);
const KEPT_CHARACTER_FIELDS = new Map<string, string | null>([
  ["portrait", "portraits"], ["fullSizePortrait", "portraits"], ["portraitOptions", "portraits"], ["fullSizePortraitOptions", "portraits"],
  ["currentPortraitIndex", null], ["characterId", null]
]);
/** The preview lists labels in this order, so the design notes come first. */
const KEPT_LABELS = [...new Set([...KEPT_WORLD_FIELDS.values(), ...KEPT_CHARACTER_FIELDS.values()])].filter((label) => label !== null);
const KEPT_TRIGGER_FIELDS = new Map<string, string | null>([["id", null]]);

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function holdsSomething(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsSomething);
  if (value && typeof value === "object") return Object.values(value).some(holdsSomething);
  return typeof value === "string" ? Boolean(value.trim()) : Boolean(value);
}

/** Names what the import stored without using it, and what it did not recognise. */
export function infiniteWorldsUnusedFields(source: JsonObject): { kept: readonly string[]; unknown: readonly string[] } {
  const kept = new Set<string>(), unknown = new Set<string>();
  const inspect = (row: JsonObject, prefix: string, used: ReadonlySet<string>, known: ReadonlyMap<string, string | null>) => {
    for (const [key, value] of Object.entries(row)) {
      if (used.has(key) || !holdsSomething(value)) continue;
      const label = known.get(key);
      if (label) kept.add(label);
      else if (label === undefined) unknown.add(`${prefix}${fitText(key, 80).text}`);
    }
  };
  inspect(source, "", USED_WORLD_FIELDS, KEPT_WORLD_FIELDS);
  for (const character of Array.isArray(source.possibleCharacters) ? source.possibleCharacters : []) {
    inspect(object(character), "possibleCharacters.", USED_CHARACTER_FIELDS, KEPT_CHARACTER_FIELDS);
  }
  for (const event of Array.isArray(source.triggerEvents) ? source.triggerEvents : []) {
    inspect(object(event), "triggerEvents.", USED_TRIGGER_FIELDS, KEPT_TRIGGER_FIELDS);
  }
  return { kept: KEPT_LABELS.filter((label) => kept.has(label)), unknown: capped([...unknown]) };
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

function unusedParts(source: JsonObject): JsonObject {
  const rest = Object.fromEntries(Object.entries(source).filter(([key]) => !USED_WORLD_FIELDS.has(key)));
  const characters = (Array.isArray(source.possibleCharacters) ? source.possibleCharacters : []).map((entry) =>
    Object.fromEntries(Object.entries(object(entry)).filter(([key]) => key === "name" || key === "portraitPromptDetails" || !USED_CHARACTER_FIELDS.has(key))));
  return { ...rest, possibleCharacters: characters };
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
