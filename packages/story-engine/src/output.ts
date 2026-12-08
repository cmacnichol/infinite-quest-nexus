import {
  storyTurnOutputHistoricalSchema,
  storyTurnOutputSchema,
  type StoryTurnOutput
} from "../../contracts/src/generation.js";
import { containsMechanicsLanguage, mechanicsLanguageMatches } from "../../domain/src/text.js";
import { formatNarrationParagraphs } from "./narration-formatting.js";
import { extractPartialNarrationParagraphs, isNarrationParagraphsComplete, joinProviderNarration } from "./narration-paragraphs.js";
import { narrationFormatSignals, type NarrationFormatSignals } from "./narration-format-signals.js";
import { unescapeJsonString } from "./json-unescape.js";

export { containsMechanicsLanguage, mechanicsLanguageMatches } from "../../domain/src/text.js";

export type StoryParseResult =
  | { ok: true; story: StoryTurnOutput; formatSignals?: NarrationFormatSignals }
  | { ok: false; code: "invalid_json" | "invalid_schema" | "mechanics_leak"; errors: string[] };

export type StoryMemoryDefaults = {
  continuitySummary?: string;
  canonicalFacts?: string[];
  supersededFacts?: string[];
  openThreads?: string[];
};

export function extractJsonObject(content: string): unknown {
  const value = String(content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  const start = value.indexOf("{");
  if (start < 0) throw new SyntaxError("The response did not contain a JSON object.");
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < value.length; index += 1) {
    const character = value[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === '"') inString = false;
      continue;
    }
    if (character === '"') inString = true;
    else if (character === "{") depth += 1;
    else if (character === "}") {
      depth -= 1;
      if (depth === 0) return JSON.parse(value.slice(start, index + 1));
    }
  }
  throw new SyntaxError("The JSON object ended before its closing brace.");
}

export function extractPartialNarration(content: string): string {
  const raw = String(content ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  if (!raw) return "";
  if (raw.startsWith("{")) {
    const paragraphs = extractPartialNarrationParagraphs(raw);
    if (paragraphs !== null) return containsMechanicsLanguage(paragraphs) ? "" : paragraphs;
    const match = /["']narration["']\s*:\s*"/i.exec(raw);
    if (!match) return "";
    const start = match.index + match[0].length;
    let end = raw.length;
    let escaped = false;
    for (let index = start; index < raw.length; index += 1) {
      const character = raw[index];
      if (escaped) {
        escaped = false;
      } else if (character === "\\") {
        escaped = true;
      } else if (character === '"') {
        end = index;
        break;
      }
    }
    const slice = raw.slice(start, end);
    const unescaped = unescapeJsonString(slice);
    if (containsMechanicsLanguage(unescaped)) return "";
    return formatNarrationParagraphs(unescaped);
  }
  const unescaped = unescapeJsonString(raw);
  if (containsMechanicsLanguage(unescaped)) return "";
  return formatNarrationParagraphs(unescaped);
}

export function isNarrationFieldComplete(raw: string): boolean {
  if (!raw || !raw.startsWith("{")) return false;
  if (/["']narration_paragraphs["']\s*:\s*\[/.test(raw)) return isNarrationParagraphsComplete(raw);
  const match = /["']narration["']\s*:\s*"/i.exec(raw);
  if (!match) return false;
  const start = match.index + match[0].length;
  let escaped = false;
  for (let index = start; index < raw.length; index += 1) {
    const character = raw[index];
    if (escaped) {
      escaped = false;
    } else if (character === "\\") {
      escaped = true;
    } else if (character === '"') {
      return true; // We found the closing quote for the narration field
    }
  }
  return false;
}

export interface StoryOutputOptions {
  /** True for Storyteller (story-only-v2): tracker_updates is ignored at commit, so it is not scanned for mechanics language. */
  readonly trackersInactive?: boolean;
}

function storyTextFields(story: StoryTurnOutput, options: StoryOutputOptions = {}): Array<[string, string]> {
  const fields: Array<[string, string]> = [
    ["narration", story.narration],
    ...story.choices.map((choice, index) => [`choices[${index}]`, choice] as [string, string]),
    ["custom_action_suggestion", story.custom_action_suggestion],
    ["scratchpad", story.scratchpad],
    ["image_prompt", story.image_prompt],
    ["tracker_updates", JSON.stringify(story.tracker_updates)],
    ["continuity_summary", story.continuity_summary],
    ["canonical_facts", JSON.stringify(story.canonical_facts)],
    ["superseded_facts", JSON.stringify(story.superseded_facts)],
    // Fact IDs are typed authority references, not model-authored fiction.
    // Scanning their serialized UUIDs can mistake an `ac12` segment for armor
    // class language and reject an otherwise valid turn.
    ["canonical_fact_updates", story.canonical_fact_updates.map((update) => update.content).join("\n")],
    ["open_threads", JSON.stringify(story.open_threads)]
  ];
  return options.trackersInactive ? fields.filter(([field]) => field !== "tracker_updates") : fields;
}

export function mechanicsLeakFields(story: StoryTurnOutput, options: StoryOutputOptions = {}): string[] {
  return storyTextFields(story, options)
    .filter(([, value]) => containsMechanicsLanguage(value))
    .map(([field]) => field);
}

export function mechanicsLeakErrors(story: StoryTurnOutput, options: StoryOutputOptions = {}): string[] {
  return storyTextFields(story, options).flatMap(([field, value]) => {
    const matches = mechanicsLanguageMatches(value);
    if (!matches.length) return [];
    const terms = [...new Set(matches.map((match) => match.text))].slice(0, 5);
    return [`Mechanics language detected in ${field}: ${terms.map((term) => JSON.stringify(term)).join(", ")}.`];
  });
}

function normalizeHistoricalStoryOutput(parsed: unknown, defaults: StoryMemoryDefaults): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const story = parsed as Record<string, unknown>;
  const narration = typeof story.narration === "string" ? story.narration.trim() : "";
  return {
    ...story,
    continuity_summary: story.continuity_summary === undefined
      ? String(defaults.continuitySummary || narration).trim().slice(0, 20_000)
      : story.continuity_summary,
    canonical_facts: story.canonical_facts === undefined ? (defaults.canonicalFacts || []) : story.canonical_facts,
    superseded_facts: story.superseded_facts === undefined ? (defaults.supersededFacts || []) : story.superseded_facts,
    open_threads: story.open_threads === undefined ? (defaults.openThreads || []) : story.open_threads
  };
}

/**
 * Current provider boundary: accept documented no-op omissions, a content-only
 * fact wrapper, and surplus valid choices, then let the strict wire schema
 * reject anything else. Historical/import compatibility stays separate.
 */
function normalizeProviderStoryOutput(parsed: unknown): unknown {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return parsed;
  const story = parsed as Record<string, unknown>;
  // Providers can return extra options despite the exact-four wire contract.
  // Validate every option before dropping any so malformed or mechanical text
  // cannot disappear through normalization. The caller retains the raw response.
  const choices = Array.isArray(story.choices) && story.choices.length > 4
    && story.choices.every((choice) => storyTurnOutputSchema.shape.choices.element.safeParse(choice).success
      && !containsMechanicsLanguage(choice))
    ? story.choices.slice(0, 4)
    : story.choices;
  const canonicalFacts = Array.isArray(story.canonical_facts)
    ? story.canonical_facts.map((fact) => {
      if (!fact || typeof fact !== "object" || Array.isArray(fact)) return fact;
      const keys = Object.keys(fact);
      return keys.length === 1 && keys[0] === "content" && typeof fact.content === "string"
        ? fact.content
        : fact;
    })
    : story.canonical_facts;
  return {
    ...story,
    ...(choices === story.choices ? {} : { choices }),
    ...(story.superseded_facts === undefined ? { superseded_facts: [] } : {}),
    ...(story.canonical_fact_updates === undefined ? { canonical_fact_updates: [] } : {}),
    ...(canonicalFacts === story.canonical_facts ? {} : { canonical_facts: canonicalFacts })
  };
}

export function parseStoryOutput(content: string, memoryDefaults: StoryMemoryDefaults = {}, options: StoryOutputOptions = {}): StoryParseResult {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(content);
  } catch (error) {
    return { ok: false, code: "invalid_json", errors: [error instanceof Error ? error.message : String(error)] };
  }
  const joined = joinProviderNarration(parsed);
  if (!joined.ok) return { ok: false, code: "invalid_schema", errors: [joined.error] };
  const validated = storyTurnOutputSchema.safeParse(normalizeProviderStoryOutput(joined.value));
  if (!validated.success) {
    return { ok: false, code: "invalid_schema", errors: validated.error.issues.map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`) };
  }
  const story = {
    ...validated.data,
    narration: formatNarrationParagraphs(validated.data.narration)
  };
  const leakErrors = mechanicsLeakErrors(story, options);
  if (leakErrors.length) return { ok: false, code: "mechanics_leak", errors: leakErrors };
  return { ok: true, story, formatSignals: narrationFormatSignals(validated.data.narration, story.narration) };
}

/**
 * Compatibility boundary for accepted/imported pre-v14 output only. Current
 * provider responses must use parseStoryOutput so missing replacements fail.
 */
export function parseHistoricalStoryOutput(content: string, memoryDefaults: StoryMemoryDefaults = {}): StoryParseResult {
  let parsed: unknown;
  try {
    parsed = extractJsonObject(content);
  } catch (error) {
    return { ok: false, code: "invalid_json", errors: [error instanceof Error ? error.message : String(error)] };
  }
  const joined = joinProviderNarration(parsed);
  if (!joined.ok) return { ok: false, code: "invalid_schema", errors: [joined.error] };
  const validated = storyTurnOutputHistoricalSchema.safeParse(normalizeHistoricalStoryOutput(joined.value, memoryDefaults));
  if (!validated.success) {
    return { ok: false, code: "invalid_schema", errors: validated.error.issues.map((issue) => `${issue.path.join(".") || "response"}: ${issue.message}`) };
  }
  const story: StoryTurnOutput = {
    ...validated.data,
    scratchpad: validated.data.scratchpad ?? "",
    continuity_summary: validated.data.continuity_summary ?? "",
    canonical_facts: validated.data.canonical_facts ?? [],
    superseded_facts: validated.data.superseded_facts ?? [],
    canonical_fact_updates: validated.data.canonical_fact_updates ?? [],
    open_threads: validated.data.open_threads ?? [],
    narration: formatNarrationParagraphs(validated.data.narration)
  };
  const leakErrors = mechanicsLeakErrors(story);
  if (leakErrors.length) return { ok: false, code: "mechanics_leak", errors: leakErrors };
  return { ok: true, story };
}
