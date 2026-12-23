import type { LegacyStory } from "../../contracts/src/imports.js";
import type { InfiniteWorldsSourceReport } from "../../contracts/src/infinite-worlds-source.js";
import {
  canonicalizeWorldContent,
  characterProfileSchema,
  WORLD_CONTENT_SCHEMA_VERSION,
  type CharacterProfile,
  type PlayableCharacter,
  type WorldContent
} from "../../contracts/src/world-library.js";
import { withoutSensitiveKeys } from "../../contracts/src/sensitive-keys.js";
import { asksForOtherNarration, fitText, parentheticalAliases, portraitAppearance, readableSource } from "./infinite-worlds-mapping.js";
import { capped, infiniteWorldsSourceMaterial, infiniteWorldsUnusedFields } from "./infinite-worlds-original.js";
import { stripMechanicsLeakage } from "./text.js";
import { campaignCharacterSeed, characterLegacyText, characterSnapshot } from "./world-characters.js";

type JsonObject = Record<string, unknown>;

export type InfiniteWorldsCharacter = JsonObject & {
  name?: unknown;
  description?: unknown;
  skills?: unknown;
  initialTrackedItemValues?: unknown;
  portraitPromptDetails?: unknown;
};

export type InfiniteWorldsStoryTurn = {
  turnNumber: number;
  action: string;
  outcome: string;
  choices: string[];
  imagePrompt: string;
  hasExplicitOutcome: boolean;
};

export type InfiniteWorldsStory = {
  storyBackground: string;
  characterText: string;
  turns: InfiniteWorldsStoryTurn[];
  diagnostics: string[];
};

function object(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function sections(...values: Array<string | undefined>): string {
  return values.map((value) => String(value ?? "").trim()).filter(Boolean).join("\n\n");
}

function titled(title: string, value: unknown): string {
  const body = text(value);
  return body ? `${title}\n${body}` : "";
}

/** What the import did with the source. It stays outside the world, whose schema drops unknown keys. */
export type InfiniteWorldsImportReport = InfiniteWorldsSourceReport & Readonly<{ warnings: readonly string[] }>;

export type InfiniteWorldsPortableWorld = { format: "infinite-quest-world"; formatVersion: 1; title: string; content: WorldContent };

/** Fits one value to its limit and records a warning when text was cut. */
type Fit = (value: string, maximum: number, label: string) => string;

const MAX_NAME = 200;
const MAX_SHORT_TEXT = 2_000;
const MAX_LONG_TEXT = 200_000;
const MAX_PROFILE_TEXT = 20_000;
/** Appearance fields that hold a sentence. The others hold a few words (`characterProfileSchema`). */
const LONG_APPEARANCE_FIELDS = new Set(["hair", "clothing", "otherVisualDetails"]);
/** The campaign's own limits for event rules (`playerEventTriggerSchema`). A longer rule imports, then blocks every new campaign. */
const MAX_EVENT_RULES = 200;
const MAX_RULE_LABEL = 300;
const MAX_RULE_TEXT = 4_000;

export function isInfiniteWorldsWorld(value: unknown): value is JsonObject {
  const source = object(value);
  return Array.isArray(source.possibleCharacters)
    || (Array.isArray(source.triggerEvents) && ("background" in source || "instructions" in source || "firstInput" in source))
    || (("schemaVersion" in source || "autoAdvanceVersion" in source) && ("background" in source || "instructions" in source || "objective" in source));
}

export function infiniteWorldsCharacters(value: unknown): InfiniteWorldsCharacter[] {
  const source = object(value);
  return Array.isArray(source.possibleCharacters)
    ? source.possibleCharacters.map(object).filter((character) => Object.keys(character).length) as InfiniteWorldsCharacter[]
    : [];
}

function skillPercent(value: unknown): number {
  const score = Number(value);
  if (!Number.isFinite(score)) return 50;
  if (score <= 1) return 20;
  if (score === 2) return 40;
  if (score === 3) return 60;
  if (score === 4) return 80;
  return 99;
}

function identifier(prefix: string, value: string, index: number): string {
  const slug = value.toLocaleLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 80);
  return `${prefix}-${index + 1}${slug ? `-${slug}` : ""}`;
}

function rpgStats(skills: unknown, characterName: string): JsonObject[] {
  const entries: Array<[string, unknown]> = [];
  if (Array.isArray(skills)) {
    for (const item of skills) {
      if (typeof item === "string") entries.push([item, 3]);
      else {
        const row = object(item);
        entries.push([text(row.name ?? row.skill ?? row.stat) || "Skill", row.value ?? row.score ?? row.rating ?? 3]);
      }
    }
  } else {
    for (const [name, value] of Object.entries(object(skills))) entries.push([name, value]);
  }
  return entries.filter(([name]) => name.trim()).map(([name, value], index) => ({
    id: identifier("iw-stat", name, index),
    name: name.trim(),
    value: skillPercent(value),
    note: `Imported from Infinite Worlds${characterName ? ` for ${characterName}` : ""}. Original 1–5 rating: ${text(value) || "unknown"}.`
  }));
}

function trackers(items: unknown, ownerName: string): JsonObject[] {
  return (Array.isArray(items) ? items : []).map((item, index) => {
    if (typeof item === "string") return { id: identifier("iw-tracker", item, index), name: item, rules: `Track this item${ownerName ? ` for ${ownerName}` : ""} whenever it changes.`, value: item };
    const row = object(item);
    const name = text(row.name ?? row.title ?? row.label ?? row.item ?? row.key) || `Tracked Item ${index + 1}`;
    const description = text(row.description ?? row.details ?? row.context ?? row.prompt ?? row.rules);
    return {
      id: identifier("iw-tracker", name, index),
      name,
      rules: text(row.updateRules ?? row.update_rules ?? row.whenToUpdate ?? row.when_to_update ?? row.rules) || description || `Track this item${ownerName ? ` for ${ownerName}` : ""} whenever it changes.`,
      value: readableSource(row.value ?? row.initialValue ?? row.initial_value ?? row.currentValue ?? row.current_value ?? row.startingValue ?? row.starting_value) || description || "Not yet established."
    };
  });
}

function eventRule(id: string, label: string, timing: "before" | "after", condition: string, effect: string, fit: Fit): JsonObject {
  const shortLabel = fitText(label, 80).text;
  return {
    id,
    label: fit(label, MAX_RULE_LABEL, `The name of “${shortLabel}”`),
    timing,
    condition: fit(condition, MAX_RULE_TEXT, `The condition of “${shortLabel}”`),
    effect: fit(effect, MAX_RULE_TEXT, `The text of “${shortLabel}”`),
    addTextAfter: timing === "after",
    triggeredCount: 0,
    lastTriggeredTurn: null,
    lastTriggeredAt: null
  };
}

function eventTriggers(events: unknown, fit: Fit): JsonObject[] {
  return (Array.isArray(events) ? events : []).flatMap((item, index) => {
    const event = object(item);
    const name = text(event.name ?? event.title) || `Infinite Worlds Trigger ${index + 1}`;
    const conditions = Array.isArray(event.triggerConditions) ? event.triggerConditions.map((condition) => {
      const row = object(condition);
      return typeof condition === "string" ? condition : text(row.text ?? row.condition ?? row.data) || readableSource(condition);
    }).filter(Boolean) : [];
    const effects = Array.isArray(event.triggerEffects) ? event.triggerEffects.map((effect) => {
      const row = object(effect);
      return typeof effect === "string" ? effect : text(row.data ?? row.text ?? row.effect ?? row.instructions) || readableSource(effect);
    }).filter(Boolean) : [];
    const condition = `${name}: ${event.triggerOnStartOfGame ? "At the start of the adventure. " : ""}${conditions.join("\n") || `When the “${name}” trigger should fire.`}`;
    const effect = effects.join("\n\n") || text(event.effect ?? event.instructions ?? event.data) || readableSource(event);
    return effect ? [eventRule(identifier("iw-trigger", name, index), name, "before", condition, effect, fit)] : [];
  });
}

function conditionTrigger(value: unknown, label: string, id: string, fit: Fit): JsonObject[] {
  const row = object(value);
  const condition = typeof value === "string" ? value.trim() : readableSource(row.condition ?? row.when ?? row.name);
  const effect = typeof value === "string" ? "" : readableSource(row.effect ?? row.result ?? row.outcome ?? row.data ?? row.text);
  // Exports carry both endings even when the author left them empty.
  if (!condition && !effect) return [];
  return [eventRule(id, label, "after", `${label}: ${condition || `When the ${label.toLowerCase()} is met.`}`,
    effect || `Resolve the ${label.toLowerCase()} according to the imported source.`, fit)];
}

function sourceGenre(source: JsonObject): string {
  const stated = text(object(source.imagePromptDetails).illustrGenre);
  if (stated) return stated;
  const material = sections(text(source.title), text(source.background), text(source.instructions), text(source.objective)).toLowerCase();
  const values: string[] = [];
  if (/\b(software|computer|interface|program|reality)\b/.test(material)) values.push("contemporary science fiction");
  if (/\b(magic|wizard|spell|fantasy)\b/.test(material)) values.push("fantasy");
  if (/\b(murder|mystery|detective|investigat)/.test(material)) values.push("mystery");
  if (/\b(cyberpunk|megacorp|hacker|neon)\b/.test(material)) values.push("cyberpunk");
  if (/\b(zombie|undead|outbreak)\b/.test(material)) values.push("survival horror");
  return [...new Set(values)].join(", ");
}

/**
 * The description moves into the profile, because a story reads only the profile once a character has one.
 * Pose, setting and picture genre stay out: as character facts they would shape every later picture.
 */
function characterProfile(character: InfiniteWorldsCharacter, name: string, fit: Fit): CharacterProfile | undefined {
  const description = text(character.description);
  const portrait = object(character.portraitPromptDetails);
  const visual: Record<string, string> = portrait.illustrIsCharacter === false ? {}
    : { ...portraitAppearance(text(portrait.illustrAppearance)), clothing: text(portrait.illustrClothes) };
  const appearance = Object.fromEntries(Object.entries(visual).filter(([, value]) => value)
    .map(([field, value]) => [field, fit(value, LONG_APPEARANCE_FIELDS.has(field) ? MAX_PROFILE_TEXT : MAX_SHORT_TEXT, `The appearance of “${name}”`)]));
  const aliases = parentheticalAliases(name);
  if (!description && !aliases.length && !Object.keys(appearance).length) return undefined;
  const fits = description.length <= MAX_PROFILE_TEXT;
  return characterProfileSchema.parse({
    identity: { aliases },
    story: { background: fits ? description : "" },
    appearance,
    unclassifiedNotes: fits ? "" : fit(description, MAX_LONG_TEXT, `The description of “${name}”`)
  });
}

function playableCharacter(character: InfiniteWorldsCharacter, index: number, fit: Fit): PlayableCharacter {
  const name = fit(text(character.name), MAX_NAME, `The name of character ${index + 1}`) || `Character ${index + 1}`;
  const profile = characterProfile(character, name, fit);
  return {
    id: identifier("iw-character", name, index),
    name,
    characterText: "",
    ...(profile ? { profile } : {}),
    campaignUse: "playable",
    startingCastDefault: true,
    alwaysInContext: false,
    rpgStats: rpgStats(character.skills, name),
    defaultTriggers: trackers(character.initialTrackedItemValues, name),
    source: { type: "infinite-worlds-json", index }
  };
}

export function convertInfiniteWorldsWorld(value: unknown): InfiniteWorldsPortableWorld {
  return importInfiniteWorldsWorld(value).world;
}

export function importInfiniteWorldsWorld(value: unknown): { world: InfiniteWorldsPortableWorld; report: InfiniteWorldsImportReport } {
  if (!isInfiniteWorldsWorld(value)) throw new Error("The JSON does not look like an Infinite Worlds world export.");
  const source = object(value);
  const characters = infiniteWorldsCharacters(source);
  if (!characters.length) {
    throw Object.assign(
      new Error("The Infinite Worlds world export has no playable characters. Add at least one possible character before importing it."),
      { statusCode: 400 }
    );
  }
  const warnings: string[] = [];
  const fit: Fit = (candidate, maximum, label) => {
    const fitted = fitText(candidate, maximum);
    if (fitted.shortened) warnings.push(`${label} was shortened to ${maximum} characters.`);
    return fitted.text;
  };
  const title = fit(text(source.title ?? source.name), MAX_NAME, "The title") || "Imported Infinite Worlds Adventure";
  const playableCharacters = characters.map((character, index) => playableCharacter(character, index, fit));
  const defaultCharacter = playableCharacters[0];
  const defaultTriggers: JsonObject[] = text(source.summaryRequest) ? [{ name: "Continuity / source summary request", rules: "Update whenever source-important continuity changes occur.", value: text(source.summaryRequest) }] : [];
  const endings = [
    ...conditionTrigger(source.victoryCondition, "Victory condition", "iw-victory-condition", fit),
    ...conditionTrigger(source.defeatCondition, "Defeat condition", "iw-defeat-condition", fit)
  ];
  const events = eventTriggers(source.triggerEvents, fit);
  const triggers = [...events.slice(0, MAX_EVENT_RULES - endings.length), ...endings];
  const omitted = events.length + endings.length - triggers.length;
  if (omitted) warnings.push(`Only ${MAX_EVENT_RULES} event rules fit. ${omitted} ${omitted === 1 ? "trigger was" : "triggers were"} left out.`);
  const instructionBlocks = Array.isArray(source.instructionBlocks)
    ? source.instructionBlocks.map((item, index) => { const row = object(item); return titled(text(row.name) || `Instruction Block ${index + 1}`, row.content ?? row.text ?? row.instructions); }).filter(Boolean).join("\n\n")
    : "";
  const { original, sourceMaterial } = infiniteWorldsSourceMaterial(source);
  const authorStyle = text(source.authorStyle);
  const tone = fitText(authorStyle, MAX_SHORT_TEXT);
  const content = canonicalizeWorldContent({
    schemaVersion: WORLD_CONTENT_SCHEMA_VERSION,
    world: {
      title,
      genre: fit(sourceGenre(source), MAX_SHORT_TEXT, "The genre"),
      tone: tone.text,
      backgroundStory: fit(text(source.background), MAX_LONG_TEXT, "The background"),
      premise: fit(sections(titled("Description", source.description), titled("Objective", source.objective)), MAX_LONG_TEXT, "The premise"),
      firstAction: fit(text(source.firstInput), MAX_LONG_TEXT, "The first action"),
      // A style too long for the tone is still an instruction, so it moves here whole.
      rules: fit(sections(titled("Main Infinite Worlds instructions", source.instructions), titled("Summary request", source.summaryRequest), instructionBlocks,
        tone.shortened ? titled("Full author style", authorStyle) : ""), MAX_LONG_TEXT, "The rules text")
    },
    playableCharacters,
    entities: [],
    relationships: [],
    rpgStats: [],
    defaultTriggers,
    eventTriggers: triggers,
    assets: [],
    ...(sourceMaterial ? { sourceMaterial } : {}),
    defaults: {
      importedFrom: "infinite-worlds-json",
      defaultPlayableCharacterId: defaultCharacter?.id || "",
      useRpgStats: playableCharacters.some((character) => character.rpgStats.length > 0)
    }
  });
  const textLost = warnings.length > 0;
  const stored = object(withoutSensitiveKeys(source));
  if (JSON.stringify(stored) !== JSON.stringify(source)) warnings.push("Values that look like passwords or access keys were not stored in the original file.");
  if (asksForOtherNarration(content.world.rules)) {
    warnings.push("The rules ask for first-person or third-person narration. Infinite Quest tells the story to \"you\", so the two can conflict. The rules were kept as written.");
  }
  if (original !== "whole") {
    warnings.push(`The original file is too large to keep with the world. ${original === "none" ? "What stories do not use is lost." : "Only the parts that stories do not use were kept."}${textLost ? " Shortened or left-out text is lost." : ""}`);
  }
  return {
    world: { format: "infinite-quest-world", formatVersion: 1, title, content },
    report: { ...infiniteWorldsUnusedFields(stored), original, warnings: capped(warnings) }
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function topLevelSection(source: string, heading: string): string {
  const startPattern = new RegExp(`--\\s*${escapeRegExp(heading)}\\s*--`, "i");
  const match = startPattern.exec(source);
  if (!match) return "";
  const rest = source.slice(match.index + match[0].length);
  const end = rest.search(/\n\s*--\s*(?:Character|Turn\s+\d+|Story Background)\s*--/i);
  return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

function subsection(block: string, heading: string): string {
  const marker = new RegExp(`(^|\\n)\\s*${escapeRegExp(heading)}\\s*\\n\\s*-{2,}\\s*\\n`, "i");
  const match = marker.exec(block);
  if (!match) return "";
  const rest = block.slice(match.index + match[0].length);
  const end = rest.search(/\n\s*(?:Action|Outcome|Choices?|Options?|Possible Actions?|Image Prompt)\s*\n\s*-{2,}\s*\n/i);
  return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

function choiceList(value: string): string[] {
  const source = value.trim();
  if (!source) return [];
  if (source.startsWith("[")) {
    try {
      const parsed = JSON.parse(source) as unknown;
      if (Array.isArray(parsed)) return [...new Set(parsed.map(text).filter(Boolean))].slice(0, 4);
    } catch { /* use line format */ }
  }
  return [...new Set(source.split(/\n+/).map((line) => line.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").trim()).filter(Boolean))].slice(0, 4);
}

export function parseInfiniteWorldsStory(value: string): InfiniteWorldsStory {
  const source = String(value ?? "").replace(/\r\n?/g, "\n");
  const turns: InfiniteWorldsStoryTurn[] = [];
  const expression = /--\s*Turn\s+(\d+)\s*--([\s\S]*?)(?=\n\s*--\s*Turn\s+\d+\s*--|$)/gi;
  let match: RegExpExecArray | null;
  while ((match = expression.exec(source))) {
    const block = match[2] ?? "";
    const explicitOutcome = subsection(block, "Outcome");
    const action = subsection(block, "Action");
    const outcome = explicitOutcome || block.trim();
    if (!outcome && !action) continue;
    const choicesText = ["Choices", "Choice", "Options", "Option", "Possible Actions"].map((heading) => subsection(block, heading)).find(Boolean) || "";
    turns.push({
      turnNumber: Number(match[1]) || turns.length + 1,
      action,
      outcome,
      choices: choiceList(choicesText),
      imagePrompt: subsection(block, "Image Prompt"),
      hasExplicitOutcome: Boolean(explicitOutcome)
    });
  }
  const diagnostics: string[] = [];
  const numbers = turns.map((turn) => turn.turnNumber);
  if (new Set(numbers).size !== numbers.length) diagnostics.push("The source contains duplicate turn numbers.");
  if (turns.some((turn) => !turn.hasExplicitOutcome)) diagnostics.push("One or more turns did not have an explicit Outcome section; their complete turn block was retained.");
  if (turns.slice(1).some((turn) => !turn.action)) diagnostics.push("One or more later turns did not include a selected Action.");
  return { storyBackground: topLevelSection(source, "Story Background"), characterText: topLevelSection(source, "Character"), turns, diagnostics };
}

export function infiniteWorldsStoryToLegacyStory(parsed: InfiniteWorldsStory, worldContent: WorldContent, sourceName: string, selectedCharacterId?: string): LegacyStory {
  if (!parsed.turns.length) throw new Error("No '-- Turn N --' sections were found in the Infinite Worlds story text.");
  const seed = campaignCharacterSeed(worldContent, selectedCharacterId);
  const overview = {
    ...worldContent.world,
    character: characterLegacyText(null, characterSnapshot(seed.character)) || seed.character.name
  };
  const turns = parsed.turns.map((turn, index) => ({
    turnNumber: index + 1,
    action: stripMechanicsLeakage(turn.action || (index === 0 ? overview.firstAction || "Imported opening scene" : "Continue.")).text,
    narration: stripMechanicsLeakage(turn.outcome).text,
    choices: (turn.choices.length ? turn.choices : parsed.turns[index + 1]?.action ? [parsed.turns[index + 1]!.action] : []).map((choice) => stripMechanicsLeakage(choice).text).filter(Boolean),
    imagePrompt: stripMechanicsLeakage(turn.imagePrompt).text,
    importedFrom: { source: "Infinite Worlds", sourceFileName: sourceName, sourceTurnNumber: turn.turnNumber }
    // No createdAt: the TXT has no dates, and the import fingerprint covers the story, so a clock value would hide a repeat.
  }));
  return {
    world: overview,
    turns,
    rpgStats: seed.rpgStats,
    defaultTriggers: seed.defaultTriggers,
    eventTriggers: worldContent.eventTriggers,
    scratchpad: "",
    fullHistory: turns.map((turn) => `Turn ${turn.turnNumber}\nAction: ${turn.action}\n${turn.narration}`).join("\n\n"),
    fullHistoryCompressedThroughTurn: turns.length,
    storyImportProvenance: { sourceType: "infinite_worlds_story_txt", sourceName, diagnostics: parsed.diagnostics, selectedCharacterId: seed.character.id, selectedCharacterName: seed.character.name }
  };
}
