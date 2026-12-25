import { runCastDiscoveryOnce, type CastDiscoveryClaim } from "../../packages/application/src/campaign-cast/discovery.js";
import type { CastFleshOutContext, CastSceneContext } from "../../packages/application/src/campaign-cast/ports.js";
import { castFactPolicyOutputSchemaVersion, type CastDiscoveryOutput } from "../../packages/contracts/src/campaign-cast-discovery.js";
import { castDiscoveryTrustedPrompt, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { getProviderOutputSchemaV2 } from "../../packages/contracts/src/provider-output-schema.js";
import { STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { storyLengthWordRange, type StoryLengthProfile } from "../../packages/contracts/src/story-settings.js";
import { buildCastDiscoveryInput, buildCastDiscoverySource, validateCastDiscovery } from "../../packages/domain/src/campaign-cast-discovery.js";
import { fleshOutEligiblePaths, fleshOutMissingPaths } from "../../packages/domain/src/cast-flesh-out.js";
import { illustrationCastList, illustrationCastPerson, resolveIllustrationScene, selectIllustrationCast } from "../../packages/domain/src/illustration-cast.js";
import { containsMechanicsLanguage } from "../../packages/domain/src/text.js";
import {
  activatedEventsFromResponse, buildEventCoveragePrompt, buildEventTriggerPrompt, buildRpgAssessmentPrompt, buildSceneCoveragePrompt, buildStoryMemoryUserPrompt, buildStoryOnlyChoiceRepairInput,
  composeEffectiveStorySystemPrompt, composeStoryOnlyChoiceRepairSystemPrompt, currentStoryOnlyGenerationPolicy, extractJsonObject, fictionGuidanceForEvents, mergeChoiceRepair,
  parseChoiceRepair, parseEventCoverageOutput, parseRpgAssessment, parseSceneCoverageOutput, parseStoryOnlyOutput, type ActivatedEvent, type ProviderRequest, type ProviderResult
} from "../../packages/story-engine/src/index.js";
import { readCastFleshOutOutput, requestCastFleshOut } from "../../services/runtime/src/cast-flesh-out.js";
import { createSceneSuggestions } from "../../services/runtime/src/cast-scene-suggestions.js";
import { buildBriefIllustrationStoryContext, buildIllustrationRefinementInput, parseRefinedIllustration } from "../../services/runtime/src/illustration-segment-job-adapter.js";
import { organizeWorldCharacterProfileForOwner } from "../../services/runtime/src/provider-character-organization-adapter.js";
import { generatePlayableCharacterPreviewForOwner, suggestCastPreviewForOwner } from "../../services/runtime/src/provider-world-generation-adapter.js";
import {
  ASSESSMENT_STATS, assessmentCases, castCharacters, choiceRepairCase, COMPARISON_SCOPE, COMPARISON_WORLD_ID, earlierNotes, eventCoverageCases, eventTrigger, firstName, FLESH_OUT_EVIDENCE, fullContext,
  importedCharacter, latestScene, LEAD_ID, loosePlayableCharacter, pictureCase, sceneCoverageCases, shortContext, STORY_STYLE, storyTurnCase, trackingCases, triggersAfterCases, triggersBeforeCases,
  visibleFactIds, world, type FactVerdict, type Names, type PlantedFact, type StoryNotes, type TrackingCase
} from "./auxiliary-comparison-cases.js";
import {
  buildPrototypeFollowUpsInput, buildPrototypeNotesInput, parsePrototypeFollowUps, parsePrototypeNarration, parsePrototypeNotes, parsePrototypeStoryPart, PROTOTYPE_FOLLOW_UPS_SYSTEM, PROTOTYPE_NARRATION_ONLY,
  PROTOTYPE_NOTES_SYSTEM, PROTOTYPE_WITHOUT_FOLLOW_UPS, RefusedAnswer, refusedStory
} from "./auxiliary-comparison-prototypes.js";

/**
 * The requests of the comparison. Each one is built, read and checked by the application's own code. Where that code sits in an
 * adapter, the adapter itself runs, and only the provider behind it is replaced.
 */
export type ModelRequest = { systemPrompt: string; input: string; maxOutputTokens?: number };
export type ModelReply = { content: string; finishReason: string; ms: number; firstOutputMs: number | null; inputTokens: number; outputTokens: number; cachedInputTokens: number | null };
/** Sends the one request of a case. A second call means that the application would ask for a repair, and it throws. */
export type Ask = (request: ModelRequest) => Promise<ModelReply>;
export type Role = "auxiliary" | "story";

/** `facts`: what became of the planted facts in the story notes. */
export type ComparisonAnswer = { answers?: Record<string, string>; measures?: Record<string, number>; facts?: Record<string, FactVerdict>;
  /** Which parts of a usable answer the application set aside, and why. It holds no text of the answer. */
  problems?: readonly string[] };
export type ComparisonCase = {
  id: string;
  /** The row of the table. Absent: the task's own row. */
  step?: string;
  /** Absent: both models. */
  roles?: readonly Role[];
  /** The answers that count as correct, by question. "yes" and "no" are also counted as wrongly passed and wrongly failed. */
  expected?: readonly { id: string; correct: readonly string[] }[];
  /** Throws when the application would refuse the answer. */
  ask(ask: Ask): Promise<ComparisonAnswer>;
};
export type CaseInput = { names: Names; run: number; contextTokens: number; tasks: readonly TaskId[];
  /** The same in every run. The start of a story request stays the same from turn to turn, so a server may reuse it here as it does in a real campaign. */
  storyNames: Names };
export type ComparisonTask = { id: TaskId; title: string; cases(input: CaseInput): ComparisonCase[] };

const PROVIDER_ID = "00000000-0000-4000-8000-000000000001";
const reachedLimit = (reply: ModelReply) => /^(?:length|max_tokens|max_output_tokens)$/u.test(reply.finishReason);

function execution(ask: Ask) {
  return { id: PROVIDER_ID, name: "comparison", providerRole: "text", providerType: "openai_compatible", model: "comparison", contextWindowTokens: 131_072, maxOutputTokens: 8_192, temperature: 0.8,
    requestTimeoutMs: 300_000, configuration: {},
    execute: async (request: ProviderRequest): Promise<ProviderResult> => {
      const reply = await ask({ systemPrompt: request.systemPrompt, input: request.input, ...(request.maxOutputTokens ? { maxOutputTokens: request.maxOutputTokens } : {}) });
      return { content: reply.content, responseId: "", finishReason: reply.finishReason, outputLimited: reachedLimit(reply), modelInstanceId: "comparison",
        usage: { inputTokens: reply.inputTokens, outputTokens: reply.outputTokens, totalTokens: reply.inputTokens + reply.outputTokens }, reportedCost: null, rawMetadata: {} };
    } };
}
const snapshot = { loadWorldGenerationPromptSnapshot: async () => ({ snapshot: {} }), loadCharacterOrganizationPromptSnapshot: async () => ({ snapshot: {} }) };
/** The parts of the application that an adapter asks for a model and a prompt. No plans: then an adapter sends its request as it is. */
const providers = (ask: Ask) => ({
  // The adapters ask for the model in the second way since they know an Auxiliary model. The comparison chooses the model itself, so there is no other one to ask.
  resolution: { resolveDirect: async () => ({ status: "resolved", providerProfileId: PROVIDER_ID, model: "comparison" }) }, execution: { text: async () => execution(ask) }, prompts: snapshot,
  resolveAuxiliaryText: async () => ({ auxiliary: null, story: async () => execution(ask) }),
  promptTools: { content: (_snapshot: unknown, key: keyof typeof PROMPT_TEMPLATE_CATALOG) => PROMPT_TEMPLATE_CATALOG[key].defaultContent }
}) as never;

const yesNo = (value: boolean) => value ? "yes" : "no";
const known = (items: readonly { id: string; expected: string }[]) => items.map(({ id, expected }) => ({ id, correct: [expected] }));
/** A request without an adapter around it. The application drops an answer that reached the output limit. */
const direct = (request: ModelRequest, read: (content: string) => ComparisonAnswer): ComparisonCase["ask"] => async (ask) => {
  const reply = await ask(request);
  if (reachedLimit(reply)) throw new RefusedAnswer(["output limit"]);
  return read(reply.content);
};
const prompt = (key: keyof typeof PROMPT_TEMPLATE_CATALOG) => PROMPT_TEMPLATE_CATALOG[key].defaultContent;
const passed = (coverage: { covered: boolean; missing_required_beats: string[]; contradictions: string[] }) => coverage.covered && !coverage.missing_required_beats.length && !coverage.contradictions.length;

function fleshOutCase({ names }: CaseInput): ComparisonCase {
  const { friend } = castCharacters(names);
  const context: CastFleshOutContext = { character: friend, boundary: { turnNumber: 1, timelineRevision: 0 }, castRevision: 1, evidence: FLESH_OUT_EVIDENCE(names), observedPaths: [], starting: null,
    you: { world: names.lead, latestScene: names.lead }, textProviderProfileId: null, worldContent: world(names), storyStyle: STORY_STYLE, latestScene: latestScene(names) };
  return { id: "half-filled character", ask: async (ask) => {
    const { proposals, omitted } = readCastFleshOutOutput(context, await requestCastFleshOut({ scope: COMPARISON_SCOPE, context, providers: providers(ask) }));
    return { measures: { filledFields: proposals.length, emptyFields: fleshOutMissingPaths(fleshOutEligiblePaths(friend, null, []), proposals.map((item) => item.path)).length, refusedValues: omitted.length } };
  } };
}

function sceneSuggestionCase({ names }: CaseInput): ComparisonCase {
  const context: CastSceneContext = { boundary: { turnNumber: 1, timelineRevision: 0 }, castRevision: 1, knownNames: [names.lead, names.friend, names.warden, names.keeper], nonCharacterRules: [], location: "The kitchen of the inn",
    textProviderProfileId: null, worldContent: world(names), storyStyle: STORY_STYLE, latestScene: latestScene(names) };
  return { id: "inn at night", ask: async (ask) => {
    const { suggestions } = await createSceneSuggestions({ sceneContext: async () => context }, providers(ask))(COMPARISON_SCOPE, { expectedCastRevision: 1, expectedBoundary: context.boundary });
    if (!suggestions.length) throw new RefusedAnswer(["no usable suggestion"]);
    return { measures: { suggestions: suggestions.length } };
  } };
}

function pictureCaseOf({ names }: CaseInput): ComparisonCase {
  const { before, passage, people } = pictureCase(names), { lead, friend, warden, keeper } = castCharacters(names);
  const cast = selectIllustrationCast([illustrationCastPerson(lead, null, true), ...[friend, warden, keeper].map((person) => illustrationCastPerson(person, null, false))], passage, before);
  const context = buildBriefIllustrationStoryContext({ campaignTitle: "Comparison", worldContent: world(names) as unknown as Record<string, unknown>, characterSnapshot: null, characterVisualReference: "", previousNarration: before, artStyle: "muted ink and watercolour" });
  return { id: "chapel at low tide", expected: known(people), ask: direct({ systemPrompt: prompt("illustration_refinement"), input: buildIllustrationRefinementInput(passage, context, illustrationCastList(cast)) }, (content) => {
    const { scene, cast: shown } = resolveIllustrationScene(cast, parseRefinedIllustration(content), { previous: before, earlier: "", passage });
    const visible = new Set((shown.visible ?? []).map(({ id }) => cast.members.find((member) => member.id === id)?.characterId));
    return { answers: Object.fromEntries(people.map((person) => [person.id, yesNo(visible.has(person.characterId))])), measures: { promptWords: words(scene) } };
  }) };
}

const noProgress = { createWorldGenerationProgress: async () => {}, updateWorldGenerationProgress: async () => {} };
const profileMeasures = (character: { profile?: object | undefined }) => {
  const { identity, story, appearance } = character.profile as { identity: object; story: object; appearance: object };
  return { emptyFields: [identity, story, appearance].flatMap((section) => Object.values(section)).filter((value) => Array.isArray(value) ? !value.length : !value).length };
};
function generateCharacterCase({ names }: CaseInput): ComparisonCase {
  return { id: "pilot", ask: async (ask) => {
    const { character } = await generatePlayableCharacterPreviewForOwner({} as never, COMPARISON_SCOPE.ownerUserId, { content: world(names), prompt: "A harbour pilot who knows the sandbar better than anyone and has stopped taking night work. She should have a reason to help and a reason to lie." }, providers(ask), noProgress);
    return { measures: profileMeasures(character) };
  } };
}
function importCharacterCase({ names }: CaseInput): ComparisonCase {
  const imported = importedCharacter(names), base = world(names);
  const content = { ...base, playableCharacters: [...base.playableCharacters.filter((character) => character.name !== imported.name), imported] };
  return { id: "one long background", ask: async (ask) => {
    const { character } = await generatePlayableCharacterPreviewForOwner({} as never, COMPARISON_SCOPE.ownerUserId, { content, prompt: "Complete this imported character.", characterId: imported.id, completeImport: true }, providers(ask), noProgress);
    return { measures: profileMeasures(character) };
  } };
}
function organizeCharacterCase({ names }: CaseInput): ComparisonCase {
  const character = loosePlayableCharacter(names), pool = { query: async () => ({ rows: [{ status: "draft", revision: 1, content: world(names) }] }) };
  return { id: "loose notes", ask: async (ask) => {
    const result = await organizeWorldCharacterProfileForOwner(pool as never, COMPARISON_SCOPE.ownerUserId, COMPARISON_WORLD_ID, { expectedRevision: 1, character }, providers(ask));
    return { measures: { supportedQuotes: result.evidence.length } };
  } };
}
function suggestCastCase({ names }: CaseInput): ComparisonCase {
  return { id: "four people", ask: async (ask) => {
    const { seeds } = await suggestCastPreviewForOwner(COMPARISON_SCOPE.ownerUserId, { content: world(names), count: 4, direction: "People who earn their living at night." }, providers(ask));
    if (!seeds.length) throw new RefusedAnswer(["no usable suggestion"]);
    return { measures: { suggestions: seeds.length } };
  } };
}

/**
 * In the application the provider must follow the response schema of character tracking. Neither way of this comparison can force one,
 * so the same schema stands in the prompt, and a Markdown fence around the answer is allowed.
 */
export function trackingRequest(names: Names, { narration }: Pick<TrackingCase, "narration">) {
  const { lead, friend, warden, keeper } = castCharacters(names), characters = [lead, friend, warden, keeper];
  const source = buildCastDiscoverySource({ scope: COMPARISON_SCOPE, turnId: "00000000-0000-4000-8007-000000000001", turnNumber: 2, narrationRevision: 0, timelineRevision: 0, narration });
  const schema = getProviderOutputSchemaV2("cast_discovery", castFactPolicyOutputSchemaVersion.outfit_v3).schema;
  return { source, characters, request: { systemPrompt: `${castDiscoveryTrustedPrompt("cast-discovery-prompt-v3", "outfit_v3")}\n\nReturn only JSON that matches this JSON Schema:\n${JSON.stringify(schema)}`,
    input: buildCastDiscoveryInput({ source, knownCharacters: characters, worldCharacters: [], identityPolicy: "confident_v3", factPolicy: "outfit_v3", pointOfViewCharacterId: LEAD_ID }) } };
}
/** A provider that follows the schema must write these keys, also when they are null. A model that only reads the schema often leaves them out. */
function withNullableKeys(answer: unknown): { answer: unknown; missingKeys: number } {
  let missingKeys = 0;
  const complete = (item: unknown, key: string) => {
    if (!item || typeof item !== "object" || Object.hasOwn(item, key)) return item;
    missingKeys++;
    return { ...item, [key]: null };
  };
  const { characters } = (answer ?? {}) as { characters?: unknown };
  if (!Array.isArray(characters)) return { answer, missingKeys };
  const completed = characters.map((person) => {
    const known = complete(complete(person, "existingCharacterId"), "clothing") as { observations?: unknown } | null;
    return Array.isArray(known?.observations) ? { ...known, observations: known.observations.map((observation) => complete(observation, "speakerCharacterId")) } : known;
  });
  return { answer: { ...answer as object, characters: completed }, missingKeys };
}
const trackingCasesOf = ({ names }: CaseInput): ComparisonCase[] => trackingCases(names).map((item) => {
  const { people } = item, { source, characters, request } = trackingRequest(names, item);
  return { id: item.id, expected: known(people), ask: async (ask) => {
    let output: CastDiscoveryOutput | undefined, rules: readonly string[] = [], missingKeys = 0;
    const claim = { id: "comparison", scope: COMPARISON_SCOPE, source, chunkOrdinal: 0, chunkCount: 1, attempt: 1, leaseToken: "comparison", output: null, execution: { providerProfileId: PROVIDER_ID, admission: { factPolicy: "outfit_v3" } },
      identities: { revision: 1, characters, worldVersionId: COMPARISON_WORLD_ID, worldCharacters: [], pointOfViewCharacterId: LEAD_ID } } as unknown as CastDiscoveryClaim;
    const outcome = await runCastDiscoveryOnce({ workerId: "comparison", refused: (_claim, issues) => { rules = issues; },
      repository: { claim: async () => claim, checkpoint: async (_claim, value) => { output = value; return true; }, fail: async () => true, publish: async () => "complete" },
      extractor: { extract: async () => {
        const reply = await ask(request);
        if (reachedLimit(reply)) rules = ["output limit"];
        if (rules.length) throw new RefusedAnswer(rules);
        try {
          const completed = withNullableKeys(extractJsonObject(reply.content));
          missingKeys = completed.missingKeys;
          return completed.answer;
        } catch { return null; }
      } } });
    if (outcome !== "complete" || !output) throw new RefusedAnswer(rules);
    const checked = validateCastDiscovery({ source, output, knownCharacters: characters, identityPolicy: "confident_v3", factPolicy: "outfit_v3", pointOfViewCharacterId: LEAD_ID });
    const listed = [...checked.accepted, ...checked.unresolved.map((item) => item.candidate)];
    const isListed = (name: string) => listed.some((person) => person.name.toLocaleLowerCase().includes(name.split(" ").at(-1)!.toLocaleLowerCase()) || person.name === firstName(name) || people.some((known) => known.name === name && known.characterId && known.characterId === person.existingCharacterId));
    // The player has to decide about a person that waits. One that was refused is lost.
    const setAside = [...checked.unresolved.map((item) => `waits: ${item.code}`), ...checked.rejected.map((item) => `refused: ${item.code}`)];
    return { answers: Object.fromEntries(people.map((person) => [person.id, yesNo(isListed(person.name))])),
      measures: { people: listed.length, acceptedPeople: checked.accepted.length, facts: checked.accepted.reduce((total, person) => total + person.observations.length, 0), missingKeys,
        waitingPeople: checked.unresolved.length, refusedPeople: checked.rejected.length }, ...(setAside.length ? { problems: setAside } : {}) };
  } };
});

function sceneCoverageCasesOf({ names }: CaseInput): ComparisonCase[] {
  return sceneCoverageCases(names).map((item) => ({ id: item.id, expected: [{ id: "covered", correct: [item.expected] }],
    ask: direct({ systemPrompt: prompt("scene_coverage"), input: buildSceneCoveragePrompt(item.direction, item.narration) }, (content) => ({ answers: { covered: yesNo(passed(parseSceneCoverageOutput(content))) } })) }));
}
function eventCoverageCasesOf({ names }: CaseInput): ComparisonCase[] {
  return eventCoverageCases(names).map(({ id, narration, events }) => {
    const required = events.map((event) => ({ id: event.id, fiction: fictionGuidanceForEvents([{ instructions: event.effect } as ActivatedEvent]).join(" ") }));
    return { id, expected: known(events), ask: direct({ systemPrompt: prompt("scene_coverage"), input: buildEventCoveragePrompt(required, narration, { framing: "story-native-v3" }) }, (content) => {
      parseEventCoverageOutput(content, events.map((event) => event.id));
      // The parser above joins the results into one. The comparison counts each event.
      const { event_results: results } = extractJsonObject(content) as { event_results: ({ event_id: string } & Parameters<typeof passed>[0])[] };
      return { answers: Object.fromEntries(results.map((result) => [result.event_id, yesNo(passed({ ...result, missing_required_beats: result.missing_required_beats ?? [], contradictions: result.contradictions ?? [] }))])) };
    }) };
  });
}

function choiceRepairCaseOf({ names }: CaseInput): ComparisonCase {
  const base = choiceRepairCase(names), systemPrompt = composeStoryOnlyChoiceRepairSystemPrompt(currentStoryOnlyGenerationPolicy().prompts.choiceRepairSystem, true, STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
  return { id: "finished turn", ask: direct({ systemPrompt, input: buildStoryOnlyChoiceRepairInput(base, systemPrompt, names.lead) }, (content) => {
    mergeChoiceRepair(base, parseChoiceRepair(content), { trackersInactive: true });
    return {};
  }) };
}

const activatedAnswers = (content: string, checks: readonly { id: string; condition: string; expected: "yes" | "no" }[], timing: "before" | "after", turn: number) => {
  const active = new Set(activatedEventsFromResponse(content, checks.map((check) => eventTrigger(check, timing)), turn).map((event) => event.sourceTriggerId));
  return Object.fromEntries(checks.map((check) => [check.id, yesNo(active.has(check.id))]));
};
function triggerBeforeCasesOf({ names }: CaseInput): ComparisonCase[] {
  return triggersBeforeCases(names).map(({ id, action, triggers }) => ({ id, expected: known(triggers),
    ask: direct({ systemPrompt: prompt("event_trigger"), input: buildEventTriggerPrompt("before", shortContext(names), action, 18, triggers.map((check) => eventTrigger(check, "before"))) },
      (content) => ({ answers: activatedAnswers(content, triggers, "before", 18) })) }));
}
export const TRIGGERS_FULL = "trigger-after, full context", TRIGGERS_SHORT = "trigger-after, short context";
/** With the full context one turn per run, because a server takes long to read it. Each run judges another turn. The short context judges every turn. */
function triggerAfterCasesOf({ names, run, contextTokens }: CaseInput): ComparisonCase[] {
  const cases = triggersAfterCases(names), full = cases[(run - 1) % cases.length]!, short = shortContext(names);
  return [[TRIGGERS_FULL, fullContext(names, contextTokens), full] as const, ...cases.map((item) => [TRIGGERS_SHORT, short, item] as const)].map(([step, context, { id, action, narration, triggers }]) => ({ id, step, expected: known(triggers),
    ask: direct({ systemPrompt: prompt("event_trigger"), input: buildEventTriggerPrompt("after", context, action, 18, triggers.map((check) => eventTrigger(check, "after")), narration) },
      (content) => ({ answers: activatedAnswers(content, triggers, "after", 18) })) }));
}
/** Questions that only the full context can answer. */
export const historyTriggerIds = (names: Names): ReadonlySet<string> => new Set(triggersAfterCases(names).flatMap(({ triggers }) => triggers.filter((trigger) => trigger.history).map(({ id }) => id)));

/** Two actions in each run, so that three runs cover them all without a long wait. */
function assessmentCasesOf({ names, run }: CaseInput): ComparisonCase[] {
  const actions = assessmentCases(names);
  return [0, 1].map((offset) => actions[((run - 1) * 2 + offset) % actions.length]!).map(({ id, action, stats, difficulty }) => ({ id, expected: [{ id: "ability", correct: stats }],
    ask: direct({ systemPrompt: prompt("rpg_assessment"), input: buildRpgAssessmentPrompt(shortContext(names), action, ASSESSMENT_STATS) }, (content) => {
      const assessment = parseRpgAssessment(content), stat = ASSESSMENT_STATS.find((item) => item.id.toLowerCase() === assessment.stat_id.toLowerCase());
      return { answers: { ability: stat?.id ?? "unknown ability" }, measures: {
        // The application replaces such an outcome with a general sentence.
        replacedOutcomes: [assessment.favorable_outcome, assessment.setback_outcome].filter(containsMechanicsLanguage).length,
        // Not a known answer: the application's prompt does not say that a positive modifier makes the action easier.
        ...(difficulty ? { modifierAsExpected: Number(Math.sign(assessment.difficulty_modifier) === (difficulty === "easier" ? 1 : -1)) } : {}) } };
    }) }));
}

const words = (text: string) => text.split(/\s+/u).filter(Boolean).length;
const storySystemPrompt = () => composeEffectiveStorySystemPrompt({ writerPrompt: prompt("story_system"), storyOnlyPolicy: currentStoryOnlyGenerationPolicy(), storyMemoryPromptProtocol: STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, encodingContract: "" });
/** One Storyteller turn as the application asks for it. `addition` is a prototype contract. It stands at the very end, so that every form of the turn starts with the same text. */
export function storyTurnRequest(context: Record<string, unknown>, direction: string, length: StoryLengthProfile = "brief", addition = ""): ModelRequest {
  const input = buildStoryMemoryUserPrompt(context, direction, false, [], storyLengthWordRange(length), "scene", true, "stable-prefix-v1");
  return { systemPrompt: storySystemPrompt(), input: addition ? JSON.stringify({ ...JSON.parse(input), output_contract: addition }) : input };
}
export const WHOLE_TURN = "turn, complete", TURN_WITHOUT_FOLLOW_UPS = "turn, without follow-ups", NARRATION_ONLY = "turn, narration only", SEPARATE_FOLLOW_UPS = "follow-ups, separate", SEPARATE_NOTES = "notes, separate";
const judgeFacts = (facts: readonly PlantedFact[], notes: StoryNotes) => Object.fromEntries(facts.map((fact) => [fact.id, fact.judge(notes)]));

function wholeTurnCase({ storyNames: names, contextTokens }: CaseInput): ComparisonCase {
  const { direction, facts } = storyTurnCase(names);
  return { id: "turn", step: WHOLE_TURN, roles: ["story"], ask: direct(storyTurnRequest(fullContext(names, contextTokens), direction), (content) => {
    const parsed = parseStoryOnlyOutput(content, { trackersInactive: true });
    if (!parsed.ok) throw refusedStory(parsed);
    return { measures: { narrationWords: words(parsed.story.narration) }, facts: judgeFacts(facts, parsed.story) };
  }) };
}
/** The story model writes the turn without them, and one request after it writes exactly those from the new narration. */
function followUpCases(input: CaseInput): ComparisonCase[] {
  const { storyNames: names, contextTokens } = input, turn = storyTurnCase(names), notes = earlierNotes(names), cast = castCharacters(names);
  // The separate request reads the turn just written, or the prepared one when that turn could not be used.
  let narration = turn.narration;
  return [wholeTurnCase(input),
    { id: "turn", step: TURN_WITHOUT_FOLLOW_UPS, roles: ["story"], ask: direct(storyTurnRequest(fullContext(names, contextTokens), turn.direction, "brief", PROTOTYPE_WITHOUT_FOLLOW_UPS), (content) => {
      const { story, wroteFollowUps } = parsePrototypeStoryPart(content);
      narration = story.narration;
      return { measures: { narrationWords: words(narration), wroteFollowUps: Number(wroteFollowUps) }, facts: judgeFacts(turn.facts, story) };
    }) },
    { id: "turn", step: SEPARATE_FOLLOW_UPS, roles: ["auxiliary"], ask: async (ask) => {
      const people = [cast.lead, cast.friend, cast.warden, cast.keeper].map((person) => ({ name: person.name, look: illustrationCastPerson(person, null, person.id === LEAD_ID).look }));
      return direct({ systemPrompt: PROTOTYPE_FOLLOW_UPS_SYSTEM, input: buildPrototypeFollowUpsInput({ pointOfViewCharacter: names.lead, previousScene: latestScene(names), newNarration: narration, continuitySummary: notes.continuitySummary, openThreads: notes.openThreads, people }) },
        (content) => ({ measures: { pictureWords: words(parsePrototypeFollowUps(content).image_prompt) } }))(ask);
    } }];
}
function noteCases(input: CaseInput): ComparisonCase[] {
  const { names, storyNames, contextTokens, tasks } = input, turn = storyTurnCase(names), notes = earlierNotes(names);
  return [...(tasks.includes("follow-ups") ? [] : [wholeTurnCase(input)]),
    { id: "turn", step: NARRATION_ONLY, roles: ["story"], ask: direct(storyTurnRequest(fullContext(storyNames, contextTokens), storyTurnCase(storyNames).direction, "brief", PROTOTYPE_NARRATION_ONLY), (content) => {
      const { narration, wroteMore } = parsePrototypeNarration(content);
      return { measures: { narrationWords: words(narration), wroteMore: Number(wroteMore) } };
    }) },
    // The prepared narration states every planted fact, so a lost fact is the fault of the notes and not of the story.
    { id: "turn", step: SEPARATE_NOTES, roles: ["auxiliary"], ask: direct({ systemPrompt: PROTOTYPE_NOTES_SYSTEM, input: buildPrototypeNotesInput({ pointOfViewCharacter: names.lead, earlier: notes, newNarration: turn.narration }) },
      (content) => ({ facts: judgeFacts(turn.facts, parsePrototypeNotes(content, visibleFactIds, turn.narration)) })) }];
}

export const TASK_IDS = ["flesh-out", "scene-suggestions", "picture-prompt", "character-generate", "character-import", "character-organize", "cast-suggest", "character-tracking", "scene-coverage", "event-coverage", "choice-repair",
  "trigger-before", "trigger-after", "action-assessment", "follow-ups", "notes"] as const;
export type TaskId = typeof TASK_IDS[number];
const one = (build: (input: CaseInput) => ComparisonCase) => (input: CaseInput) => [build(input)];
export const COMPARISON_TASKS: readonly ComparisonTask[] = [
  { id: "flesh-out", title: "Flesh out", cases: one(fleshOutCase) },
  { id: "scene-suggestions", title: "Characters for this scene", cases: one(sceneSuggestionCase) },
  { id: "picture-prompt", title: "Picture prompt", cases: one(pictureCaseOf) },
  { id: "character-generate", title: "World character: generate", cases: one(generateCharacterCase) },
  { id: "character-import", title: "World character: complete an import", cases: one(importCharacterCase) },
  { id: "character-organize", title: "World character: organize", cases: one(organizeCharacterCase) },
  { id: "cast-suggest", title: "World characters: suggest", cases: one(suggestCastCase) },
  { id: "character-tracking", title: "Character tracking", cases: trackingCasesOf },
  { id: "scene-coverage", title: "Scene coverage check", cases: sceneCoverageCasesOf },
  { id: "event-coverage", title: "Event coverage check", cases: eventCoverageCasesOf },
  { id: "choice-repair", title: "Choice repair", cases: one(choiceRepairCaseOf) },
  { id: "trigger-before", title: "Event triggers before the story", cases: triggerBeforeCasesOf },
  { id: "trigger-after", title: "Event triggers after the story", cases: triggerAfterCasesOf },
  { id: "action-assessment", title: "Action assessment", cases: assessmentCasesOf },
  { id: "follow-ups", title: "Storyteller follow-ups (prototype)", cases: followUpCases },
  { id: "notes", title: "Story notes (prototype)", cases: noteCases }
];
