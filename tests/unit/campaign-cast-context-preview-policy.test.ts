import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { castPreviewPolicy } from "../../services/runtime/src/campaign-cast-context-preview.js";
import { storyOnlyPromptSnapshot } from "../../packages/story-engine/src/story-only-prompt.js";
import { serializeProviderRequest } from "../../packages/story-engine/src/provider-request.js";
import { compareWriterCache, firstChangedStorySection, writerCacheUsage } from "../../services/runtime/src/story-context-report.js";

describe("writer usage and content-free comparison", () => {
  it("counts cache reads and writes inside the input and distinguishes zero, invalid and absent reports", () => {
    expect(writerCacheUsage({ inputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 20 })).toEqual({
      inputTokens: 100, cachedInputTokens: 50, cacheWriteInputTokens: 20, reusePercent: 50 });
    expect(writerCacheUsage({ inputTokens: 10, cachedInputTokens: 0 }).reusePercent).toBe(0);
    for (const cachedInputTokens of [undefined, -1, 0.5, 11, "4"]) {
      expect(writerCacheUsage({ inputTokens: 10, cachedInputTokens }).reusePercent).toBeNull();
    }
    expect(writerCacheUsage({ inputTokens: 10, cachedInputTokens: 9, cacheWriteInputTokens: 9 }).reusePercent).toBeNull();
    expect(writerCacheUsage(undefined).inputTokens).toBeNull();
  });
  it("separates adjacent appends from changed routes, replacements, worker recovery and repairs", () => {
    const previous = { turn: 1, operation: "append", time: new Date(1000), retry: false, recovered: false,
      model: "model", route: "local", provider: "A", configuration: "same", hash: "", diagnostics: {},
      body: "unknown", retrieval: null, usage: { inputTokens: 100, cachedInputTokens: 0 } };
    const current = { ...previous, turn: 2, time: new Date(6000) };
    expect(compareWriterCache(current, previous)).toMatchObject({ comparison: "adjacent_append", elapsedSeconds: 5, reusePercent: 0 });
    expect(compareWriterCache({ ...current, route: "other" }, previous).comparison).toBe("route_changed");
    expect(compareWriterCache({ ...current, model: "other" }, previous).comparison).toBe("model_changed");
    expect(compareWriterCache(current, { ...previous, operation: "replace_latest" }).comparison).toBe("replacement");
    expect(compareWriterCache({ ...current, recovered: true }, previous).comparison).toBe("worker_recovery");
    expect(compareWriterCache({ ...current, retry: true }, previous).comparison).toBe("retry_or_repair");
  });

  it("finds the first changed serialized section for repeats, growing facts, and early edits", () => {
    const body = (rules: string, facts: string[]) => JSON.stringify({ messages: [{ role: "system", content: "private" },
      { role: "user", content: JSON.stringify({ authoritative_context: { authoritativeRules: rules, protectedFacts: facts } }) }] });
    const original = body("A", ["B"]);
    expect(firstChangedStorySection(original, original)).toBe("identical_prompt");
    expect(firstChangedStorySection(original, body("A", ["B", "C"]))).toBe("protectedFacts");
    expect(firstChangedStorySection(original, body("D", ["E"]))).toBe("authoritativeRules");
    expect(firstChangedStorySection(original, "bad data")).toBeNull();
  });

  it.each([
    ["openai", "gpt-6.1-sol"], ["openai", "gpt-4o"], ["openrouter", "routed"],
    ["anthropic", "messages"], ["lmstudio", "local"]
  ] as const)("compares the original %s %s input across the prompt cache boundary", (providerType, model) => {
    const body = (systemPrompt: string, canon: string, fact: string) => serializeProviderRequest({
      providerType, model, cacheMarkerModel: model, dialectRevision: 6, baseUrl: "",
      temperature: 0, maxOutputTokens: 1024, contextWindowTokens: 32_000
    }, { systemPrompt, input: JSON.stringify({ authoritative_context: {
      authoritativeRules: [], worldCanon: { title: canon }, protectedFacts: [fact]
    } }) }).body;
    const original = body("System", "World", "Fact");
    expect(firstChangedStorySection(original, original)).toBe("identical_prompt");
    expect(firstChangedStorySection(original, body("Edited", "World", "Fact"))).toBe("system");
    expect(firstChangedStorySection(original, body("System", "New", "Fact"))).toBe("worldCanon");
    expect(firstChangedStorySection(original, body("System", "World", "New"))).toBe("protectedFacts");
  });
});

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
