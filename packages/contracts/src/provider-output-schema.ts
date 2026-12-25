import { MAX_ILLUSTRATION_CAST_MEMBERS } from "./illustration-cast.js";
import { z } from "zod";
import { sha256Hex } from "./hash.js";
import { castFieldSchema, castTrackedFieldSchema } from "./campaign-cast.js";
import { CAST_CLOTHING_MAX_ITEMS } from "./campaign-cast-discovery.js";

/**
 * Provider-facing response envelopes for new version-two execution contracts.
 * These are deliberately independent of local Zod acceptance schemas: local
 * parsing still owns coercion, defaults, evidence binding, and semantic checks.
 */
export const providerOutputSchemaOperationV2Schema = z.enum([
  "story", "choices", "continuity_review", "rpg_assessment", "event_trigger_before", "event_trigger_after",
  "cast_suggestion", "cast_draft", "supporting_character", "scene_coverage", "event_coverage", "world_outline", "world_seed_character", "standalone_character",
  "character_organizer", "source_extraction", "source_synthesis", "source_character", "illustration_prompt_refinement", "cast_discovery"
]);
export type ProviderOutputSchemaOperationV2 = z.infer<typeof providerOutputSchemaOperationV2Schema>;

/**
 * Logical invocation identities stay separate from provider envelope names.
 * Initial and repair calls can share one envelope while retaining different
 * frozen prompts, plan hashes, and audit identities.
 */
export const responseContractOperationV2Schema = z.enum([
  "story_generation", "story_recovery", "story_choice_repair", "event_extension", "scene_coverage_rewrite",
  "story_continuity_review", "story_continuity_repair", "rpg_assessment", "event_trigger_before",
  "event_trigger_after", "scene_coverage_validation", "event_coverage_validation",
  "world_outline", "world_outline_repair", "world_seed_character", "world_seed_character_repair",
  "cast_suggestion", "cast_suggestion_repair", "cast_draft", "cast_draft_repair", "supporting_character", "supporting_character_repair", "standalone_character", "standalone_character_repair", "character_organizer", "character_organizer_repair",
  "source_extraction", "source_extraction_repair", "source_synthesis", "source_synthesis_repair",
  "source_character", "source_character_repair", "illustration_prompt_refinement", "cast_discovery"
]);
export type ResponseContractOperationV2 = z.infer<typeof responseContractOperationV2Schema>;

export const directAuthoringTextOperationV2Schema = z.enum([
  "worldOutline", "worldOutlineRepair", "seedCharacter", "seedCharacterRepair",
  "castSuggestion", "castSuggestionRepair", "castDraft", "castDraftRepair", "supportingCharacter", "supportingCharacterRepair", "standaloneCharacter", "standaloneCharacterRepair", "organizer", "organizerRepair"
]);
export type DirectAuthoringTextOperationV2 = z.infer<typeof directAuthoringTextOperationV2Schema>;

export const authoringTextOperationV2Schema = z.enum([
  ...directAuthoringTextOperationV2Schema.options,
  "sourceExtraction", "sourceExtractionRepair", "sourceSynthesis", "sourceSynthesisRepair",
  "sourceCharacter", "sourceCharacterRepair", "illustrationPromptRefinement"
]);
export type AuthoringTextOperationV2 = z.infer<typeof authoringTextOperationV2Schema>;

const directAuthoringContractIdentity = {
  worldOutline: { operation: "world_outline", schemaOperation: "world_outline" },
  worldOutlineRepair: { operation: "world_outline_repair", schemaOperation: "world_outline" },
  seedCharacter: { operation: "world_seed_character", schemaOperation: "world_seed_character" },
  seedCharacterRepair: { operation: "world_seed_character_repair", schemaOperation: "world_seed_character" },
  castSuggestion: { operation: "cast_suggestion", schemaOperation: "cast_suggestion" },
  castSuggestionRepair: { operation: "cast_suggestion_repair", schemaOperation: "cast_suggestion" },
  castDraft: { operation: "cast_draft", schemaOperation: "cast_draft" },
  castDraftRepair: { operation: "cast_draft_repair", schemaOperation: "cast_draft" },
  supportingCharacter: { operation: "supporting_character", schemaOperation: "supporting_character" },
  supportingCharacterRepair: { operation: "supporting_character_repair", schemaOperation: "supporting_character" },
  standaloneCharacter: { operation: "standalone_character", schemaOperation: "standalone_character" },
  standaloneCharacterRepair: { operation: "standalone_character_repair", schemaOperation: "standalone_character" },
  organizer: { operation: "character_organizer", schemaOperation: "character_organizer" },
  organizerRepair: { operation: "character_organizer_repair", schemaOperation: "character_organizer" },
  sourceExtraction: { operation: "source_extraction", schemaOperation: "source_extraction" },
  sourceExtractionRepair: { operation: "source_extraction_repair", schemaOperation: "source_extraction" },
  sourceSynthesis: { operation: "source_synthesis", schemaOperation: "source_synthesis" },
  sourceSynthesisRepair: { operation: "source_synthesis_repair", schemaOperation: "source_synthesis" },
  sourceCharacter: { operation: "source_character", schemaOperation: "source_character" },
  sourceCharacterRepair: { operation: "source_character_repair", schemaOperation: "source_character" },
  illustrationPromptRefinement: { operation: "illustration_prompt_refinement", schemaOperation: "illustration_prompt_refinement" }
} as const satisfies Record<AuthoringTextOperationV2, Readonly<{
  operation: ResponseContractOperationV2;
  schemaOperation: ProviderOutputSchemaOperationV2;
}>>;

export function authoringResponseContractIdentity(operationValue: unknown): Readonly<{
  operation: ResponseContractOperationV2;
  schemaOperation: ProviderOutputSchemaOperationV2;
  invocationKey: `${ProviderOutputSchemaOperationV2}:nonstream`;
}> {
  const operation = authoringTextOperationV2Schema.parse(operationValue);
  const identity = directAuthoringContractIdentity[operation];
  return Object.freeze({ ...identity, invocationKey: `${identity.schemaOperation}:nonstream` });
}

export function directAuthoringResponseContractIdentity(operationValue: unknown): Readonly<{
  operation: ResponseContractOperationV2;
  schemaOperation: ProviderOutputSchemaOperationV2;
  invocationKey: `${ProviderOutputSchemaOperationV2}:nonstream`;
}> {
  const operation = directAuthoringTextOperationV2Schema.parse(operationValue);
  return authoringResponseContractIdentity(operation);
}

export type ProviderOutputSchemaV2 = Readonly<{
  operation: ProviderOutputSchemaOperationV2;
  version: string;
  name: string;
  schema: Readonly<Record<string, unknown>>;
  schemaHash: string;
  requiresOpenTrackerObjects: boolean;
}>;

type JsonSchema = Readonly<Record<string, unknown>>;
const nonBlank = "^\\S(?:[\\s\\S]*\\S)?$";
const uuid = "^(?:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89aAbB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}|00000000-0000-0000-0000-000000000000|[fF]{8}-[fF]{4}-[fF]{4}-[fF]{4}-[fF]{12})$";
const pointer = "^(?:/(?:[^~/]|~[01])*)*$";
const sourceEvidenceId = "^evidence:[a-f0-9]{24}$";

function closed(properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema {
  return { type: "object", properties, required, additionalProperties: false };
}
function string(minLength = 0, maxLength?: number, pattern?: string): JsonSchema {
  return { type: "string", ...(minLength ? { minLength } : {}), ...(maxLength === undefined ? {} : { maxLength }), ...(pattern ? { pattern } : {}) };
}
const text = (maximum: number) => string(1, maximum, nonBlank);
const optionalText = (maximum: number) => string(0, maximum);
const uuidSchema = string(36, 36, uuid);
const stringList = (maximum: number, itemMaximum: number) => ({ type: "array", maxItems: maximum, items: text(itemMaximum) } as const);

const rpgStat = closed({ name: text(200), value: { type: "integer", minimum: 1, maximum: 99 }, note: text(2_000) });
const defaultTrigger = closed({ name: text(200), value: text(4_000), rules: text(4_000) });
const characterProfile = closed({
  identity: closed({ aliases: stringList(20, 200), pronouns: optionalText(2_000) }),
  story: closed({
    role: optionalText(20_000), background: optionalText(20_000), personality: optionalText(20_000), motivations: optionalText(20_000),
    goals: optionalText(20_000), fearsAndConflicts: optionalText(20_000), keyRelationships: optionalText(20_000), narrativeHooks: optionalText(20_000),
    voiceAndMannerisms: optionalText(20_000), otherGuidance: optionalText(20_000)
  }),
  appearance: closed({
    ancestryOrSpecies: optionalText(2_000), apparentAge: optionalText(2_000), genderPresentation: optionalText(2_000), build: optionalText(2_000),
    skinOrComplexion: optionalText(2_000), face: optionalText(20_000), eyes: optionalText(2_000), hair: optionalText(20_000),
    distinguishingFeatures: stringList(50, 2_000), clothing: optionalText(20_000), equipmentAndAccessories: optionalText(20_000), otherVisualDetails: optionalText(20_000)
  }),
  unclassifiedNotes: optionalText(200_000)
});

const storyProperties = {
  choices: { type: "array", minItems: 4, maxItems: 4, items: text(2_000) }, custom_action_suggestion: text(2_000),
  scratchpad: optionalText(100_000), tracker_updates: { type: "array", maxItems: 200, items: { type: "object", additionalProperties: true } },
  image_prompt: optionalText(20_000), continuity_summary: optionalText(20_000), canonical_facts: stringList(100, 4_000),
  superseded_facts: { type: "array", maxItems: 0, items: text(4_000) },
  canonical_fact_updates: { type: "array", maxItems: 100, items: closed({ content: text(4_000), supersedes_fact_ids: { type: "array", maxItems: 100, items: uuidSchema } }) },
  open_threads: stringList(500, 4_000)
} as const;
// Key order matters for the v2 hash: narration stays first, exactly as before.
const story = closed({ narration: text(200_000), ...storyProperties });
/** v3 needs no JSON escapes: paragraph boundaries are array items. */
const storyParagraphs = closed({ narration_paragraphs: { type: "array", minItems: 1, maxItems: 400, items: string(1, 20_000) }, ...storyProperties });
const choices = closed({ choices: { type: "array", minItems: 4, maxItems: 4, items: text(2_000) }, custom_action_suggestion: text(2_000) });
const outputLocation = closed({ path: string(0, undefined, pointer), start: { type: "integer", minimum: 0 }, end: { type: "integer", minimum: 1 }, quote: string(1, 1_000) });
const sourceBasis = closed({ kind: { const: "source" }, evidenceId: string(64, 64, "^[a-f0-9]{64}$"), quote: string(1, 1_000) });
const candidateBasis = closed({ kind: { const: "candidate" }, draftHash: string(64, 64, "^[a-f0-9]{64}$"), location: outputLocation });
const continuityReview = closed({
  version: { const: "story-continuity-review-v1" }, verdict: { enum: ["pass", "conflict", "uncertain"] },
  findings: { type: "array", maxItems: 20, items: { oneOf: [
    closed({ kind: { const: "contradiction" }, category: { enum: ["world_rule", "character_attribute", "relationship", "chronology", "location", "object_state", "thread_loss", "direction_coverage", "replacement_state"] }, severity: { const: "contradiction" }, basis: { oneOf: [sourceBasis, candidateBasis] }, output: outputLocation, explanation: string(1, 1_000) }),
    closed({ kind: { const: "omission" }, category: { enum: ["thread_loss", "direction_coverage", "replacement_state"] }, severity: { const: "warning" }, expectedEvidenceIds: { type: "array", minItems: 1, maxItems: 20, uniqueItems: true, items: string(64, 64, "^[a-f0-9]{64}$") }, outputPath: string(0, undefined, pointer), explanation: string(1, 1_000) })
  ] } }
});
const assessment = closed({ stat_id: text(200), difficulty_modifier: { type: "integer", minimum: -50, maximum: 40 }, rationale: text(2_000), favorable_outcome: text(3_000), setback_outcome: text(3_000) });
const eventDecision = closed({ activated_trigger_ids: { type: "array", maxItems: 200, items: text(200) }, reasons: { type: "object", additionalProperties: text(2_000) } });
const coverage = closed({ covered: { type: "boolean" }, missing_required_beats: stringList(20, 500), contradictions: stringList(20, 500) });
const eventCoverage = closed({ event_results: { type: "array", maxItems: 500, items: closed({ event_id: text(200), covered: { type: "boolean" }, missing_required_beats: stringList(20, 500), contradictions: stringList(20, 500) }) } });
const seed = closed({ id: text(200), name: text(200), role: text(2_000), concept: text(10_000), narrative_hook: text(10_000) });
const worldOutline = closed({
  title: text(200), genre: text(2_000), tone: text(2_000), backgroundStory: text(200_000), premise: text(200_000), firstAction: text(200_000), story_rules: text(200_000),
  rpg_statistics: { type: "array", maxItems: 10_000, items: rpgStat }, default_triggers: { type: "array", maxItems: 10_000, items: defaultTrigger }, event_triggers: { type: "array", maxItems: 10_000, items: defaultTrigger },
  character_seeds: { type: "array", minItems: 3, maxItems: 4, items: seed }
});
const seedCharacter = closed({ id: text(200), name: text(200), character_text: optionalText(200_000), profile: characterProfile, rpg_statistics: { type: "array", maxItems: 10_000, items: rpgStat }, default_triggers: { type: "array", maxItems: 10_000, items: defaultTrigger } });
const castSuggestion = closed({ seeds: { type: "array", maxItems: 8, items: closed({ name: text(200), role: text(2000), concept: text(1000) }) } });
const castDraft = closed({ proposals: { type: "array", maxItems: 30, items: closed({ path: text(200), value: text(20000), evidenceIds: { type: "array", maxItems: 40, items: string(36, 36, uuid) } }) } });
const supportingCharacter = closed({ name: text(200), profile: characterProfile });
const standaloneCharacter = closed({ name: text(200), profile: characterProfile, rpgStats: { type: "array", maxItems: 10_000, items: rpgStat }, defaultTriggers: { type: "array", maxItems: 10_000, items: defaultTrigger } });
const organizer = closed({
  candidate: characterProfile, evidence: { type: "array", maxItems: 500, items: closed({ path: text(300), source: text(100), quote: text(4_000) }) },
  unassignedText: { type: "array", maxItems: 100, items: optionalText(20_000) }, conflicts: { type: "array", maxItems: 100, items: optionalText(4_000) }, warnings: { type: "array", maxItems: 100, items: optionalText(4_000) }, protocolVersion: text(100)
});
const extractionCitation = closed({ evidenceId: string(9, 33, sourceEvidenceId) });
const extractionFact = closed({ category: { enum: ["character", "location", "faction", "relationship", "rule", "event", "tone"] }, subject: text(4_000), predicate: text(4_000), value: text(4_000), provenance: { enum: ["stated", "inferred"] }, citations: { type: "array", minItems: 1, maxItems: 200, items: extractionCitation } });
const extraction = closed({ facts: { type: "array", maxItems: 200, items: extractionFact } });
const sourceField = closed({ path: text(500), value: text(20_000), supportingFactIds: { type: "array", minItems: 1, maxItems: 200, items: text(200) } });
const sourceExpansion = closed({ target: text(200), path: text(500), value: text(20_000), supportingFactIds: { type: "array", minItems: 1, maxItems: 200, items: text(200) } });
const sourceSynthesis = closed({ fields: { type: "array", maxItems: 2_000, items: sourceField }, characterFields: { type: "array", maxItems: 20, items: closed({ selectedCharacterFactId: text(200), fields: { type: "array", maxItems: 2_000, items: sourceField } }) }, expansionCandidates: { type: "array", maxItems: 2_000, items: sourceExpansion } });
// Some grammar engines reject several nested 2,000-item repetition bounds.
// The source proposal parser enforces these limits for either wire version.
const sourceSynthesisLocal = closed({
  fields: { type: "array", items: sourceField },
  characterFields: { type: "array", maxItems: 20, items: closed({
    selectedCharacterFactId: text(200), fields: { type: "array", items: sourceField }
  }) },
  expansionCandidates: { type: "array", items: sourceExpansion }
});
const illustrationPrompt = closed({ image_prompt: text(20_000) });
const illustrationCastId: JsonSchema = { type: "string", enum: Array.from({ length: MAX_ILLUSTRATION_CAST_MEMBERS }, (_, index) => `C${index + 1}`) };
const illustrationPromptWithCast = closed({ image_prompt: text(20_000), characters: { type: "array", maxItems: MAX_ILLUSTRATION_CAST_MEMBERS,
  items: closed({ id: illustrationCastId, look: text(1_000) }) } });

/** `clothing` stands first, so that a model settles who changed what before it describes anybody. */
const illustrationGarments: JsonSchema = { type: "array", maxItems: 8, items: text(200) };
const illustrationPromptWithClothes = closed({
  clothing: { type: "array", maxItems: MAX_ILLUSTRATION_CAST_MEMBERS * 2, items: closed({ id: illustrationCastId, puts_on: illustrationGarments, takes_off: illustrationGarments,
    change: { enum: ["all", "some"] }, quote: text(1_000) }) },
  image_prompt: text(20_000),
  characters: { type: "array", maxItems: MAX_ILLUSTRATION_CAST_MEMBERS, items: closed({ id: illustrationCastId, look: text(1_000), wears: text(400) }) }
});

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
export function stableJsonHash(value: unknown): string { return sha256Hex(canonicalJson(value)); }
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}
function entry(operation: ProviderOutputSchemaOperationV2, version: string, name: string, schema: JsonSchema, requiresOpenTrackerObjects = false): ProviderOutputSchemaV2 {
  const frozen = deepFreeze(schema);
  return deepFreeze({ operation, version, name, schema: frozen, schemaHash: stableJsonHash(frozen), requiresOpenTrackerObjects });
}

const castEvidence = { paragraphId: string(1, 200), quote: string(1, 1000) };
const castGarments: JsonSchema = { type: "array", maxItems: CAST_CLOTHING_MAX_ITEMS, items: closed({ item: string(1, 200), ...castEvidence }) };
const castDiscoverySchema = (version: 1 | 2 | 3, fields: readonly string[]) => closed({ version: { const: version }, characters: { type: "array", maxItems: 20, items: closed({
  localKey: string(1, 100), name: text(200), aliases: stringList(20, 200), existingCharacterId: { anyOf: [uuidSchema, { type: "null" }] },
  identityEvidence: { type: "array", minItems: 1, maxItems: 8, items: closed(castEvidence) },
  // `change` stands last, so that a model decides about the whole outfit after it has listed the garments.
  ...(version === 3 ? { clothing: { anyOf: [closed({ wears: castGarments, tookOff: castGarments, change: { enum: ["all", "some"] } }), { type: "null" }] } } : {}),
  observations: { type: "array", maxItems: 20, items: closed({ ...castEvidence, field: { enum: fields }, value: string(1, 2000),
    mode: { enum: ["fact", "claim"] }, speakerCharacterId: { anyOf: [uuidSchema, { type: "null" }] } }) }
}) } });

const preferredRegistry: Readonly<Record<ProviderOutputSchemaOperationV2, ProviderOutputSchemaV2>> = deepFreeze({
  cast_discovery: entry("cast_discovery", "cast-discovery-v1", "infinite_quest_cast_discovery_v1", castDiscoverySchema(1, castFieldSchema.options)),
  story: entry("story", "story-native-v2", "infinite_quest_story_native_v2", story, true),
  choices: entry("choices", "choices-v2", "infinite_quest_choices_v2", choices),
  continuity_review: entry("continuity_review", "continuity-review-v2", "infinite_quest_continuity_review_v2", continuityReview),
  rpg_assessment: entry("rpg_assessment", "rpg-assessment-v1", "infinite_quest_rpg_assessment_v1", assessment),
  event_trigger_before: entry("event_trigger_before", "event-trigger-before-v1", "infinite_quest_event_trigger_before_v1", eventDecision),
  event_trigger_after: entry("event_trigger_after", "event-trigger-after-v1", "infinite_quest_event_trigger_after_v1", eventDecision),
  scene_coverage: entry("scene_coverage", "scene-coverage-v1", "infinite_quest_scene_coverage_v1", coverage),
  event_coverage: entry("event_coverage", "event-coverage-v1", "infinite_quest_event_coverage_v1", eventCoverage),
  world_outline: entry("world_outline", "world-outline-v1", "infinite_quest_world_outline_v1", worldOutline),
  world_seed_character: entry("world_seed_character", "world-seed-character-v1", "infinite_quest_world_seed_character_v1", seedCharacter),
  cast_suggestion: entry("cast_suggestion", "cast-suggestion-v1", "infinite_quest_cast_suggestion_v1", castSuggestion),
  cast_draft: entry("cast_draft", "cast-draft-v1", "infinite_quest_cast_draft_v1", castDraft),
  supporting_character: entry("supporting_character", "supporting-character-v1", "infinite_quest_supporting_character_v1", supportingCharacter),
  standalone_character: entry("standalone_character", "standalone-character-v1", "infinite_quest_standalone_character_v1", standaloneCharacter),
  character_organizer: entry("character_organizer", "character-organizer-v1", "infinite_quest_character_organizer_v1", organizer),
  source_extraction: entry("source_extraction", "source-extraction-v1", "infinite_quest_source_extraction_v1", extraction),
  source_synthesis: entry("source_synthesis", "source-synthesis-v1", "infinite_quest_source_synthesis_v1", sourceSynthesis),
  source_character: entry("source_character", "source-character-v1", "infinite_quest_source_character_v1", sourceSynthesis),
  illustration_prompt_refinement: entry("illustration_prompt_refinement", "illustration-prompt-refinement-v1", "infinite_quest_illustration_prompt_refinement_v1", illustrationPrompt)
});

/** The answer that also lists who is in the picture. */
export const ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION = "illustration-prompt-refinement-v2";
/** The answer that also says who changed clothes, and what everyone wears. */
export const ILLUSTRATION_CLOTHES_OUTPUT_SCHEMA_VERSION = "illustration-prompt-refinement-v3";

/** Every addressable wire version per operation, preferred first. Never remove
 * a version that a frozen job may still reference. */
const baseVersionedRegistry: Readonly<Record<ProviderOutputSchemaOperationV2, readonly ProviderOutputSchemaV2[]>> = {
  ...(Object.fromEntries(Object.entries(preferredRegistry).map(([operation, schema]) => [operation, [schema]])) as Record<ProviderOutputSchemaOperationV2, ProviderOutputSchemaV2[]>),
  story: [entry("story", "story-native-v3", "infinite_quest_story_paragraphs_v3", storyParagraphs, true), preferredRegistry.story],
  // The fact policy names its version, so v2 and v3 are never picked by preference. v1 stays first for every other reader.
  cast_discovery: [preferredRegistry.cast_discovery, entry("cast_discovery", "cast-discovery-v2", "infinite_quest_cast_discovery_v2", castDiscoverySchema(2, castTrackedFieldSchema.options)),
    entry("cast_discovery", "cast-discovery-v3", "infinite_quest_cast_discovery_v3", castDiscoverySchema(3, castTrackedFieldSchema.options.filter((field) => field !== "state.clothing")))],
  // Only an instruction that asks who is in the picture names v2, and one that asks for their clothes v3. v1 stays first for every other reader.
  illustration_prompt_refinement: [preferredRegistry.illustration_prompt_refinement,
    entry("illustration_prompt_refinement", ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION, "infinite_quest_illustration_prompt_refinement_v2", illustrationPromptWithCast),
    entry("illustration_prompt_refinement", ILLUSTRATION_CLOTHES_OUTPUT_SCHEMA_VERSION, "infinite_quest_illustration_prompt_refinement_v3", illustrationPromptWithClothes)],
  source_synthesis: [preferredRegistry.source_synthesis, entry("source_synthesis", "source-synthesis-grammar-v2", "infinite_quest_source_synthesis_grammar_v2", sourceSynthesisLocal)],
  source_character: [preferredRegistry.source_character, entry("source_character", "source-character-grammar-v2", "infinite_quest_source_character_grammar_v2", sourceSynthesisLocal)]
};

const lmStudioGrammarSuffix = "-lmstudio-grammar";

/**
 * The form of a schema that LM Studio compiles: its grammar converter cannot compile the catalog's nonblank regex,
 * and its MLX engine rejects a request whose schema has `uniqueItems` ("Unimplemented keys", seen on a server on
 * 2026-12-14). Both are left out and checked after decoding (`validLmStudioOutputLimits`).
 */
function lmStudioGrammarSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(lmStudioGrammarSchema);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => key !== "uniqueItems" && (key !== "pattern" || child !== nonBlank))
    .map(([key, child]) => [key, key === "properties" && child && typeof child === "object"
      ? Object.fromEntries(Object.entries(child).map(([name, property]) => [name, lmStudioGrammarSchema(property)]))
      : lmStudioGrammarSchema(child)]));
}

const anthropicWireSuffix = "-anthropic-wire";

/** Keywords Anthropic's schema output rejects. Nexus checks these limits itself after it decodes a response. */
const ANTHROPIC_DROPPED_KEYWORDS: ReadonlySet<string> = new Set([
  "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf", "maxItems", "uniqueItems"
]);

/** An object whose keys are not listed. Anthropic can return only listed keys, so it cannot return one. */
function isOpenObject(schema: JsonSchema): boolean {
  return schema.type === "object" && schema.additionalProperties !== false && schema.properties === undefined;
}

/**
 * The form of a schema that Anthropic's schema output accepts:
 * - limits it rejects are dropped, and `minItems` above 1 becomes 1;
 * - `oneOf` becomes `anyOf`;
 * - an open object becomes an array of its key and value pairs, because only listed keys can come back.
 *   `decodeAnthropicWireOutput` turns the pairs back into the object.
 * A pattern is dropped too: Anthropic accepts only some regular expressions and rejects the request for the rest.
 */
function anthropicWireSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(anthropicWireSchema);
  if (value === null || typeof value !== "object") return value;
  const schema = value as JsonSchema;
  if (isOpenObject(schema)) {
    const valueSchema = schema.additionalProperties && typeof schema.additionalProperties === "object"
      ? anthropicWireSchema(schema.additionalProperties) as JsonSchema : { type: "string" };
    return {
      type: "array",
      description: "One object, written as a list of its key and value pairs.",
      items: closed({ key: { type: "string" }, value: valueSchema })
    };
  }
  return Object.fromEntries(Object.entries(schema).flatMap(([key, child]): Array<[string, unknown]> => {
    if (ANTHROPIC_DROPPED_KEYWORDS.has(key)) return [];
    if (key === "minItems") return [[key, Math.min(Number(child), 1)]];
    if (key === "properties" && child && typeof child === "object") {
      return [[key, Object.fromEntries(Object.entries(child).map(([name, property]) => [name, anthropicWireSchema(property)]))]];
    }
    return [[key === "oneOf" ? "anyOf" : key, anthropicWireSchema(child)]];
  }));
}

const openAiWireSuffix = "-openai-wire";
const openAiTypedSuffix = "-openai-typed-v1";
const openAiTrackerSuffix = "-openai-wire-v2";

// A nested array stays an array. A nested object has a closed wrapper, so even
// an empty object and empty array (or an array of pairs) remain distinct.
const trackerValueRef = { $ref: "#/$defs/trackerValue" };
const trackerPairs = {
  type: "array", description: "One object as key and value pairs. Use each key only once.",
  items: closed({ key: string(), value: trackerValueRef })
};
const trackerValue = { anyOf: [
  string(), { type: "number" }, { type: "integer" }, { type: "boolean" }, { type: "null" },
  { type: "array", items: trackerValueRef }, closed({ pairs: trackerPairs })
] };

function openAiStorySchema(schema: JsonSchema): JsonSchema {
  const properties = schema.properties as Record<string, JsonSchema>;
  return {
    ...schema, properties: { ...properties, tracker_updates: { ...properties.tracker_updates, items: trackerPairs } },
    $defs: { trackerValue }
  };
}

/**
 * Keywords OpenAI's strict structured output does not list as supported. `oneOf` becomes `anyOf`; `uniqueItems` is
 * left out and checked after decoding. Source: `docs/review/provider-api-sources/openai.md`, section 8.
 */
const OPENAI_UNLISTED_KEYWORDS: ReadonlySet<string> = new Set(["oneOf", "uniqueItems"]);
const OPENAI_REJECTED_KEYWORDS: ReadonlySet<string> = new Set([
  "allOf", "not", "dependentRequired", "dependentSchemas", "if", "then", "else", "patternProperties"
]);

/**
 * The form of a schema that OpenAI's strict structured output accepts, for a schema that is not already in it:
 * - an open object becomes an array of its key and value pairs, as in the Anthropic wire form, because every object
 *   must set `additionalProperties: false`; `decodeOpenAiWireOutput` turns the pairs back into the object;
 * - `oneOf` becomes `anyOf`, the only composition OpenAI lists;
 * - `uniqueItems` is left out and checked after decoding.
 * Every other limit (string lengths and patterns, number ranges, array sizes) is kept, because OpenAI enforces it.
 */
function openAiWireSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(openAiWireSchema);
  if (value === null || typeof value !== "object") return value;
  const schema = value as JsonSchema;
  if (isOpenObject(schema)) {
    const valueSchema = schema.additionalProperties && typeof schema.additionalProperties === "object"
      ? openAiWireSchema(schema.additionalProperties) as JsonSchema : { type: "string" };
    return {
      type: "array",
      description: "One object, written as a list of its key and value pairs.",
      items: closed({ key: { type: "string" }, value: valueSchema })
    };
  }
  return Object.fromEntries(Object.entries(schema).flatMap(([key, child]): Array<[string, unknown]> => {
    if (key === "uniqueItems") return [];
    if (key === "properties" && child && typeof child === "object") {
      return [[key, Object.fromEntries(Object.entries(child).map(([name, property]) => [name, openAiWireSchema(property)]))]];
    }
    return [[key === "oneOf" ? "anyOf" : key, openAiWireSchema(child)]];
  }));
}

// The three strict forms rejected by Responses need explicit scalar types.
// Keep the old catalog bytes available when replaying an existing binding.
function typedOpenAiLiterals(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(typedOpenAiLiterals);
  if (!value || typeof value !== "object") return value;
  const node = value as JsonSchema;
  if (!node.type && ("const" in node || Array.isArray(node.enum))) {
    return { ...node, type: typeof node.const === "number" ? "integer" : "string" };
  }
  return Object.fromEntries(Object.entries(node).map(([key, child]) => [key, typedOpenAiLiterals(child)]));
}

const OPENAI_FORMATS = new Set(["date-time", "time", "date", "duration", "email", "hostname", "ipv4", "ipv6", "uuid"]);
const OPENAI_FINE_TUNE = /^ft:/i;
const FINE_TUNE_LIMITS = ["minLength", "maxLength", "pattern", "format", "minimum", "maximum", "multipleOf", "minItems", "maxItems"];

function buildVersionedRegistry() {
  const registry = { ...baseVersionedRegistry };
  for (const operation of providerOutputSchemaOperationV2Schema.options) {
    const versions = baseVersionedRegistry[operation];
    const compatible = versions.flatMap(schema => {
      const grammar = lmStudioGrammarSchema(schema.schema) as JsonSchema;
      if (stableJsonHash(grammar) === schema.schemaHash) return [];
      return [entry(schema.operation, schema.version + lmStudioGrammarSuffix, schema.name + "_lmstudio", grammar, schema.requiresOpenTrackerObjects)];
    });
    // The pairs are turned back into objects after decoding, so a version that needs tracker objects keeps them.
    const anthropic = versions.map(schema => entry(schema.operation, schema.version + anthropicWireSuffix, schema.name + "_anthropic",
      anthropicWireSchema(schema.schema) as JsonSchema, schema.requiresOpenTrackerObjects));
    // Only a version OpenAI cannot take as it is gets an OpenAI wire version; any other is sent unchanged.
    const openAi = versions.filter(schema => openAiSchemaIssues(schema.schema, { frozen: true }).length > 0)
      .map(schema => entry(schema.operation, schema.version + openAiWireSuffix, schema.name + "_openai",
        openAiWireSchema(schema.schema) as JsonSchema, schema.requiresOpenTrackerObjects));
    const strictStory = operation === "story" ? versions.map(schema => entry(operation,
      schema.version + openAiTrackerSuffix, schema.name + "_openai_v2", openAiStorySchema(schema.schema), true)) : [];
    const typed = operation === "cast_discovery" || operation === "continuity_review" ? versions.map(schema =>
      entry(operation, schema.version + openAiTypedSuffix, schema.name + "_openai_typed",
        typedOpenAiLiterals(openAiWireSchema(schema.schema)) as JsonSchema)) : [];
    registry[operation] = [...versions, ...compatible, ...anthropic, ...strictStory, ...typed, ...openAi];
  }
  return deepFreeze(registry);
}

const versionedRegistry = buildVersionedRegistry();

/** Whether the version is the form of a registered schema that LM Studio compiles. */
export function isLmStudioSchemaFormVersion(version: string): boolean {
  return version.endsWith(lmStudioGrammarSuffix);
}

/**
 * The LM Studio form of a registered version, when it has one. A server reached through an OpenAI-compatible profile
 * may run the same engine and refuse the registered schema, so that profile can fall back to this form.
 */
export function lmStudioSchemaFormOf(schema: ProviderOutputSchemaV2): ProviderOutputSchemaV2 | undefined {
  return findProviderOutputSchemaV2(schema.operation, schema.version + lmStudioGrammarSuffix);
}

export function lmStudioOutputSchemaVersions(operation: ProviderOutputSchemaOperationV2): readonly ProviderOutputSchemaV2[] {
  const versions = baseVersionedRegistry[operation];
  const preferred = operation === "source_synthesis" || operation === "source_character" ? [...versions].reverse() : versions;
  return preferred.map(schema =>
    findProviderOutputSchemaV2(operation, schema.version + lmStudioGrammarSuffix) ?? schema);
}

export function originalProviderSchemaVersion(version: string): string {
  for (const suffix of [lmStudioGrammarSuffix, anthropicWireSuffix, openAiWireSuffix, openAiTrackerSuffix, openAiTypedSuffix]) {
    if (version.endsWith(suffix)) return version.slice(0, -suffix.length);
  }
  return version;
}

/** Whether the version is the form of a registered schema that Anthropic's schema output accepts. */
export function isAnthropicWireSchemaVersion(version: string): boolean {
  return version.endsWith(anthropicWireSuffix);
}

/** The versions an Anthropic model can be sent for an operation, preferred first. */
export function anthropicOutputSchemaVersions(operation: ProviderOutputSchemaOperationV2): readonly ProviderOutputSchemaV2[] {
  return baseVersionedRegistry[operation].map(schema => getProviderOutputSchemaV2(operation, schema.version + anthropicWireSuffix));
}

/**
 * What Anthropic's schema output does not accept in a schema, as short descriptions. An empty list means the schema
 * can be sent. Source: `docs/review/provider-api-sources/anthropic.md`, section 3.
 */
export function anthropicSchemaIssues(schema: unknown): readonly string[] {
  const issues = new Set<string>();
  let optional = 0, unions = 0;
  const walk = (node: unknown, path: string): void => {
    if (Array.isArray(node)) { node.forEach((child, index) => walk(child, `${path}[${index}]`)); return; }
    if (node === null || typeof node !== "object") return;
    const item = node as JsonSchema;
    for (const keyword of ["oneOf", "not", ...ANTHROPIC_DROPPED_KEYWORDS]) {
      if (keyword in item) issues.add(`${keyword} at ${path || "the root"}`);
    }
    if (typeof item.minItems === "number" && item.minItems > 1) issues.add(`minItems above 1 at ${path || "the root"}`);
    if (item.type === "object" && item.additionalProperties !== false) issues.add(`an object that is not closed at ${path || "the root"}`);
    if (Array.isArray(item.anyOf) && ("type" in item || "properties" in item)) issues.add(`anyOf beside type or properties at ${path || "the root"}`);
    if (typeof item.$ref === "string" && !item.$ref.startsWith("#")) issues.add(`an external $ref at ${path || "the root"}`);
    if (Array.isArray(item.enum) && item.enum.some((option) => option !== null && typeof option === "object")) issues.add(`an enum of objects at ${path || "the root"}`);
    if (Array.isArray(item.anyOf) || Array.isArray(item.type)) unions += 1;
    const properties = item.properties && typeof item.properties === "object" ? item.properties as Record<string, unknown> : null;
    if (properties) {
      const required = Array.isArray(item.required) ? item.required : [];
      optional += Object.keys(properties).filter((name) => !required.includes(name)).length;
      for (const [name, property] of Object.entries(properties)) walk(property, `${path}/${name}`);
    }
    for (const [key, child] of Object.entries(item)) {
      if (key !== "properties" && key !== "enum" && key !== "const" && key !== "default" && key !== "required") walk(child, `${path}/${key}`);
    }
  };
  walk(schema, "");
  // Anthropic's stated limits across the schemas of one request.
  if (optional > 24) issues.add(`${optional} optional properties, above the limit of 24`);
  if (unions > 16) issues.add(`${unions} properties with a choice of types, above the limit of 16`);
  return [...issues];
}

/** Whether the version is the form of a registered schema that OpenAI's strict structured output accepts. */
export function isOpenAiWireSchemaVersion(version: string): boolean {
  return version.endsWith(openAiWireSuffix) || version.endsWith(openAiTypedSuffix) || isOpenAiTrackerSchemaVersion(version);
}

export function isOpenAiTrackerSchemaVersion(version: string): boolean {
  return version.endsWith(openAiTrackerSuffix);
}

/**
 * The versions an OpenAI model can be sent for an operation, preferred first: each registered version as it is when
 * OpenAI accepts it, otherwise its OpenAI wire version.
 */
export function openAiOutputSchemaVersions(operation: ProviderOutputSchemaOperationV2): readonly ProviderOutputSchemaV2[] {
  return baseVersionedRegistry[operation].map(schema =>
    findProviderOutputSchemaV2(operation, schema.version + openAiTypedSuffix)
    ?? findProviderOutputSchemaV2(operation, schema.version + openAiTrackerSuffix)
    ?? findProviderOutputSchemaV2(operation, schema.version + openAiWireSuffix) ?? schema);
}

/** Only reject the operation outright when no registered OpenAI version can satisfy the model's constraints. */
export function openAiFineTuneRejectsOperation(operation: ProviderOutputSchemaOperationV2, model: string): boolean {
  return OPENAI_FINE_TUNE.test(model) && openAiOutputSchemaVersions(operation).every(candidate => openAiSchemaIssues(candidate.schema, { model }).length > 0);
}

/**
 * What OpenAI's strict structured output does not accept in a schema, as short descriptions. An empty list means
 * the schema can be sent. Source: `docs/review/provider-api-sources/openai.md`, section 8.
 */
export function openAiSchemaIssues(schema: unknown, options: { model?: string; frozen?: boolean } = {}): readonly string[] {
  const issues = new Set<string>();
  const fineTuned = OPENAI_FINE_TUNE.test(options.model ?? "");
  const length = (value: unknown) => typeof value === "string" ? Array.from(value).length : 0;
  let characters = 0;
  let properties = 0, enumValues = 0, depth = 0;
  const walk = (node: unknown, path: string, level: number): void => {
    if (Array.isArray(node)) { node.forEach((child, index) => walk(child, `${path}[${index}]`, level)); return; }
    if (node === null || typeof node !== "object") return;
    const item = node as JsonSchema;
    const at = path || "the root";
    for (const keyword of [...OPENAI_UNLISTED_KEYWORDS, ...OPENAI_REJECTED_KEYWORDS]) {
      if (keyword in item) issues.add(`${keyword} at ${at}`);
    }
    if (item.type === "object" && item.additionalProperties !== false) issues.add(`an object that is not closed at ${at}`);
    if (typeof item.$ref === "string" && !item.$ref.startsWith("#")) issues.add(`an external $ref at ${at}`);
    if (!options.frozen && "const" in item && !item.type) issues.add(`missing type for const at ${at}`);
    if ("format" in item && !OPENAI_FORMATS.has(String(item.format))) issues.add(`unsupported format at ${at}`);
    if (fineTuned) for (const keyword of FINE_TUNE_LIMITS) {
      if (keyword in item) issues.add(`fine-tuned models do not support ${keyword} at ${at}`);
    }
    characters += length(item.const);
    if (Array.isArray(item.enum)) {
      enumValues += item.enum.length;
      const size = item.enum.reduce((sum, value) => sum + length(value), 0);
      characters += size;
      if (item.enum.length > 250 && size > 15_000) issues.add(`${size} enum characters at ${at}, above the limit of 15000`);
    }
    if (item.$defs && typeof item.$defs === "object") {
      for (const [name, definition] of Object.entries(item.$defs)) {
        characters += length(name);
        walk(definition, `${path}/$defs/${name}`, level);
      }
    }
    const children = item.properties && typeof item.properties === "object" ? item.properties as Record<string, unknown> : null;
    if (children) {
      depth = Math.max(depth, level);
      const required = Array.isArray(item.required) ? item.required : [];
      if (Object.keys(children).some((name) => !required.includes(name))) issues.add(`a property that is not required at ${at}`);
      properties += Object.keys(children).length;
      for (const name of Object.keys(children)) characters += length(name);
      for (const [name, property] of Object.entries(children)) walk(property, `${path}/${name}`, level + 1);
    }
    for (const [key, child] of Object.entries(item)) {
      if (key !== "$defs" && key !== "properties" && key !== "enum" && key !== "const" && key !== "default" && key !== "required") walk(child, `${path}/${key}`, level);
    }
  };
  const root = schema && typeof schema === "object" && !Array.isArray(schema) ? schema as JsonSchema : null;
  if (!root || root.type !== "object" || "anyOf" in root) issues.add("a root that is not an object");
  walk(schema, "", 1);
  // OpenAI's stated limits for one schema.
  if (characters > 120_000) issues.add(`${characters} string characters, above the limit of 120000`);
  if (properties > 5_000) issues.add(`${properties} object properties, above the limit of 5000`);
  if (depth > 10) issues.add(`${depth} levels of nesting, above the limit of 10`);
  if (enumValues > 1_000) issues.add(`${enumValues} enum values, above the limit of 1000`);
  return [...issues];
}

function decodeOpenAiPairs(candidate: unknown, recursive: boolean, depth = 0): Record<string, unknown> {
  if (!Array.isArray(candidate)) throw new Error("Expected an array of OpenAI key and value pairs.");
  const keys = new Set<string>();
  return Object.fromEntries(candidate.map(pair => {
    if (!pair || typeof pair !== "object" || Array.isArray(pair) || Object.keys(pair).length !== 2
      || !Object.hasOwn(pair, "key") || typeof pair.key !== "string" || !Object.hasOwn(pair, "value")) {
      throw new Error("Malformed OpenAI key and value pair.");
    }
    if (keys.has(pair.key)) throw new Error("Repeated OpenAI object key.");
    keys.add(pair.key);
    if (!recursive && typeof pair.value !== "string") throw new Error("Expected a string pair value.");
    return [pair.key, recursive ? decodeTrackerValue(pair.value, depth + 1) : pair.value];
  }));
}

function decodeTrackerValue(value: unknown, depth: number): unknown {
  if (depth > 64) throw new Error("Tracker value exceeds the nesting limit.");
  if (value === null || typeof value === "string" || typeof value === "boolean" || Number.isFinite(value)) return value;
  if (Array.isArray(value)) return value.map(item => decodeTrackerValue(item, depth + 1));
  if (typeof value === "object" && Object.keys(value).length === 1 && Object.hasOwn(value, "pairs")) {
    return decodeOpenAiPairs((value as { pairs: unknown }).pairs, true, depth);
  }
  throw new Error("Malformed OpenAI tracker value.");
}

/** Turns the key and value pairs of a wire version's open objects back into the objects of the original schema. */
function decodePairs(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): unknown {
  const decode = (schema: JsonSchema, candidate: unknown): unknown => {
    if (isOpenObject(schema)) {
      if (isOpenAiWireSchemaVersion(version)) return decodeOpenAiPairs(candidate, isOpenAiTrackerSchemaVersion(version));
      const pairs = Array.isArray(candidate) && candidate.every((pair) => pair && typeof pair === "object" && typeof (pair as { key?: unknown }).key === "string");
      return pairs ? Object.fromEntries((candidate as Array<{ key: string; value: unknown }>).map((pair) => [pair.key, pair.value])) : candidate;
    }
    if (Array.isArray(candidate) && schema.items && typeof schema.items === "object") {
      return candidate.map(item => decode(schema.items as JsonSchema, item));
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate) && schema.properties && typeof schema.properties === "object") {
      const properties = schema.properties as Record<string, JsonSchema>;
      return Object.fromEntries(Object.entries(candidate).map(([key, child]) => [key, properties[key] ? decode(properties[key], child) : child]));
    }
    return candidate;
  };
  return decode(getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(version)).schema, value);
}

/**
 * Turns the key and value pairs of an Anthropic wire version back into the objects of the original schema. A value
 * that is not in the wire form is left as it is, so the contract check reports it.
 */
export function decodeAnthropicWireOutput(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): unknown {
  return isAnthropicWireSchemaVersion(version) ? decodePairs(operation, version, value) : value;
}

/** The same for an OpenAI wire version. Any other version, including one sent as it is, is returned unchanged. */
export function decodeOpenAiWireOutput(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): unknown {
  return isOpenAiWireSchemaVersion(version) ? decodePairs(operation, version, value) : value;
}

/**
 * Whether decoded output keeps what the LM Studio form of a schema leaves out: nonblank strings, and unique array
 * items. A version whose original has `uniqueItems` is checked against every limit of the original, as the Anthropic
 * and OpenAI wire versions are; any other keeps the nonblank check it always had. A version that is not an LM Studio
 * form leaves nothing out, so it is not checked here.
 */
export function validLmStudioOutputLimits(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): boolean {
  if (!isLmStudioSchemaFormVersion(version)) return true;
  if (!validLmStudioOutputStrings(operation, version, value)) return false;
  const originalVersion = originalProviderSchemaVersion(version);
  return !JSON.stringify(getProviderOutputSchemaV2(operation, originalVersion).schema).includes('"uniqueItems"')
    || validOriginalLimits(operation, version, value);
}

function validLmStudioOutputStrings(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): boolean {
  const originalVersion = originalProviderSchemaVersion(version);
  if (originalVersion === version) return true;
  const original = getProviderOutputSchemaV2(operation, originalVersion);
  const pattern = new RegExp(nonBlank);
  function valid(schema: JsonSchema, candidate: unknown): boolean {
    if (schema.pattern === nonBlank && typeof candidate === "string") return pattern.test(candidate);
    if (Array.isArray(candidate) && schema.items && typeof schema.items === "object") {
      return candidate.every(item => valid(schema.items as JsonSchema, item));
    }
    if (candidate && typeof candidate === "object" && schema.properties && typeof schema.properties === "object") {
      return Object.entries(schema.properties).every(([key, child]) =>
        valid(child as JsonSchema, (candidate as Record<string, unknown>)[key]));
    }
    return true;
  }
  return valid(original.schema, value);
}

/** Picks one version for an operation: the first, in preference order, that the caller accepts. */
export function selectProviderOutputSchemaV2(
  operation: ProviderOutputSchemaOperationV2,
  accepts: (schema: ProviderOutputSchemaV2) => boolean
): ProviderOutputSchemaV2 | null {
  // Keep string-only OpenAI Story versions addressable by frozen jobs, but
  // their old probes cannot certify nested tracker values for new work.
  return versionedRegistry[operation].find(schema =>
    !(operation === "story" && schema.version.endsWith(openAiWireSuffix)) && accepts(schema)) ?? null;
}

export function providerOutputSchemaVersionsV2(operation: ProviderOutputSchemaOperationV2): readonly ProviderOutputSchemaV2[] {
  return versionedRegistry[operation];
}

export function findProviderOutputSchemaV2(operation: ProviderOutputSchemaOperationV2, version: string): ProviderOutputSchemaV2 | undefined {
  return versionedRegistry[operation]?.find((entry) => entry.version === version);
}

/** Resolves a registered version from persisted evidence that only carries a schema hash, not a
 * version string (e.g. SchemaVerificationV2). Never throws. */
export function findProviderOutputSchemaV2ByHash(operation: ProviderOutputSchemaOperationV2, schemaHash: string): ProviderOutputSchemaV2 | undefined {
  return versionedRegistry[operation]?.find((entry) => entry.schemaHash === schemaHash);
}

/** Returns an immutable strict wire schema; callers must retain their local semantic parser. */
export function getProviderOutputSchemaV2(operation: ProviderOutputSchemaOperationV2, version?: string): ProviderOutputSchemaV2 {
  if (version === undefined) return versionedRegistry[operation][0]!;
  const found = findProviderOutputSchemaV2(operation, version);
  if (!found) throw new Error(`Unknown ${operation} schema version ${version}.`);
  return found;
}

/**
 * Whether decoded output keeps the limits that an Anthropic wire version leaves out of the schema it sends: string
 * lengths and patterns, number ranges, and array sizes and uniqueness. The value is in the shape of the original
 * schema, after `decodeAnthropicWireOutput`. Any other version is not checked here.
 */
export function validAnthropicOutputLimits(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): boolean {
  return !isAnthropicWireSchemaVersion(version) || validOriginalLimits(operation, version, value);
}

/**
 * Whether decoded output keeps the limit that an OpenAI wire version leaves out of the schema it sends: unique array
 * items. The value is in the shape of the original schema, after `decodeOpenAiWireOutput`. Any other version is not
 * checked here.
 */
export function validOpenAiOutputLimits(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): boolean {
  return !isOpenAiWireSchemaVersion(version) || validOriginalLimits(operation, version, value);
}

function validOriginalLimits(operation: ProviderOutputSchemaOperationV2, version: string, value: unknown): boolean {
  const number = (limit: unknown): limit is number => typeof limit === "number";
  const valid = (schema: JsonSchema, candidate: unknown): boolean => {
    for (const union of [schema.anyOf, schema.oneOf]) {
      if (Array.isArray(union) && !union.some(branch => valid(branch as JsonSchema, candidate))) return false;
    }
    // A branch of a union is told apart by its constants and its keys, so both are checked.
    if ("const" in schema && (candidate === null || typeof candidate !== "object") && candidate !== schema.const) return false;
    if (typeof candidate === "string") {
      // JSON Schema counts the characters of a string, not its UTF-16 units.
      const length = [...candidate].length;
      if (number(schema.minLength) && length < schema.minLength) return false;
      if (number(schema.maxLength) && length > schema.maxLength) return false;
      if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(candidate)) return false;
    }
    if (typeof candidate === "number") {
      if (number(schema.minimum) && candidate < schema.minimum) return false;
      if (number(schema.maximum) && candidate > schema.maximum) return false;
      if (number(schema.exclusiveMinimum) && candidate <= schema.exclusiveMinimum) return false;
      if (number(schema.exclusiveMaximum) && candidate >= schema.exclusiveMaximum) return false;
      if (number(schema.multipleOf) && !Number.isInteger(candidate / schema.multipleOf)) return false;
    }
    if (Array.isArray(candidate)) {
      if (number(schema.minItems) && candidate.length < schema.minItems) return false;
      if (number(schema.maxItems) && candidate.length > schema.maxItems) return false;
      if (schema.uniqueItems === true && new Set(candidate.map(item => canonicalJson(item))).size !== candidate.length) return false;
      if (schema.items && typeof schema.items === "object") return candidate.every(item => valid(schema.items as JsonSchema, item));
    }
    if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
      const properties = schema.properties && typeof schema.properties === "object" ? schema.properties as Record<string, JsonSchema> : {};
      const additional = schema.additionalProperties && typeof schema.additionalProperties === "object" ? schema.additionalProperties as JsonSchema : null;
      if (schema.additionalProperties === false && Object.keys(candidate).some((key) => !properties[key])) return false;
      return Object.entries(candidate).every(([key, child]) => properties[key] ? valid(properties[key], child) : additional ? valid(additional, child) : true);
    }
    return true;
  };
  return valid(getProviderOutputSchemaV2(operation, originalProviderSchemaVersion(version)).schema, value);
}
