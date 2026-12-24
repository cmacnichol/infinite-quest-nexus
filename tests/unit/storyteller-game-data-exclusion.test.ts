import { describe, expect, it, vi } from "vitest";
import { planGenerationPromptContext } from "../../services/runtime/src/generation-context-planner.js";
import { choiceRepairPreparedRequest } from "../../services/runtime/src/generation-executor-adapter.js";
import { prepareContinuityRepair, prepareContinuityReview } from "../../services/runtime/src/story-continuity-review-adapter.js";
import { prepareCastDiscoveryExecution, createCastDiscoveryExtractor } from "../../services/runtime/src/campaign-cast-discovery-adapter.js";
import { buildCastFleshOutInput } from "../../services/runtime/src/cast-flesh-out.js";
import { buildSceneSuggestionInput } from "../../services/runtime/src/cast-scene-suggestions.js";
import { organizeCampaignCharacterProfileForOwner } from "../../services/runtime/src/provider-character-organization-adapter.js";
import { castPortraitAppearance, characterPortraitPrompt } from "../../packages/domain/src/character-portrait.js";
import { buildCastDiscoverySource } from "../../packages/domain/src/campaign-cast-discovery.js";
import { generationStagePolicy } from "../../packages/domain/src/campaign-generation-policy.js";
import { storytellerTrackersInactive } from "../../packages/contracts/src/campaign-generation-policy.js";
import { currentStoryOnlyGenerationPolicy, storyOnlyPromptSnapshot } from "../../packages/story-engine/src/story-only-prompt.js";
import { CONTINUITY_REVIEW_PROMPT_CATALOG, PROMPT_TEMPLATE_CATALOG } from "../../packages/contracts/src/prompt-library.js";
import { storyTurnOutputSchema } from "../../packages/contracts/src/story-prompt.js";
import { characterProfileSchema } from "../../packages/contracts/src/world-library.js";
import { defaultStoryMemoryPolicy } from "../../packages/contracts/src/story-memory-policy.js";
import { createStoryEvidence, generationEvidenceManifestHash } from "../../packages/application/src/memory/generation-context.js";
import { serializeProviderRequest } from "../../packages/story-engine/src/index.js";
import { sha256 } from "../../packages/domain/src/text.js";
import type { PreparedAuthoringTextExecutor } from "../../services/runtime/src/authoring-text-execution-preparation.js";
import type { CastDiscoveryClaim } from "../../packages/application/src/campaign-cast/discovery.js";
import type { RuntimeTextExecution } from "../../services/runtime/src/provider-credential-transport-adapter.js";
import type { MemoryGenerationAuthorityContext } from "../../packages/application/src/index.js";
import { withAuxiliaryText } from "../helpers/auxiliary-text.js";

const SENTINELS = ["SENTINEL_STAT_STRENGTH_17", "SENTINEL_TRIGGER_AMBUSH", "SENTINEL_PENDING_EVENT_FLOOD", "SENTINEL_TRACKER_WEST_DOOR"] as const;
const id = "11111111-1111-4111-8111-111111111111";

const stats = [{ id: "strength", name: "SENTINEL_STAT_STRENGTH_17", value: 17 }];
const triggers = [{ id: "ambush", label: "SENTINEL_TRIGGER_AMBUSH", timing: "before", condition: "SENTINEL_TRIGGER_AMBUSH", effect: "Ambush." }];
const pending = [{ id: "flood", name: "SENTINEL_PENDING_EVENT_FLOOD", instructions: "SENTINEL_PENDING_EVENT_FLOOD" }];
const trackers = [{ id: "west-door", name: "west door", value: "closed", rules: "SENTINEL_TRACKER_WEST_DOOR" }];

function expectNoGameData(text: string) {
  for (const sentinel of SENTINELS) expect(text, sentinel).not.toContain(sentinel);
}
function expectAllGameData(text: string) {
  for (const sentinel of SENTINELS) expect(text, sentinel).toContain(sentinel);
}

function storyContext(version: "legacy" | "v3"): MemoryGenerationAuthorityContext {
  const baseIdentity = version === "v3"
    ? { version: "generation-base-v3", operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null, characterProfileRevision: 1, characterProfileFingerprint: "b".repeat(64) }
    : { operationKind: "append", expectedTurnNumber: 1, baseTurnNumber: 0, campaignActiveTurnNumber: 0, campaignStateRevision: 1, stateEditRevision: null, narrationCorrectionRevision: null, baseTurnId: null, stateFingerprint: "a".repeat(64), narrationFingerprint: null };
  const mechanics = { rpgStats: stats, eventTriggers: triggers, pendingEventTriggers: pending, defaultTriggers: triggers };
  return {
    authority: {
      rules: ["World rule."], worldCanon: { title: "World", ...mechanics, trackers }, selectedCharacterId: "mira",
      // The Starting Character profile carries the stat and trigger sentinels.
      ...(version === "v3" ? { characterAuthority: { name: "Mira", profile: { identity: { aliases: [] } }, ...mechanics, trackers } } : {}),
      currentContinuity: { continuitySummary: "", scratchpad: "", canonicalFacts: [], openThreads: [], trackers, ...mechanics },
      scratchpad: "", openThreads: [], canonicalFacts: [], trackers, ...mechanics, latestTurn: null
    }, candidates: [], baseIdentity
  } as unknown as MemoryGenerationAuthorityContext;
}
const provider = { id: "provider", providerType: "openai_compatible", model: "model", contextWindowTokens: 100_000, maxOutputTokens: 100, temperature: 0, requestTimeoutMs: 1_000, configuration: {} } as never;
const length = { profile: "brief", minWords: 100, maxWords: 120 } as never;

function storyRequest(version: "legacy" | "v3", route: "legacy" | "story_memory", trackersInactive: boolean) {
  const planned = planGenerationPromptContext(storyContext(version), provider, "System", "Set the scene.", [], length, "scene", 32_000, 31_900, "attempt",
    route, route === "story_memory" ? defaultStoryMemoryPolicy("r2") : undefined, undefined, undefined, undefined, undefined, trackersInactive);
  const body = serializeProviderRequest({ ...(provider as object), baseUrl: "" } as never, { systemPrompt: "System", input: planned.storyInput }).body;
  return { planned, body };
}

describe("Storyteller prompts carry no game data", () => {
  const v2 = currentStoryOnlyGenerationPolicy();

  it("freezes the Storyteller policy that turns trackers off, and its stage policy makes no assessment request", () => {
    expect(storytellerTrackersInactive(v2)).toBe(true);
    expect(storytellerTrackersInactive(null)).toBe(false);
    expect(storytellerTrackersInactive({ ...v2, protocolVersion: "story-only-v1", prompts: storyOnlyPromptSnapshot("story-only-v1") })).toBe(false);
    expect(generationStagePolicy("story_only")).toMatchObject({ allowRpgAssessment: false, allowEventEvaluation: false, allowSceneCoverage: false });
  });

  describe("story turn", () => {
    it.each([
      ["legacy", "legacy"], ["v3", "legacy"], ["legacy", "story_memory"], ["v3", "story_memory"]
    ] as const)("sends no sentinel for a %s context on the %s route under the v2 policy", (version, route) => {
      const { planned, body } = storyRequest(version, route, storytellerTrackersInactive(v2));
      expectNoGameData(body);
      expectNoGameData(planned.storyInput);
      expectNoGameData(planned.contextPlan.serializedRequest);
    });

    it("keeps the Game and v1 behaviour: trackers are still sent when the flag is off", () => {
      const game = storyRequest("v3", "story_memory", false).body;
      expect(game).toContain("SENTINEL_TRACKER_WEST_DOOR");
      expect(game).not.toContain("SENTINEL_STAT_STRENGTH_17");
      expect(game).not.toContain("SENTINEL_TRIGGER_AMBUSH");
      expect(game).not.toContain("SENTINEL_PENDING_EVENT_FLOOD");
    });

    it("the reviewer evidence manifest of a v2 request carries no sentinel", () => {
      const { planned } = storyRequest("v3", "story_memory", true);
      expectNoGameData(JSON.stringify(planned.sourceManifest));
    });

    it.each([
      ["legacy", "legacy"], ["v3", "story_memory"]
    ] as const)("projects mechanics out of the Point-of-View situation for a %s context on the %s route", (version, route) => {
      const context = storyContext(version);
      // The block arrives unprojected here, with private mechanics keys a reader would never write.
      Object.assign(context.authority, { pointOfViewSituation: {
        version: "point-of-view-situation-v1", characterId: id, name: "Mira", asOfTurn: 0,
        rpgStats: stats, eventTriggers: triggers, trackers,
        fields: [
          { field: "state.condition", value: "Her ankle is sprained. DC 15 Strength save to keep walking.", source: "observation", turnNumber: 0, rpgStats: stats },
          { field: "state.location", value: "DC 15 Strength save", source: "user_edit", turnNumber: 0 },
          { field: "state.clothing", value: "A grey cloak.", source: "user_edit", turnNumber: 0, trackers }
        ]
      } });
      const planned = planGenerationPromptContext(context, provider, "System", "Set the scene.", [], length, "scene", 32_000, 31_900, "attempt",
        route, route === "story_memory" ? defaultStoryMemoryPolicy("r2") : undefined, undefined, undefined, undefined, undefined, storytellerTrackersInactive(v2));
      const body = serializeProviderRequest({ ...(provider as object), baseUrl: "" } as never, { systemPrompt: "System", input: planned.storyInput }).body;
      for (const text of [body, planned.storyInput, planned.contextPlan.serializedRequest]) {
        expect(text).not.toContain("DC 15");
        expectNoGameData(text);
      }
      expect(JSON.parse(planned.storyInput).authoritative_context.pointOfViewSituation).toEqual({
        version: "point-of-view-situation-v1", characterId: id, name: "Mira", asOfTurn: 0,
        fields: [
          { field: "state.condition", value: "Her ankle is sprained.", source: "observation", turnNumber: 0 },
          { field: "state.clothing", value: "A grey cloak.", source: "user_edit", turnNumber: 0 }
        ]
      });
    });
  });

  it("choice repair", () => {
    const base = storyTurnOutputSchema.parse({ narration: "Mira waits.", choices: ["Wait", "Go", "Look", "Listen"], custom_action_suggestion: "Wait", scratchpad: "SENTINEL_STAT_STRENGTH_17",
      tracker_updates: [{ name: "west door", value: "SENTINEL_TRACKER_WEST_DOOR" }], image_prompt: "Lighthouse", continuity_summary: "Mira waits.", canonical_facts: [], canonical_fact_updates: [], superseded_facts: [], open_threads: [] });
    const { choices: _choices, custom_action_suggestion: _suggestion, ...withoutChoices } = base;
    const request = choiceRepairPreparedRequest({ ...(provider as object), baseUrl: "" } as never, {} as never, v2.prompts.choiceRepairSystem, withoutChoices, "json_object");
    expect(request.body).toContain("Mira waits.");
    expectNoGameData(request.body);
  });

  describe("continuity review", () => {
    const entry = createStoryEvidence({ source: { kind: "state_edit", id: "state", revision: "1", turnNumber: 1 }, semanticRole: "current_continuity", rank: 0, selectionGroup: "protected", sourcePath: "/text", normalizationVersion: "fiction-safe-json-v1", form: "complete", spans: [], canonicalFactId: null }, { text: "Mira waits at the lighthouse." });
    const requestHash = sha256("producing-request");
    const body = { version: "generation-evidence-v1" as const, attemptId: "00000000-0000-4000-8000-000000000001", producingRequestHash: requestHash, entries: [entry], requiredReviewEvidenceIds: [entry.id] };
    const manifest = { ...body, manifestHash: generationEvidenceManifestHash(body) };
    const draft = storyTurnOutputSchema.parse({ narration: "Mira waits.", choices: ["Wait", "Go", "Look", "Listen"], custom_action_suggestion: "Wait", scratchpad: "private", image_prompt: "Lighthouse", continuity_summary: "Mira waits.",
      canonical_facts: [], canonical_fact_updates: [], superseded_facts: [], open_threads: [], tracker_updates: [{ name: "west door", value: "SENTINEL_TRACKER_WEST_DOOR" }] });
    const reviewProvider = { id: "p", name: "Fake", providerRole: "text", providerType: "openai_compatible", model: "test", contextWindowTokens: 32000, maxOutputTokens: 1000, temperature: 0, requestTimeoutMs: 1000, configuration: {}, execute: vi.fn() } as const;
    const promptSnapshot = { version: 2, templates: Object.fromEntries(Object.entries(PROMPT_TEMPLATE_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped" }])),
      continuityReview: Object.fromEntries(Object.entries(CONTINUITY_REVIEW_PROMPT_CATALOG).map(([key, value]) => [key, { content: value.defaultContent, hash: sha256(value.defaultContent), source: "shipped", protocolIdentity: value.protocolIdentity }])) };
    const review = (trackersInactive: boolean) => prepareContinuityReview({ provider: reviewProvider, manifest, producingRequestHash: requestHash, promptSnapshot, reviewMode: "observe", direction: "Wait", draft, trackersInactive }).body;
    const repair = (trackersInactive: boolean) => prepareContinuityRepair({ provider: reviewProvider, manifest, promptSnapshot, writerSystemPrompt: "Writer system prompt.", direction: "Wait", rejectedDraft: draft, findings: [], trackersInactive }).body;

    it("sends no tracker update to the reviewer or the repair under v2", () => {
      expectNoGameData(review(true));
      expectNoGameData(repair(true));
    });
    it("keeps sending tracker updates for Game and v1 jobs", () => {
      expect(review(false)).toContain("SENTINEL_TRACKER_WEST_DOOR");
      expect(repair(false)).toContain("SENTINEL_TRACKER_WEST_DOOR");
    });
  });

  it("cast discovery", async () => {
    const execution: RuntimeTextExecution = { id, name: "Fixture", providerRole: "text", providerType: "openrouter", model: "fixture",
      contextWindowTokens: 32768, maxOutputTokens: 2048, temperature: 0.2, requestTimeoutMs: 120000, configuration: {},
      executionRevision: "revision", authorityRevision: "authority", endpointIdentity: "endpoint",
      textSelection: { kind: "openrouter_preset", slug: "fixture" }, execute: vi.fn() };
    const ports = { resolvePreset: vi.fn(async () => ({ slug: "fixture", name: "Fixture", versionId: "v1", version: 1, configHash: "a".repeat(64), config: { model: "frozen-model" }, systemPrompt: "Frozen preset." })),
      discoverModels: vi.fn(async () => [{ id: "frozen-model", contextWindowTokens: 32768, maxOutputTokens: 2048 }]) };
    const scope = { ownerUserId: id, campaignId: id };
    // The Starting Character's stored profile carries the stat and trigger sentinels beside its fiction fields.
    const startingCharacter = { id, name: "Mara", aliases: [], origin: { kind: "protagonist" }, pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0, lastMentionedTurn: null,
      profile: { "story.role": "A lighthouse keeper.", rpgStats: stats, defaultTriggers: triggers, eventTriggers: triggers, pendingEventTriggers: pending, trackers },
      campaignProfile: { ...characterProfileSchema.parse({}), rpgStats: stats, defaultTriggers: triggers } };
    const claim = { id, scope, execution: await prepareCastDiscoveryExecution({ ownerUserId: id, execution, ports }), chunkOrdinal: 0, chunkCount: 1, attempt: 1, leaseToken: id, output: null,
      source: buildCastDiscoverySource({ scope, turnId: id, turnNumber: 1, narrationRevision: 0, timelineRevision: 0, narration: "Mara waits at the lighthouse." }),
      identities: { revision: 0, characters: [startingCharacter], worldVersionId: id, worldCharacters: [] } } as unknown as CastDiscoveryClaim;
    const execute = vi.fn<PreparedAuthoringTextExecutor["execute"]>(async () => ({ content: '{"version":1,"characters":[]}', responseId: "fixture", finishReason: "stop", outputLimited: false,
      modelInstanceId: "fixture", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {} }));
    await createCastDiscoveryExtractor({ executor: { execute } }).extract(claim);
    const sent = execute.mock.calls[0]![0].preparedRequest!.body;
    expect(sent).toContain("A lighthouse keeper.");
    expectNoGameData(sent);
  });

  it("Flesh out and the suggestions for a scene", () => {
    const mechanics = { rpgStats: stats, defaultTriggers: triggers, eventTriggers: triggers, pendingEventTriggers: pending, trackers };
    const boundary = { turnNumber: 1, timelineRevision: 0 };
    const source = { boundary, castRevision: 1, textProviderProfileId: null, storyStyle: "Slow.", latestScene: "Mara waits.", worldContent: { ...mechanics, world: { premise: "A lighthouse coast.", ...mechanics }, playableCharacters: [{ id: "mara", name: "Mara", ...mechanics }] } };
    const character = { id, name: "Mara", aliases: [], origin: { kind: "protagonist", selectedCharacterId: null }, pinned: true, ignored: false, revision: 1, firstObservedTurn: 0, lastObservedTurn: 0, profile: { "story.role": "Keeper", ...mechanics } };
    for (const starting of [null, { profile: { ...characterProfileSchema.parse({ story: { background: "Raised here." } }), ...mechanics }, revision: 1 }]) {
      const sent = JSON.stringify(buildCastFleshOutInput({ ...source, character, evidence: [], observedPaths: [], starting, you: { world: "Mara", latestScene: "Mara" } } as never, "Older"));
      expect(sent).toContain("A lighthouse coast."); expectNoGameData(sent);
    }
    const scene = JSON.stringify(buildSceneSuggestionInput({ ...source, knownNames: ["Mara"], nonCharacterRules: [], location: "Pier", ...mechanics } as never, "A sailor"));
    expect(scene).toContain("Mara waits."); expectNoGameData(scene);
  });

  it("character portraits", () => {
    const mechanics = { rpgStats: stats, defaultTriggers: triggers, eventTriggers: triggers, pendingEventTriggers: pending, trackers };
    const authored = { ...characterProfileSchema.parse({ appearance: { eyes: "Grey" } }), ...mechanics };
    const person = { profile: { "appearance.hair": "Black", ...mechanics }, campaignProfile: { ...authored, appearance: { ...authored.appearance, ...mechanics } } } as never;
    const sent = characterPortraitPrompt({ name: "Mara", appearance: castPortraitAppearance(person), genre: "Mystery", tone: "Quiet", ...mechanics });
    expect(sent).toContain("Grey"); expect(sent).toContain("Black"); expectNoGameData(sent);
  });

  describe("character Organize", () => {
    function organizer(turnControlStyle: string) {
      const requests: string[] = [];
      const queries: string[] = [];
      const pool = { query: vi.fn(async (sql: string) => {
        queries.push(sql);
        return { rows: [{ character_profile_revision: 1, text_provider_profile_id: null, turn_control_style: turnControlStyle, world_id: id,
          world_content: { world: { title: "World", genre: "g", tone: "t", premise: "p", backgroundStory: "b" }, entities: [], relationships: [] },
          rpg_stats: stats, default_triggers: triggers, trackers }] };
      }) };
      const providers = withAuxiliaryText({
        resolution: { resolveDirect: async () => ({ status: "resolved", providerProfileId: "provider", model: "model" }) },
        execution: { text: async () => ({ execute: async (request: { input: string; systemPrompt: string }) => {
          requests.push(request.input);
          return { content: JSON.stringify({ candidate: characterProfileSchema.parse({}), evidence: [], unassignedText: [], conflicts: [], warnings: [] }),
            responseId: "r", finishReason: "stop", outputLimited: false, modelInstanceId: "m", usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, reportedCost: null, rawMetadata: {} };
        } }) },
        prompts: { loadCharacterOrganizationPromptSnapshot: async () => ({ snapshot: {} }) },
        promptTools: { content: () => "Organize supplied character facts." }
      }) as never;
      const run = () => organizeCampaignCharacterProfileForOwner(pool as never, id, id, { expectedRevision: 1, character: {
        id: "character-one", name: "Character One", characterText: "Character One wears a blue coat.", campaignUse: "playable", startingCastDefault: true,
        alwaysInContext: false, rpgStats: [], defaultTriggers: [], source: {} } } as never, providers);
      return { run, requests, queries };
    }

    it("sends no stats, triggers or trackers for a Storyteller campaign and never writes", async () => {
      const storyteller = organizer("flexible_scene");
      await storyteller.run();
      expect(storyteller.requests).toHaveLength(1);
      expectNoGameData(storyteller.requests[0]!);
      expect(JSON.parse(storyteller.requests[0]!).sources).toMatchObject({ rpgStats: "[]", defaultTriggers: "[]" });
      expect(storyteller.queries.every((sql) => /^\s*SELECT/iu.test(sql))).toBe(true);
    });

    it.each(["action_only", "flexible_action"])("still sends the stored mechanics for a Game campaign (%s)", async (style) => {
      const game = organizer(style);
      await game.run();
      const sent = game.requests[0]!;
      expect(sent).toContain("SENTINEL_STAT_STRENGTH_17");
      expect(sent).toContain("SENTINEL_TRIGGER_AMBUSH");
      expect(sent).toContain("SENTINEL_TRACKER_WEST_DOOR");
    });
  });
});
