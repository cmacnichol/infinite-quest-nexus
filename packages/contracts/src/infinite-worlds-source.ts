/** Source material with this id is an imported Infinite Worlds export, stored as JSON text (ADR 0055). */
export const INFINITE_WORLDS_SOURCE_DOCUMENT_ID = "infinite-worlds-json";
/** How much of an Infinite Worlds export is stored with the world. `unused_parts` holds only what the world has no place for. */
export const INFINITE_WORLDS_ORIGINAL_STATES = ["whole", "unused_parts", "none"] as const;
export type InfiniteWorldsOriginal = (typeof INFINITE_WORLDS_ORIGINAL_STATES)[number];
/** What an import did with the parts of the export that stories do not use. */
export type InfiniteWorldsSourceReport = Readonly<{
  original: InfiniteWorldsOriginal;
  /** Known parts that hold something but are not used by stories. */
  kept: readonly string[];
  /** Source fields the importer does not know. */
  unknown: readonly string[];
}>;

type JsonObject = Record<string, unknown>;

/** Fields that become part of the world. */
export const USED_WORLD_FIELDS = new Set([
  "title", "name", "description", "background", "instructions", "instructionBlocks", "summaryRequest", "authorStyle",
  "firstInput", "objective", "possibleCharacters", "triggerEvents", "victoryCondition", "defeatCondition"
]);
export const USED_CHARACTER_FIELDS = new Set(["name", "description", "skills", "initialTrackedItemValues", "portraitPromptDetails"]);
export const USED_TRIGGER_FIELDS = new Set(["name", "title", "triggerOnStartOfGame", "triggerConditions", "triggerEffects", "effect", "instructions", "data"]);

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
/** Entries come in this order, so the design notes are first. */
const KEPT_LABELS = [...new Set([...KEPT_WORLD_FIELDS.values(), ...KEPT_CHARACTER_FIELDS.values()])].filter((label) => label !== null);
const KEPT_TRIGGER_FIELDS = new Map<string, string | null>([["id", null]]);

export type InfiniteWorldsUnusedEntry = Readonly<{
  /** The name in the source, such as `possibleCharacters.portrait`. */
  field: string;
  /** Null for a technical field that nobody needs to read. Undefined for a field the importer does not know. */
  label: string | null | undefined;
  /** The character or trigger that holds the field. Empty for the world itself. */
  owner: string;
  value: unknown;
}>;

function rows(value: unknown): JsonObject[] {
  return (Array.isArray(value) ? value : [value]).map((row) => row && typeof row === "object" && !Array.isArray(row) ? row as JsonObject : {});
}

function holdsSomething(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(holdsSomething);
  if (value && typeof value === "object") return Object.values(value).some(holdsSomething);
  return typeof value === "string" ? Boolean(value.trim()) : Boolean(value);
}

/** Every filled part of an export that stories do not use. The import preview and the world editors both read this. */
export function infiniteWorldsUnusedEntries(source: JsonObject): InfiniteWorldsUnusedEntry[] {
  const groups = [
    ["", source, USED_WORLD_FIELDS, KEPT_WORLD_FIELDS],
    ["possibleCharacters.", source.possibleCharacters, USED_CHARACTER_FIELDS, KEPT_CHARACTER_FIELDS],
    ["triggerEvents.", source.triggerEvents, USED_TRIGGER_FIELDS, KEPT_TRIGGER_FIELDS]
  ] as const;
  const entries = groups.flatMap(([prefix, value, used, kept]) => rows(value).flatMap((row) => Object.entries(row)
    .filter(([key, entry]) => !used.has(key) && holdsSomething(entry))
    .map(([key, entry]) => ({ field: prefix + key, label: kept.get(key), owner: prefix ? String(row.name ?? row.title ?? "") : "", value: entry }))));
  const position = ({ label }: InfiniteWorldsUnusedEntry) => label ? KEPT_LABELS.indexOf(label) : KEPT_LABELS.length;
  return entries.sort((left, right) => position(left) - position(right));
}
