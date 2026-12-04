import { describe, expect, it } from "vitest";
import { castPreviewPolicy } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { storyOnlyPromptSnapshot } from "../../packages/story-engine/src/story-only-prompt.js";

const storyOnly = (protocolVersion: "story-only-v1" | "story-only-v2") => ({
  version: 1 as const, playMode: "story_only" as const, turnControlStyle: "flexible_scene" as const, protocolVersion, prompts: storyOnlyPromptSnapshot(protocolVersion)
});

describe("cast context preview policy", () => {
  it("keeps trackers and the v1 supplement for a queued story-only-v1 job on a Storyteller campaign", () => {
    const result = castPreviewPolicy("flexible_scene", { policy: storyOnly("story-only-v1") });
    expect(result.trackersInactive).toBe(false);
    expect(result.storyOnlyPolicy?.protocolVersion).toBe("story-only-v1");
    expect(result.storyOnlyPolicy?.prompts.systemSupplement).toBe(storyOnlyPromptSnapshot("story-only-v1").systemSupplement);
  });

  it("uses a queued Game job's policy even if the campaign now says Storyteller", () => {
    expect(castPreviewPolicy("flexible_scene", { policy: { version: 1, playMode: "legacy", turnControlStyle: "action_only" } }))
      .toEqual({ storyOnlyPolicy: null, trackersInactive: false });
    expect(castPreviewPolicy("flexible_scene", { policy: null })).toEqual({ storyOnlyPolicy: null, trackersInactive: false });
  });

  it("drops trackers for a queued story-only-v2 job", () => {
    expect(castPreviewPolicy("action_only", { policy: storyOnly("story-only-v2") }).trackersInactive).toBe(true);
  });

  it("falls back to the campaign's current setting with no queued job", () => {
    expect(castPreviewPolicy("flexible_scene", undefined)).toMatchObject({ trackersInactive: true, storyOnlyPolicy: { protocolVersion: "story-only-v2" } });
    expect(castPreviewPolicy("flexible_action", undefined)).toEqual({ storyOnlyPolicy: null, trackersInactive: false });
  });
});
