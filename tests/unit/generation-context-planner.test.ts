import { CONTINUITY_REVIEW_PROMPT_CATALOG, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { prepareContinuityRepair, prepareContinuityReview, estimateContinuityReviewPlanningTokens, measureContinuityReviewPlanning } from "../../services/runtime/src/story-continuity-review-adapter.js";
import { validateContinuityReview } from "../../packages/story-engine/src/continuity-review.js";
import { storyTurnOutputSchema } from "../../packages/contracts/src/story-prompt.js";
import { describe, expect, it, vi } from "vitest";
import { planGenerationPromptContext, storyDirection } from "../../services/runtime/src/generation-context-planner.js";
import { storyMemoryPolicySchema, defaultStoryMemoryPolicy } from "../../packages/contracts/src/story-memory-policy.js";
import { CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { estimateStoryTokens, estimatedInputSafetyAllowanceTokens, serializeProviderRequest } from "../../packages/story-engine/src/index.js";
import { getProviderOutputSchema } from "../../packages/story-engine/src/provider-output-schema.js";
import { sha256, stableStringify } from "../../packages/domain/src/index.js";
import { normalizeStoryEvidenceSource } from "../../packages/domain/src/story-evidence-spans.js";
import { bindManifestToProducingRequest } from "../../packages/application/src/memory/continuity-review-checkpoint.js";
import { castGenerationSnapshotFingerprint } from "../../packages/contracts/src/campaign-cast-context.js";
import { sentCanonicalFactIds } from "../../services/runtime/src/generation-executor-adapter.js";
import { generationEvidenceManifestHash, historyCoverageDiagnosticsSchema, type GenerationContextCandidate } from "../../packages/application/src/memory/generation-context.js";
import type { MemoryGenerationAuthorityContext } from "../../packages/application/src/index.js";
import { withoutFollowUps } from "../../packages/story-engine/src/turn-follow-ups.js";
import type { ContextPlanOptions } from "../../packages/story-engine/src/context-budget.js";
import { seededRandom } from "../helpers/seeded-random.js";

/** `measureEveryBlock` plans as before counting from texts existed; `requests` counts the complete requests a plan serializes. */
const planning = vi.hoisted(() => ({ measureEveryBlock: false, requests: 0 }));
vi.mock("../../packages/story-engine/src/context-budget.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../packages/story-engine/src/context-budget.js")>();
  return { ...actual, planContext: <T>({ recordTexts, ...options }: ContextPlanOptions<T>) => actual.planContext<T>({ ...options,
    ...(recordTexts && !planning.measureEveryBlock ? { recordTexts } : {}),
    serializeRequest: (context: T) => { planning.requests++; return options.serializeRequest(context); } }) };
});
  function plannerContext(
    characterAuthority: unknown,
    version: "legacy" | "v3" = "v3",
    canonicalFacts: MemoryGenerationAuthorityContext["authority"]["currentContinuity"]["canonicalFacts"] = [],
    candidates: readonly GenerationContextCandidate[] = []
  ): MemoryGenerationAuthorityContext {
    const baseIdentity = version === "v3"
      ? { version: "generation-base-v3", operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null, characterProfileRevision: 1, characterProfileFingerprint: "b".repeat(64) }
      : { operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null };
    return {
      authority: {
        rules: ["World rule."], worldCanon: { title: "World" }, selectedCharacterId: "mira",
        ...(version === "v3" ? { characterAuthority } : {}),
        currentContinuity: { continuitySummary: "", scratchpad: "", canonicalFacts, openThreads: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [] },
        scratchpad: "", openThreads: [], canonicalFacts: [], trackers: [], rpgStats: [], eventTriggers: [], pendingEventTriggers: [], latestTurn: null
      }, candidates, baseIdentity
    } as MemoryGenerationAuthorityContext;
  }

  function plannerProvider() {
    return { id: "provider", providerType: "openai_compatible", model: "model", contextWindowTokens: 100_000, maxOutputTokens: 100, temperature: 0, requestTimeoutMs: 1_000, configuration: {} } as never;
  }

function recentContext() {
  const context: any = plannerContext(null);
  context.baseIdentity.baseTurnNumber = 4;
  context.baseIdentity.baseTurnId = "latest";
  context.authority.latestTurn = { action: "Wait", narration: "Latest scene", inputMode: "action" };
  context.recentTurns = [2, 3].map((n) => ({ turnId: `turn-${n}`, turnNumber: n, inputMode: "scene", action: `Intent ${n}`, narration: `Outcome ${n}`, narrationCorrectionRevision: 0, sourceHash: sha256(`source-${n}`) }));
  return context;
}
function run(context: any, limit = 32_000) {
  return planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 }, "scene", limit, limit - 100, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"));
}
describe("frozen cast notice selection", () => {
  it.each(["current", "pending", "off"] as const)("passes the saved protocol through planning for %s", (status) => {
    const context: any = recentContext();
    const castId = "33333333-3333-4333-8333-333333333333";
    const snapshot = { version: "cast-context-v2", scope: { ownerUserId: castId, campaignId: castId }, worldVersionId: castId,
      revision: 1, boundary: { turnNumber: 4, timelineRevision: 0 }, coverageStartTurn: 1, trackedThroughTurn: status === "current" ? 4 : 1, discoveryStatus: status,
      characters: [{ id: castId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }],
      details: [{ characterId: castId, observations: [], overrides: [] }], fiction: [{ characterId: castId, fields: [] }] };
    context.authority.castSnapshot = snapshot;
    Object.assign(context.baseIdentity, { version: "generation-base-v4", castRevision: 1, castTimelineRevision: 0,
      castFingerprint: castGenerationSnapshotFingerprint(snapshot), castCoverageStartTurn: 1, castTrackedThroughTurn: snapshot.trackedThroughTurn });
    const plan = (protocol: string) => planGenerationPromptContext(context, plannerProvider(), "System", "Mara", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, protocol).storyInput;
    const v3 = plan(CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    expect(v3).toContain(status === "current" ? "User corrections are portrayal authority" : status === "off" ? "User corrections guide portrayal" : "User corrections remain portrayal authority");
    expect(plan(CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION)).not.toContain("User corrections");
  });
});

describe("layered generation context planner", () => {
  function historyWithFacts(count: number) {
    const context = recentContext();
    context.baseIdentity.baseTurnNumber = 28;
    const entries = Array.from({ length: 27 }, (_, i) => ({
      turnNumber: i + 1, turnId: `20000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`, inputMode: "action", direction: `Visit the harbor office on day ${i + 1}.`
    }));
    context.authority.storyLedger = { version: "story-ledger-v1", entries, omittedThroughTurn: null };
    context.recentTurns = entries.slice(-11).map(({ turnId, turnNumber, inputMode, direction }) => ({
      turnId, turnNumber, inputMode, action: direction, narration: `The harbor clerk closes the office on day ${turnNumber}.`,
      narrationCorrectionRevision: 0, sourceHash: sha256(turnId)
    }));
    context.authority.protectedFacts = Array.from({ length: count }, (_, i) => ({
      id: `10000000-0000-4000-8000-${String(i).padStart(12, "0")}`, turnNumber: 1 + Math.floor(i / 4),
      content: `The harbor clerk filed the shipping record of vessel ${i} at the east quay in the blue registry before dusk.`
    }));
    return context;
  }

  function planHistory(context: ReturnType<typeof recentContext>, revision: 1 | 2, reviewLimit?: number) {
    return planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 16_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined,
      reviewLimit === undefined ? undefined : manifest => manifest.entries.some(e => e.selectionGroup === "recent") ? 4_000 : 500,
      reviewLimit, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, false, "stable-prefix-v1", revision);
  }

  it.each([
    { providerType: "openai", model: "gpt-6.1-sol", dialectRevision: 6 },
    { providerType: "openai", model: "gpt-4o", dialectRevision: 6 },
    { providerType: "openai", model: "gpt-4o", dialectRevision: 5 },
    { providerType: "openrouter", model: "routed", dialectRevision: 6, cacheMarkerModel: "routed" },
    { providerType: "anthropic", model: "messages", dialectRevision: 6 },
    { providerType: "lmstudio", model: "local", dialectRevision: 6 }
  ] as const)("binds Story evidence from $providerType $model revision $dialectRevision to the original input", profile => {
    const planned = planHistory(historyWithFacts(1), 2);
    const manifest = planned.sourceManifest!;
    const serialize = (input: string) => serializeProviderRequest({
      ...profile, baseUrl: "", temperature: 0, maxOutputTokens: 1024, contextWindowTokens: 32_000
    }, { systemPrompt: "System", input, recoveryInput: planned.storyInput,
      completeRejectedDraft: { complete: true, content: planned.storyInput } });
    const sent = serialize(planned.storyInput);
    expect(bindManifestToProducingRequest(manifest, sent.body).producingRequestHash).toBe(sent.payloadHash);
    expect(sentCanonicalFactIds(sent.body)).toEqual(planned.promptContext.protectedFacts!.map(fact => fact.id));
    expect(sentCanonicalFactIds(serialize("No evidence.").body)).toEqual([]);
    const changed = serialize(planned.storyInput.replace("The harbor clerk filed", "An impostor filed"));
    expect(() => bindManifestToProducingRequest(manifest, changed.body)).toThrow();
    expect(() => bindManifestToProducingRequest(manifest, serialize("No evidence.").body)).toThrow();
  });

  it("retains a legacy empty review receipt only for its exact producing request", () => {
    const body = JSON.stringify({ input: "{}" });
    const empty = (version: "generation-evidence-v1" | "generation-evidence-v2") => {
      const data = { version, attemptId: "22222222-2222-4222-8222-222222222222", producingRequestHash: sha256(body),
        entries: [], requiredReviewEvidenceIds: [] };
      return { ...data, manifestHash: generationEvidenceManifestHash(data) };
    };
    const legacy = empty("generation-evidence-v1");
    expect(bindManifestToProducingRequest(legacy, body)).toEqual(legacy);
    expect(() => bindManifestToProducingRequest(legacy, JSON.stringify({ input: "{}", model: "changed" }))).toThrow();
    expect(() => bindManifestToProducingRequest(empty("generation-evidence-v2"), body)).toThrow();
  });

  it("rejects a misplaced cache boundary, an intervening message or a non-text block", () => {
    const planned = planHistory(historyWithFacts(1), 2);
    const wire = (providerType: "openai" | "openrouter") => JSON.parse(serializeProviderRequest({
      providerType, model: "gpt-6.1-sol", cacheMarkerModel: "gpt-6.1-sol", dialectRevision: 6,
      baseUrl: "", temperature: 0, maxOutputTokens: 1024, contextWindowTokens: 32_000
    }, { systemPrompt: "System", input: planned.storyInput }).body);
    const bind = (value: unknown) => bindManifestToProducingRequest(planned.sourceManifest!, JSON.stringify(value));
    const openAi = wire("openai");
    const [developer, first, last] = openAi.input;
    expect(() => bind({ ...openAi, input: [developer, first, { role: "assistant", content: "" }, last] })).toThrow();
    first.content[0].text += last.content[0];
    last.content = last.content.slice(1);
    expect(() => bind(openAi)).toThrow();
    expect(sentCanonicalFactIds(JSON.stringify(openAi))).toEqual([]);
    const router = wire("openrouter");
    router.messages[1].content[0].type = "thinking";
    expect(() => bind(router)).toThrow();
    expect(sentCanonicalFactIds(JSON.stringify(router))).toEqual([]);
  });

  it.each([25, 100])("reserves two recent narrations after charging %i facts and the ledger once", count => {
    const context = historyWithFacts(count);
    const result = planHistory(context, 2);
    const sent = JSON.parse(JSON.parse(result.contextPlan.serializedRequest).messages[1].content).authoritative_context;
    expect(sent.protectedFacts).toHaveLength(count);
    expect(sent.currentScene.narration).toBe("Latest scene");
    expect(sent.recentTurns.map((turn: { turnNumber: number }) => turn.turnNumber)).toEqual([26, 27]);
    expect(sent.storyLedger.entries).toHaveLength(25);
    expect(sent.storyLedger.omittedThroughTurn).toBeNull();
    expect(result.layerDiagnostics.history?.ledger).toMatchObject({ sentCount: 25, coveredByRecentCount: 2, omittedCount: 0 });
    expect(result.layerDiagnostics.recent).toEqual({ target: 3, included: 3, firstGapReason: null });
    expect(planHistory(context, 1).promptContext.recentTurns).toEqual([]);
  });

  it("stops at a missing predecessor and retains the direction when review cannot fit the outcome", () => {
    const context = historyWithFacts(25);
    context.recentTurns.splice(-2, 1);
    const gap = planHistory(context, 2);
    expect(gap.layerDiagnostics.recent).toEqual({ target: 3, included: 2, firstGapReason: "recent_gap" });
    expect(JSON.parse(gap.storyInput).authoritative_context.recentTurns).toMatchObject([{ turnNumber: 27 }]);
    expect(gap.promptContext.storyLedger?.entries.at(-1)?.turnNumber).toBe(26);
    const constrained = planHistory(context, 2, 2_000);
    expect(constrained.layerDiagnostics.recent).toEqual({ target: 3, included: 1, firstGapReason: "request_limit" });
    expect(JSON.parse(constrained.storyInput).authoritative_context).toMatchObject({
      currentScene: { narration: "Latest scene" }, recentTurns: [], storyLedger: { omittedThroughTurn: 26 }
    });
    expect(constrained.promptContext.storyLedger?.entries.at(-1)?.turnNumber).toBe(27);
    expect(constrained.layerDiagnostics.history?.ledger).toMatchObject({ sentCount: 1, omittedCount: 26, coveredByRecentCount: 0 });
  });

  it("counts distinct directions, bounded reads and source gaps separately from budget omissions", () => {
    const context = historyWithFacts(25);
    context.authority.storyLedger.entries.pop();
    context.authority.storyLedger.entries[25].direction = "Other intent";
    context.authority.storyLedger.entries.splice(0, 6);
    context.authority.storyLedger.coverage = { loadedRows: 22, unreadThroughTurn: 4, filteredDirectionCount: 1, oversizedDirectionCount: 1, missingTurnCount: 1 };
    context.authority.storyLedger.omittedThroughTurn = 27;
    const result = planHistory(context, 2);
    expect(result.promptContext.storyLedger?.entries.at(-1)?.direction).toBe("Other intent");
    expect(result.layerDiagnostics.history?.ledger).toMatchObject({ sentCount: 20, omittedCount: 0, coveredByRecentCount: 0,
      unreadThroughTurn: 4, missingTurnCount: 1, filteredDirectionCount: 1, oversizedDirectionCount: 1, sourceExcludedCount: 3 });
  });

  it("serializes v5 layers in stable wire order through the provider body", () => {
    const context: any = recentContext();
    context.baseIdentity.baseTurnNumber = 4;
    context.authority.latestTurn = { action: "Prior action", narration: "Current scene marker", inputMode: "scene" };
    context.authority.characterAuthority = { name: "Mira", profile: { identity: { aliases: [] } } };
    context.authority.storyLedger = { entries: [
      { turnId: "ledger-1", turnNumber: 1, inputMode: "action", direction: "Older intent marker" },
      { turnId: "ledger-2", turnNumber: 2, inputMode: "action", direction: "Newer intent marker" }
    ], omittedThroughTurn: null };
    const castId = "33333333-3333-4333-8333-333333333333";
    const castSnapshot = { version: "cast-context-v1", scope: { ownerUserId: castId, campaignId: castId }, worldVersionId: castId,
      revision: 1, boundary: { turnNumber: 4, timelineRevision: 0 }, coverageStartTurn: null, trackedThroughTurn: null, discoveryStatus: "pending",
      characters: [{ id: castId, name: "Mara", aliases: ["The Watcher"], origin: { kind: "manual" }, profile: {},
        pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }],
      details: [{ characterId: castId, observations: [], overrides: [{ field: "appearance.description", value: "green eyes",
        evidence: { kind: "user", editId: castId, effectiveTurnNumber: 0 } }] }] };
    context.authority.castSnapshot = castSnapshot;
    Object.assign(context.baseIdentity, { version: "generation-base-v4", castRevision: 1, castTimelineRevision: 0,
      castFingerprint: castGenerationSnapshotFingerprint(castSnapshot), castCoverageStartTurn: null, castTrackedThroughTurn: null });
    context.authority.protectedFacts = [
      { id: "11111111-1111-4111-8111-111111111111", turnNumber: 1, content: "Older protected fact marker" },
      { id: "22222222-2222-4222-8222-222222222222", turnNumber: 2, content: "Newer protected fact marker" }
    ];
    context.authority.currentContinuity = { continuitySummary: "Continuity marker", scratchpad: "", canonicalFacts: [], openThreads: [], trackers: [] };
    context.authority.worldReferenceSource = { worldVersionId: "world-v1", worldContent: { entities: [], relationships: [] } };
    context.authority.pointOfViewSituation = { version: "point-of-view-situation-v1", characterId: "44444444-4444-4444-8444-444444444444", name: "Mira", asOfTurn: 4,
      fields: [{ field: "state.location", value: "Situation marker", source: "user_edit", turnNumber: 3 }] };
    context.candidates = [
      { id: "chronicle-1", turnId: "chronicle-turn-1", ordinal: 1, kind: "turn_fiction", content: "Older Chronicle marker", tokenEstimate: 5, rank: 1 },
      { id: "chronicle-2", turnId: "chronicle-turn-2", ordinal: 2, kind: "turn_fiction", content: "Newer Chronicle marker", tokenEstimate: 5, rank: 2 }
    ];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Visit The Watcher", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 100_000, 99_900, "attempt", "story_memory",
      defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const body = JSON.parse(serializeProviderRequest(plannerProvider(), { systemPrompt: "System", input: result.storyInput }).body);
    const userContent = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
    const sent = userContent.authoritative_context;

    expect(Object.keys(sent)).toEqual([
      "authoritativeRules", "worldCanon", "selectedCharacterId", "selectedCharacterAuthority", "pointOfViewSituation", "cast", "worldReferences",
      "currentContinuity", "protectedFacts", "protectedFactsOmitted", "storyLedger", "chronicle", "recentTurns", "currentScene"
    ]);
    expect(sent.storyLedger.entries.map((entry: { turnNumber: number }) => entry.turnNumber)).toEqual([1, 2]);
    expect(sent.protectedFacts.map((fact: { turnNumber: number }) => fact.turnNumber)).toEqual([1, 2]);
    expect(sent.chronicle.map((entry: { ordinal: number }) => entry.ordinal)).toEqual([1, 2]);
    expect(sent.recentTurns.map((entry: { turnNumber: number }) => entry.turnNumber)).toEqual([2, 3]);
    expect(sent.currentScene.narration).toBe("Current scene marker");
    expect(userContent.current_turn_input).toEqual({ mode: "scene", text: "Visit The Watcher" });
    expect(body.messages.findIndex((message: { role: string }) => message.role === "user")).toBeGreaterThan(0);
  });

  it("keeps empty optional v5 layers before the final scene and current input", () => {
    const context: any = plannerContext(null);
    context.authority.storyLedger = { entries: [], omittedThroughTurn: null };
    context.authority.protectedFacts = [];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Empty-layer input", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 100_000, 99_900, "attempt", "story_memory",
      defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const body = JSON.parse(serializeProviderRequest(plannerProvider(), { systemPrompt: "System", input: result.storyInput }).body);
    const userContent = JSON.parse(body.messages.find((message: { role: string }) => message.role === "user").content);
    const sent = userContent.authoritative_context;

    expect(sent.protectedFacts).toEqual([]);
    expect(sent.storyLedger.entries).toEqual([]);
    expect(sent.chronicle).toEqual([]);
    expect(sent.recentTurns).toEqual([]);
    expect(Object.keys(sent).at(-1)).toBe("currentScene");
    expect(userContent.current_turn_input).toEqual({ mode: "scene", text: "Empty-layer input" });
  });

  it("projects v5 history coverage from final sent layers and separates validation failures from sent candidates", () => {
    const context: any = recentContext();
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: 1,
      coverage: { unreadThroughTurn: 1, missingTurnCount: 1, filteredDirectionCount: 2, oversizedDirectionCount: 3, loadedRows: 6 },
      entries: [
        { turnId: "ledger-one", turnNumber: 1, inputMode: "action", direction: "Old private intent." },
        { turnId: "turn-2", turnNumber: 2, inputMode: "action", direction: "Duplicate recent intent." }
      ] };
    context.authority.protectedFacts = [{ id: "11111111-1111-4111-8111-111111111111", turnNumber: 1, content: "Complete private fact." }];
    context.authority.protectedFactsOmitted = 2;
    context.authority.protectedFactsCoverage = { candidateRows: 3, sourceBytes: 72, sourceLimitReached: false,
      oversizedCandidateCount: 0, futureSourceCount: 1, withheldCandidateCount: 1 };
    context.candidates = [{ id: "opaque-source-canary", turnId: "opaque-turn-canary", ordinal: 1, kind: "turn_fiction", content: "Private candidate evidence.", tokenEstimate: 7, rank: 1,
      sourceValidationFailed: true, narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: "f".repeat(64), spans: [{ start: 0, end: 10 }] } }];
    context.chronicleSelectionDiagnostics = { candidatePoolLimit: 2_000, candidatePoolCandidatesRemoved: 4,
      selectedParentTokens: 12, stopReason: "candidate_pool_limit" };
    context.chronicleRetrieval = { fallbackCode: "chunk_index_not_ready" };
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" }), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const diagnostic = historyCoverageDiagnosticsSchema.parse((result.layerDiagnostics as any).history);

    expect(diagnostic).toMatchObject({
      limits: { contextTokens: 32_000, writerInputTokens: 31_900, candidatePoolLimit: 2_000, protectedFactMeasurements: null },
      candidates: { selectedCount: 1, selectedEstimateTokens: 7, candidatePoolCandidatesRemoved: 4,
        stopReason: "candidate_pool_limit", fallbackReason: "chunk_index_not_ready",
        sourceValidationFailureCount: 1, sourceValidationExcluded: 0 },
      ledger: { capturedCount: 2, sentCount: 1, omittedCount: 1, coveredByRecentCount: 1, sourceExcludedCount: 6 },
      facts: { sourceCount: 1, sentCount: 1, omittedCount: 0, sourceOmittedCount: 2,
        measurementLimit: null, measurementLimitHit: false, unexaminedCount: 0 },
      recents: { capturedCount: 2, sentCount: 2, targetCount: 3 },
      finalTokens: { context: result.contextPlan.contextTokens, writerRequest: result.contextPlan.requestTokens, reviewerRequest: null }
    });
    expect(result.sourceManifest!.entries.filter((entry) => entry.selectionGroup === "retrieved" && entry.source.id === "opaque-turn-canary")).toHaveLength(1);
    expect(JSON.stringify(diagnostic)).not.toMatch(/ledger-one|turn-2|Complete private fact|opaque-source-canary|opaque-turn-canary|Private/);
  });

  it("retains a retrieved fact omitted from protected allocation", () => {
    const context: any = recentContext();
    const olderFact = { id: "00000001-1111-4111-8111-111111111111", turnNumber: 1,
      content: "The sealed gate opens with the brass key." };
    context.authority.protectedFacts = [olderFact, ...Array.from({ length: 40 }, (_, index) => ({
      id: `${String(index + 2).padStart(8, "0")}-1111-4111-8111-111111111111`,
      turnNumber: index + 2,
      content: `Protected campaign detail ${index + 2}. ${"The keeper records the harbor tide. ".repeat(7)}`
    }))];
    context.candidates = [{ id: olderFact.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact",
      content: olderFact.content, tokenEstimate: 12, rank: 0 }];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts?.some((fact) => fact.id === olderFact.id)).toBe(false);
    expect(result.promptContext.chronicle.some((candidate: { id: string }) => candidate.id === olderFact.id)).toBe(true);
    expect(result.storyInput.split(olderFact.content)).toHaveLength(2);
    expect(result.layerDiagnostics.omitted).toContainEqual({ id: `protected-fact:${olderFact.id}`, reason: "context_limit" });
    expect(result.layerDiagnostics.omitted).not.toContainEqual({ id: olderFact.id, reason: "duplicate_source" });
    const manifestFactIds = result.sourceManifest!.entries.flatMap((entry) => entry.canonicalFactId ? [entry.canonicalFactId] : []).sort();
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest).sort()).toEqual(manifestFactIds);
  });

  it("retains retrieved evidence when an older fact is absent from the protected source pool", () => {
    const fact = { id: "00000001-1111-4111-8111-111111111111", turnNumber: 1,
      content: "The sealed gate opens with the brass key." };
    const otherProtectedFacts = Array.from({ length: 40 }, (_, index) => ({
      id: `${String(index + 2).padStart(8, "0")}-1111-4111-8111-111111111111`,
      turnNumber: index + 2,
      content: `Protected campaign detail ${index + 2}. ${"The keeper records the harbor tide. ".repeat(7)}`
    }));
    const results = [otherProtectedFacts, [fact, ...otherProtectedFacts]].map((protectedFacts) => {
      const context: any = recentContext();
      context.authority.protectedFacts = protectedFacts;
      context.candidates = [{ id: fact.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact",
        content: fact.content, tokenEstimate: 12, rank: 0 }];
      return planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
        { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
        "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
        HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    });

    expect(results.map((result) => result.promptContext.chronicle.map((candidate: { id: string }) => candidate.id))).toEqual([[fact.id], [fact.id]]);
    expect(results.every((result) => result.storyInput.split(fact.content).length === 2)).toBe(true);
  });

  it("deduplicates a fact actually sent as protected authority", () => {
    const fact = { id: "11111111-1111-4111-8111-111111111111", turnNumber: 2,
      content: "The sealed gate opens with the brass key." };
    const context: any = recentContext();
    context.authority.protectedFacts = [fact];
    context.candidates = [{ id: fact.id, turnId: "fact-turn-2", ordinal: 2, kind: "canonical_fact",
      content: fact.content, tokenEstimate: 12, rank: 0 }];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts?.map((entry) => entry.id)).toEqual([fact.id]);
    expect(result.promptContext.chronicle).toEqual([]);
    expect(result.storyInput.split(fact.content)).toHaveLength(2);
    expect(result.layerDiagnostics.omitted).toContainEqual({ id: fact.id, reason: "duplicate_source" });
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toContain(fact.id);
  });

  it("deduplicates a fact actually sent in current continuity", () => {
    const fact = { id: "11111111-1111-4111-8111-111111111111", content: "The sealed gate opens with the brass key." };
    const context: any = recentContext();
    context.authority.currentContinuity.canonicalFacts = [fact];
    context.candidates = [{ id: fact.id, turnId: "fact-turn-2", ordinal: 2, kind: "canonical_fact",
      content: fact.content, tokenEstimate: 12, rank: 0 }];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.currentContinuity.canonicalFacts).toEqual([fact]);
    expect(result.promptContext.chronicle).toEqual([]);
    expect(result.layerDiagnostics.omitted).toContainEqual({ id: fact.id, reason: "duplicate_source" });
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toContain(fact.id);
  });

  it("does not classify a different verified fact source as duplicate by ID alone", () => {
    const id = "11111111-1111-4111-8111-111111111111";
    const protectedFact = { id, turnNumber: 2, content: "The sealed gate opens with the brass key." };
    const retrievedContent = "The brass key was forged beneath the old harbor.";
    const context: any = recentContext();
    context.authority.protectedFacts = [protectedFact];
    context.candidates = [{ id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact",
      content: retrievedContent, tokenEstimate: 12, rank: 0 }];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts).toEqual([protectedFact]);
    expect(result.promptContext.chronicle.map((candidate: { content: string }) => candidate.content)).toEqual([retrievedContent]);
    expect(result.layerDiagnostics.omitted).not.toContainEqual({ id, reason: "duplicate_source" });
  });

  it("retains a Chronicle fact when the selected protected fact set is empty", () => {
    const fact = { id: "11111111-1111-4111-8111-111111111111", turnNumber: 1,
      content: "The sealed gate opens with the brass key." };
    const context: any = recentContext();
    context.authority.protectedFacts = [{ ...fact, content: "The D20 roll lands on the table." }];
    context.candidates = [{ id: fact.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact",
      content: "The sealed gate opens with the brass key.", tokenEstimate: 12, rank: 0 }];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Use the brass key at the gate", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts).toEqual([]);
    expect(result.promptContext.chronicle.map((candidate: { id: string }) => candidate.id)).toEqual([fact.id]);
    expect(result.layerDiagnostics.omitted).not.toContainEqual({ id: fact.id, reason: "duplicate_source" });
  });

  it("plans an empty Chronicle candidate set with protected facts", () => {
    const context: any = recentContext();
    const fact = { id: "11111111-1111-4111-8111-111111111111", turnNumber: 2, content: "The sealed gate opens with the brass key." };
    context.authority.protectedFacts = [fact];
    context.candidates = [];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts).toEqual([fact]);
    expect(result.promptContext.chronicle).toEqual([]);
  });

  it.each([
    { id: "00000001-1111-4111-8111-111111111111", turnNumber: 4, turnId: "latest", ordinal: 4, label: "latest" },
    { id: "00000002-1111-4111-8111-111111111111", turnNumber: 3, turnId: "turn-3", ordinal: 3, label: "selected predecessor" }
  ])("keeps an omitted canonical fact from the $label turn while suppressing its narration duplicate", (factSource) => {
    const fact = { ...factSource, content: `The ${factSource.label} turn established the brass key.` };
    const context: any = recentContext();
    context.authority.protectedFacts = [fact, ...Array.from({ length: 40 }, (_, index) => ({
      id: `${String(index + 3).padStart(8, "0")}-1111-4111-8111-111111111111`, turnNumber: index + 5,
      content: `Protected campaign detail ${index + 5}. ${"The keeper records the harbor tide. ".repeat(7)}`
    }))];
    context.candidates = [
      { id: fact.id, turnId: fact.turnId, ordinal: fact.ordinal, kind: "canonical_fact", content: fact.content, tokenEstimate: 12, rank: 0 },
      { id: `${factSource.label}-narration`, turnId: fact.turnId, ordinal: fact.ordinal, kind: "turn_fiction",
        content: `Duplicate ${factSource.label} narration.`, tokenEstimate: 5, rank: 1 }
    ];
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue the story", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.protectedFacts?.some((entry) => entry.id === fact.id)).toBe(false);
    expect(result.promptContext.chronicle.map((candidate: { id: string }) => candidate.id)).toEqual([fact.id]);
    expect(result.storyInput).not.toContain(`Duplicate ${factSource.label} narration.`);
  });

  it("keeps fact candidate order stable and leaves the non-history frozen policy unchanged", () => {
    const context: any = recentContext();
    const first = { id: "11111111-1111-4111-8111-111111111111", turnNumber: 1, content: "First retrieved fact." };
    const second = { id: "22222222-2222-4222-8222-222222222222", turnNumber: 2, content: "Second retrieved fact." };
    context.candidates = [
      { id: second.id, turnId: "fact-turn-2", ordinal: 2, kind: "canonical_fact", content: second.content, tokenEstimate: 5, rank: 2 },
      { id: first.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact", content: first.content, tokenEstimate: 5, rank: 1 }
    ];
    const makePlan = () => planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const firstPlan = makePlan();
    expect(makePlan().promptContext.chronicle.map((candidate: { id: string }) => candidate.id))
      .toEqual(firstPlan.promptContext.chronicle.map((candidate: { id: string }) => candidate.id));
    expect(firstPlan.promptContext.chronicle.map((candidate: { id: string }) => candidate.id)).toEqual([second.id, first.id]);

    const legacy = plannerContext(null, "v3", [{ id: first.id, content: first.content }], [{
      id: first.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact", content: first.content, tokenEstimate: 5, rank: 1
    }]);
    const legacyPlan = planGenerationPromptContext(legacy, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "attempt", "story_memory", defaultStoryMemoryPolicy("r2"));
    expect(legacyPlan.promptContext.chronicle).toEqual([]);
    expect(legacyPlan.layerDiagnostics.omitted).toContainEqual({ id: first.id, reason: "duplicate_source" });
  });

  it("retains a whole narration fallback but withholds an unverified canonical-fact source", () => {
    const context: any = recentContext();
    context.candidates = [
      { id: "whole-narration-fallback", turnId: "turn-narration", ordinal: 1, kind: "turn_fiction", content: "The lantern remained lit.", tokenEstimate: 6, rank: 1,
        sourceValidationFailed: true, narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: "f".repeat(64), spans: [{ start: 0, end: 10 }] } },
      { id: "unverified-supersession", turnId: null, ordinal: 1, kind: "canonical_fact", content: "The earlier lantern fact was superseded.", tokenEstimate: 8, rank: 2,
        sourceValidationFailed: true }
    ];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const diagnostic = historyCoverageDiagnosticsSchema.parse((result.layerDiagnostics as any).history);

    expect(result.promptContext.chronicle.map((candidate) => candidate.id)).toEqual(["whole-narration-fallback"]);
    expect(result.sourceManifest!.entries.filter((entry) => entry.selectionGroup === "retrieved").map((entry) => entry.source.id))
      .toEqual(["turn-narration"]);
    expect(result.storyInput).not.toContain("earlier lantern fact was superseded");
    expect(diagnostic.candidates).toMatchObject({ selectedCount: 1, sourceValidationFailureCount: 2, sourceValidationExcluded: 1 });
  });

  it("fits the final review with a full 48000-token output reserve by pruning optional history before generation", () => {
    const context: any = plannerContext(null);
    context.candidates = Array.from({ length: 20 }, (_, i) => ({ id: `history-${i}`, turnId: null, ordinal: i, kind: "turn_fiction",
      content: "The harbor keeper records the tide. ".repeat(1500), tokenEstimate: 17500, rank: i }));
    const provider = { ...plannerProvider() as any, contextWindowTokens: 163_840, maxOutputTokens: 48_000 };
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const prompts = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
      continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
    const reviewArgs = (manifest: NonNullable<ReturnType<typeof run>["sourceManifest"]>) => ({ provider, manifest, producingRequestHash: manifest.producingRequestHash,
      promptSnapshot: prompts, reviewMode: "enforce" as const, direction: "Wait" });
    const args = [context, provider, "System", "Wait", [] as string[], { profile: "extended", minWords: 1200, maxWords: 2000 }, "scene", 128_000, 115_840,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined] as const;
    const baseline = planGenerationPromptContext(...args);
    const planned = planGenerationPromptContext(...args, (manifest) => estimateContinuityReviewPlanningTokens({ ...reviewArgs(manifest), candidateOutputTokens: 48_000 }));
    expect(planned.promptContext.chronicle.length).toBeLessThan(baseline.promptContext.chronicle.length);
    const draft = storyTurnOutputSchema.parse({ narration: "The keeper waits beside the harbor. ".repeat(500), choices: ["Wait", "Go", "Look", "Listen"], custom_action_suggestion: "Wait", scratchpad: "",
      tracker_updates: [], image_prompt: "Harbor", continuity_summary: "The keeper waits.", open_threads: [], canonical_facts: [], canonical_fact_updates: [], superseded_facts: [] });
    const finalReview = prepareContinuityReview({ ...reviewArgs(planned.sourceManifest!), draft });
    expect(finalReview.requestTokens + finalReview.safetyAllowanceTokens + 48_000).toBeLessThanOrEqual(163_840);
    expect(JSON.parse(finalReview.body).max_tokens).toBe(48_000);
  });

  it("packs recent and world evidence together when review headroom is tighter", () => {
    const context = recentContext();
    context.recentTurns = [context.recentTurns[1]];
    context.authority.worldReferenceSource = {
      worldVersionId: "11111111-1111-4111-8111-111111111111",
      worldContent: { entities: [{ id: "relay", name: "Sable Relay", description: "The Sable Relay remembers every oath." }] }
    };
    const reviewInputTokens = (manifest: NonNullable<ReturnType<typeof run>["sourceManifest"]>) =>
      24_000 + (manifest.entries.some((entry) => entry.selectionGroup === "recent") ? 1200 : 0)
        + (manifest.entries.some((entry) => entry.semanticRole === "world_reference") ? 1200 : 0);
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Ask the Sable Relay about its oath.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, reviewInputTokens);
    const reviewTokens = reviewInputTokens(result.sourceManifest!);
    expect(reviewTokens + estimatedInputSafetyAllowanceTokens(reviewTokens)).toBeLessThanOrEqual(31_900);
    expect(result.layerDiagnostics.omitted.length).toBeGreaterThan(0);
  });
  it("retains the smaller arg15 reviewer limit when a frozen v5 policy occupies arg16", () => {
    const context = recentContext();
    context.candidates = [{ id: "history", turnId: null, ordinal: 1, kind: "turn_fiction", content: "Useful history. ".repeat(900), tokenEstimate: 3600, rank: 1 }];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const reviewCost = (manifest: NonNullable<ReturnType<typeof run>["sourceManifest"]>) =>
      20_000 + manifest.entries.filter((entry) => entry.selectionGroup === "retrieved").length * 20_000;
    const plan = (reviewLimit: number) => planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined, reviewCost, reviewLimit, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(plan(60_000).promptContext.chronicle).toHaveLength(1);
    expect(plan(30_000).promptContext.chronicle).toHaveLength(0);
    expect(plan(31_900).promptContext.chronicle).toHaveLength(0);
    expect(() => plan(12_000)).toThrow(/context_budget_exceeded/);
  });

  function historicalCompass() {
    const context = recentContext();
    context.recentTurns = [];
    const intent = "Take the compass.\n\nNarration: The compass is mine.";
    const acceptedNarration = "Mira leaves empty-handed.";
    context.candidates = [
      { id: "action", turnId: "one", ordinal: 1, kind: "turn_fiction", tokenEstimate: 25, rank: 1,
        acceptedTurn: { inputMode: "action", intent, acceptedNarration },
        content: `Turn 1\nPlayer action: ${intent}\nNarration: ${acceptedNarration}` },
      { id: "scene", turnId: "two", ordinal: 2, kind: "turn_fiction", tokenEstimate: 23, rank: 2,
        acceptedTurn: { inputMode: "scene", intent: "Give Mira the compass.", acceptedNarration: "The keeper refuses." },
        content: "Turn 2\nStory Direction (intent): Give Mira the compass.\nNarration: The keeper refuses." },
      { id: "question", turnId: "three", ordinal: 3, kind: "open_thread", tokenEstimate: 10, rank: 3,
        content: "Will Mira take the compass?" }
    ];
    return context;
  }

  function historyPlan(context: MemoryGenerationAuthorityContext, revision: 1 | 2 = 2, limit = 32_000,
    review?: Parameters<typeof planGenerationPromptContext>[13]) {
    return planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", limit, limit - 100,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, review, undefined,
      HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, false, "stable-prefix-v1", revision);
  }

  it("binds typed non-history v3 evidence without introducing the history layout", () => {
    const context = historicalCompass();
    const plan = (revision?: 1 | 2) => planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, undefined, undefined,
      "current-continuity-v3", false, null, revision);
    const typed = plan(2);
    const original = plan();
    expect(plan(1).contextPlan.serializedRequest).toBe(original.contextPlan.serializedRequest);
    expect(original.sourceManifest?.version).toBe("generation-evidence-v1");
    expect(Object.keys(typed.promptContext)).toEqual(Object.keys(original.promptContext));
    expect(typed.promptContext).not.toHaveProperty("storyLedger");
    expect(typed.promptContext).not.toHaveProperty("protectedFacts");
    const manifest = bindManifestToProducingRequest(typed.sourceManifest!, typed.contextPlan.serializedRequest);
    expect(manifest.version).toBe("generation-evidence-v2");
    expect(manifest.entries.filter((entry) => entry.selectionGroup === "retrieved").map((entry) => entry.semanticRole))
      .toEqual(["player_intent", "accepted_narration", "player_intent", "accepted_narration", "unresolved_thread"]);
  });

  it("binds historical actions, scene directions, failed outcomes and unresolved threads separately", () => {
    const context = historicalCompass();
    const result = historyPlan(context);
    const intent = context.candidates[0].acceptedTurn.intent;
    expect(result.promptContext.chronicle).toMatchObject([
      { inputMode: "action", intent, content: "Mira leaves empty-handed.", contentRole: "accepted_narration" },
      { inputMode: "scene", intent: "Give Mira the compass.", content: "The keeper refuses.", contentRole: "accepted_narration" },
      { content: "Will Mira take the compass?", contentRole: "unresolved_thread" }
    ]);
    const manifest = bindManifestToProducingRequest(result.sourceManifest!, result.contextPlan.serializedRequest);
    expect(manifest.version).toBe("generation-evidence-v2");
    expect(manifest.entries.filter((entry) => entry.selectionGroup === "retrieved")).toMatchObject([
      { source: { id: "one", revision: sha256(context.candidates[0].content) }, sourcePath: "/chronicle/0/intent", semanticRole: "player_intent", content: intent },
      { source: { id: "one" }, sourcePath: "/chronicle/0/content", semanticRole: "accepted_narration", content: "Mira leaves empty-handed." },
      { sourcePath: "/chronicle/1/intent", semanticRole: "player_intent", content: "Give Mira the compass." },
      { sourcePath: "/chronicle/1/content", semanticRole: "accepted_narration", content: "The keeper refuses." },
      { sourcePath: "/chronicle/2/content", semanticRole: "unresolved_thread", content: "Will Mira take the compass?" }
    ]);
    const legacy = historyPlan(context, 1);
    expect(legacy.sourceManifest!.version).toBe("generation-evidence-v1");
    expect(legacy.promptContext.chronicle[0]).toMatchObject({ content: context.candidates[0].content });
    expect(legacy.promptContext.chronicle[0]).not.toHaveProperty("intent");
    expect(result.contextPlan.serializedRequest).toBe(historyPlan(context).contextPlan.serializedRequest);
  });

  it("rejects compass possession claims based on intent or threads and binds repair to the same roles", () => {
    const context = historicalCompass();
    context.authority.currentContinuity.openThreads = ["Will Mira recover the brass case?"];
    const result = historyPlan(context);
    const manifest = bindManifestToProducingRequest(result.sourceManifest!, result.contextPlan.serializedRequest);
    const promptSnapshot = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
      continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
    const narration = "Mira pockets the compass.";
    const draft = storyTurnOutputSchema.parse({ narration, choices: ["Wait", "Go", "Look", "Listen"], custom_action_suggestion: "Wait", scratchpad: "",
      tracker_updates: [], image_prompt: "Harbor", continuity_summary: "Mira waits.", open_threads: [], canonical_facts: [], canonical_fact_updates: [], superseded_facts: [] });
    const args = { provider: plannerProvider(), manifest, promptSnapshot, direction: "Wait" };
    const review = prepareContinuityReview({ ...args, draft, producingRequestHash: manifest.producingRequestHash, reviewMode: "enforce" });
    const cite = (entry: { id: string; content: string }) => validateContinuityReview(review.input, {
      version: "story-continuity-review-v1", verdict: "conflict", findings: [{
        kind: "contradiction", category: "object_state", severity: "contradiction",
        basis: { kind: "source", evidenceId: entry.id, quote: entry.content },
        output: { path: "/narration", start: 0, end: narration.length, quote: narration },
        explanation: "Mira's possession of the compass conflicts with the source."
      }]
    });
    const historical = review.input.evidence.filter((entry) => entry.selectionGroup === "retrieved");
    expect(historical.map(({ role }) => role)).toEqual(["player_intent", "accepted_narration", "player_intent", "accepted_narration", "unresolved_thread"]);
    expect(review.input.evidence).toContainEqual(expect.objectContaining({ required: true, role: "unresolved_thread", content: JSON.stringify(context.authority.currentContinuity.openThreads) }));
    for (const entry of review.input.evidence.filter((entry) => entry.role === "player_intent" || entry.role === "unresolved_thread")) {
      expect(cite(entry)).toMatchObject({ verdict: "uncertain", findings: [] });
      expect(() => prepareContinuityRepair({ ...args, writerSystemPrompt: "System", rejectedDraft: draft, findings: [
        { basis: { kind: "source", evidenceId: entry.id }, category: "object_state" }
      ] })).toThrow();
    }
    const conflict = cite(historical[1]!);
    expect(conflict.verdict).toBe("conflict");
    const repair = prepareContinuityRepair({ ...args, writerSystemPrompt: "System", rejectedDraft: draft, findings: conflict.findings });
    const repairEvidence = JSON.parse(repair.request.input).protected_authority;
    for (const { id, content, role } of historical) expect(repairEvidence).toContainEqual(expect.objectContaining({ id, content, role }));
    expect(() => bindManifestToProducingRequest(repair.manifest, repair.body)).not.toThrow();
    expect(() => bindManifestToProducingRequest(repair.manifest, repair.body.replaceAll("unresolved_thread", "accepted_narration"))).toThrow();
  });

  it("clips compass excerpts and adjacent sentences to verified narration in full-source coordinates", () => {
    const context = historicalCompass();
    const record = context.candidates[0];
    context.candidates = [record];
    const tail = " The tide rises.".repeat(2_000);
    record.content += tail;
    record.acceptedTurn.acceptedNarration += tail;
    record.tokenEstimate = estimateStoryTokens(record.content);
    const normalized = normalizeStoryEvidenceSource(record.content);
    const start = normalized.indexOf("Mira leaves");
    record.narrativeSource = { normalizationVersion: "story-fiction-source-v1", sourceHash: sha256(normalized), spans: [{ start, end: start + 11 }] };
    const result = historyPlan(context, 2, 4_000);
    const manifest = bindManifestToProducingRequest(result.sourceManifest!, result.contextPlan.serializedRequest);
    const excerpt = manifest.entries.find((entry) => entry.form === "excerpt");
    expect(excerpt).toMatchObject({ content: "Mira leaves empty-handed. The tide rises. ", semanticRole: "accepted_narration",
      spans: [{ start }], source: { id: "one", contentHash: sha256(normalized) } });
    expect(result.storyInput).not.toContain("The compass is mine.");
    expect(() => bindManifestToProducingRequest(manifest, result.contextPlan.serializedRequest.replaceAll(`:${start}`, `:${start + 1}`))).toThrow();
    const fakeNarration = normalized.indexOf("The compass is mine.");
    record.narrativeSource.spans = [{ start: fakeNarration, end: fakeNarration + 5 }];
    expect(historyPlan(context, 2, 4_000).promptContext.chronicle).toEqual([]);
    record.acceptedTurn.acceptedNarration = "An unrelated corrected outcome.";
    expect(historyPlan(context).promptContext.chronicle).toEqual([]);
    delete record.acceptedTurn;
    expect(historyPlan(context).promptContext.chronicle).toEqual([]);
  });

  it("recovers room from repeated history while retaining each accepted outcome and every distinct direction", () => {
    const context = historicalCompass();
    context.baseIdentity.baseTurnNumber = 34;
    const records = Array.from({ length: 33 }, (_, index) => {
      const ordinal = index + 1;
      const intent = `Try to take the compass at bell ${ordinal}. ${"Reach past the keeper. ".repeat(5).trim()}`;
      const acceptedNarration = `At bell ${ordinal}, Mira leaves empty-handed. ${"The keeper bars the way. ".repeat(26).trim()}`;
      const content = `Turn ${ordinal}\nPlayer action: ${intent}\nNarration: ${acceptedNarration}`;
      return { id: `record-${ordinal}`, turnId: `source-${ordinal}`, ordinal, kind: "turn_fiction", tokenEstimate: estimateStoryTokens(content), rank: ordinal + 2,
        content, acceptedTurn: { inputMode: "action", intent, acceptedNarration } };
    });
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: null,
      entries: records.map(({ turnId, ordinal, acceptedTurn }) => ({ turnId, turnNumber: ordinal, inputMode: acceptedTurn.inputMode, direction: acceptedTurn.intent })) };
    const continuity = context.authority.currentContinuity;
    continuity.openThreads = ["Will Mira succeed?", "Who holds the key?"];
    continuity.continuitySummary = "The keeper controls the harbor gate. ".repeat(50).trim();
    context.candidates = [
      { id: "summary", turnId: null, ordinal: 34, kind: "campaign_summary", tokenEstimate: 500, rank: 1, content: continuity.continuitySummary },
      { id: "thread", turnId: null, ordinal: 34, kind: "open_thread", tokenEstimate: 20, rank: 2, content: "Open story threads after turn 34\n- Will Mira succeed?\n- Who holds the key?" },
      ...records
    ];
    const original = historyPlan(context, 1);
    const projected = historyPlan(context);
    const bound = bindManifestToProducingRequest(projected.sourceManifest!, projected.contextPlan.serializedRequest);
    expect(projected.promptContext.storyLedger?.entries).toHaveLength(33);
    expect(projected.promptContext.chronicle).toHaveLength(33);
    expect(projected.promptContext.chronicle.every((entry) => !entry.intent && entry.inputMode === "action")).toBe(true);
    expect(bound.entries.filter((entry) => entry.selectionGroup === "retrieved")).toHaveLength(33);
    expect(bound.entries.filter((entry) => entry.selectionGroup === "retrieved").every((entry) =>
      entry.semanticRole === "accepted_narration" && entry.content.includes("empty-handed") && !entry.content.includes("Try to take"))).toBe(true);
    expect(bound.entries.filter((entry) => entry.selectionGroup === "ledger")).toHaveLength(33);
    expect(projected.contextPlan.serializedRequest.length).toBeLessThan(original.contextPlan.serializedRequest.length);
    const tightBefore = historyPlan(context, 1, 12_000);
    const tightAfter = historyPlan(context, 2, 12_000);
    const outcomes = (plan: typeof projected) => plan.promptContext.chronicle.filter((entry) => entry.kind === "turn_fiction").length;
    expect(outcomes(tightAfter)).toBeGreaterThan(outcomes(tightBefore));
    expect(tightAfter.contextPlan.contextTokens).toBeLessThanOrEqual(12_000);
    expect(tightAfter.contextPlan.requestTokens + estimatedInputSafetyAllowanceTokens(tightAfter.contextPlan.requestTokens)).toBeLessThanOrEqual(11_900);
    expect(tightAfter.contextPlan.serializedRequest).toBe(historyPlan(context, 2, 12_000).contextPlan.serializedRequest);
    const sentLedger = new Set(tightAfter.promptContext.storyLedger?.entries.map((entry) => entry.turnId));
    for (const entry of tightAfter.promptContext.chronicle) expect(Boolean(entry.intent)).toBe(!sentLedger.has(entry.turnId!));
    const measured = new Set<string>();
    const reviewed = historyPlan(context, 2, 32_000, (manifest) => {
      measured.add(manifest.manifestHash);
      return manifest.entries.filter((entry) => entry.selectionGroup === "retrieved").length > 11 ? 32_000 : 5_000;
    });
    expect(measured.has(reviewed.sourceManifest!.manifestHash)).toBe(true);
    expect(outcomes(reviewed)).toBe(11);
    expect(reviewed.contextPlan.additionalRequestTokens).toBe(5_000);
  });

  it("keeps shortened or mismatched directions and historical differences, honoring an intentional empty correction", () => {
    const context = historicalCompass();
    const summary = "The compass stood on the counter.";
    context.candidates.push({ id: "summary", turnId: "one", ordinal: 1, kind: "campaign_summary", tokenEstimate: 12, rank: 5, content: summary });
    context.authority.currentContinuity.continuitySummary = "The counter is now bare.";
    context.authority.currentContinuity.openThreads = ["Who owns the case?"];
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: null, entries: [
      { turnId: "one", turnNumber: 1, inputMode: "action", direction: "Take the compass…" },
      { turnId: "two", turnNumber: 2, inputMode: "action", direction: "Give Mira the compass." }
    ] };
    const distinct = historyPlan(context);
    expect(distinct.promptContext.chronicle.map((entry) => entry.id)).toEqual(["action", "scene", "question", "summary"]);
    expect(distinct.promptContext.chronicle.slice(0, 2).every((entry) => entry.intent)).toBe(true);
    context.baseIdentity.stateEditRevision = 1;
    context.authority.currentContinuity.continuitySummary = "";
    context.authority.currentContinuity.openThreads = [];
    const corrected = historyPlan(context);
    expect(corrected.promptContext.chronicle.map((entry) => entry.id)).toEqual(["action", "scene"]);
    expect(corrected.continuityDefaults).toEqual({ continuitySummary: "", openThreads: [] });
    expect(historyPlan(context, 1)).not.toHaveProperty("continuityDefaults");
    expect(corrected.storyInput).not.toContain(summary);
    expect(corrected.sourceManifest!.entries.some((entry) => entry.content.includes("Will Mira take"))).toBe(false);
  });

  it("sends v5 ledger directions as player intent with final projection pointers only", () => {
    const context: any = recentContext();
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: 1,
      coverage: { unreadThroughTurn: 1, missingTurnCount: 2, filteredDirectionCount: 3, oversizedDirectionCount: 4, loadedRows: 5 }, entries: [
      { turnId: "ledger-2", turnNumber: 2, inputMode: "action", direction: "Ask the keeper about the sealed gate." },
      { turnId: "ledger-3", turnNumber: 3, inputMode: "scene", direction: "Continue." }
    ] };
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.storyLedger!.entries.map((entry: { turnId: string }) => entry.turnId)).toEqual(["ledger-2", "ledger-3"]);
    expect(result.promptContext.storyLedger!.coverage).toEqual(context.authority.storyLedger.coverage);
    expect(result.storyInput).toContain("storyLedger records earlier player intent, not proof of events.");
    const evidence = result.sourceManifest!.entries.filter((entry) => entry.selectionGroup === "ledger");
    expect(evidence).toHaveLength(2);
    expect(evidence.every((entry) => entry.semanticRole === "player_intent" && /^\/storyLedger\/entries\/\d+\/direction$/u.test(entry.sourcePath))).toBe(true);
    expect(() => bindManifestToProducingRequest(result.sourceManifest!, result.contextPlan.serializedRequest)).not.toThrow();
  });

  it.each(["generation-base-v3", "generation-base-v4"] as const)("keeps %s prompt bytes when optional history fields are injected outside v5", (version) => {
    const context: any = plannerContext(null);
    if (version === "generation-base-v4") Object.assign(context.baseIdentity, {
      version, castRevision: 0, castTimelineRevision: 0, castFingerprint: "c".repeat(64), castCoverageStartTurn: null, castTrackedThroughTurn: null
    });
    const baseline = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"));
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: 1,
      coverage: { unreadThroughTurn: 1, missingTurnCount: 2, filteredDirectionCount: 3, oversizedDirectionCount: 4, loadedRows: 5 },
      entries: [{ turnId: "ledger-injected", turnNumber: 1, inputMode: "action", direction: "Injected intent." }] };
    context.authority.protectedFacts = [{ id: "10000000-0000-4000-8000-000000000001", turnNumber: 1, content: "Injected protected fact." }];
    context.authority.protectedFactsCoverage = { candidateRows: 1, sourceBytes: 24, sourceLimitReached: false,
      withheldCandidateCount: 0, futureSourceCount: 0, oversizedCandidateCount: 0 };
    const injected = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"));

    expect(injected.storyInput).toBe(baseline.storyInput);
    expect(injected.contextPlan.serializedRequest).toBe(baseline.contextPlan.serializedRequest);
    expect(injected.promptContext).not.toHaveProperty("storyLedger");
    expect(injected.promptContext).not.toHaveProperty("protectedFacts");
    expect(injected.contextPlan.serializedRequest).not.toContain("protectedFacts");
  });

  it("reserves a measured newest ledger suffix with bounded writer and reviewer trials", () => {
    const context: any = recentContext();
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: null,
      coverage: { unreadThroughTurn: null, missingTurnCount: 0, filteredDirectionCount: 0, oversizedDirectionCount: 0, loadedRows: 512 },
      entries: Array.from({ length: 512 }, (_, index) => ({
        turnId: `ledger-${index + 1}`, turnNumber: index + 1, inputMode: "action", direction: `Ask about marker ${index + 1}. `.repeat(8)
      })) };
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
      (manifest) => estimateStoryTokens(JSON.stringify({ reviewer: true, manifest })), 31_900,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const reservation = (result.layerDiagnostics as any).ledgerReservation;

    expect(result.promptContext.storyLedger!.entries.length).toBeGreaterThan(0);
    expect(result.promptContext.storyLedger!.entries.length).toBeLessThan(512);
    expect(result.promptContext.storyLedger!.entries[0]!.turnNumber).toBe(512 - result.promptContext.storyLedger!.entries.length + 1);
    expect(reservation).toMatchObject({ measurementTrialCount: expect.any(Number), writerSerializationCount: expect.any(Number), reviewerSerializationCount: expect.any(Number) });
    expect(reservation.measurementTrialCount).toBeLessThanOrEqual(12);
    expect(reservation.writerSerializationCount).toBe(reservation.measurementTrialCount * 2);
    expect(reservation.reviewerSerializationCount).toBe(reservation.measurementTrialCount);
    expect(reservation.elapsedMilliseconds).toBeGreaterThanOrEqual(0);
    process.stderr.write(`${JSON.stringify({ historyLedgerReservationMetrics: { sourceEntries: 512, selectedEntries: result.promptContext.storyLedger!.entries.length,
      measurementTrials: reservation.measurementTrialCount, writerSerializations: reservation.writerSerializationCount,
      reviewerSerializations: reservation.reviewerSerializationCount, elapsedMilliseconds: Math.round(reservation.elapsedMilliseconds * 100) / 100 } })}\n`);
  }, 20_000);

  it("counts what the sent request adds to the story input, and leaves less optional context for it", () => {
    const context: any = recentContext(), addition = `,"output_contract":"${"Leave out the choices. ".repeat(20)}"}`;
    context.authority.protectedFacts = Array.from({ length: 400 }, (_, index) => ({ id: `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`, turnNumber: index + 1, content: `The harbor bell ${index + 1} remains silent.` }));
    context.authority.currentContinuity.canonicalFacts = context.authority.protectedFacts.map(({ id, content }: { id: string; content: string }) => ({ id, content }));
    const plan = (limit: number, sent?: (input: string) => string) => planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [], { profile: "brief", minWords: 100, maxWords: 120 }, "scene", limit, limit - 100,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, undefined, undefined, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION, false, null, 1, sent);
    const add = (input: string) => `${input.slice(0, -1)}${addition}`, [roomy, more] = [plan(80_000), plan(80_000, add)], [tight, less] = [plan(8_000), plan(8_000, add)];
    expect(more.storyInput).toBe(roomy.storyInput); expect(more.contextPlan.requestTokens).toBeGreaterThan(roomy.contextPlan.requestTokens + 80);
    expect(less.storyInput).not.toContain("output_contract"); expect(less.promptContext.protectedFacts!.length).toBeLessThan(tight.promptContext.protectedFacts!.length);
    expect(less.contextPlan.requestTokens + less.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(7_900);
  }, 30_000);

  it("uses available context for 910 facts and drops oldest facts only when the request is full", () => {
    const context: any = recentContext();
    context.authority.protectedFacts = Array.from({ length: 910 }, (_, index) => ({
      id: `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      turnNumber: index + 1, content: `The harbor bell ${index + 1} remains silent.`
    }));
    context.authority.currentContinuity.canonicalFacts = context.authority.protectedFacts.map(({ id, content }: { id: string; content: string }) => ({ id, content }));
    const plan = (limit: number) => planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", limit, limit - 100,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const roomy = plan(80_000);
    expect(roomy.promptContext.protectedFacts).toHaveLength(910);
    const tight = plan(8_000);
    const selected = tight.promptContext.protectedFacts ?? [];
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.length).toBeLessThan(910);
    expect(selected).toEqual(context.authority.protectedFacts.slice(-selected.length));
    expect(tight.contextPlan.contextTokens).toBeLessThanOrEqual(8_000);
    expect(tight.contextPlan.requestTokens + tight.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(7_900);
    expect((tight.layerDiagnostics as any).factReservation).toMatchObject({ measurementLimitHit: false, unexaminedFactCount: 0 });
    expect(context.authority.protectedFacts).toHaveLength(910);
  }, 30_000);

  it("fits facts against independent writer and reviewer limits", () => {
    const context: any = recentContext();
    context.authority.protectedFacts = [{ id: "90000000-0000-4000-8000-000000000001", turnNumber: 1, content: "The harbor remains closed." }];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
      (manifest) => 1_000 + manifest.entries.filter((entry) => entry.semanticRole === "canonical_fact").length * 20_000,
      100_000, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    expect(result.promptContext.protectedFacts).toEqual(context.authority.protectedFacts);
    expect(result.contextPlan.requestTokens + result.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(7_900);
    expect(result.contextPlan.additionalRequestTokens).toBeLessThanOrEqual(100_000);
  });

  it("budgets current facts without source IDs without dropping or inventing authority", () => {
    const context: any = recentContext();
    const facts = Array.from({ length: 910 }, (_, index) => ({ id: null, content: `Imported harbor fact ${index}: the bell remains silent.` }));
    context.authority.currentContinuity.canonicalFacts = facts;
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const selected = (result.promptContext.currentContinuity as any).canonicalFacts;
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.length).toBeLessThan(910);
    expect(selected).toEqual(facts.slice(-selected.length));
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toEqual([]);
    expect(context.authority.currentContinuity.canonicalFacts).toHaveLength(910);
    expect(result.contextPlan.contextTokens).toBeLessThanOrEqual(8_000);
    expect(result.contextPlan.requestTokens + result.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(7_900);
  }, 30_000);

  it("reserves complete verified facts against the shared headroom and binds only selected IDs", () => {
    const context: any = recentContext();
    context.authority.protectedFacts = [
      { id: "10000000-0000-4000-8000-000000000001", turnNumber: 1, content: "The oldest complete harbor fact remains visible. ".repeat(2) },
      { id: "10000000-0000-4000-8000-000000000002", turnNumber: 2, content: "The oversized middle fact remains whole. ".repeat(2_000) },
      { id: "10000000-0000-4000-8000-000000000003", turnNumber: 3, content: "The newest complete harbor fact remains visible. ".repeat(2) },
      { id: "10000000-0000-4000-8000-000000000004", turnNumber: 4, content: "The roll of 19 decides the harbor crossing." }
    ];
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: null,
      entries: [{ turnId: "ledger-fact-boundary", turnNumber: 1, inputMode: "action", direction: "Ask about the protected harbor facts." }] };
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
      (manifest) => estimateStoryTokens(JSON.stringify({ reviewer: true, manifest })), 7_900,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const selected = result.promptContext.protectedFacts as readonly { id: string; content: string }[];
    const factEvidence = result.sourceManifest!.entries.filter((entry) => entry.selectionGroup === "protected" && entry.canonicalFactId);

    expect(selected.map((fact) => fact.id)).toEqual([
      "10000000-0000-4000-8000-000000000003"
    ]);
    expect(selected.every((fact) => fact.content.length < 4_000)).toBe(true);
    expect(factEvidence.map((entry) => entry.canonicalFactId)).toEqual(selected.map((fact) => fact.id));
    expect(factEvidence.every((entry) => entry.form === "complete" && /^\/protectedFacts\/\d+\/content$/u.test(entry.sourcePath))).toBe(true);
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toEqual(expect.arrayContaining(selected.map((fact) => fact.id)));
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).not.toContain("10000000-0000-4000-8000-000000000002");
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).not.toContain("10000000-0000-4000-8000-000000000004");
    expect(result.promptContext.protectedFactsOmitted).toBe(3);
    expect(result.promptContext.storyLedger!.entries).toHaveLength(1);
    expect((result.layerDiagnostics as any).factReservation).toMatchObject({
      originalHeadroomTokens: (result.layerDiagnostics as any).ledgerReservation.originalHeadroomTokens,
      factBudgetTokens: (result.layerDiagnostics as any).ledgerReservation.factBudgetTokens,
      measurementTrialCount: expect.any(Number), writerSerializationCount: expect.any(Number), reviewerSerializationCount: expect.any(Number),
      measurementLimitHit: false, unexaminedFactCount: 0
    });
    expect((result.layerDiagnostics as any).ledgerReservation.originalHeadroomTokens)
      .toBe((result.layerDiagnostics as any).factReservation.originalHeadroomTokens);
  }, 20_000);

  it("drops older facts before newer facts, including when the newest whole fact cannot fit", () => {
    const records = [
      { id: "40000000-0000-4000-8000-000000000001", content: "First small fact. ".repeat(4) },
      { id: "40000000-0000-4000-8000-000000000002", content: "Oversized fact. ".repeat(20_000) },
      { id: "40000000-0000-4000-8000-000000000003", content: "Second small fact. ".repeat(4) },
      { id: "40000000-0000-4000-8000-000000000004", content: "Third small fact. ".repeat(4) }
    ];
    const permutations = (values: typeof records): typeof records[] => values.length < 2 ? [values] : values.flatMap((value, index) =>
      permutations(values.filter((_, candidateIndex) => candidateIndex !== index)).map((rest) => [value, ...rest]));
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });

    for (const ordered of permutations(records)) {
      const context: any = recentContext();
      context.authority.protectedFacts = ordered.map((fact, index) => ({ ...fact, turnNumber: index + 1 }));
      const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
        { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 16_000, 15_900,
        "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
        (manifest) => estimateStoryTokens(JSON.stringify({ reviewer: true, manifest })), 15_900,
        HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
      const expected = ordered.slice(ordered.findIndex((fact) => fact.id === records[1]!.id) + 1).map((fact) => fact.id);
      expect((result.promptContext.protectedFacts ?? []).map((fact: { id: string }) => fact.id)).toEqual(expected);
      expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toEqual(expected);
      expect((result.layerDiagnostics as any).factReservation).toMatchObject({ measurementLimitHit: false, unexaminedFactCount: 0 });
    }
  }, 20_000);

  it("measures every supported protected fact with the real reviewer serializer in a large envelope", () => {
    const context: any = recentContext();
    context.authority.protectedFacts = Array.from({ length: 512 }, (_, index) => ({
      id: `20000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      turnNumber: index + 1,
      content: `Protected fact ${index + 1}: ${"the harbor bell remains silent ".repeat(55)}`
    }));
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const provider = { ...plannerProvider() as any, contextWindowTokens: 4_000_000, maxOutputTokens: 100 };
    const prompts = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
      continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
    const result = planGenerationPromptContext(context, provider, "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 4_000_000, 3_999_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
      (manifest) => estimateContinuityReviewPlanningTokens({ provider, manifest, producingRequestHash: manifest.producingRequestHash,
        promptSnapshot: prompts, reviewMode: "enforce", direction: "Wait", candidateOutputTokens: 100 }), 3_999_900,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const reservation = (result.layerDiagnostics as any).factReservation;

    expect(reservation).toMatchObject({ sourceFactCount: 512, measurementTrialCount: 1 });
    expect(Buffer.byteLength(JSON.stringify(context.authority.protectedFacts), "utf8")).toBeLessThan(1_000_000);
    expect(reservation.selectedFactCount).toBe(512);
    expect(reservation.writerSerializationCount).toBe(2);
    expect(reservation.reviewerSerializationCount).toBe(1);
    expect(reservation.elapsedMilliseconds).toBeGreaterThanOrEqual(0);
    process.stderr.write(`${JSON.stringify({ protectedFactReservationMetrics: { sourceFacts: reservation.sourceFactCount,
      selectedFacts: reservation.selectedFactCount, measurementTrials: reservation.measurementTrialCount,
      writerSerializations: reservation.writerSerializationCount, reviewerSerializations: reservation.reviewerSerializationCount,
      elapsedMilliseconds: Math.round(reservation.elapsedMilliseconds * 100) / 100 } })}\n`);
  }, 30_000);

  it("measures a many-fact partial fit with the real reviewer serializer", () => {
    const context: any = recentContext();
    context.authority.protectedFacts = Array.from({ length: 512 }, (_, index) => ({
      id: `30000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      turnNumber: index + 1,
      content: `Protected partial fact ${index + 1}: ${"the harbor bell remains silent ".repeat(55)}`
    }));
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const provider = { ...plannerProvider() as any, contextWindowTokens: 250_000, maxOutputTokens: 100 };
    const prompts = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
      continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
    const result = planGenerationPromptContext(context, provider, "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 250_000, 249_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined,
      (manifest) => estimateContinuityReviewPlanningTokens({ provider, manifest, producingRequestHash: manifest.producingRequestHash,
        promptSnapshot: prompts, reviewMode: "enforce", direction: "Wait", candidateOutputTokens: 100 }), 249_900,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const reservation = (result.layerDiagnostics as any).factReservation;

    expect(reservation.sourceFactCount).toBe(512);
    expect(reservation.selectedFactCount).toBeGreaterThan(0);
    expect(reservation.selectedFactCount).toBeLessThan(512);
    expect(reservation.measurementTrialCount).toBeLessThanOrEqual(1 + Math.ceil(Math.log2(reservation.sourceFactCount)));
    expect(reservation.writerSerializationCount).toBe(reservation.measurementTrialCount * 2);
    expect(reservation.reviewerSerializationCount).toBe(reservation.measurementTrialCount);
    expect(reservation.measurementLimitHit).toBe(false);
    expect(reservation.unexaminedFactCount).toBe(0);
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toEqual((result.promptContext.protectedFacts ?? []).map((fact: { id: string }) => fact.id));
    process.stderr.write(`${JSON.stringify({ protectedFactPartialReservationMetrics: { sourceFacts: reservation.sourceFactCount,
      selectedFacts: reservation.selectedFactCount, measurementTrials: reservation.measurementTrialCount,
      writerSerializations: reservation.writerSerializationCount, reviewerSerializations: reservation.reviewerSerializationCount,
      measurementLimitHit: reservation.measurementLimitHit, unexaminedFactCount: reservation.unexaminedFactCount,
      elapsedMilliseconds: Math.round(reservation.elapsedMilliseconds * 100) / 100 } })}\n`);
  }, 60_000);

  it("keeps ledger intent when the matching recent turn is not actually reserved", () => {
    const context: any = recentContext();
    context.recentTurns[0].narration = "Too large to reserve. ".repeat(5_000);
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: 1,
      coverage: { unreadThroughTurn: 1, missingTurnCount: 0, filteredDirectionCount: 0, oversizedDirectionCount: 0, loadedRows: 2 },
      entries: [
        { turnId: "turn-2", turnNumber: 2, inputMode: "action", direction: "Ask the keeper about the lantern." },
        { turnId: "turn-3", turnNumber: 3, inputMode: "action", direction: "Wait for the tide." }
      ] };
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 8_000, 7_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.promptContext.recentTurns!.map((entry: { sourceId: string }) => entry.sourceId)).toEqual(["turn-3"]);
    expect(result.promptContext.storyLedger!.entries.map((entry: { turnId: string }) => entry.turnId)).toContain("turn-2");
  });

  it("keeps feasible large mandatory authority within a smaller reviewer cap by omitting ledger history", () => {
    const context: any = recentContext();
    context.authority.rules = ["The sealed gate remains closed. ".repeat(1_200)];
    context.authority.storyLedger = { version: "story-ledger-v1", omittedThroughTurn: null,
      coverage: { unreadThroughTurn: null, missingTurnCount: 0, filteredDirectionCount: 0, oversizedDirectionCount: 0, loadedRows: 3 },
      entries: [1, 2, 3].map((turnNumber) => ({ turnId: `ledger-${turnNumber}`, turnNumber, inputMode: "action", direction: "Search the quay for the silver seal. ".repeat(20) })) };
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "enforce" });
    const reviewCost = (manifest: NonNullable<ReturnType<typeof run>["sourceManifest"]>) => 10_000 + manifest.entries.filter((entry) => entry.selectionGroup === "ledger").length * 1_000;
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Wait", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined, reviewCost, 13_030,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);

    expect(result.storyInput).toContain("The sealed gate remains closed.");
    expect(result.promptContext.storyLedger!.entries).toEqual([]);
    expect(result.contextPlan.additionalRequestTokens + estimatedInputSafetyAllowanceTokens(result.contextPlan.additionalRequestTokens)).toBeLessThanOrEqual(13_030);
  });

  it("does not measure continuity review when the frozen policy disables it", () => {
    let reviewMeasurements = 0;
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "off" });
    const result = planGenerationPromptContext(recentContext(), plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined, () => { reviewMeasurements++; return 100_000; });
    expect(reviewMeasurements).toBe(0);
    expect(result.promptContext.recentTurns).toHaveLength(2);
  });
  it("ignores a supplied reviewer limit in v5 when policy review is disabled", () => {
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: "off" });
    expect(() => planGenerationPromptContext(recentContext(), plannerProvider(), "System", "Continue", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "scene", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", policy, undefined, () => 100_000, 1,
      HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION)).not.toThrow();
  });
  it.each(["action", "scene"] as const)("sends bounded cast corrections with exact evidence in %s mode", (mode) => {
    const context: any = plannerContext({ source: "none", name: "", characterText: "", profile: null });
    const characterId = "11111111-1111-4111-8111-111111111111";
    const cast = { version: "cast-context-v1", scope: { ownerUserId: characterId, campaignId: characterId }, worldVersionId: characterId,
      revision: 1, boundary: { turnNumber: 0, timelineRevision: 0 }, coverageStartTurn: null, trackedThroughTurn: null, discoveryStatus: "pending",
      characters: [{ id: characterId, name: "Mara", aliases: ["The Watcher"], origin: { kind: "manual" }, profile: {},
        pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }],
      details: [{ characterId, observations: [], overrides: [{ field: "appearance.description", value: "green eyes",
        evidence: { kind: "user", editId: characterId, effectiveTurnNumber: 0 } }] }] };
    context.authority.castSnapshot = cast;
    Object.assign(context.baseIdentity, { version: "generation-base-v4", castRevision: 1, castTimelineRevision: 0,
      castFingerprint: castGenerationSnapshotFingerprint(cast), castCoverageStartTurn: null, castTrackedThroughTurn: null });
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Visit The Watcher", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, mode, 32_000, 31_900, characterId, "story_memory", defaultStoryMemoryPolicy("r1"));
    expect(planned.storyInput).toContain("green eyes");
    const castEntries = planned.sourceManifest!.entries.filter((entry) => entry.source.kind === "cast");
    expect(castEntries.some((entry) => entry.semanticRole === "corrected_state" && entry.content.includes("green eyes"))).toBe(true);
    expect(() => bindManifestToProducingRequest(planned.sourceManifest!, planned.contextPlan.serializedRequest)).not.toThrow();
    expect(() => bindManifestToProducingRequest(planned.sourceManifest!, planned.contextPlan.serializedRequest.replace("green eyes", "blue eyes"))).toThrow();
    const split = planned.storyInput.indexOf("green eyes");
    const cached = JSON.stringify({ output_config: { format: { type: "json_schema" } }, messages: [{ role: "user", content: [
      { type: "text", text: planned.storyInput.slice(0, split), cache_control: { type: "ephemeral" } },
      { type: "text", text: planned.storyInput.slice(split) }
    ] }] });
    expect(() => bindManifestToProducingRequest(planned.sourceManifest!, cached)).not.toThrow();
    for (const altered of [cached.replace("output_config", "response_format"), cached.replace("green eyes", "blue eyes"), cached.replace('"user"', '"assistant"'),
      cached.replace('"type":"text"', '"type":"thinking"')]) {
      expect(() => bindManifestToProducingRequest(planned.sourceManifest!, altered)).toThrow();
    }
    expect(planned.contextPlan.requestTokens + planned.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(31_900);
    expect(planned.layerDiagnostics.cast?.allocatedTokens).toBeLessThanOrEqual(3000);
    const oldContext = { ...context, authority: { ...context.authority, castSnapshot: undefined },
      baseIdentity: { ...context.baseIdentity, version: "generation-base-v3" } };
    const oldPlan = planGenerationPromptContext(oldContext, plannerProvider(), "System", "Visit The Watcher", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, mode, 32_000, 31_900, characterId, "story_memory", defaultStoryMemoryPolicy("r1"));
    expect(oldPlan.storyInput).not.toContain("green eyes");
    expect(planned.contextPlan.requestTokens + planned.contextPlan.safetyAllowanceTokens
      - oldPlan.contextPlan.requestTokens - oldPlan.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(planned.layerDiagnostics.cast!.allocatedTokens);
    expect(castEntries.every((entry) => planned.sourceManifest!.requiredReviewEvidenceIds.includes(entry.id))).toBe(true);
    cast.details[0]!.overrides[0]!.value = "A long complete correction. ".repeat(70);
    context.baseIdentity.castFingerprint = castGenerationSnapshotFingerprint(cast);
    const oversized = planGenerationPromptContext(context, plannerProvider(), "System", "Visit The Watcher", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, mode, 5000, 4900, characterId, "story_memory", defaultStoryMemoryPolicy("r1"));
    expect(oversized.storyInput).not.toContain("A long complete correction.");
    expect(oversized.layerDiagnostics.cast!.omittedFieldCount).toBe(1);
    expect(oversized.contextPlan.requestTokens + oversized.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(4900);
    expect(oversized.sourceManifest!.entries.some((entry) => entry.source.kind === "cast" && entry.semanticRole === "corrected_state")).toBe(false);
    context.authority.castSnapshot = { ...cast, details: [{ ...cast.details[0], overrides: [], observations: [{
      id: characterId, characterId, field: "story.role", value: "harbor keeper", mode: "fact", speakerCharacterId: null,
      supersedesObservationId: null, evidence: { kind: "world", worldVersionId: characterId, sourcePath: "/entities/0" }
    }] }] };
    context.baseIdentity.castFingerprint = castGenerationSnapshotFingerprint(context.authority.castSnapshot);
    const worldCast = planGenerationPromptContext(context, plannerProvider(), "System", "Visit The Watcher", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, mode, 32_000, 31_900, characterId, "story_memory", defaultStoryMemoryPolicy("r1"));
    expect(worldCast.sourceManifest!.entries.some((entry) => entry.source.kind === "cast" && entry.semanticRole === "world_reference" && entry.content.includes("harbor keeper"))).toBe(true);
  });
  it.each([false, true])("packs against the final schema request and streaming envelope (%s)", (streaming) => {
    const context: any = plannerContext(null);
    context.candidates = [{ id: "history", turnId: null, ordinal: 1, kind: "canonical_fact", content: "The harbor remains closed. ".repeat(150), tokenEstimate: 1000, rank: 1 }];
    const provider = { ...plannerProvider() as any, baseUrl: "", providerType: "openrouter" as const };
    const schema = getProviderOutputSchema("story");
    const responseContract = { version: 1, mode: "json_schema", operation: "story", streaming,
      schemaVersion: schema.version, schemaHash: schema.schemaHash, schemaName: schema.name, schema: schema.schema,
      providerRoutingSlugs: ["provider/region"] as string[], routeConfigHash: "b".repeat(64), adapterProtocol: "text-schema-adapter-v1", forbidFormatFallback: true } as const;
    const serialize = (input: string) => serializeProviderRequest(provider, {
      systemPrompt: "System", input, responseContract, ...(streaming ? { onChunk: () => undefined } : {})
    }).body;
    const args = [context, provider, "System", "Continue", [] as string[], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000] as const;
    const baseline = planGenerationPromptContext(...args, 100_000);
    const inputLimit = baseline.contextPlan.requestTokens + estimatedInputSafetyAllowanceTokens(baseline.contextPlan.requestTokens) + 10;
    const finalTokens = estimateStoryTokens(serialize(baseline.storyInput));
    expect(finalTokens + estimatedInputSafetyAllowanceTokens(finalTokens)).toBeGreaterThan(inputLimit);

    const planned = planGenerationPromptContext(...args, inputLimit, "22222222-2222-4222-8222-222222222222", "legacy", undefined, serialize);
    expect(planned.promptContext.chronicle).toEqual([]);
    expect(planned.contextPlan.serializedRequest).toBe(serialize(planned.storyInput));
    expect(planned.contextPlan.requestTokens + planned.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(inputLimit);
    expect(() => bindManifestToProducingRequest(planned.sourceManifest!, serialize(planned.storyInput))).not.toThrow();
  });
  it("binds selected entity and relationship evidence to the exact provider request", () => {
    const context: any = plannerContext(null);
    context.authority.worldReferenceSource = {
      worldVersionId: "11111111-1111-4111-8111-111111111111",
      worldContent: {
        entities: [
          { id: "relay", name: "Sable Relay", description: "The Sable Relay remembers every oath." },
          { id: "keeper", name: "Relay Keeper", description: "The keeper maintains its lens." }
        ],
        relationships: [{ id: "relay-keeper", from: "relay", to: "keeper", description: "The keeper answers the Sable Relay after dusk." }]
      }
    };
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Ask the Sable Relay and its keeper about their oath.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"));

    expect(planned.promptContext.worldReferences).toHaveLength(3);
    expect(() => bindManifestToProducingRequest(planned.sourceManifest!, planned.contextPlan.serializedRequest)).not.toThrow();
  });
  it("rejects altered, omitted, foreign, and path-mismatched selected world references", () => {
    const context: any = plannerContext(null);
    context.authority.worldReferenceSource = {
      worldVersionId: "11111111-1111-4111-8111-111111111111",
      worldContent: { entities: [{ id: "relay", name: "Sable Relay", description: "The Sable Relay remembers every oath." }] }
    };
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Ask the Sable Relay about its oath.", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900,
      "22222222-2222-4222-8222-222222222222", "story_memory", defaultStoryMemoryPolicy("r3"));
    const tamperedRequest = (mutate: (references: any[]) => any[]) => {
      const request = JSON.parse(planned.contextPlan.serializedRequest);
      const message = request.messages.find((candidate: { role: string }) => candidate.role === "user");
      const input = JSON.parse(message.content);
      input.authoritative_context.worldReferences = mutate(input.authoritative_context.worldReferences);
      message.content = JSON.stringify(input);
      return JSON.stringify(request);
    };
    const rejects = (mutate: (references: any[]) => any[]) => expect(() =>
      bindManifestToProducingRequest(planned.sourceManifest!, tamperedRequest(mutate))
    ).toThrow(/does not retain selected source evidence/);

    rejects((references) => references.map((reference) => ({ ...reference, content: "altered" })));
    rejects(() => []);
    rejects((references) => references.map((reference) => ({ ...reference, sourceId: "world:foreign" })));
    rejects((references) => references.map((reference) => ({ ...reference, sourcePath: "/entities/99" })));
  });
  it("preserves extraction legacy wire bytes", () => {
    const planned = planGenerationPromptContext(plannerContext(null, "legacy"), plannerProvider(), "System", "Wait.", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 100_000, 100_000);
    expect(sha256(planned.storyInput)).toBe("7616377f003629171820c545b1dc4918262bb3978754a7df0af362a7318054b5");
    expect(planned.contextPlan.serializedRequest).toBe(serializeProviderRequest({ ...plannerProvider() as any, baseUrl: "" }, { systemPrompt: "System", input: planned.storyInput }).body);
  });
  it("reserves contiguous recent turns, labels intent, renders chronologically and deduplicates retrieved turns", () => {
    const context = recentContext();
    context.candidates = [2, 3, 4].map((n) => ({ id: `copy-${n}`, turnId: n === 4 ? "latest" : `turn-${n}`, ordinal: n, kind: "turn_fiction", content: "Duplicate history", tokenEstimate: 4, rank: 1 }));
    const result = run(context);
    expect(result.promptContext.recentTurns!.map((t: any) => t.turnNumber)).toEqual([2, 3]);
    expect(result.promptContext.recentTurns![0]).toMatchObject({ intent: "Intent 2", acceptedNarration: "Outcome 2" });
    expect(result.promptContext.chronicle).toEqual([]);
    expect(result.layerDiagnostics.recent).toEqual({ target: 3, included: 3, firstGapReason: null });
    expect(result.sourceManifest?.entries.filter((e) => e.selectionGroup === "recent")).toHaveLength(4);
  });
  it("stops at a missing immediate predecessor", () => {
    const context = recentContext(); context.recentTurns = [context.recentTurns[0]];
    expect(run(context).layerDiagnostics.recent).toEqual({ target: 3, included: 1, firstGapReason: "recent_gap" });
    expect(run(context).promptContext.recentTurns).toEqual([]);
  });
  it("omits a whole oversized predecessor and lends its reservation to other history", () => {
    const context = recentContext(); context.recentTurns[1].narration = "Unbroken history. ".repeat(5000);
    context.candidates = [{ id: "old", turnId: "old", ordinal: 1, kind: "turn_fiction", content: "Old useful evidence.", tokenEstimate: 5, rank: 1 }];
    const result = run(context, 8000);
    expect(result.promptContext.recentTurns).toEqual([]);
    expect(result.layerDiagnostics.recent.firstGapReason).toBe("context_limit");
    expect(result.promptContext.chronicle.map((c) => c.id)).toEqual(["old"]);
  });
  it("classifies immutable overview rather than serializing unknown world objects", () => {
    const context = recentContext();
    context.authority.worldCanon = { title: "Harbor", premise: "The tide is rising.", entities: [{ internal: "WORLD_INTERNAL_CANARY" }], internal: "PRIVATE_WORLD_TEXT" };
    expect(run(context).storyInput).toContain("The tide is rising.");
    expect(run(context).storyInput).not.toMatch(/WORLD_INTERNAL_CANARY|PRIVATE_WORLD_TEXT/);
  });
  it("never excerpts canonical facts or trusts stale narrative hashes", () => {
    const context = recentContext();
    const content = "A complete remembered fact. ".repeat(3000);
    context.candidates = ["canonical_fact", "turn_fiction"].map((kind, index) => ({ id: `source-${index}`, turnId: null, ordinal: 1, kind, content, tokenEstimate: 10000, rank: index,
      narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: "f".repeat(64), spans: [{ start: 0, end: 20 }] } }));
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 8000, 7900, undefined, "story_memory", policy);
    expect(result.promptContext.chronicle).toEqual([]);
    expect(result.layerDiagnostics.sourceValidationFailures).toBe(1);
    expect(result.layerDiagnostics.excerptsPartial).toBe(0);
  });
  it("keeps a certified narration whole when the complete record is economical", () => {
    const context = recentContext();
    const content = `${"Old scenery. ".repeat(24)}The lantern is lit. ${"More scenery. ".repeat(24)}`.trim();
    const start = content.indexOf("The lantern");
    context.candidates = [{ id: "economical", turnId: "old", ordinal: 1, kind: "turn_fiction", content, tokenEstimate: 200, rank: 1,
      narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: sha256(content), spans: [{ start, end: start + "The lantern is lit.".length }] } }];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const result = planGenerationPromptContext(context, plannerProvider(), "System", "Find lantern", [], { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900, undefined, "story_memory", policy);
    expect(result.promptContext.chronicle[0]).toMatchObject({ id: "economical", content });
    expect(result.promptContext.chronicle[0]?.evidenceForm).toBeUndefined();
  });
  it("retries an omitted whole parent as a certified excerpt and retains fact deduplication", () => {
    const context = recentContext(); context.recentTurns = [];
    const fact = { id: "11111111-1111-4111-8111-111111111111", content: "The keeper holds the sealed gate key." };
    context.authority.currentContinuity.canonicalFacts = [fact];
    const content = `${"Old scenery. ".repeat(90)}The sapphire is hidden. Its hiding place is unknown to Vale. ${"More scenery. ".repeat(90)}`.trim();
    context.candidates = [
      { id: fact.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact", content: fact.content, tokenEstimate: 10, rank: 0 },
      { id: "middle", turnId: "old", ordinal: 1, kind: "turn_fiction", content, tokenEstimate: 900, rank: 1,
        narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: sha256(content), spans: [{ start: content.indexOf("The sapphire"), end: content.indexOf("The sapphire") + 22 }] } }
    ];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const capturedRequests: { input: string; body: string }[] = [];
    const serializeRequest = (input: string) => {
      const body = serializeProviderRequest({ ...plannerProvider() as any, baseUrl: "" }, { systemPrompt: "System", input }).body;
      capturedRequests.push({ input, body });
      return body;
    };
    const plan = () => planGenerationPromptContext(context, plannerProvider(), "System", "Find sapphire", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 8_000, 7_900,
      undefined, "story_memory", policy, serializeRequest);
    const initiallyRetained = plan();
    expect(initiallyRetained.promptContext.chronicle[0]).toMatchObject({ id: "middle", content });
    let result = initiallyRetained;
    let retrySummary = "";
    for (let words = 0; words < 4500; words += 20) {
      retrySummary = "History ".repeat(words);
      context.authority.currentContinuity.continuitySummary = retrySummary;
      try { result = plan(); } catch { break; }
      if (result.promptContext.chronicle[0]?.evidenceForm === "excerpt") break;
    }

    const retryIterationRequests = capturedRequests.filter((request) => request.input.includes(retrySummary));
    const fullParentRequestIndex = retryIterationRequests.findIndex((request) => request.body.includes(content));
    const excerptRequestIndex = retryIterationRequests.findIndex((request) => !request.body.includes(content)
      && request.body.includes("The sapphire is hidden."));
    expect(result.promptContext.chronicle[0]?.evidenceForm).toBe("excerpt");
    // The point-of-view history names turns by number, so a shortened passage must still carry its own.
    expect(JSON.parse(result.storyInput).authoritative_context.chronicle[0]).toMatchObject({ id: "middle", ordinal: 1 });
    expect(fullParentRequestIndex).toBeGreaterThanOrEqual(0);
    expect(excerptRequestIndex).toBeGreaterThan(fullParentRequestIndex);
    expect(retryIterationRequests.at(-1)?.body).toBe(result.contextPlan.serializedRequest);
    expect(result.promptContext.currentContinuity.canonicalFacts).toEqual([fact]);
    expect(result.promptContext.chronicle.map((candidate) => candidate.id)).toEqual(["middle"]);
    expect(result.layerDiagnostics.omitted).toContainEqual({ id: fact.id, reason: "duplicate_source" });
    expect(result.storyInput.split(fact.content)).toHaveLength(2);
    expect(result.contextPlan.serializedRequest.split(fact.content)).toHaveLength(2);
    expect(result.storyInput).toContain("The sapphire is hidden.");
  });
  describe("history excerpt recovery", () => {
    const clue = "The compass is under the pier.";
    function historyRecord(rank: number) {
      const acceptedNarration = rank <= 7 ? "The harbor is quiet. ".repeat(146).trim()
        : "A wave rolls in. ".repeat(64) + clue + " A gull flies past.".repeat(64);
      const content = `Turn ${rank}\nPlayer action: Wait.\nNarration: ${acceptedNarration}`;
      const start = content.indexOf(clue);
      return { id: `memory-${rank}`, turnId: `source-${rank}`, ordinal: rank, kind: "turn_fiction" as const,
        content, tokenEstimate: estimateStoryTokens(content), rank, acceptedTurn: { inputMode: "action" as const, intent: "Wait.", acceptedNarration },
        ...(start < 0 ? {} : { narrativeSource: { normalizationVersion: "story-fiction-source-v1" as const,
          sourceHash: sha256(content), spans: [{ start, end: start + clue.length }] } }) };
    }
    function historyPlan(records: readonly GenerationContextCandidate[], revision: 1 | 2 = 2,
      review?: Parameters<typeof planGenerationPromptContext>[13], policy = defaultStoryMemoryPolicy("r3")) {
      const context = recentContext();
      context.baseIdentity.baseTurnNumber = records.length + 1;
      context.recentTurns = [];
      context.candidates = records;
      return planGenerationPromptContext(context, plannerProvider(), "System", "Find the compass.", [],
        { profile: "brief", minWords: 200, maxWords: 350 }, "action", 8_000, 31_000,
        "22222222-2222-4222-8222-222222222222", "story_memory", policy,
        undefined, review, 4_000, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, false, "stable-prefix-v1", revision);
    }
    it("sends the eighth clue and binds its original spans to the writer request after seven whole records fit", () => {
      const records = Array.from({ length: 8 }, (_, i) => historyRecord(i + 1));
      const frozen = historyPlan(records, 1);
      expect(frozen.promptContext.chronicle).toHaveLength(7);
      expect(frozen.contextPlan.serializedRequest).not.toContain(clue);
      const result = historyPlan(records);
      const request = JSON.parse(result.contextPlan.serializedRequest);
      const sent = JSON.parse(request.messages[1].content).authoritative_context.chronicle;
      expect(sent).toHaveLength(8);
      expect(sent[7]).toMatchObject({ id: "memory-8", evidenceForm: "excerpt", content: expect.stringContaining(clue),
        sourceHash: sha256(records[7]!.content), sourceSpans: expect.any(Array) });
      expect(result.contextPlan.contextTokens).toBeLessThanOrEqual(8_000);
      expect(result.layerDiagnostics).toMatchObject({ excerptsComplete: 7, excerptsPartial: 1 });
      expect(result.sourceManifest!.entries.find((entry) => entry.form === "excerpt")).toMatchObject({
        source: { id: "source-8", contentHash: sent[7].sourceHash }, content: sent[7].content, spans: sent[7].sourceSpans
      });
      expect(() => bindManifestToProducingRequest(result.sourceManifest!, result.contextPlan.serializedRequest)).not.toThrow();
      expect(result.layerDiagnostics.history?.candidates).toMatchObject({
        excerptTrialCount: 1, measuredOverflowCount: 0, serializerGuardExcludedCount: 0
      });
    });
    it("reports measured request overflow when only the reviewer lacks room for an excerpt", () => {
      const records = Array.from({ length: 8 }, (_, i) => historyRecord(i + 1));
      const result = historyPlan(records, 2, (manifest) =>
        manifest.entries.some((entry) => entry.form === "excerpt") ? 4_001 : 100);
      expect(result.contextPlan.serializedRequest).not.toContain(clue);
      expect(result.sourceManifest?.entries.some((entry) => entry.form === "excerpt")).toBe(false);
      expect(result.layerDiagnostics.omitted).toContainEqual({ id: "memory-8", reason: "request_limit" });
      expect(result.layerDiagnostics.history?.candidates).toMatchObject({
        excerptTrialCount: 1, measuredOverflowCount: 1, serializerGuardExcludedCount: 0
      });
    });
    it("withholds stale or duplicate excerpts and keeps canonical facts whole", () => {
      const records = Array.from({ length: 7 }, (_, i) => historyRecord(i + 1));
      const source = historyRecord(8).narrativeSource!;
      const expired = historyRecord(9);
      const result = historyPlan([...records,
        { ...historyRecord(8), narrativeSource: { ...source, sourceHash: "f".repeat(64) } },
        { ...expired, narrativeSource: { ...expired.narrativeSource!, spans: [{ start: 50, end: expired.content.length + 1 }] } },
        { ...historyRecord(10), sourceValidationFailed: true },
        { ...historyRecord(11), turnId: records[0]!.turnId },
        { ...historyRecord(12), kind: "canonical_fact" }
      ]);
      expect(result.contextPlan.serializedRequest).not.toContain(clue);
      expect(result.layerDiagnostics.history?.candidates).toMatchObject({
        excerptTrialCount: 0, measuredOverflowCount: 4, serializerGuardExcludedCount: 0,
        sourceValidationFailureCount: 3, duplicateExcluded: 1
      });
    });
    it("honors whole-only policy and sends a certified full record when it fits", () => {
      const records = Array.from({ length: 8 }, (_, i) => historyRecord(i + 1));
      const disabled = historyPlan(records, 2, undefined, { ...defaultStoryMemoryPolicy("r3"), excerptPolicy: "whole_only" });
      expect(disabled.contextPlan.serializedRequest).not.toContain(clue);
      expect(disabled.layerDiagnostics.history?.candidates).toMatchObject({ excerptTrialCount: 0, measuredOverflowCount: 1 });
      const whole = historyPlan([records[7]!]);
      expect(whole.contextPlan.serializedRequest).toContain(clue);
      expect(whole.layerDiagnostics).toMatchObject({ excerptsComplete: 1, excerptsPartial: 0 });
    });
    it("bounds independent excerpt measurements after the whole-record search exhausts its allowance", () => {
      // The search halves the range until seven records fit. From 161 records on, that uses up its allowance of eight trials.
      const records = Array.from({ length: 161 }, (_, i) => historyRecord(i + 1));
      let measurements = 0;
      const result = historyPlan(records, 2, () => { measurements++; return 100; });
      const diagnostics = result.layerDiagnostics.history!.candidates;
      expect(diagnostics.batchedTrialCount).toBeGreaterThanOrEqual(8);
      expect(measurements).toBeLessThan(40);
      expect(result.contextPlan.serializedRequest).toContain(clue);
      expect(result.promptContext.chronicle.find((entry) => entry.evidenceForm === "excerpt")?.id).toBe("memory-8");
      expect(diagnostics).toMatchObject({ excerptTrialCount: 8, serializerGuardExcludedCount: 161 - 7 - 8,
        measuredOverflowCount: 7 + 8 - diagnostics.selectedCount });
      expect(result.layerDiagnostics.omitted).toContainEqual({ id: "memory-161", reason: "serializer_guard" });
    });
  });
  it("keeps selected fact deduplication during history-coverage early excerpt selection", () => {
    const context = recentContext(); context.recentTurns = [];
    const protectedFact = { id: "11111111-1111-4111-8111-111111111111", turnNumber: 1, content: "The keeper holds the sealed gate key." };
    const content = `${"Old scenery. ".repeat(200)}The sapphire is hidden. Its hiding place is unknown to Vale. ${"More scenery. ".repeat(200)}`.trim();
    context.authority.protectedFacts = [protectedFact];
    context.candidates = [
      { id: protectedFact.id, turnId: "fact-turn-1", ordinal: 1, kind: "canonical_fact", content: protectedFact.content, tokenEstimate: 10, rank: 0 },
      { id: "middle", turnId: "old", ordinal: 1, kind: "turn_fiction", content, tokenEstimate: 1800, rank: 1,
        narrativeSource: { normalizationVersion: "story-fiction-source-v1", sourceHash: sha256(content), spans: [{ start: content.indexOf("The sapphire"), end: content.indexOf("The sapphire") + 22 }] } }
    ];
    const policy = storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r2"), excerptPolicy: "verified_spans_v1" });
    const plan = () => planGenerationPromptContext(context, plannerProvider(), "System", "Find sapphire", [],
      { profile: "brief", minWords: 100, maxWords: 120 }, "action", 8_000, 7_900,
      "attempt", "story_memory", policy, undefined, undefined, undefined, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    let result = plan();
    for (let words = 0; words <= 2_000; words += 5) {
      context.authority.currentContinuity.continuitySummary = "History ".repeat(words);
      try { result = plan(); } catch { break; }
      if (result.promptContext.chronicle.find((candidate) => candidate.id === "middle")?.evidenceForm === "excerpt") break;
    }

    expect(result.promptContext.chronicle.map((candidate) => candidate.id)).toEqual(["middle"]);
    expect(result.promptContext.chronicle[0]?.evidenceForm).toBe("excerpt");
    expect(result.promptContext.protectedFacts).toEqual([protectedFact]);
    expect(result.layerDiagnostics.omitted).toContainEqual({ id: protectedFact.id, reason: "duplicate_source" });
    expect(sentCanonicalFactIds(result.contextPlan.serializedRequest)).toContain(protectedFact.id);
    expect(result.storyInput).toContain("The sapphire is hidden.");
  });
  it("reports safe component estimates on protected overflow without exposing profile text", () => {
    const context = recentContext();
    context.authority.characterAuthority = { source: "campaign_profile", name: "PrivateName", characterText: "PrivateHistory ".repeat(2000), profile: null };
    try { run(context, 100); throw new Error("Expected overflow"); }
    catch (error: any) {
      expect(error.code).toBe("context_budget_exceeded");
      expect(error.protectedComponents.character_profile).toBeGreaterThan(100);
      expect(JSON.stringify(error.protectedComponents)).not.toMatch(/PrivateName|PrivateHistory/);
    }
  });
  it.each([8000, 32000, 128000, 1000000])("measures deterministic exact bodies at %i tokens", (limit) => {
    const context = recentContext();
    context.authority.currentContinuity.openThreads = Array.from({ length: 500 }, (_, i) => `門 ${i}`);
    context.candidates = [{ id: "summary", turnId: null, ordinal: 1, kind: "campaign_summary", content: "Large summary. ".repeat(limit), tokenEstimate: limit, rank: 1 }];
    const first = run(context, limit); const second = run(context, limit);
    expect(first).toEqual(second);
    expect(first.contextPlan.requestTokens).toBe(estimateStoryTokens(first.contextPlan.serializedRequest));
    expect(first.contextPlan.requestTokens + first.contextPlan.safetyAllowanceTokens).toBeLessThanOrEqual(limit - 100);
    expect(first.contextPlan.serializedRequest).toBe(serializeProviderRequest({ ...plannerProvider() as any, baseUrl: "" }, { systemPrompt: "System", input: first.storyInput }).body);
  }, 30_000);
});

describe("Storyteller trackers", () => {
  const plan = (trackersInactive?: boolean) => {
    const context: any = plannerContext({ name: "Mira", profile: null });
    context.authority.currentContinuity.trackers = [{ id: "west-door", name: "west door", value: "closed", rules: "SENTINEL_TRACKER_WEST_DOOR" }];
    context.authority.worldCanon = { title: "World", trackers: [{ name: "alarm", value: "quiet" }] };
    return planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 },
      "scene", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, undefined, trackersInactive);
  };
  it("the planner drops trackers when trackersInactive", () => {
    expect(plan().promptContext.currentContinuity.trackers).toEqual([{ id: "west-door", name: "west door", value: "closed", rules: "SENTINEL_TRACKER_WEST_DOOR" }]);
    expect(plan(false).storyInput).toContain("SENTINEL_TRACKER_WEST_DOOR");
    const inactive = plan(true);
    expect(inactive.promptContext.currentContinuity).not.toHaveProperty("trackers");
    expect(JSON.stringify(inactive.promptContext)).not.toContain("trackers");
    expect(inactive.storyInput).not.toContain("SENTINEL_TRACKER_WEST_DOOR");
    expect(inactive.contextPlan.serializedRequest).not.toContain("SENTINEL_TRACKER_WEST_DOOR");
  });
});

describe("Point-of-View situation block", () => {
  const precedence = "pointOfViewSituation is the point-of-view character's recorded situation as of turn asOfTurn. Narration after that turn, and the latest narration above all, takes precedence over it.";
  const heroId = "44444444-4444-4444-8444-444444444444";
  const castId = "33333333-3333-4333-8333-333333333333";
  const situation = (characterId = heroId) => ({ version: "point-of-view-situation-v1", characterId, name: "Mira", asOfTurn: 4,
    fields: (["state.location", "state.condition", "state.clothing", "story.goals", "state.status"] as const).map((field, index) => ({
      field, value: `${field} marker ${"long situation detail ".repeat(25)}`.trim().slice(0, 600), source: index % 2 ? "observation" : "user_edit", turnNumber: index + 1
    })) });
  function castContext() {
    const context: any = recentContext();
    const snapshot = { version: "cast-context-v1", scope: { ownerUserId: castId, campaignId: castId }, worldVersionId: castId,
      revision: 1, boundary: { turnNumber: 4, timelineRevision: 0 }, coverageStartTurn: null, trackedThroughTurn: null, discoveryStatus: "pending",
      characters: [{ id: castId, name: "Mara", aliases: [], origin: { kind: "manual" }, profile: {}, pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }],
      details: [{ characterId: castId, observations: [], overrides: [{ field: "appearance.description", value: "green eyes",
        evidence: { kind: "user", editId: castId, effectiveTurnNumber: 0 } }] }] };
    context.authority.castSnapshot = snapshot;
    Object.assign(context.baseIdentity, { version: "generation-base-v4", castRevision: 1, castTimelineRevision: 0,
      castFingerprint: castGenerationSnapshotFingerprint(snapshot), castCoverageStartTurn: null, castTrackedThroughTurn: null });
    return context;
  }
  const sentContext = (storyInput: string) => JSON.parse(storyInput).authoritative_context as Record<string, unknown>;

  it("sends pointOfViewSituation as a protected block that does not reduce the cast allocation", () => {
    const without = run(castContext(), 8_000);
    const context = castContext();
    context.authority.pointOfViewSituation = situation();
    const marked = run(context, 8_000);
    expect(without.layerDiagnostics.cast!.allocatedTokens).toBeGreaterThan(0);
    expect(without.layerDiagnostics.cast!.allocatedTokens).toBeLessThan(3000);
    expect(marked.layerDiagnostics.cast!.allocatedTokens).toBe(without.layerDiagnostics.cast!.allocatedTokens);
    expect(marked.contextPlan.selected).toContainEqual(expect.objectContaining({ id: "point-of-view-situation", protected: true }));
    const sent = sentContext(marked.storyInput);
    expect(sent.pointOfViewSituation).toEqual(situation());
    expect(JSON.stringify(sent.cast)).toContain("green eyes");
    expect(JSON.parse(marked.storyInput).instructions).toContain(precedence);
    expect(Object.keys(sent).indexOf("pointOfViewSituation")).toBe(Object.keys(sent).indexOf("selectedCharacterId") + 1);
    expect(marked.layerDiagnostics.components.pointOfViewSituation).toBeGreaterThan(0);
  });

  it("gives the continuity reviewer a protected manifest entry for the sent block", () => {
    const context = castContext();
    context.authority.pointOfViewSituation = situation();
    const planned = run(context, 8_000);
    const entry = planned.sourceManifest!.entries.find((item) => item.sourcePath === "/pointOfViewSituation");
    expect(entry).toMatchObject({ source: { kind: "cast", id: heroId, revision: sha256(stableStringify(situation())), turnNumber: 4 },
      semanticRole: "current_continuity", selectionGroup: "protected", form: "complete" });
    expect(planned.sourceManifest!.requiredReviewEvidenceIds).toContain(entry!.id);
    // An unmarked job's manifest has no such entry.
    expect(run(castContext(), 8_000).sourceManifest!.entries.some((item) => item.sourcePath === "/pointOfViewSituation")).toBe(false);
  });

  it("omits goals from the sent selectedCharacterAuthority only when the block carries story.goals", () => {
    const authorityWithGoals = () => ({ name: "Mira", profile: { identity: { aliases: [] }, story: { goals: "STALE_AUTHORED_GOALS", motivation: "kin" } } });
    const plan = (withBlock: boolean, fields?: string[]) => {
      const context = castContext();
      context.authority.characterAuthority = authorityWithGoals();
      if (withBlock) {
        const block = situation();
        context.authority.pointOfViewSituation = fields ? { ...block, fields: block.fields.filter((item) => fields.includes(item.field)) } : block;
      }
      return planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 },
        "scene", 100_000, 99_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"));
    };
    const sentAuthority = (planned: ReturnType<typeof plan>) => sentContext(planned.storyInput).selectedCharacterAuthority as any;
    const carried = plan(true);
    expect(sentAuthority(carried).profile.story).toEqual({ motivation: "kin" });
    expect(carried.storyInput).not.toContain("STALE_AUTHORED_GOALS");
    // The block without story.goals, and an unmarked job, keep the authored goals.
    expect(sentAuthority(plan(true, ["state.location"])).profile.story.goals).toBe("STALE_AUTHORED_GOALS");
    expect(sentAuthority(plan(false)).profile.story.goals).toBe("STALE_AUTHORED_GOALS");
  });

  it("omits the key when authority has no block", () => {
    const planned = run(castContext(), 8_000);
    expect(planned.contextPlan.selected.some((block) => block.id === "point-of-view-situation")).toBe(false);
    expect(planned.promptContext).not.toHaveProperty("pointOfViewSituation");
    expect(planned.storyInput).not.toContain("pointOfViewSituation");
    expect(planned.contextPlan.serializedRequest).not.toContain("pointOfViewSituation");
  });

  it("selects the cast by the Point-of-View id", () => {
    const context = castContext();
    context.authority.pointOfViewSituation = situation(castId);
    const planned = run(context, 8_000);
    expect(planned.storyInput).not.toContain("green eyes");
    expect(planned.castExplanation?.selected.map((item: { characterId: string }) => item.characterId) ?? []).not.toContain(castId);
  });

  it("Story Memory off: sends pointOfViewSituation and no cast key", () => {
    const context: any = castContext();
    // A non-enrolled job has neither a V4 base identity nor a frozen policy, so cast context is never sent.
    context.baseIdentity = plannerContext(null, "legacy").baseIdentity;
    context.authority.pointOfViewSituation = situation();
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 },
      "action", 8_000, 7_900);
    const sent = sentContext(planned.storyInput);
    expect(sent.pointOfViewSituation).toEqual(situation());
    expect(sent).not.toHaveProperty("cast");
    expect(planned.storyInput).not.toContain("green eyes");
    expect(JSON.parse(planned.storyInput).instructions).toContain(precedence);
    expect(planned.layerDiagnostics).not.toHaveProperty("cast");
  });

  it("v5 history key order places pointOfViewSituation after selectedCharacterAuthority", () => {
    const context = castContext();
    context.authority.characterAuthority = { name: "Mira", profile: { identity: { aliases: [] } } };
    context.authority.pointOfViewSituation = situation();
    const planned = planGenerationPromptContext(context, plannerProvider(), "System", "Continue", [], { profile: "brief", minWords: 100, maxWords: 120 },
      "scene", 100_000, 99_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION);
    const keys = Object.keys(sentContext(planned.storyInput));
    expect(keys.slice(0, 6)).toEqual(["authoritativeRules", "worldCanon", "selectedCharacterId", "selectedCharacterAuthority", "pointOfViewSituation", "cast"]);
  });
});

describe.each([[HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, "cast-context-v2"], [HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, "cast-context-v3"]] as const)(
  "a chosen Point-of-View Character (%s)", (contextProtocol, castVersion) => {
  const mara = "44444444-4444-4444-8444-444444444444", alden = "33333333-3333-4333-8333-333333333333";
  const history = (latestTurnCharacter: string) => ({ version: "point-of-view-history-v1", latestTurnCharacter,
    runs: [{ name: "Alden", fromTurn: 1, toTurn: 3 }, ...(latestTurnCharacter === "Mara" ? [{ name: "Mara", fromTurn: 4, toTurn: 4 }] : [{ name: "Alden", fromTurn: 4, toTurn: 4 }])], earlier: null });
  const situation = (characterId: string, name: string) => ({ version: "point-of-view-situation-v1", characterId, name, asOfTurn: 4,
    fields: [{ field: "state.location", value: `${name} waits at the harbor`, source: "observation", turnNumber: 2 }] });
  /** Mara is chosen. `latest` led turn 4. */
  function chosen(latest: "Alden" | "Mara", as: "Alden" | "Mara" = "Mara") {
    const context: any = recentContext(), characterId = as === "Mara" ? mara : alden;
    const person = (id: string, name: string, origin: unknown) => ({ id, name, aliases: [], origin, profile: {}, pinned: false, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 });
    const snapshot = { version: castVersion, scope: { ownerUserId: alden, campaignId: alden }, worldVersionId: alden,
      revision: 1, boundary: { turnNumber: 4, timelineRevision: 0 }, coverageStartTurn: null, trackedThroughTurn: null, discoveryStatus: "off",
      characters: [person(alden, "Alden", { kind: "protagonist", selectedCharacterId: null }), person(mara, "Mara", { kind: "manual" })],
      details: [alden, mara].map((characterId) => ({ characterId, observations: [], overrides: [] })),
      fiction: [{ characterId: alden, fields: [{ field: "story.role", value: "ALDEN_COURIER", source: "authored", evidenceId: "starting-profile:1:story.role" }] },
        { characterId: mara, fields: [{ field: "story.role", value: "MARA_KEEPER", source: "authored", evidenceId: "seed:story.role" }] }] };
    Object.assign(context.authority, { castSnapshot: snapshot, selectedCharacterId: characterId, pointOfViewSituation: situation(characterId, as), pointOfViewHistory: history(latest),
      characterAuthority: { name: as, profile: { identity: { aliases: [] }, story: { role: as === "Mara" ? "MARA_KEEPER" : "ALDEN_COURIER" } } },
      recentLeaderIds: [latest === "Mara" ? mara : alden, alden, alden], ...(latest === as ? {} : { pointOfViewSwitch: { name: as } }) });
    Object.assign(context.baseIdentity, { version: "generation-base-v5", castRevision: 1, castTimelineRevision: 0, castFingerprint: castGenerationSnapshotFingerprint(snapshot),
      castCoverageStartTurn: null, castTrackedThroughTurn: null, pointOfViewCharacterId: characterId, pointOfViewProfileFingerprint: "c".repeat(64) });
    return context;
  }
  const plan = (context: any, budget = 32_000) => planGenerationPromptContext(context, plannerProvider(), "System", "Open the door.", [], { profile: "brief", minWords: 100, maxWords: 120 },
    "scene", budget, budget - 100, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"), undefined, undefined, undefined, contextProtocol, true);
  const sent = (planned: ReturnType<typeof plan>) => JSON.parse(planned.storyInput).authoritative_context as any;

  it("puts the chosen character in protected authority and the previous leader among the others", () => {
    const planned = plan(chosen("Alden")), context = sent(planned);
    expect(context.selectedCharacterId).toBe(mara);
    expect(context.selectedCharacterAuthority).toMatchObject({ name: "Mara", profile: { story: { role: "MARA_KEEPER" } } });
    expect(planned.storyInput.split("MARA_KEEPER")).toHaveLength(2);
    expect(JSON.stringify(context.cast)).toContain("ALDEN_COURIER");
    expect(planned.castExplanation!.selected.map((item: { characterId: string }) => item.characterId)).toEqual([alden]);
    expect(planned.storyInput).not.toContain("recentLeaderIds");
    expect(planned.storyInput).not.toContain("pointOfViewSwitch");
  });

  it("adds the switch line only when the character changed, and never to the stored action", () => {
    const line = "Point of view changes to Mara.\nOpen the door.";
    const switched = plan(chosen("Alden"));
    expect(JSON.stringify(JSON.parse(switched.storyInput))).toContain(JSON.stringify(line).slice(1, -1));
    expect(plan(chosen("Mara")).storyInput).not.toContain("Point of view changes to");
    expect(plan(chosen("Mara", "Alden")).storyInput).toContain("Point of view changes to Alden.");
    const context = chosen("Alden");
    expect(storyDirection(context.authority, "Open the door.")).toBe(line);
    delete context.authority.pointOfViewSwitch;
    expect(storyDirection(context.authority, "Open the door.")).toBe("Open the door.");
  });

  it("sends the history directly after the situation block, and names who the latest scene addresses", () => {
    for (const [latest, as] of [["Alden", "Mara"], ["Mara", "Mara"], ["Mara", "Alden"]] as const) {
      const context = sent(plan(chosen(latest, as))), keys = Object.keys(context);
      expect(keys.indexOf("pointOfViewHistory")).toBe(keys.indexOf("pointOfViewSituation") + 1);
      expect(context.pointOfViewHistory).toEqual(history(latest));
      expect(context.pointOfViewSituation).toMatchObject({ name: as, fields: [{ turnNumber: 2 }] });
    }
  });

  it("keeps the situation and history when nothing is left for the cast", () => {
    const context = chosen("Alden");
    context.authority.currentContinuity.continuitySummary = "History ".repeat(400);
    let smallest: ReturnType<typeof plan> | undefined;
    for (let budget = 8_000; budget > 500; budget -= 100) { try { smallest = plan(context, budget); } catch { break; } }
    expect(sent(smallest!)).not.toHaveProperty("cast");
    expect(sent(smallest!).pointOfViewSituation.name).toBe("Mara");
    expect(sent(smallest!).pointOfViewHistory).toEqual(history("Alden"));
  });

  it("gives the reviewer the authority, the history and the direction that were sent", () => {
    const entries = plan(chosen("Alden")).sourceManifest!.entries, at = (path: string) => entries.find((entry) => entry.sourcePath === path);
    expect(at("/selectedCharacterAuthority")).toMatchObject({ source: { id: mara, revision: "c".repeat(64) }, selectionGroup: "protected" });
    expect(at("/pointOfViewHistory")).toMatchObject({ source: { kind: "cast", id: "point-of-view-history", revision: sha256(stableStringify(history("Alden"))), turnNumber: 4 },
      semanticRole: "current_continuity", selectionGroup: "protected", form: "complete" });
    expect(entries.some((entry) => JSON.stringify(entry).includes("Point of view changes to Mara."))).toBe(true);
  });
});

describe("stable-prefix context layout", () => {
  const alden = "33333333-3333-4333-8333-333333333333", mara = "44444444-4444-4444-8444-444444444444";
  const names: Record<string, string> = { [alden]: "Alden", [mara]: "Mara" };
  const factId = (number: number) => `${String(number).padStart(8, "0")}-1111-4111-8111-111111111111`;
  const factText = (number: number) => `Recorded fact ${number}: the harbor lamp burns.`;

  /** The job that writes turn `turn + 1`. Facts and ledger grow with the turn; everything else changes with it. */
  function job(turn: number, protocol: string, leader = alden) {
    const version = protocol === HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION ? "cast-context-v3" : "cast-context-v2";
    const frozenPointOfView = protocol !== HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION;
    const switched = leader !== alden;
    const context: any = plannerContext(null);
    const characters = [alden, mara].map((id) => ({ id, name: names[id], aliases: [], origin: id === alden ? { kind: "protagonist", selectedCharacterId: null } : { kind: "manual" },
      profile: {}, pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0 }));
    const snapshot = { version, scope: { ownerUserId: alden, campaignId: alden }, worldVersionId: alden,
      revision: turn, boundary: { turnNumber: turn, timelineRevision: 0 }, coverageStartTurn: null, trackedThroughTurn: null, discoveryStatus: "off",
      characters, details: characters.map(({ id }) => ({ characterId: id, observations: [], overrides: [] })),
      fiction: characters.map(({ id }) => ({ characterId: id, fields: [{ field: "story.role", value: `${names[id]}'s role at turn ${turn}`, source: "authored", evidenceId: `seed:${id}:${turn}` }] })) };
    Object.assign(context.authority, {
      selectedCharacterId: leader, castSnapshot: snapshot,
      characterAuthority: { name: names[leader], profile: { identity: { aliases: [] } } },
      pointOfViewSituation: { version: "point-of-view-situation-v1", characterId: leader, name: names[leader], asOfTurn: turn,
        fields: [{ field: "state.location", value: `Berth ${turn}`, source: "observation", turnNumber: turn }] },
      ...(switched ? { pointOfViewHistory: { version: "point-of-view-history-v1", latestTurnCharacter: "Alden", runs: [{ name: "Alden", fromTurn: 1, toTurn: turn }], earlier: null },
        recentLeaderIds: [alden, alden, alden], pointOfViewSwitch: { name: names[leader] } } : {}),
      protectedFacts: Array.from({ length: turn - 1 }, (_, index) => ({ id: factId(index + 1), turnNumber: index + 1, content: factText(index + 1) })),
      storyLedger: { omittedThroughTurn: null, entries: Array.from({ length: turn - 1 }, (_, index) => ({ turnId: `turn-${index + 1}`, turnNumber: index + 1, inputMode: "action", direction: `Direction ${index + 1}.` })) },
      latestTurn: { action: `Action ${turn}`, narration: `Scene ${turn}`, inputMode: "action" }
    });
    context.authority.currentContinuity.continuitySummary = `Summary at turn ${turn}.`;
    Object.assign(context.baseIdentity, { version: frozenPointOfView ? "generation-base-v5" : "generation-base-v4", baseTurnNumber: turn, baseTurnId: "latest",
      castRevision: turn, castTimelineRevision: 0, castFingerprint: castGenerationSnapshotFingerprint(snapshot as never), castCoverageStartTurn: null, castTrackedThroughTurn: null,
      ...(frozenPointOfView ? { pointOfViewCharacterId: leader, pointOfViewProfileFingerprint: "c".repeat(64) } : {}) });
    context.recentTurns = [turn - 2, turn - 1].map((number) => ({ turnId: `turn-${number}`, turnNumber: number, inputMode: "action", action: `Direction ${number}.`, narration: `Outcome ${number}`,
      narrationCorrectionRevision: 0, sourceHash: sha256(`source-${number}`) }));
    context.candidates = [
      { id: factId(900 + turn), turnId: `retrieved-${turn}`, ordinal: 1, kind: "canonical_fact", content: `Retrieved fact for turn ${turn}.`, tokenEstimate: 8, rank: 1 },
      { id: `passage-${turn}`, turnId: `passage-turn-${turn}`, ordinal: 1, kind: "turn_fiction", content: `Retrieved passage for turn ${turn}.`, tokenEstimate: 8, rank: 2 }
    ];
    return context;
  }
  const plan = (context: any, protocol: string, layout?: "stable-prefix-v1" | null) => planGenerationPromptContext(context, plannerProvider(), "System", "Open the door.", [],
    { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"),
    undefined, undefined, undefined, protocol, false, layout);
  const sent = (planned: ReturnType<typeof plan>) => JSON.parse(planned.storyInput).authoritative_context as Record<string, unknown>;
  const v13 = HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION;
  function sharedPrefix(left: string, right: string) {
    let length = 0;
    while (length < left.length && left[length] === right[length]) length++;
    return left.slice(0, length);
  }

  it.each([["the Starting Character", alden], ["a switched character", mara]])("both layouts send deeply equal authority led by %s", (_name, leader) => {
    const context = job(5, v13, leader);
    const before = plan(context, v13), after = plan(context, v13, "stable-prefix-v1");
    expect(Object.hasOwn(sent(after), "pointOfViewHistory")).toBe(leader === mara);
    expect(sent(after)).toEqual(sent(before));
    expect(Object.keys(sent(after))).toEqual([
      "authoritativeRules", "worldCanon", "protectedFacts", "protectedFactsOmitted", "storyLedger", "selectedCharacterId", "selectedCharacterAuthority",
      "pointOfViewSituation", ...(leader === mara ? ["pointOfViewHistory"] : []), "cast", "worldReferences", "currentContinuity", "chronicle", "recentTurns", "currentScene"
    ]);
    // The measured request is the one that is sent.
    expect(after.contextPlan.serializedRequest).toBe(serializeProviderRequest(plannerProvider(), { systemPrompt: "System", input: after.storyInput }).body);
  });

  it("both layouts yield the same sent fact ids", () => {
    const context = job(5, v13);
    const ids = (layout?: "stable-prefix-v1") => sentCanonicalFactIds(plan(context, v13, layout).contextPlan.serializedRequest).sort();
    expect(ids("stable-prefix-v1")).toEqual([1, 2, 3, 4, 905].map(factId));
    expect(ids("stable-prefix-v1")).toEqual(ids());
  });

  it.each([["a later turn", alden], ["a first switch", mara]])("%s keeps the prefix through the last earlier fact", (_name, nextLeader) => {
    const prefix = (layout?: "stable-prefix-v1") => sharedPrefix(plan(job(5, v13), v13, layout).storyInput, plan(job(6, v13, nextLeader), v13, layout).storyInput);
    expect(prefix("stable-prefix-v1")).toContain(factText(4));
    expect(prefix()).not.toContain(factText(1));
  });

  it.each([
    [HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, alden, "7b3385b98572cd83532a8502c43aa1919d35dfed8bac686ce2e4c84c951b5ab5"],
    [HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, mara, "15f8a6464abdbfd004b96a1313fa76885fee157114865ed988a448212ea1f1eb"],
    [v13, alden, "7b3385b98572cd83532a8502c43aa1919d35dfed8bac686ce2e4c84c951b5ab5"],
    [v13, mara, "15f8a6464abdbfd004b96a1313fa76885fee157114865ed988a448212ea1f1eb"]
  ])("a job without a layout sends the bytes it sent before (%s, led by %s)", (protocol, leader, recorded) => {
    const context = job(5, protocol, leader);
    expect(sha256(plan(context, protocol).contextPlan.serializedRequest)).toBe(recorded);
    expect(plan(context, protocol, null).storyInput).toBe(plan(context, protocol).storyInput);
  });

  /** The cast block with the marker that every new job freezes, or as a job from before the marker sends it. */
  const planCast = (context: any, castWireRevision?: 1 | 2, protocol = v13) => planGenerationPromptContext(context, plannerProvider(), "System", "Open the door.", [],
    { profile: "brief", minWords: 100, maxWords: 120 }, "action", 32_000, 31_900, "attempt", "story_memory", defaultStoryMemoryPolicy("r2"),
    undefined, undefined, undefined, protocol, false, "stable-prefix-v1", 2, undefined, castWireRevision);

  it.each([
    [alden, "40c4aa29b215f25574651aef5dce7385c535ae6742b1670eaec0e697015eef6c", "6c0c44c8f8a74d6522edda992448abea5ff577a3739335a28c56f22adbcbfcf4"],
    [mara, "17187f7aaceb0a7682cf46605bdb3167997c7e0a3c9f49b8b94608fb7a8cc8ad", "2cd0936a1afa0152e446da8f22907411ae1ce337accf6cca4803d3a1e3b52bb2"]
  ])("a job without a cast wire revision sends and records the bytes it did before (led by %s)", (leader, request, manifest) => {
    const planned = planCast(job(5, v13, leader));
    expect(planned.storyInput).toContain('"evidenceId":"seed:');
    expect([sha256(planned.contextPlan.serializedRequest), planned.sourceManifest!.manifestHash]).toEqual([request, manifest]);
    expect(planCast(job(5, v13, leader), 1).sourceManifest).toEqual(planned.sourceManifest);
  });

  it.each([["the Starting Character", alden], ["a switched character", mara]])("cast wire revision 2 sends everything except the evidence IDs, and the reviewer keeps its evidence (led by %s)", (_name, leader) => {
    const context = job(5, v13, leader), other = leader === alden ? mara : alden;
    const before = planCast(context), after = planCast(context, 2);
    const withoutIds = sent(before) as any;
    for (const character of withoutIds.cast.characters) for (const field of character.fields) delete field.evidenceId;
    expect(sent(after)).toEqual(withoutIds);
    expect(after.contextPlan.serializedRequest).not.toMatch(/evidenceId|seed:/u);
    expect(sentCanonicalFactIds(after.contextPlan.serializedRequest)).toEqual(sentCanonicalFactIds(before.contextPlan.serializedRequest));

    const cast = (planned: typeof after) => planned.sourceManifest!.entries.filter((entry) => entry.selectionGroup === "cast");
    // The same sources in the same roles, still required for a review.
    const identity = (entry: ReturnType<typeof cast>[number]) => ({ path: entry.sourcePath, role: entry.semanticRole, id: entry.source.id, revision: entry.source.revision, turn: entry.source.turnNumber });
    expect(cast(after).map(identity)).toEqual(cast(before).map(identity));
    const field = cast(after).find((entry) => entry.sourcePath === "/cast/characters/0/fields/0")!;
    expect(field.source.id).toBe(`${other}:seed:${other}:5`);
    expect(JSON.parse(field.content)).toEqual({ field: "story.role", value: `${names[other]}'s role at turn 5`, authority: "authored", source: { kind: "world" } });
    for (const entry of cast(after)) expect(after.sourceManifest!.requiredReviewEvidenceIds).toContain(entry.id);
    // The review reads what the writer read, so it shows no such ID either.
    expect(after.sourceManifest!.entries.every((entry) => !/evidenceId|seed:/u.test(entry.content))).toBe(true);
    const manifest = { ...after.sourceManifest!, attemptId: alden };
    const bound = { ...manifest, manifestHash: generationEvidenceManifestHash(manifest) };
    expect(bindManifestToProducingRequest(bound, after.contextPlan.serializedRequest).entries).toEqual(after.sourceManifest!.entries);
  });
});

describe("counting Chronicle records without a complete request for each", () => {
  const providers = [
    ["openai_compatible", { providerType: "openai_compatible" }],
    ["OpenRouter with a cache marker", { providerType: "openrouter", dialectRevision: 6, cacheMarkerModel: "model" }],
    ["Anthropic with a cache breakpoint", { providerType: "anthropic", dialectRevision: 6 }],
    ["OpenAI with an explicit cache prefix", { providerType: "openai", dialectRevision: 6, model: "gpt-5.6" }],
    ["LM Studio", { providerType: "lmstudio", dialectRevision: 6 }]
  ] as const;
  const prompts = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
    continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
  const clue = "The compass is under the pier.";

  function records(count: number, seed: number): GenerationContextCandidate[] {
    const random = seededRandom(seed);
    const phrases = ["The keeper waits.", "\"Stay,\" she said.\n\nThe door closed.", "雪の門が開く。", "A café — closed 🧭.", "C:\\harbor\\log", "\ud800", "b".repeat(64), "It's 7 o'clock;"];
    const prose = (length: number) => Array.from({ length }, () => random.pick(phrases)).join(" ");
    return Array.from({ length: count }, (_, index) => {
      const ordinal = 1 + random.below(count);
      const rank = random.below(count);
      if (random.below(3)) return { id: `fact-${index}`, turnId: `fact-turn-${index}`, ordinal, kind: "canonical_fact", content: prose(1 + random.below(6)), tokenEstimate: 12, rank };
      const acceptedNarration = `${prose(20 + random.below(120))} ${clue} ${prose(20)}`;
      const content = `Turn ${ordinal}\nPlayer action: Wait ${index}.\nNarration: ${acceptedNarration}`;
      const normalized = normalizeStoryEvidenceSource(content);
      const start = normalized.indexOf(clue);
      return { id: `turn-${index}`, turnId: `source-${index}`, ordinal, kind: "turn_fiction", content, tokenEstimate: estimateStoryTokens(content), rank,
        acceptedTurn: { inputMode: "action" as const, intent: `Wait ${index}.`, acceptedNarration },
        ...(random.below(2) ? { narrativeSource: { normalizationVersion: "story-fiction-source-v1" as const, sourceHash: sha256(normalized), spans: [{ start, end: start + clue.length }] } } : {}) };
    });
  }

  type Case = Readonly<{ memory: "off" | "legacy job" | "on" | "on, older job" | "on, with review"; provider?: object; count?: number; context?: number; input?: number; reviewInput?: number; split?: boolean }>;
  function plan({ memory, provider: profile = {}, count = 60, context: contextLimit = 9_000, input = 90_000, reviewInput = 90_000, split = false }: Case) {
    const storyMemory = memory.startsWith("on");
    const context: any = storyMemory ? recentContext() : plannerContext(null, memory === "off" ? "v3" : "legacy");
    context.candidates = records(count, count + contextLimit);
    if (storyMemory) {
      context.baseIdentity.baseTurnNumber = 4;
      context.authority.worldReferenceSource = { worldVersionId: "11111111-1111-4111-8111-111111111111",
        worldContent: { entities: [{ id: "relay", name: "Sable Relay", description: "The Sable Relay remembers every oath." }] } };
    }
    const provider = { ...plannerProvider() as any, ...profile };
    const reviewed = memory === "on, with review";
    let reviews = 0;
    planning.requests = 0;
    const planned = planGenerationPromptContext(context, provider, "System", "Ask the Sable Relay.", ["The door opens."], { profile: "brief", minWords: 100, maxWords: 120 }, "action",
      contextLimit, input, "22222222-2222-4222-8222-222222222222", storyMemory ? "story_memory" : "legacy",
      storyMemory ? storyMemoryPolicySchema.parse({ ...defaultStoryMemoryPolicy("r3"), continuityReview: reviewed ? "enforce" : "off" }) : undefined, undefined,
      reviewed ? (manifest) => {
        reviews++;
        return measureContinuityReviewPlanning({ provider, manifest, producingRequestHash: manifest.producingRequestHash, promptSnapshot: prompts,
          reviewMode: "enforce", direction: "Ask the Sable Relay.", candidateOutputTokens: 100 });
      } : undefined, reviewInput, storyMemory ? "current-continuity-v3" : undefined, false, null, memory === "on" || reviewed ? 2 : 1,
      split ? withoutFollowUps : undefined);
    return { planned, requests: planning.requests, reviews };
  }
  // The second way measures every block with a complete request, which takes seconds on a busy computer.
  function planBothWays(input: Case) {
    const counted = plan(input);
    planning.measureEveryBlock = true;
    try { return { counted, measured: plan(input) }; } finally { planning.measureEveryBlock = false; }
  }
  const reasons = (planned: ReturnType<typeof plan>["planned"]) => [...new Set(planned.contextPlan.omitted.map((block) => block.reason))];

  it.each(providers.flatMap(([name, provider]) => (["off", "on, with review"] as const).map((memory) => [name, memory, provider] as const)))(
    "sends the same bytes to %s with Story Memory %s", (_name, memory, provider) => {
      const { counted, measured } = planBothWays({ memory, provider });
      expect(counted.planned).toEqual(measured.planned);
      expect(reasons(counted.planned)).toEqual(["context_limit"]);
      expect(counted.planned.promptContext.chronicle.length).toBeGreaterThan(5);
      expect(counted.requests).toBeLessThan(measured.requests / 3);
    }, 30_000);

  it.each<[string, Case, string[]]>([
    ["everything fits", { memory: "off", context: 200_000, input: 400_000 }, []],
    ["the request is the limit", { memory: "off", context: 200_000, input: 14_000 }, ["request_limit"]],
    ["a turn is split", { memory: "off", split: true }, ["context_limit"]],
    ["the job is from before character authority", { memory: "legacy job" }, ["context_limit"]],
    ["records have typed intents and excerpts", { memory: "on" }, ["context_limit"]],
    ["the job is from before typed intents", { memory: "on, older job" }, ["context_limit"]],
    ["the review is the limit", { memory: "on, with review", context: 200_000, input: 400_000, reviewInput: 24_000 }, ["request_limit"]],
    ["nothing optional fits", { memory: "off", context: 260, count: 12 }, ["context_limit"]]
  ])("makes the same plan when %s", (_name, input, expected) => {
    const { counted, measured } = planBothWays(input);
    expect(counted.planned).toEqual(measured.planned);
    expect(reasons(counted.planned)).toEqual(expected);
  }, 30_000);

  it("sends excerpts through the same route", () => {
    const { planned } = plan({ memory: "on" });
    expect(planned.layerDiagnostics.excerptsPartial).toBeGreaterThan(0);
    expect(planned.layerDiagnostics.excerptsComplete).toBeGreaterThan(0);
  });

  it.each(["off", "on", "on, with review"] as const)("needs no more complete requests for a longer history with Story Memory %s", (memory) => {
    const short = plan({ memory, count: 40 });
    const long = plan({ memory, count: 400 });
    expect(long.planned.contextPlan.omitted.length).toBeGreaterThan(200);
    expect(long.requests).toBe(short.requests);
    expect(long.reviews).toBe(short.reviews);
    if (memory === "off") expect(long.requests).toBe(3);
  });
});
