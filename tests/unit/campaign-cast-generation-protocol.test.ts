import { describe, expect, it } from "vitest";
import { defaultStoryMemoryPolicy, storyMemoryPolicyHash, storyMemoryPolicySnapshotSchema } from "../../packages/contracts/src/story-memory-policy.js";
import { CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION, castStoryMemoryPromptCompatibilityIdentity,
  CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, castV2StoryMemoryPromptCompatibilityIdentity, composeStoryMemorySystemPrompt, STORY_MEMORY_MANDATORY_CONTRACT, STORY_MEMORY_PROMPT_PROTOCOL_VERSION } from "../../packages/contracts/src/story-prompt.js";
import { readPromptSnapshot, legacyPromptTemplateKeys } from "../../packages/contracts/src/prompt-library.js";
import * as prompts from "../../packages/contracts/src/story-prompt.js";
import { castContextNotice } from "../../packages/domain/src/campaign-cast-context.js";
import { sha256Hex } from "../../packages/contracts/src/hash.js";

describe("frozen cast generation protocol", () => {
  const policy = defaultStoryMemoryPolicy("r1");
  const oldSnapshot = { policy, policyHash: storyMemoryPolicyHash(policy), contextProtocol: "current-continuity-v3",
    promptProtocol: STORY_MEMORY_PROMPT_PROTOCOL_VERSION, providerConfigurationFingerprint: "a".repeat(64) };
  it("requires explicit cast capability and the matching context/prompt pair", () => {
    const castSnapshot = { ...oldSnapshot, castContext: true, contextProtocol: "current-continuity-v4", promptProtocol: "story-v17-campaign-cast" };
    expect(storyMemoryPolicySnapshotSchema.parse(castSnapshot)).toEqual(castSnapshot);
    expect(storyMemoryPolicySnapshotSchema.parse(oldSnapshot)).toEqual(oldSnapshot);
    const bound = { ...oldSnapshot, providerAuthorityRevision: "b".repeat(64) };
    expect(storyMemoryPolicySnapshotSchema.parse(bound)).toEqual(bound);
    expect(storyMemoryPolicySnapshotSchema.safeParse({ ...oldSnapshot, providerAuthorityRevision: "invalid" }).success).toBe(false);
    for (const invalid of [{ ...oldSnapshot, castContext: true }, { ...castSnapshot, castContext: undefined },
      { ...castSnapshot, promptProtocol: oldSnapshot.promptProtocol }, { ...castSnapshot, contextProtocol: oldSnapshot.contextProtocol }]) {
      expect(storyMemoryPolicySnapshotSchema.safeParse(invalid).success).toBe(false);
    }
  });
  it("accepts historical cast pairs and only the matching v2 pairs with frozen discovery", () => {
    const legacy = { ...oldSnapshot, castContext: true, contextProtocol: "current-continuity-v5", promptProtocol: "story-v17-campaign-cast" };
    expect(storyMemoryPolicySnapshotSchema.parse(legacy)).toEqual(legacy);
    const modern = { ...legacy, contextProtocol: "current-continuity-v7", promptProtocol: CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION, castDiscoveryEnabled: false };
    expect(storyMemoryPolicySnapshotSchema.parse(modern)).toEqual(modern);
    expect(storyMemoryPolicySnapshotSchema.safeParse({ ...modern, promptProtocol: legacy.promptProtocol }).success).toBe(false);
    expect(storyMemoryPolicySnapshotSchema.safeParse({ ...modern, castDiscoveryEnabled: undefined }).success).toBe(false);
    expect(castV2StoryMemoryPromptCompatibilityIdentity()).toBe("story-v18-fiction-cast|story-output-v2|current-continuity-v6");
  });
  it("adds cast authority semantics only to the explicit new protocol", () => {
    expect(CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION).toBe("story-v17-campaign-cast");
    expect(CAST_STORY_MEMORY_CONTEXT_POLICY_VERSION).toBe("current-continuity-v4");
    expect(composeStoryMemorySystemPrompt("Creative", "", STORY_MEMORY_PROMPT_PROTOCOL_VERSION)).toBe(`Creative\n\n${STORY_MEMORY_MANDATORY_CONTRACT}`);
    const cast = composeStoryMemorySystemPrompt("Creative", "", CAST_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    expect(cast).toContain("cast"); expect(cast).toContain("effective turn"); expect(cast).toContain("historical");
    const modern = composeStoryMemorySystemPrompt("Creative", "", CAST_V2_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    expect(modern).toContain("an authored goal takes precedence");
    expect(cast).not.toContain("an authored goal takes precedence");
  });
  it("reads cast prompt proofs without rewriting frozen creative template bytes", () => {
    const templates = Object.fromEntries(legacyPromptTemplateKeys.map((key) => [key, { content: key, hash: sha256Hex(key), source: "shipped" }]));
    const snapshot = readPromptSnapshot({ version: 2, templates, continuityReview: null, storyMemoryCompatibility: {
      protocolIdentity: castStoryMemoryPromptCompatibilityIdentity(), templateHashes: {
        story_system: templates.story_system!.hash, event_extension: templates.event_extension!.hash }
    } });
    expect(snapshot.template("story_system").content).toBe("story_system");
    expect(snapshot.storyMemoryCompatibility!.protocolIdentity).toBe("story-v17-campaign-cast|story-output-v2|current-continuity-v4");
  });

  it("keeps every earlier mandatory contract byte for byte", () => {
    expect(Object.fromEntries(["story-v16-fact-wire-distinction", "story-v17-campaign-cast", "story-v18-fiction-cast", "story-v19-state-edit-precedence"]
      .map((protocol) => [protocol, sha256Hex(prompts.storyMemoryMandatoryContract(protocol))]))).toEqual({
      "story-v16-fact-wire-distinction": "a196de7a3cc8a65cb466d406bb119fa4341e2d4e49e0aaedfdea84cbd62751a9",
      "story-v17-campaign-cast": "af38033b966d69bd758752f28adc496887111f8a46449f38e50c5daf55820389",
      "story-v18-fiction-cast": "aaea22aa0b15b761bd4931aee86cac09800b975b3ebbd3052e81a5aa5c9de687",
      "story-v19-state-edit-precedence": "eab53b71f1504ab4bd246d5dde0361541f624c558b4a0ed9060a3d7915cc8cf9"
    });
  });
  it("the v20 contract adds the point-of-view rules after the v19 contract", () => {
    const v19 = prompts.storyMemoryMandatoryContract(prompts.CAST_V3_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    const v20 = prompts.storyMemoryMandatoryContract(prompts.POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    expect(v20.startsWith(`${v19}\n`)).toBe(true);
    const rules = v20.slice(v19.length);
    expect(rules).toContain('Second person ("you") addresses only them');
    expect(rules).toContain('"I", "me" or "my" in that turn\'s player direction, mean the character who led that turn');
    expect(rules).toContain("`turnNumber` in recent turns, facts and the ledger, and `ordinal` in `chronicle` records");
    expect(rules).toContain('`currentScene` and `currentContinuity` have no turn number: in them, "you" means `latestTurnCharacter`');
    expect(rules).toContain("The exception is `canonicalFacts` inside `currentContinuity`");
  });
  it("the v21 contract keeps every v20 rule and adds what a status means", () => {
    const v20 = prompts.storyMemoryMandatoryContract(prompts.POINT_OF_VIEW_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    const v21 = prompts.storyMemoryMandatoryContract(prompts.STATUS_STORY_MEMORY_PROMPT_PROTOCOL_VERSION);
    expect(v21.startsWith(`${v20}\n`)).toBe(true);
    const rules = v21.slice(v20.length);
    expect(rules).toContain("A dead character does not act or speak in the present. Memories, letters, dreams and remains are allowed.");
    expect(rules).toContain("Do not end the story because of it.");
    expect(v20).not.toContain("state.status");
  });
  it("every context protocol newer than v7 uses yielding state edits", () => {
    const protocols = Object.entries(prompts).filter(([name, value]) => name.endsWith("CONTEXT_POLICY_VERSION") && typeof value === "string").map(([, value]) => value as string);
    expect(protocols).toHaveLength(new Set(protocols).size);
    expect(protocols.map((value) => Number(value.replace("current-continuity-v", ""))).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]);
    for (const protocol of protocols) {
      const version = Number(protocol.replace("current-continuity-v", ""));
      expect(prompts.usesYieldingStateEdits(protocol), protocol).toBe(version > 7);
      expect(prompts.isPointOfViewContextProtocol(protocol), protocol).toBe(version > 9);
    }
    expect(prompts.usesYieldingStateEdits(undefined)).toBe(false);
    for (const status of ["current", "off", "pending"] as const) {
      expect(castContextNotice("current-continuity-v10", status)).toBe(castContextNotice("current-continuity-v8", status));
      expect(castContextNotice("current-continuity-v11", status)).toBe(castContextNotice("current-continuity-v9", status));
      expect(castContextNotice("current-continuity-v12", status)).toBe(castContextNotice("current-continuity-v8", status));
      expect(castContextNotice("current-continuity-v13", status)).toBe(castContextNotice("current-continuity-v9", status));
      expect(castContextNotice("current-continuity-v10", status)).not.toBe(castContextNotice("current-continuity-v7", status));
    }
  });
  it("names the cast protocol version of each prompt protocol", () => {
    expect(["story-v17-campaign-cast", "story-v18-fiction-cast", "story-v19-state-edit-precedence", "story-v20-point-of-view", "story-v21-character-status"].map(prompts.castStoryMemoryProtocolVersion))
      .toEqual(["v1", "v2", "v3", "v4", "v5"]);
    expect(prompts.isPointOfViewStoryProtocol("story-v20-point-of-view")).toBe(true);
    expect(prompts.isPointOfViewStoryProtocol("story-v19-state-edit-precedence")).toBe(false);
    expect(prompts.isPointOfViewStoryProtocol(undefined)).toBe(false);
  });
});
