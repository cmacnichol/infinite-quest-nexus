import { describe, expect, it } from "vitest";
import { resolveStoryMemoryPolicySnapshot, type StoryMemoryOperatorConfig } from "../../packages/database/src/story-memory-policy-repository.js";

describe("Story Memory new-job enrollment", () => {
  it("captures V3 history for a newly eligible cast-enabled snapshot", async () => {
    const client = {
      query: async () => ({ rows: [{
        capability: "r2", review_mode: "off", model: "writer", provider_type: "openai_compatible",
        base_url: "http://provider.example", context_window_tokens: 32_000, max_output_tokens: 4_096,
        temperature: 0, request_timeout_ms: 30_000, configuration: {}, character_tracking: null
      }] })
    };

    await expect(resolveStoryMemoryPolicySnapshot(client as never, {
      ownerUserId: "00000000-0000-4000-8000-000000000001",
      campaignId: "00000000-0000-4000-8000-000000000002",
      providerProfileId: "00000000-0000-4000-8000-000000000003",
      requestedModel: ""
    }, { installedCapability: "r3", enforceEnabled: false, castContextEnabled: true, castEditingEnabled: true }))
      .resolves.toMatchObject({ castContext: true, contextProtocol: "current-continuity-v9", promptProtocol: "story-v19-state-edit-precedence" });
  });

  it("keeps V2 enrollment when the local observation decision capability is unavailable", async () => {
    const client = { query: async () => ({ rows: [{ capability: "r2", review_mode: "off", model: "writer", provider_type: "openai_compatible", base_url: "http://provider.example", context_window_tokens: 32000, max_output_tokens: 4096, temperature: 0, request_timeout_ms: 30000, configuration: {}, character_tracking: null }] }) };
    const scope = { ownerUserId: "00000000-0000-4000-8000-000000000001", campaignId: "00000000-0000-4000-8000-000000000002", providerProfileId: "00000000-0000-4000-8000-000000000003", requestedModel: "" };
    for (const castEditingEnabled of [false, undefined]) {
      const policy = await resolveStoryMemoryPolicySnapshot(client as never, scope, { installedCapability: "r3", enforceEnabled: false, castContextEnabled: true, ...(castEditingEnabled === undefined ? {} : { castEditingEnabled }) });
      expect(policy).toMatchObject({ contextProtocol: "current-continuity-v7", promptProtocol: "story-v18-fiction-cast" });
    }
  });

  it("uses V3 cast context when history coverage is disabled without rewriting a captured V3 history snapshot", async () => {
    const client = {
      query: async () => ({ rows: [{
        capability: "r2", review_mode: "off", model: "writer", provider_type: "openai_compatible",
        base_url: "http://provider.example", context_window_tokens: 32_000, max_output_tokens: 4_096,
        temperature: 0, request_timeout_ms: 30_000, configuration: {}, character_tracking: null
      }] })
    };
    const scope = {
      ownerUserId: "00000000-0000-4000-8000-000000000001",
      campaignId: "00000000-0000-4000-8000-000000000002",
      providerProfileId: "00000000-0000-4000-8000-000000000003",
      requestedModel: ""
    };
    const historyConfig = { installedCapability: "r3", enforceEnabled: false, castContextEnabled: true, castEditingEnabled: true } satisfies StoryMemoryOperatorConfig;
    const castOnlyConfig = { ...historyConfig, historyCoverageEnabled: false } satisfies StoryMemoryOperatorConfig;

    const history = await resolveStoryMemoryPolicySnapshot(client as never, scope, historyConfig);
    const castOnly = await resolveStoryMemoryPolicySnapshot(client as never, scope, castOnlyConfig);

    expect(history).toMatchObject({ contextProtocol: "current-continuity-v9" });
    expect(castOnly).toMatchObject({ castContext: true, contextProtocol: "current-continuity-v8", promptProtocol: "story-v19-state-edit-precedence" });
    expect(history).toMatchObject({ contextProtocol: "current-continuity-v9" });
  });

  it("freezes the point-of-view protocols only for a switch, and only where v19 would apply", async () => {
    const client = { query: async () => ({ rows: [{ capability: "r2", review_mode: "off", model: "writer", provider_type: "openai_compatible", base_url: "http://provider.example", context_window_tokens: 32000, max_output_tokens: 4096, temperature: 0, request_timeout_ms: 30000, configuration: {}, character_tracking: null }] }) };
    const scope = { ownerUserId: "00000000-0000-4000-8000-000000000001", campaignId: "00000000-0000-4000-8000-000000000002", providerProfileId: "00000000-0000-4000-8000-000000000003", requestedModel: "" };
    const resolve = (config: Partial<StoryMemoryOperatorConfig>, pointOfViewSwitched?: boolean) => resolveStoryMemoryPolicySnapshot(client as never,
      { ...scope, ...(pointOfViewSwitched === undefined ? {} : { pointOfViewSwitched }) }, { installedCapability: "r3", enforceEnabled: false, castContextEnabled: true, castEditingEnabled: true, ...config });
    const today = await resolve({});
    expect(JSON.stringify(await resolve({}, false))).toBe(JSON.stringify(today));
    expect(await resolve({}, true)).toEqual({ ...today, contextProtocol: "current-continuity-v11", promptProtocol: "story-v20-point-of-view" });
    expect(await resolve({ historyCoverageEnabled: false }, true)).toMatchObject({ contextProtocol: "current-continuity-v10", promptProtocol: "story-v20-point-of-view" });
    for (const config of [{ castEditingEnabled: false }, { castContextEnabled: false }]) expect(await resolve(config, true)).toEqual(await resolve(config));
  });
});
