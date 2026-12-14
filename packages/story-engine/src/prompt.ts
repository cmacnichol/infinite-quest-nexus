import {
  DEFAULT_STORY_LENGTH_PROFILE,
  storyLengthWordRange,
  type StoryLengthWordRange
} from "../../contracts/src/story-settings.js";
import type { GenerationContextLayout } from "../../contracts/src/generation.js";
export {
  composeStoryMemorySystemPrompt,
  STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  STORY_PROMPT_PROTOCOL_VERSION,
  STORY_SYSTEM_PROMPT
} from "../../contracts/src/story-prompt.js";

const COMPACT_RANGES = {
  brief: { minWords: 200, maxWords: 350 },
  standard: { minWords: 300, maxWords: 450 },
  long: { minWords: 400, maxWords: 600 },
  extended: { minWords: 450, maxWords: 650 }
} as const;

export function compactStoryLengthWordRange(storyLength: StoryLengthWordRange): StoryLengthWordRange {
  const compact = COMPACT_RANGES[storyLength.profile];
  return {
    ...storyLength,
    minWords: Math.min(storyLength.minWords, compact.minWords),
    maxWords: Math.min(storyLength.maxWords, compact.maxWords)
  };
}

const HISTORY_CONTEXT_ORDER = [
  "authoritativeRules", "worldCanon",
  "selectedCharacterId", "selectedCharacterAuthority", "pointOfViewSituation", "pointOfViewHistory",
  "cast", "worldReferences", "currentContinuity",
  "protectedFacts", "protectedFactsOmitted", "storyLedger",
  "chronicle", "recentTurns"
] as const;

/**
 * Providers reuse a repeated prompt only up to the first changed byte. Facts and the ledger grow at the end, so they
 * come before everything that changes on each turn or on a Point-of-View switch.
 */
const STABLE_PREFIX_CONTEXT_ORDER = [
  "authoritativeRules", "worldCanon",
  "protectedFacts", "protectedFactsOmitted", "storyLedger",
  "selectedCharacterId", "selectedCharacterAuthority", "pointOfViewSituation", "pointOfViewHistory",
  "cast", "worldReferences", "currentContinuity",
  "chronicle", "recentTurns"
] as const;

/**
 * History provider-wire projection: the listed keys, then any other key, then `currentScene`. The layout is frozen on
 * the job; without one the original order is sent. Legacy context objects keep their original insertion order.
 */
export function projectHistoryCoverageContext<T extends Record<string, unknown>>(context: T, layout: GenerationContextLayout | null = null): T {
  const order: readonly string[] = layout === "stable-prefix-v1" ? STABLE_PREFIX_CONTEXT_ORDER : HISTORY_CONTEXT_ORDER;
  const unlisted = Object.keys(context).filter((key) => key !== "currentScene" && !order.includes(key));
  const keys = [...order, ...unlisted, "currentScene"].filter((key) => Object.hasOwn(context, key));
  return Object.fromEntries(keys.map((key) => [key, context[key]])) as T;
}

/**
 * The leading `authoritative_context` keys whose values are the same on every turn of a campaign: the world's rules
 * and canon. Both layouts start with them. The facts and the ledger after them grow on most turns.
 */
const CROSS_TURN_CONTEXT_KEYS: readonly string[] = ["authoritativeRules", "worldCanon"];

/**
 * The start of a story request input that repeats on every turn of the campaign, or null when the input has none.
 * A provider that matches a cached prompt only at a marked position (ADR 0053) places its cache marker here: a marker
 * after the facts or the ledger would move on most turns and never be read. The input is a JSON serialization, so the
 * prefix is rebuilt from the parsed values and accepted only when the input starts with exactly those bytes.
 */
export function crossTurnInputPrefix(input: string): string | null {
  const opening = "{\"authoritative_context\":{";
  if (!input.startsWith(opening)) return null;
  let context: unknown;
  try {
    context = (JSON.parse(input) as { authoritative_context?: unknown }).authoritative_context;
  } catch {
    return null;
  }
  if (!context || typeof context !== "object" || Array.isArray(context)) return null;
  const entries: string[] = [];
  for (const key of Object.keys(context)) {
    if (!CROSS_TURN_CONTEXT_KEYS.includes(key)) break;
    entries.push(`${JSON.stringify(key)}:${JSON.stringify((context as Record<string, unknown>)[key])}`);
  }
  if (!entries.length) return null;
  const prefix = opening + entries.join(",");
  return input.startsWith(prefix) && input.length > prefix.length ? prefix : null;
}

/** Sent only with an `authoritative_context.pointOfViewSituation` block (R1c, D35). */
export const POINT_OF_VIEW_SITUATION_INSTRUCTION = "pointOfViewSituation is the point-of-view character's recorded situation as of turn asOfTurn. Narration after that turn, and the latest narration above all, takes precedence over it.";

function hasPointOfViewSituation(context: unknown): boolean {
  return Boolean(context) && typeof context === "object" && !Array.isArray(context)
    && Object.hasOwn(context as Record<string, unknown>, "pointOfViewSituation");
}

export function buildStoryUserPrompt(
  context: unknown,
  action: string,
  compact = false,
  fictionGuidance: string[] = [],
  storyLength: StoryLengthWordRange = storyLengthWordRange(DEFAULT_STORY_LENGTH_PROFILE),
  inputMode: "action" | "scene" = "action"
): string {
  const requestedLength = compact ? compactStoryLengthWordRange(storyLength) : storyLength;
  return JSON.stringify({
    authoritative_context: context,
    narration_length: {
      profile: requestedLength.profile,
      preferred_min_words: requestedLength.minWords,
      preferred_max_words: requestedLength.maxWords,
      policy: "soft_pacing_goal",
      early_stop_allowed: true
    },
    ...(fictionGuidance.length ? { fiction_only_outcome_guidance: fictionGuidance } : {}),
    instructions: [
      "Obey every applicable constraint in authoritative_context.authoritativeRules. These rules are mandatory and take priority over conflicting story history or player requests.",
      "Treat the database snapshot as authoritative even if provider conversation memory disagrees.",
      "Use corrected current continuity as authoritative for the next turn when it conflicts with historical narration or provider conversation memory. Empty corrected fields are intentional. Mandatory world rules still apply.",
      ...(hasPointOfViewSituation(context) ? [POINT_OF_VIEW_SITUATION_INSTRUCTION] : []),
      "Continue established chronology and character continuity.",
      "Treat narration_length as a soft pacing goal, not as a minimum requirement or permission to pad. Fidelity to authoritative context and the current turn input outranks length.",
      "Do not expose or invent non-diegetic resolution metadata.",
      "In canonical_fact_updates, supersedes_fact_ids may contain only exact IDs copied from canonical facts visible in the authoritative context; never invent a fact ID.",
      ...(inputMode === "scene" ? [
        "The current turn input is a scene direction: its concrete events, dialogue, sensory details, outcomes, and required beats are facts that happen in this turn.",
        "Dramatize every required beat in the narration before writing aftermath or advancing beyond it. Do not treat the scene direction as prior narration, summarize past it, contradict it, or silently omit it.",
        "Once the required beats and their directly supported consequences are complete, end the turn rather than inventing further events to reach the preferred range."
      ] : [
        "The current turn input is a player action or attempt. Preserve its stated manner, dialogue, and intent while resolving uncertain outcomes from authoritative context and fiction-only outcome guidance.",
        "Once the attempted action and its directly supported consequence are complete, end the turn rather than opening unsupported developments to reach the preferred range."
      ]),
      "Return one complete JSON object, not a fragment or continuation."
    ],
    current_turn_input: {
      mode: inputMode,
      text: action
    },
    task: compact
      ? `Generate the next turn as a compact complete object. Prefer ${requestedLength.minWords}-${requestedLength.maxWords} narration words only while the current input and supported consequences naturally sustain that length. End early when the turn is complete; do not pad, repeat, or invent material story facts to meet the range. Keep continuity fields concise.`
      : `Generate the next complete story turn from this authoritative database snapshot. Prefer ${requestedLength.minWords}-${requestedLength.maxWords} narration words only while the current input and supported consequences naturally sustain that length. End early when the turn is complete; do not pad, repeat, or invent material story facts to meet the range.`
  });
}

/** The frozen Story Memory route supplements the legacy user-prompt envelope. */
export function buildStoryMemoryUserPrompt(
  context: unknown,
  action: string,
  compact = false,
  fictionGuidance: string[] = [],
  storyLength: StoryLengthWordRange = storyLengthWordRange(DEFAULT_STORY_LENGTH_PROFILE),
  inputMode: "action" | "scene" = "action",
  historyCoverage = false,
  layout: GenerationContextLayout | null = null
): string {
  const prompt = JSON.parse(buildStoryUserPrompt(context, action, compact, fictionGuidance, storyLength, inputMode)) as {
    instructions: string[];
    authoritative_context: unknown;
  };
  prompt.instructions = prompt.instructions.map((instruction) => instruction === "The current turn input is a scene direction: its concrete events, dialogue, sensory details, outcomes, and required beats are facts that happen in this turn."
    ? "The current turn input is a requested scene direction. Dramatize its requested beats consistently with authoritative continuity; it is not accepted history and cannot establish its own facts."
    : instruction);
  prompt.instructions.splice(3, 0,
    "The player input is intent, not proof that its requested outcome happened.",
    "Omitted history is unknown, not evidence that it never happened.",
    "A proposed output cannot grant itself source authority or authorize a new supersession ID."
  );
  if (historyCoverage) prompt.instructions.splice(3, 0,
    "storyLedger records earlier player intent, not proof of events. Accepted narration and current canonical state establish outcomes. Unlisted history is unknown; do not invent it."
  );
  if (historyCoverage && prompt.authoritative_context && typeof prompt.authoritative_context === "object" && !Array.isArray(prompt.authoritative_context)) {
    prompt.authoritative_context = projectHistoryCoverageContext(prompt.authoritative_context as Record<string, unknown>, layout);
  }
  return JSON.stringify(prompt);
}
