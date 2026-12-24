import { isDeepStrictEqual } from "node:util";
import { Ajv } from "ajv";
import {
  getProviderOutputSchemaV2,
  ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION,
  isAnthropicWireSchemaVersion,
  isOpenAiWireSchemaVersion,
  isOpenAiTrackerSchemaVersion,
  originalProviderSchemaVersion,
  providerOutputSchemaOperationV2Schema,
  type ProviderOutputSchemaOperationV2,
  type ProviderOutputSchemaV2
} from "../../packages/contracts/src/provider-output-schema.js";
import type { SchemaVerificationV2 } from "../../packages/contracts/src/text-response-format.js";
import { authoringStageOutputSchema, authoringWorldOutlineSchema } from "../../packages/contracts/src/authoring.js";
import { castSuggestionSeedSchema, characterProfileOrganizationResultSchema, playableCharacterSchema } from "../../packages/contracts/src/world-library.js";
import { sourceFactSchema } from "../../packages/contracts/src/source-authoring.js";
import { castDiscoveryOutputSchema, castDiscoveryOutputV2Schema, castFactPolicyOutputSchemaVersion, type CastFactPolicy } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { stableStringify } from "../../packages/domain/src/text.js";
import { buildContinuityReviewInput, validateContinuityReview } from "../../packages/story-engine/src/continuity-review.js";
import { activatedEventsFromResponse, parseRpgAssessment } from "../../packages/story-engine/src/mechanics.js";
import { parseStoryOutput } from "../../packages/story-engine/src/output.js";
import { serializeProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { parseEventCoverageOutput, parseSceneCoverageOutput } from "../../packages/story-engine/src/scene-coverage.js";
import { parseChoiceRepair } from "../../packages/story-engine/src/story-only-output.js";
import { parseRefinedPrompt } from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { estimateStoryTokens } from "../../packages/story-engine/src/token-estimate.js";
import { capabilityRouteConfigHash, providerEndpointIdentity } from "../../services/runtime/src/provider-capability-cache.js";

export type ProbeInput = Readonly<{
  model: string; route: string; inputUsdPerToken: number; outputUsdPerToken: number; contextTokens: number;
  castPolicy?: CastFactPolicy; maxCalls: number; maxOutputTokens: number; temperature: number; priceObservedAt: string; profileId?: string | null;
}>;

export const DEFAULT_STRUCTURED_OUTPUT_PROBE: Readonly<Omit<ProbeInput, "profileId">> = Object.freeze({
  model: "deepseek/deepseek-v3.2-exp",
  route: "",
  inputUsdPerToken: 0.00000027,
  outputUsdPerToken: 0.00000041,
  contextTokens: 163_840,
  maxCalls: 21,
  maxOutputTokens: 2_048,
  temperature: 0,
  priceObservedAt: ""
});

const OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
const CANONICAL_MODEL = DEFAULT_STRUCTURED_OUTPUT_PROBE.model;
const TARGET_PRESET = "@preset/nexus-nsfw";
const REQUIRED_CONTEXT_TOKENS = DEFAULT_STRUCTURED_OUTPUT_PROBE.contextTokens;
const REQUIRED_MAX_CALLS = DEFAULT_STRUCTURED_OUTPUT_PROBE.maxCalls;
const REQUIRED_MAX_OUTPUT_TOKENS = DEFAULT_STRUCTURED_OUTPUT_PROBE.maxOutputTokens;
const NONSTREAM_OPERATIONS = providerOutputSchemaOperationV2Schema.options;
const CURRENT_WORKER_TUPLES = Object.freeze(["story:stream", ...NONSTREAM_OPERATIONS.map((operation) => `${operation}:nonstream`)]);
type ProbeOperation = ProviderOutputSchemaOperationV2;

export type PreparedProbeRequest = Readonly<{
  scenario: "A"; operation: ProbeOperation; streaming: boolean; model: string; route: string;
  body: string; payloadHash: string; bodyByteCount: number; schemaVersion: string; schemaHash: string; syntheticResponse: unknown;
  validate(value: unknown): { ok: true } | { ok: false; reason: string };
}>;
export type StructuredOutputProbePlan = Readonly<{
  profileId: string | null; endpointIdentity: string; routeConfigHash: string; requests: readonly PreparedProbeRequest[];
  safePlan: Readonly<Record<string, unknown>>;
}>;
export type ProbeExecutor = (request: PreparedProbeRequest) => Promise<Readonly<{
  content: string; finishReason: string; returnedModel: string | null | undefined; returnedProviderRoute: string | null | undefined;
  preparedRequest?: Readonly<{ body: string; payloadHash: string }>;
}>>;
export type ProbeRunResult = Readonly<{
  proposedRecords: readonly SchemaVerificationV2[]; failure: Readonly<{ call: number; reason: string }> | null;
  observations: readonly Readonly<{ call: number; operation: ProbeOperation; streaming: boolean; status: "qualified" | "failed"; returnedModel: string | null; returnedProviderRoute: string | null; }>[];
  currentWorkerInvocationCoverage: readonly string[];
}>;

export function validateExecutionPriceObservation(observedAt: string, now: string, maxAgeMs = 86_400_000): void {
  const observed = Date.parse(observedAt); const current = Date.parse(now);
  if (!Number.isFinite(observed) || !Number.isFinite(current) || observed > current || current - observed > maxAgeMs) throw new Error("Execution requires current timestamped price and context evidence.");
}

function requireExact(input: ProbeInput) {
  if (input.model !== CANONICAL_MODEL) throw new Error("--model must be the canonical deepseek/deepseek-v3.2-exp target.");
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(input.route) || !input.route.includes("/")) throw new Error("--route must be a full configured provider routing slug.");
  if (input.contextTokens !== REQUIRED_CONTEXT_TOKENS) throw new Error("--context-tokens must be 163840 for this prepared target.");
  if (input.maxCalls !== REQUIRED_MAX_CALLS) throw new Error(`--max-calls must be exactly ${REQUIRED_MAX_CALLS}.`);
  if (input.maxOutputTokens !== REQUIRED_MAX_OUTPUT_TOKENS) throw new Error("--max-output-tokens must be exactly 2048.");
  if (![input.inputUsdPerToken, input.outputUsdPerToken].every((value) => Number.isFinite(value) && value > 0)) throw new Error("Per-token prices must be positive finite values.");
  if (!Number.isFinite(Date.parse(input.priceObservedAt)) || new Date(input.priceObservedAt).toISOString() !== input.priceObservedAt) throw new Error("--price-observed-at must be a canonical ISO timestamp.");
}

function characterProfile() {
  return {
    identity: { aliases: [], pronouns: "" },
    story: { role: "", background: "", personality: "", motivations: "", goals: "", fearsAndConflicts: "", keyRelationships: "", narrativeHooks: "", voiceAndMannerisms: "", otherGuidance: "" },
    appearance: { ancestryOrSpecies: "", apparentAge: "", genderPresentation: "", build: "", skinOrComplexion: "", face: "", eyes: "", hair: "", distinguishingFeatures: [], clothing: "", equipmentAndAccessories: "", otherVisualDetails: "" },
    unclassifiedNotes: ""
  };
}

const SYNTHETIC_STORY_NARRATION = "A synthetic traveler studies a quiet marker.";

/** Whether a wire version sends an object with free keys as key and value pairs. */
function sendsPairs(schemaVersion: string): boolean {
  return isAnthropicWireSchemaVersion(schemaVersion) || isOpenAiWireSchemaVersion(schemaVersion);
}

/**
 * Only the string-only legacy forms use a reduced tracker fixture.
 */
function story(stringTrackerValues = false) {
  const tracker_updates = stringTrackerValues
    ? [{ name: "Synthetic trust", value: "watchful", status: "active" }]
    : [{ name: "Synthetic trust", value: "watchful", metadata: { history: [null, true, 2, { note: "nested" }], active: false, empty: {} } }];
  return {
    narration: SYNTHETIC_STORY_NARRATION,
    choices: ["Inspect the marker.", "Wait nearby.", "Follow the trail.", "Return to camp."],
    custom_action_suggestion: "Describe a careful next step.", scratchpad: "", tracker_updates,
    image_prompt: "", continuity_summary: "A synthetic scene remains unresolved.",
    canonical_facts: ["A synthetic marker is present."], superseded_facts: [],
    canonical_fact_updates: [], open_threads: ["Learn the marker's purpose."]
  };
}

/** Wire-shaped synthetic story response for whichever schema version is being probed. */
function storyWireResponse(schemaVersion: string = getProviderOutputSchemaV2("story").version): unknown {
  const pairs = sendsPairs(schemaVersion);
  const recursive = isOpenAiTrackerSchemaVersion(schemaVersion);
  const { narration, tracker_updates, ...fields } = story(pairs && !recursive);
  const encodeValue = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(encodeValue);
    if (value && typeof value === "object") return { pairs: encodePairs(value) };
    return value;
  };
  const encodePairs = (object: object) => Object.entries(object).map(([key, value]) => ({ key, value: encodeValue(value) }));
  // The Anthropic and OpenAI wire form of a tracker update is a list of its key and value pairs.
  const rest = { ...fields, tracker_updates: pairs
    ? tracker_updates.map(encodePairs) : tracker_updates };
  return originalProviderSchemaVersion(schemaVersion) === "story-native-v3" ? { narration_paragraphs: [narration], ...rest } : { narration, ...rest };
}

const castParagraph = { paragraphId: "p1", quote: "Mira is missing." };

function castResponse(version: 1 | 2) {
  return { version, characters: [{ localKey: "mira", name: "Mira", aliases: [], existingCharacterId: null,
    identityEvidence: [castParagraph], observations: version === 1 ? [] : [
      { ...castParagraph, field: "state.status", value: "missing", mode: "fact", speakerCharacterId: null }
    ] }] };
}

/** Versions that a job names itself, so a model must qualify for each. Other operations are tested with their preferred version. */
export const NAMED_SCHEMA_VERSIONS: Readonly<Partial<Record<ProbeOperation, readonly string[]>>> = {
  cast_discovery: Object.values(castFactPolicyOutputSchemaVersion),
  illustration_prompt_refinement: ["illustration-prompt-refinement-v1", ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION]
};

export function testedSchemaVersions(operation: ProbeOperation, versions: readonly ProviderOutputSchemaV2[]): readonly ProviderOutputSchemaV2[] {
  return versions.slice(0, NAMED_SCHEMA_VERSIONS[operation]?.length ?? 1);
}

function responseFor(operation: ProbeOperation): unknown {
  switch (operation) {
    case "cast_discovery": return castResponse(1);
    case "story": return storyWireResponse();
    case "choices": return { choices: story().choices, custom_action_suggestion: story().custom_action_suggestion };
    case "continuity_review": return { version: "story-continuity-review-v1", verdict: "pass", findings: [] };
    case "rpg_assessment": return { stat_id: "synthetic-stat", difficulty_modifier: 0, rationale: "Synthetic rationale.", favorable_outcome: "A synthetic success.", setback_outcome: "A synthetic setback." };
    case "event_trigger_before":
    case "event_trigger_after": return { activated_trigger_ids: [], reasons: {} };
    case "scene_coverage": return { covered: true, missing_required_beats: [], contradictions: [] };
    case "event_coverage": return { event_results: [] };
    case "world_outline": return { title: "Synthetic world", genre: "Fantasy", tone: "Measured", backgroundStory: "Synthetic background.", premise: "Synthetic premise.", firstAction: "Begin carefully.", story_rules: "Preserve the fixture.", rpg_statistics: [], default_triggers: [], event_triggers: [], character_seeds: [1, 2, 3].map((id) => ({ id: `seed-${id}`, name: `Seed ${id}`, role: "Traveler", concept: "Synthetic concept.", narrative_hook: "Synthetic hook." })) };
    case "world_seed_character": return { id: "seed-1", name: "Seed 1", character_text: "", profile: characterProfile(), rpg_statistics: [], default_triggers: [] };
    case "standalone_character": return { name: "Synthetic character", profile: characterProfile(), rpgStats: [], defaultTriggers: [] };
    case "supporting_character": return { name: "Synthetic companion", profile: characterProfile() };
    case "cast_suggestion": return { seeds: [{ name: "Synthetic companion", role: "Guide", concept: "A synthetic guide." }] };
    case "cast_draft": return { proposals: [{ path: "story.background", value: "Synthetic background.", evidenceIds: ["00000000-0000-4000-8000-000000000001"] }] };
    case "character_organizer": return { candidate: characterProfile(), evidence: [], unassignedText: [], conflicts: [], warnings: [], protocolVersion: "character-profile-organization-v1" };
    case "source_extraction": return { facts: [{ category: "rule", subject: "Synthetic world", predicate: "requires", value: "evidence", provenance: "stated", citations: [{ evidenceId: "evidence:aaaaaaaaaaaaaaaaaaaaaaaa" }] }] };
    case "source_synthesis":
    case "source_character": return { fields: [{ path: "/title", value: "Synthetic value", supportingFactIds: ["fact-1"] }], characterFields: [], expansionCandidates: [] };
    case "illustration_prompt_refinement": return { image_prompt: "A synthetic marker under neutral light." };
  }
}
/** Tracking always sends a schema, even when Story uses prompt-only JSON. Bind the saved Story policy. */
export function openAiSmokePolicy(value: string | undefined, operations: readonly string[]): "required" | "legacy" {
  if (value === undefined || value === "required") return "required";
  if (value === "legacy" && operations.length === 1 && operations[0] === "cast_discovery") return "legacy";
  throw new Error("Use required, or legacy for a cast_discovery-only check.");
}

export function syntheticRequestInput(operation: ProbeOperation, schemaVersion?: string) {
  const pairs = schemaVersion !== undefined && sendsPairs(schemaVersion);
  const response = operation === "story" ? storyWireResponse(schemaVersion)
    // The Anthropic and OpenAI wire form of the reasons map is a list of key and value pairs.
    : pairs && (operation === "event_trigger_before" || operation === "event_trigger_after") ? { activated_trigger_ids: [], reasons: [] }
    : operation === "cast_discovery" && schemaVersion && originalProviderSchemaVersion(schemaVersion) === "cast-discovery-v2"
      ? castResponse(2)
    : operation === "illustration_prompt_refinement" && schemaVersion && originalProviderSchemaVersion(schemaVersion) === ILLUSTRATION_CAST_OUTPUT_SCHEMA_VERSION
      ? { image_prompt: "[C1] stands under neutral light.", characters: [{ id: "C1", look: "a synthetic figure in grey" }] }
      : responseFor(operation);
  if (operation === "cast_discovery") {
    return `Synthetic narration in paragraph p1 — ${castParagraph.quote} Reproduce the identity and every observation exactly, including punctuation. Return only this JSON: ${JSON.stringify(response)}`;
  }
  return `Synthetic compatibility case. Produce this complete JSON shape for ${operation}: ${JSON.stringify(response)}`;
}

/**
 * Checks a response against a schema and the parser of its operation. `stringTrackerValues` is set for a response to
 * a wire version whose synthetic tracker has string values only.
 */
export function validateResponse(
  operation: ProbeOperation, value: unknown, schema = getProviderOutputSchemaV2(operation).schema,
  options: Readonly<{ stringTrackerValues?: boolean }> = {}
): { ok: true } | { ok: false; reason: string } {
  const wire = new Ajv({ strict: false, allErrors: true }).compile(schema);
  if (!wire(value)) return { ok: false, reason: "wire_schema" };
  try {
    if (operation === "story") {
      const parsed = parseStoryOutput(JSON.stringify(value));
      if (!parsed.ok || stableStringify(parsed.story.tracker_updates) !== stableStringify(story(options.stringTrackerValues).tracker_updates)) return { ok: false, reason: "story_parser" };
    } else if (operation === "choices") parseChoiceRepair(JSON.stringify(value));
    else if (operation === "continuity_review") {
      const draft = story();
      const input = buildContinuityReviewInput({ evidence: [{ id: "a".repeat(64), content: "Synthetic source marker.", required: true, role: "source" }], requiredEvidenceIds: ["a".repeat(64)], direction: "Continue the synthetic scene.", draft });
      if (validateContinuityReview(input, value).verdict !== "pass") return { ok: false, reason: "review_parser" };
    } else if (operation === "rpg_assessment") parseRpgAssessment(JSON.stringify(value));
    else if (operation === "event_trigger_before" || operation === "event_trigger_after") activatedEventsFromResponse(JSON.stringify(value), [], 1);
    else if (operation === "scene_coverage") parseSceneCoverageOutput(JSON.stringify(value));
    else if (operation === "event_coverage") parseEventCoverageOutput(JSON.stringify(value), []);
    else if (operation === "world_outline") {
      const outline = value as ReturnType<typeof responseFor> & Record<string, any>;
      authoringWorldOutlineSchema.parse({ title: outline.title, genre: outline.genre, tone: outline.tone,
        backgroundStory: outline.backgroundStory, premise: outline.premise, firstAction: outline.firstAction,
        rules: outline.story_rules, seeds: outline.character_seeds.map((seed: Record<string, unknown>) => ({
          id: seed.id, name: seed.name, role: seed.role, concept: seed.concept, narrativeHook: seed.narrative_hook
        })),
        rpgStats: outline.rpg_statistics, defaultTriggers: outline.default_triggers, eventTriggers: outline.event_triggers });
    } else if (operation === "world_seed_character" || operation === "standalone_character" || operation === "supporting_character") {
      const character = value as Record<string, any>;
      playableCharacterSchema.parse({ id: character.id ?? "synthetic-character", name: character.name,
        characterText: character.character_text ?? "", profile: character.profile,
        rpgStats: character.rpg_statistics ?? character.rpgStats ?? [], defaultTriggers: character.default_triggers ?? character.defaultTriggers ?? [], source: {} });
    } else if (operation === "character_organizer") characterProfileOrganizationResultSchema.parse(value);
    else if (operation === "source_extraction") {
      const facts = (value as Record<string, any>).facts as Array<Record<string, any>>;
      facts.forEach((fact, index) => sourceFactSchema.parse({ id: `synthetic-fact-${index}`, kind: fact.category,
        subject: fact.subject, predicate: fact.predicate, value: fact.value, provenance: fact.provenance,
        citations: fact.citations.map(() => ({ sourceId: "synthetic-source", paragraphId: "synthetic-paragraph", start: 0, end: 1, quote: "x" })) }));
    } else if (operation === "source_synthesis" || operation === "source_character") {
      const result = value as Record<string, any>;
      authoringStageOutputSchema.parse({ kind: "source_world", proposal: { world: { title: "Synthetic", genre: "Fantasy", tone: "Measured", premise: "Synthetic", backgroundStory: "Synthetic", firstAction: "Begin", rules: "" } },
        mappings: result.fields.map((field: Record<string, unknown>) => ({ target: "world", path: field.path, value: field.value, supportingFactIds: field.supportingFactIds })), expansionCandidates: [] });
    } else if (operation === "illustration_prompt_refinement") parseRefinedPrompt(JSON.stringify(value));
    else if (operation === "cast_discovery") {
      const answer = ((value as { version?: unknown }).version === 2 ? castDiscoveryOutputV2Schema : castDiscoveryOutputSchema).parse(value);
      if (!isDeepStrictEqual(answer, castResponse(answer.version))) return { ok: false, reason: "cast_evidence" };
    }
    else if (operation === "cast_suggestion") (value as { seeds: unknown[] }).seeds.forEach(seed => castSuggestionSeedSchema.parse(seed));
    return { ok: true };
  } catch { return { ok: false, reason: "application_parser" }; }
}

function verification(operation: ProbeOperation, schemaVersion: string, streaming: boolean, input: Pick<ProbeInput, "model" | "route">, endpointIdentity: string, routeConfigHash: string, verifiedAt: string): SchemaVerificationV2 {
  const schema = getProviderOutputSchemaV2(operation, schemaVersion);
  return Object.freeze({ version: 2, providerType: "openrouter", endpointIdentity, model: input.model, routeConfigHash,
    adapterProtocol: "text-schema-adapter-v2", operation, schemaHash: schema.schemaHash, streaming, verifiedAt,
    expiresAt: new Date(Date.parse(verifiedAt) + 30 * 86_400_000).toISOString(), providerRoutingSlugs: [input.route],
    nativeOpenTrackerObjects: schema.requiresOpenTrackerObjects });
}

export function openRouterProbeContract(operation: ProbeOperation, schemaVersion: string, streaming: boolean, input: Pick<ProbeInput, "model" | "route">, endpointIdentity: string, routeConfigHash: string, verifiedAt: string) {
  const schema = getProviderOutputSchemaV2(operation, schemaVersion);
  const evidence = verification(operation, schemaVersion, streaming, input, endpointIdentity, routeConfigHash, verifiedAt);
  return {
    version: 2 as const, mode: "json_schema" as const,
    admission: { mode: "json_schema" as const, basis: "model_verified" as const,
      verification: { ...evidence, providerRoutingSlugs: [...evidence.providerRoutingSlugs] } },
    operation, streaming, forbidFormatFallback: true as const, schemaVersion: schema.version, schemaHash: schema.schemaHash,
    schemaName: schema.name, schema: schema.schema,
    authority: { kind: "model_verified" as const, providerProfileId: "00000000-0000-4000-8000-000000000001",
      providerType: "openrouter" as const, endpointIdentity, model: input.model, providerConfigurationHash: routeConfigHash,
      routeConfigHash, verificationRegistryHash: "0".repeat(64) }
  };
}

/** Recreates the exact synthetic request whose body was measured during preparation. */
export function providerRequestForPreparedProbe(request: PreparedProbeRequest, routeConfigHash: string) {
  const input = { ...DEFAULT_STRUCTURED_OUTPUT_PROBE, model: request.model, route: request.route, priceObservedAt: "2026-09-20T00:00:00.000Z" };
  return {
    systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.", input: syntheticRequestInput(request.operation, request.schemaVersion),
    ...(request.streaming ? { onChunk: () => undefined } : {}),
    responseContract: openRouterProbeContract(request.operation, request.schemaVersion, request.streaming, input, providerEndpointIdentity(OPENROUTER_BASE_URL), routeConfigHash, input.priceObservedAt)
  };
}

/** Pure offline preparation. The provider route is explicit input, never inferred from public endpoint ordering. */
export function prepareStructuredOutputProbe(input: ProbeInput): StructuredOutputProbePlan {
  requireExact(input);
  const endpointIdentity = providerEndpointIdentity(OPENROUTER_BASE_URL);
  const configuration = { streaming: true, textResponseFormatPolicy: "required" as const, explicitProviderRoute: input.route };
  const routeConfigHash = capabilityRouteConfigHash(configuration);
  const profile = { providerType: "openrouter" as const, baseUrl: "", model: input.model, contextWindowTokens: input.contextTokens, maxOutputTokens: input.maxOutputTokens, temperature: input.temperature, configuration };
  const tuples = [{ operation: "story" as const, streaming: true }, ...NONSTREAM_OPERATIONS.map((operation) => ({ operation, streaming: false }))];
  const requests = tuples.map(({ operation, streaming }): PreparedProbeRequest => {
    const schema = getProviderOutputSchemaV2(operation, operation === "cast_discovery"
      ? castFactPolicyOutputSchemaVersion[input.castPolicy ?? "strict"] : undefined);
    const prepared = serializeProviderRequest(profile, { systemPrompt: "Return only the requested synthetic JSON. Preserve every nested tracker value exactly when present.", input: syntheticRequestInput(operation, schema.version), ...(streaming ? { onChunk: () => undefined } : {}), responseContract: openRouterProbeContract(operation, schema.version, streaming, input, endpointIdentity, routeConfigHash, input.priceObservedAt) });
    return Object.freeze({ scenario: "A", operation, streaming, model: input.model, route: input.route, body: prepared.body,
      payloadHash: prepared.payloadHash, bodyByteCount: Buffer.byteLength(prepared.body, "utf8"),
      schemaVersion: schema.version, schemaHash: schema.schemaHash,
      syntheticResponse: operation === "cast_discovery" && input.castPolicy === "sentence_v2" ? castResponse(2) : responseFor(operation),
      validate: (value: unknown) => validateResponse(operation, value, schema.schema) });
  });
  const largestBodyByteCount = Math.max(...requests.map((request) => request.bodyByteCount));
  const preparedInputTokenEstimate = Math.max(...requests.map((request) => estimateStoryTokens(request.body)));
  if (preparedInputTokenEstimate + input.maxOutputTokens > input.contextTokens) throw new Error("Prepared request estimate exceeds the advertised context constraint.");
  const conservativePerCallUsd = input.contextTokens * input.inputUsdPerToken + input.maxOutputTokens * input.outputUsdPerToken;
  const exactCeiling = conservativePerCallUsd * input.maxCalls;
  const maxInferenceCostUsd = Math.ceil((exactCeiling + Number.EPSILON) * 1_000_000) / 1_000_000;
  return Object.freeze({ profileId: input.profileId ?? null, endpointIdentity, routeConfigHash, requests: Object.freeze(requests), safePlan: Object.freeze({
    targetPreset: TARGET_PRESET, presetRoutingStatus: "requires_private_configured_candidate_order", model: input.model,
    route: input.route, routeSource: "explicit_configured_candidate_input",
    configuredCandidateOrder: [input.route], pricingScope: "hypothetical_explicit_candidate_set", requestCount: requests.length,
    endpointIdentity, routeConfigHash, largestBodyByteCount, preparedInputTokenEstimate,
    preparedInputTokenEstimateKind: "application_estimate_not_billing_bound", conservativeInputTokenCeiling: input.contextTokens,
    outputTokenCeiling: input.maxOutputTokens, maxInferenceCostUsd, priceObservedAt: input.priceObservedAt,
    schemas: requests.map((request) => { const schema = getProviderOutputSchemaV2(request.operation, request.schemaVersion); return { operation: request.operation,
      streaming: request.streaming, schemaName: schema.name, schemaVersion: schema.version, schemaHash: request.schemaHash,
      payloadHash: request.payloadHash, bodyByteCount: request.bodyByteCount }; })
  }) });
}

export async function runStructuredOutputProbe(plan: StructuredOutputProbePlan, execute: ProbeExecutor, options: Readonly<{ now?: string }> = {}): Promise<ProbeRunResult> {
  const records: SchemaVerificationV2[] = [];
  const observations: Array<{ call: number; operation: ProbeOperation; streaming: boolean; status: "qualified" | "failed"; returnedModel: string | null; returnedProviderRoute: string | null; }> = [];
  for (let index = 0; index < plan.requests.length; index += 1) {
    const request = plan.requests[index]!;
    let returnedModel: string | null = null; let returnedProviderRoute: string | null = null;
    try {
      const result = await execute(request);
      returnedModel = printableIdentity(result.returnedModel); returnedProviderRoute = printableIdentity(result.returnedProviderRoute);
      if (result.finishReason !== "stop" || returnedModel !== request.model || returnedProviderRoute !== request.route) throw new Error("response_identity_or_completion");
      if (!result.preparedRequest || result.preparedRequest.body !== request.body || result.preparedRequest.payloadHash !== request.payloadHash) throw new Error("prepared_wire_mismatch");
      let content: unknown; try { content = JSON.parse(result.content); } catch { throw new Error("invalid_json"); }
      const validated = request.validate(content); if (!validated.ok) throw new Error(validated.reason);
      const verifiedAt = options.now ?? new Date().toISOString();
      const record = verification(request.operation, request.schemaVersion, request.streaming, request, plan.endpointIdentity, plan.routeConfigHash, verifiedAt);
      records.push(request.operation === "cast_discovery" ? { ...record, castEvidence: true } : record);
      observations.push({ call: index + 1, operation: request.operation, streaming: request.streaming, status: "qualified", returnedModel, returnedProviderRoute });
    } catch (error) { observations.push({ call: index + 1, operation: request.operation, streaming: request.streaming, status: "failed", returnedModel, returnedProviderRoute }); return { proposedRecords: [], failure: { call: index + 1, reason: safeFailureReason(error) }, observations, currentWorkerInvocationCoverage: CURRENT_WORKER_TUPLES }; }
  }
  return { proposedRecords: records, failure: null, observations, currentWorkerInvocationCoverage: CURRENT_WORKER_TUPLES };
}

function printableIdentity(value: unknown): string | null { return typeof value === "string" && value.length > 0 && value.length <= 128 && /^[\x20-\x7e]+$/u.test(value) ? value : null; }
function safeFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (["response_identity_or_completion", "prepared_wire_mismatch", "invalid_json", "wire_schema", "story_parser", "review_parser", "application_parser"].includes(message)) return message;
  if (/timeout/i.test(message)) return "timeout";
  if (/refusal/i.test(message)) return "refusal";
  return "execution_failure";
}
