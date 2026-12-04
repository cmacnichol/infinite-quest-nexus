import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { castPreviewPolicy } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { storyOnlyPromptSnapshot } from "../../packages/story-engine/src/story-only-prompt.js";

describe("cast context preview policy", () => {
  it("previews a Storyteller campaign's next turn under story-only-v2 with trackers dropped", () => {
    const result = castPreviewPolicy("flexible_scene");
    expect(result.trackersInactive).toBe(true);
    expect(result.storyOnlyPolicy?.protocolVersion).toBe("story-only-v2");
    expect(result.storyOnlyPolicy?.prompts.systemSupplement).toBe(storyOnlyPromptSnapshot("story-only-v2").systemSupplement);
  });

  it("previews a Game campaign with trackers and no story-only supplement", () => {
    expect(castPreviewPolicy("flexible_action")).toEqual({ storyOnlyPolicy: null, trackersInactive: false });
    expect(castPreviewPolicy("action_only")).toEqual({ storyOnlyPolicy: null, trackersInactive: false });
  });

  it("never takes the policy from the cached route job, which may be a completed story-only-v1 job", () => {
    const source = readFileSync(new URL("../../services/runtime/src/campaign-cast-context-preview.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/generation_policy/);
    expect(source).toMatch(/castPreviewPolicy\(campaign\.turn_control_style\)/);
  });
});
