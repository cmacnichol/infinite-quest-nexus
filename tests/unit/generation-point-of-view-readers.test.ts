import { describe, expect, it, vi } from "vitest";
import { resolveStoryMemoryPromptSnapshot } from "../../packages/database/src/prompt-repository.js";
import {
  CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION,
  HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, LEGACY_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION,
  isPointOfViewContextProtocol, isPointOfViewStoryProtocol, usesYieldingStateEdits, statusStoryMemoryPromptCompatibilityIdentity,
  PREVIOUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, STORY_MEMORY_CONTEXT_POLICY_VERSION, STORY_MEMORY_PROMPT_PROTOCOL_VERSION,
  pointOfViewStoryMemoryPromptCompatibilityIdentity
} from "../../packages/contracts/src/story-prompt.js";
import { castContextVersionForProtocol, isCastV2ContextProtocol, isHistoryCoverageContextProtocol, defaultStoryMemoryPolicy, storyMemoryPolicyHash, storyMemoryPolicySnapshotSchema, type StoryMemoryPolicySnapshot } from "../../packages/contracts/src/story-memory-policy.js";
import { generationPointOfViewInputSchema, generationRequestSchema, generationRetryLatestRequestSchema } from "../../packages/contracts/src/generation.js";
import { pointOfViewHistorySchema } from "../../packages/contracts/src/point-of-view.js";
import { sha256Hex } from "../../packages/contracts/src/hash.js";
import { stableStringify } from "../../packages/domain/src/text.js";
import { readPromptSnapshot } from "../../packages/contracts/src/prompt-library.js";
import { assertGenerationPointOfViewMarkers, generationJobNeedsNewerBinary, readGenerationBaseIdentity, type GenerationBaseIdentity } from "../../packages/application/src/memory/generation-context.js";

const uuid = "11111111-1111-4111-8111-111111111111";
const hash = "a".repeat(64);
const policy = defaultStoryMemoryPolicy("r2");
const common = { policy, policyHash: storyMemoryPolicyHash(policy), providerConfigurationFingerprint: hash };
const pov = { ...common, castContext: true, castDiscoveryEnabled: true,
  promptProtocol: POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION };
const legacy = { operationKind: "append", expectedTurnNumber: 2, baseTurnNumber: 1,
  campaignActiveTurnNumber: 1, campaignStateRevision: 3, stateEditRevision: 2,
  narrationCorrectionRevision: null, baseTurnId: uuid, stateFingerprint: hash, narrationFingerprint: hash };
const v3 = { ...legacy, version: "generation-base-v3", characterProfileRevision: 0, characterProfileFingerprint: hash };
const v4 = { ...v3, version: "generation-base-v4", castRevision: 4, castTimelineRevision: 2,
  castFingerprint: hash, castCoverageStartTurn: 1, castTrackedThroughTurn: 1 };
const v5 = { ...v4, version: "generation-base-v5", pointOfViewCharacterId: uuid, pointOfViewProfileFingerprint: hash };

/** Every Story Memory policy shape this binary can freeze. */
const writtenPolicies: StoryMemoryPolicySnapshot[] = [
  { ...common, promptProtocol: LEGACY_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, promptProtocol: PREVIOUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, promptProtocol: STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, promptProtocol: CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, promptProtocol: CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: HISTORY_STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, castDiscoveryEnabled: false, promptProtocol: CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, castDiscoveryEnabled: true, promptProtocol: CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: HISTORY_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, castDiscoveryEnabled: true, promptProtocol: CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION },
  { ...common, castContext: true, castDiscoveryEnabled: false, promptProtocol: CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, contextProtocol: HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION }
].map((value) => storyMemoryPolicySnapshotSchema.parse(value));

describe("point-of-view generation readers", () => {
  it("pairs story-v20-point-of-view only with current-continuity-v10 or v11 and cast context", () => {
    expect(POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION).toBe("story-v20-point-of-view");
    expect(POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION).toBe("current-continuity-v10");
    expect(HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION).toBe("current-continuity-v11");
    for (const contextProtocol of [POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION]) {
      expect(storyMemoryPolicySnapshotSchema.safeParse({ ...pov, contextProtocol }).success).toBe(true);
      expect(storyMemoryPolicySnapshotSchema.safeParse({ ...pov, contextProtocol, castDiscoveryEnabled: false }).success).toBe(true);
    }
    const { castContext: _castContext, ...withoutCast } = pov;
    expect(storyMemoryPolicySnapshotSchema.safeParse(withoutCast).success).toBe(false);
    const { castDiscoveryEnabled: _discovery, ...withoutDiscovery } = pov;
    expect(storyMemoryPolicySnapshotSchema.safeParse(withoutDiscovery).success).toBe(false);
    for (const contextProtocol of [CAST_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_V3_STORY_MEMORY_CONTEXT_POLICY_VERSION, CAST_V2_STORY_MEMORY_CONTEXT_POLICY_VERSION, STORY_MEMORY_CONTEXT_POLICY_VERSION]) {
      expect(storyMemoryPolicySnapshotSchema.safeParse({ ...pov, contextProtocol }).success).toBe(false);
    }
    for (const promptProtocol of [CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, STORY_MEMORY_PROMPT_PROTOCOL_VERSION]) {
      expect(storyMemoryPolicySnapshotSchema.safeParse({ ...pov, promptProtocol }).success).toBe(false);
    }
  });

  it("reads the point-of-view prompt compatibility identity", async () => {
    const identity = pointOfViewStoryMemoryPromptCompatibilityIdentity();
    expect(identity.startsWith(`${POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION}|`)).toBe(true);
    expect(identity.endsWith(`|${POINT_OF_VIEW_STORY_MEMORY_CONTEXT_POLICY_VERSION}`)).toBe(true);
    const shipped = await resolveStoryMemoryPromptSnapshot({ query: vi.fn().mockResolvedValue({ rows: [] }) } as never,
      { ownerUserId: uuid, scope: "application" }, "off", true, "v3") as unknown as { storyMemoryCompatibility: Record<string, unknown> };
    const status = statusStoryMemoryPromptCompatibilityIdentity();
    expect(readPromptSnapshot({ ...shipped, storyMemoryCompatibility: { ...shipped.storyMemoryCompatibility, protocolIdentity: status } }).storyMemoryCompatibility?.protocolIdentity).toBe(status);
    const snapshot = { ...shipped, storyMemoryCompatibility: { ...shipped.storyMemoryCompatibility, protocolIdentity: identity } };
    expect(readPromptSnapshot(snapshot).storyMemoryCompatibility?.protocolIdentity).toBe(identity);
    expect(() => readPromptSnapshot({ ...snapshot, storyMemoryCompatibility: { ...snapshot.storyMemoryCompatibility,
      protocolIdentity: `${identity}-unknown` } })).toThrow();
  });

  it("parses the point-of-view job input; rejects extra keys", () => {
    expect(generationPointOfViewInputSchema.parse({ characterId: uuid })).toEqual({ characterId: uuid });
    expect(generationPointOfViewInputSchema.parse({ characterId: null })).toEqual({ characterId: null });
    expect(generationPointOfViewInputSchema.safeParse({ characterId: uuid, extra: true }).success).toBe(false);
    expect(generationPointOfViewInputSchema.safeParse({ characterId: "not-a-uuid" }).success).toBe(false);
    expect(generationPointOfViewInputSchema.safeParse({}).success).toBe(false);
  });

  it("accepts an optional point of view id and keeps the request hash without one", () => {
    const body = { action: "Look around.", idempotencyKey: "pov-reader-1" };
    // Recorded before the field existed. A stored job compares this fingerprint when the same request is sent again.
    expect(sha256Hex(stableStringify(generationRequestSchema.parse(body)))).toBe("174a0c44afd819673089ab14aaa638549b640ce38617b557758fe93e9f0d7995");
    expect(sha256Hex(stableStringify(generationRetryLatestRequestSchema.parse({ ...body, expectedCurrentTurnNumber: 3 }))))
      .toBe("ef796f0eccc7e347b3041f3d03febd811c6566eab02bf2da45305459d1cf6925");
    expect(generationRequestSchema.parse({ ...body, pointOfViewCharacterId: uuid }).pointOfViewCharacterId).toBe(uuid);
    expect(generationRequestSchema.safeParse({ ...body, pointOfViewCharacterId: "not-a-uuid" }).success).toBe(false);
    // The frozen job input is still not part of the public request.
    expect(generationRequestSchema.parse({ ...body, pointOfView: { characterId: uuid } })).not.toHaveProperty("pointOfView");
  });

  it("parses a bounded point-of-view history", () => {
    const history = { version: "point-of-view-history-v1", latestTurnCharacter: "Mara",
      runs: [{ name: "Alden", fromTurn: 1, toTurn: 4 }, { name: "Mara", fromTurn: 5, toTurn: 5 }], earlier: null };
    expect(pointOfViewHistorySchema.parse(history)).toEqual(history);
    expect(pointOfViewHistorySchema.safeParse({ ...history, extra: true }).success).toBe(false);
    expect(pointOfViewHistorySchema.safeParse({ ...history, runs: Array.from({ length: 25 }, () => history.runs[0]) }).success).toBe(false);
  });

  it("runs every job this binary writes, and refuses an incomplete point of view", () => {
    const povPolicy = storyMemoryPolicySnapshotSchema.parse(pov), base = readGenerationBaseIdentity(v4), povBase = readGenerationBaseIdentity({ ...v5, pointOfViewCharacterId: uuid });
    const other = "00000000-0000-4000-8000-00000000000f";
    const unswitched = [legacy, v3, v4].flatMap((value) => [null, ...writtenPolicies].flatMap((storyMemoryPolicy) => [null, { characterId: null }]
      .map((pointOfView) => ({ storyMemoryPolicy, baseIdentity: readGenerationBaseIdentity(value), pointOfView }))));
    for (const job of [...unswitched, { storyMemoryPolicy: povPolicy, baseIdentity: povBase, pointOfView: { characterId: uuid } }]) {
      expect(generationJobNeedsNewerBinary(job)).toBe(false);
      expect(() => assertGenerationPointOfViewMarkers(job)).not.toThrow();
    }
    for (const [storyMemoryPolicy, baseIdentity, characterId] of [[povPolicy, base, null], [povPolicy, povBase, null], [povPolicy, base, uuid], [povPolicy, povBase, other],
      [writtenPolicies[7]!, povBase, uuid], [writtenPolicies[7]!, base, uuid], [null, povBase, null], [povPolicy, readGenerationBaseIdentity({ ...v5, pointOfViewCharacterId: null }), null]] as const) {
      expect(() => assertGenerationPointOfViewMarkers({ storyMemoryPolicy, baseIdentity, pointOfView: { characterId } })).toThrow("point of view is incomplete");
    }
  });

  it.each([
    ["current-continuity-v3", "cast-context-v1", false, false, false],
    ["current-continuity-v4", "cast-context-v1", false, false, false],
    ["current-continuity-v5", "cast-context-v1", true, false, false],
    ["current-continuity-v6", "cast-context-v2", false, false, false],
    ["current-continuity-v7", "cast-context-v2", true, false, false],
    ["current-continuity-v8", "cast-context-v2", false, true, false],
    ["current-continuity-v9", "cast-context-v2", true, true, false],
    ["current-continuity-v10", "cast-context-v2", false, true, true],
    ["current-continuity-v11", "cast-context-v2", true, true, true],
    ["current-continuity-v12", "cast-context-v3", false, true, true],
    ["current-continuity-v13", "cast-context-v3", true, true, true]
  ])("every context protocol has the expected cast snapshot version: %s", (protocol, version, history, yields, pointOfView) => {
    expect(castContextVersionForProtocol(protocol)).toBe(version);
    expect(isCastV2ContextProtocol(protocol)).toBe(version !== "cast-context-v1");
    expect(isHistoryCoverageContextProtocol(protocol)).toBe(history);
    expect(usesYieldingStateEdits(protocol)).toBe(yields);
    expect(isPointOfViewContextProtocol(protocol)).toBe(pointOfView);
  });

  it("runs a v21 generation job with v12 or v13 only", () => {
    expect(isPointOfViewStoryProtocol(STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION)).toBe(true);
    const status = { ...pov, promptProtocol: STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION };
    for (const contextProtocol of [STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION, HISTORY_STATUS_STORY_MEMORY_CONTEXT_POLICY_VERSION]) {
      const storyMemoryPolicy = storyMemoryPolicySnapshotSchema.parse({ ...status, contextProtocol });
      const markers = { storyMemoryPolicy, baseIdentity: readGenerationBaseIdentity(v5), pointOfView: { characterId: uuid } };
      expect(generationJobNeedsNewerBinary(markers)).toBe(false);
      expect(() => assertGenerationPointOfViewMarkers(markers)).not.toThrow();
      expect(() => assertGenerationPointOfViewMarkers({ ...markers, pointOfView: { characterId: null } })).toThrow();
      // v21 pairs only with v12 and v13, and they only with v21.
      expect(storyMemoryPolicySnapshotSchema.safeParse({ ...pov, contextProtocol }).success).toBe(false);
      const { castDiscoveryEnabled: _discovery, ...withoutDiscovery } = { ...status, contextProtocol };
      expect(storyMemoryPolicySnapshotSchema.safeParse(withoutDiscovery).success).toBe(false);
    }
    expect(storyMemoryPolicySnapshotSchema.safeParse(status).success).toBe(false);
  });
});
